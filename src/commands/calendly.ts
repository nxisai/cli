/**
 * Calendly: a booking connection, and the Booking agent's route to it.
 *
 * @remarks
 * `nxis connections create --calendly` connects the owner's Calendly account and makes a Calendly
 * connection for one of its event types. `nxis connections route booking <connection>` points the
 * Booking agent at it, and `nxis actions bind booking --gateway calendly` does both.
 * `nxis actions route status|test|disconnect` read, test and undo the Booking agent's route.
 *
 * Connecting is the owner's consent on Calendly's own page. The CLI prints the link (and opens a
 * browser on a terminal), and waits while the dashboard's callback page finishes the consent; then
 * it offers the account's event types. Those that can't be booked through an agent are listed with
 * the reason, and can't be chosen. The CLI never sees a token: the service keeps it, and the CLI
 * holds only a grant reference, for as long as one command runs.
 *
 * The `*Op` functions return the `--json` payload; `nxis mcp serve` returns the same object from
 * its tools.
 */

import {
  createCalendlyConnection,
  listConnections,
  setConnectionRoute,
  testConnection,
  deleteConnection,
  type Connection,
  type SiteRef,
} from "../api/connections.js";
import {
  appUrl,
  CALLBACK_PATH,
  calendlyPreset,
  getGatewayOAuthSession,
  getMcpSettings,
  listPresetChoices,
  mcpSettingsName,
  startGatewayOAuth,
  testGatewayBinding,
  type GatewayPreset,
  type PresetChoice,
} from "../api/gateway.js";
import type { Ctx } from "../context.js";
import { CliError, failed, needsUser } from "../errors.js";
import { guideOf, refused, type Guide } from "../guide.js";
import { bold, dim, plainText } from "../output.js";
import { calendlyJson, connectionJson, problemWords, siteRefOf } from "./connections.js";

type Result = Record<string, unknown>;

/** How long a consent link works: the service's session lifetime. */
export const CONSENT_MINUTES = 10;

