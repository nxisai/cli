/**
 * The owner's agent action tools on the provisioning endpoint: the rules for each action, and the
 * activity. The agents list is `nxis_agent_access`, in `provisioning.ts`.
 *
 * @remarks
 * Names, descriptions and input schemas are the server's, word for word, as in `provisioning.ts`.
 */

import { z } from "zod";
import { defineTool } from "./define.js";

const site = z.string().describe("Site id. Required on the provisioning endpoint.").optional();

type Open = Record<string, unknown>;

/** The risks a rule takes. */
export const RISKS = ["low", "medium", "high"] as const;
/** Which agents may act. */
export const AGENT_CHOICES = ["any", "allowed"] as const;
/** What the person proves. */
export const PROOFS = ["none", "email", "signin", "key"] as const;
/** When a person confirms. */
export const CONFIRMS = ["never", "outside-permission", "always"] as const;
/** The personal details an action may send to the business. */
export const PERSONAL_FIELDS = ["name", "email", "phone"] as const;
/** The signature outcomes the log filters on. */
export const SIGNATURE_OUTCOMES = ["verified", "invalid", "unchecked", "none"] as const;
/** The highest daily cap a rule takes. */
export const MAX_PER_DAY_LIMIT = 10000;

/** One row of the rules: as it applies, the tier's own cap, and what the owner set. */
export interface PolicyRow extends Open {
  action?: string;
  action_type?: string;
  risk?: string;
  agents?: string;
  proof?: string;
  confirm?: string;
  fields?: string[];
  enabled?: boolean;
  max_per_day?: number | null;
  tier_max_per_day?: number | null;
  set_by_owner?: Record<string, unknown> | null;
}

/** An entry on the agents list. */
export interface AgentEntry extends Open {
  agent?: string;
  access?: string;
  updated_at?: string | null;
  host?: string;
  level?: string | null;
  last_seen_at?: string | null;
  invalid_signatures_7d?: number;
}

/** `nxis_action_policy`. */
export interface ActionPolicyResult extends Open {
  site?: string;
  configured?: boolean;
  actions?: PolicyRow[];
  default?: PolicyRow;
  signatures?: string;
  agents?: AgentEntry[];
  enforced?: boolean;
  applies?: string;
}

export const actionPolicy = defineTool<ActionPolicyResult>()({
  name: "nxis_action_policy",
  description:
    "Read the rules agents follow to act on the site: one row per action the site takes (quote, reserve and so on), " +
    "then the default for any other. Each row has the risk (low, medium or high), which agents may act (any, or only " +
    "allowed ones), the proof of the person (none, email, signin or key), when a person confirms (never, " +
    "outside-permission or always), the personal details sent to the business, and one person's daily cap " +
    "(max_per_day; the tier's default is 20, 10 or 3 by risk). set_by_owner shows what the owner changed. Also the " +
    "agents the owner allowed or blocked, and the signatures setting. Read-only.",
  input: z.strictObject({ site }),
  surface: "provisioning",
  takesSite: true,
  readOnly: true,
  hints: { openWorld: false },
});

/** `nxis_set_action_policy`. */
export interface SetActionPolicyResult extends ActionPolicyResult {
  mode?: "save" | "preview";
  saved?: boolean;
  change?: {
    action?: string;
    action_type?: string;
    before?: PolicyRow;
    after?: PolicyRow;
    changed?: string[];
    /** What the change lets through that the rule doesn't today. */
    loosened?: string[];
    /** The new rule in sentences. */
    means?: string;
  };
}

