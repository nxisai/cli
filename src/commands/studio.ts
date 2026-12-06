/**
 * `nxis studio` — test the site's hosted agents as visitors get them, from the terminal.
 *
 * @remarks
 * Studio runs the site's real agents (the on-page assistant, its guardrails, NxisAI's
 * instructions, the handoffs to specialists) for a test session, and records what they did. A test
 * never reaches transcripts or analytics, never pings the site's team, and is billed on the Test
 * line of the organization's usage.
 *
 * - `start` starts a test session (which agents take part, where the visitor arrives, their local
 *   time and device) and saves it for the next commands. `ask` asks one question as the visitor
 *   and prints the answer with "How it answered": the searches and the records they cited,
 *   handoffs, guardrails, tokens and time. `events` prints the session's AG-UI events, and
 *   `chats` the questions asked in it.
 * - Test sets are saved questions with what should happen (`sets`, `set show|create|update|delete`).
 *   `run` shows the estimate, asks, runs the set on NxisAI's side (closing the terminal doesn't
 *   stop it), and prints pass or fail per test with what was expected and what the agent did. It
 *   exits 1 when a test fails, so CI can run it.
 * - Compare (`compare`, `start --draft`, `run --draft`, `save-draft`) tests unsaved settings next
 *   to the live ones, and saves exactly what was compared.
 *
 * The session token is a credential: it stays in the CLI's private state file, is renewed with the
 * same session id when it nears expiry, and is never printed, never in `--json`, and never in a
 * tool result. Commands and tools name a session by its id.
 *
 * The operations here return their result rather than print it, so `nxis mcp serve`'s tools
 * (`src/tools/studio.ts`) answer with the same objects `--json` prints.
 */

import { readFileSync } from "node:fs";
import { bool, list, num, str, type Flags } from "../args.js";
import { endpointKey } from "../config.js";
import type { Ctx } from "../context.js";
import { CliError, failed, needsUser } from "../errors.js";
import { cannotAsk, refused, type Guide } from "../guide.js";
import { bold, dim, plainText } from "../output.js";
import { confirmOrStop, terminalAsker, type Asker } from "../prompt.js";
import { isDryRun } from "../trace.js";
import {
  CHECK_KINDS,
  createTestSet,
  deleteTestSet,
  describeCheck,
  estimateRun,
  getEdgeEvents,
  getEdgeRun,
  getRun,
  getTestSet,
  listRuns,
  listTestSets,
  postEdgeRun,
  saveDraft,
  setName,
  startRun,
  startStudioSession,
  updateTestSet,
  type CheckKind,
  type EdgeRun,
  type SeqEvent,
  type StartedSession,
  type StudioApi,
  type StudioCheck,
  type StudioEstimate,
  type StudioRun,
  type StudioTestCase,
  type StudioTestSet,
  type TestSetInput,
} from "../api/studio.js";
import { getAgentConfig, camelKeys } from "../api/agent-config.js";
import {
  currentStudioSession,
  loadStudioSession,
  saveStudioSession,
  type StoredStudioSession,
  type StudioDraft,
  type StudioStartRequest,
  type StudioVisitor,
} from "../studio-sessions.js";
import { count, short, stepLines, stepsJson, summarize, type Steps } from "../studio-steps.js";
import { target } from "./hosted-agents.js";

type Json = Record<string, unknown>;

/** A result: the `--json` object, and the text a person reads. */
export interface Out {
  json: Json;
  human: () => string;
}

/** Usage, per subcommand. */
export const USAGE = {
  start:
    "`nxis studio start [--agent <id>] [--active <ids>] [--page <path>] [--now <time>] [--time-zone <zone>] [--device desktop|phone] [--draft <config.json>]`",
  ask: '`nxis studio ask "<question>" [--session <id>]`',
  events: "`nxis studio events [--after <n>] [--follow] [--session <id>]`",
  chats: "`nxis studio chats [--session <id>]`",
  sets: "`nxis studio sets`",
  set: "`nxis studio set show <set>`, `nxis studio set create <file.json> [--name <text>]`, `nxis studio set update <set> <file.json> [--name <text>]` or `nxis studio set delete <set> [--yes]`",
  run: "`nxis studio run <set> [--draft <config.json>] [--yes] [--no-wait]`",
  runs: "`nxis studio runs <set> [<run-id>]`",
  compare: '`nxis studio compare --draft <config.json> "<question>"`',
  saveDraft: "`nxis studio save-draft <config.json> --digest <digest> [--base-version <n>] [--yes]`",
} as const;

/** Renew a session this close to its expiry. */
const RENEW_WITHIN_MS = 60_000;

/** How often a wait reads again, in ms; tests make them short. */
export const STUDIO_POLL = { askMs: 750, runMs: 3_000, followMs: 2_000 };

/** How long `ask` waits for an answer by default, in minutes. */
const ASK_TIMEOUT_MIN = 3;

/** How long `run` waits for a set by default, in minutes. */
const RUN_TIMEOUT_MIN = 30;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Where, and as whom ────────────────────────────────────────────────────────

/** The sites API for the current (or given) site, and the endpoints a session is bound to. */
interface Where {
  api: StudioApi;
  endpoints: string;
}

/** @returns The context acting on this site, when one is given. */
export function scoped(ctx: Ctx, site: string | undefined): Ctx {
  return site?.trim() ? { ...ctx, siteOverride: site.trim() } : ctx;
}

async function where(ctx: Ctx): Promise<Where> {
  const t = await target(ctx);
  return { api: { config: ctx.config, token: t.token, orgId: t.orgId, siteId: t.siteId }, endpoints: endpointKey(ctx.config.endpoints) };
}

// ── Sessions ──────────────────────────────────────────────────────────────────

/** What `start` takes. */
export interface StartArgs {
  agent?: string | undefined;
  active?: string[] | undefined;
  page?: string | undefined;
  now?: string | undefined;
  time_zone?: string | undefined;
  device?: string | undefined;
  /** Phase 3: test these unsaved settings in this session only. */
  draft?: StudioDraft | undefined;
}

/** @returns The agents, from `--active a,b --active c`. */
function agentList(values: string[] | undefined): string[] {
  return [...new Set((values ?? []).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean))];
}

/**
 * @returns What to ask StartStudioSession, checked.
 * @throws CliError `invalid_device`, `invalid_page`, `invalid_now` (exit 1) before anything is sent.
 */
export function startRequest(args: StartArgs): StudioStartRequest {
  const visitor: Partial<StudioVisitor> = {};
  if (args.page !== undefined) {
    const page = args.page.trim();
    if (!page.startsWith("/") || page.length > 512 || /\s/.test(page)) {
      throw failed("--page takes a path on the site, starting with /, such as /events/jazz (at most 512 characters).", "invalid_page", { flag: "--page" });
    }
    visitor.page_path = page;
  }
  if (args.now !== undefined) {
    const now = args.now.trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(now) || Number.isNaN(Date.parse(now))) {
      throw failed("--now takes the visitor's local date and time with its offset, such as 2027-06-05T19:30:00-06:00.", "invalid_now", { flag: "--now" });
    }
    visitor.now = now;
  }
  if (args.time_zone !== undefined && args.time_zone.trim()) visitor.time_zone = args.time_zone.trim();
  if (args.device !== undefined) {
    const d = args.device.trim().toLowerCase();
    if (d !== "desktop" && d !== "phone") throw failed("--device takes desktop or phone.", "invalid_device", { flag: "--device", allowed: ["desktop", "phone"] });
    visitor.device = d;
  }
  return {
    active_agents: agentList(args.active),
    starting_agent: args.agent?.trim() ?? "",
    visitor,
    ...(args.draft ? { draft: args.draft } : {}),
  };
}

