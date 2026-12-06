/**
 * Calendly: `nxis actions bind booking --gateway calendly`, `nxis connections create --calendly`,
 * `nxis connections route booking`, and `nxis actions route status|test|disconnect`, against an
 * in-process sites service that answers the gateway preset and connection calls as the transcoder
 * does.
 *
 * Nothing here may print a token: the fake hands out a grant reference only, and the tests look for
 * the one token-like string it knows about everywhere output goes.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServeServer, ProvisioningConnection } from "../src/commands/mcp-serve.js";
import { parseArgs } from "../src/args.js";
import { cmdActionsBind } from "../src/commands/actions.js";
import { bindCalendlyOp, cmdActionsRoute, createCalendlyOp, pickChoice } from "../src/commands/calendly.js";
import { runConnections } from "../src/commands/connections.js";
import { CliError, ExitCode } from "../src/errors.js";
import type { Guide } from "../src/guide.js";
import { capture, cleanFake, fake, ORG, resetFake, startFake, stopFake, type AuthSeen } from "./support/fake-endpoints.js";

const SITE = "site-1";
const MID = "cccccccccccccccccccccccc";
const SETTINGS = `/v1/organizations/${ORG}/sites/${SITE}/mcpSettings`;
const NAME = `${SETTINGS}/${MID}`;
const CONNS = `/v1/organizations/${ORG}/sites/${SITE}/connections`;
const CAL_ID = "dddddddddddddddddddddddd";
const GRANT = "grant-ref-1";
/** A token-shaped string the service would never send; the tests look for it anyway. */
const TOKEN = "eyJhbGciOi.secret-access-token.sig";

const CHOICES = [
  { id: "https://api.calendly.com/event_types/CONSULT30", label: "30-minute consultation", duration_minutes: 30, scheduling_url: "https://calendly.com/copperline/consultation", bookable: true },
  { id: "https://api.calendly.com/event_types/SITE", label: "Site visit", duration_minutes: 60, scheduling_url: "https://calendly.com/copperline/site-visit", bookable: true },
  { id: "https://api.calendly.com/event_types/PAID", label: "Strategy session", duration_minutes: 90, scheduling_url: "https://calendly.com/copperline/strategy", bookable: false, reason: "Requires payment", reason_code: "paid" },
];

let presetsOn: boolean;
let sessionPolls: number;
let sessionDoneAfter: number;
let calendly: Record<string, unknown> | null;
let routedAgents: string[];
let problem: string;

function errorInfo(code: number, reason: string, message: string, metadata: Record<string, string> = {}) {
  return {
    status: 400,
    body: { code, message, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "nxis.ai", metadata }] },
  };
}

function calendlyWire(): Record<string, unknown> {
  const c = calendly ?? {};
  return {
    id: CAL_ID,
    resource_name: `organizations/${ORG}/sites/${SITE}/connections/${CAL_ID}`,
    name: c["name"],
    kind: "CONNECTION_KIND_CALENDLY",
    calendly: {
      preset_choice: {
        id: c["event_type"],
        label: c["label"],
        duration_minutes: c["duration"],
        scheduling_url: c["scheduling_url"],
        account_name: "Copperline Studio",
      },
      ...(problem ? { problem } : {}),
    },
    used_by: { agents: routedAgents, action_types: routedAgents.length ? ["ScheduleAction"] : [] },
  };
}

