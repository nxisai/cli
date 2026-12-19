/**
 * Zapier and MCP server connections: adding one, signing it in again, testing it, pointing an
 * action at it with the tool it runs, and moving a server set up inside an action into
 * Connections.
 *
 * @remarks
 * An MCP server connection reaches any MCP server, the user's or another company's, and signs in
 * with OAuth 2.1 (the user approves access on the server's own page) or a token the server gave
 * them. A Zapier connection runs the user's Zapier actions; its MCP address holds a secret, so it is
 * handled as a credential.
 *
 * A credential is never a flag value, so it can't end up in shell history or a process list: it
 * comes from a file (`--token-file`, `--address-file`), from stdin (`--token-stdin`,
 * `--address-stdin`), or from a prompt that doesn't echo. It is sent once, to the sites service,
 * and is in no output, error or `--verbose` trace. The service keeps it encrypted.
 *
 * The `*Op` functions return the `--json` payload; the local MCP tools return the same object.
 */

import { readFileSync } from "node:fs";
import {
  createGatewayConnection,
  listConnections,
  listOldGateways,
  moveGateway,
  setGatewayRoute,
  testConnection,
  updateGatewayConnection,
  type Connection,
  type ConnectionTest,
  type GatewayKind,
  type GatewaySignIn,
  type OldGateway,
  type SiteRef,
} from "../api/connections.js";
import { appUrl, CALLBACK_PATH, getGatewayOAuthSession, mcpSettingsName, startGatewayOAuth } from "../api/gateway.js";
import type { Ctx } from "../context.js";
import { CliError, failed, needsUser } from "../errors.js";
import { guideOf, refused } from "../guide.js";
import { bold, dim, plainText } from "../output.js";
import { terminalAsker, type Asker } from "../prompt.js";
import { checkUrl, connectionJson, hostOfUrl, resolveConnection, routeInputOf, routesWords, siteRefOf } from "./connections.js";

type Result = Record<string, unknown>;

/** How long an OAuth sign-in link works: the service's session lifetime. */
const SIGN_IN_MINUTES = 10;

/** Where a credential comes from. At most one of them. */
export interface CredentialSource {
  /** A file that holds it, and nothing else. */
  file?: string;
  /** Read it from stdin. */
  stdin?: boolean;
  /** Read stdin; replaced in tests. */
  readStdin?: () => Promise<string>;
}

/** Waits, replaced in tests. */
export interface SignInDeps {
  pollMs?: number;
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  asker?: Asker;
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** @returns All of stdin, as text. */
async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

/** The words for what a credential is, by kind. */
function credentialWords(what: "token" | "address"): { noun: string; file: string; stdin: string } {
  return what === "token"
    ? { noun: "token", file: "--token-file", stdin: "--token-stdin" }
    : { noun: "Zapier MCP address", file: "--address-file", stdin: "--address-stdin" };
}

/**
 * Reads a credential from its file or stdin, or asks for it without echoing.
 *
 * @returns The credential, trimmed; undefined when none was given and nobody can be asked.
 * @throws CliError `invalid_input` (exit 1) for an empty or unreadable file, never with its content.
 */
export async function readCredential(
  src: CredentialSource,
  what: "token" | "address",
  asker: Asker = terminalAsker,
): Promise<string | undefined> {
  const w = credentialWords(what);
  if (src.file !== undefined && src.stdin) {
    throw failed(`Give the ${w.noun} one way: ${w.file} or ${w.stdin}.`, "invalid_input", { field: what });
  }
  let value: string | undefined;
  if (src.file !== undefined) {
    try {
      value = readFileSync(src.file, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "error";
      throw failed(`Couldn't read the ${w.noun} from ${plainText(src.file)} (${code}).`, "invalid_input", { field: what, error_code: code });
    }
  } else if (src.stdin) {
    value = await (src.readStdin ?? readAllStdin)();
  } else if (asker.interactive && asker.secret) {
    value = await asker.secret(what === "token" ? "Paste the server's token (it isn't shown):" : "Paste your Zapier MCP address (it isn't shown):");
  } else {
    return undefined;
  }
  const trimmed = (value ?? "").trim();
  if (!trimmed) throw failed(`The ${w.noun} is empty.`, "invalid_input", { field: what });
  if (/\s/.test(trimmed)) throw failed(`The ${w.noun} can't hold spaces or line breaks. Give it alone.`, "invalid_input", { field: what });
  return trimmed;
}

/** @returns What `--json` shows of a server's tools. */
function toolsJson(r: ConnectionTest): Result[] {
  return (r.tools ?? []).map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}) }));
}

