/**
 * Zapier and MCP server connections: `nxis connections create --kind`, `reconnect`, `test`,
 * `in-actions`, `move`, and `nxis actions bind --connection --tool`, against an in-process sites
 * service that answers as the connection RPCs do through the HTTP transcoder.
 *
 * A credential (a token, or a Zapier MCP address) must reach the service once, in the create or
 * reconnect request, and appear nowhere else: not in `--json`, the human lines, a note, an error,
 * or the `--verbose` trace.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/args.js";
import { cmdActionsBind } from "../src/commands/actions.js";
import { runConnections } from "../src/commands/connections.js";
import { argumentsOf, createGatewayOp, readCredential } from "../src/commands/gateway-connections.js";
import { CliError, ExitCode } from "../src/errors.js";
import type { Guide } from "../src/guide.js";
import { setTrace } from "../src/trace.js";
import { capture, cleanFake, fake, ORG, resetFake, startFake, stopFake, type AuthSeen } from "./support/fake-endpoints.js";

const SITE = "site-1";
const BASE = `/v1/organizations/${ORG}/sites/${SITE}/connections`;
const SETTINGS = `organizations/${ORG}/sites/${SITE}/mcpSettings/m1`;
// Made up for the tests: none is a real credential.
const TOKEN = "gwcli-test-token-7a1c";
const ZAPIER = "https://mcp.zapier.com/api/mcp/s/zsecretpath91c/mcp";
const ZAPIER_SECRET = "zsecretpath91c";

interface Stored {
  id: string;
  name: string;
  kind: "CONNECTION_KIND_MCP_SERVER" | "CONNECTION_KIND_ZAPIER";
  url: string;
  host: string;
  signIn: string;
  actionTypes: string[];
}

let conns: Stored[];
let routes: { action_type: string; connection_id: string; gateway_choice: Record<string, unknown> }[];
let old: Record<string, unknown>[];
let stderrLines: string[];
let tmp: string;

function wire(c: Stored): Record<string, unknown> {
  return {
    id: c.id,
    resource_name: `organizations/${ORG}/sites/${SITE}/connections/${c.id}`,
    name: c.name,
    url: c.url,
    kind: c.kind,
    created_at: "2026-12-01T00:00:00Z",
    used_by: { agents: [], action_types: c.actionTypes },
    gateway: { server_host: c.host, signed_in: true, sign_in: c.signIn },
  };
}

function listBody(): Record<string, unknown> {
  return { connections: conns.map(wire), routes };
}

function service(req: AuthSeen): { status: number; body?: unknown } {
  const path = req.url.split("?")[0] ?? "";
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (path === `/v1/organizations/${ORG}/sites/${SITE}/mcpSettings`) return { status: 200, body: { _id: "m1" } };
  if (path === `/v1/${SETTINGS}:startGatewayOAuth`) {
    return { status: 200, body: { authorization_url: "https://auth.tools.example/authorize?state=st1", state: "st1" } };
  }
  if (path === `/v1/${SETTINGS}:getGatewayOAuthSession`) return { status: 200, body: { status: "done", grant_id: "grant-9" } };
  if (path === BASE && req.method === "GET") return { status: 200, body: listBody() };
  if (path === BASE && req.method === "POST") {
    const zapier = body["kind"] === "CONNECTION_KIND_ZAPIER";
    const url = String(body["url"] ?? "");
    const c: Stored = {
      id: `${conns.length + 1}`.padStart(24, "c"),
      name: String(body["name"] ?? (zapier ? "Zapier" : new URL(url).host)),
      kind: zapier ? "CONNECTION_KIND_ZAPIER" : "CONNECTION_KIND_MCP_SERVER",
      url: zapier ? "" : url,
      host: new URL(url).host,
      signIn: body["oauth_grant_id"] ? "oauth" : body["auth_token"] ? "token" : zapier ? "address" : "",
      actionTypes: [],
    };
    conns.push(c);
    return { status: 200, body: { connection: wire(c) } };
  }
  if (path === `${BASE}:setActionRoute`) {
    const c = conns.find((x) => x.id === body["connection_id"]);
    if (!c) return { status: 404, body: { code: 5, message: "No such connection." } };
    const type = String(body["action_type"] ?? "default");
    c.actionTypes.push(type);
    routes.push({ action_type: type, connection_id: c.id, gateway_choice: body["gateway_choice"] as Record<string, unknown> });
    return { status: 200, body: { connections: listBody() } };
  }
  if (path === `${BASE}:oldGateways`) return { status: 200, body: { gateways: old } };
  if (path === `${BASE}:moveGateway`) {
    const g = old.find((x) => x["key"] === body["key"]);
    if (!g) {
      return {
        status: 404,
        body: {
          code: 5,
          message: "No action uses that server any more.",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "OLD_GATEWAY_NOT_FOUND", domain: "nxis.ai" }],
        },
      };
    }
    const c: Stored = {
      id: "d".repeat(24),
      name: String(body["name"] ?? g["suggested_name"]),
      kind: "CONNECTION_KIND_MCP_SERVER",
      url: "https://legacy.example/mcp",
      host: "legacy.example",
      signIn: "token",
      actionTypes: g["action_types"] as string[],
    };
    conns.push(c);
    old = old.filter((x) => x !== g);
    return { status: 200, body: { connection: wire(c), moved_action_types: g["action_types"] } };
  }
  const m = /\/connections\/([0-9a-f]{24})(:test)?$/.exec(path);
  const c = m ? conns.find((x) => x.id === m[1]) : undefined;
  if (c && m?.[2]) {
    if (c.kind === "CONNECTION_KIND_ZAPIER") {
      // A Zapier connection's test: the actions turned on in Zapier, never the server's own tools.
      return {
        status: 200,
        body: {
          verdict: "ok",
          zapierActions: [
            { key: "GoogleMailV2CLIAPI:send_email", label: "Gmail: Send Email", app: "Gmail" },
            { key: "GoogleCalendarCLIAPI:find_busy_periods", label: "Google Calendar: Find Busy Periods in Calendar", app: "Google Calendar", read: true },
          ],
          detail: "Zapier answered with 2 actions.",
        },
      };
    }
    return {
      status: 200,
      body: {
        verdict: "ok",
        tools: [{ name: "create_lead", description: "Adds a lead" }, { name: "book_visit" }],
        detail: "Found 2 tools.",
      },
    };
  }
  if (c && req.method === "PATCH") {
    if (body["name"]) c.name = String(body["name"]);
    if (body["oauth_grant_id"]) c.signIn = "oauth";
    else if (body["auth_token"]) c.signIn = "token";
    return { status: 200, body: wire(c) };
  }
  return { status: 404, body: { code: 5, message: "not found" } };
}

async function connections(argv: string[]) {
  const { positional, flags } = parseArgs(argv);
  const { ctx, out } = capture({ guide: noGuide });
  await runConnections(ctx, positional, flags);
  return out;
}

async function caught(fn: () => Promise<unknown>): Promise<CliError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    return err as CliError;
  }
  throw new Error("expected a failure");
}

/** A guide with nobody to ask, as in CI or a pipe. */
const noGuide: Guide = {
  kind: "terminal",
  interactive: false,
  choose: async () => ({ ok: false, why: "cancel" }),
  visit: async () => ({ ok: false, why: "cancel" }),
} as unknown as Guide;