function service(req: AuthSeen): { status: number; body?: unknown } {
  const path = req.url.split("?")[0] ?? "";
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (path === SETTINGS && req.method === "GET") {
    const gateway = routedAgents.length
      ? { overrides: [{ action_type: "SCHEDULE_ACTION", binding: { gateway: { provider: "CALENDLY", connection_id: CAL_ID } } }] }
      : {};
    return { status: 200, body: { _id: { value: MID }, action_binding: { actions_enabled: true, ...gateway } } };
  }
  if (path === `${NAME}:listGatewayPresets`) {
    return {
      status: 200,
      body: presetsOn
        ? { presets: [{ provider: "CALENDLY", label: "Calendly", mcp_server_url: "https://mcp.calendly.com", tool_name: "meetings-create_invitee", check_tool_name: "event_types-list_event_type_available_times" }] }
        : {},
    };
  }
  if (path === `${NAME}:startGatewayOAuth`) {
    expect(body["redirect_uri"]).toBe("https://app.nxis.ai/callback/mcp-oauth");
    return { status: 200, body: { authorization_url: "https://auth.calendly.com/oauth/authorize?client_id=x&state=s1", state: "s1" } };
  }
  if (path === `${NAME}:getGatewayOAuthSession`) {
    sessionPolls++;
    if (sessionDoneAfter < 0) return { status: 200, body: { status: "expired" } };
    return { status: 200, body: sessionPolls > sessionDoneAfter ? { status: "done", grant_id: GRANT } : { status: "pending" } };
  }
  if (path === `${NAME}:listPresetChoices`) {
    expect(body["oauth_grant_id"]).toBe(GRANT);
    return { status: 200, body: { account_name: "Copperline Studio", choices: CHOICES } };
  }
  if (path === CONNS && req.method === "POST") {
    expect(body["kind"]).toBe("CONNECTION_KIND_CALENDLY");
    const c = CHOICES.find((x) => x.id === body["event_type"] || x.label === body["event_type"]);
    if (!c) return errorInfo(9, "EVENT_TYPE_NOT_FOUND", "That event type wasn't found.");
    if (!c.bookable) return errorInfo(9, "EVENT_TYPE_UNBOOKABLE", `${c.label} can't be booked here: ${c.reason}.`, { reason_code: "paid" });
    calendly = { name: body["name"] ?? `Calendly: ${c.label}`, event_type: c.id, label: c.label, duration: c.duration_minutes, scheduling_url: c.scheduling_url };
    return { status: 200, body: { connection: calendlyWire() } };
  }
  if (path === CONNS && req.method === "GET") {
    return { status: 200, body: { connections: calendly ? [calendlyWire()] : [] } };
  }
  if (path === `${CONNS}:setRoute`) {
    if (body["agent"] === "quote") return errorInfo(9, "CONNECTION_KIND_NOT_ALLOWED", "A Calendly connection only takes bookings.");
    routedAgents = body["connection_id"] ? ["booking"] : [];
    return { status: 200, body: { connections: calendly ? [calendlyWire()] : [] } };
  }
  if (path === `${CONNS}/${CAL_ID}:test`) {
    return problem
      ? { status: 200, body: { verdict: "bad_response", problem, detail: "Calendly access was lost. Reconnect to keep taking bookings." } }
      : { status: 200, body: { verdict: "ok", open_slots: 6, checked_date: "2026-12-04", answers_checks: true } };
  }
  if (path === `${CONNS}/${CAL_ID}` && req.method === "DELETE") {
    calendly = null;
    return { status: 200, body: { id: CAL_ID } };
  }
  return { status: 404 };
}

const fast = { pollMs: 1, sleep: async () => {} };

async function caught(fn: () => Promise<unknown>): Promise<CliError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    return err as CliError;
  }
  throw new Error("expected a failure");
}

/** A guide whose person picks the `pick`th option, and approves the consent page. */
function personGuide(pick: number, seen: { choices?: string[]; message?: string; url?: string }): Guide {
  return {
    kind: "terminal",
    interactive: true,
    async choose(q) {
      seen.choices = q.options.map((o) => o.label);
      seen.message = q.message;
      return { ok: true, value: q.options[pick]!.value };
    },
    async text() {
      return { ok: false, why: "cancel" };
    },
    async confirm() {
      return { ok: true, value: true };
    },
    async visit(q) {
      seen.url = q.url;
      return { ok: true, value: await q.until(new AbortController().signal) };
    },
  };
}

beforeAll(startFake);
afterAll(stopFake);
beforeEach(() => {
  resetFake();
  process.env.NXIS_TOKEN = "header.payload.sig";
  presetsOn = true;
  sessionPolls = 0;
  sessionDoneAfter = 0;
  calendly = null;
  routedAgents = [];
  problem = "";
  fake.sites = service;
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanFake();
});

