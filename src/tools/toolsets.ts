/**
 * Toolsets: which tools `nxis mcp serve` lists.
 *
 * @remarks
 * An MCP client sends every listed tool's name, description and input schema to the model on
 * every turn, so a session that lists every tool pays for all of them whatever it does. The tools
 * are grouped by the job they serve, and the server lists only the groups it was started with
 * (`--toolsets`, or `NXIS_MCP_TOOLSETS`). `core` is always loaded; the default adds `onboarding`,
 * which is what setting up a site takes. `all` lists every tool.
 *
 * Every tool is in exactly one toolset, and every tool stays reachable from the CLI whatever is
 * loaded. A call to a tool outside the loaded sets is refused with the toolset that has it, the
 * call that enables it for the session (`nxis_enable_toolsets`) and the command that adds it to
 * the install (`nxis mcp install --add-toolsets`).
 */

import { failed } from "../errors.js";
import { TOOLS, type ToolDef } from "./index.js";

/** The toolsets, in the order they are listed. */
export const TOOLSET_NAMES = ["core", "onboarding", "agents", "actions", "connections", "studio", "shopify"] as const;

/** One toolset's name. */
export type Toolset = (typeof TOOLSET_NAMES)[number];

/** What each toolset is for, and its tools by name. */
export const TOOLSETS: Readonly<Record<Toolset, { summary: string; tools: readonly string[] }>> = {
  core: {
    summary: "the organization, the plan and the site (always loaded)",
    tools: [
      "nxis_list_orgs",
      "nxis_use_org",
      "nxis_create_org",
      "nxis_choose_plan",
      "nxis_list_sites",
      "nxis_create_site",
      "nxis_verify_site",
      "nxis_set_site_name",
      "nxis_enable_toolsets",
    ],
  },
  onboarding: {
    summary: "the site tag, crawl, autofill, publish, the MCP server, discovery files, the app listing, audits and reads",
    tools: [
      "nxis_site_tag",
      "nxis_crawl_sitemap",
      "nxis_bulk_autofill",
      "nxis_publish_entities",
      "nxis_enable_public_mcp",
      "nxis_mcp_settings",
      "nxis_bind_mcp_action",
      "nxis_aio_files",
      "nxis_list_in_app",
      "nxis_audit",
      "nxis_list_types",
      "nxis_query",
    ],
  },
  agents: {
    summary: "hosted agents, their brand and agreement, the on-page agent and the Discord handoff",
    tools: [
      "nxis_accept_dpa",
      "nxis_on_page_agent",
      "nxis_agents_status",
      "nxis_agents_catalog",
      "nxis_enable_agent",
      "nxis_configure_agent",
      "nxis_disable_agent",
      "nxis_pause_agents",
      "nxis_resume_agents",
      "nxis_agents_brand",
      "nxis_discord_handoff_status",
      "nxis_connect_discord_handoff",
      "nxis_test_discord_handoff",
      "nxis_disconnect_discord_handoff",
    ],
  },
  actions: {
    summary: "who may act on the site: action rules and log, agent access, standing permissions, revoking a person's consent, the bot allowlist",
    tools: [
      "nxis_agent_access",
      "nxis_action_policy",
      "nxis_set_action_policy",
      "nxis_action_log",
      "nxis_standing_permissions",
      "nxis_revoke_standing_permission",
      "nxis_revoke_visitor",
      "nxis_bot_check",
      "nxis_bot_allowlist",
    ],
  },
  connections: {
    summary: "connections to the site's own servers, Calendly, Zapier and MCP servers, and the routes through them",
    tools: [
      "nxis_list_connections",
      "nxis_create_connection",
      "nxis_bind_connection",
      "nxis_test_connection",
      "nxis_reconnect_connection",
      "nxis_rotate_connection_secret",
      "nxis_delete_connection",
      "nxis_connect_gateway",
      "nxis_list_preset_choices",
      "nxis_route_status",
      "nxis_route_test",
      "nxis_gateway_connections",
      "nxis_gateway_connection",
    ],
  },
  studio: {
    summary: "testing the hosted agents as visitors get them",
    tools: [
      "nxis_studio_start",
      "nxis_studio_ask",
      "nxis_studio_events",
      "nxis_studio_sets",
      "nxis_studio_save_set",
      "nxis_studio_run_set",
      "nxis_studio_run_status",
      "nxis_studio_compare",
      "nxis_studio_save_draft",
    ],
  },
  shopify: {
    summary: "importing a connected Shopify store's products",
    tools: ["nxis_shopify_collections", "nxis_shopify_import"],
  },
};

