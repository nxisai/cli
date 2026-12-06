/**
 * The Studio tools, which the CLI answers itself (surface `local`): a coding agent tests the site's
 * hosted agents the way an owner does in Studio.
 *
 * @remarks
 * They do what `nxis studio …` does, through the same code, so a tool result is the command's
 * `--json` object. A session is named by its id; its token stays inside the CLI's process and its
 * private state file, so it never lands in an agent's context or logs.
 *
 * Running a test set bills the organization's credits, so `nxis_studio_run_set` shows the person
 * the estimate over elicitation and runs only on their yes. A client that can't elicit gets
 * `confirmation_unavailable`, whatever the server's flags: the person runs `nxis studio run` in a
 * terminal instead. Saving compared settings (`nxis_studio_save_draft`) is asked the same way.
 *
 * Compare: `draft` on start and run_set, and `nxis_studio_compare`, test unsaved agent settings in
 * that session (or run) only; the live agents and every visitor are unaffected.
 *
 * The operations are imported when a tool runs, so importing the registry loads zod alone.
 */

import { z } from "zod";
import { defineLocalTool } from "./define.js";
import { noGuide } from "../guide.js";

type Result = Record<string, unknown>;

/** @returns The operations, loaded on first use. */
const ops = () => import("../commands/studio.js");

/** The `site` argument: an id or a domain, defaulting to the CLI's current site. */
const site = z.string().describe("Site id or domain. Defaults to the site saved in the CLI.").optional();

const sessionId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe("A test session's id, as nxis_studio_start returned it. Defaults to the site's current test session.")
  .optional();

const agentId = z.string().trim().min(1).max(80);

/** The visitor and the agents of a session or a test case. */
const startShape = {
  agent: agentId.describe("The agent the visitor reaches first (page, support, booking …). Must be active. Default: page when active.").optional(),
  active: z
    .array(agentId)
    .max(50)
    .describe("The agents taking part, by catalog id. Default: every agent the site has on.")
    .optional(),
  page: z.string().max(512).describe("The page the visitor is on: a path starting with /. Default: /.").optional(),
  now: z.string().max(64).describe("The visitor's local date and time, RFC 3339 with offset (2027-06-05T19:30:00-06:00). Default: now.").optional(),
  time_zone: z.string().max(64).describe("The visitor's IANA time zone (America/Denver). Default: from now, else the site's.").optional(),
  device: z.enum(["desktop", "phone"]).describe("Default: desktop.").optional(),
};

/** Unsaved agent settings, to test without saving. */
const draft = z
  .strictObject({
    agent_config: z
      .record(z.string(), z.unknown())
      .describe("The agent settings as a save would send them (page, support, policy, kill_switch …), whole."),
    base_version: z
      .number()
      .int()
      .min(0)
      .describe("The stored version these settings were made from (nxis_agents_status shows it). Default: the stored version now.")
      .optional(),
  })
  .describe("Unsaved agent settings, tested in this session or run only.");

/** A check, in the vocabulary test-set files use. */
const check = z
  .object({
    kind: z.enum(["searched_type", "cited_type", "handed_off", "declined", "emergency_line", "advice_line", "opened_form", "not_found"]),
    type: z.string().max(200).describe("searched_type, cited_type: a schema.org type, such as Event.").optional(),
    agent: z.string().max(200).describe("handed_off: the agent's catalog id.").optional(),
    form: z.string().max(200).describe("opened_form, optional: a form or card kind, or a site action.").optional(),
    negate: z.boolean().describe("True: the agent should NOT do this.").optional(),
  })
  .strict();

const testCase = z
  .object({
    case_id: z.string().max(200).describe("Keep a case's id when editing it, so its results stay linked.").optional(),
    question: z.string().min(1).max(2000).describe("What the visitor asks."),
    starting_agent: agentId.optional(),
    active_agents: z.array(agentId).max(50).optional(),
    visitor: z
      .object({
        page_path: z.string().max(512).optional(),
        now: z.string().max(64).optional(),
        time_zone: z.string().max(64).optional(),
        device: z.enum(["desktop", "phone"]).optional(),
      })
      .strict()
      .optional(),
    checks: z.array(check).min(1).max(20).describe("What should happen; every one must pass."),
    note: z.string().max(2000).optional(),
  })
  .strict();

