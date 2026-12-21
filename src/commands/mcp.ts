/**
 * `nxis mcp install` — wire NxisAI's onboarding tools into the agent.
 *
 * @remarks
 * Two ways, under the same server name, `nxis-onboarding`:
 *
 * - **Local (`--stdio`, the default).** The agent's config gets a command, `nxis mcp serve`, and
 *   no key. The server it starts uses this CLI's sign-in and the provisioning key the CLI keeps in
 *   the keychain, so nothing secret is written anywhere, and nothing is minted at install time.
 * - **Remote (`--remote`).** A key is minted and written, with the endpoint's URL, into the
 *   agent's config. It is reported only as a preview: an agent running this sees `…Qx4`, which is
 *   enough to confirm it worked and useless to anyone reading the transcript later. `--print` is
 *   the explicit opt-out, for someone configuring a client by hand.
 *
 * A project `.mcp.json` is never committed, in either mode: whenever the install writes one, it
 * adds it to `.gitignore` unless git already ignores it, and refuses to put a key into one git
 * already tracks. Under `--dry-run` nothing is written; the output says what would be.
 */

import {
  checkProjectGit,
  detectAgent,
  findInstalledServer,
  updateServerArgs,
  installMcpServer,
  projectConfigTarget,
  reloadHint,
  renderManualConfig,
  renderStdioConfig,
  SERVER_NAME,
  type AgentId,
  type InstallResult,
} from "../agents.js";
import { generateApiKey, keyEnvFor, mcpServerUrl } from "../api/apikeys.js";
import type { Ctx } from "../context.js";
import { currentOrg, requireOrg, requireSession } from "../context.js";
import { loadCredentials } from "../credentials.js";
import { bool, str, type Flags } from "../args.js";
import { CliError, failed } from "../errors.js";
import { bold, dim } from "../output.js";
import { localServerEntry, type SelfLocation } from "../self.js";
import { DEFAULT_TOOLSETS, formatToolsets, parseToolsets, TOOLSET_NAMES, type Toolset } from "../tools/toolsets.js";
import { entryToolsets } from "./status.js";
import { isDryRun } from "../trace.js";

/** Arguments for `nxis mcp install`. */
export interface McpInstallArgs {
  agent?: string;
  force?: boolean;
  print?: boolean;
  /** Install the local server (the default). */
  stdio?: boolean;
  /** Install the remote endpoint with a key, as before the local server existed. */
  remote?: boolean;
  /**
   * Flags given explicitly on this command line (`--org`, `--site`, `--api`, `--read-only`,
   * `--allow-unconfirmed`), passed on to `nxis mcp serve`: see {@link serveFlagsFrom}. Saved
   * settings are not: the server reads them when it runs.
   */
  serveFlags?: string[];
  /** `--toolsets`, read: the toolsets the installed server lists. The server's default when absent. */
  toolsets?: Toolset[];
  /** `--add-toolsets`, as given: toolsets to add to the installed server, keeping its others. */
  addToolsets?: string | boolean;
  /** Where this CLI is running from, for tests. */
  self?: SelfLocation;
}

/**
 * @returns The flags of an `nxis mcp install` command line that the installed `nxis mcp serve`
 * command carries: `--org`, `--site` and `--api` with their values, `--toolsets` as read (so
 * `onboarding, Agents` is written `core,onboarding,agents`), and `--read-only` and
 * `--allow-unconfirmed`, only when given.
 * @throws CliError `invalid_toolsets` (exit 1) for an unknown toolset.
 */
export function serveFlagsFrom(flags: Flags): string[] {
  return [
    ...(["org", "site", "api"] as const).flatMap((name) => {
      const value = str(flags, name);
      return value ? [`--${name}`, value] : [];
    }),
    ...(flags.has("toolsets") ? ["--toolsets", formatToolsets(parseToolsets(flags.get("toolsets")))] : []),
    ...(["read-only", "allow-unconfirmed"] as const).filter((name) => bool(flags, name)).map((name) => `--${name}`),
  ];
}