/**
 * Tools of `nxis mcp serve` itself, outside the shared registry: `nxis_enable_toolsets` adds
 * toolsets to a running server, and is listed whenever some toolset is not loaded.
 */
export const SERVER_TOOLS: readonly string[] = ["nxis_enable_toolsets"];

/** The toolsets a server loads when none are named. */
export const DEFAULT_TOOLSETS: readonly Toolset[] = ["core", "onboarding"];

/** Names the toolsets in an environment variable, as `--toolsets` does. */
export const TOOLSETS_ENV = "NXIS_MCP_TOOLSETS";

const BY_TOOL = new Map<string, Toolset>(
  TOOLSET_NAMES.flatMap((set) => TOOLSETS[set].tools.map((tool) => [tool, set] as const)),
);

/** @returns The toolset a tool is in, or undefined for a name no toolset has. */
export function toolsetOf(name: string): Toolset | undefined {
  return BY_TOOL.get(name);
}

/** @returns Whether these are every toolset. */
export function isAll(sets: readonly Toolset[]): boolean {
  return TOOLSET_NAMES.every((set) => sets.includes(set));
}

/**
 * Reads a comma-separated list of toolsets.
 *
 * @remarks
 * Case and spaces are ignored, and so are repeats. `all` means every toolset. `core` is added when
 * it is left out, since it is always loaded. The result is in {@link TOOLSET_NAMES} order.
 *
 * @param value - As given, such as `onboarding,agents`.
 * @param from - What it was given as, for the message: `--toolsets` or the variable's name.
 * @throws CliError `invalid_toolsets` (exit 1), with the valid names, for an unknown name or an
 * empty list.
 */
export function parseToolsets(value: string | boolean | undefined, from = "--toolsets"): Toolset[] {
  const valid = [...TOOLSET_NAMES, "all"];
  const names = typeof value === "string" ? value.split(",").map((n) => n.trim().toLowerCase()).filter(Boolean) : [];
  if (names.length === 0) {
    throw failed(`${from} needs a comma-separated list of toolsets: ${valid.join(", ")}.`, "invalid_toolsets", {
      valid,
    });
  }
  const unknown = names.filter((n) => !valid.includes(n));
  if (unknown.length > 0) {
    const list = unknown.map((n) => `"${n}"`).join(", ");
    throw failed(`Unknown toolset${unknown.length > 1 ? "s" : ""} ${list} in ${from}. Valid: ${valid.join(", ")}.`, "invalid_toolsets", {
      unknown,
      valid,
    });
  }
  if (names.includes("all")) return [...TOOLSET_NAMES];
  return TOOLSET_NAMES.filter((set) => set === "core" || names.includes(set));
}

/** @returns The toolsets as `--toolsets` takes them: `all`, or the names joined by commas. */
export function formatToolsets(sets: readonly Toolset[]): string {
  return isAll(sets) ? "all" : sets.join(",");
}

/** Where a server's toolsets came from. */
export type ToolsetsSource = "flag" | "env" | "default";

/**
 * The toolsets a server loads: `--toolsets` when given, else {@link TOOLSETS_ENV}, else the default.
 *
 * @throws CliError `invalid_toolsets` (exit 1) for an unknown name in either.
 */
export function resolveToolsets(
  flag: string | boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { toolsets: Toolset[]; source: ToolsetsSource } {
  if (flag !== undefined) return { toolsets: parseToolsets(flag), source: "flag" };
  const fromEnv = env[TOOLSETS_ENV];
  if (fromEnv !== undefined && fromEnv.trim() !== "") {
    return { toolsets: parseToolsets(fromEnv, TOOLSETS_ENV), source: "env" };
  }
  return { toolsets: [...DEFAULT_TOOLSETS], source: "default" };
}

/** @returns The tools in these toolsets, in {@link TOOLS} order. */
export function toolsIn(sets: readonly Toolset[]): ToolDef[] {
  const loaded = new Set(sets);
  return TOOLS.filter((tool) => {
    const set = toolsetOf(tool.name);
    return set !== undefined && loaded.has(set);
  });
}
