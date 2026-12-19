/**
 * `nxis actions policy [set]`, `nxis actions agents [allow|block|forget]` and `nxis actions log`,
 * against the in-process provisioning endpoint. Its tools answer as the server does, from a small
 * model of the site's rules and agents list.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/args.js";
import {
  cmdActionsAgentAccess,
  cmdActionsAgents,
  cmdActionsLog,
  cmdActionsPolicy,
  cmdActionsPolicySet,
} from "../src/commands/action-policy.js";
import { CliError, ExitCode } from "../src/errors.js";
import type { Asker } from "../src/prompt.js";
import { setTrace } from "../src/trace.js";
import { KEY, capture, cleanFake, fake, resetFake, startFake, stopFake, toolCalls } from "./support/fake-endpoints.js";

beforeAll(startFake);
afterAll(stopFake);
beforeEach(() => {
  resetFake();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  model();
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanFake();
  setTrace({ verbose: false, dryRun: false });
});

async function caught(fn: () => Promise<unknown>): Promise<CliError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    return err as CliError;
  }
  throw new Error("expected a failure");
}

const yes: Asker = { interactive: true, confirm: async () => true };
const no: Asker = { interactive: true, confirm: async () => false };
const nobody: Asker = { interactive: false, confirm: async () => false };

type Row = Record<string, unknown>;
const DEFAULTS: Record<string, Row> = {
  low: { risk: "low", agents: "any", proof: "email", confirm: "never", fields: ["name", "email"], enabled: true, max_per_day: 20 },
  medium: { risk: "medium", agents: "any", proof: "signin", confirm: "outside-permission", fields: ["name", "email"], enabled: true, max_per_day: 10 },
  high: { risk: "high", agents: "allowed", proof: "signin", confirm: "always", fields: ["name", "email", "phone"], enabled: true, max_per_day: 3 },
};

/** The site's rules and agents, as the server would hold them. */
let rules: Record<string, Row>;
let agents: Row[];

function row(action: string, type: string, tier: string): Row {
  const own = rules[type];
  const d = DEFAULTS[(own?.["risk"] as string) ?? tier] as Row;
  return { action, action_type: type, ...d, ...(own ?? {}), tier_max_per_day: d["max_per_day"], set_by_owner: own ?? null };
}

function policy(): Row {
  return {
    site: "site-1",
    configured: true,
    actions: [row("quote", "QuoteAction", "low"), row("schedule", "ScheduleAction", "medium")],
    default: row("default", "", "medium"),
    signatures: "track",
    agents,
    enforced: false,
    applies: "These rules are saved, and NxisAI checks them against every agent's request.",
  };
}

const ORDER: Record<string, string[]> = {
  risk: ["low", "medium", "high"],
  proof: ["none", "email", "signin", "key"],
  confirm: ["never", "outside-permission", "always"],
};