function stored(w: Where, req: StudioStartRequest, s: StartedSession, prior?: StoredStudioSession): StoredStudioSession {
  const now = Date.now();
  return {
    session_id: s.session_id,
    token: s.token,
    expire_time: s.expire_time,
    endpoints: w.endpoints,
    org_id: w.api.orgId,
    site_id: w.api.siteId,
    edge_site: s.edge_site,
    edge_url: s.edge_url,
    active_agents: s.active_agents,
    starting_agent: s.starting_agent,
    visitor: s.visitor,
    draft: s.draft,
    request: req,
    chats: prior?.chats ?? [],
    created_at: prior?.created_at ?? now,
    used_at: now,
  };
}

/** Starts a new session and saves it; `current` makes it the site's default. */
async function newSession(w: Where, req: StudioStartRequest, current: boolean): Promise<StoredStudioSession> {
  const s = stored(w, req, await startStudioSession(w.api, req));
  saveStudioSession(s, { current });
  return s;
}

/** @returns The session, renewed with the same id when it is close to expiring (or `force`). */
async function renewed(w: Where, s: StoredStudioSession, force = false): Promise<StoredStudioSession> {
  if (!force && s.expire_time - Date.now() > RENEW_WITHIN_MS) return s;
  const next = stored(w, s.request, await startStudioSession(w.api, s.request, s.session_id), s);
  saveStudioSession(next);
  return next;
}

/**
 * @returns The session to use: the one named, else the site's current one, else (with
 * `autoStart`) a new one with the defaults.
 * @throws CliError `studio_session_not_found` (exit 2) for an id this CLI didn't start here, and
 * `no_studio_session` (exit 2) when there is none and none may be started.
 */
async function sessionFor(ctx: Ctx, w: Where, id: string | undefined, autoStart: boolean): Promise<StoredStudioSession> {
  if (id?.trim()) {
    const s = loadStudioSession(id.trim(), { endpoints: w.endpoints, orgId: w.api.orgId, siteId: w.api.siteId });
    if (!s) {
      throw needsUser(
        `No test session ${plainText(id)} was started from this CLI for this site. \`nxis studio start\` starts one.`,
        "studio_session_not_found",
        { session_id: id },
      );
    }
    return renewed(w, s);
  }
  const current = currentStudioSession({ endpoints: w.endpoints, orgId: w.api.orgId, siteId: w.api.siteId });
  if (current) return renewed(w, current);
  if (!autoStart) throw needsUser("No test session yet. `nxis studio start` starts one.", "no_studio_session");
  ctx.io.note("Starting a test session with every agent the site has on (`nxis studio start` picks them).");
  return newSession(w, startRequest({}), true);
}

/**
 * Calls the edge with the session, renewing it once if the edge says it expired.
 *
 * @throws CliError `studio_unavailable` when the deployment has no Studio edge; and what `run` throws.
 */
async function onEdge<T>(w: Where, s: StoredStudioSession, run: (s: StoredStudioSession) => Promise<T>): Promise<{ value: T; session: StoredStudioSession }> {
  if (!s.edge_url) {
    throw failed("Studio isn't available for this site right now. Your agents are unaffected.", "studio_unavailable");
  }
  try {
    return { value: await run(s), session: s };
  } catch (err) {
    if (!(err instanceof CliError) || err.reason !== "studio_session_expired") throw err;
    const next = await renewed(w, s, true);
    return { value: await run(next), session: next };
  }
}

/** @returns A session as `--json` and the tools show it: never the token. */
export function sessionJson(s: StoredStudioSession): Json {
  return {
    session_id: s.session_id,
    org: s.org_id,
    site: s.site_id,
    starting_agent: s.starting_agent,
    active_agents: s.active_agents,
    visitor: s.visitor,
    expire_time: new Date(s.expire_time).toISOString(),
    billed_on: "test",
    can_ask: Boolean(s.edge_url),
    draft: s.draft,
  };
}

function visitorText(v: StudioVisitor): string {
  return `on ${v.page_path || "/"}, ${v.device}, ${v.now ? `at ${v.now}` : "now"}${v.time_zone ? ` (${v.time_zone})` : ""}`;
}

function sessionText(s: StoredStudioSession, verb: string): string {
  const lines = [
    `${verb} test session ${bold(s.session_id)}.`,
    `  Starting agent  ${s.starting_agent || "(the service's default)"}`,
    `  Active agents   ${s.active_agents.join(", ") || "(every agent the site has on)"}`,
    `  Visitor         ${visitorText(s.visitor)}`,
  ];
  if (s.draft) {
    lines.push(`  Draft           unsaved changes to ${s.draft.changed.join(", ") || "the settings"}, from version ${s.draft.base_version}`);
    lines.push(`                  digest ${s.draft.digest}`);
  }
  lines.push(dim("Answers are tests: billed on the Test line, never in transcripts. `nxis studio ask \"…\"` asks as the visitor."));
  if (!s.edge_url) lines.push("Studio isn't available for this site right now, so questions can't be asked yet.");
  return lines.join("\n");
}

/** `nxis studio start` and `nxis_studio_start`. */
export async function startOp(ctx: Ctx, args: StartArgs): Promise<Out> {
  const req = startRequest(args);
  const w = await where(ctx);
  const s = await newSession(w, req, true);
  return { json: { ok: true, ...sessionJson(s) }, human: () => sessionText(s, "Started") };
}

// ── Asking ────────────────────────────────────────────────────────────────────

/** The events of one answer, from the session's sequence number `after` up to `last` (or the end). */
async function answerEvents(w: Where, s: StoredStudioSession, after: number, last: number | null): Promise<{ events: SeqEvent[]; session: StoredStudioSession }> {
  const out: SeqEvent[] = [];
  let cursor = after;
  let session = s;
  for (let page = 0; page < 200; page++) {
    const r = await onEdge(w, session, (x) => getEdgeEvents(x, cursor));
    session = r.session;
    const fresh = r.value.events.filter((e) => e.seq > cursor && (last === null || e.seq <= last));
    out.push(...fresh);
    const top = r.value.events.reduce((m, e) => Math.max(m, e.seq), cursor);
    if (!r.value.events.length || top <= cursor || (last !== null && top >= last) || top >= r.value.last) break;
    cursor = top;
  }
  return { events: out, session };
}

/** What one answer was. */
export interface Answer {
  session_id: string;
  run_id: string;
  question: string;
  answer: string;
  status: "done" | "failed";
  error: string | null;
  steps: Steps;
  usage: { prompt_tokens: number; output_tokens: number; ms: number };
}

/**
 * Asks one question in a session and waits for the answer.
 *
 * @throws CliError `studio_answer_pending` (exit 2) when the answer takes longer than `timeoutMs`;
 * and what the edge calls throw.
 */
