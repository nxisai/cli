/**
 * "How it answered": what an answer's AG-UI events say the agents did, in a few plain lines.
 *
 * @remarks
 * Read from the edge's events for one question: the searches the model asked for and how many
 * records each brought back (and of which types), handoffs to specialists, guardrails and other
 * refusals, the forms a specialist drew, and the tokens and time each model call took. Pure: no
 * I/O, so the CLI, `nxis mcp serve` and Compare all read an answer the same way.
 *
 * Events carry no tool output and no visitor text, only sizes, ids and types, so nothing here can
 * leak what a record says.
 */

import { plainText } from "./output.js";
import type { SeqEvent } from "./api/studio.js";

type Json = Record<string, unknown>;

/** A search (any tool call that isn't a handoff), and what it brought back. */
export interface StepSearch {
  /** The tool the model called: `nxis_query`, `search_events` … */
  tool: string;
  /** The schema.org type it asked for, when its arguments name one. */
  type: string | null;
  /** Its words, when its arguments have some. Shortened. */
  query: string | null;
  /** How many records its result cited; null before the result arrived. */
  records: number | null;
  /** The types of those records, when the edge says. */
  record_types: string[];
}

/** A handoff to a specialist. */
export interface StepHandoff {
  from: string;
  to: string;
  label: string;
}

/** A refusal: a guardrail, or another (a pause, the spend cap). */
export interface StepRefusal {
  agent: string;
  kind: "guardrail" | "refused";
  /** `input/off_topic` for a guardrail; the edge's words for another refusal. */
  what: string;
  severity: string;
}

/** A card a specialist drew. */
export interface StepForm {
  agent: string;
  id: string;
  kind: string;
}