/** @returns The toolsets an install names, and whether they are the server's default. */
function toolsetsOf(args: McpInstallArgs): { toolsets: string; toolsets_source: "flag" | "default" } {
  return args.toolsets
    ? { toolsets: formatToolsets(args.toolsets), toolsets_source: "flag" }
    : { toolsets: formatToolsets(DEFAULT_TOOLSETS), toolsets_source: "default" };
}

/** Values accepted by `--agent`. */
const KNOWN_AGENTS: AgentId[] = ["claude-code", "cursor", "mcp-json"];

/**
 * Runs `nxis mcp install`.
 *
 * @throws CliError `conflicting_flags` for `--stdio` with `--remote`, or `--toolsets` with
 * `--remote`; `unknown_agent`;
 * `server_exists` without `--force`; and, for `--remote`, `mcp_json_tracked` (exit 2, before
 * minting) and whatever signing in and minting throw.
 */
export async function cmdMcpInstall(ctx: Ctx, args: McpInstallArgs): Promise<void> {
  if (args.stdio && args.remote) {
    throw failed("Pick one of --stdio (the local server) and --remote.", "conflicting_flags", {
      flags: ["--stdio", "--remote"],
    });
  }
  if (args.addToolsets !== undefined) {
    const others = (
      [
        ["--toolsets", args.toolsets],
        ["--remote", args.remote],
        ["--stdio", args.stdio],
        ["--print", args.print],
        ["--force", args.force],
      ] as const
    ).filter(([, given]) => given);
    if (others.length > 0) {
      throw failed(
        `--add-toolsets changes the installed server and takes no ${others.map(([f]) => f).join(" or ")}.`,
        "conflicting_flags",
        { flags: ["--add-toolsets", ...others.map(([f]) => f)] },
      );
    }
    return addToolsets(ctx, parseToolsets(args.addToolsets, "--add-toolsets"));
  }
  if (args.remote && args.toolsets) {
    throw failed(
      "--toolsets is for the local server: the remote endpoint lists its own tools. Leave out --remote, or --toolsets.",
      "conflicting_flags",
      { flags: ["--remote", "--toolsets"] },
    );
  }
  if (args.remote) return installRemote(ctx, args);
  return installStdio(ctx, args);
}

/**
 * Installs the local server: a command, no key.
 *
 * @remarks
 * Nothing is minted and nothing is sent. Signing in and choosing an organization can happen
 * before or after; the server reads both when it runs, so this only warns when they are missing.
 */