function model(): void {
  rules = {};
  agents = [{ agent: "shopbot.example", access: "block", host: "shopbot.example", level: null, invalid_signatures_7d: 0 }];
  fake.responses["nxis_action_policy"] = () => policy();
  fake.responses["nxis_set_action_policy"] = (a) => {
    const type = a["action"] === "quote" ? "QuoteAction" : a["action"] === "default" ? "" : "ScheduleAction";
    const name = type === "" ? "default" : (a["action"] as string);
    const tier = type === "QuoteAction" ? "low" : "medium";
    const before = row(name, type, tier);
    const saved = { ...rules };
    const { site: _s, action: _a, mode: _m, reset, ...given } = a;
    if (reset) delete rules[type];
    else rules[type] = { ...(rules[type] ?? {}), ...given };
    const after = row(name, type, tier);
    const loosened = [
      ...["risk", "proof", "confirm"].filter((k) => {
        const o = ORDER[k] as string[];
        return o.indexOf(after[k] as string) < o.indexOf(before[k] as string);
      }),
      ...((after["max_per_day"] as number) > (before["max_per_day"] as number) ? ["max_per_day"] : []),
    ];
    const out = { ...policy(), mode: a["mode"] ?? "save", saved: a["mode"] !== "preview", change: { action: name, action_type: type, before, after, changed: Object.keys(given), loosened, means: "The rule in words." } };
    if (a["mode"] === "preview") rules = saved;
    return out;
  };
  fake.responses["nxis_agent_access"] = (a) => {
    const agent = typeof a["agent"] === "string" ? (a["agent"] as string).toLowerCase() : undefined;
    let changed: Row | undefined;
    if (agent) {
      const was = agents.find((x) => x["agent"] === agent);
      agents = agents.filter((x) => x["agent"] !== agent);
      if (a["access"] !== "forget") agents.push({ agent, access: a["access"], host: agent, level: agent === "claude.ai" ? "key-proven" : null, invalid_signatures_7d: 0 });
      changed = { agent, access: a["access"] === "forget" ? "forgotten" : a["access"], before: was?.["access"] ?? null };
    }
    return {
      signatures: "track",
      configured: true,
      refusing: false,
      means: "Served as an anonymous visitor and recorded.",
      agents,
      invalid_signatures: { since: "2026-12-10T12:00:00Z", total: 14, claimed: [{ agent: "chatgpt.com", count: 14, turned_away: false }] },
      warnings: ["14 requests claimed to be chatgpt.com but didn't check out. They were served as anonymous visitors."],
      level_window_days: 30,
      ...(changed ? { changed } : {}),
    };
  };
  fake.responses["nxis_action_log"] = (a) => ({
    site: "site-1",
    since: "2026-12-10T12:00:00Z",
    filters: { since: a["since"] ?? "7d", agent: a["agent"] ?? null, outcome: a["outcome"] ?? null, signature: a["signature"] ?? null },
    entries: [
      { id: "a-1", at: "2026-12-17T09:41:00Z", kind: "attempt", action: "quote", agent: "https://claude.ai/oauth", agent_name: "Claude", agent_level: "key-proven", person_type: "visitor", person: "pw-1", outcome: "committed", confirmation_id: "TR-2214", signature: "verified", count: 1 },
      { id: "a-2", at: "2026-12-17T08:30:00Z", kind: "attempt", agent: "https://claude.ai/oauth", agent_name: "Claude", agent_level: "named", person_type: "visitor", person: "pw-2", outcome: "refused", detail: "rate_limited", count: 1 },
      { id: "s-1", at: "2026-12-17T09:00:00Z", kind: "signature", action: null, agent_level: "anonymous", person_type: "none", outcome: "served", signature: "invalid", claimed_agent: "https://chatgpt.com", count: 14 },
    ],
    next_page_token: null,
  });
}

const flags = (...argv: string[]) => parseArgs(argv).flags;

describe("actions policy", () => {
  it("reads the rules with nxis_action_policy, and --json is the tool's answer", async () => {
    const { ctx, out } = capture();
    await cmdActionsPolicy(ctx);
    expect(toolCalls()).toEqual([{ endpoint: "provisioning", tool: "nxis_action_policy", args: { site: "site-1" }, key: KEY }]);
    expect(out.json).toEqual({ ok: true, ...policy() });
    expect(out.text).toMatch(/Action\s+Risk\s+Agents\s+Proof\s+Confirm\s+Per day\s+Sends/);
    expect(out.text).toMatch(/quote\s+low\s+any\s+email\s+never\s+20\s+name,email/);
    expect(out.text).toMatch(/schedule\s+medium\s+any\s+signin\s+outside-permission\s+10/);
    expect(out.text).toContain("nxis actions policy set <action>");
  });

  it("marks a rule the owner set", async () => {
    rules["ScheduleAction"] = { risk: "high" };
    const { ctx, out } = capture();
    await cmdActionsPolicy(ctx);
    expect(out.text).toMatch(/schedule \*\s+high\s+allowed\s+signin\s+always\s+3/);
  });
});

