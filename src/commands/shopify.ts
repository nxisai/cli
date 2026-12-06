/**
 * `nxis shopify collections` and `nxis shopify import plan|start|status|list|cancel|report`:
 * bring a connected Shopify store's products in as structured data.
 *
 * @remarks
 * An import runs in the background, so closing the terminal stops nothing. The rules follow
 * `nxis autofill`:
 *
 *   • `plan` before `start`. `start` plans first itself and asks for a yes showing the store, the
 *     product count and the time. `--yes` says the caller already put that question to the user;
 *     without it and without a terminal, `start` stops with exit 2 and the plan.
 *   • Start once. When `start` does not answer, it may still have started an import, so the CLI
 *     never sends it again: it lists the site's imports, once, and reports one created after the
 *     start was sent as the import it started. With none, it says so and stops with exit 2.
 *   • One open import per site. A start while one runs says so and shows that import's status,
 *     instead of failing.
 *   • `--wait` only polls, every 3 seconds. Reads are tried again when the service is starting up;
 *     `start` never is.
 *
 * Exit codes: 0 for an import that is complete or still running, 1 for one that failed or was
 * canceled, 2 when the user is needed (no store connected, background imports not on for the site,
 * the daily limit, or a confirmation without `--yes`).
 *
 * Each import's `message` is the sentence the dashboard shows, and the CLI prints it as it is.
 */

import { writeFileSync } from "node:fs";
import { bool, num, str, type Parsed } from "../args.js";
import type { Ctx } from "../context.js";
import { CliError, failed, needsUser, notAuthorized } from "../errors.js";
import { STARTING_UP_MESSAGE, STARTING_UP_SCHEDULE_MS } from "../http.js";
import { rememberJobs, siteJobs } from "../jobs.js";
import { bold, dim } from "../output.js";
import { confirmOrStop, terminalAsker, type Asker } from "../prompt.js";
import { isDryRun } from "../trace.js";
import {
  shopifyCollections,
  shopifyImport,
  type ShopifyCollection,
  type ShopifyImport,
  type ShopifyImportEntry,
  type ShopifyImportResult,
} from "../tools/shopify.js";
import { maybeLanded } from "./autofill.js";
import { minutes, orNull, waitFor, withSiteSession, type SiteSession } from "./data-shared.js";

/** How often `--wait` reads the import. */
export const IMPORT_POLL_MS = 3_000;

/**
 * How long `start` waits for an answer.
 *
 * @remarks
 * It answers as soon as the import is recorded, but the service may be starting up. A timeout
 * leaves it unknown whether an import started, so this is longer than a read's.
 */
export const START_TIMEOUT_MS = 90_000;

/**
 * How much earlier than the lost start an import may have been created and still be taken as the
 * one it started, since the import's time is the server's clock and the start's is this machine's.
 */
export const LOST_START_SKEW_MS = 60_000;

/** How long `--wait` waits by default, in minutes. */
const DEFAULT_WAIT_MINUTES = 60;

/** What the CLI says where background imports aren't on, when the server gives no words of its own. */
export const IMPORTS_UNAVAILABLE = "Background imports aren't available for this site yet.";

/** What `start` says when the site already has an open import. */
export const ALREADY_RUNNING = "An import is already running for this site.";

/** Options every command takes, replaced in tests. */
export interface ReadOptions {
  /** The waits before each new try of a read that met a service starting up, in ms. */
  retryDelaysMs?: readonly number[];
}

/** Options for following an import. */
export interface WaitOptions extends ReadOptions {
  wait?: boolean;
  timeoutMinutes?: number;
  intervalMs?: number;
}

/** Arguments for `nxis shopify import plan`. */
export interface ImportPlanArgs extends ReadOptions {
  /** Collection ids or handles; none for all products. */
  collections?: string[];
}

/** Arguments for `nxis shopify import start`. */
export interface ImportStartArgs extends ImportPlanArgs, WaitOptions {
  yes?: boolean;
  /** How to ask for a yes. The terminal, outside tests. */
  asker?: Asker;
  /** How long the start may take. {@link START_TIMEOUT_MS}, outside tests. */
  startTimeoutMs?: number;
}

/** Arguments for `nxis shopify import status`. */
export interface ImportStatusArgs extends WaitOptions {
  importId?: string;
}

/** Arguments for `nxis shopify import cancel`. */
export interface ImportCancelArgs extends ReadOptions {
  importId?: string;
  yes?: boolean;
  asker?: Asker;
}

/** Arguments for `nxis shopify import report`. */
export interface ImportReportArgs extends ReadOptions {
  importId?: string;
  csv?: boolean;
  out?: string;
}

// ── shapes ───────────────────────────────────────────────────────────────────

/** @returns A time as an ISO string, from a string or a `{ seconds }` timestamp; null otherwise. */
function timeOf(value: unknown): string | null {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object" && "seconds" in value) {
    const seconds = Number((value as { seconds: unknown }).seconds);
    if (Number.isFinite(seconds)) return new Date(seconds * 1000).toISOString();
  }
  return null;
}

/**
 * An import, as `--json` reports it. Every key is always present.
 *
 * @remarks
 * The server's `reason` (why it failed, e.g. `STOREFRONT_UNAVAILABLE`) is `failure_reason` here.
 */
