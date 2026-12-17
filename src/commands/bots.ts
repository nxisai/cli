/**
 * `nxis bots check` and `nxis bots allowlist`: whether NxisAI's tools reach the site, and what to
 * allow on Cloudflare so they do.
 *
 * @remarks
 * Both run the provisioning tools of the same names (`nxis_bot_check`, `nxis_bot_allowlist`), and
 * `--json` prints the tool's result exactly as the server sent it, so an agent gets the same object
 * from either. The words in the steps are the server's: the CLI only lays them out.
 *
 * A blocked tool is a fact the check reports, not a failure of the command: it exits 0, and
 * `blocked` says so.
 */

import type { Ctx } from "../context.js";
import { failed } from "../errors.js";
import { bold, dim, plainText } from "../output.js";
import { BOT_PLANS, botAllowlist, botCheck, type BotPlanSteps, type BotToolStatus } from "../tools/index.js";

/** @returns How a person reads a tool's status. */
export function statusLabel(status: string | undefined): string {
  switch (status) {
    case "ok":
      return "ok";
    case "blocked_challenge":
      return "blocked (challenge)";
    case "blocked_other":
      return "blocked";
    default:
      return "not seen in the last 30 days";
  }
}

/** @returns `Dec 3`, in UTC, or undefined for a missing or unreadable time. */
function day(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return undefined;
  return t.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** @returns The lines of `nxis bots check`. */
export function checkLines(data: { cloudflare?: boolean; blocked?: boolean; tools?: BotToolStatus[]; message?: string }): string[] {
  const tools = data.tools ?? [];
  const width = Math.max(...tools.map((t) => (t.name ?? "").length), 4);
  const lines: string[] = [];
  if (data.cloudflare) lines.push("Cloudflare is in front of your site.");
  for (const t of tools) {
    const when = t.status === "ok" || t.status === "unknown" ? undefined : day(t.last_blocked_at ?? t.checked_at);
    lines.push(`${plainText(t.name ?? "?").padEnd(width)}  ${statusLabel(t.status)}${when ? dim(`  since ${when}`) : ""}`);
  }
  if (data.message) lines.push(plainText(data.message));
  if (data.blocked) lines.push(dim(`Run: nxis bots allowlist --plan ${BOT_PLANS.join("|")}`));
  return lines;
}

/** @returns One plan's steps, numbered, with the optional rule and any note. */
export function planLines(p: BotPlanSteps): string[] {
  const lines = [bold(plainText(p.title ?? p.plan ?? ""))];
  (p.steps ?? []).forEach((step, i) => lines.push(`${i + 1}. ${plainText(step)}`));
  if (p.rule?.expression) {
    lines.push(`Optional: a custom rule with the action ${p.rule.action === "skip" ? "Skip" : plainText(p.rule.action ?? "")}:`);
    lines.push(`   ${plainText(p.rule.expression)}`);
    if (p.rule.note) lines.push(dim(`   ${plainText(p.rule.note)}`));
  }
  if (p.note) lines.push(`Note: ${plainText(p.note)}`);
  return lines;
}

/** Runs `nxis bots check`. */
export async function cmdBotsCheck(ctx: Ctx): Promise<void> {
  const { data } = await botCheck.run(ctx, {});
  ctx.io.emit((data ?? {}) as Record<string, unknown>, () => checkLines(data ?? {}).join("\n"));
}

/**
 * Runs `nxis bots allowlist [--plan free|pro|business|enterprise]`.
 *
 * @throws CliError `invalid_input` (exit 1) for a plan that isn't one of the four.
 */
export async function cmdBotsAllowlist(ctx: Ctx, args: { plan?: string } = {}): Promise<void> {
  const plan = args.plan?.trim().toLowerCase();
  if (plan !== undefined && !(BOT_PLANS as readonly string[]).includes(plan)) {
    throw failed(`\`${plainText(args.plan ?? "")}\` is not a Cloudflare plan. Use one of ${BOT_PLANS.join(", ")}.`, "invalid_input", {
      field: "plan",
      plans: [...BOT_PLANS],
    });
  }
  const { data } = await botAllowlist.run(ctx, plan ? { plan: plan as (typeof BOT_PLANS)[number] } : {});
  const result = data ?? {};
  ctx.io.emit(result as Record<string, unknown>, () => {
    const plans = result.plans ?? [result];
    const out: string[] = [];
    plans.forEach((p, i) => {
      if (i > 0) out.push("");
      out.push(...planLines(p));
    });
    if (result.details_url) out.push("", dim(`Details: ${plainText(result.details_url)}`));
    return out.join("\n");
  });
}
