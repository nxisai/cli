/**
 * A fake Studio: the sites service's StartStudioSession and test-set routes, and the edge's runner
 * and events, as the contract describes them, on the in-process fake.
 */

import { camelKeys } from "../../src/api/agent-config.js";
import { fake, fakeBase, ORG, type AuthSeen } from "./fake-endpoints.js";

type Json = Record<string, unknown>;

export const SITE = "0123456789abcdef01234567";
export const EDGE_SITE = "edge-site-1";
export const PARENT = `/v1/organizations/${ORG}/sites/${SITE}`;
/** Each token the fake issues contains this, so a test can look for any of them in output. */
export const TOKEN_MARK = "SECRET-STUDIO-TOKEN";

/** The fake's state, reset by {@link resetStudio}. */
export const studio = {
  /** Tokens issued, by session id; the newest is the valid one. */
  tokens: new Map<string, string>(),
  issued: 0,
  /** How long a new token lasts, in ms. */
  ttlMs: 30 * 60_000,
  /** The edge answers this many next requests with 401, as for an expired token. */
  expireNext: 0,
  /** Sites API refusal for the next session start. */
  startRefusal: null as { status: number; body: Json } | null,
  /** Edge URL the sessions name; "" for a deployment without one. */
  edgeUrl: null as string | null,
  /** Edge runs: GETs answered `running` before `done`. */
  runningPolls: 1,
  runs: new Map<string, { polls: number; question: string; session: string }>(),
  /** The answer's events, sequence numbers from 1. */
  events: [] as Json[],
  answer: "Jazz night is on Friday at 8 pm.",
  /** Test sets, by id. */
  sets: new Map<string, Json>(),
  /** Run results to answer with: every case `passed` unless listed as failing. */
  failing: new Set<string>(),
  /** GETs of a set run answered `RUNNING` before its results. */
  runPolls: 1,
  setRuns: new Map<string, { set: string; polls: number; draft: boolean }>(),
  /** Sessions started with a draft. */
  drafts: new Set<string>(),
  /** The stored agent config's version. */
  version: 7,
  /** The digest the fake seals a draft with. */
  digest: `sha256:${"ab".repeat(32)}`,
  /** The draft side's answer. */
  draftAnswer: "Jazz night is on Friday at 8 pm. Tickets are $15.",
  /** Saves of a draft, as sent. */
  saves: [] as Array<{ url: string; body: unknown }>,
};

/** The events of the draft side's answer: the same search, no handoff. */
export function draftEvents(): Json[] {
  return answerEvents().filter((e) => (e["value"] as Json | undefined)?.["to"] !== "booking");
}

/** The events of one answer: a search citing two Events, a handoff, a guardrail, the words. */
export function answerEvents(): Json[] {
  return [
    { type: "RUN_STARTED", runId: "a1", agent: "page" },
    { type: "STEP_STARTED", stepName: "model:page" },
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "nxis_query" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: JSON.stringify({ type: "Event", query: "jazz this weekend" }) },
    { type: "TOOL_CALL_END", toolCallId: "c1" },
    { type: "CUSTOM", name: "nxis.usage", value: { agent: "page", model: "m", promptTokens: 1200, outputTokens: 30, ms: 900 } },
    { type: "STEP_FINISHED", stepName: "model:page" },
    { type: "RUN_FINISHED", runId: "a1", result: { outcome: "tool" } },
    { type: "RUN_STARTED", runId: "a2", agent: "page" },
    { type: "TOOL_CALL_RESULT", toolCallId: "c1", content: JSON.stringify({ chars: 900, records: ["e1", "e2"], types: ["Event"] }) },
    { type: "CUSTOM", name: "nxis.handoff", value: { from: "page", to: "booking", label: "Book a visit" } },
    { type: "CUSTOM", name: "nxis.guardrail", value: { agent: "page", stage: "output", rule: "pii", severity: "warn" } },
    { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant", name: "page" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Jazz night is on Friday at 8 pm." },
    { type: "TEXT_MESSAGE_END", messageId: "m1" },
    { type: "CUSTOM", name: "nxis.usage", value: { agent: "page", model: "m", promptTokens: 1500, outputTokens: 40, ms: 1100 } },
    { type: "RUN_FINISHED", runId: "a2", result: { outcome: "answered" } },
  ].map((e, i) => ({ ...e, timestamp: 1_700_000_000_000 + i }));
}