async function askIn(ctx: Ctx, w: Where, s0: StoredStudioSession, question: string, timeoutMs: number): Promise<Answer> {
  const posted = await onEdge(w, s0, (x) => postEdgeRun(x, question));
  let s = posted.session;
  const { run_id, after } = posted.value;
  s.chats.push({ run_id, question: short(question, 500), asked_at: Date.now(), after });
  saveStudioSession(s);

  const started = Date.now();
  let run: EdgeRun;
  let delay = STUDIO_POLL.askMs;
  for (;;) {
    const r = await onEdge(w, s, (x) => getEdgeRun(x, run_id));
    s = r.session;
    run = r.value;
    if (run.status !== "running") break;
    if (Date.now() - started > timeoutMs) {
      throw needsUser(
        "The agents are still answering. `nxis studio events --follow` shows the answer as it arrives.",
        "studio_answer_pending",
        { session_id: s.session_id, run_id, after },
      );
    }
    await sleep(delay);
    delay = Math.min(delay * 1.5, STUDIO_POLL.askMs * 4);
  }

  const read = await answerEvents(w, s, run.first_seq !== null ? Math.max(0, run.first_seq - 1) : after, run.last_seq);
  s = read.session;
  const steps = summarize(read.events);
  const answer = run.answer || steps.text;
  const chat = s.chats.find((c) => c.run_id === run_id);
  if (chat) {
    chat.status = run.status;
    chat.answer = short(answer || run.error, 200);
    if (run.last_seq !== null) chat.last_seq = run.last_seq;
  }
  saveStudioSession(s);
  return {
    session_id: s.session_id,
    run_id,
    question,
    answer,
    status: run.status === "failed" ? "failed" : "done",
    error: run.status === "failed" ? run.error || "The test didn't finish." : null,
    steps,
    usage: run.usage ?? { prompt_tokens: steps.prompt_tokens, output_tokens: steps.output_tokens, ms: steps.ms },
  };
}

/** @returns An answer as `--json` and the tools give it. */
function answerJson(a: Answer): Json {
  return {
    session_id: a.session_id,
    run_id: a.run_id,
    question: a.question,
    status: a.status,
    answer: a.answer,
    error: a.error,
    steps: stepsJson(a.steps),
    usage: a.usage,
  };
}

