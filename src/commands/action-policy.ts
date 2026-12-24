/**
 * The owner's controls over agents that act on the site: `nxis actions policy [set]`,
 * `nxis actions agents [allow|block|forget]`, `nxis actions log` and `nxis actions revoke`.
 *
 * @remarks
 * Each command is one call to a provisioning tool, and its `--json` is that tool's answer with
 * `ok` and `site`, so the CLI and `nxis mcp serve` give an agent the same object:
 *
 * - `nxis actions policy` is `nxis_action_policy`: one row per action the site takes, then the
 *   default, each with its risk, which agents may act, the proof of the person, when a person
 *   confirms, the details sent, and one person's daily cap.
 * - `nxis actions policy set` is `nxis_set_action_policy`. It previews first (a read), and a change
 *   that lets more through (a lower risk, any agent, a weaker proof, fewer confirmations, more
 *   personal details, a higher cap) needs a yes, as other public-facing writes do; `--yes` says the
 *   user already agreed.
 * - `nxis actions agents` is `nxis_agent_access` with nothing to change: the allowed and blocked
 *   agents with their level and their invalid signatures in 7 days, and a warning per agent that
 *   such requests claimed to be. `allow` needs a yes; so does `forget` on a blocked agent, which
 *   lifts the block. `block` doesn't: it is the safe direction.
 * - `nxis actions log` is `nxis_action_log`.
 * - `nxis actions permissions [--all]` is `nxis_standing_permissions`: what people let agents do
 *   on the site without asking them first, until a date. `nxis actions permissions revoke
 *   <grant-id>` is `nxis_revoke_standing_permission`. It doesn't ask: it is the safe direction.
 * - `nxis actions revoke <person-id>` is `nxis_revoke_visitor`: it ends a person's consent at the
 *   business, so agents can't act for them there until they allow it again. It asks first, since
 *   only the person can undo it; `--yes` says the user already agreed.
 *
 * Who may change these: anyone the organization's provisioning endpoint accepts, which is a member
 * of the organization with its API key. The endpoint refuses anyone else with 403, which exits 3
 * (`forbidden`).
 */

import type { Flags } from "../args.js";
import { bool, str } from "../args.js";
import type { Ctx } from "../context.js";
import { requireSite } from "../context.js";
import { CliError, failed } from "../errors.js";
import { bold, dim, plainText } from "../output.js";
import { confirmOrStop, terminalAsker, type Asker } from "../prompt.js";
import { isDryRun } from "../trace.js";
import {
  ACCESS_CHOICES,
  AGENT_CHOICES,
  CONFIRMS,
  MAX_PER_DAY_LIMIT,
  PERSONAL_FIELDS,
  PROOFS,
  RISKS,
  SIGNATURE_OUTCOMES,
  actionLog,
  actionPolicy,
  agentAccess,
  revokeStandingPermission,
  revokeVisitor,
  setActionPolicy,
  standingPermissions,
  type ActionLogEntry,
  type StandingPermission,
  type AgentAccessEntry,
  type PolicyRow,
  type SetActionPolicyResult,
} from "../tools/index.js";
import { withProvisioning } from "../provisioning/endpoint.js";

/**
 * Maps a tool's refusal onto the exit-code contract: the tool's `invalid_input` (the platform's
 * validation, such as an action the site has no route for) and the server's invalid-params answer
 * exit 1 with `invalid_input` and the server's words; `site_not_found` exits 2.
 */
export function policyRefusal(err: unknown): never {
  if (err instanceof CliError) {
    const said = err.details["tool_error"];
    const reason = said && typeof said === "object" ? (said as Record<string, unknown>)["reason"] : undefined;
    if (err.reason === "tool_error" && reason === "invalid_input") throw failed(err.message, "invalid_input", err.details);
    if (err.reason === "tool_error" && reason === "site_not_found") {
      throw new CliError(err.message, { exitCode: 2, reason: "site_not_found", details: err.details });
    }
    if (err.reason === "mcp_error" && /^Invalid nxis_[a-z_]+ input: /.test(err.message)) {
      throw failed(err.message.replace(/^Invalid nxis_[a-z_]+ input: /, ""), "invalid_input", err.details);
    }
  }
  throw err;
}