/** A set as the service stores it, in lowerCamelCase. */
export function storedSet(id: string, name: string, cases: Json[]): Json {
  return {
    name: `organizations/${ORG}/sites/${SITE}/studioTestSets/${id}`,
    displayName: name,
    cases: cases.map((c, i) => ({ caseId: `case-${i + 1}`, ...c })),
    etag: `etag-${id}-1`,
    createTime: "2026-12-01T10:00:00Z",
    updateTime: "2026-12-01T10:00:00Z",
  };
}

export function resetStudio(): void {
  studio.tokens = new Map();
  studio.issued = 0;
  studio.ttlMs = 30 * 60_000;
  studio.expireNext = 0;
  studio.startRefusal = null;
  studio.edgeUrl = null;
  studio.runningPolls = 1;
  studio.runs = new Map();
  studio.events = answerEvents();
  studio.answer = "Jazz night is on Friday at 8 pm.";
  studio.sets = new Map([
    [
      "set-1",
      storedSet("set-1", "Booking basics", [
        { question: "Can someone come Saturday morning?", startingAgent: "page", checks: [{ kind: "STUDIO_CHECK_HANDED_OFF", agent: "booking" }] },
        { question: "What are your hours?", checks: [{ kind: "STUDIO_CHECK_SEARCHED_TYPE", type: "OpeningHoursSpecification" }] },
      ]),
    ],
  ]);
  studio.failing = new Set();
  studio.runPolls = 1;
  studio.setRuns = new Map();
  studio.drafts = new Set();
  studio.version = 7;
  studio.saves = [];
  fake.sites = sites;
  fake.edge = edge;
}

const err = (status: number, code: number, message: string, reason?: string, metadata: Json = {}) => ({
  status,
  body: {
    code,
    message,
    ...(reason ? { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "nxis.ai", metadata }] } : {}),
  },
});

function runResult(setId: string, runId: string, running: boolean): Json {
  const set = studio.sets.get(setId) as Json;
  const cases = set["cases"] as Json[];
  const results = cases.map((c) => {
    const fails = studio.failing.has(c["caseId"] as string);
    return {
      caseId: c["caseId"],
      question: c["question"],
      state: running ? "STUDIO_TEST_CASE_STATE_RUNNING" : fails ? "STUDIO_TEST_CASE_STATE_FAILED" : "STUDIO_TEST_CASE_STATE_PASSED",
      checks: running
        ? []
        : ((c["checks"] as Json[]) ?? []).map((ch) => ({
            check: ch,
            passed: !fails,
            expected: "Hands off to Booking",
            observed: fails ? "Answered itself; no handoff" : "Handed off to Booking",
          })),
      answer: fails ? "We open at 9 on Saturdays." : "Booking can help with that.",
      sessionId: `case-session-${c["caseId"]}`,
      promptTokens: "800",
      outputTokens: "20",
      ms: "1500",
    };
  });
  const failed = running ? 0 : results.filter((r) => String(r.state).endsWith("FAILED")).length;
  const passed = running ? 0 : results.length - failed;
  return {
    name: `${set["name"]}/runs/${runId}`,
    runId,
    state: running ? "STUDIO_TEST_SET_RUN_STATE_RUNNING" : failed ? "STUDIO_TEST_SET_RUN_STATE_FAILED" : "STUDIO_TEST_SET_RUN_STATE_PASSED",
    createTime: "2026-12-05T10:00:00Z",
    passed,
    failed,
    errored: 0,
    total: results.length,
    results,
    promptTokens: "1600",
    outputTokens: "40",
  };
}