async function installStdio(ctx: Ctx, args: McpInstallArgs): Promise<void> {
  const { io } = ctx;
  const agent = resolveAgent(args.agent);
  const server = localServerEntry(args.serveFlags ?? [], args.self);
  const entry = { command: server.command, args: server.args };

  const warnings: string[] = [];
  if (!loadCredentials()) warnings.push("Not signed in: run `nxis login` before your agent uses the tools.");
  if (!currentOrg(ctx)) {
    warnings.push("No organization selected: run `nxis orgs use <id>` (or `nxis orgs create`) first.");
  }

  const sets = toolsetsOf(args);
  const common = {
    ok: true,
    server: SERVER_NAME,
    mode: "stdio",
    command: entry.command,
    args: entry.args,
    source: server.source,
    ...sets,
  };

  if (args.print) {
    io.emit({ ...common, config: renderStdioConfig(entry) }, () => renderStdioConfig(entry));
    return;
  }

  const dryRun = isDryRun();
  const result = installMcpServer({ agent, ...entry, force: args.force === true, dryRun });
  warnings.push(...result.warnings);
  io.emit(
    {
      ...common,
      agent: result.agent,
      location: result.location,
      replaced: result.replaced,
      gitignored: result.gitignored,
      org_id: currentOrg(ctx),
      ...(dryRun ? { dry_run: true } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    () =>
      [
        dryRun
          ? `Would add ${bold(SERVER_NAME)} to ${result.location}. Nothing written.`
          : `Added ${bold(SERVER_NAME)} to ${result.location}`,
        dim(`  runs ${[entry.command, ...entry.args].join(" ")}`),
        dim("  no key in the config: the server uses this CLI's sign-in"),
        dim(
          sets.toolsets_source === "default"
            ? `  toolsets ${sets.toolsets}, the default: --toolsets adds others, or all`
            : `  toolsets ${sets.toolsets}`,
        ),
        ...gitignoreLines(result),
        ...warnings.map((w) => `  ${w}`),
        ...(dryRun ? [] : ["", reloadHint(result.agent)]),
      ].join("\n"),
  );
}

/**
 * Adds toolsets to the installed local server, keeping its others and the rest of its entry.
 *
 * @remarks
 * Idempotent: when the server already lists them, nothing is written and the output says
 * `already_enabled`. The entry is found as `nxis status` finds it (`findInstalledServer`); `core`
 * and the server's default count as listed when the entry names no toolsets.
 *
 * @throws CliError `not_installed` with no entry; `conflicting_flags` for the remote endpoint;
 * `invalid_toolsets` when the entry's own toolsets don't parse; and what `updateServerArgs` throws.
 */
async function addToolsets(ctx: Ctx, add: readonly Toolset[]): Promise<void> {
  const { io } = ctx;
  const found = findInstalledServer();
  if (!found) {
    // The install keeps the default toolsets too: `--toolsets` alone would replace them.
    const toolsets = formatToolsets(TOOLSET_NAMES.filter((set) => DEFAULT_TOOLSETS.includes(set) || add.includes(set)));
    throw failed(
      `No ${SERVER_NAME} server is installed for this project. Run \`nxis mcp install --toolsets ${toolsets}\`.`,
      "not_installed",
      { toolsets },
    );
  }
  if (typeof found.entry["url"] === "string") {
    throw failed(
      "The installed server is the remote endpoint, which lists its own tools. Install the local one with " +
        `\`nxis mcp install --force --toolsets ${formatToolsets(add)}\`.`,
      "conflicting_flags",
      { location: found.location, flags: ["--add-toolsets"] },
    );
  }
  const current = entryToolsets(found.entry);
  const before = parseToolsets(current.toolsets ?? "", "the installed server's toolsets");
  const after = TOOLSET_NAMES.filter((set) => before.includes(set) || add.includes(set));
  const added = after.filter((set) => !before.includes(set));
  const common = { ok: true, server: SERVER_NAME, location: found.location, previous: formatToolsets(before) };

  if (added.length === 0) {
    io.emit({ ...common, already_enabled: true, added: [], toolsets: formatToolsets(before) }, () =>
      `${bold(SERVER_NAME)} already lists ${add.join(", ")} (toolsets ${formatToolsets(before)}). Nothing changed.`,
    );
    return;
  }

  const args = withToolsets(found.entry["args"], formatToolsets(after));
  const dryRun = isDryRun();
  if (!dryRun) updateServerArgs(found, args);
  const agent: AgentId = found.kind === "cursor" ? "cursor" : found.kind === "project" ? "mcp-json" : "claude-code";
  io.emit(
    {
      ...common,
      already_enabled: false,
      added,
      toolsets: formatToolsets(after),
      args,
      ...(dryRun ? { dry_run: true } : {}),
    },
    () =>
      [
        `${dryRun ? "Would add" : "Added"} ${added.join(", ")} to ${bold(SERVER_NAME)} in ${found.location}${dryRun ? ". Nothing written." : ""}`,
        dim(`  toolsets ${formatToolsets(after)}`),
        ...(dryRun ? [] : ["", reloadHint(agent)]),
      ].join("\n"),
  );
}

/** @returns The server's arguments with `--toolsets` set to this value, in place of any it had. */
export function withToolsets(args: unknown, value: string): string[] {
  const list = Array.isArray(args) ? args.filter((a): a is string => typeof a === "string") : [];
  const kept: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const arg = list[i] as string;
    if (arg === "--toolsets") {
      i++;
      continue;
    }
    if (arg.startsWith("--toolsets=")) continue;
    kept.push(arg);
  }
  return [...kept, "--toolsets", value];
}

/** The output's line about `.gitignore`, when the install changed it or would. */
function gitignoreLines(result: InstallResult): string[] {
  if (result.gitignored === "added") {
    return [dim(`  added .mcp.json to ${result.gitignore}: it can hold credentials, so it is never committed`)];
  }
  if (result.gitignored === "would_add") return [dim(`  would add .mcp.json to ${result.gitignore}`)];
  return [];
}

/**
 * Installs the remote endpoint with a newly minted key.
 *
 * @remarks
 * With `--print`, which is an explicit request, the full key goes to stdout and nowhere else.
 */
async function installRemote(ctx: Ctx, args: McpInstallArgs): Promise<void> {
  const { config, io } = ctx;
  const { token, accountId } = await requireSession(ctx);
  const orgId = requireOrg(ctx);

  const agent = resolveAgent(args.agent);
  const env = keyEnvFor(config);
  const url = mcpServerUrl(config, orgId);

  // Refuse a tracked .mcp.json before a key exists, rather than mint one only to throw it away.
  const target = args.print ? null : projectConfigTarget(agent);
  const projectGit = target ? checkProjectGit(target, true) : null;

  let key: Awaited<ReturnType<typeof generateApiKey>>;
  try {
    key = await generateApiKey(config, token, orgId, { env, kind: "mcp", accountId });
  } catch (err) {
    // A dry run stops at the mint; say what the install would also have done to .gitignore.
    if (err instanceof CliError && err.reason === "dry_run" && target) {
      const gitignored = projectGit?.addTo ? "would_add" : projectGit?.ignored ? "already" : null;
      const also = gitignored === "would_add" ? `\nIt would also add .mcp.json to ${projectGit?.addTo}.` : "";
      throw new CliError(`${err.message}${also}`, {
        exitCode: err.exitCode,
        reason: err.reason,
        details: { ...err.details, location: target, gitignored },
      });
    }
    throw err;
  }

  if (args.print) {
    io.emit(
      { ok: true, server: SERVER_NAME, mode: "remote", url, env, config: renderManualConfig(url, key.rawKey) },
      () => renderManualConfig(url, key.rawKey),
    );
    return;
  }

  const result = installMcpServer({ agent, url, apiKey: key.rawKey, force: args.force === true });

  io.emit(
    {
      ok: true,
      server: SERVER_NAME,
      mode: "remote",
      agent: result.agent,
      location: result.location,
      env,
      replaced: result.replaced,
      gitignored: result.gitignored,
      key_preview: key.preview,
      org_id: orgId,
    },
    () =>
      [
        `Added ${bold(SERVER_NAME)} to ${result.location}`,
        dim(`  key ${key.preview}${env === "dev" ? " (dev — not a live key)" : ""}`),
        ...gitignoreLines(result),
        "",
        reloadHint(result.agent),
      ].join("\n"),
  );
}

/**
 * Picks the agent to configure: `--agent` when given, otherwise a best guess.
 *
 * @throws CliError `unknown_agent` for an unsupported name.
 */
function resolveAgent(name: string | undefined): AgentId {
  if (!name) return detectAgent();
  const normalized = name.trim().toLowerCase() as AgentId;
  if (!KNOWN_AGENTS.includes(normalized)) {
    throw failed(
      `Unknown agent "${name}". Supported: ${KNOWN_AGENTS.join(", ")}.`,
      "unknown_agent",
      { requested: name },
    );
  }
  return normalized;
}
