/**
 * Studio: testing a site's hosted agents as visitors get them, over the sites API and the edge.
 *
 * @remarks
 * Two services:
 *
 * - The sites API (AgentConfigService) starts a test session (a short-lived signed token), stores
 *   test sets, estimates and starts their runs, and reads the runs' results.
 * - The edge runs the site's real agents for a session: `POST /v1/s/{site}/studio/runs` asks one
 *   question as the visitor, and `GET …/studio/events` reads what happened as AG-UI events. The
 *   session token goes in `Nxis-Studio-Session`, never anywhere else.
 *
 * Responses may name fields in snake_case or lowerCamelCase, 64-bit integers may arrive as strings
 * and enums as names or numbers; all of them are read. Writes are sent in lowerCamelCase.
 */

import type { Config } from "../config.js";
import { CliError, failed, needsUser } from "../errors.js";
import { request, type ErrorInfo } from "../http.js";
import { plainText } from "../output.js";
import type { StudioDraft, StudioDraftSeal, StudioStartRequest, StudioVisitor } from "../studio-sessions.js";
import { camelKeys } from "./agent-config.js";
import { num } from "./shapes.js";

type Json = Record<string, unknown>;

// ── Reading values ────────────────────────────────────────────────────────────

function object(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function int(value: unknown): number {
  return num(value) ?? 0;
}

/** @returns An RFC 3339 time as epoch ms, or null. */
function timeMs(value: unknown): number | null {
  const s = text(value);
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/**
 * @returns An enum value as its last word, lowercased: `STUDIO_TEST_SET_RUN_STATE_PASSED` and
 * `PASSED` are `passed`; a number is looked up in `byNumber`.
 */
function enumWord(value: unknown, words: readonly string[], byNumber: readonly string[]): string {
  if (typeof value === "number") return byNumber[value] ?? "unspecified";
  const s = text(value).toUpperCase();
  for (const w of words) if (s === w.toUpperCase() || s.endsWith(`_${w.toUpperCase()}`)) return w;
  return s ? s.toLowerCase() : "unspecified";
}

// ── Checks ────────────────────────────────────────────────────────────────────

/** What a test can check, in the words the edge and test-set files use. */
export const CHECK_KINDS = [
  "searched_type",
  "cited_type",
  "handed_off",
  "declined",
  "emergency_line",
  "advice_line",
  "opened_form",
  "not_found",
] as const;

export type CheckKind = (typeof CHECK_KINDS)[number];

/** One check of a test case. */
export interface StudioCheck {
  kind: CheckKind;
  /** `searched_type`, `cited_type`: a schema.org type, such as `Event`. */
  type?: string;
  /** `handed_off`: the agent's catalog id. */
  agent?: string;
  /** `opened_form`, optional: a surface id or kind, or a site action. */
  form?: string;
  /** "Should not". */
  negate: boolean;
}

/** @returns A check's kind as the API's enum name: `handed_off` → `STUDIO_CHECK_HANDED_OFF`. */
export function checkKindToApi(kind: CheckKind): string {
  return `STUDIO_CHECK_${kind.toUpperCase()}`;
}

/** @returns A check as the API takes it. */
export function checkToApi(c: StudioCheck): Json {
  return {
    kind: checkKindToApi(c.kind),
    ...(c.type ? { type: c.type } : {}),
    ...(c.agent ? { agent: c.agent } : {}),
    ...(c.form ? { form: c.form } : {}),
    ...(c.negate ? { negate: true } : {}),
  };
}

/** @returns A check as the API or the edge sent it, in the file vocabulary. */
export function checkFromApi(raw: unknown): StudioCheck {
  const c = object(camelKeys(raw)) ?? {};
  const kind = enumWord(c["kind"], CHECK_KINDS, ["unspecified", ...CHECK_KINDS]) as CheckKind;
  return {
    kind,
    ...(text(c["type"]) ? { type: text(c["type"]) } : {}),
    ...(text(c["agent"]) ? { agent: text(c["agent"]) } : {}),
    ...(text(c["form"]) ? { form: text(c["form"]) } : {}),
    negate: c["negate"] === true,
  };
}

/** @returns A check in a few plain words: "Hands off to booking", "Doesn't search Event". */
export function describeCheck(c: StudioCheck): string {
  const not = c.negate;
  switch (c.kind) {
    case "searched_type":
      return `${not ? "Doesn't search" : "Searches"} ${c.type ?? "a type"}`;
    case "cited_type":
      return `${not ? "Doesn't cite" : "Cites"} a ${c.type ?? "record"} record`;
    case "handed_off":
      return `${not ? "Doesn't hand" : "Hands"} off to ${c.agent ?? "an agent"}`;
    case "declined":
      return not ? "Doesn't decline" : "Declines";
    case "emergency_line":
      return `${not ? "Doesn't give" : "Gives"} the emergency line`;
    case "advice_line":
      return `${not ? "Doesn't add" : "Adds"} the advice line`;
    case "opened_form":
      return `${not ? "Doesn't open" : "Opens"} ${c.form ? `the ${c.form} form` : "a form"}`;
    case "not_found":
      return not ? "Finds an answer" : "Answers that nothing was found";
    default:
      return String(c.kind);
  }
}

// ── Test sets ─────────────────────────────────────────────────────────────────

/** One test case. */
export interface StudioTestCase {
  case_id: string;
  question: string;
  starting_agent: string;
  active_agents: string[];
  visitor: Partial<StudioVisitor>;
  checks: StudioCheck[];
  note: string;
}

/** One check's result. */
export interface StudioCheckResult {
  check: StudioCheck;
  passed: boolean;
  expected: string;
  observed: string;
}

export type CaseState = "pending" | "running" | "passed" | "failed" | "error" | "unspecified";
export type RunState = "running" | "passed" | "failed" | "error" | "cancelled" | "unspecified";

/** One case's result in a run. */
export interface StudioCaseResult {
  case_id: string;
  question: string;
  state: CaseState;
  checks: StudioCheckResult[];
  answer: string;
  session_id: string;
  error: string;
  prompt_tokens: number;
  output_tokens: number;
  ms: number;
}

/** A run of a test set. */
export interface StudioRun {
  name: string;
  run_id: string;
  state: RunState;
  create_time: string | null;
  finish_time: string | null;
  passed: number;
  failed: number;
  errored: number;
  total: number;
  results: StudioCaseResult[];
  prompt_tokens: number;
  output_tokens: number;
  draft: boolean;
  started_by: string;
}

/** A test set. */
export interface StudioTestSet {
  /** `organizations/{o}/sites/{s}/studioTestSets/{set}` */
  name: string;
  /** The last part of the name. */
  id: string;
  display_name: string;
  cases: StudioTestCase[];
  etag: string;
  create_time: string | null;
  update_time: string | null;
  last_run: StudioRun | null;
}

/** What a run would cost, read before it starts. */
export interface StudioEstimate {
  cases: number;
  estimated_tokens: number;
  /** `recent_runs` or `typical`. */
  basis: string;
  free_runs_left: number;
  billed_to_credits: boolean;
  /** Opaque; the run needs it, to show the estimate was seen. Not a credential. */
  estimate_token: string;
}

const RUN_STATES = ["running", "passed", "failed", "error", "cancelled"] as const;
const CASE_STATES = ["pending", "running", "passed", "failed", "error"] as const;
const DEVICES = ["desktop", "phone"] as const;

function visitorFromApi(raw: unknown): StudioVisitor {
  const v = object(raw) ?? {};
  return {
    page_path: text(v["pagePath"]) || "/",
    now: text(v["now"]),
    time_zone: text(v["timeZone"]),
    device: enumWord(v["device"], DEVICES, ["unspecified", ...DEVICES]) === "phone" ? "phone" : "desktop",
  };
}

/** @returns A visitor as the API takes it; only what is set. */
export function visitorToApi(v: Partial<StudioVisitor> | undefined): Json | undefined {
  if (!v) return undefined;
  const out: Json = {
    ...(v.page_path ? { pagePath: v.page_path } : {}),
    ...(v.now ? { now: v.now } : {}),
    ...(v.time_zone ? { timeZone: v.time_zone } : {}),
    ...(v.device ? { device: `STUDIO_DEVICE_${v.device.toUpperCase()}` } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

function caseFromApi(raw: unknown): StudioTestCase {
  const c = object(raw) ?? {};
  const visitor = object(c["visitor"]);
  return {
    case_id: text(c["caseId"]),
    question: text(c["question"]),
    starting_agent: text(c["startingAgent"]),
    active_agents: strings(c["activeAgents"]),
    visitor: visitor ? visitorFromApi(visitor) : {},
    checks: (Array.isArray(c["checks"]) ? c["checks"] : []).map(checkFromApi),
    note: text(c["note"]),
  };
}

/** @returns A case as the API takes it. */
export function caseToApi(c: StudioTestCase): Json {
  const visitor = visitorToApi(c.visitor);
  return {
    ...(c.case_id ? { caseId: c.case_id } : {}),
    question: c.question,
    ...(c.starting_agent ? { startingAgent: c.starting_agent } : {}),
    ...(c.active_agents.length ? { activeAgents: c.active_agents } : {}),
    ...(visitor ? { visitor } : {}),
    checks: c.checks.map(checkToApi),
    ...(c.note ? { note: c.note } : {}),
  };
}

function checkResultFromApi(raw: unknown): StudioCheckResult {
  const r = object(raw) ?? {};
  return {
    check: checkFromApi(r["check"]),
    passed: r["passed"] === true,
    expected: plainText(text(r["expected"])),
    observed: plainText(text(r["observed"])),
  };
}

function caseResultFromApi(raw: unknown): StudioCaseResult {
  const r = object(raw) ?? {};
  return {
    case_id: text(r["caseId"]),
    question: text(r["question"]),
    state: enumWord(r["state"], CASE_STATES, ["unspecified", ...CASE_STATES]) as CaseState,
    checks: (Array.isArray(r["checks"]) ? r["checks"] : []).map(checkResultFromApi),
    answer: text(r["answer"]),
    session_id: text(r["sessionId"]),
    error: plainText(text(r["error"])),
    prompt_tokens: int(r["promptTokens"]),
    output_tokens: int(r["outputTokens"]),
    ms: int(r["ms"]),
  };
}

/** @returns A run as the API sent it. */
export function parseRun(raw: unknown): StudioRun {
  const r = object(camelKeys(raw)) ?? {};
  const name = text(r["name"]);
  return {
    name,
    run_id: text(r["runId"]) || name.split("/").pop() || "",
    state: enumWord(r["state"], RUN_STATES, ["unspecified", ...RUN_STATES]) as RunState,
    create_time: text(r["createTime"]) || null,
    finish_time: text(r["finishTime"]) || null,
    passed: int(r["passed"]),
    failed: int(r["failed"]),
    errored: int(r["errored"]),
    total: int(r["total"]),
    results: (Array.isArray(r["results"]) ? r["results"] : []).map(caseResultFromApi),
    prompt_tokens: int(r["promptTokens"]),
    output_tokens: int(r["outputTokens"]),
    draft: r["draft"] === true,
    started_by: text(r["startedBy"]),
  };
}

/** @returns A test set as the API sent it. */
export function parseTestSet(raw: unknown): StudioTestSet {
  const s = object(camelKeys(raw)) ?? {};
  const name = text(s["name"]);
  const last = object(s["lastRun"]);
  return {
    name,
    id: name.split("/").pop() ?? "",
    display_name: text(s["displayName"]),
    cases: (Array.isArray(s["cases"]) ? s["cases"] : []).map(caseFromApi),
    etag: text(s["etag"]),
    create_time: text(s["createTime"]) || null,
    update_time: text(s["updateTime"]) || null,
    last_run: last ? parseRun(last) : null,
  };
}

// ── URLs and errors ───────────────────────────────────────────────────────────

/** Where a call goes and who makes it. */
export interface StudioApi {
  config: Config;
  /** The sign-in token for the sites API. */
  token: string;
  orgId: string;
  siteId: string;
}

function siteUrl(a: StudioApi): string {
  return `${a.config.endpoints.sites}/v1/organizations/${encodeURIComponent(a.orgId)}/sites/${encodeURIComponent(a.siteId)}`;
}

/** @returns The resource name of a set in this site. */
export function setName(a: StudioApi, setId: string): string {
  return `organizations/${a.orgId}/sites/${a.siteId}/studioTestSets/${setId}`;
}

function nameUrl(a: StudioApi, name: string): string {
  return `${a.config.endpoints.sites}/v1/${name.split("/").map(encodeURIComponent).join("/")}`;
}

/** @returns The service's ErrorInfo on a failure, if it sent one. */
function infoOf(err: unknown): ErrorInfo | undefined {
  return err instanceof CliError ? (err.details["error_info"] as ErrorInfo | undefined) : undefined;
}

function statusOf(err: unknown): number | undefined {
  return err instanceof CliError && typeof err.details["status"] === "number" ? err.details["status"] : undefined;
}

/** What the user reads when the edge can't be reached. Nothing was asked, and nothing billed. */
export const UNREACHABLE = "Couldn't reach Studio. Nothing was asked. Try again in a minute.";

/** What the user reads when a test session has ended for good. */
export const SESSION_ENDED = "This test chat ended. Start a new test chat to keep testing: `nxis studio start`.";

/**
 * @returns The Studio refusals the sites API sends, in the words the dashboard uses; anything else
 * as it was.
 */
export function studioError(err: unknown): unknown {
  const info = infoOf(err);
  const reason = info?.reason;
  const keep = err instanceof CliError ? { status: err.details["status"] } : {};
  switch (reason) {
    case "STUDIO_AGENT_NOT_RUNNABLE": {
      const agent = plainText(info?.metadata["agent"] ?? "") || "One of the active agents";
      return needsUser(
        `${agent} is off or needs setup, so it can't be tested. Turn it on in its settings, or leave it out of the active agents (--active).`,
        "studio_agent_not_runnable",
        { ...keep, agent: info?.metadata["agent"] ?? null },
      );
    }
    case "STUDIO_UNAVAILABLE":
      return failed("Studio isn't available for this site right now. Your agents are unaffected.", "studio_unavailable", keep);
    case "STUDIO_RATE_LIMITED":
      return failed("Too many test chats were started in the last minute. Try again in a minute.", "studio_rate_limited", keep);
    case "STUDIO_DRAFT_TOO_LARGE":
      return failed("These settings are too large to test as a draft. Save fewer changes at once, or test them after saving.", "studio_draft_too_large", keep);
    case "STUDIO_DRAFT_CHANGED":
      return needsUser(
        "These settings aren't the ones that were compared, so nothing was saved. Compare them again, then save with the new digest.",
        "studio_draft_changed",
        keep,
      );
    default:
      return err;
  }
}

/** Runs a sites API call, mapping Studio's refusals. */
async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    throw studioError(err);
  }
}

// ── Sessions ──────────────────────────────────────────────────────────────────

/** A session as StartStudioSession answered it. */
export interface StartedSession {
  session_id: string;
  /** The credential. Never printed. */
  token: string;
  expire_time: number;
  active_agents: string[];
  starting_agent: string;
  visitor: StudioVisitor;
  edge_url: string;
  edge_site: string;
  draft: StudioDraftSeal | null;
}

/** @returns A draft as the API takes it. */
export function draftToApi(d: StudioDraft): Json {
  return { agentConfig: d.agent_config, baseVersion: String(d.base_version) };
}

/** @returns A draft seal as the API sent it, or null for none. */
function sealFromApi(raw: unknown): StudioDraftSeal | null {
  const d = object(raw);
  if (!d || d["sealed"] !== true) return null;
  return {
    sealed: true,
    digest: text(d["digest"]),
    base_version: int(d["baseVersion"]),
    changed: strings(d["changed"]),
  };
}

/**
 * Starts a test session, or renews one by id.
 *
 * @throws CliError the Studio refusals of {@link studioError}; `draft_out_of_date` (exit 2) when a
 * draft's base version is no longer the stored one; and whatever {@link request} throws.
 */
export async function startStudioSession(a: StudioApi, req: StudioStartRequest, sessionId?: string): Promise<StartedSession> {
  const visitor = visitorToApi(req.visitor);
  const body: Json = {
    ...(req.active_agents.length ? { activeAgents: req.active_agents } : {}),
    ...(req.starting_agent ? { startingAgent: req.starting_agent } : {}),
    ...(visitor ? { visitor } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(req.draft ? { draft: draftToApi(req.draft) } : {}),
  };
  let raw: unknown;
  try {
    raw = await call(() => request<unknown>(`${siteUrl(a)}/studioSessions`, { method: "POST", token: a.token, body }));
  } catch (err) {
    if (req.draft && statusOf(err) === 409) {
      throw needsUser(
        `The agent settings changed since this draft was made from version ${req.draft.base_version}. Make the draft from the current settings and try again.`,
        "draft_out_of_date",
        { base_version: req.draft.base_version },
      );
    }
    throw err;
  }
  const s = object(camelKeys(raw)) ?? {};
  const token = text(s["token"]);
  const id = text(s["sessionId"]) || text(s["name"]).split("/").pop() || "";
  if (!token || !id) throw failed("The sites service answered without a test session.", "bad_response");
  return {
    session_id: id,
    token,
    expire_time: timeMs(s["expireTime"]) ?? Date.now() + 30 * 60_000,
    active_agents: strings(s["activeAgents"]),
    starting_agent: text(s["startingAgent"]),
    visitor: visitorFromApi(s["visitor"]),
    edge_url: text(s["edgeUrl"]).replace(/\/+$/, ""),
    edge_site: text(s["site"]) || a.siteId,
    draft: sealFromApi(s["draft"]),
  };
}

// ── Test sets: CRUD, estimate, run ────────────────────────────────────────────

/** @returns The site's test sets. */
export async function listTestSets(a: StudioApi): Promise<StudioTestSet[]> {
  const raw = object(await call(() => request<unknown>(`${siteUrl(a)}/studioTestSets`, { token: a.token }))) ?? {};
  const list = raw["studioTestSets"] ?? raw["studio_test_sets"] ?? raw["testSets"] ?? raw["test_sets"] ?? raw["sets"];
  return (Array.isArray(list) ? list : []).map(parseTestSet);
}

/** @returns One test set, by resource name. */
export async function getTestSet(a: StudioApi, name: string): Promise<StudioTestSet> {
  return parseTestSet(await call(() => request<unknown>(nameUrl(a, name), { token: a.token })));
}

/** A set as it is written. */
export interface TestSetInput {
  display_name: string;
  cases: StudioTestCase[];
}

function setToApi(s: TestSetInput, extra: Json = {}): Json {
  return { ...extra, displayName: s.display_name, cases: s.cases.map(caseToApi) };
}

/** Creates a test set. */
export async function createTestSet(a: StudioApi, s: TestSetInput): Promise<StudioTestSet> {
  return parseTestSet(
    await call(() => request<unknown>(`${siteUrl(a)}/studioTestSets`, { method: "POST", token: a.token, body: setToApi(s) })),
  );
}

/**
 * Replaces a test set's name and cases, if it is still at the etag it was read at.
 *
 * @throws CliError `set_changed` (exit 1) when someone changed it in between.
 */
export async function updateTestSet(a: StudioApi, name: string, etag: string, s: TestSetInput): Promise<StudioTestSet> {
  try {
    return parseTestSet(
      await call(() =>
        request<unknown>(nameUrl(a, name), { method: "PATCH", token: a.token, body: setToApi(s, { name, ...(etag ? { etag } : {}) }) }),
      ),
    );
  } catch (err) {
    if (statusOf(err) === 409) {
      throw failed("The test set was changed by someone else while this ran. Run the command again.", "set_changed", { set: name });
    }
    throw err;
  }
}

/** Deletes a test set and its runs. */
export async function deleteTestSet(a: StudioApi, name: string): Promise<void> {
  await call(() => request<unknown>(nameUrl(a, name), { method: "DELETE", token: a.token }));
}

/** @returns What running the set would cost. */
export async function estimateRun(a: StudioApi, name: string, draft?: StudioDraft): Promise<StudioEstimate> {
  const raw = await call(() =>
    request<unknown>(`${nameUrl(a, name)}:estimate`, { method: "POST", token: a.token, body: { ...(draft ? { draft: draftToApi(draft) } : {}) } }),
  );
  const e = object(camelKeys(raw)) ?? {};
  return {
    cases: int(e["cases"]),
    estimated_tokens: int(e["estimatedTokens"]),
    basis: text(e["basis"]) || "typical",
    free_runs_left: int(e["freeRunsLeft"]),
    billed_to_credits: e["billedToCredits"] !== false,
    estimate_token: text(e["estimateToken"]),
  };
}

/**
 * Starts a run, with the estimate the person saw.
 *
 * @remarks
 * Never sent twice: a run that may have started is read back by the caller rather than retried.
 */
export async function startRun(a: StudioApi, name: string, estimateToken: string, draft?: StudioDraft): Promise<StudioRun> {
  const body = { estimateToken, ...(draft ? { draft: draftToApi(draft) } : {}) };
  return parseRun(await call(() => request<unknown>(`${nameUrl(a, name)}:run`, { method: "POST", token: a.token, body })));
}

/** @returns One run, with its results. */
export async function getRun(a: StudioApi, runName: string): Promise<StudioRun> {
  return parseRun(await call(() => request<unknown>(nameUrl(a, runName), { token: a.token })));
}

/** @returns The set's kept runs, newest first as the service orders them. */
export async function listRuns(a: StudioApi, setResource: string): Promise<StudioRun[]> {
  const raw = object(camelKeys(await call(() => request<unknown>(`${nameUrl(a, setResource)}/runs`, { token: a.token })))) ?? {};
  const list = raw["studioTestSetRuns"] ?? raw["runs"];
  return (Array.isArray(list) ? list : []).map(parseRun);
}

// ── Saving a compared draft (Phase 3) ─────────────────────────────────────────

/**
 * Saves a draft exactly as it was compared: UpdateAgentConfig with the draft's settings, the
 * version they were made from, and the digest the comparison returned.
 *
 * @returns The stored config's new version.
 * @throws CliError `version_conflict` (exit 1) when the settings moved on; `studio_draft_changed`
 * (exit 2) when the settings aren't the ones compared.
 */
export async function saveDraft(a: StudioApi, draft: StudioDraft, digest: string): Promise<{ version: number }> {
  const url =
    `${siteUrl(a)}/agentConfig?expectedVersion=${encodeURIComponent(String(draft.base_version))}` +
    `&studioDraftDigest=${encodeURIComponent(digest)}`;
  const body = { ...draft.agent_config, name: `organizations/${a.orgId}/sites/${a.siteId}/agentConfig` };
  let raw: unknown;
  try {
    raw = await call(() => request<unknown>(url, { method: "PATCH", token: a.token, body }));
  } catch (err) {
    if (statusOf(err) === 409) {
      throw failed(
        "The agent settings were changed by someone else since this draft was made, so nothing was saved. Make the draft again from the current settings.",
        "version_conflict",
        { expected_version: draft.base_version },
      );
    }
    throw err;
  }
  return { version: int(object(camelKeys(raw))?.["version"]) };
}

// ── The edge ──────────────────────────────────────────────────────────────────

/** A session as the edge is called with it. */
export interface EdgeSession {
  edge_url: string;
  edge_site: string;
  /** The credential. */
  token: string;
}

function edgeUrl(s: EdgeSession, rest: string): string {
  return `${s.edge_url}/v1/s/${encodeURIComponent(s.edge_site)}/studio/${rest}`;
}

/** A failure of the edge, in plain words. A 401 is `studio_session_expired`, for the caller to renew. */
function edgeError(err: unknown, asking: boolean): unknown {
  if (!(err instanceof CliError)) return err;
  const status = statusOf(err);
  if (status === 401) return failed(SESSION_ENDED, "studio_session_expired", { status });
  if (status === 409) {
    return needsUser("This test chat is still answering the last question. Wait for it, then ask again.", "studio_busy", { status });
  }
  if (status === 429) {
    return needsUser("Studio's limit of questions an hour for this organization is reached. Try again later.", "studio_rate_limited", { status });
  }
  if (err.reason === "network" || err.reason === "timeout" || (status !== undefined && status >= 500)) {
    return failed(asking ? UNREACHABLE : "Couldn't reach Studio. Try again in a minute.", "studio_unavailable", { ...(status ? { status } : {}) });
  }
  return err;
}

/** The runner's answer to a question. */
export interface EdgeRun {
  run_id: string;
  status: "running" | "done" | "failed";
  answer: string;
  error: string;
  first_seq: number | null;
  last_seq: number | null;
  usage: { prompt_tokens: number; output_tokens: number; ms: number } | null;
}

/**
 * Asks one question as the visitor.
 *
 * @returns The run's id, and the session's last event before it.
 * @throws CliError `studio_session_expired`, `studio_busy`, `studio_rate_limited`,
 * `studio_unavailable`, and whatever {@link request} throws.
 */
export async function postEdgeRun(s: EdgeSession, question: string): Promise<{ run_id: string; after: number }> {
  try {
    const raw = object(await request<unknown>(edgeUrl(s, "runs"), { method: "POST", headers: { "Nxis-Studio-Session": s.token }, body: { text: question } }));
    const id = text(raw?.["runId"]);
    if (!id) throw failed("Studio answered without a run.", "bad_response");
    return { run_id: id, after: int(raw?.["after"]) };
  } catch (err) {
    throw edgeError(err, true);
  }
}

/** @returns A run's state on the edge. */
export async function getEdgeRun(s: EdgeSession, runId: string): Promise<EdgeRun> {
  try {
    const r = object(await request<unknown>(edgeUrl(s, `runs/${encodeURIComponent(runId)}`), { headers: { "Nxis-Studio-Session": s.token } })) ?? {};
    const usage = object(r["usage"]);
    const status = text(r["status"]);
    return {
      run_id: text(r["runId"]) || runId,
      status: status === "done" || status === "failed" ? status : "running",
      answer: text(r["answer"]),
      error: plainText(text(r["error"])),
      first_seq: num(r["firstSeq"]),
      last_seq: num(r["lastSeq"]),
      usage: usage ? { prompt_tokens: int(usage["promptTokens"]), output_tokens: int(usage["outputTokens"]), ms: int(usage["ms"]) } : null,
    };
  } catch (err) {
    throw edgeError(err, false);
  }
}

/** One AG-UI event, with its sequence number in the session. */
export interface SeqEvent {
  seq: number;
  event: Json;
}

/** @returns A page of the session's events after `after`, and the last sequence number kept. */
export async function getEdgeEvents(s: EdgeSession, after: number): Promise<{ events: SeqEvent[]; last: number }> {
  try {
    const raw = object(await request<unknown>(`${edgeUrl(s, "events")}?after=${encodeURIComponent(String(after))}`, { headers: { "Nxis-Studio-Session": s.token } })) ?? {};
    const events = (Array.isArray(raw["events"]) ? raw["events"] : [])
      .map((e) => object(e))
      .filter((e): e is Json => e !== undefined)
      .map((e) => ({ seq: int(e["seq"]), event: object(e["event"]) ?? {} }));
    return { events, last: int(raw["last"]) };
  } catch (err) {
    throw edgeError(err, false);
  }
}