describe("actions policy set", () => {
  it("a change that only tightens previews, then saves without asking", async () => {
    const { ctx, out } = capture();
    await cmdActionsPolicySet(ctx, { action: "schedule", flags: flags("--agents", "allowed", "--confirm", "always"), asker: nobody });
    expect(toolCalls().map((c) => [c.tool, c.args["mode"]])).toEqual([
      ["nxis_set_action_policy", "preview"],
      ["nxis_set_action_policy", "save"],
    ]);
    expect(toolCalls()[1]?.args).toEqual({ site: "site-1", action: "schedule", agents: "allowed", confirm: "always", mode: "save" });
    expect(out.json).toMatchObject({ ok: true, site: "site-1", saved: true, change: { action: "schedule", loosened: [] } });
    expect(out.text).toContain("Saved. schedule: The rule in words.");
  });

  it("raising the cap needs a yes: without a terminal it stops with confirmation_required (exit 2) and saves nothing", async () => {
    const { ctx } = capture();
    const err = await caught(() => cmdActionsPolicySet(ctx, { action: "quote", flags: flags("--max-per-day", "50"), asker: nobody }));
    expect(err.reason).toBe("confirmation_required");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.details).toMatchObject({ site: "site-1", action: "quote", loosened: ["max_per_day"] });
    expect(toolCalls().map((c) => c.args["mode"])).toEqual(["preview"]);
    expect(rules).toEqual({});
  });

  it("a no at the terminal is cancelled; a yes, or --yes, saves", async () => {
    const { ctx } = capture();
    expect((await caught(() => cmdActionsPolicySet(ctx, { action: "schedule", flags: flags("--risk", "low"), asker: no }))).reason).toBe("cancelled");
    expect(rules).toEqual({});
    await cmdActionsPolicySet(ctx, { action: "schedule", flags: flags("--risk", "low"), asker: yes });
    expect(rules["ScheduleAction"]).toEqual({ risk: "low" });
    await cmdActionsPolicySet(ctx, { action: "quote", flags: flags("--max-per-day", "40", "--proof", "none"), yes: true, asker: nobody });
    expect(rules["QuoteAction"]).toEqual({ max_per_day: 40, proof: "none" });
  });

  it("sends --fields as a list, and --reset alone", async () => {
    const { ctx } = capture();
    await cmdActionsPolicySet(ctx, { action: "quote", flags: flags("--fields", "name, email"), asker: nobody });
    expect(toolCalls()[1]?.args).toMatchObject({ fields: ["name", "email"] });
    rules["ScheduleAction"] = { risk: "high" };
    await cmdActionsPolicySet(ctx, { action: "schedule", flags: flags("--reset"), yes: true });
    expect(toolCalls()[3]?.args).toEqual({ site: "site-1", action: "schedule", reset: true, mode: "save" });
    expect(rules["ScheduleAction"]).toBeUndefined();
  });

  it.each([
    [[], "rule"],
    [["--risk", "extreme"], "risk"],
    [["--risk"], "risk"],
    [["--max-per-day", "-1"], "max_per_day"],
    [["--max-per-day", "10001"], "max_per_day"],
    [["--max-per-day", "2.5"], "max_per_day"],
    [["--fields", "name,address"], "fields"],
    [["--reset", "--risk", "low"], "reset"],
  ])("refuses %j with invalid_input (exit 1), and sends nothing", async (argv, field) => {
    const { ctx } = capture();
    const err = await caught(() => cmdActionsPolicySet(ctx, { action: "quote", flags: flags(...(argv as string[])) }));
    expect(err.reason).toBe("invalid_input");
    expect(err.exitCode).toBe(ExitCode.ERROR);
    expect(err.details["field"]).toBe(field);
    expect(toolCalls()).toEqual([]);
  });

  it("no action is invalid_input", async () => {
    const { ctx } = capture();
    expect((await caught(() => cmdActionsPolicySet(ctx, { flags: flags("--risk", "low") }))).details["field"]).toBe("action");
  });

  it("the server's refusal (no route for the action) is invalid_input with its words", async () => {
    fake.errors["nxis_set_action_policy"] = JSON.stringify({ ok: false, reason: "invalid_input", message: "This site has no route for PayAction. Set one up before giving it a rule." });
    const { ctx } = capture();
    const err = await caught(() => cmdActionsPolicySet(ctx, { action: "pay", flags: flags("--risk", "high") }));
    expect(err.reason).toBe("invalid_input");
    expect(err.exitCode).toBe(ExitCode.ERROR);
    expect(err.message).toBe("This site has no route for PayAction. Set one up before giving it a rule.");
  });

  it("under --dry-run the preview runs and the save is withheld", async () => {
    setTrace({ verbose: false, dryRun: true });
    const { ctx } = capture();
    const err = await caught(() => cmdActionsPolicySet(ctx, { action: "quote", flags: flags("--max-per-day", "50") }));
    expect(err.reason).toBe("dry_run");
    expect(err.exitCode).toBe(ExitCode.OK);
    expect(toolCalls().map((c) => c.args["mode"])).toEqual(["preview"]);
  });
});