/** Everything the CLI could have shown or sent somewhere but the service. */
function everywhere(out: { json: unknown; text: string; notes: string[] }): string {
  return [JSON.stringify(out.json), out.text, ...out.notes, ...stderrLines].join("\n");
}

beforeAll(startFake);
afterAll(stopFake);
beforeEach(() => {
  resetFake();
  process.env.NXIS_TOKEN = "header.payload.sig";
  conns = [];
  routes = [];
  old = [];
  stderrLines = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderrLines.push(String(chunk));
    return true;
  });
  fake.sites = service;
  tmp = mkdtempSync(join(tmpdir(), "nxis-gw-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  setTrace({ verbose: false, dryRun: false });
  cleanFake();
  rmSync(tmp, { recursive: true, force: true });
});

describe("MCP server connections", () => {
  it("create with a token file: sent once, never shown, and the server's tools listed", async () => {
    const file = join(tmp, "token");
    writeFileSync(file, `${TOKEN}\n`);
    setTrace({ verbose: true });
    const out = await connections(["create", "--kind", "mcp-server", "--url", "https://tools.example/mcp", "--name", "Front desk", "--token-file", file]);
    expect(out.json).toMatchObject({
      ok: true,
      connection: { name: "Front desk", kind: "mcp_server", server: "https://tools.example/mcp", sign_in: "token", signed_in: true },
      test: { verdict: "ok", tools: [{ name: "create_lead", description: "Adds a lead" }, { name: "book_visit" }] },
    });
    const create = fake.sitesCalls.find((c) => c.method === "POST" && c.url.endsWith("/connections"));
    expect((create?.body as Record<string, unknown>)["auth_token"]).toBe(TOKEN);
    expect(out.text).toContain("Found 2 tools");
    expect(everywhere(out)).not.toContain(TOKEN);
    // The trace showed the request, without the token.
    expect(stderrLines.join("")).toContain("auth_token");
  });

  it("create with OAuth 2.1 by default: the sign-in link, then the grant; no token involved", async () => {
    const out = await connections(["create", "--kind", "mcp-server", "--url", "https://tools.example/mcp"]);
    const create = fake.sitesCalls.find((c) => c.method === "POST" && c.url.endsWith("/connections"));
    expect(create?.body).toMatchObject({ kind: "CONNECTION_KIND_MCP_SERVER", oauth_grant_id: "grant-9", url: "https://tools.example/mcp" });
    expect((create?.body as Record<string, unknown>)["auth_token"]).toBeUndefined();
    expect(out.json).toMatchObject({ connection: { sign_in: "oauth", name: "tools.example" } });
    expect(out.notes.join("\n")).toContain("https://auth.tools.example/authorize?state=st1");
  });

  it("refuses a token and OAuth together, and a token as a flag value is not a flag", async () => {
    const file = join(tmp, "token");
    writeFileSync(file, TOKEN);
    const both = await caught(() => connections(["create", "--kind", "mcp-server", "--url", "https://tools.example/mcp", "--oauth", "--token-file", file]));
    expect(both.reason).toBe("invalid_input");
    expect(both.message).not.toContain(TOKEN);
    const empty = join(tmp, "empty");
    writeFileSync(empty, "  \n");
    const blank = await caught(() => connections(["create", "--kind", "mcp-server", "--url", "https://tools.example/mcp", "--token-file", empty]));
    expect(blank.message).toBe("The token is empty.");
    expect(fake.sitesCalls.filter((c) => c.method === "POST" && c.url.endsWith("/connections"))).toEqual([]);
  });

  it("reconnect with a new token, and a rename alone signs nothing in", async () => {
    conns = [{ id: "a".repeat(24), name: "Front desk", kind: "CONNECTION_KIND_MCP_SERVER", url: "https://tools.example/mcp", host: "tools.example", signIn: "oauth", actionTypes: ["QuoteAction"] }];
    const file = join(tmp, "token");
    writeFileSync(file, TOKEN);
    const out = await connections(["reconnect", "Front desk", "--token-file", file]);
    const patch = fake.sitesCalls.find((c) => c.method === "PATCH");
    expect(patch?.body).toMatchObject({ auth_token: TOKEN });
    expect(String((patch?.body as Record<string, unknown>)["update_mask"])).toContain("auth_token");
    expect(out.json).toMatchObject({ connection: { sign_in: "token" }, affected: ["QuoteAction"] });
    expect(everywhere(out)).not.toContain(TOKEN);

    fake.sitesCalls.length = 0;
    await connections(["reconnect", "Front desk", "--name", "Desk"]);
    const rename = fake.sitesCalls.find((c) => c.method === "PATCH");
    expect(rename?.body).toMatchObject({ name: "Desk", update_mask: "name" });
    expect(fake.sitesCalls.some((c) => c.url.includes("startGatewayOAuth"))).toBe(false);
  });
});