/** @returns The value, lowercased, when it is one of `allowed`; else exits 1 naming the flag. */
function word<T extends string>(value: string | undefined, allowed: readonly T[], flag: string): T | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if ((allowed as readonly string[]).includes(v)) return v as T;
  throw failed(`--${flag} takes ${allowed.join(", ")}, not \`${plainText(value)}\`.`, "invalid_input", {
    field: flag.replace(/-/g, "_"),
    allowed: [...allowed],
  });
}

/** @returns The flag given bare (`--risk` with no value): exits 1, naming what it takes. */
function needsValue(flags: Flags, flag: string, takes: string): void {
  if (flags.get(flag) === true) throw failed(`--${flag} needs a value: ${takes}.`, "invalid_input", { field: flag.replace(/-/g, "_") });
}

/** A row's cells for the table: the action, then its rule, `*` marking a rule the owner set. */
function cells(r: PolicyRow): string[] {
  const set = r.set_by_owner && Object.keys(r.set_by_owner).length > 0;
  return [
    `${plainText(r.action ?? "")}${set ? " *" : ""}`,
    r.enabled === false ? "off" : plainText(r.risk ?? ""),
    plainText(r.agents ?? ""),
    plainText(r.proof ?? ""),
    plainText(r.confirm ?? ""),
    r.max_per_day === null || r.max_per_day === undefined ? "-" : String(r.max_per_day),
    (r.fields ?? []).map(plainText).join(","),
  ];
}

/** @returns The rows as an aligned table, with a header. */
function table(head: string[], rows: string[][]): string[] {
  const all = [head, ...rows];
  const widths = head.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  return all.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i] ?? 0))).join("  ").trimEnd());
}

/** The policy table, as `nxis actions policy` prints it. */
function policyLines(data: { actions?: PolicyRow[]; default?: PolicyRow }): string[] {
  const rows = [...(data.actions ?? []), ...(data.default ? [data.default] : [])];
  return table(["Action", "Risk", "Agents", "Proof", "Confirm", "Per day", "Sends"], rows.map(cells));
}

/**
 * Runs `nxis actions policy`: the rules for the current site, as set and as they apply.
 *
 * @throws CliError whatever the tool call throws: `forbidden` (exit 3) when the endpoint refuses
 * the caller.
 */
export async function cmdActionsPolicy(ctx: Ctx): Promise<void> {
  const site = requireSite(ctx);
  const { data } = await actionPolicy.run(ctx, {}).catch(policyRefusal);
  const payload = { ok: true, ...data, site: data?.site ?? site };
  ctx.io.emit(payload, () => {
    const lines = [`Agent action rules for ${site}${data?.configured === false ? " (the defaults; nothing is set yet)" : ""}`, ""];
    lines.push(...policyLines(data ?? {}));
    lines.push("");
    lines.push(dim("* set by you; the rest follow the defaults for the action's risk. Per day is one person's limit."));
    if (data?.applies) lines.push(dim(plainText(data.applies)));
    const allowed = (data?.agents ?? []).filter((a) => a.access === "allow").length;
    const blocked = (data?.agents ?? []).filter((a) => a.access === "block").length;
    lines.push(dim(`Agents: ${allowed} allowed, ${blocked} blocked (\`nxis actions agents\`). Signatures: ${data?.signatures ?? "track"}.`));
    lines.push(dim("Change one: `nxis actions policy set <action> --risk low|medium|high …`."));
    return lines.join("\n");
  });
}

/** Arguments for `nxis actions policy set`. */
export interface PolicySetArgs {
  action?: string;
  flags: Flags;
  yes?: boolean;
  /** For tests. */
  asker?: Asker;
}

/** @returns A loosened field in words, from the rule before and after. */
function loosenedWords(change: NonNullable<SetActionPolicyResult["change"]>): string[] {
  const b = change.before ?? {};
  const a = change.after ?? {};
  const words: Record<string, string> = {
    risk: `risk ${b.risk} to ${a.risk}`,
    agents: "any agent can act, not only the ones you allowed",
    proof: `proof ${b.proof} to ${a.proof}`,
    confirm: `a person confirms ${b.confirm} to ${a.confirm}`,
    fields: `sends ${(a.fields ?? []).join(", ")} (was ${(b.fields ?? []).join(", ")})`,
    max_per_day: `daily cap ${b.max_per_day ?? "none"} to ${a.max_per_day ?? "none"}`,
    enabled: "agents can take the action again",
  };
  return (change.loosened ?? []).map((f) => plainText(words[f] ?? f));
}