export function importShape(i: ShopifyImport = {}) {
  const id = i.import_id || (i.name ? i.name.split("/").pop() : undefined);
  return {
    import_id: id || null,
    name: i.name || null,
    state: orNull(i.state),
    phase: i.phase || null,
    source: i.source || null,
    total: orNull(i.total),
    total_is_estimate: i.total_is_estimate ?? false,
    succeeded: i.succeeded ?? 0,
    failed: i.failed ?? 0,
    created_at: timeOf(i.created_at),
    started_at: timeOf(i.started_at),
    finished_at: timeOf(i.finished_at),
    // Not `reason`: a failure's JSON already has one, the CLI's own, which agents branch on.
    failure_reason: i.reason || null,
    message: i.message || null,
    cancel_requested: i.cancel_requested ?? false,
    collection_ids: i.collection_ids ?? [],
    collection_handles: i.collection_handles ?? [],
    // Collections written as records: null until the import has counted them, and for one that writes none.
    collections_total: orNull(i.collections_total),
    collections_succeeded: typeof i.collections_total === "number" ? (i.collections_succeeded ?? 0) : null,
    collections_failed: typeof i.collections_total === "number" ? (i.collections_failed ?? 0) : null,
  };
}

/** One import, as `--json` reports it. */
export type ImportShape = ReturnType<typeof importShape>;

/** A collection, as `--json` reports it. Every key is always present. */
function collectionShape(c: ShopifyCollection) {
  return {
    id: c.id || null,
    title: c.title || null,
    handle: c.handle || null,
    products_count: orNull(c.products_count),
  };
}

/**
 * A failed product or collection, as `--json` reports it. Every key is always present.
 *
 * @remarks
 * `kind` is `PRODUCT` or `COLLECTION`, and null for an import that writes no collections. A
 * collection's `product_id` is its `gid://shopify/Collection/…` id.
 */
function entryShape(e: ShopifyImportEntry) {
  return {
    kind: e.kind || null,
    product_id: e.product_id || null,
    product_title: e.product_title || null,
    product_url: e.product_url || null,
    stage: e.stage || null,
    error_message: e.error_message || null,
  };
}

type Entry = ReturnType<typeof entryShape>;

/** @returns The import a result names: its `import`, or the result itself when it carries the fields. */
function importOf(data: ShopifyImportResult): ShopifyImport | null {
  if (data.import && typeof data.import === "object") return data.import;
  return data.import_id || data.name ? data : null;
}

/** @returns Whether the import is still open: queued or running. */
function isOpen(i: Pick<ImportShape, "state">): boolean {
  return i.state === "QUEUED" || i.state === "RUNNING";
}

/** @returns When the import was created (else started), in epoch ms, or null. */
function createdMs(i: ImportShape): number | null {
  const at = i.created_at ?? i.started_at;
  if (!at) return null;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? null : ms;
}

const n = (v: number) => v.toLocaleString("en-US");

/** @returns The entries that failed: the products, and the collections once it writes them. */
function failures(i: ImportShape): number {
  return i.failed + (i.collections_failed ?? 0);
}

/** @returns The import's sentence: the server's own `message`, or the same words when it sent none. */
export function importMessage(i: ImportShape): string {
  if (i.message) return i.message;
  const of = i.total === null ? "" : ` of ${n(i.total)}`;
  switch (i.state) {
    case "QUEUED":
      return "Starting up…";
    case "RUNNING":
      if (i.phase === "COLLECTIONS") {
        const step =
          i.collections_total === null
            ? "importing collections"
            : `importing collections: ${n((i.collections_succeeded ?? 0) + (i.collections_failed ?? 0))} of ${n(i.collections_total)}`;
        return `Imported ${n(i.succeeded)}${of} products · ${step}`;
      }
      return `Importing ${n(i.succeeded + i.failed)}${of} products${i.failed ? ` · ${n(i.failed)} failed` : ""}`;
    case "COMPLETE":
      return `Imported ${n(i.succeeded)}${of} products.`;
    case "CANCELED":
      return "Import canceled. Products already imported are kept.";
    case "FAILED":
      return "The import stopped. Try again; products already imported are kept.";
    default:
      return `Import ${i.import_id ?? "?"}: ${i.state ?? "state unknown"}.`;
  }
}

/** @returns The command an agent or person runs next for this import, or null when there is none. */
function nextFor(i: ImportShape): string | null {
  if (isOpen(i)) return "nxis shopify import status --wait";
  if (failures(i) > 0 && i.import_id) return `nxis shopify import report ${i.import_id}`;
  return null;
}

/** @returns The import's status in lines, for a person. */
function statusLines(i: ImportShape): string[] {
  const lines = [importMessage(i)];
  if (failures(i) > 0 && !isOpen(i) && i.import_id) lines.push(`${n(failures(i))} failed: nxis shopify import report ${i.import_id}`);
  if (isOpen(i)) lines.push(dim("Follow it with: nxis shopify import status --wait"));
  return lines;
}

// ── calls ────────────────────────────────────────────────────────────────────

/** @returns Whether a read failed in a way another try may fix: the service starting up or slow. */
function transient(err: unknown): boolean {
  if (!(err instanceof CliError)) return false;
  if (err.reason === "timeout" || err.reason === "network") return true;
  if (err.reason === "tool_error") return unanswered(err);
  return err.reason === "request_failed" && Number(err.details["status"] ?? 0) >= 500;
}

/** The service's words when it can't read a store's public product list. */
const STOREFRONT_WORDS = /public product list/i;

/** The tool's own words when the service didn't answer a `start` in time. */
const START_UNCONFIRMED_WORDS = /couldn.t confirm that the import started/i;

/**
 * @returns Whether a tool error says the service didn't answer in time (`UNAVAILABLE`,
 * `DEADLINE_EXCEEDED`), so a `start` may or may not have started an import.
 */
