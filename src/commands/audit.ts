/**
 * `nxis audit run|status|list|report`: check how ready a site is for AI agents, and save the
 * report.
 *
 * @remarks
 * An audit runs in the background and costs no credits, so nothing asks for a yes.
 *
 *   • Run once. One audit runs per site at a time: a `run` while one is open reports that one. A
 *     `run` whose answer was lost is never sent again: the CLI lists the site's audits, once, and
 *     reports the one it finds, or stops with exit 2.
 *   • `--wait` only polls. Reads are tried again while the service starts up; `run` never is.
 *   • `report` prints the summary. With `--pdf` or `--format` it saves the file: a PDF is made on
 *     the first ask, so the CLI waits up to 90 seconds for it, or not at all with `--no-wait`.
 *
 * Exit codes: 0 for an audit that is complete or running, and for a saved file; 1 for an audit or a
 * PDF that failed; 2 when a later try or the user settles it (`audit_running`, `pdf_rendering`,
 * `audit_not_found`, `not_available`, `render_limit`, `start_unconfirmed`); 3 for a refused key.
 */

import { bool, num, str, type Parsed } from "../args.js";
import type { Ctx } from "../context.js";
import { CliError, ExitCode, failed, needsUser } from "../errors.js";
import { STARTING_UP_MESSAGE, STARTING_UP_SCHEDULE_MS } from "../http.js";
import { bold, dim } from "../output.js";
import { audit as auditTool, refuseExisting, saveReport, siteText, type Audit, type AuditResult } from "../tools/audit.js";
import { isDryRun } from "../trace.js";
import { maybeLanded } from "./autofill.js";
import { minutes, orNull, POLL_INTERVAL_MS, waitFor, withSiteSession, type SiteSession } from "./data-shared.js";

/** How long `run` waits for an answer: the service may be starting up. */
const RUN_TIMEOUT_MS = 90_000;

/** How long `--wait` follows an audit by default, in minutes. */
const DEFAULT_WAIT_MINUTES = 30;

/** How long `report` waits for a PDF. */
export const PDF_WAIT_MS = 90_000;

/** Options every command takes; the waits are replaced in tests. */
export interface ReadOptions {
  /** The waits before each new try of a read that met a service starting up, in ms. */
  retryDelaysMs?: readonly number[];
  intervalMs?: number;
}

/** Arguments for `nxis audit run`. */
export interface AuditRunArgs extends ReadOptions {
  url?: string;
  wait?: boolean;
  timeoutMinutes?: number;
}

/** Arguments for `nxis audit status`. */
export interface AuditStatusArgs extends ReadOptions {
  audit?: string;
  wait?: boolean;
  timeoutMinutes?: number;
}

/** Arguments for `nxis audit report`. */
export interface AuditReportArgs extends ReadOptions {
  /** The site's newest audit when absent. */
  audit?: string;
  /** The file to save; the summary when absent. */
  format?: "pdf" | "json";
  paper?: "letter" | "a4";
  /** A folder or a file. The current folder, under the report's own name, when absent. */
  out?: string;
  force?: boolean;
  noWait?: boolean;
  pdfWaitMs?: number;
}

// ── shapes ───────────────────────────────────────────────────────────────────

/** An audit, as `--json` reports it. Every key is always present. */
export function auditShape(a: Audit = {}) {
  const s = a.summary;
  return {
    audit: a.audit || null,
    state: a.state || null,
    done: a.done ?? !isOpen(a),
    url: a.url || null,
    created_at: a.created_at || null,
    updated_at: a.updated_at || null,
    summary: s
      ? {
          discovery_files_found: orNull(s.discovery_files_found),
          discovery_files_checked: orNull(s.discovery_files_checked),
          webmcp_tools: orNull(s.webmcp_tools),
          pages: orNull(s.pages),
          forms: orNull(s.forms),
          actionable_forms: orNull(s.actionable_forms),
          average_form_score: orNull(s.average_form_score),
        }
      : null,
    message: a.message || null,
  };
}

type AuditShape = ReturnType<typeof auditShape>;