export const studioStartTool = defineLocalTool<Result>()({
  name: "nxis_studio_start",
  description:
    "Start a Studio test session on the site: the site's real hosted agents, with NxisAI's instructions, guardrails " +
    "and handoffs, answering as they would a visitor, marked as a test (never in transcripts; billed on the Test " +
    "line when a question is asked). Choose the starting agent, the active agents, and the visitor's page, local " +
    "time and device; with draft, unsaved agent settings apply in this session only. Returns the session id, never " +
    "a token, and for a draft its digest; it becomes the site's current session. Then nxis_studio_ask.",
  input: z.strictObject({ site, ...startShape, draft: draft.optional() }),
  takesSite: true,
  readOnly: true,
  hints: { openWorld: false },
  async call(ctx, args) {
    const { startOp, draftOf, scoped } = await ops();
    const c = scoped(ctx, args.site);
    const { draft: given, ...rest } = args;
    const d = given ? await draftOf(c, given, given.base_version, "draft") : undefined;
    return (await startOp(c, { ...rest, draft: d })).json;
  },
});

export const studioAskTool = defineLocalTool<Result>()({
  name: "nxis_studio_ask",
  description:
    "Ask one question in a test session as the visitor, and wait for the answer. Returns the answer and its steps: " +
    "the searches and the records they cited, handoffs, guardrails and refusals, cards shown, tokens and time. The " +
    "conversation continues across calls in the same session. Billed to the organization's credits on the Test line. " +
    "Without a session, starts one with every agent the site has on.",
  input: z.strictObject({
    site,
    session_id: sessionId,
    question: z.string().min(1).max(2000).describe("What the visitor says."),
  }),
  takesSite: true,
  readOnly: false,
  hints: { destructive: false, idempotent: false, openWorld: false },
  async call(ctx, args) {
    const { askOp, scoped } = await ops();
    return (await askOp(scoped(ctx, args.site), { question: args.question, session: args.session_id })).json;
  },
});

export const studioEventsTool = defineLocalTool<Result>()({
  name: "nxis_studio_events",
  description:
    "The AG-UI events of a test session after a sequence number: runs, model steps, the agents' words, tool calls " +
    "with a summary of each result (size and cited record ids, never their text), handoffs, guardrails and usage. " +
    "Read again from `last` for newer ones. Read-only.",
  input: z.strictObject({
    site,
    session_id: sessionId,
    after: z.number().int().min(0).describe("Only events after this sequence number. Default: 0.").optional(),
  }),
  takesSite: true,
  readOnly: true,
  hints: { openWorld: false },
  async call(ctx, args) {
    const { eventsOp, scoped } = await ops();
    const page = await eventsOp(scoped(ctx, args.site), { session: args.session_id, after: args.after });
    return { ok: true, ...page };
  },
});

export const studioSetsTool = defineLocalTool<Result>()({
  name: "nxis_studio_sets",
  description:
    "The site's Studio test sets (saved visitor questions with what should happen), each with its last run. With " +
    "set (an id or a name): that set's cases and checks, and its etag. Read-only.",
  input: z.strictObject({ site, set: z.string().trim().min(1).max(200).describe("A test set's id or name.").optional() }),
  takesSite: true,
  readOnly: true,
  hints: { openWorld: false },
  async call(ctx, args) {
    const { setsOp, setShowOp, scoped } = await ops();
    const c = scoped(ctx, args.site);
    return (args.set ? await setShowOp(c, args.set) : await setsOp(c)).json;
  },
});

export const studioSaveSetTool = defineLocalTool<Result>()({
  name: "nxis_studio_save_set",
  description:
    "Create a test set, or with set replace an existing set's cases (and name). Each case is a visitor question with " +
    "its starting agent, active agents, visitor settings and checks: searched_type, cited_type, handed_off, declined, " +
    "emergency_line, advice_line, opened_form, not_found, each with negate for \"should not\". Checks look at what the " +
    "agent did, not its wording.",
  input: z.strictObject({
    site,
    set: z.string().trim().min(1).max(200).describe("The set to replace, by id or name. Leave out to create one.").optional(),
    display_name: z.string().trim().min(1).max(200).describe("The set's name. Needed to create one.").optional(),
    cases: z.array(testCase).min(1).max(100),
  }),
  takesSite: true,
  readOnly: false,
  hints: { destructive: true, idempotent: true, openWorld: false },
  async call(ctx, args) {
    const { saveSetOp, caseOf, scoped } = await ops();
    const cases = args.cases.map((c, i) => caseOf(c, `cases[${i}]`));
    return (await saveSetOp(scoped(ctx, args.site), { set: args.set, display_name: args.display_name, cases })).json;
  },
});