/**
 * @returns What `--json` shows of a Zapier connection's actions: the ones turned on in Zapier, by
 * the key `--tool` takes. Never Zapier's own tools.
 */
function actionsJson(r: ConnectionTest): Result[] {
  return (r.zapierActions ?? []).map((a) => ({ key: a.key, label: a.label, kind: a.read ? "read" : "write" }));
}

/** @returns What a test found to run: a Zapier connection's `actions`, or an MCP server's `tools`. */
function foundJson(kind: string, r: ConnectionTest): Result {
  return kind === "zapier" ? { actions: actionsJson(r) } : { tools: toolsJson(r) };
}

/** @returns How many actions (Zapier) or tools (MCP server) a test's `--json` lists. */
function foundCount(payload: Result): number {
  return ((payload["actions"] ?? payload["tools"]) as unknown[] | undefined)?.length ?? 0;
}

/** @returns A problem in the owner's words, with the one thing to do; "" for none. */
export function gatewayProblemWords(problem: string, kind: string): string {
  const what = kind === "zapier" ? "Zapier" : "The server";
  switch (problem) {
    case "NEEDS_RECONNECT":
      return `${what} refused the sign-in. Reconnect to keep running actions through it.`;
    case "SERVER_UNREACHABLE":
      return `${what} couldn't be reached. Check that it is up, then test the connection.`;
    case "TOOL_MISSING":
      return `${what} no longer has a tool an action uses. Test the connection to see its tools, then point the action at one.`;
    default:
      return "";
  }
}

/**
 * Signs in to an MCP server with OAuth 2.1: the user approves access on the server's own page,
 * then the dashboard's callback finishes it.
 *
 * @returns The grant reference.
 * @throws CliError `oauth_sign_in_pending` (exit 2) to an agent that can't show a link, with
 * `sign_in_url` and `state` to pass back; `oauth_sign_in_expired` (exit 2); `cancelled` (exit 2).
 */
async function oauthSignIn(ctx: Ctx, t: SiteRef, url: string, state: string | undefined, deps: SignInDeps): Promise<string> {
  const pollMs = deps.pollMs ?? 2000;
  const waitMs = deps.waitMs ?? SIGN_IN_MINUTES * 60_000;
  const sleep = deps.sleep ?? sleepFor;
  const name = await mcpSettingsName(t);
  const until = (s: string) => async (signal: AbortSignal): Promise<string | null> => {
    for (let waited = 0; waited <= waitMs && !signal.aborted; waited += pollMs) {
      const session = await getGatewayOAuthSession(t, name, s);
      if (session.status === "done" && session.grantId) return session.grantId;
      if (session.status === "expired") return null;
      await sleep(pollMs);
    }
    return null;
  };
  const expired = () =>
    needsUser(
      `The sign-in link expired before access was approved. Run the command again for a new link; it works for ${SIGN_IN_MINUTES} minutes.`,
      "oauth_sign_in_expired",
      { site: t.siteId },
    );
  if (state) {
    const grant = await until(state)(new AbortController().signal);
    if (!grant) throw expired();
    return grant;
  }
  const started = await startGatewayOAuth(t, name, url, `${appUrl()}${CALLBACK_PATH}`);
  const guide = guideOf(ctx);
  if (!guide.interactive && guide.kind === "agent") {
    throw needsUser(
      "Show the user sign_in_url: they approve access on the server's own sign-in page. Then call again with the same url and this state.",
      "oauth_sign_in_pending",
      { site: t.siteId, sign_in_url: started.authorizationUrl, state: started.state },
    );
  }
  const host = hostOfUrl(url);
  if (!guide.interactive) {
    ctx.io.note(`Approve access on ${host} in your browser:\n  ${started.authorizationUrl}`);
    ctx.io.note(`Waiting. The link works for ${SIGN_IN_MINUTES} minutes.`);
    const grant = await until(started.state)(new AbortController().signal);
    if (!grant) throw expired();
    return grant;
  }
  const answer = await guide.visit({
    message: `Approve access on ${host} in your browser.\nWaiting. The link works for ${SIGN_IN_MINUTES} minutes.`,
    url: started.authorizationUrl,
    until: until(started.state),
  });
  if (!answer.ok) throw refused(guide, answer.why, "The MCP server wasn't signed in.", { site: t.siteId });
  if (!answer.value) throw expired();
  return answer.value;
}