/**
 * Runs `nxis actions policy set <action> [--risk …] [--agents …] [--proof …] [--confirm …]
 * [--fields …] [--max-per-day <n>] [--reset]`.
 *
 * @remarks
 * Previews the change first (a read, so `--dry-run` shows it), then saves. A change that lets
 * more through asks first; without a terminal it stops with `confirmation_required` (exit 2)
 * unless `--yes`.
 *
 * @throws CliError `invalid_input` (exit 1) for a bad flag or a rule the server refuses;
 * `confirmation_required` or `cancelled` (exit 2); `dry_run` (exit 0); `forbidden` (exit 3).
 */
export async function cmdActionsPolicySet(ctx: Ctx, args: PolicySetArgs): Promise<void> {
  const action = args.action?.trim();
  if (!action) {
    throw failed(
      "Which action? `nxis actions policy set <action> --risk low|medium|high …`, where <action> is one the site takes (quote, reserve …) or default.",
      "invalid_input",
      { field: "action" },
    );
  }
  const f = args.flags;
  needsValue(f, "risk", RISKS.join(", "));
  needsValue(f, "agents", AGENT_CHOICES.join(", "));
  needsValue(f, "proof", PROOFS.join(", "));
  needsValue(f, "confirm", CONFIRMS.join(", "));
  needsValue(f, "fields", "a list such as name,email,phone");
  needsValue(f, "max-per-day", `a whole number from 0 to ${MAX_PER_DAY_LIMIT}`);
  const input: Parameters<typeof setActionPolicy.run>[1] = { action };
  const risk = word(str(f, "risk"), RISKS, "risk");
  const agents = word(str(f, "agents"), AGENT_CHOICES, "agents");
  const proof = word(str(f, "proof"), PROOFS, "proof");
  const confirm = word(str(f, "confirm"), CONFIRMS, "confirm");
  if (risk) input.risk = risk;
  if (agents) input.agents = agents;
  if (proof) input.proof = proof;
  if (confirm) input.confirm = confirm;
  const fields = str(f, "fields");
  if (fields !== undefined) {
    const list = fields.split(",").map((x) => x.trim()).filter(Boolean);
    if (list.length === 0) throw failed("--fields takes a list such as name,email,phone.", "invalid_input", { field: "fields" });
    input.fields = list.map((x) => word(x, PERSONAL_FIELDS, "fields") as (typeof PERSONAL_FIELDS)[number]);
  }
  const max = str(f, "max-per-day");
  if (max !== undefined) {
    const n = Number(max);
    if (!/^\d+$/.test(max.trim()) || n > MAX_PER_DAY_LIMIT) {
      throw failed(`--max-per-day takes a whole number from 0 to ${MAX_PER_DAY_LIMIT}, not \`${plainText(max)}\`.`, "invalid_input", {
        field: "max_per_day",
      });
    }
    input.max_per_day = n;
  }
  if (f.get("reset") === true || f.get("reset") === "true") input.reset = true;
  if (!input.reset && Object.keys(input).length === 1) {
    throw failed(
      "Nothing to change. Give at least one of --risk, --agents, --proof, --confirm, --fields or --max-per-day, or --reset.",
      "invalid_input",
      { field: "rule" },
    );
  }
  if (input.reset && Object.keys(input).length > 2) {
    throw failed("--reset removes the rule; give it on its own.", "invalid_input", { field: "reset" });
  }

  const site = requireSite(ctx);
  const data = await withProvisioning(ctx, async (provisioning) => {
    const preview = (await setActionPolicy.run(ctx, { ...input, mode: "preview" }, { provisioning })).data;
    const change = preview?.change;
    const loosened = change ? loosenedWords(change) : [];
    if (loosened.length > 0 && !args.yes && !isDryRun()) {
      const name = plainText(change?.action ?? action);
      await confirmOrStop(args.asker ?? terminalAsker, {
        summary:
          `${bold(`Let more through for ${name} on ${site}`)}\n` +
          loosened.map((l) => `  ${l}`).join("\n") +
          (change?.means ? `\n  ${plainText(change.means)}` : ""),
        needsYes:
          "This change lets agents do more on the site than they can today, so it needs a yes. Tell the user what it " +
          "changes, and once they agree, run again with --yes.",
        question: `Save the new rule for ${name}?`,
        cancelled: "Cancelled. The rule is unchanged.",
        details: { site, action: change?.action ?? action, loosened: change?.loosened ?? [], change: change ?? null },
      });
    }
    return (await setActionPolicy.run(ctx, { ...input, mode: "save" }, { provisioning })).data;
  }).catch(policyRefusal);

  const payload = { ok: true, ...data, site: data?.site ?? site };
  ctx.io.emit(payload, () => {
    const change = data?.change;
    const name = plainText(change?.action ?? action);
    const lines = [
      input.reset ? `Saved. ${bold(name)} follows the defaults for its risk again.` : `Saved. ${bold(name)}: ${plainText(change?.means ?? "")}`,
    ];
    if (change?.changed && change.changed.length === 0) lines.push(dim("Nothing changed: the rule was already this."));
    if (data?.enforced === false && data.applies) lines.push(dim(plainText(data.applies)));
    return lines.join("\n");
  });
}