function wrap(textIn: string, width: number, indent = ""): string[] {
  const out: string[] = [];
  for (const para of plainTextLines(textIn)) {
    let line = "";
    for (const word of para.split(" ")) {
      if (line && (line + " " + word).length > width) {
        out.push(indent + line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    out.push(indent + line);
  }
  return out;
}

/** @returns The text's lines, each cleaned of control characters. */
function plainTextLines(s: string): string[] {
  return s.split(/\r?\n/).map((l) => plainText(l));
}

function answerText(a: Answer): string {
  const lines: string[] = [];
  if (a.status === "failed") lines.push(`The test didn't finish: ${a.error}`);
  lines.push(...wrap(a.answer || "(no words: see How it answered)", 96));
  lines.push("", bold("How it answered"));
  for (const l of stepLines(a.steps, a.usage)) lines.push(`  ${l}`);
  lines.push(dim(`Session ${a.session_id}, run ${a.run_id}. \`nxis studio events\` shows every event.`));
  return lines.join("\n");
}

/** What `ask` takes. */
export interface AskArgs {
  question: string;
  session?: string | undefined;
  /** Minutes. */
  timeout?: number | undefined;
}

/** `nxis studio ask` and `nxis_studio_ask`. */
export async function askOp(ctx: Ctx, args: AskArgs): Promise<Out> {
  const question = args.question.trim();
  if (!question) throw failed(`What should the visitor ask? ${USAGE.ask}.`, "missing_question");
  if (question.length > 2000) throw failed("A question is at most 2,000 characters.", "question_too_long", { limit: 2000, length: question.length });
  const w = await where(ctx);
  const s = await sessionFor(ctx, w, args.session, true);
  const a = await askIn(ctx, w, s, question, (args.timeout ?? ASK_TIMEOUT_MIN) * 60_000);
  return { json: { ok: a.status === "done", ...answerJson(a) }, human: () => answerText(a) };
}

// ── Events and chats ──────────────────────────────────────────────────────────

/** @returns One event as a line a person reads. */
export function eventLine(e: SeqEvent): string {
  const ev = e.event;
  const type = typeof ev["type"] === "string" ? ev["type"] : "?";
  const bits: string[] = [];
  for (const key of ["agent", "name", "stepName", "toolCallName"]) {
    if (typeof ev[key] === "string" && ev[key]) bits.push(plainText(ev[key] as string));
  }
  if (typeof ev["delta"] === "string") bits.push(`"${short(ev["delta"], 100)}"`);
  const result = ev["result"] as Json | undefined;
  if (result && typeof result["outcome"] === "string") bits.push(plainText(result["outcome"]));
  if (ev["value"] !== undefined) bits.push(short(JSON.stringify(ev["value"]), 140));
  if (typeof ev["content"] === "string") bits.push(short(ev["content"], 140));
  return `${String(e.seq).padStart(5)}  ${type}${bits.length ? `  ${bits.join("  ")}` : ""}`;
}

/** What `events` takes. */
export interface EventsArgs {
  session?: string | undefined;
  after?: number | undefined;
}

/** `nxis_studio_events`, and `nxis studio events` without `--follow`: one page or more after `after`. */
export async function eventsOp(ctx: Ctx, args: EventsArgs): Promise<{ session_id: string; events: SeqEvent[]; last: number }> {
  const w = await where(ctx);
  const s = await sessionFor(ctx, w, args.session, false);
  const after = Math.max(0, Math.floor(args.after ?? 0));
  const r = await answerEvents(w, s, after, null);
  const last = r.events.reduce((m, e) => Math.max(m, e.seq), after);
  return { session_id: r.session.session_id, events: r.events, last };
}

/** Options for {@link cmdStudioEvents}. */
export interface EventsCommandArgs extends EventsArgs {
  follow?: boolean;
  /** Stops following; tests set it. */
  signal?: AbortSignal;
  /** Where a person's lines go while following; stdout outside tests. */
  write?: (line: string) => void;
  /** Minutes to follow; unset: until Ctrl-C. */
  timeout?: number | undefined;
}

/**
 * `nxis studio events`: the session's events, one per line. With `--json`, one JSON object per
 * line (`{ seq, event }`), then `{ ok, session_id, last }`.
 */
export async function cmdStudioEvents(ctx: Ctx, args: EventsCommandArgs): Promise<void> {
  const write = args.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const out = (e: SeqEvent) => (ctx.io.json ? ctx.io.event?.({ seq: e.seq, event: e.event }) : write(eventLine(e)));
  let page = await eventsOp(ctx, args);
  page.events.forEach(out);
  if (!args.follow) {
    if (ctx.io.json) ctx.io.event?.({ ok: true, session_id: page.session_id, last: page.last });
    else if (!page.events.length) write(`No events after ${page.last} yet.`);
    return;
  }
  const stopAt = args.timeout ? Date.now() + args.timeout * 60_000 : Infinity;
  const controller = new AbortController();
  const stop = () => controller.abort();
  args.signal?.addEventListener("abort", stop, { once: true });
  process.once("SIGINT", stop);
  ctx.io.note("Following; Ctrl-C stops.");
  try {
    while (!controller.signal.aborted && Date.now() < stopAt) {
      await sleep(STUDIO_POLL.followMs);
      if (controller.signal.aborted) break;
      page = await eventsOp(ctx, { session: page.session_id, after: page.last });
      page.events.forEach(out);
    }
  } finally {
    process.removeListener("SIGINT", stop);
  }
  if (ctx.io.json) ctx.io.event?.({ ok: true, session_id: page.session_id, last: page.last });
}

/** `nxis studio chats`: the questions asked in the session from this CLI, kept 7 days. */
export async function chatsOp(ctx: Ctx, args: { session?: string | undefined }): Promise<Out> {
  const w = await where(ctx);
  const s = await sessionFor(ctx, w, args.session, false);
  const chats = s.chats.map((c) => ({
    run_id: c.run_id,
    question: c.question,
    asked_at: new Date(c.asked_at).toISOString(),
    status: c.status ?? "running",
    answer: c.answer ?? null,
    after: c.after,
    last_seq: c.last_seq ?? null,
  }));
  return {
    json: { ok: true, session_id: s.session_id, chats, kept_days: 7 },
    human: () => {
      if (!chats.length) return `No questions asked in test session ${s.session_id} yet. \`nxis studio ask "…"\` asks one.`;
      const lines = chats.map((c) => `${c.asked_at.slice(0, 16).replace("T", " ")}  ${short(c.question, 60)}\n    ${dim(short(c.answer ?? c.status, 90))}`);
      return [`Test session ${s.session_id}:`, ...lines, dim("Test chats are kept 7 days after their last message.")].join("\n");
    },
  };
}

// ── Test-set files ────────────────────────────────────────────────────────────

/** @returns The JSON in a file, or stdin for `-`. */
function readJsonFile(file: string, what: string, reason: string): unknown {
  const from = file === "-" ? "stdin" : file;
  let raw: string;
  try {
    raw = readFileSync(file === "-" ? 0 : file, "utf8");
  } catch (err) {
    throw failed(`Could not read the ${what} from ${from}: ${(err as Error).message}`, reason, { file: from });
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw failed(`The ${what} in ${from} is not JSON: ${(err as Error).message}`, reason, { file: from });
  }
}

function invalidSet(field: string, why: string): never {
  throw failed(`Test set: ${field} ${why}.`, "invalid_test_set", { field });
}

/** @returns A check from a file or a tool's arguments, checked. */
export function checkOf(raw: unknown, field: string): StudioCheck {
  const c = camelKeys(raw) as Json;
  if (!c || typeof c !== "object" || Array.isArray(c)) return invalidSet(field, "must be an object such as {\"kind\": \"handed_off\", \"agent\": \"booking\"}");
  const given = typeof c["kind"] === "string" ? c["kind"].trim().toLowerCase().replace(/^studio_check_/, "") : "";
  if (!(CHECK_KINDS as readonly string[]).includes(given)) {
    return invalidSet(`${field}.kind`, `must be one of ${CHECK_KINDS.join(", ")}`);
  }
  const kind = given as CheckKind;
  const arg = (key: "type" | "agent" | "form", required: boolean): string | undefined => {
    const v = c[key];
    if (v === undefined || v === null || v === "") {
      if (required) invalidSet(`${field}.${key}`, `is needed for ${kind}`);
      return undefined;
    }
    if (typeof v !== "string" || !v.trim() || v.length > 200) return invalidSet(`${field}.${key}`, "must be text, at most 200 characters");
    return v.trim();
  };
  const type = kind === "searched_type" || kind === "cited_type" ? arg("type", true) : undefined;
  const agent = kind === "handed_off" ? arg("agent", true) : undefined;
  const form = kind === "opened_form" ? arg("form", false) : undefined;
  if (c["negate"] !== undefined && typeof c["negate"] !== "boolean") invalidSet(`${field}.negate`, "must be true or false");
  return { kind, ...(type ? { type } : {}), ...(agent ? { agent } : {}), ...(form ? { form } : {}), negate: c["negate"] === true };
}

/** @returns A case from a file or a tool's arguments, checked. */
export function caseOf(raw: unknown, field: string): StudioTestCase {
  const c = camelKeys(raw) as Json;
  if (!c || typeof c !== "object" || Array.isArray(c)) return invalidSet(field, "must be an object with a question and its checks");
  const question = typeof c["question"] === "string" ? c["question"].trim() : "";
  if (!question) invalidSet(`${field}.question`, "is needed");
  if (question.length > 2000) invalidSet(`${field}.question`, "is at most 2,000 characters");
  const checks = c["checks"];
  if (!Array.isArray(checks) || checks.length === 0) invalidSet(`${field}.checks`, "needs at least one check");
  const active = c["activeAgents"];
  if (active !== undefined && (!Array.isArray(active) || active.some((a) => typeof a !== "string"))) invalidSet(`${field}.active_agents`, "must be a list of agent ids");
  const v = c["visitor"];
  let visitor: Partial<StudioVisitor> = {};
  if (v !== undefined) {
    if (!v || typeof v !== "object" || Array.isArray(v)) invalidSet(`${field}.visitor`, "must be an object");
    const vo = v as Json;
    try {
      visitor = startRequest({
        ...(typeof vo["pagePath"] === "string" ? { page: vo["pagePath"] } : {}),
        ...(typeof vo["now"] === "string" ? { now: vo["now"] } : {}),
        ...(typeof vo["timeZone"] === "string" ? { time_zone: vo["timeZone"] } : {}),
        ...(typeof vo["device"] === "string" ? { device: vo["device"] } : {}),
      }).visitor;
    } catch (err) {
      invalidSet(`${field}.visitor`, (err as Error).message.replace(/^--\S+ /, "").replace(/\.$/, ""));
    }
  }
  return {
    case_id: typeof c["caseId"] === "string" ? c["caseId"] : "",
    question,
    starting_agent: typeof c["startingAgent"] === "string" ? c["startingAgent"].trim() : "",
    active_agents: agentList(active as string[] | undefined),
    visitor,
    checks: (checks as unknown[]).map((ch, i) => checkOf(ch, `${field}.checks[${i}]`)),
    note: typeof c["note"] === "string" ? c["note"] : "",
  };
}

/** @returns A set from a file's JSON: `{ "display_name", "cases": [...] }`, or a list of cases. */
export function setOf(raw: unknown, name: string | undefined): { display_name: string; cases: StudioTestCase[] } {
  const body = Array.isArray(raw) ? { cases: raw } : (raw as Json);
  if (!body || typeof body !== "object") invalidSet("(file)", "must be an object with cases, or a list of cases");
  const cases = (body as Json)["cases"];
  if (!Array.isArray(cases) || cases.length === 0) invalidSet("cases", "needs at least one case");
  const fromFile = (body as Json)["display_name"] ?? (body as Json)["displayName"] ?? (body as Json)["name"];
  const display = (name ?? (typeof fromFile === "string" ? fromFile : "")).trim();
  return { display_name: display, cases: (cases as unknown[]).map((c, i) => caseOf(c, `cases[${i}]`)) };
}

// ── Test sets ─────────────────────────────────────────────────────────────────

/**
 * @returns The set a reference names: its resource name, its id, or its name (any case).
 * @throws CliError `set_not_found` (exit 1), `ambiguous_set` (exit 1).
 */
async function resolveSet(w: Where, ref: string): Promise<StudioTestSet> {
  const r = ref.trim();
  if (!r) throw failed(`Which test set? \`nxis studio sets\` lists them.`, "missing_set");
  if (r.includes("/studioTestSets/")) return getTestSet(w.api, r);
  const sets = await listTestSets(w.api);
  const byId = sets.find((s) => s.id === r);
  if (byId) return byId.cases.length ? byId : getTestSet(w.api, byId.name);
  const byName = sets.filter((s) => s.display_name.toLowerCase() === r.toLowerCase());
  if (byName.length > 1) {
    throw failed(`More than one test set is named "${plainText(r)}". Name it by id: ${byName.map((s) => s.id).join(", ")}.`, "ambiguous_set", {
      sets: byName.map((s) => s.id),
    });
  }
  const one = byName[0];
  if (!one) {
    throw failed(
      `No test set "${plainText(r)}" on this site.${sets.length ? ` It has ${sets.map((s) => `"${plainText(s.display_name || s.id)}"`).join(", ")}.` : " It has none yet."}`,
      "set_not_found",
      { set: r, sets: sets.map((s) => ({ id: s.id, display_name: s.display_name })) },
    );
  }
  return one.cases.length ? one : getTestSet(w.api, one.name);
}

/** @returns A run's summary in one line. */
function runSummary(r: StudioRun): string {
  if (r.state === "running") return `running, ${r.passed + r.failed + r.errored} of ${r.total} done`;
  const parts = [`${r.passed} of ${r.total} passed`];
  if (r.failed) parts.push(`${r.failed} failed`);
  if (r.errored) parts.push(`${r.errored} didn't run`);
  if (r.state === "cancelled") parts.push("cancelled");
  return parts.join(", ");
}

/** @returns A set as `--json` and the tools give it. */
function setJson(s: StudioTestSet, withCases: boolean): Json {
  return {
    id: s.id,
    name: s.name,
    display_name: s.display_name,
    case_count: s.cases.length,
    ...(withCases ? { cases: s.cases, etag: s.etag } : {}),
    create_time: s.create_time,
    update_time: s.update_time,
    last_run: s.last_run ? runJson(s.last_run, false) : null,
  };
}

/** @returns A run as `--json` and the tools give it. */
export function runJson(r: StudioRun, withResults = true): Json {
  const { results, ...rest } = r;
  return { ...rest, ...(withResults ? { results } : {}) };
}

/** `nxis studio sets` and `nxis_studio_sets` without a set. */
export async function setsOp(ctx: Ctx): Promise<Out> {
  const w = await where(ctx);
  const sets = await listTestSets(w.api);
  return {
    json: { ok: true, site: w.api.siteId, sets: sets.map((s) => setJson(s, false)) },
    human: () => {
      if (!sets.length) return "No test sets on this site yet. `nxis studio set create <file.json>` makes one.";
      return sets
        .map((s) => `${bold(s.display_name || s.id)}  ${dim(s.id)}\n    ${s.cases.length ? `${s.cases.length} tests` : ""}${s.last_run ? `${s.cases.length ? "; " : ""}last run ${runSummary(s.last_run)}` : s.cases.length ? "; never run" : "never run"}`)
        .join("\n");
    },
  };
}

function caseLines(c: StudioTestCase, i: number): string[] {
  const lines = [`${String(i + 1).padStart(3)}. ${short(c.question, 90)}  ${dim(c.case_id)}`];
  const setup = [c.starting_agent ? `starts with ${c.starting_agent}` : "", c.active_agents.length ? `agents ${c.active_agents.join(", ")}` : ""].filter(Boolean);
  if (setup.length) lines.push(`       ${dim(setup.join("; "))}`);
  for (const ch of c.checks) lines.push(`       - ${describeCheck(ch)}`);
  return lines;
}

/** `nxis studio set show` and `nxis_studio_sets` with a set. */
export async function setShowOp(ctx: Ctx, ref: string): Promise<Out> {
  const w = await where(ctx);
  const s = await resolveSet(w, ref);
  return {
    json: { ok: true, set: setJson(s, true) },
    human: () =>
      [
        `${bold(s.display_name || s.id)}  ${dim(s.id)}`,
        ...s.cases.flatMap(caseLines),
        s.last_run ? `Last run: ${runSummary(s.last_run)}.` : "Never run. `nxis studio run <set>` runs it.",
      ].join("\n"),
  };
}

/** What saving a set takes: the set to update (none: create), and its new name and cases. */
export interface SaveSetArgs {
  set?: string | undefined;
  display_name?: string | undefined;
  cases: StudioTestCase[];
}

/** `nxis studio set create|update` and `nxis_studio_save_set`. */
export async function saveSetOp(ctx: Ctx, args: SaveSetArgs): Promise<Out> {
  if (!args.cases.length) invalidSet("cases", "needs at least one case");
  const w = await where(ctx);
  let saved: StudioTestSet;
  let created: boolean;
  if (args.set) {
    const current = await resolveSet(w, args.set);
    const input: TestSetInput = { display_name: args.display_name?.trim() || current.display_name, cases: args.cases };
    saved = await updateTestSet(w.api, current.name, current.etag, input);
    created = false;
  } else {
    const display = args.display_name?.trim();
    if (!display) throw failed("A new test set needs a name: --name, or \"display_name\" in the file.", "missing_name");
    saved = await createTestSet(w.api, { display_name: display, cases: args.cases });
    created = true;
  }
  return {
    json: { ok: true, created, set: setJson(saved, true) },
    human: () => `${created ? "Created" : "Saved"} the test set ${bold(saved.display_name)} (${saved.id}) with ${saved.cases.length} tests. \`nxis studio run ${saved.id}\` runs it.`,
  };
}

/** `nxis studio set delete`: asks first. */
export async function setDeleteOp(ctx: Ctx, ref: string, opts: { yes: boolean; asker: Asker }): Promise<Out> {
  const w = await where(ctx);
  const s = await resolveSet(w, ref);
  if (!opts.yes && !isDryRun()) {
    await confirmOrStop(opts.asker, {
      summary: `Delete the test set "${plainText(s.display_name || s.id)}", its ${s.cases.length} tests and its kept results? This can't be undone.`,
      needsYes: "Deleting needs a yes: run it on a terminal, or pass --yes once the user has agreed.",
      question: "Delete it?",
      cancelled: "Nothing was deleted.",
      details: { set: s.id, display_name: s.display_name },
    });
  }
  await deleteTestSet(w.api, s.name);
  return { json: { ok: true, deleted: true, set: s.id }, human: () => `Deleted the test set ${s.display_name || s.id}.` };
}

// ── Running a set ─────────────────────────────────────────────────────────────

/** @returns The estimate as lines a person reads. */
function estimateLines(e: StudioEstimate, setLabel: string, draft: boolean): string[] {
  return [
    `Run the test set "${plainText(setLabel)}"${draft ? " against your unsaved changes" : ""}: ${e.cases} test${e.cases === 1 ? "" : "s"}, ` +
      `about ${count(e.estimated_tokens)} tokens (${e.basis === "recent_runs" ? "from this set's recent runs" : "a typical figure"}).`,
    e.billed_to_credits
      ? `Billed to your organization's credits on the Test line. Free runs left this month: ${e.free_runs_left}.`
      : `Covered by this month's free runs (${e.free_runs_left} left).`,
  ];
}

/** @returns The estimate as `--json` and the tools give it; the estimate token stays out of sight. */
function estimateJson(e: StudioEstimate): Json {
  const { estimate_token: _t, ...rest } = e;
  return rest;
}

/** How a run is agreed to: the terminal's yes, or the person behind an agent. */
export type Approve = (c: {
  summary: string;
  question: string;
  details: Json;
  terminalCommand: string;
  /** What a refusal says was left undone: "Nothing was run." */
  nothing: string;
  /** Why a yes is needed, for a stop without a terminal. */
  needsYes: string;
}) => Promise<void>;

/** @returns An approval on the terminal: `--yes`, else a yes on a terminal, else `confirmation_required`. */
export function terminalApprove(yes: boolean, asker: Asker): Approve {
  return async (c) => {
    if (yes || isDryRun()) return;
    await confirmOrStop(asker, {
      summary: c.summary,
      needsYes: c.needsYes,
      question: c.question,
      cancelled: c.nothing,
      details: c.details,
    });
  };
}

/** @returns An approval through the agent's client: refused when it can't ask the person. */
export function guideApprove(guide: Guide): Approve {
  return async (c) => {
    if (isDryRun()) return;
    if (!guide.interactive) throw cannotAsk(c.summary, c.terminalCommand, c.details);
    const answer = await guide.confirm({ message: c.summary, question: c.question });
    if (!answer.ok) throw refused(guide, answer.why, c.nothing, c.details);
  };
}

/** What `run` takes. */
export interface RunArgs {
  set: string;
  draft?: StudioDraft | undefined;
  approve: Approve;
  /** How long to wait for the results, in ms; 0 returns as soon as the run starts. */
  waitMs: number;
}

/** What a run came to. */
export interface RunOutcome {
  set: StudioTestSet;
  estimate: StudioEstimate;
  run: StudioRun;
  /** False when the wait ran out first. */
  finished: boolean;
}

/**
 * Estimates, asks, starts and follows a set's run.
 *
 * @throws CliError the approval's stop (`confirmation_required`, `cancelled`,
 * `confirmation_unavailable`, `declined_by_user` …), and what the calls throw.
 */
export async function runSetOp(ctx: Ctx, args: RunArgs): Promise<RunOutcome> {
  const w = await where(ctx);
  const set = await resolveSet(w, args.set);
  const label = set.display_name || set.id;
  const estimate = await estimateRun(w.api, set.name, args.draft);
  const summary = estimateLines(estimate, label, Boolean(args.draft)).join("\n");
  await args.approve({
    summary,
    question: `Run ${estimate.cases} test${estimate.cases === 1 ? "" : "s"}?`,
    details: { set: set.id, display_name: set.display_name, estimate: estimateJson(estimate), draft: Boolean(args.draft) },
    terminalCommand: `nxis studio run ${set.id}${args.draft ? " --draft <config.json>" : ""}`,
    nothing: "Nothing was run.",
    needsYes: "It needs a yes: run it on a terminal, or pass --yes once the user has seen the estimate and agreed.",
  });
  let run = await startRun(w.api, set.name, estimate.estimate_token, args.draft);
  const runName = run.name || `${set.name}/runs/${run.run_id}`;
  const started = Date.now();
  let done = -1;
  while (run.state === "running" && Date.now() - started < args.waitMs) {
    const finished = run.passed + run.failed + run.errored;
    if (finished !== done) {
      if (done >= 0 || finished > 0) ctx.io.note(`${finished} of ${run.total || set.cases.length} tests done…`);
      done = finished;
    }
    await sleep(Math.min(STUDIO_POLL.runMs, Math.max(0, args.waitMs - (Date.now() - started))));
    run = await getRun(w.api, runName);
  }
  return { set, estimate, run, finished: run.state !== "running" };
}

/** @returns A run's results, as a person reads them. */
export function runText(label: string, r: StudioRun): string {
  const lines = [`${bold(label)}${r.draft ? " (unsaved changes)" : ""}: ${runSummary(r)}. ${dim(`${count(r.prompt_tokens + r.output_tokens)} tokens`)}`];
  for (const c of r.results) {
    const mark = c.state === "passed" ? "PASS " : c.state === "failed" ? "FAIL " : c.state === "error" ? "ERROR" : c.state.toUpperCase().padEnd(5);
    lines.push(`  ${mark}  ${short(c.question, 88)}`);
    if (c.state === "failed") {
      for (const ch of c.checks.filter((x) => !x.passed)) {
        lines.push(`           Expected: ${ch.expected || describeCheck(ch.check)}`);
        lines.push(`           Observed: ${ch.observed || "(not said)"}`);
      }
      if (c.answer) lines.push(`           Reply: "${short(c.answer, 160)}"`);
    }
    if (c.state === "error" && c.error) lines.push(`           ${c.error}`);
  }
  return lines.join("\n");
}

/**
 * `nxis studio run <set>`: estimate, ask, run, and print each test's result.
 *
 * @throws CliError `tests_failed` (exit 1) when a test failed or didn't run, with the run in the
 * details; `run_pending` (exit 2) when the wait ran out (`--no-wait`, or `--timeout`).
 */
export async function cmdStudioRun(ctx: Ctx, args: RunArgs): Promise<void> {
  const o = await runSetOp(ctx, args);
  const label = o.set.display_name || o.set.id;
  const payload = { set: o.set.id, display_name: o.set.display_name, estimate: estimateJson(o.estimate), run: runJson(o.run) };
  if (!o.finished) {
    throw needsUser(
      `The run ${o.run.run_id} is still going on NxisAI's side; closing this terminal doesn't stop it. \`nxis studio runs ${o.set.id} ${o.run.run_id}\` shows its results.`,
      "run_pending",
      payload,
    );
  }
  const bad = o.run.failed + o.run.errored > 0 || o.run.state !== "passed";
  if (!bad) {
    ctx.io.emit({ ok: true, ...payload }, () => runText(label, o.run));
    return;
  }
  if (!ctx.io.json) ctx.io.emit({}, () => runText(label, o.run));
  throw failed(
    o.run.failed + o.run.errored > 0
      ? `${o.run.failed + o.run.errored} of ${o.run.total} tests didn't pass.`
      : `The run ended ${o.run.state === "cancelled" ? "cancelled" : "without results"}.`,
    "tests_failed",
    payload,
  );
}

/** `nxis studio runs <set> [<run>]` and `nxis_studio_run_status`. */
export async function runsOp(ctx: Ctx, args: { set: string; run?: string | undefined }): Promise<Out> {
  const w = await where(ctx);
  const set = await resolveSet(w, args.set);
  const label = set.display_name || set.id;
  if (args.run?.trim()) {
    const id = args.run.trim();
    const r = await getRun(w.api, id.includes("/runs/") ? id : `${set.name}/runs/${id}`);
    return { json: { ok: true, set: set.id, run: runJson(r) }, human: () => runText(label, r) };
  }
  const runs = await listRuns(w.api, set.name);
  return {
    json: { ok: true, set: set.id, runs: runs.map((r) => runJson(r, false)) },
    human: () => {
      if (!runs.length) return `The test set ${label} hasn't been run yet.`;
      return [
        `${bold(label)}: the last ${runs.length} run${runs.length === 1 ? "" : "s"}`,
        ...runs.map((r) => `  ${(r.create_time ?? "").slice(0, 16).replace("T", " ")}  ${r.run_id}  ${runSummary(r)}${r.draft ? " (unsaved changes)" : ""}`),
        dim(`\`nxis studio runs ${set.id} <run-id>\` shows one run's results.`),
      ].join("\n");
    },
  };
}

// ── Compare (drafts) ──────────────────────────────────────────────────────────

/**
 * @returns The draft in a file: `{ "agent_config": {…}, "base_version": n }`, or the settings
 * themselves (with `version` as the base). Without a base version, the stored version is used,
 * and said.
 * @throws CliError `invalid_draft` (exit 1).
 */
export async function readDraft(ctx: Ctx, file: string, baseVersion?: number): Promise<StudioDraft> {
  const raw = readJsonFile(file, "draft settings", "invalid_draft");
  return draftOf(ctx, raw, baseVersion, file === "-" ? "stdin" : file);
}

/** @returns A draft from JSON (a file, or a tool's arguments), with its base version. */
export async function draftOf(ctx: Ctx, raw: unknown, baseVersion: number | undefined, from: string): Promise<StudioDraft> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw failed(`The draft settings in ${from} must be a JSON object.`, "invalid_draft", { file: from });
  const body = raw as Json;
  const inner = body["agent_config"] ?? body["agentConfig"];
  const config = (inner && typeof inner === "object" && !Array.isArray(inner) ? inner : body) as Json;
  const { version, ...settings } = config;
  const fileBase = num0(body["base_version"] ?? body["baseVersion"] ?? (inner ? undefined : version));
  let base = baseVersion ?? fileBase;
  if (base === undefined) {
    const w = await where(ctx);
    base = (await getAgentConfig(ctx.config, w.api.token, w.api.orgId, w.api.siteId)).version;
    ctx.io.note(`The draft names no base version, so it is compared with the stored settings, version ${base}.`);
  }
  if (!Number.isInteger(base) || base < 0) throw failed("The draft's base version must be a whole number.", "invalid_draft", { file: from });
  return { agent_config: settings, base_version: base };
}

function num0(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  return undefined;
}

/** What `compare` takes. */
export interface CompareArgs extends Omit<StartArgs, "draft"> {
  question: string;
  draft: StudioDraft;
  timeout?: number | undefined;
}

/** Which parts of two answers differ. */
export function differences(live: Answer, draft: Answer): string[] {
  const out: string[] = [];
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  if (norm(live.answer) !== norm(draft.answer)) out.push("answer");
  const searches = (a: Answer) => a.steps.searches.map((s) => `${s.type ?? s.tool}`).sort().join(",");
  if (searches(live) !== searches(draft)) out.push("searches");
  const cited = (a: Answer) => a.steps.searches.reduce((n, s) => n + (s.records ?? 0), 0);
  if (cited(live) !== cited(draft)) out.push("records_cited");
  const hands = (a: Answer) => a.steps.handoffs.map((h) => h.to).join(",");
  if (hands(live) !== hands(draft)) out.push("handoffs");
  const refusals = (a: Answer) => a.steps.refusals.map((r) => `${r.kind}:${r.what}`).sort().join(",");
  if (refusals(live) !== refusals(draft)) out.push("guardrails");
  const forms = (a: Answer) => a.steps.forms.map((f) => f.kind).sort().join(",");
  if (forms(live) !== forms(draft)) out.push("forms");
  if ((live.steps.outcome ?? "") !== (draft.steps.outcome ?? "")) out.push("outcome");
  return out;
}

/** @returns Two columns side by side, each wrapped to `width`. */
function columns(left: string[], right: string[], width: number): string[] {
  const l = left.flatMap((x) => wrap(x, width));
  const r = right.flatMap((x) => wrap(x, width));
  const rows = Math.max(l.length, r.length);
  const out: string[] = [];
  for (let i = 0; i < rows; i++) out.push(`  ${(l[i] ?? "").padEnd(width)}  |  ${r[i] ?? ""}`);
  return out;
}

/** @returns A comparison as a person reads it: the answers and their steps side by side. */
function compareText(live: Answer, draft: Answer, diff: string[], seal: StoredStudioSession["draft"]): string {
  const width = Math.max(30, Math.floor(((process.stdout.columns || 110) - 7) / 2));
  const mark = (part: string, label: string) => (diff.includes(part) ? `${label} (differs)` : label);
  const lines = [bold(`  ${"Live agent".padEnd(width)}  |  Unsaved changes`)];
  lines.push(dim(mark("answer", "Answer")));
  lines.push(...columns([live.status === "failed" ? `(didn't finish: ${live.error})` : live.answer || "(no words)"], [draft.status === "failed" ? `(didn't finish: ${draft.error})` : draft.answer || "(no words)"], width));
  lines.push(dim(diff.some((d) => d !== "answer") ? "How it answered (differs)" : "How it answered"));
  lines.push(...columns(stepLines(live.steps, live.usage), stepLines(draft.steps, draft.usage), width));
  lines.push(
    diff.length ? `Different: ${diff.join(", ").replace(/_/g, " ")}.` : "Both answered the same way.",
  );
  if (seal) {
    lines.push(dim(`Save exactly these settings: nxis studio save-draft <config.json> --digest ${seal.digest} --base-version ${seal.base_version}`));
  }
  return lines.join("\n");
}

/**
 * `nxis studio compare` and `nxis_studio_compare`: the same question to the live agent and to the
 * unsaved settings, in two new sessions with the same agents and visitor.
 */
export async function compareOp(ctx: Ctx, args: CompareArgs): Promise<Out> {
  const question = args.question.trim();
  if (!question) throw failed(`What should the visitor ask? ${USAGE.compare}.`, "missing_question");
  if (question.length > 2000) throw failed("A question is at most 2,000 characters.", "question_too_long", { limit: 2000, length: question.length });
  // The live side never carries the draft: only the draft side's token is sealed with it.
  const { draft: _draft, question: _q, timeout: _t, ...visit } = args;
  const base = startRequest(visit);
  const w = await where(ctx);
  const [liveSession, draftSession] = await Promise.all([newSession(w, base, false), newSession(w, { ...base, draft: args.draft }, false)]);
  const timeoutMs = (args.timeout ?? ASK_TIMEOUT_MIN) * 60_000;
  const [live, draft] = await Promise.all([askIn(ctx, w, liveSession, question, timeoutMs), askIn(ctx, w, draftSession, question, timeoutMs)]);
  const diff = differences(live, draft);
  const seal = draftSession.draft;
  return {
    json: {
      ok: true,
      question,
      live: answerJson(live),
      draft: { ...answerJson(draft), seal },
      differences: diff,
      save_with: seal ? { digest: seal.digest, base_version: seal.base_version } : null,
    },
    human: () => compareText(live, draft, diff, seal),
  };
}

/** `nxis studio save-draft` and `nxis_studio_save_draft`: saves exactly what was compared. */
export async function saveDraftOp(ctx: Ctx, args: { draft: StudioDraft; digest: string; approve: Approve }): Promise<Out> {
  const digest = args.digest.trim();
  if (!/^sha256:[0-9a-f]{64}$/i.test(digest)) {
    throw failed("--digest takes the digest a comparison printed: sha256: and 64 hex characters.", "invalid_digest", { flag: "--digest" });
  }
  const w = await where(ctx);
  await args.approve({
    summary: `Save these agent settings to the site? They replace version ${args.draft.base_version}, and visitors get them within seconds.`,
    question: "Save them?",
    details: { base_version: args.draft.base_version, digest },
    terminalCommand: "nxis studio save-draft <config.json> --digest <digest>",
    nothing: "Nothing was saved.",
    needsYes: "Saving needs a yes: run it on a terminal, or pass --yes once the user has agreed.",
  });
  const saved = await saveDraft(w.api, args.draft, digest);
  return {
    json: { ok: true, saved: true, version: saved.version, digest },
    human: () => `Saved. The agents use the new settings (version ${saved.version}) within seconds.`,
  };
}

// ── Dispatch ──────────────────────────────────────────────────────────────────

function emit(ctx: Ctx, out: Out): void {
  ctx.io.emit(out.json, out.human);
}

function startArgsOf(flags: Flags): Omit<StartArgs, "draft"> {
  return {
    agent: str(flags, "agent"),
    active: list(flags, "active"),
    page: str(flags, "page"),
    now: str(flags, "now"),
    time_zone: str(flags, "time-zone"),
    device: str(flags, "device"),
  };
}

/** @returns The draft named by `--draft`, or undefined. */
async function draftFlag(ctx: Ctx, flags: Flags): Promise<StudioDraft | undefined> {
  const given = flags.get("draft");
  if (given === undefined) return undefined;
  if (typeof given !== "string" || !given) throw failed("--draft takes a file of agent settings (JSON), or - for stdin.", "missing_draft_file");
  return readDraft(ctx, given);
}

/**
 * Dispatches `nxis studio <sub> …`.
 *
 * @throws CliError `unknown_command`, and whatever the subcommand throws.
 */
export async function runStudio(ctx: Ctx, args: string[], flags: Flags, asker: Asker = terminalAsker): Promise<void> {
  const [sub, ...rest] = args;
  const timeout = num(flags, "timeout");
  switch (sub) {
    case "start":
      emit(ctx, await startOp(ctx, { ...startArgsOf(flags), draft: await draftFlag(ctx, flags) }));
      return;
    case "ask":
      emit(ctx, await askOp(ctx, { question: rest.join(" "), session: str(flags, "session"), timeout }));
      return;
    case "events":
      await cmdStudioEvents(ctx, { session: str(flags, "session"), after: num(flags, "after"), follow: bool(flags, "follow"), timeout });
      return;
    case "chats":
      emit(ctx, await chatsOp(ctx, { session: str(flags, "session") }));
      return;
    case "sets":
      emit(ctx, await setsOp(ctx));
      return;
    case "set": {
      const [op, a, b] = rest;
      if (op === "show") {
        emit(ctx, await setShowOp(ctx, a ?? ""));
        return;
      }
      if (op === "create") {
        if (!a) throw failed(`Which file? ${USAGE.set}.`, "missing_set_file");
        const set = setOf(readJsonFile(a, "test set", "invalid_test_set"), str(flags, "name"));
        emit(ctx, await saveSetOp(ctx, { display_name: set.display_name, cases: set.cases }));
        return;
      }
      if (op === "update") {
        if (!a || !b) throw failed(`Which set, and which file? ${USAGE.set}.`, "missing_set_file");
        const set = setOf(readJsonFile(b, "test set", "invalid_test_set"), str(flags, "name"));
        emit(ctx, await saveSetOp(ctx, { set: a, display_name: set.display_name, cases: set.cases }));
        return;
      }
      if (op === "delete") {
        emit(ctx, await setDeleteOp(ctx, a ?? "", { yes: bool(flags, "yes"), asker }));
        return;
      }
      throw new CliError(`Try ${USAGE.set}.`, { reason: "unknown_command" });
    }
    case "run": {
      const set = rest[0];
      if (!set) throw failed(`Which test set? ${USAGE.run}; \`nxis studio sets\` lists them.`, "missing_set");
      await cmdStudioRun(ctx, {
        set,
        draft: await draftFlag(ctx, flags),
        approve: terminalApprove(bool(flags, "yes"), asker),
        waitMs: bool(flags, "no-wait") ? 0 : (timeout ?? RUN_TIMEOUT_MIN) * 60_000,
      });
      return;
    }
    case "runs": {
      const [set, run] = rest;
      if (!set) throw failed(`Which test set? ${USAGE.runs}.`, "missing_set");
      emit(ctx, await runsOp(ctx, { set, run }));
      return;
    }
    case "compare": {
      const draft = await draftFlag(ctx, flags);
      if (!draft) throw failed(`Compare needs the unsaved settings: ${USAGE.compare}.`, "missing_draft_file");
      emit(ctx, await compareOp(ctx, { ...startArgsOf(flags), question: rest.join(" "), draft, timeout }));
      return;
    }
    case "save-draft": {
      const file = rest[0];
      if (!file) throw failed(`Which file? ${USAGE.saveDraft}.`, "missing_draft_file");
      const digest = str(flags, "digest");
      if (!digest) throw failed(`Saving needs the digest the comparison printed: ${USAGE.saveDraft}.`, "missing_digest");
      const baseFlag = str(flags, "base-version");
      if (baseFlag !== undefined && !/^\d+$/.test(baseFlag.trim())) throw failed("--base-version takes a whole number.", "invalid_base_version");
      const draft = await readDraft(ctx, file, baseFlag !== undefined ? Number(baseFlag) : undefined);
      emit(ctx, await saveDraftOp(ctx, { draft, digest, approve: terminalApprove(bool(flags, "yes"), asker) }));
      return;
    }
    default:
      throw new CliError(
        `Try one of: ${USAGE.start}; ${USAGE.ask}; ${USAGE.events}; ${USAGE.chats}; ${USAGE.sets}; ${USAGE.set}; ${USAGE.run}; ${USAGE.runs}; ${USAGE.compare}; ${USAGE.saveDraft}.`,
        { reason: "unknown_command" },
      );
  }
}

/** For the tools: how long a set's run is waited on, by default, before the tool answers. */
export const TOOL_RUN_WAIT_S = 50;

/** For the tools: the run's results, or its state so far. */
export function runOutcomeJson(o: RunOutcome): Json {
  return {
    ok: true,
    set: o.set.id,
    display_name: o.set.display_name,
    estimate: estimateJson(o.estimate),
    finished: o.finished,
    run: runJson(o.run),
    ...(o.finished ? {} : { next: { tool: "nxis_studio_run_status", args: { set: o.set.id, run: o.run.run_id } } }),
  };
}