export const setActionPolicy = defineTool<SetActionPolicyResult>()({
  name: "nxis_set_action_policy",
  description:
    "Set the rule agents follow for one action on the site. Give the action (quote, reserve, schedule and so on, or " +
    "default for every action without its own rule) and any of: risk (low, medium or high), agents (any, or allowed " +
    "for only the agents the owner allowed), proof (none, email, signin or key), confirm (never, outside-permission " +
    "or always), fields (the personal details sent to the business: name, email, phone) and max_per_day (one " +
    "person's cap a day; the tier's default is 20, 10 or 3 by risk). What isn't given stays as it was. reset: true " +
    "removes the owner's rule, back to the defaults for its risk. mode preview reports the change, and in loosened " +
    "what it would let through that the rule doesn't today, without saving; save (the default) saves it. Only an " +
    "action the site takes can have a rule.",
  input: z.strictObject({
    site,
    action: z
      .string()
      .describe("quote, reserve, schedule, ask, apply, buy, order, donate, pay, a schema.org type such as QuoteAction, or default"),
    risk: z.enum(RISKS).describe("The action's risk. Fields not set follow its defaults.").optional(),
    agents: z.enum(AGENT_CHOICES).describe("any agent, or only the agents the owner allowed").optional(),
    proof: z
      .enum(PROOFS)
      .describe("What the person proves: nothing, their email, a sign-in, or a sign-in through an agent that proves itself with a key")
      .optional(),
    confirm: z.enum(CONFIRMS).describe("When a person confirms the action").optional(),
    fields: z
      .array(z.enum(PERSONAL_FIELDS).describe("A personal detail"))
      .describe("The personal details the action sends to the business")
      .optional(),
    max_per_day: z
      .number()
      .int()
      .min(0)
      .max(MAX_PER_DAY_LIMIT)
      .describe("One person's cap a day for this action at this site")
      .optional(),
    reset: z.boolean().describe("Remove the owner's rule, back to the defaults for its risk").optional(),
    mode: z.enum(["save", "preview"]).describe("preview reports the change without saving. Default save.").optional(),
  }),
  surface: "provisioning",
  takesSite: true,
  // A preview saves nothing, so it still runs under --dry-run.
  readOnly: (input) => input.mode === "preview",
  hints: { destructive: true, idempotent: true, openWorld: false },
});

/** One audit entry, as `nxis_action_log` answers it. */
export interface ActionLogEntry extends Open {
  id?: string;
  at?: string | null;
  kind?: "attempt" | "signature";
  action?: string | null;
  action_type?: string | null;
  mode?: string;
  agent?: string | null;
  agent_name?: string | null;
  agent_level?: string;
  person_type?: string;
  person?: string | null;
  grant?: { id?: string; mode?: string | null } | null;
  approval?: string | null;
  rule?: string | null;
  decision?: string | null;
  outcome?: string;
  confirmation_id?: string | null;
  detail?: string | null;
  signature?: string | null;
  signature_reason?: string | null;
  claimed_agent?: string | null;
  count?: number;
  enforced?: boolean;
}

/** `nxis_action_log`. */
export interface ActionLogResult extends Open {
  site?: string;
  since?: string;
  filters?: Record<string, string | null>;
  entries?: ActionLogEntry[];
  next_page_token?: string | null;
}

export const actionLog = defineTool<ActionLogResult>()({
  name: "nxis_action_log",
  description:
    "Read the site's agent activity, newest first: each time an agent tried an action (nxis_action), with the agent " +
    "and its level, the person (an id for this business only, and whether they were signed in), the permission or " +
    "approval it ran under, the rule, the outcome (committed, pending_confirm, approval_required, refused and so " +
    "on), and whether the agent's signature checked out. Requests whose signature didn't check out are entries of " +
    "kind signature, one per hour and claimed agent, with a count. Filters: since (7d by default; a period such as " +
    "24h or 30d, or a date), agent (a host such as claude.ai, or a client's URL), outcome, and signature (verified, " +
    "invalid, unchecked or none). Up to limit entries (50, at most 500); page_token continues. Read-only.",
  input: z.strictObject({
    site,
    since: z.string().describe("7d, 24h, 30m, 2w, or a date such as 2026-12-01. Default 7d.").optional(),
    agent: z.string().describe("Only this agent: a host such as claude.ai, or a client's URL").optional(),
    outcome: z
      .string()
      .describe("Only this outcome, such as committed, pending_confirm, approval_required or refused")
      .optional(),
    signature: z
      .enum(SIGNATURE_OUTCOMES)
      .describe("Only requests whose agent signature was this. invalid: possible impersonation.")
      .optional(),
    limit: z.number().int().min(1).max(500).describe("At most this many entries. Default 50.").optional(),
    page_token: z.string().describe("next_page_token from the previous answer").optional(),
  }),
  surface: "provisioning",
  takesSite: true,
  readOnly: true,
  hints: { openWorld: false },
});

/** The owner's agent action tools, in the order the commands list them. */
export const ACTION_POLICY_TOOLS = [actionPolicy, setActionPolicy, actionLog] as const;