/** The agents list as lines. */
function agentLines(agents: AgentAccessEntry[]): string[] {
  if (agents.length === 0) return ["No agents allowed or blocked. Every agent follows the rules for its level."];
  return table(
    ["Agent", "Access", "Level", "Invalid signatures (7 days)"],
    agents.map((a) => [
      plainText(a.agent ?? ""),
      a.access === "allow" ? "allowed" : a.access === "block" ? "blocked" : plainText(a.access ?? ""),
      a.level ? plainText(a.level) : "not seen",
      String(a.invalid_signatures_7d ?? 0),
    ]),
  );
}

/**
 * Runs `nxis actions agents`: the allowed and blocked agents, their level and invalid signatures in
 * 7 days, and the agents invalid signatures claimed to be.
 */
export async function cmdActionsAgents(ctx: Ctx): Promise<void> {
  const site = requireSite(ctx);
  const { data } = await agentAccess.run(ctx, {}).catch(policyRefusal);
  const payload = { ok: true, site, ...data };
  ctx.io.emit(payload, () => {
    const lines = [`Agents on ${site}`, "", ...agentLines(data?.agents ?? [])];
    const warnings = data?.warnings ?? [];
    if (warnings.length > 0) lines.push("", ...warnings.map((w) => plainText(w)), dim("See them: `nxis actions log --signature invalid`."));
    lines.push("", dim(`Signatures: ${data?.signatures ?? "track"}. ${plainText(data?.means ?? "")}`.trim()));
    lines.push(dim("Level is the one each agent was last seen at in 30 days. `nxis actions agents allow|block|forget <url|host>` changes one."));
    return lines.join("\n");
  });
}

/** Arguments for `nxis actions agents allow|block|forget`. */
export interface AgentAccessArgs {
  access: string;
  agent?: string;
  yes?: boolean;
  /** For tests. */
  asker?: Asker;
}

/**
 * Runs `nxis actions agents allow|block|forget <url|host>`.
 *
 * @remarks
 * `allow` lets the agent take actions that need an allowed agent, so it asks first; `forget` asks
 * when the agent is blocked, since it lifts the block. `block` and the rest don't ask.
 *
 * @throws CliError `invalid_input` (exit 1) without an agent or for one the server refuses;
 * `confirmation_required` or `cancelled` (exit 2); `dry_run` (exit 0); `forbidden` (exit 3).
 */