/** Arguments for {@link createGatewayOp}. */
export interface CreateGatewayArgs {
  site?: string | undefined;
  kind: GatewayKind;
  name?: string | undefined;
  /** MCP server: its https address. */
  url?: string | undefined;
  /** MCP server: sign in with OAuth 2.1. The default when no token is given. */
  oauth?: boolean | undefined;
  /** MCP server: a token, from a file, stdin or a prompt. */
  token?: CredentialSource | undefined;
  /** Zapier: its MCP address, from a file, stdin or a prompt. */
  address?: CredentialSource | undefined;
  /** An OAuth sign-in already started: wait for it. */
  state?: string | undefined;
  /** A finished OAuth sign-in: skip it. */
  grantId?: string | undefined;
}

/** @returns The sign-in for a new or reconnected connection, read or done. */
async function signInFor(
  ctx: Ctx,
  t: SiteRef,
  kind: GatewayKind,
  url: string | undefined,
  args: Pick<CreateGatewayArgs, "oauth" | "token" | "address" | "state" | "grantId">,
  deps: SignInDeps,
): Promise<GatewaySignIn> {
  const asker = deps.asker ?? terminalAsker;
  if (kind === "zapier") {
    if (args.oauth || args.grantId || args.state) {
      throw failed("A Zapier connection signs in with its MCP address, not OAuth.", "invalid_input", { field: "oauth" });
    }
    const address = await readCredential(args.address ?? {}, "address", asker);
    if (!address) {
      throw needsUser(
        "Give your Zapier MCP address with --address-file <file> or --address-stdin, or run this at a terminal to paste it. " +
          "It holds a secret, so it is never taken as a flag value.",
        "zapier_address_needed",
        { site: t.siteId },
      );
    }
    checkUrl(address, "The Zapier MCP address");
    const token = args.token ? await readCredential(args.token, "token", asker) : undefined;
    return { url: address, ...(token ? { token } : {}) };
  }
  const given = args.token && (args.token.file !== undefined || args.token.stdin);
  if (given && (args.oauth || args.grantId || args.state)) {
    throw failed("Sign in with OAuth 2.1 or a token, not both.", "invalid_input", { field: "oauth" });
  }
  if (given) {
    const token = await readCredential(args.token ?? {}, "token", asker);
    return { ...(url ? { url } : {}), ...(token ? { token } : {}) };
  }
  if (!url) throw failed("Give the MCP server's https address with --url.", "invalid_input", { field: "url" });
  const grantId = args.grantId?.trim() || (await oauthSignIn(ctx, t, url, args.state, deps));
  return { url, grantId };
}

