/**
 * Whether NxisAI's tools reach a site, and what to allow on Cloudflare.
 *
 * @remarks
 * Both are read-only tools on the provisioning endpoint. `nxis bots check --json` and
 * `nxis bots allowlist --json` print their results exactly as the server sends them, so an agent
 * gets the same object from the CLI as from the tool.
 */

import { z } from "zod";
import { defineTool } from "./define.js";

/** The `site` argument, as every site-scoped provisioning tool declares it. */
const site = z.string().describe("Site id. Required on the provisioning endpoint.").optional();

/** The Cloudflare plans the steps are written for, in the server's order. */
export const BOT_PLANS = ["free", "pro", "business", "enterprise"] as const;

/** What one tool last met on the site. */
export interface BotToolStatus {
  name?: string;
  /** `ok`, `blocked_challenge`, `blocked_other`, or `unknown` when it hasn't fetched the site in 30 days. */
  status?: string;
  checked_at?: string;
  http_status?: number;
  cloudflare?: boolean;
  last_blocked_at?: string;
  last_ok_at?: string;
  verified?: boolean;
  does?: string;
}

/** `nxis_bot_check`. */
export interface BotCheckResult {
  site?: string;
  /** Some tool's last answer came through Cloudflare. */
  cloudflare?: boolean;
  /** Some tool's last fetch was blocked. */
  blocked?: boolean;
  tools?: BotToolStatus[];
  message?: string;
  next?: string;
}

/** One plan's steps. */
export interface BotPlanSteps {
  plan?: string;
  title?: string;
  steps?: string[];
  rule?: { action?: string; expression?: string; note?: string };
  note?: string;
}

/** `nxis_bot_allowlist`: one plan's steps at the top level, or every plan's under `plans`. */
export interface BotAllowlistResult extends BotPlanSteps {
  plans?: BotPlanSteps[];
  tools?: Array<{ name?: string; does?: string; user_agent?: string; verified?: boolean }>;
  details_url?: string;
}

export const botCheck = defineTool<BotCheckResult>()({
  name: "nxis_bot_check",
  description:
    "Check whether NxisAI's tools (NxisAI-Autofill, NxisAI-Audit, NxisAI-Sitemap) got through the last time each " +
    "fetched the site in the past 30 days, or were blocked by a Cloudflare challenge or another block. Read-only. " +
    "When one is blocked, nxis_bot_allowlist gives the steps to allow them on the site's Cloudflare plan.",
  input: z.strictObject({ site }),
  surface: "provisioning",
  takesSite: true,
  readOnly: true,
  hints: { openWorld: false },
});

export const botAllowlist = defineTool<BotAllowlistResult>()({
  name: "nxis_bot_allowlist",
  description:
    "Get the steps to let NxisAI's tools into a site on Cloudflare, for the site's Cloudflare plan: what to set in " +
    "Cloudflare, and an optional custom rule that lets in only NxisAI's tools. Read-only; it changes nothing in " +
    "Cloudflare. Without a plan, every plan's steps.",
  input: z.strictObject({
    plan: z.enum(BOT_PLANS).describe("The site's Cloudflare plan. Leave it out for every plan.").optional(),
  }),
  surface: "provisioning",
  readOnly: true,
  hints: { openWorld: false },
});

/** The bot tools, for the registry. */
export const BOT_TOOLS = [botCheck, botAllowlist] as const;