export async function cmdActionsAgentAccess(ctx: Ctx, args: AgentAccessArgs): Promise<void> {
  const access = word(args.access, ACCESS_CHOICES, "access") as (typeof ACCESS_CHOICES)[number];
  const agent = args.agent?.trim();
  if (!agent) {
    throw failed(`Which agent? \`nxis actions agents ${access} <url|host>\`, such as claude.ai.`, "invalid_input", { field: "agent" });
  }
  const site = requireSite(ctx);
  const data = await withProvisioning(ctx, async (provisioning) => {
    if (!args.yes && !isDryRun() && access !== "block") {
      let ask = access === "allow";
      if (access === "forget") {
        const list = (await agentAccess.run(ctx, {}, { provisioning })).data?.agents ?? [];
        const entry = list.find((a) => (a.agent ?? "").toLowerCase() === agent.toLowerCase());
        ask = entry?.access === "block";
      }
      if (ask) {
        const who = plainText(agent);
        await confirmOrStop(args.asker ?? terminalAsker, {
          summary:
            access === "allow"
              ? `${bold(`Allow ${who} on ${site}`)}\n  It can take actions that only allowed agents can, within each action's rule.`
              : `${bold(`Forget ${who} on ${site}`)}\n  It is blocked now. Forgetting it lifts the block: it follows the rules like any other agent.`,
          needsYes:
            "This lets an agent do more on the site than it can today, so it needs a yes. Once the user agrees, run again with --yes.",
          question: access === "allow" ? `Allow ${who}?` : `Lift the block on ${who}?`,
          cancelled: "Cancelled. The agents list is unchanged.",
          details: { site, agent, access },
        });
      }
    }
    return (await agentAccess.run(ctx, { agent, access }, { provisioning })).data;
  }).catch(policyRefusal);

  const payload = { ok: true, site, ...data };
  ctx.io.emit(payload, () => {
    const stored = plainText(data?.changed?.agent ?? agent);
    const entry = (data?.agents ?? []).find((a) => a.agent === data?.changed?.agent);
    const level = entry?.level ? ` (${plainText(entry.level)})` : " (not seen in the last 30 days)";
    if (access === "allow") return `Allowed ${stored}${level}.`;
    if (access === "block") return `Blocked ${stored}.`;
    return data?.changed?.before
      ? `Forgot ${stored}. It was ${data.changed.before === "allow" ? "allowed" : "blocked"}; it now follows the rules like any other agent.`
      : `${stored} wasn't on the list; nothing changed.`;
  });
}

/** One log entry as a line. */
function logLine(e: ActionLogEntry): string {
  const at = e.at ? e.at.replace("T", " ").replace(/:\d\d(\.\d+)?Z$/, "Z") : "";
  if (e.kind === "signature") {
    const claimed = plainText(e.claimed_agent ?? "an unnamed agent");
    const what = e.outcome === "refused" ? "turned away" : "served as anonymous";
    return `${at}  ${claimed}  signature didn't check out  x${e.count ?? 1}, ${what}`;
  }
  const agent = plainText(e.agent_name ?? e.agent ?? "anonymous");
  const extra = [e.confirmation_id, e.detail ? `(${e.detail})` : ""].filter(Boolean).map((x) => plainText(String(x)));
  const sig = e.signature && e.signature !== "none" ? `  signature ${plainText(e.signature)}` : "";
  return `${at}  ${agent} [${plainText(e.agent_level ?? "")}]  ${plainText(e.action ?? "unknown action")}  ${plainText(e.outcome ?? "")}${extra.length ? ` ${extra.join(" ")}` : ""}${sig}`;
}

/**
 * Runs `nxis actions log [--since 7d] [--agent <host>] [--outcome …] [--signature …] [--limit <n>]
 * [--page-token <token>]`.
 *
 * @throws CliError `invalid_input` (exit 1) for a filter the server refuses; `forbidden` (exit 3).
 */