/** Waits, replaced in tests. */
export interface CalendlyDeps {
  /** Milliseconds between reads of the consent. */
  pollMs?: number;
  /** How long to wait for the consent. */
  waitMs?: number;
  /** Sleeps; a timer outside tests. */
  sleep?: (ms: number) => Promise<void>;
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Arguments shared by the commands and tools that connect Calendly. */
export interface CalendlyArgs {
  site?: string | undefined;
  /** The connection's name; defaults to "Calendly: <event type>". */
  name?: string | undefined;
  /** The event type, by its name or its URI. Unset: asked, when someone can answer. */
  eventType?: string | undefined;
  /** A grant from a consent already finished (the MCP tools' second step). Skips the consent. */
  grantId?: string | undefined;
  /** A consent already started (`state` from its first answer): wait for it instead of starting another. */
  state?: string | undefined;
}

/** @returns A choice, as `--json` lists it. */
function choiceJson(c: PresetChoice): Result {
  return {
    id: c.id,
    name: c.label,
    duration_minutes: c.durationMinutes || null,
    scheduling_url: c.schedulingUrl,
    bookable: c.bookable,
    reason: c.bookable ? null : c.reason,
    reason_code: c.bookable ? null : c.reasonCode,
  };
}

/** @returns The choices in lines: bookable ones numbered, the others dimmed with their reason. */
export function choiceLines(choices: PresetChoice[]): string[] {
  const width = Math.max(0, ...choices.map((c) => c.label.length));
  let n = 0;
  return choices.map((c) => {
    const label = plainText(c.label).padEnd(width);
    if (c.bookable) {
      n += 1;
      return `  ${n}  ${label}  ${c.durationMinutes ? `${c.durationMinutes} min` : ""}`.trimEnd();
    }
    return dim(`  -  ${label}  ${plainText(c.reason.toLowerCase())}`);
  });
}

/** Finds the event type asked for, by URI or by name ignoring case, or stops with the list. */
export function pickChoice(choices: PresetChoice[], wanted: string, site: string): PresetChoice {
  const w = wanted.trim();
  const found = choices.find((c) => c.id === w) ?? choices.find((c) => c.label.toLowerCase() === w.toLowerCase());
  const listed = choices.map(choiceJson);
  if (!found) {
    throw needsUser(
      `There is no event type called "${plainText(w)}" in this Calendly account. ` +
        `Choose one of: ${choices.filter((c) => c.bookable).map((c) => c.label).join(", ") || "(none can be booked here)"}.`,
      "event_type_not_found",
      { site, event_type: w, choices: listed },
    );
  }
  if (!found.bookable) {
    throw needsUser(
      `${found.label} can't be booked here: ${found.reason}. ` +
        `Choose one of: ${choices.filter((c) => c.bookable).map((c) => c.label).join(", ") || "(none can be booked here)"}.`,
      "event_type_unbookable",
      { site, event_type: w, reason_code: found.reasonCode, choices: listed },
    );
  }
  return found;
}

/**
 * The owner's consent on Calendly, through the guide: the link, then a wait for the dashboard's
 * callback page to finish it.
 *
 * @returns The grant reference.
 * @throws CliError `calendly_consent_pending` (exit 2) to an agent whose client can't show a link:
 * it carries `consent_url` and `state`, to show the user and pass back; `calendly_consent_expired`
 * (exit 2) when the link ran out; `cancelled` (exit 2).
 */
async function consent(
  ctx: Ctx,
  t: SiteRef,
  name: string,
  preset: GatewayPreset,
  args: CalendlyArgs,
  guide: Guide,
  deps: CalendlyDeps,
): Promise<string> {
  const pollMs = deps.pollMs ?? 2000;
  const waitMs = deps.waitMs ?? CONSENT_MINUTES * 60_000;
  const sleep = deps.sleep ?? sleepFor;
  const until = (state: string) => async (signal: AbortSignal): Promise<string | null> => {
    for (let waited = 0; waited <= waitMs && !signal.aborted; waited += pollMs) {
      const s = await getGatewayOAuthSession(t, name, state);
      if (s.status === "done" && s.grantId) return s.grantId;
      if (s.status === "expired") return null;
      await sleep(pollMs);
    }
    return null;
  };
  const expired = () =>
    needsUser(
      `The Calendly link expired before access was approved. Run the command again for a new link; it works for ${CONSENT_MINUTES} minutes.`,
      "calendly_consent_expired",
      { site: t.siteId },
    );

  if (args.state) {
    const grant = await until(args.state)(new AbortController().signal);
    if (!grant) throw expired();
    return grant;
  }
  const started = await startGatewayOAuth(t, name, preset.serverUrl, `${appUrl()}${CALLBACK_PATH}`);
  if (!guide.interactive && guide.kind === "agent") {
    throw needsUser(
      "Show the user consent_url: they approve access on Calendly's page. Then call again with state and wait set to true.",
      "calendly_consent_pending",
      { site: t.siteId, consent_url: started.authorizationUrl, state: started.state },
    );
  }
  if (!guide.interactive) {
    // A terminal under --json, or a pipe: the link on stderr, then the same wait.
    ctx.io.note(`Approve access on Calendly in your browser:\n  ${started.authorizationUrl}`);
    ctx.io.note(`Waiting. The link works for ${CONSENT_MINUTES} minutes.`);
    const grant = await until(started.state)(new AbortController().signal);
    if (!grant) throw expired();
    return grant;
  }
  const answer = await guide.visit({
    message: `Approve access on Calendly in your browser.\nWaiting. The link works for ${CONSENT_MINUTES} minutes.`,
    url: started.authorizationUrl,
    until: until(started.state),
  });
  if (!answer.ok) throw refused(guide, answer.why, "Calendly wasn't connected.", { site: t.siteId });
  if (!answer.value) throw expired();
  return answer.value;
}

/** What connecting found: the account, the chosen event type and the grant. */
interface Connected {
  t: SiteRef;
  accountName: string;
  choice: PresetChoice;
  grantId: string;
  preset: GatewayPreset;
}

/** Consent (unless a grant is given), then the event type: the one asked for, or the person's choice. */
async function connectAndChoose(ctx: Ctx, args: CalendlyArgs, deps: CalendlyDeps): Promise<Connected> {
  const t = await siteRefOf(ctx, args.site);
  const guide = guideOf(ctx);
  const name = await mcpSettingsName(t);
  const preset = await calendlyPreset(t, name);
  const grantId = args.grantId?.trim() || (await consent(ctx, t, name, preset, args, guide, deps));
  const { accountName, choices } = await listPresetChoices(t, name, grantId);
  if (!args.grantId && accountName) ctx.io.note(`Connected as ${accountName}.`);
  if (args.eventType?.trim()) return { t, accountName, choice: pickChoice(choices, args.eventType, t.siteId), grantId, preset };

  const bookable = choices.filter((c) => c.bookable);
  if (bookable.length === 0) {
    throw needsUser(
      "None of this Calendly account's event types can be booked through an agent. Paid event types, group polls, " +
        "and event types with required questions or a location that needs the visitor's input can't be.",
      "no_bookable_event_types",
      { site: t.siteId, account: accountName, choices: choices.map(choiceJson) },
    );
  }
  if (!guide.interactive) {
    throw needsUser(
      "Which event type can visitors book? Call again with event_type set to one of the bookable choices" +
        (guide.kind === "agent" ? ", and grant_id as given." : " (`--event-type <name>`)."),
      "event_type_needed",
      { site: t.siteId, account: accountName, grant_id: grantId, choices: choices.map(choiceJson) },
    );
  }
  const unbookable = choices.filter((c) => !c.bookable);
  const answer = await guide.choose<PresetChoice>({
    title: "Event type",
    message:
      "Which event type can visitors book?" +
      (unbookable.length > 0 ? `\nThese can't be booked here:\n${choiceLines(unbookable).join("\n")}` : ""),
    options: bookable.map((c) => ({ value: c, label: `${c.label}${c.durationMinutes ? `  ${c.durationMinutes} min` : ""}` })),
  });
  if (!answer.ok) throw refused(guide, answer.why, "No event type was chosen, so nothing was set up.", { site: t.siteId });
  return { t, accountName, choice: answer.value, grantId, preset };
}

/** `nxis connections create --calendly`: a Calendly connection for the chosen event type. */
export async function createCalendlyOp(ctx: Ctx, args: CalendlyArgs, deps: CalendlyDeps = {}): Promise<Result> {
  const c = await connectAndChoose(ctx, args, deps);
  const created = await createCalendlyConnection(c.t, {
    grantId: c.grantId,
    eventType: c.choice.id,
    ...(args.name?.trim() ? { name: args.name.trim() } : {}),
  });
  return {
    ok: true,
    site: c.t.siteId,
    connection: connectionJson(created),
    next: `Point the Booking agent at it: \`nxis connections route booking "${plainText(created.name)}"\`.`,
  };
}

/** The bind payload, as Mock 2 shows it: what runs, and what is locked. */
function boundJson(site: string, c: Connection, preset: { toolName: string; checkToolName: string }): Result {
  const cal = c.calendly;
  return {
    ok: true,
    site,
    action: "booking",
    route: "gateway",
    provider: "calendly",
    account: cal?.accountName ?? null,
    event_type: cal?.label ?? null,
    scheduling_url: cal?.schedulingUrl ?? null,
    supports_check: true,
    tools: { book: preset.toolName, check: preset.checkToolName },
    locked: ["event_type"],
    status: cal?.problem ? cal.problem.toLowerCase() : "connected",
    connection: connectionJson(c),
  };
}

/** `nxis actions bind booking --gateway calendly`: a Calendly connection, and the Booking agent's route to it. */
export async function bindCalendlyOp(ctx: Ctx, args: CalendlyArgs, deps: CalendlyDeps = {}): Promise<Result> {
  const c = await connectAndChoose(ctx, args, deps);
  const created = await createCalendlyConnection(c.t, {
    grantId: c.grantId,
    eventType: c.choice.id,
    ...(args.name?.trim() ? { name: args.name.trim() } : {}),
  });
  const list = await setConnectionRoute(c.t, { agent: "booking", connectionId: created.id });
  const routed = list.connections.find((x) => x.id === created.id) ?? created;
  return boundJson(c.t.siteId, routed, c.preset);
}

// ── The Booking agent's route ───────────────────────────────────────────────

/** The routes the Booking agent takes, in its order: its own, then Reserve, then the site default. */
const BOOKING_ORDER = ["SCHEDULE_ACTION", "RESERVE_ACTION"] as const;

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** @returns The Booking agent's route: its slot and its binding, from the MCP settings as read. */
function bookingRoute(settings: Record<string, unknown>): { slot: string; binding: Record<string, unknown> } | null {
  const cfg = obj(settings["actionBinding"]);
  if (!cfg) return null;
  const overrides = Array.isArray(cfg["overrides"]) ? (cfg["overrides"] as unknown[]).map((o) => obj(o) ?? {}) : [];
  for (const t of BOOKING_ORDER) {
    const o = overrides.find((x) => x["actionType"] === t || x["actionType"] === (t === "SCHEDULE_ACTION" ? 2 : 1));
    const b = obj(o?.["binding"]);
    if (b) return { slot: t, binding: b };
  }
  const d = obj(cfg["defaultBinding"]);
  return d ? { slot: "ACTION_TYPE_UNSPECIFIED", binding: d } : null;
}

/** @returns The Calendly connection the Booking agent sends through, when it does. */
async function bookingCalendly(t: SiteRef): Promise<{ slot: string; connection: Connection | null; kind: string } | null> {
  const route = bookingRoute(await getMcpSettings(t));
  if (!route) return null;
  const gw = obj(route.binding["gateway"]);
  const wh = obj(route.binding["webhook"]);
  const connectionId = String(gw?.["connectionId"] ?? wh?.["connectionId"] ?? "").trim();
  const list = connectionId ? await listConnections(t) : null;
  const connection = list?.connections.find((c) => c.id === connectionId) ?? null;
  const kind = gw ? (connection?.kind === "calendly" ? "calendly" : "gateway") : wh ? "connection" : route.binding["selfPage"] ? "browser" : "none";
  return { slot: route.slot, connection, kind };
}

/** Only the Booking agent's route is managed here: `booking`, or nothing. */
function checkBooking(action: string | undefined): void {
  const a = (action ?? "booking").trim().toLowerCase();
  if (a !== "booking") {
    throw failed("`nxis actions route` manages the Booking agent's route: use `booking`, or leave it out.", "invalid_input", {
      field: "action",
    });
  }
}

/** `nxis actions route status [booking]`. */
export async function routeStatusOp(ctx: Ctx, args: { site?: string | undefined; action?: string | undefined }): Promise<Result> {
  checkBooking(args.action);
  const t = await siteRefOf(ctx, args.site);
  const r = await bookingCalendly(t);
  if (!r || r.kind === "none") {
    return { ok: true, site: t.siteId, action: "booking", route: null, status: "not_set_up", next: "`nxis actions bind booking --gateway calendly` connects Calendly." };
  }
  if (r.kind !== "calendly" || !r.connection) {
    return { ok: true, site: t.siteId, action: "booking", route: r.kind, provider: null, status: "not_calendly", connection: r.connection ? connectionJson(r.connection) : null };
  }
  const cal = r.connection.calendly;
  const problem = cal?.problem ?? "";
  return {
    ok: true,
    site: t.siteId,
    action: "booking",
    route: "gateway",
    provider: "calendly",
    account: cal?.accountName ?? null,
    event_type: cal?.label ?? null,
    scheduling_url: cal?.schedulingUrl ?? null,
    status: problem ? problem.toLowerCase() : "connected",
    problem: problem || null,
    ...(problem ? { next: problemWords(problem, cal?.label ?? "") } : {}),
    connection: connectionJson(r.connection),
  };
}

/** `nxis actions route test [booking]`: one availability check for tomorrow. Never books. */
export async function routeTestOp(ctx: Ctx, args: { site?: string | undefined; action?: string | undefined }): Promise<Result> {
  checkBooking(args.action);
  const t = await siteRefOf(ctx, args.site);
  const r = await bookingCalendly(t);
  if (!r || r.kind === "none") {
    throw needsUser("The Booking agent has no route yet. `nxis actions bind booking --gateway calendly` connects Calendly.", "not_set_up", { site: t.siteId });
  }
  if (r.kind === "calendly" && r.connection) {
    const test = await testConnection(t, r.connection.id);
    const label = r.connection.calendly?.label ?? "";
    return {
      ok: test.verdict === "ok",
      site: t.siteId,
      action: "booking",
      provider: "calendly",
      open_slots: test.openSlots ?? 0,
      checked_date: test.checkedDate || null,
      problem: test.problem || null,
      detail: test.detail || null,
      next: test.problem ? problemWords(test.problem, label) : test.verdict === "ok" ? null : test.detail || "Calendly couldn't be reached. Try again.",
    };
  }
  if (r.kind === "gateway") {
    const test = await testGatewayBinding(t, await mcpSettingsName(t), r.slot);
    return {
      ok: test.ok,
      site: t.siteId,
      action: "booking",
      open_slots: test.openSlots,
      checked_date: test.checkedDate || null,
      problem: test.problem || null,
      detail: test.detail || null,
    };
  }
  throw needsUser(
    "The Booking agent sends through a website connection: test it with `nxis connections test <name>`.",
    "not_calendly",
    { site: t.siteId },
  );
}

/**
 * `nxis actions route disconnect [booking]`: the Booking agent's route is cleared, and its Calendly
 * connection, when nothing else uses it, is deleted with its access. The app can also be removed in
 * Calendly's own settings.
 */
export async function routeDisconnectOp(ctx: Ctx, args: { site?: string | undefined; action?: string | undefined }): Promise<Result> {
  checkBooking(args.action);
  const t = await siteRefOf(ctx, args.site);
  const r = await bookingCalendly(t);
  if (!r || r.kind !== "calendly" || !r.connection) {
    return { ok: true, site: t.siteId, action: "booking", changed: false, next: "The Booking agent doesn't book through Calendly; nothing changed." };
  }
  const after = await setConnectionRoute(t, { agent: "booking", connectionId: "" });
  const still = after.connections.find((c) => c.id === r.connection?.id);
  const unused = still && still.usedBy.agents.length === 0 && still.usedBy.actionTypes.length === 0 && !still.isDefault;
  if (unused) await deleteConnection(t, still.id);
  return {
    ok: true,
    site: t.siteId,
    action: "booking",
    changed: true,
    deleted_connection: unused ? { id: still.id, name: still.name } : null,
    next: unused
      ? "Calendly is disconnected. You can also remove NxisAI from the connected apps in your Calendly settings."
      : "The Booking agent no longer books through Calendly. The Calendly connection is kept: other routes still use it.",
  };
}

// ── Commands ────────────────────────────────────────────────────────────────

/** @returns The bind payload in words. */
function boundLines(p: Result): string {
  const lines = [
    `Bookings go to Calendly: ${plainText(String(p["event_type"] ?? ""))}.`,
    "Availability checks are on.",
  ];
  return lines.join("\n");
}

/** @returns The status payload in words. */
function statusLines(p: Result): string {
  if (p["status"] === "not_set_up") return `The Booking agent has no route yet. ${String(p["next"])}`;
  if (p["status"] === "not_calendly") return "The Booking agent doesn't book through Calendly.";
  const rows: Array<[string, string]> = [
    ["Provider", "Calendly"],
    ["Account", plainText(String(p["account"] ?? ""))],
    ["Event type", plainText(String(p["event_type"] ?? ""))],
    ["Status", p["problem"] ? String(p["next"]) : "Connected"],
  ];
  return rows.map(([k, v]) => `  ${k.padEnd(12)}${v}`).join("\n");
}

/** Runs `nxis connections create --calendly [--name <name>] [--event-type <name|uri>]`. */
export async function cmdConnectionsCreateCalendly(ctx: Ctx, args: CalendlyArgs, deps: CalendlyDeps = {}): Promise<void> {
  const p = await createCalendlyOp(ctx, args, deps);
  ctx.io.emit(p, () => {
    const c = p["connection"] as Result;
    const cal = (c["calendly"] ?? {}) as Result;
    return [`Created ${bold(plainText(String(c["name"])))}: Calendly, ${plainText(String(cal["event_type_name"] ?? ""))}.`, String(p["next"])].join("\n");
  });
}

/** Runs `nxis actions bind booking --gateway calendly [--event-type <name|uri>]`. */
export async function cmdBindCalendly(ctx: Ctx, args: CalendlyArgs, deps: CalendlyDeps = {}): Promise<void> {
  const p = await bindCalendlyOp(ctx, args, deps);
  ctx.io.emit(p, () => boundLines(p));
}

/** Runs `nxis actions route status|test|disconnect [booking]`. */
export async function cmdActionsRoute(ctx: Ctx, sub: string | undefined, action: string | undefined): Promise<void> {
  switch (sub) {
    case "status": {
      const p = await routeStatusOp(ctx, { action });
      ctx.io.emit(p, () => statusLines(p));
      return;
    }
    case "test": {
      const p = await routeTestOp(ctx, { action });
      if (p["ok"] !== true) {
        const { ok: _ok, ...details } = p;
        throw needsUser(String(p["next"] ?? p["detail"] ?? "The test failed."), "route_test_failed", details);
      }
      ctx.io.emit(p, () => `Calendly answered: ${String(p["open_slots"])} open time${p["open_slots"] === 1 ? "" : "s"} on ${String(p["checked_date"] ?? "the day checked")}.`);
      return;
    }
    case "disconnect": {
      const p = await routeDisconnectOp(ctx, { action });
      ctx.io.emit(p, () => String(p["next"]));
      return;
    }
    default:
      throw new CliError("Try `nxis actions route status|test|disconnect [booking]`.", { reason: "unknown_command" });
  }
}

export { calendlyJson };