function isOpen(a: { state?: string | null }): boolean {
  return a.state === "QUEUED" || a.state === "PROCESSING";
}

/** @returns "Discovery files 3/5 · WebMCP tools 0 · Pages 25 · Actionable forms 4", or null with no summary. */
function counts(a: AuditShape): string | null {
  const s = a.summary;
  if (!s) return null;
  const parts = [
    `Discovery files ${s.discovery_files_found ?? 0}/${s.discovery_files_checked ?? 0}`,
    `WebMCP tools ${s.webmcp_tools ?? 0}`,
  ];
  if (s.pages !== null) parts.push(`Pages ${s.pages}`);
  if (s.actionable_forms !== null) parts.push(`Actionable forms ${s.actionable_forms}`);
  return parts.join(" · ");
}

/** @returns "3m 12s" between two times, or null when either is missing. */
export function took(from: string | null, to: string | null): string | null {
  const seconds = Math.round((Date.parse(to ?? "") - Date.parse(from ?? "")) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** @returns "238 KB" or "1.4 MB". */
export function fileSize(bytes: number): string {
  return bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** @returns The command to run next for this audit. */
function nextFor(a: AuditShape): string | null {
  if (isOpen(a)) return `nxis audit status${a.audit ? ` ${a.audit}` : ""} --wait`;
  if (a.state === "FAILED") return "nxis audit run";
  return a.audit ? `nxis audit report ${a.audit}` : null;
}

function statusLines(a: AuditShape, opts: { timed?: boolean } = {}): string[] {
  const id = `audit ${a.audit ?? "?"}`;
  if (isOpen(a)) return [`${siteText(a.message ?? "The audit is running.")} · ${id}`, dim(`Follow it with: ${nextFor(a)}`)];
  if (a.state !== "COMPLETE") return [`${siteText(a.message ?? `The audit is ${a.state ?? "in an unknown state"}.`)} · ${id}`];
  const time = opts.timed ? took(a.created_at, a.updated_at) : null;
  return [`Complete${time ? ` in ${time}` : ""} · ${id}`, ...(counts(a) ? [counts(a) as string] : [])];
}

// ── calls ────────────────────────────────────────────────────────────────────

type AuditArgs = Omit<Parameters<typeof auditTool.run>[1], "site" | "save_to">;

async function call(ctx: Ctx, s: SiteSession, args: AuditArgs, timeoutMs?: number): Promise<AuditResult> {
  const out = await auditTool.run(
    ctx,
    { ...args, site: s.siteId },
    { provisioning: s.provisioning, ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
  );
  return out.data ?? {};
}

/** Runs a read, trying it again while the service is starting up. `run` never comes through here. */
async function read(ctx: Ctx, s: SiteSession, args: AuditArgs, opts: ReadOptions): Promise<AuditResult> {
  const delays = opts.retryDelaysMs ?? STARTING_UP_SCHEDULE_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await call(ctx, s, args);
    } catch (err) {
      const delay = delays[attempt];
      if (delay === undefined || !transient(err)) throw err;
      if (attempt === 0) ctx.io.note(dim(STARTING_UP_MESSAGE));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function transient(err: unknown): boolean {
  if (!(err instanceof CliError)) return false;
  if (err.reason === "timeout" || err.reason === "network" || err.reason === "unavailable") return true;
  return err.reason === "request_failed" && Number(err.details["status"] ?? 0) >= 500;
}

/** The command that helps after a refusal, by reason. The server's `next` names tool calls instead. */
function helpFor(err: CliError, named: boolean): { say: string; next: string } | null {
  const id = typeof err.details["audit"] === "string" ? ` ${err.details["audit"]}` : "";
  switch (err.reason) {
    case "audit_not_found":
      return named
        ? { say: "`nxis audit list` shows the site's audits.", next: "nxis audit list" }
        : { say: "Start one with `nxis audit run`.", next: "nxis audit run" };
    case "audit_running":
      return { say: `Follow it with \`nxis audit status${id} --wait\`.`, next: `nxis audit status${id} --wait` };
    case "start_unconfirmed":
      return { say: "Check with `nxis audit list` in a minute before running it again.", next: "nxis audit list" };
    default:
      return null;
  }
}

/** Runs `fn` on the current site; a refusal carries the site and the command that helps. */
async function withAudits<T>(ctx: Ctx, named: boolean, fn: (s: SiteSession) => Promise<T>): Promise<T> {
  const seen: { session: SiteSession | null } = { session: null };
  try {
    return await withSiteSession(ctx, (s) => {
      seen.session = s;
      return fn(s);
    });
  } catch (err) {
    if (!(err instanceof CliError) || err.details["tool"] !== "nxis_audit" || err.reason === "dry_run") throw err;
    const { tool: _tool, mode: _mode, next: _next, ...details } = err.details;
    const s = seen.session;
    const help = helpFor(err, named);
    throw new CliError(help ? `${err.message} ${help.say}` : err.message, {
      exitCode: err.exitCode,
      reason: err.reason,
      details: { ...(s ? { site: s.siteId, host: s.host } : {}), ...details, ...(help ? { next: help.next } : {}) },
    });
  }
}

// ── run ──────────────────────────────────────────────────────────────────────

/**
 * Runs `nxis audit run`. Sent once.
 *
 * @throws CliError `start_unconfirmed` (exit 2) when the run didn't answer and no audit of the site
 * is there to show for it; the status errors under `--wait`.
 */
export async function cmdAuditRun(ctx: Ctx, args: AuditRunArgs = {}): Promise<void> {
  await withAudits(ctx, false, async (s) => {
    const sentAt = Date.now();
    let data: AuditResult;
    let recovered = false;
    try {
      data = await call(ctx, s, { mode: "run", ...(args.url ? { url: args.url } : {}) }, RUN_TIMEOUT_MS);
    } catch (err) {
      const lost = maybeLanded(err) || (err instanceof CliError && err.reason === "start_unconfirmed");
      if (!lost) throw err;
      data = await lostRun(ctx, s, sentAt, args);
      recovered = true;
    }
    const a = auditShape(data);
    const started = data.started === true;
    const about = { site: s.siteId, host: s.host, started, already_running: !started && !recovered, recovered };
    if (recovered) ctx.io.note(dim("The answer was lost, so the run was not sent again. This is the site's audit:"));
    // Without --wait the answer's own message says it.
    else if (!started && args.wait) ctx.io.note("An audit is already running for this site, so no new one was started.");

    if (args.wait && a.audit) {
      ctx.io.note(dim(`Auditing ${siteText(a.url ?? s.host)}…`));
      const done = await follow(ctx, s, a.audit, args);
      return settle(ctx, done, about, { timed: true });
    }
    ctx.io.emit({ ok: true, ...about, ...a, next: nextFor(a) }, () =>
      started
        ? [`Auditing ${siteText(a.url ?? s.host)} · audit ${a.audit ?? "?"}`, dim(`It takes a few minutes. Follow it with: ${nextFor(a)}`)].join("\n")
        : statusLines(a).join("\n"),
    );
  });
}

/** What a run whose answer was lost may have started: the site's open audit, or one made since it was sent. */
async function lostRun(ctx: Ctx, s: SiteSession, sentAt: number, args: ReadOptions): Promise<AuditResult> {
  const listed = await read(ctx, s, { mode: "list" }, args).catch(() => null);
  const found = listed?.audits?.find((a) => isOpen(a) || Date.parse(a.created_at ?? "") >= sentAt);
  if (found) return { ...found, started: false };
  throw needsUser(
    listed ? "The run didn't answer, and no audit has started since it was sent. One may still start." : "We couldn't confirm that the audit started.",
    "start_unconfirmed",
    { tool: "nxis_audit" },
  );
}

// ── status and list ──────────────────────────────────────────────────────────

/** Reads the audit until it is done, saying each new line. */
async function follow(ctx: Ctx, s: SiteSession, id: string, args: AuditStatusArgs): Promise<AuditShape> {
  const timeoutMs = minutes(args.timeoutMinutes, DEFAULT_WAIT_MINUTES);
  let said = "";
  const { value, settled } = await waitFor({
    read: async () => auditShape({ audit: id, ...(await read(ctx, s, { mode: "status", audit: id }, args)) }),
    settled: (a) => !isOpen(a),
    intervalMs: args.intervalMs ?? POLL_INTERVAL_MS,
    timeoutMs,
    onWait: (a) => {
      const line = siteText(a.message ?? "The audit is running.");
      if (line !== said) ctx.io.note(dim(line));
      said = line;
    },
  });
  if (settled) return value;
  throw needsUser(
    `The audit is still running after ${Math.round(timeoutMs / 60_000)} minutes. It carries on in the background.`,
    "audit_running",
    { tool: "nxis_audit", ...value },
  );
}

/** Emits an audit, or stops for one that failed (exit 1). */
function settle(ctx: Ctx, a: AuditShape, about: Record<string, unknown>, opts: { timed?: boolean } = {}): void {
  const payload = { ...about, ...a, next: nextFor(a) };
  if (a.state === "FAILED") throw failed(siteText(a.message ?? "The audit didn't finish. Run it again."), "audit_failed", payload);
  ctx.io.emit({ ok: true, ...payload }, () => statusLines(a, opts).join("\n"));
}

/**
 * Runs `nxis audit status`: one audit, or the site's newest.
 *
 * @throws CliError `audit_not_found` (exit 2); `audit_failed` (exit 1); `audit_running` (exit 2)
 * when `--wait` runs out of time.
 */
export async function cmdAuditStatus(ctx: Ctx, args: AuditStatusArgs = {}): Promise<void> {
  await withAudits(ctx, args.audit !== undefined, async (s) => {
    let a = auditShape(await read(ctx, s, { mode: "status", ...(args.audit ? { audit: args.audit } : {}) }, args));
    // The id is followed, so a newer audit can't take its place.
    if (args.wait && isOpen(a) && a.audit) a = await follow(ctx, s, a.audit, args);
    settle(ctx, a, { site: s.siteId, host: s.host }, { timed: args.wait === true });
  });
}

/** Runs `nxis audit list`: the site's audits, newest first. */
export async function cmdAuditList(ctx: Ctx, opts: ReadOptions = {}): Promise<void> {
  await withAudits(ctx, false, async (s) => {
    const data = await read(ctx, s, { mode: "list" }, opts);
    const audits = (data.audits ?? []).map((a) => auditShape(a));
    const total = data.total ?? audits.length;
    ctx.io.emit({ ok: true, site: s.siteId, host: s.host, total, truncated: data.truncated ?? false, audits }, () => {
      if (audits.length === 0) return `${s.host} has no audits yet. Start one with \`nxis audit run\`.`;
      return [
        `Audits of ${s.host}, newest first:`,
        ...audits.map((a) =>
          `  ${bold(a.audit ?? "?")}  ${(a.state ?? "?").padEnd(10)}  ${(a.created_at ?? "").slice(0, 10)}  ` +
          (counts(a) ?? siteText(a.message ?? "")),
        ),
        ...(total > audits.length ? [dim(`The newest ${audits.length} of ${total}.`)] : []),
      ].join("\n");
    });
  });
}

// ── report ───────────────────────────────────────────────────────────────────

/**
 * Runs `nxis audit report`: the summary, or with a format, the file.
 *
 * @throws CliError `audit_not_found`, `audit_running`, `not_available`, `render_limit` and
 * `pdf_rendering` (exit 2); `audit_failed`, `pdf_failed`, `file_exists`, `write_failed` and
 * `download_failed` (exit 1).
 */
export async function cmdAuditReport(ctx: Ctx, args: AuditReportArgs = {}): Promise<void> {
  const { format } = args;
  if (format && args.out !== undefined && !args.force) refuseExisting(args.out, REPLACE);
  await withAudits(ctx, args.audit !== undefined, async (s) => {
    if (format) return saveFile(ctx, s, { ...args, format });
    const data = await read(ctx, s, { mode: "report", ...(args.audit ? { audit: args.audit } : {}) }, args);
    const a = auditShape(data);
    const next = a.audit ? `nxis audit report ${a.audit} --pdf` : null;
    const report = {
      audited_at: data.audited_at ?? null,
      not_scanned: data.not_scanned ?? null,
      discovery_files: data.discovery_files ?? [],
      actionable_forms: data.actionable_forms ?? [],
      webmcp_tools: data.webmcp_tools ?? [],
      truncated: data.truncated ?? false,
      note: data.note ?? null,
    };
    ctx.io.emit({ ok: true, site: s.siteId, host: s.host, ...a, ...report, next }, () => summaryLines(a, report, next).join("\n"));
  });
}

const REPLACE = "Pass --force to replace it, or pick another --out.";

function summaryLines(
  a: AuditShape,
  r: Pick<AuditResult, "discovery_files" | "actionable_forms" | "webmcp_tools" | "truncated"> & { not_scanned: string | null },
  next: string | null,
): string[] {
  const lines = [`${bold(siteText(a.url ?? "Audit"))} · ${(a.created_at ?? "").slice(0, 10)} · audit ${a.audit ?? "?"}`];
  const found = counts(a);
  if (found) lines.push(found);
  if (r.not_scanned) lines.push(siteText(r.not_scanned));
  if (r.discovery_files?.length) {
    lines.push("", "Discovery files", ...r.discovery_files.map((f) => `  ${f.found ? "found  " : "missing"}  ${siteText(f.path)}`));
  }
  if (r.actionable_forms?.length) {
    lines.push(
      "",
      "Forms an agent could act on",
      ...r.actionable_forms.map((f) => `  ${siteText(f.name) || "Unnamed form"}${dim(`  ${siteText(f.action)}  ${siteText(f.page)}`)}`),
    );
  }
  if (r.webmcp_tools?.length) lines.push("", "WebMCP tools", ...r.webmcp_tools.map((t) => `  ${siteText(t.name)}`));
  if (r.truncated) lines.push("", dim("The full lists are in the file."));
  if (next) lines.push("", dim(`Save it as a PDF: ${next}`));
  return lines;
}

async function saveFile(ctx: Ctx, s: SiteSession, args: AuditReportArgs & { format: "pdf" | "json" }): Promise<void> {
  const { format } = args;
  const paper = format === "pdf" ? (args.paper ?? "letter") : null;
  if (isDryRun()) {
    // Asking for a PDF has one made, so not even the ask is sent.
    throw new CliError(`Dry run: would save the report as ${format.toUpperCase()}. Nothing was sent or written.`, {
      exitCode: ExitCode.OK,
      reason: "dry_run",
      details: { dry_run: true, tool: "nxis_audit", format, paper, out: args.out ?? null },
    });
  }
  // With no id, the newest audit is looked up once, so a wait can't move on to another.
  const audit = args.audit ?? (await read(ctx, s, { mode: "status" }, args)).audit;
  const ask: AuditArgs = { mode: "report", format, ...(audit ? { audit } : {}), ...(paper === "a4" ? { paper } : {}) };

  const waitMs = args.noWait ? 0 : (args.pdfWaitMs ?? PDF_WAIT_MS);
  const started = Date.now();
  let data = await read(ctx, s, ask, args);
  let said = false;
  while (data.state === "RENDERING") {
    const pause = args.intervalMs ?? Math.min(Math.max(data.retry_after_seconds ?? 3, 1), 30) * 1000;
    if (Date.now() - started + pause > waitMs) {
      throw needsUser("The PDF is still being made. Run the same command again in a minute.", "pdf_rendering", {
        tool: "nxis_audit",
        audit: audit ?? null,
        format,
        state: "RENDERING",
        branding_mode: data.branding_mode ?? null,
        retry_after_seconds: data.retry_after_seconds ?? null,
      });
    }
    if (!said) ctx.io.note(dim(`Making the PDF${branding(data.branding_mode)}…`));
    said = true;
    await new Promise((resolve) => setTimeout(resolve, pause));
    data = await read(ctx, s, ask, args);
  }

  const file = await saveReport(
    { ...data, format },
    { instead: REPLACE, force: args.force === true, ...(args.out !== undefined ? { to: args.out } : {}) },
  );
  const result = {
    site: s.siteId,
    host: s.host,
    audit: data.audit ?? audit ?? null,
    format,
    file: file.path,
    size_bytes: file.bytes,
    page_count: data.page_count ?? null,
    paper,
    branding_mode: data.branding_mode ?? null,
  };
  ctx.io.emit({ ok: true, ...result }, () => {
    const facts = [
      ...(result.page_count ? [`${result.page_count} page${result.page_count === 1 ? "" : "s"}`] : []),
      fileSize(file.bytes),
      ...(paper ? [paper === "a4" ? "A4" : "Letter"] : []),
    ];
    return `Saved ${file.path}\n${facts.join(" · ")}`;
  });
}

function branding(mode: string | undefined): string {
  return mode === "NXISAI" ? " (NxisAI branding)" : mode === "WHITE_LABEL" ? " (your branding)" : "";
}

// ── dispatch ─────────────────────────────────────────────────────────────────

const USAGE = "Try `nxis audit run`, `nxis audit status [<id>]`, `nxis audit list` or `nxis audit report [<id>] [--pdf]`.";

/** @returns One of a flag's choices, or undefined when it isn't given. @throws CliError `invalid_input` (exit 1). */
function choiceOf<T extends string>(flags: Parsed["flags"], name: string, choices: readonly T[]): T | undefined {
  if (!flags.has(name)) return undefined;
  const value = str(flags, name)?.trim().toLowerCase();
  const found = choices.find((c) => c === value);
  if (found) return found;
  throw failed(`--${name} is ${choices.join(" or ")}.`, "invalid_input", { field: name });
}

/** Dispatches `nxis audit …`. */
export async function audit(ctx: Ctx, positional: string[], flags: Parsed["flags"]): Promise<void> {
  const [sub, id] = positional;
  const conflict = (message: string) => failed(message, "conflicting_flags");
  if (bool(flags, "wait") && bool(flags, "no-wait")) throw conflict("Either --wait or --no-wait, not both.");
  const timeout = num(flags, "timeout") !== undefined ? { timeoutMinutes: num(flags, "timeout") as number } : {};
  const wait = bool(flags, "wait");
  switch (sub) {
    case "run":
      if (id !== undefined) throw failed("`nxis audit run` audits the current site: pick one with --site, or a page with --url.", "invalid_input");
      if (flags.has("url") && !str(flags, "url")) throw failed("Which page? `nxis audit run --url <url>`.", "invalid_input", { field: "url" });
      return cmdAuditRun(ctx, { ...(str(flags, "url") ? { url: str(flags, "url") as string } : {}), wait, ...timeout });
    case "status":
      return cmdAuditStatus(ctx, { ...(id ? { audit: id } : {}), wait, ...timeout });
    case "list":
      return cmdAuditList(ctx);
    case "report": {
      if (id && bool(flags, "latest")) throw conflict("Either one id or --latest, not both.");
      const named = choiceOf(flags, "format", ["pdf", "json"] as const);
      if (bool(flags, "pdf") && named === "json") throw conflict("Either --pdf or --format json, not both.");
      const format = bool(flags, "pdf") ? "pdf" : named;
      const paper = choiceOf(flags, "paper", ["letter", "a4"] as const);
      if (paper && format !== "pdf") throw failed("--paper goes with --pdf.", "invalid_input", { field: "paper" });
      if (!format && (flags.has("out") || flags.has("force"))) {
        throw failed("Which file? Add --pdf or --format json to save the report.", "missing_format");
      }
      if (flags.has("out") && !str(flags, "out")) throw failed("Which file? `nxis audit report --pdf --out <path>`.", "missing_out");
      return cmdAuditReport(ctx, {
        ...(id ? { audit: id } : {}),
        ...(format ? { format } : {}),
        ...(paper ? { paper } : {}),
        ...(str(flags, "out") ? { out: str(flags, "out") as string } : {}),
        force: bool(flags, "force"),
        noWait: bool(flags, "no-wait"),
      });
    }
    default:
      throw new CliError(USAGE, { reason: "unknown_command" });
  }
}