/** @returns The test's tools and verdict for a create's or reconnect's answer; never fails it. */
async function readyCheck(t: SiteRef, c: Connection): Promise<Result> {
  try {
    const r = await testConnection(t, c.id);
    return {
      verdict: r.verdict,
      ...foundJson(c.kind, r),
      ...(r.problem ? { problem: r.problem, next: gatewayProblemWords(r.problem, c.kind) } : {}),
      ...(r.detail ? { detail: r.detail } : {}),
    };
  } catch (err) {
    if (err instanceof CliError && err.reason === "dry_run") throw err;
    return { verdict: "not_tested", ...(c.kind === "zapier" ? { actions: [] } : { tools: [] }), detail: err instanceof Error ? plainText(err.message) : "" };
  }
}

/** @returns What `--json` shows of a Zapier or MCP server connection. Never a credential. */
export function gatewayJson(c: Connection): Result {
  const g = c.gateway;
  return {
    id: c.id,
    name: c.name,
    kind: c.kind,
    server: c.kind === "mcp_server" && c.url ? c.url : (g?.serverHost ?? ""),
    signed_in: g?.signedIn ?? false,
    sign_in: g?.signIn || "none",
    ...(g?.authorizationServer ? { authorization_server: g.authorizationServer } : {}),
    problem: g?.problem || null,
    problem_at: g?.problemAt ?? null,
    created_at: c.createdAt,
    used_by: { agents: c.usedBy.agents, action_types: c.usedBy.actionTypes },
  };
}

/** `nxis connections create --kind zapier|mcp-server`: the connection, and the tools it found. */
export async function createGatewayOp(ctx: Ctx, args: CreateGatewayArgs, deps: SignInDeps = {}): Promise<Result> {
  const t = await siteRefOf(ctx, args.site);
  const url = args.kind === "mcp_server" ? checkUrl(args.url, "--url") : undefined;
  if (args.kind === "zapier" && args.url !== undefined) {
    throw failed("A Zapier address holds a secret: give it with --address-file or --address-stdin, or paste it when asked, not --url.", "invalid_input", {
      field: "url",
    });
  }
  const signIn = await signInFor(ctx, t, args.kind, url, args, deps);
  const created = await createGatewayConnection(t, { kind: args.kind, ...(args.name?.trim() ? { name: args.name.trim() } : {}), ...signIn });
  const ready = await readyCheck(t, created);
  return {
    ok: true,
    site: t.siteId,
    connection: gatewayJson(created),
    test: ready,
    next:
      created.kind === "zapier"
        ? `Point an action at it with the Zapier action it runs, by its key: \`nxis actions bind <action> --connection "${plainText(created.name)}" --tool <app:action>\`.`
        : `Point an action at it with the tool it runs: \`nxis actions bind <action> --connection "${plainText(created.name)}" --tool <tool>\`.`,
  };
}

/** Arguments for {@link reconnectOp}. */
export interface ReconnectArgs extends Omit<CreateGatewayArgs, "kind" | "name"> {
  /** A new name. */
  name?: string | undefined;
}

/**
 * `nxis connections reconnect <name|id>`: sign a Zapier or MCP server connection in again (a new
 * token, a new OAuth 2.1 sign-in, or a new Zapier address), and change its address or name. Every
 * action on it uses the new sign-in from then on.
 */