export const studioRunSetTool = defineLocalTool<Result>()({
  name: "nxis_studio_run_set",
  description:
    "Run a test set on NxisAI's side: every case as a visitor, each checked against what the agents did. It bills " +
    "the organization's credits, so the server shows the user the estimate and runs only on their yes; a client that " +
    "can't ask gets confirmation_unavailable. Waits up to wait_seconds for the results (pass or fail per case, with " +
    "what was expected and what the agent did), else returns the run so far and nxis_studio_run_status follows it. " +
    "With draft, the set runs against unsaved agent settings.",
  input: z.strictObject({
    site,
    set: z.string().trim().min(1).max(200).describe("The set, by id or name."),
    draft: draft.optional(),
    wait_seconds: z.number().int().min(0).max(600).describe("How long to wait for the results. Default: 50.").optional(),
  }),
  takesSite: true,
  readOnly: false,
  hints: { destructive: false, idempotent: false, openWorld: false },
  async call(ctx, args) {
    const { runSetOp, guideApprove, runOutcomeJson, draftOf, scoped, TOOL_RUN_WAIT_S } = await ops();
    const c = scoped(ctx, args.site);
    const d = args.draft ? await draftOf(c, args.draft, args.draft.base_version, "draft") : undefined;
    const o = await runSetOp(c, {
      set: args.set,
      draft: d,
      approve: guideApprove(ctx.guide ?? noGuide("agent")),
      waitMs: (args.wait_seconds ?? TOOL_RUN_WAIT_S) * 1000,
    });
    return runOutcomeJson(o);
  },
});

export const studioRunStatusTool = defineLocalTool<Result>()({
  name: "nxis_studio_run_status",
  description:
    "A test set's run, with each case's result: state, checks with expected and observed, the reply, tokens. Without " +
    "run, the set's kept runs (the last 10), newest first, without their results. Read-only.",
  input: z.strictObject({
    site,
    set: z.string().trim().min(1).max(200).describe("The set, by id or name."),
    run: z.string().trim().min(1).max(200).describe("The run's id. Leave out to list the set's runs.").optional(),
  }),
  takesSite: true,
  readOnly: true,
  hints: { openWorld: false },
  async call(ctx, args) {
    const { runsOp, scoped } = await ops();
    return (await runsOp(scoped(ctx, args.site), { set: args.set, run: args.run })).json;
  },
});

export const studioCompareTool = defineLocalTool<Result>()({
  name: "nxis_studio_compare",
  description:
    "Ask the live agents and unsaved agent settings (draft) the same question, in two new test sessions with the same " +
    "agents and visitor, and return both answers with their steps and `differences` (answer, searches, records_cited, " +
    "handoffs, guardrails, forms, outcome). Both run on the real agents; only the draft side uses the unsaved settings. " +
    "Returns `save_with` (digest and base_version) for nxis_studio_save_draft. Billed on the Test line.",
  input: z.strictObject({
    site,
    question: z.string().min(1).max(2000).describe("What the visitor says."),
    draft,
    ...startShape,
  }),
  takesSite: true,
  readOnly: false,
  hints: { destructive: false, idempotent: false, openWorld: false },
  async call(ctx, args) {
    const { compareOp, draftOf, scoped } = await ops();
    const c = scoped(ctx, args.site);
    const { draft: given, site: _site, ...rest } = args;
    const d = await draftOf(c, given, given.base_version, "draft");
    return (await compareOp(c, { ...rest, draft: d })).json;
  },
});

export const studioSaveDraftTool = defineLocalTool<Result>()({
  name: "nxis_studio_save_draft",
  description:
    "Save the agent settings that were compared, exactly: the same draft, with the digest and base_version " +
    "nxis_studio_compare (or nxis_studio_start with a draft) returned. Visitors get them within seconds, so the server " +
    "asks the user first; a client that can't ask gets confirmation_unavailable. Refused when the settings differ from " +
    "the ones compared (studio_draft_changed) or were changed since (version_conflict).",
  input: z.strictObject({
    site,
    draft,
    digest: z.string().trim().regex(/^sha256:[0-9a-fA-F]{64}$/).describe("The digest the comparison returned: sha256:<hex>."),
  }),
  takesSite: true,
  readOnly: false,
  hints: { destructive: true, idempotent: true, openWorld: false },
  async call(ctx, args) {
    const { saveDraftOp, draftOf, guideApprove, scoped } = await ops();
    const c = scoped(ctx, args.site);
    const d = await draftOf(c, args.draft, args.draft.base_version, "draft");
    return (await saveDraftOp(c, { draft: d, digest: args.digest, approve: guideApprove(ctx.guide ?? noGuide("agent")) })).json;
  },
});

/** Every Studio tool, in the order an agent uses them. */
export const STUDIO_TOOLS = [
  studioStartTool,
  studioAskTool,
  studioEventsTool,
  studioSetsTool,
  studioSaveSetTool,
  studioRunSetTool,
  studioRunStatusTool,
  studioCompareTool,
  studioSaveDraftTool,
] as const;