export async function cmdActionsLog(ctx: Ctx, flags: Flags): Promise<void> {
  for (const [flag, takes] of [
    ["since", "a period such as 7d, 24h or 30m, or a date"],
    ["agent", "a host such as claude.ai, or a client's URL"],
    ["outcome", "an outcome such as committed or refused"],
    ["signature", SIGNATURE_OUTCOMES.join(", ")],
    ["limit", "a whole number from 1 to 500"],
    ["page-token", "next_page_token from the previous answer"],
  ] as const) {
    needsValue(flags, flag, takes);
  }
  const input: Parameters<typeof actionLog.run>[1] = {};
  const since = str(flags, "since");
  const agent = str(flags, "agent");
  const outcome = str(flags, "outcome");
  const signature = word(str(flags, "signature"), SIGNATURE_OUTCOMES, "signature");
  const limit = str(flags, "limit");
  const pageToken = str(flags, "page-token");
  if (since !== undefined) input.since = since;
  if (agent !== undefined) input.agent = agent;
  if (outcome !== undefined) input.outcome = outcome;
  if (signature) input.signature = signature;
  if (limit !== undefined) {
    if (!/^\d+$/.test(limit.trim()) || Number(limit) < 1 || Number(limit) > 500) {
      throw failed(`--limit takes a whole number from 1 to 500, not \`${plainText(limit)}\`.`, "invalid_input", { field: "limit" });
    }
    input.limit = Number(limit);
  }
  if (pageToken !== undefined) input.page_token = pageToken;

  const site = requireSite(ctx);
  const { data } = await actionLog.run(ctx, input).catch(policyRefusal);
  const payload = { ok: true, ...data, site: data?.site ?? site };
  ctx.io.emit(payload, () => {
    const entries = data?.entries ?? [];
    const lines = [`Agent activity on ${site} since ${plainText(data?.since ?? "")}`, ""];
    if (entries.length === 0) lines.push("Nothing in this period.");
    else lines.push(...entries.map(logLine));
    if (data?.next_page_token) lines.push("", dim(`More: \`nxis actions log … --page-token ${plainText(data.next_page_token)}\`.`));
    return lines.join("\n");
  });
}

/** A date as `2027-03-05`, or `-`. */
function day(iso: string | null | undefined): string {
  return iso ? iso.slice(0, 10) : "-";
}

/** The standing permissions as a table. */
function permissionLines(list: StandingPermission[]): string[] {
  if (list.length === 0) return ["None. People give one on the consent page, to an app that proves its key."];
  return table(
    ["Grant", "Person", "Agent", "Actions", "Until", "Status", "Key"],
    list.map((p) => [
      plainText(p.grant_id ?? ""),
      plainText(p.person ?? ""),
      plainText(p.agent_name || p.agent || ""),
      (p.actions ?? []).map(plainText).join(","),
      day(p.expires_at),
      plainText(p.status ?? "") + (p.revoked_by ? ` (${plainText(p.revoked_by)})` : ""),
      plainText(p.key_method ?? "-"),
    ]),
  );
}

/**
 * Runs `nxis actions permissions [--all]`: the standing permissions people gave agents on the
 * site. Active ones only, unless `--all`.
 *
 * @throws CliError `forbidden` (exit 3) when the endpoint refuses the caller.
 */
export async function cmdActionsPermissions(ctx: Ctx, flags: Flags): Promise<void> {
  const all = bool(flags, "all");
  const site = requireSite(ctx);
  const { data } = await standingPermissions.run(ctx, all ? { include_ended: true } : {}).catch(policyRefusal);
  const payload = { ok: true, ...data, site: data?.site ?? site };
  ctx.io.emit(payload, () => {
    const list = data?.permissions ?? [];
    const lines = [`Standing permissions on ${site}${all ? "" : " (active)"}`, "", ...permissionLines(list)];
    lines.push("", dim("An agent may do these for the person without asking them first. Anything else still asks them."));
    if (list.length > 0) lines.push(dim("End one now: `nxis actions permissions revoke <grant>`."));
    return lines.join("\n");
  });
}

/**
 * Runs `nxis actions permissions revoke <grant-id>`: ends the permission now.
 *
 * @throws CliError `invalid_input` (exit 1) without a grant id, or for one that isn't a standing
 * permission's; `permission_not_found` (exit 2) for one the organization doesn't have;
 * `forbidden` (exit 3).
 */