describe("Zapier connections", () => {
  it("the address is read from a file, sent once, and only its host is ever shown, even in the trace", async () => {
    const file = join(tmp, "zapier");
    writeFileSync(file, ZAPIER);
    setTrace({ verbose: true });
    const out = await connections(["create", "--kind", "zapier", "--address-file", file]);
    expect(out.json).toMatchObject({ connection: { kind: "zapier", name: "Zapier", server: "mcp.zapier.com", sign_in: "address" } });
    const create = fake.sitesCalls.find((c) => c.method === "POST" && c.url.endsWith("/connections"));
    expect((create?.body as Record<string, unknown>)["url"]).toBe(ZAPIER);
    expect(everywhere(out)).not.toContain(ZAPIER_SECRET);
  });

  it("test and create list the Zapier actions turned on, by the key --tool takes, never Zapier's own tools", async () => {
    const file = join(tmp, "zapier");
    writeFileSync(file, ZAPIER);
    const made = await connections(["create", "--kind", "zapier", "--address-file", file]);
    expect(made.json).toMatchObject({
      test: { verdict: "ok", actions: [{ key: "GoogleMailV2CLIAPI:send_email", label: "Gmail: Send Email", kind: "write" }, { kind: "read" }] },
    });
    expect((made.json as { test: Record<string, unknown> }).test["tools"]).toBeUndefined();
    expect(made.text).toContain("Found 2 actions");
    expect(String((made.json as Record<string, unknown>)["next"])).toContain("--tool <app:action>");
    const tested = await connections(["test", "Zapier"]);
    expect(tested.json).toMatchObject({
      ok: true,
      connection: { kind: "zapier" },
      actions: [{ key: "GoogleMailV2CLIAPI:send_email" }, { key: "GoogleCalendarCLIAPI:find_busy_periods", kind: "read" }],
      next: "Reached Zapier and found 2 actions.",
    });
    expect(tested.text).toContain("GoogleCalendarCLIAPI:find_busy_periods");
    expect(tested.text).toContain("(reads only)");
    const { ctx } = capture();
    const noTool = await caught(() => cmdActionsBind(ctx, { action: "quote", connection: "Zapier" }));
    expect(noTool.reason).toBe("tool_required");
    expect(noTool.message).toContain("Zapier action");
  });

  it("with nobody to ask and no file: says how to give it, and never takes it as --url", async () => {
    const none = await caught(() => connections(["create", "--kind", "zapier"]));
    expect(none.reason).toBe("zapier_address_needed");
    expect(none.exitCode).toBe(ExitCode.NEEDS_USER);
    const flag = await caught(() => connections(["create", "--kind", "zapier", "--url", ZAPIER]));
    expect(flag.reason).toBe("invalid_input");
    expect(flag.message).not.toContain(ZAPIER_SECRET);
  });
});