export async function reconnectOp(ctx: Ctx, ref: string | undefined, args: ReconnectArgs, deps: SignInDeps = {}): Promise<Result> {
  const t = await siteRefOf(ctx, args.site);
  const c = resolveConnection(await listConnections(t), ref, t.siteId);
  if (c.kind !== "zapier" && c.kind !== "mcp_server") {
    throw failed(
      c.kind === "calendly"
        ? "Reconnect a Calendly connection with `nxis connections create --calendly`."
        : "A website connection has a signing secret instead: `nxis connections rotate` issues a new one.",
      "invalid_input",
      { field: "connection" },
    );
  }
  const url = args.url !== undefined ? (c.kind === "mcp_server" ? checkUrl(args.url, "--url") : undefined) : c.kind === "mcp_server" ? c.url : undefined;
  if (c.kind === "zapier" && args.url !== undefined) {
    throw failed("A Zapier address holds a secret: give it with --address-file or --address-stdin, not --url.", "invalid_input", { field: "url" });
  }
  // Only a new name or address: no new sign-in. Anything else, or nothing at all, signs in again.
  const renameOnly =
    (args.name !== undefined || args.url !== undefined) && !args.oauth && !args.state && !args.grantId && !args.token && !args.address;
  const signIn: GatewaySignIn = renameOnly ? {} : await signInFor(ctx, t, c.kind, url, args, deps);
  const changed = await updateGatewayConnection(t, c, {
    ...(args.name?.trim() ? { name: args.name.trim() } : {}),
    ...(c.kind === "mcp_server" && args.url !== undefined && url ? { url } : {}),
    ...signIn,
    // A new OAuth sign-in replaces a token; a new token replaces a sign-in.
    ...(signIn.grantId ? { token: "" } : {}),
  });
  const ready = await readyCheck(t, changed);
  return { ok: true, site: t.siteId, connection: gatewayJson(changed), affected: c.usedBy.actionTypes, test: ready };
}

/** @returns A Zapier or MCP server connection's test, as `--json` shows it. */
export function gatewayTestJson(site: string, c: Connection, r: ConnectionTest): Result {
  const found = foundJson(c.kind, r);
  const n = foundCount(found);
  const what = c.kind === "zapier" ? "Zapier" : "the server";
  return {
    ok: r.verdict === "ok",
    site,
    connection: { id: c.id, name: c.name, kind: c.kind },
    verdict: r.verdict,
    ...found,
    problem: r.problem || null,
    tested_at: r.testedAt,
    ...(r.detail ? { detail: r.detail } : {}),
    next: r.problem
      ? gatewayProblemWords(r.problem, c.kind)
      : r.verdict === "ok"
        ? `Reached ${what} and found ${n} ${c.kind === "zapier" ? "action" : "tool"}${n === 1 ? "" : "s"}.`
        : r.detail || `Couldn't reach ${what}. Try again.`,
  };
}

/** Arguments for {@link bindGatewayOp}. */
export interface BindGatewayArgs {
  /** An action name, or `default`. */
  action: string;
  connection: Connection;
  tool?: string | undefined;
  checkTool?: string | undefined;
  /** `key=value` pairs: fixed argument defaults for the tool. */
  args?: string[] | undefined;
}

/** @returns `key=value` pairs as an object; a value that is JSON (a number, true, an object) as that. */
export function argumentsOf(pairs: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) throw failed(`--arg takes key=value, not "${plainText(pair)}".`, "invalid_input", { field: "arg" });
    const key = pair.slice(0, at).trim();
    const raw = pair.slice(at + 1);
    let value: unknown = raw;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed !== "string") value = parsed;
    } catch {
      // A plain string.
    }
    out[key] = value;
  }
  return out;
}