export async function cmdActionsPermissionRevoke(ctx: Ctx, grantId: string | undefined): Promise<void> {
  const id = grantId?.trim();
  if (!id) {
    throw failed("Which permission? `nxis actions permissions revoke <grant>`, its id from `nxis actions permissions`.", "invalid_input", {
      field: "grant_id",
    });
  }
  const { data } = await revokeStandingPermission.run(ctx, { grant_id: id }).catch((err: unknown) => {
    if (err instanceof CliError && err.reason === "tool_error") {
      const said = err.details["tool_error"];
      const reason = said && typeof said === "object" ? (said as Record<string, unknown>)["reason"] : undefined;
      if (reason === "permission_not_found") {
        throw new CliError(err.message, { exitCode: 2, reason: "permission_not_found", details: err.details });
      }
    }
    return policyRefusal(err);
  });
  const payload = { ok: true, ...data };
  ctx.io.emit(payload, () => {
    const p = data?.permission;
    const who = plainText(p?.agent_name || p?.agent || "The agent");
    if (p?.revoked_by && p.revoked_by !== "owner") return `${plainText(id)} had already ended (${plainText(p.revoked_by)}). Nothing changed.`;
    return `Revoked ${plainText(id)}. ${who} now asks the person before acting for them.`;
  });
}

/** Arguments for `nxis actions revoke`. */
export interface RevokeArgs {
  person?: string;
  agent?: string;
  yes?: boolean;
  /** For tests. */
  asker?: Asker;
}

/**
 * Runs `nxis actions revoke <person-id> [--agent <url|host>]`: ends the person's consent at the
 * business, every agent's or only `--agent`'s.
 *
 * @remarks
 * `<person-id>` is the `person` in `nxis actions log`, an id for this business only. It asks first:
 * without a terminal it stops with `confirmation_required` (exit 2) unless `--yes`. Nothing to end
 * is not an error: `revoked` is 0.
 *
 * @throws CliError `invalid_input` (exit 1) without a person or for one the server refuses;
 * `confirmation_required` or `cancelled` (exit 2); `dry_run` (exit 0); `forbidden` (exit 3).
 */
export async function cmdActionsRevoke(ctx: Ctx, args: RevokeArgs): Promise<void> {
  const person = args.person?.trim();
  if (!person) {
    throw failed("Whose consent? `nxis actions revoke <person-id>`, where <person-id> is the person's id in `nxis actions log`.", "invalid_input", {
      field: "person",
    });
  }
  if (person.length > 256 || /\s/.test(person)) {
    throw failed(`\`${plainText(person)}\` isn't a person's id. Copy it from \`nxis actions log\`.`, "invalid_input", { field: "person" });
  }
  const agent = args.agent?.trim();
  if (args.agent !== undefined && (!agent || agent.length > 300 || /\s/.test(agent))) {
    throw failed("--agent takes a host such as claude.ai, or a client's URL.", "invalid_input", { field: "agent" });
  }
  const site = requireSite(ctx);
  const input: Parameters<typeof revokeVisitor.run>[1] = { person, ...(agent ? { agent } : {}) };
  if (!args.yes && !isDryRun()) {
    const who = plainText(person);
    const which = agent ? `${plainText(agent)}'s consent` : "every agent's consent";
    await confirmOrStop(args.asker ?? terminalAsker, {
      summary:
        `${bold(`End ${which} for ${who} at this business`)}\n` +
        "  Agents can't act for this person here until they allow it again. Only they can undo this.",
      needsYes:
        "This ends a person's consent at the business, and only that person can give it again, so it needs a yes. " +
        "Tell the user whose consent ends, and once they agree, run again with --yes.",
      question: `End ${which} for ${who}?`,
      cancelled: "Cancelled. The person's consent is unchanged.",
      details: { site, person, agent: agent ?? null },
    });
  }
  const { data } = await revokeVisitor.run(ctx, input).catch(policyRefusal);
  const payload = { ok: true, ...data, site: data?.site ?? site };
  ctx.io.emit(payload, () => {
    const lines: string[] = [];
    const n = data?.revoked ?? 0;
    if (n === 0) lines.push(`Nothing to end: ${plainText(person)} hasn't allowed ${agent ? plainText(agent) : "any agent"} to act for them at this business.`);
    else {
      lines.push(`Ended ${n === 1 ? "1 agent's" : `${n} agents'`} consent for ${plainText(person)}.`);
      for (const a of data?.agents ?? []) lines.push(`  ${plainText(a)}`);
      if ((data?.sites ?? []).length > 0) lines.push(dim(`Used at ${(data?.sites ?? []).map(plainText).join(", ")}.`));
      lines.push(dim("Access already granted ends within about an hour."));
    }
    return lines.join("\n");
  });
}