function unanswered(err: CliError): boolean {
  const said = toolSaid(err);
  if (said.code === "UNAVAILABLE" || said.code === "DEADLINE_EXCEEDED") return true;
  return START_UNCONFIRMED_WORDS.test(said.message ?? err.message);
}

/**
 * Runs a read, trying it again while the service is starting up.
 *
 * @remarks
 * Only reads come through here: every service scales to zero, and its first answer can be slow.
 * `start` is never tried again.
 */
async function retryRead<T>(ctx: Ctx, opts: ReadOptions, read: () => Promise<T>): Promise<T> {
  const delays = opts.retryDelaysMs ?? STARTING_UP_SCHEDULE_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (err) {
      const delay = delays[attempt];
      if (delay === undefined || !transient(err)) throw err;
      if (attempt === 0) ctx.io.note(dim(STARTING_UP_MESSAGE));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

type ImportInput = Omit<Parameters<typeof shopifyImport.run>[1], "site">;

/** Calls `nxis_shopify_import` in a read mode, trying it again on a slow start. */
async function readImportTool(ctx: Ctx, s: SiteSession, input: ImportInput, opts: ReadOptions): Promise<ShopifyImportResult> {
  return retryRead(ctx, opts, async () => {
    const out = await shopifyImport.run(ctx, { ...input, site: s.siteId }, { provisioning: s.provisioning });
    return out.data ?? {};
  });
}

/** What a tool error said: its `code`, its words, and the import it names. */
function toolSaid(err: CliError): { code: string | null; message: string | null; import: ShopifyImport | null } {
  const said = err.details["tool_error"];
  const obj = said && typeof said === "object" ? (said as Record<string, unknown>) : {};
  const code = typeof obj["code"] === "string" ? obj["code"].toUpperCase() : null;
  const message = typeof obj["message"] === "string" && obj["message"] ? obj["message"] : null;
  const imp = obj["import"] && typeof obj["import"] === "object" ? (obj["import"] as ShopifyImport) : null;
  return { code, message, import: imp };
}

/**
 * A tool error the user has to act on, reported as that (exit 2) with the server's own words.
 *
 * @returns The error to throw: translated, or the one given.
 */
function translate(err: unknown, s: { siteId: string; host: string } | null): unknown {
  if (!(err instanceof CliError) || err.reason !== "tool_error") return err;
  const said = toolSaid(err);
  const details = { ...(s ? { site: s.siteId, host: s.host } : {}), code: said.code, ...err.details };
  const words = said.message ?? err.message;
  if (said.code === "FAILED_PRECONDITION" && STOREFRONT_WORDS.test(words)) {
    // A store connected by its address whose public product list can't be read.
    return needsUser(words, "storefront_unavailable", details);
  }
  if (said.code === "FAILED_PRECONDITION" || /background imports aren.t available/i.test(words)) {
    return needsUser(said.message ?? IMPORTS_UNAVAILABLE, "imports_unavailable", details);
  }
  if (said.code === "UNAUTHENTICATED" || said.code === "PERMISSION_DENIED") {
    return notAuthorized(words, "forbidden", details);
  }
  if (said.code === "NOT_CONNECTED") {
    return needsUser(
      said.message ??
        "No Shopify store is connected to this site. Connect one from Integrations in the NxisAI dashboard, then try again.",
      "shopify_not_connected",
      details,
    );
  }
  if (said.code === "RESOURCE_EXHAUSTED") return needsUser(words, "import_limit", details);
  if (said.code === "ALREADY_EXISTS") return needsUser(words, "already_running", details);
  if (said.code === "NOT_FOUND") return needsUser(words, "import_not_found", details);
  return err;
}

/** Runs `fn` on the current site, with the Shopify tool errors the user can act on reported as such. */
async function withShopify<T>(ctx: Ctx, fn: (s: SiteSession) => Promise<T>): Promise<T> {
  const seen: { session: SiteSession | null } = { session: null };
  try {
    return await withSiteSession(ctx, (s) => {
      seen.session = s;
      return fn(s);
    });
  } catch (err) {
    throw translate(err, seen.session);
  }
}

/** Saves the import as the site's last, for `shopify import status` with no id. */
function rememberImport(ctx: Ctx, s: SiteSession, i: ImportShape): void {
  if (!i.import_id) return;
  rememberJobs(ctx, s.orgId, s.siteId, {
    shopifyImport: {
      import_id: i.import_id,
      at: Math.floor(Date.now() / 1000),
      ...(i.collection_ids.length > 0 ? { collection_ids: i.collection_ids } : {}),
    },
  });
}

/** @returns One import, read by id. */
async function readImport(ctx: Ctx, s: SiteSession, importId: string, opts: ReadOptions): Promise<ImportShape> {
  const data = await readImportTool(ctx, s, { mode: "status", import_id: importId }, opts);
  const found = importOf(data);
  if (!found) {
    throw needsUser(`No import ${importId} on ${s.host}. \`nxis shopify import list\` lists the site's imports.`, "import_not_found", {
      site: s.siteId,
      host: s.host,
      import_id: importId,
    });
  }
  return importShape({ import_id: importId, ...found });
}

/** @returns The site's imports from the last 7 days, newest first. */
async function listImports(ctx: Ctx, s: SiteSession, opts: ReadOptions): Promise<ImportShape[]> {
  const data = await readImportTool(ctx, s, { mode: "status" }, opts);
  const imports = (Array.isArray(data.imports) ? data.imports : []).map((i) => importShape(i));
  // Newest first, as the server sends them. Sorted again by time only when every import has one.
  if (!imports.every((i) => createdMs(i) !== null)) return imports;
  return imports.sort((a, b) => (createdMs(b) as number) - (createdMs(a) as number));
}

// ── collections ──────────────────────────────────────────────────────────────

/**
 * Runs `nxis shopify collections`. Changes nothing.
 */
export async function cmdShopifyCollections(ctx: Ctx, opts: ReadOptions = {}): Promise<void> {
  await withShopify(ctx, async (s) => {
    const data = await retryRead(ctx, opts, async () => {
      const out = await shopifyCollections.run(ctx, { site: s.siteId }, { provisioning: s.provisioning });
      return out.data ?? {};
    });
    const collections = (data.collections ?? []).map(collectionShape);
    const store = data.store || null;
    ctx.io.emit({ ok: true, site: s.siteId, host: s.host, store, collections }, () => {
      if (collections.length === 0) {
        return `${store ?? "The connected Shopify store"} has no collections. \`nxis shopify import plan\` counts all its products.`;
      }
      const width = Math.max(...collections.map((c) => (c.id ?? "").length));
      return [
        `Collections in ${store ?? "the connected Shopify store"}:`,
        ...collections.map((c) => {
          const count = c.products_count === null ? "" : `  ${n(c.products_count)} products`;
          return `  ${(c.id ?? "?").padEnd(width)}  ${bold(c.title ?? c.handle ?? "?")}${c.handle ? dim(`  ${c.handle}`) : ""}${count}`;
        }),
        dim("Import only some with: nxis shopify import plan --collections <id,id>"),
      ].join("\n");
    });
  });
}

// ── plan ─────────────────────────────────────────────────────────────────────

/**
 * @returns The scope arguments for these collections: numeric and `gid://` values as ids, any
 * other as a handle (a store without the NxisAI app names collections by handle).
 */
function scopeArgs(collections: string[] = []) {
  const ids = collections.filter((c) => /^\d+$/.test(c) || c.startsWith("gid://"));
  const handles = collections.filter((c) => !ids.includes(c));
  return {
    ...(ids.length > 0 ? { collection_ids: ids } : {}),
    ...(handles.length > 0 ? { collection_handles: handles } : {}),
  };
}

/** A plan, as `--json` reports it. Every key is always present. */
function planShape(s: SiteSession, collections: string[], data: ShopifyImportResult) {
  return {
    site: s.siteId,
    host: s.host,
    store: data.store || null,
    source: data.source || null,
    all_products: collections.length === 0,
    requested_collections: collections,
    collections: (data.collections ?? []).map(collectionShape),
    total: orNull(data.total),
    total_is_estimate: data.total_is_estimate ?? false,
    // The collections it would write as records; null when it writes none or couldn't count them.
    collections_total: orNull(data.collections_total),
    estimated_seconds: data.estimated_seconds ? data.estimated_seconds : null,
    open_import: data.open_import ? importShape(data.open_import) : null,
    message: data.message || null,
  };
}

type Plan = ReturnType<typeof planShape>;

/** @returns A duration in words: "under a minute", "about 4 minutes", "about 2 hours"; "unknown" for none. */
export function aboutTime(seconds: number | null): string {
  if (!seconds || seconds <= 0) return "unknown";
  if (seconds < 60) return "under a minute";
  const mins = Math.round(seconds / 60);
  if (mins <= 1) return "about a minute";
  if (mins < 60) return `about ${mins} minutes`;
  const hours = Math.round(seconds / 3600);
  return hours <= 1 ? "about an hour" : `about ${hours} hours`;
}

/** @returns What the plan covers, in words: "all products", or the collections. */
function scopeLabel(plan: Plan): string {
  if (plan.all_products) return "all products";
  const names = plan.collections.map((c) => c.title ?? c.handle ?? c.id).filter(Boolean);
  const shown = names.length > 0 ? names : plan.requested_collections;
  return shown.length <= 3 ? shown.join(", ") : `${shown.length} collections`;
}

/** @returns The plan in lines, for a person, as the dashboard words it. */
export function planLines(plan: Plan): string[] {
  const count = plan.total === null ? "unknown" : `${plan.total_is_estimate ? "about " : ""}${n(plan.total)}`;
  const products =
    plan.collections_total === null
      ? `  Products   ${count} (${scopeLabel(plan)})`
      : // Collections become records too: "Scope 1,248 products, 36 collections".
        `  Scope      ${plan.total === null ? "products unknown" : `${count} products`}, ` +
        `${n(plan.collections_total)} collection${plan.collections_total === 1 ? "" : "s"}` +
        (plan.all_products ? "" : ` (${scopeLabel(plan)})`);
  return [
    // Only when the server names the store; the site's own host isn't the store's.
    ...(plan.store ? [`  Store      ${plan.store}`] : []),
    products,
    `  Time       ${aboutTime(plan.estimated_seconds)}`,
  ];
}

/** @returns `--collections a,b`, to repeat in the next command, or "". */
function collectionsFlag(collections: string[]): string {
  return collections.length > 0 ? ` --collections ${collections.join(",")}` : "";
}

async function readPlan(ctx: Ctx, s: SiteSession, args: ImportPlanArgs): Promise<Plan> {
  const collections = args.collections ?? [];
  const data = await readImportTool(ctx, s, { mode: "plan", ...scopeArgs(collections) }, args);
  return planShape(s, collections, data);
}

/**
 * Runs `nxis shopify import plan`. Changes nothing.
 */
export async function cmdShopifyImportPlan(ctx: Ctx, args: ImportPlanArgs = {}): Promise<void> {
  await withShopify(ctx, async (s) => {
    const plan = await readPlan(ctx, s, args);
    ctx.io.emit({ ok: true, ...plan }, () => {
      const lines = planLines(plan);
      if (plan.open_import && isOpen(plan.open_import)) {
        lines.push("", ALREADY_RUNNING, ...statusLines(plan.open_import));
      } else {
        lines.push("", dim(`Start it with: nxis shopify import start${collectionsFlag(plan.requested_collections)}`));
      }
      return lines.join("\n");
    });
  });
}

// ── start ────────────────────────────────────────────────────────────────────

/** The start's result, as `--json` reports it: what happened, then the import. */
function startShape(
  s: SiteSession,
  i: ImportShape,
  how: { started: boolean; recovered?: boolean; cause?: string },
): Record<string, unknown> {
  return {
    site: s.siteId,
    host: s.host,
    started: how.started,
    already_running: !how.started,
    recovered: how.recovered ?? false,
    ...(how.cause ? { cause: how.cause } : {}),
    ...i,
    next: nextFor(i),
  };
}

/** @returns The lines `start` prints for a new import. */
const STARTED_LINES = () => [bold("Import started. It runs in the background."), dim("Check it with: nxis shopify import status")];

/**
 * Runs `nxis shopify import start`. Starts one background import.
 *
 * @remarks
 * Plans first. With an import already open, it shows that one's status and starts nothing.
 * Otherwise it asks for a yes, then calls `start` exactly once.
 *
 * @throws CliError `confirmation_required` (exit 2, with the plan) without a terminal or `--yes`;
 * `cancelled` (exit 2) on anything but a yes; `nothing_to_import` (exit 2); `start_unconfirmed`
 * (exit 2) when the start did not answer and no import can be found; `dry_run` (exit 0, with the
 * plan) under `--dry-run`; and what `status` throws under `--wait`.
 */
export async function cmdShopifyImportStart(ctx: Ctx, args: ImportStartArgs = {}): Promise<void> {
  await withShopify(ctx, async (s) => {
    const plan = await readPlan(ctx, s, args);
    if (plan.open_import && isOpen(plan.open_import)) {
      await alreadyRunning(ctx, s, plan.open_import, args);
      return;
    }
    if (plan.total === 0 && !plan.collections_total) {
      throw needsUser(`There are no products to import in ${scopeLabel(plan)}.`, "nothing_to_import", {
        plan,
      });
    }
    if (!args.yes && !isDryRun()) {
      const count = plan.total === null ? "all" : n(plan.total);
      await confirmOrStop(args.asker ?? terminalAsker, {
        summary: [bold("Shopify import"), ...planLines(plan)].join("\n"),
        needsYes: "Starting an import needs a yes. Show the user the plan, then run again with --yes.",
        question: `Import ${count} products${plan.collections_total ? ` and ${n(plan.collections_total)} collection${plan.collections_total === 1 ? "" : "s"}` : ""} from ${plan.store ?? "the connected Shopify store"}?`,
        cancelled: "Canceled. No import was started.",
        details: { plan },
      });
    }

    const timeoutMs = args.startTimeoutMs ?? START_TIMEOUT_MS;
    const sentAt = Date.now();
    let data: ShopifyImportResult;
    try {
      const out = await shopifyImport.run(
        ctx,
        { mode: "start", site: s.siteId, ...scopeArgs(plan.requested_collections) },
        { provisioning: s.provisioning, timeoutMs },
      );
      data = out.data ?? {};
    } catch (err) {
      if (err instanceof CliError && err.reason === "dry_run") {
        throw new CliError(err.message, { exitCode: err.exitCode, reason: err.reason, details: { ...err.details, plan } });
      }
      if (err instanceof CliError && err.reason === "tool_error" && !unanswered(err)) {
        const said = toolSaid(err);
        if (said.code === "ALREADY_EXISTS") {
          // Started elsewhere since the plan: that one is the import to follow.
          const open = said.import ? importShape(said.import) : (await listImports(ctx, s, args)).find(isOpen);
          if (open) {
            await alreadyRunning(ctx, s, open, args);
            return;
          }
          throw needsUser(said.message ?? ALREADY_RUNNING, "already_running", { site: s.siteId, host: s.host });
        }
        throw err;
      }
      if (!(err instanceof CliError && err.reason === "tool_error") && !maybeLanded(err)) throw err;
      // Never sent again: find what it started instead.
      await lostStart(ctx, s, plan, err, { sentAt, timeoutMs }, args);
      return;
    }

    const found = importOf(data);
    const started = found ? importShape(found) : null;
    if (data.started === false) {
      // The answer's `message` is the already-running sentence, not the import's own: read its status.
      const open = started?.import_id
        ? await readImport(ctx, s, started.import_id, args).catch(() => started)
        : ((await listImports(ctx, s, args).catch(() => [])).find(isOpen) ?? null);
      if (!open) throw needsUser(data.message || ALREADY_RUNNING, "already_running", { site: s.siteId, host: s.host });
      await alreadyRunning(ctx, s, open, args);
      return;
    }
    if (!started?.import_id) {
      throw failed(
        "The start answered without naming an import. Check with: nxis shopify import list",
        "not_started",
        { site: s.siteId, host: s.host, plan },
      );
    }
    rememberImport(ctx, s, started);
    await reportStarted(ctx, s, started, { started: true }, args);
  });
}

/** Reports a new import: at once, or after following it with `--wait`. */
async function reportStarted(
  ctx: Ctx,
  s: SiteSession,
  started: ImportShape,
  how: { started: boolean; recovered?: boolean; cause?: string },
  args: WaitOptions,
): Promise<void> {
  if (!args.wait) {
    ctx.io.emit({ ok: true, ...startShape(s, started, how) }, () => STARTED_LINES().join("\n"));
    return;
  }
  for (const line of STARTED_LINES()) ctx.io.note(line);
  const done = await follow(ctx, s, started.import_id as string, args);
  settle(ctx, done, startShape(s, done, how));
}

/** Shows the site's open import instead of starting another. Exit 0 while it runs. */
async function alreadyRunning(ctx: Ctx, s: SiteSession, open: ImportShape, args: WaitOptions): Promise<void> {
  rememberImport(ctx, s, open);
  if (!args.wait) {
    ctx.io.emit({ ok: true, ...startShape(s, open, { started: false }) }, () =>
      [ALREADY_RUNNING, ...statusLines(open)].join("\n"),
    );
    return;
  }
  ctx.io.note(ALREADY_RUNNING);
  const done = await follow(ctx, s, open.import_id as string, args);
  settle(ctx, done, startShape(s, done, { started: false }));
}

/**
 * Resolves a start that did not answer, without sending it again.
 *
 * @remarks
 * The CLI lists the site's imports once (a read). The newest one created after the start was
 * sent, less {@link LOST_START_SKEW_MS}, is the import the start began. So is an open one when the
 * plan sent just before found none: a site has one open import at most, and a queued import has
 * no start time to compare. It is saved and reported as started. With none, the CLI says
 * so and stops (exit 2): the start may still land, so it is not sent again.
 */
async function lostStart(
  ctx: Ctx,
  s: SiteSession,
  plan: Plan,
  err: unknown,
  sent: { sentAt: number; timeoutMs: number },
  args: WaitOptions,
): Promise<void> {
  const cause = err instanceof CliError ? (err.reason === "tool_error" ? "unconfirmed" : err.reason) : "error";
  const first =
    cause === "timeout"
      ? `The start didn't answer within ${Math.round(sent.timeoutMs / 1000)}s.`
      : cause === "unconfirmed"
        ? "The service couldn't confirm that the import started."
        : `The start failed in a way that doesn't say whether it arrived (${(err as Error).message}).`;

  const imports = await listImports(ctx, s, args).catch(() => null);
  const since = sent.sentAt - LOST_START_SKEW_MS;
  // Created after the start was sent; or, since the plan just before it found no open import and a
  // site has one at most, the import that is open now (a queued one has no start time yet).
  const found =
    imports?.find((i) => i.import_id && (createdMs(i) ?? -Infinity) >= since) ??
    (plan.open_import ? null : (imports?.find((i) => i.import_id && isOpen(i)) ?? null));
  if (found) {
    rememberImport(ctx, s, found);
    ctx.io.note(dim(`${first} It started import ${found.import_id} anyway, so the start was not sent again.`));
    await reportStarted(ctx, s, found, { started: true, recovered: true, cause }, args);
    return;
  }

  const lines = [first];
  const open = imports?.find(isOpen) ?? null;
  if (imports === null) {
    lines.push(
      "It may still start an import, so it was not sent again. The site's imports couldn't be listed either: " +
        "check with `nxis shopify import list` in a minute.",
    );
  } else if (open) {
    lines.push(`It was not sent again. ${ALREADY_RUNNING} Follow it with: nxis shopify import status ${open.import_id} --wait`);
  } else {
    lines.push(
      "No import has started since it was sent, but one may still start, so it was not sent again. " +
        "Check with `nxis shopify import list` in a minute before starting again.",
    );
  }
  throw needsUser(lines.join(" "), "start_unconfirmed", {
    site: s.siteId,
    host: s.host,
    cause,
    plan,
    import_id: null,
    open_import: open,
    imports,
  });
}

// ── status and list ──────────────────────────────────────────────────────────

/** Reads the import every {@link IMPORT_POLL_MS} until it is no longer open, printing each new line. */
async function follow(ctx: Ctx, s: SiteSession, importId: string, args: WaitOptions): Promise<ImportShape> {
  const timeoutMs = minutes(args.timeoutMinutes, DEFAULT_WAIT_MINUTES);
  let said = "";
  const { value, settled } = await waitFor({
    read: () => readImport(ctx, s, importId, args),
    settled: (i) => !isOpen(i),
    intervalMs: args.intervalMs ?? IMPORT_POLL_MS,
    timeoutMs,
    onWait: (i) => {
      const line = importMessage(i);
      if (line !== said) ctx.io.note(line);
      said = line;
    },
  });
  if (!settled) {
    throw needsUser(
      `Import ${importId} is still running after ${Math.round(timeoutMs / 60_000)} minutes: ${importMessage(value)} ` +
        "It carries on in the background; `nxis shopify import status --wait` picks it up.",
      "import_running",
      { site: s.siteId, host: s.host, ...value, next: nextFor(value) },
    );
  }
  return value;
}

/**
 * Emits an import's status, or stops for one that failed or was canceled (exit 1).
 *
 * @remarks
 * `COMPLETE` with failures is still a success: every product was tried, and the report says why
 * some failed.
 */
function settle(ctx: Ctx, i: ImportShape, payload: Record<string, unknown>): void {
  if (i.state === "FAILED") throw failed(statusLines(i).join("\n"), "import_failed", payload);
  if (i.state === "CANCELED") throw failed(importMessage(i), "import_canceled", payload);
  ctx.io.emit({ ok: true, ...payload }, () => statusLines(i).join("\n"));
}

/**
 * Runs `nxis shopify import status`.
 *
 * @remarks
 * With no id, it follows the last import the CLI started for the site (`jobs.json`), else the
 * site's newest import.
 *
 * @throws CliError `no_import` (exit 2) with no id, none saved and none on the site;
 * `import_not_found` (exit 2); `import_failed` and `import_canceled` (exit 1); `import_running`
 * (exit 2) when `--wait` runs out of time.
 */
export async function cmdShopifyImportStatus(ctx: Ctx, args: ImportStatusArgs = {}): Promise<void> {
  await withShopify(ctx, async (s) => {
    let importId = args.importId ?? siteJobs(ctx, s.orgId, s.siteId).shopifyImport?.import_id;
    if (!importId) {
      importId = (await listImports(ctx, s, args))[0]?.import_id ?? undefined;
      if (!importId) {
        throw needsUser(
          `${s.host} has no imports from the last 7 days. Plan one with \`nxis shopify import plan\`, then ` +
            "start it with `nxis shopify import start`.",
          "no_import",
          { site: s.siteId, host: s.host },
        );
      }
    }
    const i = args.wait ? await follow(ctx, s, importId, args) : await readImport(ctx, s, importId, args);
    settle(ctx, i, { site: s.siteId, host: s.host, ...i, next: nextFor(i) });
  });
}

/**
 * Runs `nxis shopify import list`: the site's imports from the last 7 days, newest first.
 */
export async function cmdShopifyImportList(ctx: Ctx, opts: ReadOptions = {}): Promise<void> {
  await withShopify(ctx, async (s) => {
    const imports = await listImports(ctx, s, opts);
    ctx.io.emit({ ok: true, site: s.siteId, host: s.host, imports }, () => {
      if (imports.length === 0) return `${s.host} has no imports from the last 7 days.`;
      const width = Math.max(...imports.map((i) => (i.import_id ?? "?").length));
      return [
        `Imports for ${s.host}, newest first:`,
        ...imports.map(
          (i) =>
            `  ${bold((i.import_id ?? "?").padEnd(width))}  ${(i.state ?? "?").padEnd(8)}  ${importMessage(i)}` +
            dim(`  ${i.created_at ?? ""}`),
        ),
      ].join("\n");
    });
  });
}

// ── cancel ───────────────────────────────────────────────────────────────────

/** @throws CliError `missing_import_id` (exit 1). */
function requireImportId(id: string | undefined, command: string): string {
  if (id) return id;
  throw failed(
    `Which import? \`nxis shopify import ${command} <import-id>\`; \`nxis shopify import list\` lists them.`,
    "missing_import_id",
  );
}

/**
 * Runs `nxis shopify import cancel`. Stops an open import; products already imported are kept.
 *
 * @throws CliError `missing_import_id` (exit 1); `confirmation_required` or `cancelled` (exit 2)
 * without a yes; `import_not_found` (exit 2).
 */
export async function cmdShopifyImportCancel(ctx: Ctx, args: ImportCancelArgs = {}): Promise<void> {
  const importId = requireImportId(args.importId, "cancel");
  await withShopify(ctx, async (s) => {
    const current = await readImport(ctx, s, importId, args);
    if (!isOpen(current)) {
      ctx.io.emit({ ok: true, site: s.siteId, host: s.host, canceled: false, ...current, next: nextFor(current) }, () =>
        [...statusLines(current), "It isn't running, so there is nothing to cancel."].join("\n"),
      );
      return;
    }
    if (!args.yes && !isDryRun()) {
      await confirmOrStop(args.asker ?? terminalAsker, {
        summary: `${bold(`Import ${importId}`)}\n  ${importMessage(current)}`,
        needsYes: "Canceling an import needs a yes. Run again with --yes once the user agrees.",
        question: `Cancel import ${importId}? Products already imported are kept.`,
        cancelled: "Nothing was canceled. The import keeps running.",
        details: { import: current },
      });
    }
    const out = await shopifyImport.run(
      ctx,
      { mode: "cancel", site: s.siteId, import_id: importId },
      { provisioning: s.provisioning },
    );
    const i = importShape({ import_id: importId, ...(importOf(out.data ?? {}) ?? {}) });
    const canceled = i.state === "CANCELED";
    ctx.io.emit({ ok: true, site: s.siteId, host: s.host, canceled, ...i, next: nextFor(i) }, () =>
      i.message ?? (canceled ? importMessage(i) : "Canceling. Products already imported are kept."),
    );
  });
}

// ── report ───────────────────────────────────────────────────────────────────

const CSV_COLUMNS = ["product_id", "product_title", "product_url", "stage", "error_message"] as const;

/**
 * @returns The failures as CSV, with a header row. A last `kind` column when any entry has a kind,
 * as the server's own CSV does for an import that writes collections.
 */
export function failuresCsv(failures: Entry[]): string {
  const cell = (v: string | null) => {
    const s = v ?? "";
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const withKind = failures.some((e) => e.kind !== null);
  const columns: readonly (keyof Entry)[] = withKind ? [...CSV_COLUMNS, "kind"] : CSV_COLUMNS;
  const row = (e: Entry) => columns.map((c) => cell(c === "kind" ? (e.kind ?? "PRODUCT") : e[c])).join(",");
  return [columns.join(","), ...failures.map(row)].join("\n") + "\n";
}

/** @throws CliError `write_failed` (exit 1). */
function writeOut(file: string, content: string): void {
  try {
    writeFileSync(file, content, { encoding: "utf8" });
  } catch (err) {
    throw failed(`Could not write ${file}: ${(err as Error).message}`, "write_failed", { file });
  }
}

/**
 * Runs `nxis shopify import report`: the products an import could not bring in, and why.
 *
 * @remarks
 * JSON by default: at most 100 failures, with the total and a link to the full CSV. `--csv` asks
 * for the full report as CSV. Without `--out` it goes to stdout; a CSV with `--json` needs
 * `--out`, so stdout stays one JSON object.
 *
 * @throws CliError `missing_import_id` or `missing_out` (exit 1); `import_not_found` (exit 2);
 * `write_failed` (exit 1).
 */
export async function cmdShopifyImportReport(ctx: Ctx, args: ImportReportArgs = {}): Promise<void> {
  const importId = requireImportId(args.importId, "report");
  if (args.csv && ctx.io.json && !args.out) {
    throw failed("A CSV report with --json needs --out <file>, so stdout stays one JSON object.", "missing_out");
  }
  await withShopify(ctx, async (s) => {
    const data = await readImportTool(ctx, s, { mode: "report", import_id: importId, format: args.csv ? "csv" : "json" }, args);
    const failures = (data.failures ?? []).map(entryShape);
    const total = typeof data.failures_total === "number" ? data.failures_total : failures.length;
    const report = {
      site: s.siteId,
      host: s.host,
      import_id: importId,
      state: orNull(data.state),
      message: data.message || null,
      failures_total: total,
      failures_shown: failures.length,
      truncated: data.truncated ?? total > failures.length,
      failures,
      csv_url: data.csv_url || null,
      csv_path: data.csv_path || null,
    };

    if (args.csv) {
      let csv = data.csv;
      if (!csv) {
        // A server that sends no CSV text: the failures it listed, which may not be all of them.
        csv = failuresCsv(failures);
        if (report.truncated) {
          ctx.io.note(dim(`The CSV has the first ${failures.length} of ${n(total)} failed products; the full one is at ${report.csv_url ?? report.csv_path ?? "the report link"}.`));
        }
      }
      if (!args.out) {
        process.stdout.write(csv.endsWith("\n") ? csv : `${csv}\n`);
        return;
      }
      writeOut(args.out, csv);
    } else if (args.out) {
      writeOut(args.out, `${JSON.stringify(report, null, 2)}\n`);
    }
    if (args.out) {
      const file = args.out;
      ctx.io.emit(
        { ok: true, site: s.siteId, host: s.host, import_id: importId, file, format: args.csv ? "csv" : "json", failures_total: total },
        () => `Wrote the report for import ${importId} (${n(total)} failed) to ${file}.`,
      );
      return;
    }

    ctx.io.emit({ ok: true, ...report }, () => {
      if (failures.length === 0) return `Nothing failed in import ${importId}.`;
      // With collections in the report, each line says which kind it is.
      const withKind = failures.some((e) => e.kind !== null);
      const what = withKind ? "" : ` product${total === 1 ? "" : "s"}`;
      return [
        `${n(total)}${what} failed in import ${importId}:`,
        ...failures.map(
          (e) =>
            `  ${withKind ? `${(e.kind === "COLLECTION" ? "Collection" : "Product").padEnd(10)}  ` : ""}` +
            `${bold(e.product_title ?? e.product_id ?? "?")}  ${e.error_message ?? ""}${e.stage ? dim(`  (${e.stage})`) : ""}`,
        ),
        ...(report.truncated ? [dim(`Showing the first ${failures.length}. The full report: --csv --out <file>.`)] : []),
      ].join("\n");
    });
  });
}

// ── dispatch ─────────────────────────────────────────────────────────────────

/** @returns `--collections a,b` as a list; undefined when not given. */
function collectionsFrom(flags: Parsed["flags"]): string[] | undefined {
  if (!flags.has("collections")) return undefined;
  const value = str(flags, "collections");
  const ids = (value ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  if (ids.length === 0) {
    throw failed("--collections takes collection ids, comma-separated: `nxis shopify collections` lists them.", "invalid_input", {
      field: "collections",
    });
  }
  return ids;
}

const USAGE =
  "Try `nxis shopify collections`, or `nxis shopify import plan|start|status|list|cancel|report`.";

/** Dispatches `nxis shopify …`. */
export async function shopify(ctx: Ctx, positional: string[], flags: Parsed["flags"]): Promise<void> {
  const [group, sub, arg] = positional;
  if (group === "collections") return cmdShopifyCollections(ctx);
  if (group !== "import") throw new CliError(USAGE, { reason: "unknown_command" });

  const timeout = num(flags, "timeout") !== undefined ? { timeoutMinutes: num(flags, "timeout") as number } : {};
  const collections = collectionsFrom(flags);
  const scope = collections ? { collections } : {};
  switch (sub) {
    case "plan":
      return cmdShopifyImportPlan(ctx, scope);
    case "start":
      return cmdShopifyImportStart(ctx, { ...scope, yes: bool(flags, "yes"), wait: bool(flags, "wait"), ...timeout });
    case "status":
      return cmdShopifyImportStatus(ctx, { ...(arg ? { importId: arg } : {}), wait: bool(flags, "wait"), ...timeout });
    case "list":
      return cmdShopifyImportList(ctx);
    case "cancel":
      return cmdShopifyImportCancel(ctx, { ...(arg ? { importId: arg } : {}), yes: bool(flags, "yes") });
    case "report":
      if (flags.has("out") && !str(flags, "out")) {
        throw failed("Which file? `nxis shopify import report <import-id> [--csv] [--out <file>]`.", "missing_out");
      }
      return cmdShopifyImportReport(ctx, {
        ...(arg ? { importId: arg } : {}),
        csv: bool(flags, "csv"),
        ...(str(flags, "out") ? { out: str(flags, "out") as string } : {}),
      });
    default:
      throw new CliError(USAGE, { reason: "unknown_command" });
  }
}