function sites(req: AuthSeen): { status: number; body?: unknown } {
  const [path = ""] = req.url.split("?");
  if (path === `${PARENT}/studioSessions` && req.method === "POST") {
    if (studio.startRefusal) return studio.startRefusal;
    const body = camelKeys(req.body) as Json;
    const id = (body["sessionId"] as string) || `sess-${studio.tokens.size + 1}`;
    const draft = body["draft"] as Json | undefined;
    if (draft && Number(draft["baseVersion"]) !== studio.version) return err(409, 10, "the config changed");
    if (draft) studio.drafts.add(id);
    studio.issued++;
    const token = `eyJhbGciOiJIUzI1NiJ9.${TOKEN_MARK}-${studio.issued}.sig`;
    studio.tokens.set(id, token);
    const visitor = (body["visitor"] as Json | undefined) ?? {};
    const active = (body["activeAgents"] as string[] | undefined) ?? ["page", "support", "booking"];
    return {
      status: 200,
      body: {
        name: `organizations/${ORG}/sites/${SITE}/studioSessions/${id}`,
        session_id: id,
        token,
        expire_time: new Date(Date.now() + studio.ttlMs).toISOString(),
        active_agents: active,
        starting_agent: (body["startingAgent"] as string | undefined) ?? "page",
        visitor: { page_path: visitor["pagePath"] ?? "/", now: visitor["now"] ?? "", time_zone: visitor["timeZone"] ?? "America/Denver", device: visitor["device"] ?? "STUDIO_DEVICE_DESKTOP" },
        edge_url: studio.edgeUrl ?? `${fakeBase()}/edge`,
        site: EDGE_SITE,
        ...(draft ? { draft: { sealed: true, digest: studio.digest, base_version: String(studio.version), changed: ["replies", "guardrails"] } } : {}),
      },
    };
  }
  if (path === `${PARENT}/agentConfig` && req.method === "GET") {
    return { status: 200, body: { name: `organizations/${ORG}/sites/${SITE}/agentConfig`, version: String(studio.version), page: { enabled: true } } };
  }
  if (path === `${PARENT}/agentConfig` && req.method === "PATCH") {
    const params = new URLSearchParams(req.url.split("?")[1] ?? "");
    studio.saves.push({ url: req.url, body: req.body });
    if (params.get("studioDraftDigest") !== studio.digest) return err(400, 9, "draft changed", "STUDIO_DRAFT_CHANGED");
    if (Number(params.get("expectedVersion")) !== studio.version) return err(409, 10, "version mismatch");
    studio.version++;
    return { status: 200, body: { ...(req.body as Json), version: String(studio.version) } };
  }
  if (path === `${PARENT}/studioTestSets` && req.method === "GET") {
    return { status: 200, body: { studio_test_sets: [...studio.sets.values()].map(({ cases: _c, ...s }) => ({ ...s, cases: _c })) } };
  }
  if (path === `${PARENT}/studioTestSets` && req.method === "POST") {
    const body = camelKeys(req.body) as Json;
    const id = `set-${studio.sets.size + 1}`;
    const s = storedSet(id, body["displayName"] as string, body["cases"] as Json[]);
    studio.sets.set(id, s);
    return { status: 200, body: s };
  }
  const one = new RegExp(`^${PARENT}/studioTestSets/([^/:]+)(:estimate|:run|/runs(?:/([^/]+))?)?$`).exec(path);
  if (one) {
    const id = one[1] as string;
    const set = studio.sets.get(id);
    if (!set) return err(404, 5, "test set not found");
    const op = one[2];
    if (!op && req.method === "GET") return { status: 200, body: set };
    if (!op && req.method === "DELETE") {
      studio.sets.delete(id);
      return { status: 200, body: {} };
    }
    if (!op && req.method === "PATCH") {
      const body = camelKeys(req.body) as Json;
      if (body["etag"] !== set["etag"]) return err(409, 10, "etag mismatch");
      const next = { ...storedSet(id, body["displayName"] as string, body["cases"] as Json[]), etag: `etag-${id}-2` };
      studio.sets.set(id, next);
      return { status: 200, body: next };
    }
    if (op === ":estimate" && req.method === "POST") {
      return {
        status: 200,
        body: { cases: (set["cases"] as Json[]).length, estimated_tokens: "12400", basis: "recent_runs", free_runs_left: 0, billed_to_credits: true, estimate_token: "est-1" },
      };
    }
    if (op === ":run" && req.method === "POST") {
      if ((camelKeys(req.body) as Json)["estimateToken"] !== "est-1") return err(400, 9, "estimate required");
      const runId = `run-${studio.setRuns.size + 1}`;
      const draft = Boolean((camelKeys(req.body) as Json)["draft"]);
      studio.setRuns.set(runId, { set: id, polls: 0, draft });
      return { status: 200, body: { ...runResult(id, runId, studio.runPolls > 0), draft } };
    }
    if (op?.startsWith("/runs") && req.method === "GET") {
      const runId = one[3];
      if (!runId) {
        return { status: 200, body: { runs: [...studio.setRuns.entries()].filter(([, r]) => r.set === id).map(([rid]) => runResult(id, rid, false)) } };
      }
      const r = studio.setRuns.get(runId);
      if (!r) return err(404, 5, "run not found");
      r.polls++;
      return { status: 200, body: { ...runResult(id, runId, r.polls < studio.runPolls), draft: r.draft } };
    }
  }
  return { status: 404 };
}