/** `nxis actions bind <action> --connection <zapier or MCP server connection> --tool <tool>`. */
export async function bindGatewayOp(t: SiteRef, a: BindGatewayArgs): Promise<Result> {
  const c = a.connection;
  const tool = a.tool?.trim();
  if (a.action === "booking") {
    throw failed("The Booking agent can't send to Zapier or an MCP server. Point an action (reserve, schedule …) at it instead.", "invalid_input", {
      field: "action",
    });
  }
  if (!tool) {
    throw needsUser(
      c.kind === "zapier"
        ? `Which Zapier action does ${a.action} run on "${plainText(c.name)}"? Give its key with --tool. \`nxis connections test "${plainText(c.name)}"\` lists them.`
        : `Which tool does ${a.action} run on "${plainText(c.name)}"? Give it with --tool. \`nxis connections test "${plainText(c.name)}"\` lists them.`,
      "tool_required",
      { site: t.siteId, connection: c.name },
    );
  }
  const fixed = a.args && a.args.length > 0 ? argumentsOf(a.args) : undefined;
  if (fixed && c.kind === "zapier") {
    throw failed("--arg goes with an MCP server connection; a Zapier action keeps its own fields.", "invalid_input", { field: "arg" });
  }
  const route = a.action === "default" ? {} : routeInputOf(`${a.action.charAt(0).toUpperCase()}${a.action.slice(1)}Action`);
  const list = await setGatewayRoute(t, {
    ...(route.actionType ? { actionType: route.actionType } : {}),
    connectionId: c.id,
    tool,
    ...(a.checkTool?.trim() ? { checkTool: a.checkTool.trim() } : {}),
    ...(fixed ? { toolArguments: fixed } : {}),
  });
  const now = list.connections.find((x) => x.id === c.id) ?? c;
  return {
    ok: true,
    site: t.siteId,
    action: a.action,
    route: "connection",
    connection: gatewayJson(now),
    tool,
    check_tool: a.checkTool?.trim() || null,
    ...(fixed ? { arguments: fixed } : {}),
  };
}

/** @returns An old gateway, as `--json` shows it. */
function oldJson(g: OldGateway): Result {
  return {
    gateway: g.key,
    kind: g.kind,
    server: g.serverHost,
    sign_in: g.signIn || "none",
    suggested_name: g.suggestedName,
    actions: g.actionTypes.map((a, i) => ({ action: actionWord(a), tool: g.tools[i] ?? "" })),
  };
}

/** @returns `quote` for `QuoteAction`, `default` as it is. */
function actionWord(route: string): string {
  return route === "default" ? "default" : route.replace(/Action$/, "").toLowerCase();
}

/** `nxis connections in-actions`: servers set up inside actions, before Connections could hold them. */
export async function oldGatewaysOp(t: SiteRef): Promise<Result> {
  const list = await listOldGateways(t);
  return {
    ok: true,
    site: t.siteId,
    set_up_in_actions: list.map(oldJson),
    next:
      list.length === 0
        ? "Nothing is set up inside an action."
        : "These keep working as they are. `nxis connections move <gateway|action>` moves one into Connections, to test it, sign in again and reuse it from one place.",
  };
}

/**
 * `nxis connections move <gateway|action> [--name <name>]`: one server set up inside actions, as a
 * connection with the same address and sign-in, and every action that used it switched to it.
 */
export async function moveOp(t: SiteRef, ref: string | undefined, name?: string): Promise<Result> {
  const wanted = (ref ?? "").trim().toLowerCase();
  if (!wanted) throw failed("Which one? Give its gateway id from `nxis connections in-actions`, or an action that uses it.", "invalid_input", { field: "gateway" });
  const list = await listOldGateways(t);
  const g = list.find((x) => x.key === wanted) ?? list.find((x) => x.actionTypes.some((a) => actionWord(a) === wanted));
  if (!g) {
    throw needsUser(
      list.length === 0
        ? "Nothing on this site is set up inside an action."
        : `No server set up inside an action matches "${plainText(wanted)}". \`nxis connections in-actions\` lists them.`,
      "old_gateway_not_found",
      { site: t.siteId, set_up_in_actions: list.map(oldJson) },
    );
  }
  const moved = await moveGateway(t, g.key, name?.trim() || undefined);
  return {
    ok: true,
    site: t.siteId,
    connection: gatewayJson(moved.connection),
    moved_actions: moved.moved.map(actionWord),
    next: `${routesWords(moved.moved)} now go through "${plainText(moved.connection.name)}", as before. \`nxis connections test "${plainText(moved.connection.name)}"\` checks it.`,
  };
}

// ── lines for a person ──────────────────────────────────────────────────────