describe("routing, testing and moving", () => {
  beforeEach(() => {
    conns = [{ id: "a".repeat(24), name: "Front desk", kind: "CONNECTION_KIND_MCP_SERVER", url: "https://tools.example/mcp", host: "tools.example", signIn: "token", actionTypes: [] }];
  });

  it("binds two actions to one connection, each with its own tool, check tool and fixed arguments", async () => {
    const run = async (args: Parameters<typeof cmdActionsBind>[1]) => {
      const { ctx, out } = capture();
      await cmdActionsBind(ctx, args);
      return out;
    };
    const quote = await run({ action: "quote", connection: "Front desk", tool: "create_lead", args: ["pipeline=quotes", "priority=2"] });
    const reserve = await run({ action: "reserve", connection: "front desk", tool: "book_visit", checkTool: "check_slot" });
    expect(routes.map((r) => [r.action_type, r.gateway_choice])).toEqual([
      ["QUOTE_ACTION", { tool: "create_lead", tool_arguments: { pipeline: "quotes", priority: 2 } }],
      ["RESERVE_ACTION", { tool: "book_visit", check_tool: "check_slot" }],
    ]);
    expect(quote.json).toMatchObject({ ok: true, action: "quote", tool: "create_lead", arguments: { pipeline: "quotes", priority: 2 } });
    expect(reserve.text).toContain("checking with check_slot first");
  });

  it("a bind with no tool asks for one; the Booking agent can't use it; website options don't go with it", async () => {
    const { ctx } = capture();
    const noTool = await caught(() => cmdActionsBind(ctx, { action: "quote", connection: "Front desk" }));
    expect(noTool.reason).toBe("tool_required");
    const booking = await caught(() => cmdActionsBind(ctx, { action: "booking", connection: "Front desk", tool: "book_visit" }));
    expect(booking.reason).toBe("invalid_input");
    const check = await caught(() => cmdActionsBind(ctx, { action: "quote", connection: "Front desk", tool: "x", supportsCheck: true }));
    expect(check.reason).toBe("invalid_input");
    expect(routes).toEqual([]);
  });

  it("test lists the tools", async () => {
    const out = await connections(["test", "Front desk"]);
    expect(out.json).toMatchObject({ ok: true, verdict: "ok", connection: { kind: "mcp_server" }, tools: [{ name: "create_lead" }, { name: "book_visit" }] });
    expect(out.text).toContain("create_lead");
  });

  it("in-actions lists servers set up inside actions; move moves one by an action that uses it", async () => {
    old = [
      {
        key: "legacy-gateway-1",
        kind: "CONNECTION_KIND_MCP_SERVER",
        server_host: "legacy.example",
        sign_in: "token",
        suggested_name: "legacy.example",
        action_types: ["default", "QuoteAction"],
        choices: [{ tool: "ask" }, { tool: "create_lead" }],
      },
    ];
    const listed = await connections(["in-actions"]);
    expect(listed.json).toMatchObject({
      set_up_in_actions: [{ gateway: "legacy-gateway-1", server: "legacy.example", actions: [{ action: "default", tool: "ask" }, { action: "quote", tool: "create_lead" }] }],
    });
    const moved = await connections(["move", "quote", "--name", "Legacy"]);
    expect(fake.sitesCalls.find((c) => c.url.endsWith(":moveGateway"))?.body).toMatchObject({ key: "legacy-gateway-1", name: "Legacy" });
    expect(moved.json).toMatchObject({ ok: true, connection: { name: "Legacy" }, moved_actions: ["default", "quote"] });
    const again = await caught(() => connections(["move", "quote"]));
    expect(again.reason).toBe("old_gateway_not_found");
  });
});

describe("helpers", () => {
  it("--arg values: JSON when they are JSON, else strings", () => {
    expect(argumentsOf(["a=1", "b=true", "c=hello", "d={\"x\":1}", "e="])).toEqual({ a: 1, b: true, c: "hello", d: { x: 1 }, e: "" });
    expect(() => argumentsOf(["novalue"])).toThrow(CliError);
  });

  it("reads a credential from stdin, and refuses one with spaces without showing it", async () => {
    expect(await readCredential({ stdin: true, readStdin: async () => `${TOKEN}\n` }, "token")).toBe(TOKEN);
    const err = await caught(() => readCredential({ stdin: true, readStdin: async () => "two words" }, "token"));
    expect(err.message).not.toContain("two words");
  });

  it("an agent that can't show a link gets the sign-in link and state to pass back", async () => {
    const { ctx } = capture({ guide: { ...noGuide, kind: "agent" } as Guide });
    const err = await caught(() => createGatewayOp(ctx, { kind: "mcp_server", url: "https://tools.example/mcp" }));
    expect(err.reason).toBe("oauth_sign_in_pending");
    expect(err.details).toMatchObject({ sign_in_url: "https://auth.tools.example/authorize?state=st1", state: "st1" });
  });
});