function edge(req: AuthSeen): { status: number; body?: unknown } {
  const [path = "", q = ""] = req.url.split("?");
  const prefix = `/v1/s/${EDGE_SITE}/studio/`;
  if (!path.startsWith(prefix)) return { status: 404, body: { error: "Not found." } };
  const token = req.headers?.["nxis-studio-session"] ?? "";
  const session = [...studio.tokens.entries()].find(([, t]) => t === token)?.[0];
  if (studio.expireNext > 0) {
    studio.expireNext--;
    return { status: 401, body: { error: "This test session has expired." } };
  }
  if (!session) return { status: 401, body: { error: "A test session is required." } };
  const rest = path.slice(prefix.length);
  if (rest === "runs" && req.method === "POST") {
    const runId = `r-${studio.runs.size + 1}`;
    studio.runs.set(runId, { polls: 0, question: (req.body as Json)["text"] as string, session });
    return { status: 202, body: { runId, after: 0 } };
  }
  const run = /^runs\/([^/]+)$/.exec(rest);
  if (run && req.method === "GET") {
    const r = studio.runs.get(run[1] as string);
    if (!r) return { status: 404, body: { error: "Not found." } };
    r.polls++;
    if (r.polls <= studio.runningPolls) return { status: 200, body: { runId: run[1], status: "running" } };
    const drafted = studio.drafts.has(r.session);
    return {
      status: 200,
      body: {
        runId: run[1],
        status: "done",
        answer: drafted ? studio.draftAnswer : studio.answer,
        firstSeq: 1,
        lastSeq: (drafted ? draftEvents() : studio.events).length,
        usage: { promptTokens: 2700, outputTokens: 70, ms: 2400 },
      },
    };
  }
  if (rest === "events" && req.method === "GET") {
    const after = Number(new URLSearchParams(q).get("after") ?? 0);
    const all = (studio.drafts.has(session) ? draftEvents() : studio.events).map((event, i) => ({ seq: i + 1, event }));
    const page = all.filter((e) => e.seq > after).slice(0, 10);
    return { status: 200, body: { events: page, last: all.length } };
  }
  return { status: 404, body: { error: "Not found." } };
}