describe("nxis actions bind booking --gateway calendly", () => {
  it("connects, takes the event type named, and routes the Booking agent to it (--json)", async () => {
    const { ctx, out } = capture();
    await cmdActionsBind(ctx, { action: "booking", gateway: true, preset: "calendly", eventType: "30-minute consultation" });
    expect(out.json).toEqual({
      ok: true,
      site: SITE,
      action: "booking",
      route: "gateway",
      provider: "calendly",
      account: "Copperline Studio",
      event_type: "30-minute consultation",
      scheduling_url: "https://calendly.com/copperline/consultation",
      supports_check: true,
      tools: { book: "meetings-create_invitee", check: "event_types-list_event_type_available_times" },
      locked: ["event_type"],
      status: "connected",
      connection: {
        id: CAL_ID,
        name: "Calendly: 30-minute consultation",
        kind: "calendly",
        calendly: {
          event_type: "https://api.calendly.com/event_types/CONSULT30",
          event_type_name: "30-minute consultation",
          duration_minutes: 30,
          scheduling_url: "https://calendly.com/copperline/consultation",
          account: "Copperline Studio",
          problem: null,
          problem_at: null,
        },
        created_at: null,
        is_default: false,
        used_by: { agents: ["booking"], action_types: ["ScheduleAction"] },
      },
    });
    expect(out.text).toBe("Bookings go to Calendly: 30-minute consultation.\nAvailability checks are on.");
    // The consent link goes to stderr (notes) before the wait; never a token.
    expect(out.notes.join("\n")).toContain("Approve access on Calendly in your browser:");
    expect(out.notes.join("\n")).toContain("Connected as Copperline Studio.");
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it("waits while the consent is pending, then offers the bookable event types as a choice", async () => {
    sessionDoneAfter = 2;
    const seen: { choices?: string[]; message?: string; url?: string } = {};
    const { ctx, out } = capture({ guide: personGuide(1, seen) });
    const p = await bindCalendlyOp(ctx, {}, fast);
    expect(sessionPolls).toBe(3);
    expect(seen.url).toContain("https://auth.calendly.com/oauth/authorize");
    expect(seen.choices).toEqual(["30-minute consultation  30 min", "Site visit  60 min"]);
    expect(seen.message).toContain("Strategy session");
    expect(seen.message).toContain("requires payment");
    expect(p["event_type"]).toBe("Site visit");
    expect(out.notes).toContain("Connected as Copperline Studio.");
  });

  it("an unbookable or unknown event type exits 2 with the event types there are", async () => {
    const unbookable = await caught(() => cmdActionsBind(capture().ctx, { action: "booking", gateway: true, preset: "calendly", eventType: "strategy session" }));
    expect(unbookable.reason).toBe("event_type_unbookable");
    expect(unbookable.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(unbookable.details["reason_code"]).toBe("paid");
    expect((unbookable.details["choices"] as unknown[]).length).toBe(3);

    const unknown = await caught(() => cmdActionsBind(capture().ctx, { action: "booking", gateway: true, preset: "calendly", eventType: "Nope" }));
    expect(unknown.reason).toBe("event_type_not_found");
    expect(unknown.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(unknown.message).toContain("30-minute consultation, Site visit");
    expect(calendly).toBeNull();
  });

  it("without someone to choose, stops with event_type_needed and the choices", async () => {
    const err = await caught(() => createCalendlyOp(capture().ctx, {}, fast));
    expect(err.reason).toBe("event_type_needed");
    expect(err.details["grant_id"]).toBe(GRANT);
  });

  it("an expired consent link says so", async () => {
    sessionDoneAfter = -1;
    const err = await caught(() => createCalendlyOp(capture().ctx, { eventType: "Site visit" }, fast));
    expect(err.reason).toBe("calendly_consent_expired");
  });

  it("presets off for the organization: calendly_unavailable, nothing started", async () => {
    presetsOn = false;
    const err = await caught(() => createCalendlyOp(capture().ctx, { eventType: "Site visit" }, fast));
    expect(err.reason).toBe("calendly_unavailable");
    expect(fake.sitesCalls.some((c) => c.url.includes(":startGatewayOAuth"))).toBe(false);
  });

  it("--gateway without a preset is unchanged; another preset is refused", async () => {
    const other = await caught(() => cmdActionsBind(capture().ctx, { action: "booking", gateway: true, preset: "calcom" }));
    expect(other.reason).toBe("invalid_input");
    const eventTypeAlone = await caught(() => cmdActionsBind(capture().ctx, { action: "booking", connection: "x", eventType: "Site visit" }));
    expect(eventTypeAlone.reason).toBe("invalid_input");
  });

  it("parses `--gateway calendly` with the preset as the next word", () => {
    const { positional, flags } = parseArgs(["actions", "bind", "booking", "--gateway", "calendly", "--event-type", "Site visit"]);
    expect(positional).toEqual(["actions", "bind", "booking", "calendly"]);
    expect(flags.get("gateway")).toBe(true);
    expect(flags.get("event-type")).toBe("Site visit");
  });
});

describe("nxis connections create --calendly and route", () => {
  it("creates a Calendly connection, then routes the Booking agent to it", async () => {
    const a = capture();
    const created = parseArgs(["connections", "create", "--calendly", "--event-type", "Site visit"]);
    await runConnections(a.ctx, created.positional.slice(1), created.flags);
    expect(a.out.json).toMatchObject({ ok: true, connection: { kind: "calendly", name: "Calendly: Site visit" } });
    expect(a.out.text).toContain("Created");
    expect(routedAgents).toEqual([]);

    const b = capture();
    const route = parseArgs(["connections", "route", "booking", "Calendly: Site visit"]);
    await runConnections(b.ctx, route.positional.slice(1), route.flags);
    expect(routedAgents).toEqual(["booking"]);
    expect(b.out.text).toBe("Bookings go to Calendly: Site visit.\nAvailability checks are on.");
  });

  it("refuses --url with --calendly", async () => {
    const { positional, flags } = parseArgs(["connections", "create", "--calendly", "--url", "https://x.example"]);
    const err = await caught(() => runConnections(capture().ctx, positional.slice(1), flags));
    expect(err.reason).toBe("invalid_input");
  });

  it("lists a Calendly connection by its event type and account, with no address or secret", async () => {
    await createCalendlyOp(capture().ctx, { eventType: "Site visit" }, fast);
    const { ctx, out } = capture();
    await runConnections(ctx, ["list"], parseArgs([]).flags);
    const list = out.json["connections"] as Record<string, unknown>[];
    expect(list[0]).not.toHaveProperty("url");
    expect(list[0]).not.toHaveProperty("secret_preview");
    expect(out.text).toContain("Calendly: Site visit, 60 min");
    expect(out.text).toContain("account Copperline Studio");
  });
});

describe("nxis actions route status|test|disconnect", () => {
  beforeEach(async () => {
    await bindCalendlyOp(capture().ctx, { eventType: "30-minute consultation" }, fast);
  });

  it("status: provider, account, event type and status", async () => {
    const { ctx, out } = capture();
    await cmdActionsRoute(ctx, "status", "booking");
    expect(out.json).toMatchObject({ provider: "calendly", account: "Copperline Studio", event_type: "30-minute consultation", status: "connected" });
    expect(out.text).toContain("Event type  30-minute consultation");
    expect(out.text).toContain("Status      Connected");
  });

  it("status shows a problem in the owner's words", async () => {
    problem = "NEEDS_RECONNECT";
    const { ctx, out } = capture();
    await cmdActionsRoute(ctx, "status", undefined);
    expect(out.json["status"]).toBe("needs_reconnect");
    expect(out.text).toContain("Calendly access was lost. Reconnect to keep taking bookings.");
  });

  it("test: one check for tomorrow, never a booking; a problem exits 2", async () => {
    const { ctx, out } = capture();
    await cmdActionsRoute(ctx, "test", "booking");
    expect(out.json).toMatchObject({ ok: true, open_slots: 6, checked_date: "2026-12-04" });
    problem = "NEEDS_RECONNECT";
    const err = await caught(() => cmdActionsRoute(capture().ctx, "test", "booking"));
    expect(err.reason).toBe("route_test_failed");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
  });

  it("disconnect clears the route and deletes the Calendly connection nothing else uses", async () => {
    const { ctx, out } = capture();
    await cmdActionsRoute(ctx, "disconnect", "booking");
    expect(out.json).toMatchObject({ changed: true, deleted_connection: { id: CAL_ID } });
    expect(calendly).toBeNull();
  });

  it("only the Booking agent's route", async () => {
    const err = await caught(() => cmdActionsRoute(capture().ctx, "status", "quote"));
    expect(err.reason).toBe("invalid_input");
  });
});

describe("pickChoice", () => {
  it("matches by URI or by name ignoring case", () => {
    const choices = CHOICES.map((c) => ({ id: c.id, label: c.label, durationMinutes: c.duration_minutes, schedulingUrl: c.scheduling_url, bookable: c.bookable, reason: c.reason ?? "", reasonCode: c.reason_code ?? "" }));
    expect(pickChoice(choices, "SITE VISIT", SITE).id).toBe("https://api.calendly.com/event_types/SITE");
    expect(pickChoice(choices, "https://api.calendly.com/event_types/CONSULT30", SITE).label).toBe("30-minute consultation");
  });
});

// ── nxis mcp serve ──────────────────────────────────────────────────────────

async function serve(elicits: boolean) {
  const { ctx } = capture({ io: { json: false, note: () => undefined, emit: () => undefined } });
  const connection = new ProvisioningConnection(ctx);
  const server = createServeServer(ctx, connection, {});
  const client = new Client({ name: "test", version: "0.0.0" }, elicits ? { capabilities: { elicitation: {} } } : {});
  const asked: unknown[] = [];
  if (elicits) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(req.params);
      return { action: "accept", content: { confirm: true } };
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    asked,
    call: async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as CallToolResult,
    close: async () => {
      await client.close();
      await server.close();
      await connection.drop();
    },
  };
}

const textOf = (r: CallToolResult) => r.content.map((p) => (p as { text?: string }).text ?? "").join("\n");

describe("mcp serve: the same flow", () => {
  it("a client without elicitation gets the consent link and state, then finishes with state", async () => {
    const s = await serve(false);
    try {
      const first = await s.call("nxis_create_connection", { kind: "calendly", event_type: "Site visit" });
      expect(first.isError).toBe(true);
      const body = JSON.parse(textOf(first)) as Record<string, unknown>;
      expect(body).toMatchObject({ reason: "calendly_consent_pending", state: "s1" });
      expect(String(body["consent_url"])).toContain("https://auth.calendly.com/oauth/authorize");
      expect(calendly).toBeNull();

      const second = await s.call("nxis_create_connection", { kind: "calendly", event_type: "Site visit", state: "s1" });
      expect(second.isError).toBeFalsy();
      expect(second.structuredContent).toMatchObject({ connection: { kind: "calendly", name: "Calendly: Site visit" } });
      expect(JSON.stringify(second)).not.toContain(TOKEN);
    } finally {
      await s.close();
    }
  });

  it("routing the Booking agent to it asks with the event type, not an address", async () => {
    await createCalendlyOp(capture().ctx, { eventType: "Site visit" }, fast);
    const s = await serve(true);
    try {
      const r = await s.call("nxis_bind_connection", { action: "booking", connection: "Calendly: Site visit" });
      expect(r.isError).toBeFalsy();
      expect(JSON.stringify(s.asked)).toContain('book into your Calendly event type \\"Site visit\\"');
      expect(routedAgents).toEqual(["booking"]);
    } finally {
      await s.close();
    }
  });

  it("creating a Calendly connection isn't confirmed separately: the user approves on Calendly's page", async () => {
    const s = await serve(true);
    try {
      const r = await s.call("nxis_create_connection", { kind: "calendly", grant_id: GRANT, event_type: "Site visit" });
      expect(r.isError).toBeFalsy();
      expect(s.asked).toEqual([]);
    } finally {
      await s.close();
    }
  });
});