/** @returns A Zapier or MCP server connection in a line or two. */
export function describeGateway(c: Result): string {
  const kind = c["kind"] === "zapier" ? "Zapier" : "MCP server";
  const signIn = c["sign_in"] === "oauth" ? "OAuth 2.1" : c["sign_in"] === "token" ? "token" : c["sign_in"] === "address" ? "signed in" : "not signed in";
  const used = c["used_by"] as { action_types: string[] };
  const problem = c["problem"] ? `  ${gatewayProblemWords(String(c["problem"]), String(c["kind"]))}` : "";
  return (
    `${bold(plainText(String(c["name"])))}  ${kind}: ${plainText(String(c["server"]))}  ${dim(signIn)}\n` +
    `  ${dim(`id ${String(c["id"])}  used by ${used.action_types.length > 0 ? used.action_types.map(actionWord).join(", ") : "nothing yet"}`)}${problem}`
  );
}

/** @returns A test's tools, or a Zapier connection's actions by key, for a person. */
export function toolLines(payload: Result): string {
  const actions = payload["actions"] as { key: string; label: string; kind: string }[] | undefined;
  if (actions) {
    return actions.map((x) => `  ${plainText(x.key)}${dim(`  ${plainText(x.label).slice(0, 80)}${x.kind === "read" ? " (reads only)" : ""}`)}`).join("\n");
  }
  const tools = (payload["tools"] as { name: string; description?: string }[] | undefined) ?? [];
  const lines = tools.map((x) => `  ${plainText(x.name)}${x.description ? dim(`  ${plainText(x.description).slice(0, 80)}`) : ""}`);
  return lines.join("\n");
}

/** @returns The create or reconnect answer, for a person. */
export function readyLines(payload: Result, verb: string): string {
  const c = payload["connection"] as Result;
  const test = (payload["test"] ?? {}) as Result;
  const lines = [`${verb} ${describeGateway(c)}`];
  const n = foundCount(test);
  if (test["verdict"] === "ok") {
    lines.push("", `Found ${n} ${c["kind"] === "zapier" ? "action" : "tool"}${n === 1 ? "" : "s"}:`, toolLines(test));
  } else if (test["next"] || test["detail"]) {
    lines.push("", String(test["next"] ?? test["detail"]));
  }
  if (payload["next"]) lines.push("", String(payload["next"]));
  return lines.join("\n");
}

/** @returns The old gateways, for a person. */
export function oldLines(payload: Result): string {
  const list = payload["set_up_in_actions"] as Result[];
  if (list.length === 0) return String(payload["next"]);
  const rows = list.map((g) => {
    const actions = (g["actions"] as { action: string; tool: string }[]).map((a) => `${a.action} (${plainText(a.tool)})`).join(", ");
    const kind = g["kind"] === "zapier" ? "Zapier" : "MCP server";
    return `${bold(plainText(String(g["suggested_name"])))}  ${kind}: ${plainText(String(g["server"]))}  ${dim(String(g["sign_in"]))}\n  ${dim(`gateway ${String(g["gateway"])}  set up in ${actions}`)}`;
  });
  return [...rows, "", String(payload["next"])].join("\n");
}

/** Reads `--token-file`, `--token-stdin`, `--address-file`, `--address-stdin` into sources. */
export function credentialFlags(get: (name: string) => string | boolean | undefined): { token?: CredentialSource; address?: CredentialSource } {
  const src = (fileFlag: string, stdinFlag: string): CredentialSource | undefined => {
    const file = get(fileFlag);
    const stdin = get(stdinFlag) === true;
    if (file === true) throw failed(`--${fileFlag} needs the file that holds it.`, "missing_value", { flag: `--${fileFlag}` });
    if (typeof file === "string" || stdin) return { ...(typeof file === "string" ? { file } : {}), ...(stdin ? { stdin } : {}) };
    return undefined;
  };
  const token = src("token-file", "token-stdin");
  const address = src("address-file", "address-stdin");
  return { ...(token ? { token } : {}), ...(address ? { address } : {}) };
}
