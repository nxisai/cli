/**
 * `nxis status` — the one call that tells an agent which steps to skip.
 *
 * @remarks
 * This never throws for "not signed in" or "no organization". Those are answers, not errors:
 * the whole point is that an agent can ask where the user is before deciding what to do, and
 * a returning user may need nothing but `mcp install`.
 */

import { homedir } from "node:os";
import { tryGetAccessToken } from "../auth.js";
import { findInstalledServer } from "../agents.js";
import { listOrganizations } from "../api/accounts.js";
import { getCredits, getSubscription, LIVE_STATUSES } from "../api/billing.js";
import type { Ctx } from "../context.js";
import { currentOrg, currentSite } from "../context.js";
import { formatCredits } from "../output.js";
import { DEFAULT_TOOLSETS, formatToolsets, parseToolsets, TOOLSETS_ENV } from "../tools/toolsets.js";
import { accountIdFromClaims, decodeJwt, emailFromClaims } from "../tokens.js";

/** Runs `nxis status`. */
export async function cmdStatus(ctx: Ctx): Promise<void> {
  const { config, io } = ctx;

  const token = await tryGetAccessToken(config);
  const claims = token ? decodeJwt(token) : null;
  const accountId = accountIdFromClaims(claims);

  const server = installedServer();
  const state: Record<string, unknown> = {
    ok: true,
    signed_in: Boolean(token && accountId),
    account_id: accountId,
    email: emailFromClaims(claims),
    profile: config.profile,
    api: config.endpoints.billing,
    // Who issued the token in use, or who `nxis login` would sign in with.
    issuer: issuerOf(token, config),
    orgs: [],
    active_org: currentOrg(ctx),
    // The saved value only; it is not checked against the provisioning endpoint here.
    active_site: currentSite(ctx),
    subscription: null,
    credits: null,
    // Found as `mcp_server` is: this project's .mcp.json, Claude Code's config, or Cursor's.
    mcp_installed: server !== null,
    mcp_server: server,
  };

  if (token && accountId) {
    const orgs = await listOrganizations(config, token, accountId).catch(() => []);
    state["orgs"] = orgs.map((o) => ({ id: o.id, name: o.name, onboarded: o.onboarded }));

    const active = currentOrg(ctx) ?? orgs[0]?.id ?? null;
    state["active_org"] = active;

    if (active) {
      const sub = await getSubscription(config, token, active).catch(() => null);
      state["subscription"] = sub
        ? { status: sub.status, tier: sub.tier, live: LIVE_STATUSES.has(sub.status) }
        : null;

      const credits = await getCredits(config, token, active).catch(() => null);
      state["credits"] = credits
        ? {
            remaining_milli: credits.limitMilli + credits.topupMilli - credits.usageMilli,
            limit_milli: credits.limitMilli,
            usage_milli: credits.usageMilli,
            topup_milli: credits.topupMilli,
            lifetime: credits.lifetime,
          }
        : null;
    }
  }

  io.emit(state, () => renderHuman(state));
}

/** The token's `iss`, or the configured identity provider's address when there's no token. */
function issuerOf(token: string | null, config: Ctx["config"]): string {
  const iss = token ? decodeJwt(token)?.["iss"] : undefined;
  return typeof iss === "string" && iss ? iss.replace(/\/+$/, "") : config.auth.baseUrl;
}

/** Where the installed `nxis-onboarding` server was found, and the toolsets it lists. */
export interface InstalledServer {
  /** The config file it is in. */
  location: string;
  /** `stdio` for `nxis mcp serve`, `remote` for the remote endpoint. */
  mode: "stdio" | "remote";
  /**
   * The toolsets it lists, as `--toolsets` takes them (`core,onboarding`, `all`). Null for the
   * remote endpoint, which lists its own tools.
   */
  toolsets: string | null;
  /** Where they come from: its `--toolsets`, its `NXIS_MCP_TOOLSETS`, or the server's default. */
  toolsets_source: "flag" | "env" | "default" | null;
}

/**
 * The installed server (see `findInstalledServer`), and the toolsets it lists.
 *
 * @returns Null when none is installed. An entry whose toolsets don't parse reports them as
 * written, with source `flag` or `env`; the server it starts refuses them.
 */
export function installedServer(cwd = process.cwd(), home = homedir()): InstalledServer | null {
  const found = findInstalledServer(cwd, home);
  if (!found) return null;
  if (typeof found.entry["url"] === "string") {
    return { location: found.location, mode: "remote", toolsets: null, toolsets_source: null };
  }
  return { location: found.location, mode: "stdio", ...entryToolsets(found.entry) };
}

/** @returns The toolsets a stdio entry's server lists: its flag, its environment, or the default. */
export function entryToolsets(entry: Record<string, unknown>): Pick<InstalledServer, "toolsets" | "toolsets_source"> {
  const args = Array.isArray(entry["args"]) ? entry["args"].filter((a): a is string => typeof a === "string") : [];
  let flag: string | undefined;
  args.forEach((arg, i) => {
    if (arg === "--toolsets") flag = args[i + 1];
    else if (arg.startsWith("--toolsets=")) flag = arg.slice("--toolsets=".length);
  });
  const env = asRecord(entry["env"])?.[TOOLSETS_ENV];
  const [value, source] =
    flag !== undefined ? [flag, "flag" as const] : typeof env === "string" && env.trim() ? [env, "env" as const] : [null, "default" as const];
  if (value === null) return { toolsets: formatToolsets(DEFAULT_TOOLSETS), toolsets_source: source };
  try {
    return { toolsets: formatToolsets(parseToolsets(value)), toolsets_source: source };
  } catch {
    return { toolsets: value, toolsets_source: source };
  }
}

/** @returns The value when it is a plain object, else null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Renders the status for a person. */
function renderHuman(state: Record<string, unknown>): string {
  const lines: string[] = [];
  if (!state["signed_in"]) {
    lines.push("Not signed in. Run `nxis login`.", ...mcpLines(state));
    return lines.join("\n");
  }
  lines.push(`Signed in as ${state["email"] ?? state["account_id"]}`);
  lines.push(`Issuer: ${state["issuer"]}`);

  const orgs = state["orgs"] as Array<{ id: string; name: string | null }>;
  if (orgs.length === 0) {
    lines.push("No organization yet. Run `nxis orgs create --name \"…\"`.");
  } else {
    const active = state["active_org"];
    for (const org of orgs) {
      const marker = org.id === active ? "*" : " ";
      lines.push(`${marker} ${org.name ?? "(unnamed)"}  ${org.id}`);
    }
  }

  const site = state["active_site"];
  lines.push(site ? `Site: ${site}` : "Site: none selected");

  const sub = state["subscription"] as { status: string; tier: string | null } | null;
  lines.push(sub ? `Plan: ${sub.tier ?? "unknown"} (${sub.status})` : "Plan: none yet");

  const credits = state["credits"] as { remaining_milli: number; lifetime: boolean } | null;
  if (credits) {
    lines.push(`Credits: ${formatCredits(credits.remaining_milli)}${credits.lifetime ? " (lifetime)" : ""}`);
  }

  lines.push(...mcpLines(state));
  return lines.join("\n");
}

/** The lines about the installed MCP server, signed in or not. */
function mcpLines(state: Record<string, unknown>): string[] {
  const server = state["mcp_server"] as InstalledServer | null;
  if (!server) return ["MCP: not installed here"];
  const lines = [`MCP: configured in ${server.location}`];
  if (server.toolsets) lines.push(`MCP toolsets: ${server.toolsets}${server.toolsets_source === "default" ? " (the default)" : ""}`);
  return lines;
}