/** What one answer did. */
export interface Steps {
  /** The agents that took part, in order. */
  agents: string[];
  searches: StepSearch[];
  handoffs: StepHandoff[];
  refusals: StepRefusal[];
  forms: StepForm[];
  /** The last run's outcome: `answered`, `refused`, `handed` … ; null when none finished. */
  outcome: string | null;
  prompt_tokens: number;
  output_tokens: number;
  /** Summed over the model calls. */
  ms: number;
  /** The words the agents said, in order, when the runner didn't give the answer. */
  text: string;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function n(v: unknown): number {
  const x = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(x) ? x : 0;
}

function obj(v: unknown): Json {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}

function parse(v: unknown): Json {
  if (typeof v !== "string") return obj(v);
  try {
    return obj(JSON.parse(v));
  } catch {
    return {};
  }
}

const HANDOFF_TOOL = /^(transfer_to_|handoff_to_|hand_off|talk_to_a_person|transfer_to_agent)/;

/** @returns What the events of one answer say. */
export function summarize(events: SeqEvent[]): Steps {
  const steps: Steps = {
    agents: [],
    searches: [],
    handoffs: [],
    refusals: [],
    forms: [],
    outcome: null,
    prompt_tokens: 0,
    output_tokens: 0,
    ms: 0,
    text: "",
  };
  const calls = new Map<string, { tool: string; args: string; search: StepSearch | null }>();
  const seen = (agent: string) => {
    if (agent && !steps.agents.includes(agent)) steps.agents.push(agent);
  };
  const words: string[] = [];

  for (const { event: e } of events) {
    switch (str(e["type"])) {
      case "RUN_STARTED":
        seen(str(e["agent"]));
        break;
      case "RUN_FINISHED": {
        const outcome = str(obj(e["result"])["outcome"]);
        if (outcome && outcome !== "tool") steps.outcome = outcome;
        break;
      }
      case "TEXT_MESSAGE_START":
        seen(str(e["name"]));
        break;
      case "TEXT_MESSAGE_CONTENT":
        words.push(str(e["delta"]));
        break;
      case "TEXT_MESSAGE_END":
        words.push("\n");
        break;
      case "TOOL_CALL_START": {
        const id = str(e["toolCallId"]);
        calls.set(id, { tool: str(e["toolCallName"]), args: "", search: null });
        break;
      }
      case "TOOL_CALL_ARGS": {
        const c = calls.get(str(e["toolCallId"]));
        if (c) c.args += str(e["delta"]);
        break;
      }
      case "TOOL_CALL_END": {
        const c = calls.get(str(e["toolCallId"]));
        if (!c || HANDOFF_TOOL.test(c.tool)) break;
        const args = parse(c.args);
        const type = str(args["type"]) || str(args["schema_type"]) || str(args["@type"]) || str(args["types"]);
        const query = str(args["query"]) || str(args["text"]) || str(args["q"]);
        c.search = { tool: plainText(c.tool), type: type ? plainText(type) : null, query: query ? short(query, 80) : null, records: null, record_types: [] };
        steps.searches.push(c.search);
        break;
      }
      case "TOOL_CALL_RESULT": {
        const c = calls.get(str(e["toolCallId"]));
        if (!c?.search) break;
        const r = parse(e["content"]);
        const records = Array.isArray(r["records"]) ? r["records"].length : 0;
        c.search.records = records;
        const types = Array.isArray(r["types"]) ? r["types"] : Array.isArray(e["types"]) ? (e["types"] as unknown[]) : [];
        c.search.record_types = [...new Set(types.filter((t): t is string => typeof t === "string").map(plainText))];
        break;
      }
      case "CUSTOM": {
        const name = str(e["name"]);
        const v = obj(e["value"]);
        if (name === "nxis.usage") {
          seen(str(v["agent"]));
          steps.prompt_tokens += n(v["promptTokens"]);
          steps.output_tokens += n(v["outputTokens"]);
          steps.ms += n(v["ms"]);
        } else if (name === "nxis.handoff") {
          const to = plainText(str(v["to"]));
          steps.handoffs.push({ from: plainText(str(v["from"])), to, label: plainText(str(v["label"])) });
          seen(to);
        } else if (name === "nxis.guardrail") {
          // The rule names its stage already (`input/length`); the stage is added only when it doesn't.
          const stage = str(v["stage"]);
          const ruleName = str(v["rule"]);
          const rule = stage && !ruleName.startsWith(`${stage}/`) ? [stage, ruleName].filter(Boolean).join("/") : ruleName || stage;
          steps.refusals.push({ agent: plainText(str(v["agent"])), kind: "guardrail", what: plainText(rule), severity: plainText(str(v["severity"])) });
        } else if (name === "nxis.refused") {
          steps.refusals.push({ agent: plainText(str(v["agent"])), kind: "refused", what: plainText(str(v["error"])) || `HTTP ${n(v["status"])}`, severity: "" });
        } else if (name === "nxis.a2ui") {
          const surfaces = Array.isArray(v["surfaces"]) ? v["surfaces"] : [];
          for (const s of surfaces) {
            const o = obj(s);
            steps.forms.push({ agent: plainText(str(v["agent"])), id: plainText(str(o["id"])), kind: plainText(str(o["kind"])) });
          }
        }
        break;
      }
    }
  }
  steps.text = words.join("").replace(/\n+$/, "").trim();
  return steps;
}

/** @returns The text, one line, at most `max` characters. */
export function short(s: string, max: number): string {
  const one = plainText(s);
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** @returns "1,234". */
export function count(x: number): string {
  return x.toLocaleString("en-US");
}

/** @returns "2.1 s", or "640 ms". */
export function seconds(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** @returns One line per search. */
export function searchLine(s: StepSearch): string {
  const what = s.type ? `Searched ${s.type}` : `Called ${s.tool}`;
  const words = s.query ? ` for "${s.query}"` : "";
  const found =
    s.records === null
      ? ": no result yet"
      : s.records === 0
        ? ": nothing cited"
        : `: ${s.records} record${s.records === 1 ? "" : "s"} cited${s.record_types.length ? ` (${s.record_types.join(", ")})` : ""}`;
  return `${what}${words}${found}`;
}

/** @returns The steps as the lines under "How it answered". */
export function stepLines(steps: Steps, usage?: { prompt_tokens: number; output_tokens: number; ms: number } | null): string[] {
  const lines: string[] = [];
  for (const s of steps.searches) lines.push(searchLine(s));
  for (const h of steps.handoffs) lines.push(`Handed off to ${h.to}${h.label ? ` ("${h.label}")` : ""}${h.from ? ` from ${h.from}` : ""}`);
  for (const r of steps.refusals) {
    lines.push(r.kind === "guardrail" ? `Guardrail: ${r.what}${r.severity ? ` (${r.severity})` : ""}` : `Refused: ${r.what}`);
  }
  for (const f of steps.forms) lines.push(`Showed ${f.kind || "a card"}${f.agent ? ` from ${f.agent}` : ""}`);
  if (!steps.searches.length && !steps.handoffs.length && !steps.refusals.length) lines.push("Answered without searching or handing off");
  const p = usage?.prompt_tokens || steps.prompt_tokens;
  const o = usage?.output_tokens || steps.output_tokens;
  const ms = usage?.ms || steps.ms;
  lines.push(`Tokens: ${count(p)} in, ${count(o)} out; time ${seconds(ms)}`);
  return lines;
}

/** @returns The steps as `--json` and a tool give them. */
export function stepsJson(steps: Steps): Json {
  const { text: _text, ...rest } = steps;
  return rest;
}