describe("actions agents", () => {
  it("lists agents with level and invalid signatures, and the warnings", async () => {
    const { ctx, out } = capture();
    await cmdActionsAgents(ctx);
    expect(toolCalls()).toEqual([{ endpoint: "provisioning", tool: "nxis_agent_access", args: { site: "site-1" }, key: KEY }]);
    expect(out.json).toMatchObject({ ok: true, site: "site-1", agents: [{ agent: "shopbot.example", access: "block" }], invalid_signatures: { total: 14 } });
    expect(out.text).toMatch(/shopbot\.example\s+blocked\s+not seen\s+0/);
    expect(out.text).toContain("14 requests claimed to be chatgpt.com but didn't check out.");
    expect(out.text).toContain("nxis actions log --signature invalid");
  });

  it("allow asks first, then answers with the level", async () => {
    const { ctx, out } = capture();
    const err = await caught(() => cmdActionsAgentAccess(ctx, { access: "allow", agent: "claude.ai", asker: nobody }));
    expect(err.reason).toBe("confirmation_required");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(toolCalls()).toEqual([]);
    await cmdActionsAgentAccess(ctx, { access: "allow", agent: "claude.ai", asker: yes });
    expect(toolCalls()[0]?.args).toEqual({ site: "site-1", agent: "claude.ai", access: "allow" });
    expect(out.json).toMatchObject({ ok: true, changed: { agent: "claude.ai", access: "allow", before: null } });
    expect(out.text).toBe("Allowed claude.ai (key-proven).");
  });

  it("block doesn't ask", async () => {
    const { ctx, out } = capture();
    await cmdActionsAgentAccess(ctx, { access: "block", agent: "evil.example", asker: nobody });
    expect(out.text).toBe("Blocked evil.example.");
  });

  it("forget asks only when it lifts a block", async () => {
    const { ctx, out } = capture();
    const err = await caught(() => cmdActionsAgentAccess(ctx, { access: "forget", agent: "shopbot.example", asker: nobody }));
    expect(err.reason).toBe("confirmation_required");
    await cmdActionsAgentAccess(ctx, { access: "forget", agent: "shopbot.example", yes: true });
    expect(out.json).toMatchObject({ changed: { access: "forgotten", before: "block" } });
    expect(out.text).toContain("Forgot shopbot.example. It was blocked");
    await cmdActionsAgentAccess(ctx, { access: "forget", agent: "nobody.example", asker: nobody });
    expect(out.text).toBe("nobody.example wasn't on the list; nothing changed.");
  });

  it("no agent, or another access word, is invalid_input", async () => {
    const { ctx } = capture();
    expect((await caught(() => cmdActionsAgentAccess(ctx, { access: "allow" }))).details["field"]).toBe("agent");
    expect((await caught(() => cmdActionsAgentAccess(ctx, { access: "trust", agent: "x.example" }))).details["field"]).toBe("access");
    expect(toolCalls()).toEqual([]);
  });
});

describe("actions log", () => {
  it("passes the filters to nxis_action_log, and --json is the tool's answer", async () => {
    const { ctx, out } = capture();
    await cmdActionsLog(ctx, flags("--since", "1d", "--agent", "claude.ai", "--outcome", "committed", "--signature", "Invalid", "--limit", "20"));
    expect(toolCalls()[0]?.args).toEqual({ site: "site-1", since: "1d", agent: "claude.ai", outcome: "committed", signature: "invalid", limit: 20 });
    expect(out.json).toMatchObject({ ok: true, site: "site-1", entries: [{ id: "a-1" }, { id: "a-2" }, { id: "s-1" }] });
    expect(out.text).toContain("2026-12-17 09:41Z  Claude [key-proven]  quote  committed TR-2214  signature verified");
    expect(out.text).toContain("2026-12-17 08:30Z  Claude [named]  unknown action  refused (rate_limited)");
    expect(out.text).toContain("2026-12-17 09:00Z  https://chatgpt.com  signature didn't check out  x14, served as anonymous");
  });

  it("with no flags reads the default window", async () => {
    const { ctx } = capture();
    await cmdActionsLog(ctx, flags());
    expect(toolCalls()[0]?.args).toEqual({ site: "site-1" });
  });

  it("refuses a bad --signature or --limit before sending", async () => {
    const { ctx } = capture();
    expect((await caught(() => cmdActionsLog(ctx, flags("--signature", "forged")))).reason).toBe("invalid_input");
    expect((await caught(() => cmdActionsLog(ctx, flags("--limit", "0")))).reason).toBe("invalid_input");
    expect((await caught(() => cmdActionsLog(ctx, flags("--since")))).reason).toBe("invalid_input");
    expect(toolCalls()).toEqual([]);
  });

  it("reads under --dry-run", async () => {
    setTrace({ verbose: false, dryRun: true });
    const { ctx, out } = capture();
    await cmdActionsLog(ctx, flags());
    expect(out.json).toMatchObject({ ok: true });
  });
});
