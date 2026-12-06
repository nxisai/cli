/**
 * `nxis shopify collections` and `nxis shopify import …`, against an in-process provisioning
 * endpoint. Nothing here reaches a real store or service.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/args.js";
import {
  aboutTime,
  cmdShopifyCollections,
  cmdShopifyImportCancel,
  cmdShopifyImportList,
  cmdShopifyImportPlan,
  cmdShopifyImportReport,
  cmdShopifyImportStart,
  cmdShopifyImportStatus,
  shopify,
} from "../src/commands/shopify.js";
import { endpointKey, resolveConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { saveProvisioningKey } from "../src/credentials.js";
import { CliError, ExitCode } from "../src/errors.js";
import { jobsPath, rememberJobs, siteJobs } from "../src/jobs.js";
import { createIo } from "../src/output.js";
import type { Asker } from "../src/prompt.js";
import { callsTo, KEY, ORG, startFake, type Fake } from "./support/fake-provisioning.js";

let fake: Fake;
let dir: string;
const savedEnv = { ...process.env };
let stdout: string[];
let stderr: string[];

beforeAll(async () => {
  fake = await startFake();
});

afterAll(async () => {
  await fake.close();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nxis-shopify-"));
  process.env.XDG_CONFIG_HOME = dir;
  process.env.NXIS_NO_KEYCHAIN = "1";
  delete process.env.NXIS_TOKEN;
  delete process.env.NXIS_API;
  delete process.env.NXIS_MCP_URL;
  fake.reset();
  saveProvisioningKey({
    apiKey: KEY,
    keyId: "key-1",
    preview: "…_key",
    orgId: ORG,
    endpoints: endpointKey(ctx().config.endpoints),
    env: "dev",
    createdAt: 0,
  });
  stdout = [];
  stderr = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  process.env = { ...savedEnv };
});

function ctx(json = true): Ctx {
  return { config: resolveConfig({ api: fake.base }), io: createIo(json), orgOverride: ORG, siteOverride: "site-1" };
}

/** @returns The one `--json` object the command wrote. */
function emitted(): Record<string, unknown> {
  expect(stdout).toHaveLength(1);
  return JSON.parse(stdout[0] as string) as Record<string, unknown>;
}

async function caught(fn: () => Promise<unknown>): Promise<CliError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    return err as CliError;
  }
  throw new Error("expected a failure");
}

const nobody: Asker = { interactive: false, confirm: async () => false };
const yes: Asker = { interactive: true, confirm: async () => true };
const no: Asker = { interactive: true, confirm: async () => false };

/** No waits between read retries, so a test never sleeps. */
const quick = { retryDelaysMs: [] as number[] };

const STORE = "example-supply.myshopify.com";

/** An import's fields, as the tool sends them at the top level of each answer. */
function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    import_id: "imp-1",
    state: "RUNNING",
    phase: "WRITING",
    total: 1248,
    succeeded: 409,
    failed: 3,
    started_at: "2026-12-03T19:14:05Z",
    message: "Importing 412 of 1,248 products · 3 failed",
    next: "Call status again later. Don't call start; it is running.",
    ...over,
  };
}

/** A plan, as the tool sends it: no store name. */
const PLAN = {
  mode: "plan",
  source: "ADMIN_API",
  total: 1248,
  estimated_seconds: 240,
  collections: [],
  message: "1,248 products in all products. An import of this size usually takes about 4 minutes.",
  next: "Nothing has changed. Call start to begin the import.",
};

/** A tool error, as the tool reports one: mode, message, next and the status code. */
function toolError(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { isError: true as const, text: JSON.stringify({ mode: "x", code, message, ...extra }) };
}

// ── collections ─────────────────────────────────────────────────────────────

describe("shopify collections", () => {
  it("--json lists the store's collections with stable keys", async () => {
    fake.answers["nxis_shopify_collections"] = {
      count: 2,
      collections: [
        { id: "4410", title: "Faucets", handle: "faucets", products_count: 212 },
        { id: "4411", title: "Fittings", handle: "fittings" },
      ],
    };
    await cmdShopifyCollections(ctx(), quick);
    expect(callsTo(fake, "nxis_shopify_collections")).toEqual([{ tool: "nxis_shopify_collections", args: { site: "site-1" } }]);
    expect(emitted()).toMatchInlineSnapshot(`
      {
        "collections": [
          {
            "handle": "faucets",
            "id": "4410",
            "products_count": 212,
            "title": "Faucets",
          },
          {
            "handle": "fittings",
            "id": "4411",
            "products_count": null,
            "title": "Fittings",
          },
        ],
        "host": "127.0.0.1",
        "ok": true,
        "site": "site-1",
        "store": null,
      }
    `);
  });

  it("with no store connected, stops with exit 2 and says so", async () => {
    fake.answers["nxis_shopify_collections"] = toolError(
      "NOT_CONNECTED",
      "Connect Shopify first: this site has no Shopify store connected.",
    );
    const err = await caught(() => cmdShopifyCollections(ctx(), quick));
    expect(err.reason).toBe("shopify_not_connected");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.message).toBe("Connect Shopify first: this site has no Shopify store connected.");
  });

  it("with no store connected, plan and start stop with exit 2 in the server's words, starting nothing", async () => {
    fake.answers["nxis_shopify_import:plan"] = toolError("NOT_CONNECTED", "Connect Shopify first: this site has no Shopify store connected.");
    for (const run of [() => cmdShopifyImportPlan(ctx(), quick), () => cmdShopifyImportStart(ctx(), { ...quick, yes: true })]) {
      const err = await caught(run);
      expect(err.reason).toBe("shopify_not_connected");
      expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
      expect(err.message).toBe("Connect Shopify first: this site has no Shopify store connected.");
    }
    expect(callsTo(fake, "nxis_shopify_import", "start")).toEqual([]);
  });
});

// ── plan ────────────────────────────────────────────────────────────────────

describe("shopify import plan", () => {
  it("--json reports the store, count and time, and changes nothing", async () => {
    fake.answers["nxis_shopify_import:plan"] = PLAN;
    await cmdShopifyImportPlan(ctx(), quick);
    expect(callsTo(fake, "nxis_shopify_import")).toEqual([{ tool: "nxis_shopify_import", args: { mode: "plan", site: "site-1" } }]);
    expect(emitted()).toMatchInlineSnapshot(`
      {
        "all_products": true,
        "collections": [],
        "collections_total": null,
        "estimated_seconds": 240,
        "host": "127.0.0.1",
        "message": "1,248 products in all products. An import of this size usually takes about 4 minutes.",
        "ok": true,
        "open_import": null,
        "requested_collections": [],
        "site": "site-1",
        "source": "ADMIN_API",
        "store": null,
        "total": 1248,
        "total_is_estimate": false,
      }
    `);
  });

  it("prints Products and Time for a person, and Store only when the server names it", async () => {
    fake.answers["nxis_shopify_import:plan"] = PLAN;
    await cmdShopifyImportPlan(ctx(false), quick);
    let out = stdout.join("");
    expect(out).not.toContain("Store");
    expect(out).toContain("Products   1,248 (all products)");
    stdout.length = 0;
    fake.answers["nxis_shopify_import:plan"] = { ...PLAN, store: STORE };
    await cmdShopifyImportPlan(ctx(false), quick);
    out = stdout.join("");
    expect(out).toContain(`Store      ${STORE}`);
    expect(out).toContain("Products   1,248 (all products)");
    expect(out).toContain("Time       about 4 minutes");
    expect(out).toContain("nxis shopify import start");
  });

  it("sends numeric and gid ids as collection_ids, and anything else as handles", async () => {
    fake.answers["nxis_shopify_import:plan"] = { ...PLAN, total: 40, collections: [{ id: "4410", title: "Faucets" }] };
    await shopify(ctx(), ...splitArgs("import plan --collections 4410,gid://shopify/Collection/7,summer-sale"));
    expect(callsTo(fake, "nxis_shopify_import")[0]?.args).toEqual({
      mode: "plan",
      site: "site-1",
      collection_ids: ["4410", "gid://shopify/Collection/7"],
      collection_handles: ["summer-sale"],
    });
    expect(emitted()).toMatchObject({ all_products: false, requested_collections: ["4410", "gid://shopify/Collection/7", "summer-sale"] });
  });

  it("where background imports are off, says so in the server's words, with exit 2", async () => {
    fake.answers["nxis_shopify_import:plan"] = toolError("FAILED_PRECONDITION", "Background imports aren't available for this site yet.");
    const err = await caught(() => cmdShopifyImportPlan(ctx(), quick));
    expect(err.reason).toBe("imports_unavailable");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.message).toBe("Background imports aren't available for this site yet.");
    expect(err.toJSON()).toMatchObject({ ok: false, reason: "imports_unavailable", code: "FAILED_PRECONDITION" });
  });

  it("reads a flag-off answer with no code by its words", async () => {
    fake.answers["nxis_shopify_import:plan"] = { isError: true, text: "Background imports aren't available for this site yet." };
    const err = await caught(() => cmdShopifyImportPlan(ctx(), quick));
    expect(err.reason).toBe("imports_unavailable");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
  });
});

/** @returns A command line's positional words after `shopify`, and its flags. */
function splitArgs(line: string): [string[], ReturnType<typeof parseArgs>["flags"]] {
  const { positional, flags } = parseArgs(line.split(" "));
  return [positional, flags];
}

// ── start ───────────────────────────────────────────────────────────────────

describe("shopify import start", () => {
  it("--json: plans, starts once, saves the import as shopifyImport, exit 0", async () => {
    fake.answers["nxis_shopify_import:plan"] = PLAN;
    fake.answers["nxis_shopify_import:start"] = {
      mode: "start",
      started: true,
      ...record({ state: "QUEUED", phase: undefined, succeeded: 0, failed: 0, started_at: undefined, message: "Starting up…" }),
      next: "Call status to follow it. Don't call start again; it is running.",
    };
    await cmdShopifyImportStart(ctx(), { ...quick, yes: true });
    expect(callsTo(fake, "nxis_shopify_import").map((c) => c.args["mode"])).toEqual(["plan", "start"]);
    expect(emitted()).toMatchInlineSnapshot(`
      {
        "already_running": false,
        "cancel_requested": false,
        "collection_handles": [],
        "collection_ids": [],
        "collections_failed": null,
        "collections_succeeded": null,
        "collections_total": null,
        "created_at": null,
        "failed": 0,
        "failure_reason": null,
        "finished_at": null,
        "host": "127.0.0.1",
        "import_id": "imp-1",
        "message": "Starting up…",
        "name": null,
        "next": "nxis shopify import status --wait",
        "ok": true,
        "phase": null,
        "recovered": false,
        "site": "site-1",
        "source": null,
        "started": true,
        "started_at": null,
        "state": "QUEUED",
        "succeeded": 0,
        "total": 1248,
        "total_is_estimate": false,
      }
    `);
    expect(siteJobs(ctx(), ORG, "site-1").shopifyImport).toMatchObject({ import_id: "imp-1" });
    const saved = JSON.parse(readFileSync(jobsPath(), "utf8")) as Record<string, { shopifyImport?: { import_id: string } }>;
    expect(Object.values(saved)[0]?.shopifyImport?.import_id).toBe("imp-1");
  });

  it("prints the started lines for a person", async () => {
    fake.answers["nxis_shopify_import:plan"] = PLAN;
    fake.answers["nxis_shopify_import:start"] = { mode: "start", started: true, ...record({ state: "QUEUED" }) };
    await cmdShopifyImportStart(ctx(false), { ...quick, yes: true });
    const out = stdout.join("");
    expect(out).toContain("Import started. It runs in the background.");
    expect(out).toContain("Check it with: nxis shopify import status");
  });

  it("without --yes and without a terminal, stops with exit 2 and the plan, starting nothing", async () => {
    fake.answers["nxis_shopify_import:plan"] = PLAN;
    const err = await caught(() => cmdShopifyImportStart(ctx(), { ...quick, asker: nobody }));
    expect(err.reason).toBe("confirmation_required");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.details["plan"]).toMatchObject({ store: null, total: 1248 });
    expect(callsTo(fake, "nxis_shopify_import", "start")).toEqual([]);
  });

  it("asks on a terminal: a no starts nothing, a yes starts it", async () => {
    fake.answers["nxis_shopify_import:plan"] = PLAN;
    fake.answers["nxis_shopify_import:start"] = { mode: "start", started: true, ...record({ state: "QUEUED" }) };
    const err = await caught(() => cmdShopifyImportStart(ctx(), { ...quick, asker: no }));
    expect(err.reason).toBe("cancelled");
    expect(callsTo(fake, "nxis_shopify_import", "start")).toEqual([]);
    await cmdShopifyImportStart(ctx(), { ...quick, asker: yes });
    expect(callsTo(fake, "nxis_shopify_import", "start")).toHaveLength(1);
  });

  it("with an import open at plan time, shows it instead of starting, exit 0", async () => {
    fake.answers["nxis_shopify_import:plan"] = { ...PLAN, open_import: record() };
    await cmdShopifyImportStart(ctx(false), { ...quick, yes: true });
    expect(callsTo(fake, "nxis_shopify_import", "start")).toEqual([]);
    const out = stdout.join("");
    expect(out).toContain("An import is already running for this site.");
    expect(out).toContain("Importing 412 of 1,248 products · 3 failed");
    expect(siteJobs(ctx(), ORG, "site-1").shopifyImport?.import_id).toBe("imp-1");
  });

  it("when the start answers started: false, prints the sentence and the open import's own status, exit 0", async () => {
    fake.answers["nxis_shopify_import:plan"] = PLAN;
    fake.answers["nxis_shopify_import:start"] = {
      mode: "start",
      started: false,
      ...record({ import_id: "imp-open", message: "An import is already running for this site." }),
    };
    fake.answers["nxis_shopify_import:status"] = record({ import_id: "imp-open" });
    await cmdShopifyImportStart(ctx(false), { ...quick, yes: true });
    expect(callsTo(fake, "nxis_shopify_import").map((c) => c.args["mode"])).toEqual(["plan", "start", "status"]);
    expect(callsTo(fake, "nxis_shopify_import", "status")[0]?.args).toMatchObject({ import_id: "imp-open" });
    const out = stdout.join("");
    expect(out).toContain("An import is already running for this site.\nImporting 412 of 1,248 products · 3 failed");
    expect(siteJobs(ctx(), ORG, "site-1").shopifyImport?.import_id).toBe("imp-open");
  });

  it("started: false with --json reports already_running, exit 0", async () => {
    fake.answers["nxis_shopify_import:plan"] = PLAN;
    fake.answers["nxis_shopify_import:start"] = {
      mode: "start",
      started: false,
      ...record({ import_id: "imp-open", message: "An import is already running for this site." }),
    };
    fake.answers["nxis_shopify_import:status"] = record({ import_id: "imp-open" });
    await cmdShopifyImportStart(ctx(), { ...quick, yes: true });
    expect(emitted()).toMatchObject({
      ok: true,
      started: false,
      already_running: true,
      import_id: "imp-open",
      state: "RUNNING",
      message: "Importing 412 of 1,248 products · 3 failed",
      next: "nxis shopify import status --wait",
    });
  });

  it("on an ALREADY_EXISTS error from an older server, shows the running import instead of failing", async () => {
    fake.answers["nxis_shopify_import:plan"] = PLAN;
    fake.answers["nxis_shopify_import:start"] = toolError("ALREADY_EXISTS", "An import is already running for this site.", {
      import: record({ import_id: "imp-open" }),
    });
    await cmdShopifyImportStart(ctx(), { ...quick, yes: true });
    expect(callsTo(fake, "nxis_shopify_import", "start")).toHaveLength(1);
    expect(emitted()).toMatchObject({
      ok: true,
      started: false,
      already_running: true,
      import_id: "imp-open",
      state: "RUNNING",
      message: "Importing 412 of 1,248 products · 3 failed",
      next: "nxis shopify import status --wait",
    });
    expect(siteJobs(ctx(), ORG, "site-1").shopifyImport?.import_id).toBe("imp-open");
  });

  it("on the daily limit, stops with exit 2 in the server's words", async () => {
    fake.answers["nxis_shopify_import:plan"] = PLAN;
    fake.answers["nxis_shopify_import:start"] = toolError("RESOURCE_EXHAUSTED", "You've started 20 imports today. Try again tomorrow.");
    const err = await caught(() => cmdShopifyImportStart(ctx(), { ...quick, yes: true }));
    expect(err.reason).toBe("import_limit");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.message).toBe("You've started 20 imports today. Try again tomorrow.");
  });

  describe("on a lost answer, lists imports instead of starting again", () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

    function lost(imports: () => Array<Record<string, unknown>>): void {
      fake.answers["nxis_shopify_import:plan"] = PLAN;
      fake.answers["nxis_shopify_import:start"] = () => new Promise(() => undefined);
      fake.answers["nxis_shopify_import:status"] = (a) =>
        a["import_id"] === undefined ? { mode: "status", imports: imports() } : record({ import_id: a["import_id"] });
    }

    it("reports an import created after the start was sent as the one it started, and saves it", async () => {
      lost(() => [
        record({ import_id: "imp-old", state: "COMPLETE", started_at: ago(3_600_000) }),
        record({ import_id: "imp-new", state: "RUNNING", started_at: ago(0) }),
      ]);
      await cmdShopifyImportStart(ctx(), { ...quick, yes: true, startTimeoutMs: 100 });
      expect(callsTo(fake, "nxis_shopify_import", "start")).toHaveLength(1);
      expect(callsTo(fake, "nxis_shopify_import").map((c) => c.args["mode"])).toEqual(["plan", "start", "status"]);
      expect(callsTo(fake, "nxis_shopify_import", "status")[0]?.args).toEqual({ mode: "status", site: "site-1" });
      expect(emitted()).toMatchObject({ ok: true, started: true, recovered: true, cause: "timeout", import_id: "imp-new" });
      expect(siteJobs(ctx(), ORG, "site-1").shopifyImport?.import_id).toBe("imp-new");
    });

    it("with none since, says so and stops with exit 2, still sending one start", async () => {
      lost(() => [record({ import_id: "imp-old", state: "COMPLETE", started_at: ago(3_600_000) })]);
      const err = await caught(() => cmdShopifyImportStart(ctx(), { ...quick, yes: true, startTimeoutMs: 100 }));
      expect(err.reason).toBe("start_unconfirmed");
      expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
      expect(err.message).toContain("didn't answer within");
      expect(err.message).toContain("not sent again");
      expect(err.details).toMatchObject({ cause: "timeout", import_id: null, open_import: null });
      expect((err.details["imports"] as Array<{ import_id: string }>).map((i) => i.import_id)).toEqual(["imp-old"]);
      expect(callsTo(fake, "nxis_shopify_import", "start")).toHaveLength(1);
      expect(siteJobs(ctx(), ORG, "site-1").shopifyImport).toBeUndefined();
    });

    it("takes the open import when the plan found none, though a queued one has no time yet", async () => {
      lost(() => [
        record({ import_id: "imp-q", state: "QUEUED", started_at: undefined, message: "Starting up…" }),
        record({ import_id: "imp-old", state: "COMPLETE", started_at: ago(3_600_000) }),
      ]);
      await cmdShopifyImportStart(ctx(), { ...quick, yes: true, startTimeoutMs: 100 });
      expect(callsTo(fake, "nxis_shopify_import", "start")).toHaveLength(1);
      expect(emitted()).toMatchObject({ started: true, recovered: true, import_id: "imp-q", state: "QUEUED" });
    });

    it("treats the tool's own unconfirmed-start error as lost, and lists instead of starting again", async () => {
      fake.answers["nxis_shopify_import:plan"] = PLAN;
      fake.answers["nxis_shopify_import:start"] = {
        isError: true,
        text: JSON.stringify({
          mode: "start",
          code: "UNAVAILABLE",
          message: "We couldn't confirm that the import started. Check its status before starting again.",
          next: "Call status with no import_id to find the import. Don't call start again.",
        }),
      };
      fake.answers["nxis_shopify_import:status"] = { mode: "status", ...record({ import_id: "imp-new", state: "QUEUED", started_at: undefined }), imports: [record({ import_id: "imp-new", state: "QUEUED", started_at: undefined })] };
      await cmdShopifyImportStart(ctx(), { ...quick, yes: true });
      expect(callsTo(fake, "nxis_shopify_import").map((c) => c.args["mode"])).toEqual(["plan", "start", "status"]);
      expect(emitted()).toMatchObject({ started: true, recovered: true, cause: "unconfirmed", import_id: "imp-new" });
    });

    it("an unconfirmed start with no import to find stops with exit 2, without a code too", async () => {
      fake.answers["nxis_shopify_import:plan"] = PLAN;
      fake.answers["nxis_shopify_import:start"] = {
        isError: true,
        text: JSON.stringify({ mode: "start", message: "We couldn't confirm that the import started. Check its status before starting again." }),
      };
      fake.answers["nxis_shopify_import:status"] = { mode: "status", imports: [], message: "This site has no imports from the last 7 days." };
      const err = await caught(() => cmdShopifyImportStart(ctx(), { ...quick, yes: true }));
      expect(err.reason).toBe("start_unconfirmed");
      expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
      expect(callsTo(fake, "nxis_shopify_import", "start")).toHaveLength(1);
    });
  });
});

// ── status ──────────────────────────────────────────────────────────────────

describe("shopify import status", () => {
  it("with no id, reads the import saved in jobs.json; --json, exit 0 while running", async () => {
    rememberJobs(ctx(), ORG, "site-1", { shopifyImport: { import_id: "imp-1", at: 0 } });
    fake.answers["nxis_shopify_import:status"] = record();
    await cmdShopifyImportStatus(ctx(), quick);
    expect(callsTo(fake, "nxis_shopify_import")).toEqual([
      { tool: "nxis_shopify_import", args: { mode: "status", import_id: "imp-1", site: "site-1" } },
    ]);
    expect(emitted()).toMatchInlineSnapshot(`
      {
        "cancel_requested": false,
        "collection_handles": [],
        "collection_ids": [],
        "collections_failed": null,
        "collections_succeeded": null,
        "collections_total": null,
        "created_at": null,
        "failed": 3,
        "failure_reason": null,
        "finished_at": null,
        "host": "127.0.0.1",
        "import_id": "imp-1",
        "message": "Importing 412 of 1,248 products · 3 failed",
        "name": null,
        "next": "nxis shopify import status --wait",
        "ok": true,
        "phase": "WRITING",
        "site": "site-1",
        "source": null,
        "started_at": "2026-12-03T19:14:05Z",
        "state": "RUNNING",
        "succeeded": 409,
        "total": 1248,
        "total_is_estimate": false,
      }
    `);
  });

  it("with no id and none saved, follows the site's newest import", async () => {
    fake.answers["nxis_shopify_import:status"] = (a) =>
      a["import_id"] === undefined
        ? { mode: "status", ...record({ import_id: "imp-b" }), imports: [record({ import_id: "imp-b" }), record({ import_id: "imp-a", started_at: undefined })] }
        : record({ import_id: a["import_id"] });
    await cmdShopifyImportStatus(ctx(), quick);
    expect(emitted()).toMatchObject({ import_id: "imp-b" });
  });

  it("with no import anywhere, stops with exit 2", async () => {
    fake.answers["nxis_shopify_import:status"] = { mode: "status", imports: [], message: "This site has no imports from the last 7 days." };
    const err = await caught(() => cmdShopifyImportStatus(ctx(), quick));
    expect(err.reason).toBe("no_import");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
  });

  it("COMPLETE with failures is exit 0, and points to the report", async () => {
    fake.answers["nxis_shopify_import:status"] = record({
      state: "COMPLETE",
      succeeded: 1245,
      failed: 3,
      finished_at: "2026-12-03T19:18:00Z",
      message: "Imported 1,245 of 1,248 products.",
    });
    await cmdShopifyImportStatus(ctx(false), { ...quick, importId: "imp-1" });
    const out = stdout.join("");
    expect(out).toContain("Imported 1,245 of 1,248 products.");
    expect(out).toContain("3 failed: nxis shopify import report imp-1");
  });

  it("FAILED is exit 1, with the server's message", async () => {
    fake.answers["nxis_shopify_import:status"] = record({
      state: "FAILED",
      reason: "SHOPIFY_ACCESS",
      message: "Shopify stopped sharing this store's products. Reconnect Shopify and try again.",
    });
    const err = await caught(() => cmdShopifyImportStatus(ctx(), { ...quick, importId: "imp-1" }));
    expect(err.reason).toBe("import_failed");
    expect(err.exitCode).toBe(ExitCode.ERROR);
    expect(err.message).toContain("Shopify stopped sharing this store's products. Reconnect Shopify and try again.");
    expect(err.toJSON()).toMatchObject({ ok: false, state: "FAILED", reason: "import_failed", failure_reason: "SHOPIFY_ACCESS", import_id: "imp-1" });
  });

  it("CANCELED is exit 1", async () => {
    fake.answers["nxis_shopify_import:status"] = record({ state: "CANCELED", message: "Import canceled. Products already imported are kept." });
    const err = await caught(() => cmdShopifyImportStatus(ctx(), { ...quick, importId: "imp-1" }));
    expect(err.reason).toBe("import_canceled");
    expect(err.exitCode).toBe(ExitCode.ERROR);
  });

  it("--wait polls until the import ends, printing each new line", async () => {
    const states = [
      record({ state: "QUEUED", message: "Starting up…" }),
      record({ message: "Importing 412 of 1,248 products · 3 failed" }),
      record({ message: "Importing 412 of 1,248 products · 3 failed" }),
      record({ state: "COMPLETE", succeeded: 1245, message: "Imported 1,245 of 1,248 products." }),
    ];
    fake.answers["nxis_shopify_import:status"] = () => states.shift() ?? record({ state: "COMPLETE" });
    await cmdShopifyImportStatus(ctx(false), { ...quick, importId: "imp-1", wait: true, intervalMs: 5 });
    expect(callsTo(fake, "nxis_shopify_import", "status")).toHaveLength(4);
    expect(stderr.join("")).toBe("Starting up…\nImporting 412 of 1,248 products · 3 failed\n");
    expect(stdout.join("")).toContain("Imported 1,245 of 1,248 products.");
  });

  it("an unknown id is exit 2", async () => {
    fake.answers["nxis_shopify_import:status"] = toolError("NOT_FOUND", "No import imp-x on this site.");
    const err = await caught(() => cmdShopifyImportStatus(ctx(), { ...quick, importId: "imp-x" }));
    expect(err.reason).toBe("import_not_found");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
  });
});

// ── list ────────────────────────────────────────────────────────────────────

describe("shopify import list", () => {
  it("--json lists the site's imports newest first", async () => {
    fake.answers["nxis_shopify_import:status"] = {
      imports: [
        record({ import_id: "imp-a", state: "COMPLETE", started_at: "2026-12-01T00:00:00Z", message: "Imported 10 of 10 products.", failed: 0, succeeded: 10, total: 10 }),
        record({ import_id: "imp-b", started_at: "2026-12-02T00:00:00Z" }),
      ],
    };
    await cmdShopifyImportList(ctx(), quick);
    const out = emitted();
    expect((out["imports"] as Array<{ import_id: string }>).map((i) => i.import_id)).toEqual(["imp-b", "imp-a"]);
    expect(out).toMatchInlineSnapshot(`
      {
        "host": "127.0.0.1",
        "imports": [
          {
            "cancel_requested": false,
            "collection_handles": [],
            "collection_ids": [],
            "collections_failed": null,
            "collections_succeeded": null,
            "collections_total": null,
            "created_at": null,
            "failed": 3,
            "failure_reason": null,
            "finished_at": null,
            "import_id": "imp-b",
            "message": "Importing 412 of 1,248 products · 3 failed",
            "name": null,
            "phase": "WRITING",
            "source": null,
            "started_at": "2026-12-02T00:00:00Z",
            "state": "RUNNING",
            "succeeded": 409,
            "total": 1248,
            "total_is_estimate": false,
          },
          {
            "cancel_requested": false,
            "collection_handles": [],
            "collection_ids": [],
            "collections_failed": null,
            "collections_succeeded": null,
            "collections_total": null,
            "created_at": null,
            "failed": 0,
            "failure_reason": null,
            "finished_at": null,
            "import_id": "imp-a",
            "message": "Imported 10 of 10 products.",
            "name": null,
            "phase": "WRITING",
            "source": null,
            "started_at": "2026-12-01T00:00:00Z",
            "state": "COMPLETE",
            "succeeded": 10,
            "total": 10,
            "total_is_estimate": false,
          },
        ],
        "ok": true,
        "site": "site-1",
      }
    `);
  });
});

// ── cancel ──────────────────────────────────────────────────────────────────

describe("shopify import cancel", () => {
  it("--json with --yes: cancels and reports the server's message", async () => {
    fake.answers["nxis_shopify_import:status"] = record();
    fake.answers["nxis_shopify_import:cancel"] = {
      mode: "cancel",
      ...record({ state: "CANCELED", finished_at: "2026-12-03T19:16:00Z", message: "Import canceled. Products already imported are kept." }),
    };
    await cmdShopifyImportCancel(ctx(), { ...quick, importId: "imp-1", yes: true });
    expect(callsTo(fake, "nxis_shopify_import", "cancel")).toEqual([
      { tool: "nxis_shopify_import", args: { mode: "cancel", site: "site-1", import_id: "imp-1" } },
    ]);
    expect(emitted()).toMatchInlineSnapshot(`
      {
        "cancel_requested": false,
        "canceled": true,
        "collection_handles": [],
        "collection_ids": [],
        "collections_failed": null,
        "collections_succeeded": null,
        "collections_total": null,
        "created_at": null,
        "failed": 3,
        "failure_reason": null,
        "finished_at": "2026-12-03T19:16:00Z",
        "host": "127.0.0.1",
        "import_id": "imp-1",
        "message": "Import canceled. Products already imported are kept.",
        "name": null,
        "next": "nxis shopify import report imp-1",
        "ok": true,
        "phase": "WRITING",
        "site": "site-1",
        "source": null,
        "started_at": "2026-12-03T19:14:05Z",
        "state": "CANCELED",
        "succeeded": 409,
        "total": 1248,
        "total_is_estimate": false,
      }
    `);
  });

  it("prints the server's message verbatim for a person", async () => {
    fake.answers["nxis_shopify_import:status"] = record();
    fake.answers["nxis_shopify_import:cancel"] = record({ state: "CANCELED", message: "Import canceled. Products already imported are kept." });
    await cmdShopifyImportCancel(ctx(false), { ...quick, importId: "imp-1", yes: true });
    expect(stdout.join("")).toBe("Import canceled. Products already imported are kept.\n");
  });

  it("without --yes and without a terminal, stops with exit 2 and cancels nothing", async () => {
    fake.answers["nxis_shopify_import:status"] = record();
    const err = await caught(() => cmdShopifyImportCancel(ctx(), { ...quick, importId: "imp-1", asker: nobody }));
    expect(err.reason).toBe("confirmation_required");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(callsTo(fake, "nxis_shopify_import", "cancel")).toEqual([]);
  });

  it("needs an id", async () => {
    const err = await caught(() => cmdShopifyImportCancel(ctx(), { ...quick, yes: true }));
    expect(err.reason).toBe("missing_import_id");
    expect(fake.calls).toEqual([]);
  });

  it("an import that already ended has nothing to cancel, exit 0", async () => {
    fake.answers["nxis_shopify_import:status"] = record({ state: "COMPLETE", failed: 0, message: "Imported 1,248 of 1,248 products." });
    await cmdShopifyImportCancel(ctx(), { ...quick, importId: "imp-1", yes: true });
    expect(callsTo(fake, "nxis_shopify_import", "cancel")).toEqual([]);
    expect(emitted()).toMatchObject({ ok: true, canceled: false, state: "COMPLETE" });
  });
});

// ── report ──────────────────────────────────────────────────────────────────

describe("shopify import report", () => {
  const failures = [
    { product_id: "p1", product_title: "Brass tap, \"classic\"", stage: "WRITE", error_message: "Missing price" },
    { product_id: "p2", product_title: "Copper elbow", product_url: "https://example.com/products/elbow" },
  ];
  const answer = (over: Record<string, unknown> = {}) => ({
    mode: "report",
    ...record({ state: "COMPLETE", succeeded: 1246, failed: 2, message: "Imported 1,246 of 1,248 products." }),
    failures,
    failures_total: 2,
    failures_shown: 2,
    csv_url: "https://example.com/report.csv",
    ...over,
  });

  it("--json lists the failed products", async () => {
    fake.answers["nxis_shopify_import:report"] = answer();
    await cmdShopifyImportReport(ctx(), { ...quick, importId: "imp-1" });
    expect(callsTo(fake, "nxis_shopify_import")[0]?.args).toEqual({ mode: "report", import_id: "imp-1", format: "json", site: "site-1" });
    expect(emitted()).toMatchInlineSnapshot(`
      {
        "csv_path": null,
        "csv_url": "https://example.com/report.csv",
        "failures": [
          {
            "error_message": "Missing price",
            "kind": null,
            "product_id": "p1",
            "product_title": "Brass tap, "classic"",
            "product_url": null,
            "stage": "WRITE",
          },
          {
            "error_message": null,
            "kind": null,
            "product_id": "p2",
            "product_title": "Copper elbow",
            "product_url": "https://example.com/products/elbow",
            "stage": null,
          },
        ],
        "failures_shown": 2,
        "failures_total": 2,
        "host": "127.0.0.1",
        "import_id": "imp-1",
        "message": "Imported 1,246 of 1,248 products.",
        "ok": true,
        "site": "site-1",
        "state": "COMPLETE",
        "truncated": false,
      }
    `);
  });

  it("--csv --out writes the server's CSV text to the file", async () => {
    fake.answers["nxis_shopify_import:report"] = answer({ csv: "product_id,error\np1,Missing price\n" });
    const file = join(dir, "report.csv");
    await cmdShopifyImportReport(ctx(), { ...quick, importId: "imp-1", csv: true, out: file });
    expect(callsTo(fake, "nxis_shopify_import")[0]?.args["format"]).toBe("csv");
    expect(readFileSync(file, "utf8")).toBe("product_id,error\np1,Missing price\n");
    expect(emitted()).toEqual({ ok: true, site: "site-1", host: "127.0.0.1", import_id: "imp-1", file, format: "csv", failures_total: 2 });
  });

  it("--csv without CSV text from the server builds one from the failures, quoted", async () => {
    fake.answers["nxis_shopify_import:report"] = answer();
    await cmdShopifyImportReport(ctx(false), { ...quick, importId: "imp-1", csv: true });
    expect(stdout.join("")).toBe(
      "product_id,product_title,product_url,stage,error_message\n" +
        'p1,"Brass tap, ""classic""",,WRITE,Missing price\n' +
        "p2,Copper elbow,https://example.com/products/elbow,,\n",
    );
  });

  it("--csv with --json needs --out", async () => {
    const err = await caught(() => cmdShopifyImportReport(ctx(), { ...quick, importId: "imp-1", csv: true }));
    expect(err.reason).toBe("missing_out");
    expect(fake.calls).toEqual([]);
  });
});

// ── collections as records ──────────────────────────────────────────────────

describe("collections imported as records", () => {
  it("plan prints the Scope with products and collections, and --json carries collections_total", async () => {
    fake.answers["nxis_shopify_import:plan"] = { ...PLAN, collections_total: 36 };
    await cmdShopifyImportPlan(ctx(false), quick);
    const out = stdout.join("");
    expect(out).toContain("Scope      1,248 products, 36 collections");
    expect(out).not.toContain("Products   ");
    stdout.length = 0;
    await cmdShopifyImportPlan(ctx(), quick);
    expect(emitted()).toMatchObject({ total: 1248, collections_total: 36 });
  });

  it("plan with an unknown product count still shows the collections", async () => {
    fake.answers["nxis_shopify_import:plan"] = { ...PLAN, total: undefined, estimated_seconds: undefined, collections_total: 1 };
    await cmdShopifyImportPlan(ctx(false), quick);
    expect(stdout.join("")).toContain("Scope      products unknown, 1 collection");
  });

  it("start asks about the collections too", async () => {
    fake.answers["nxis_shopify_import:plan"] = { ...PLAN, collections_total: 36 };
    fake.answers["nxis_shopify_import:start"] = { mode: "start", started: true, ...record({ state: "QUEUED" }) };
    const questions: string[] = [];
    const asker: Asker = {
      interactive: true,
      confirm: async (q) => {
        questions.push(q);
        return true;
      },
    };
    await cmdShopifyImportStart(ctx(), { ...quick, asker });
    expect(questions).toEqual([`Import 1,248 products and 36 collections from the connected Shopify store?`]);
  });

  it("status --json carries the three collection counts and the COLLECTIONS phase", async () => {
    fake.answers["nxis_shopify_import:status"] = record({
      phase: "COLLECTIONS",
      succeeded: 1245,
      collections_total: 36,
      collections_succeeded: 20,
      collections_failed: 1,
      message: "Imported 1,245 of 1,248 products · importing collections: 21 of 36",
    });
    await cmdShopifyImportStatus(ctx(), { ...quick, importId: "imp-1" });
    expect(emitted()).toMatchObject({
      phase: "COLLECTIONS",
      collections_total: 36,
      collections_succeeded: 20,
      collections_failed: 1,
      message: "Imported 1,245 of 1,248 products · importing collections: 21 of 36",
    });
  });

  it("without the server's message, words the collection step itself", async () => {
    fake.answers["nxis_shopify_import:status"] = record({
      phase: "COLLECTIONS",
      succeeded: 1245,
      collections_total: 36,
      collections_succeeded: 20,
      collections_failed: 1,
      message: undefined,
    });
    await cmdShopifyImportStatus(ctx(false), { ...quick, importId: "imp-1" });
    expect(stdout.join("")).toContain("Imported 1,245 of 1,248 products · importing collections: 21 of 36");
  });

  it("COMPLETE counts failed collections with failed products, and points to the report", async () => {
    fake.answers["nxis_shopify_import:status"] = record({
      state: "COMPLETE",
      succeeded: 1245,
      failed: 3,
      collections_total: 36,
      collections_succeeded: 35,
      collections_failed: 1,
      message: "Imported 1,245 of 1,248 products and 35 of 36 collections. 4 failed: download the report to see why.",
    });
    await cmdShopifyImportStatus(ctx(false), { ...quick, importId: "imp-1" });
    const out = stdout.join("");
    expect(out).toContain("Imported 1,245 of 1,248 products and 35 of 36 collections.");
    expect(out).toContain("4 failed: nxis shopify import report imp-1");
  });

  it("a failed collection alone still points to the report", async () => {
    fake.answers["nxis_shopify_import:status"] = record({
      state: "COMPLETE",
      succeeded: 1248,
      failed: 0,
      collections_total: 36,
      collections_succeeded: 35,
      collections_failed: 1,
    });
    await cmdShopifyImportStatus(ctx(), { ...quick, importId: "imp-1" });
    expect(emitted()).toMatchObject({ next: "nxis shopify import report imp-1", collections_failed: 1 });
  });

  describe("report with a Kind column", () => {
    const failures = [
      { kind: "PRODUCT", product_id: "p1", product_title: "Brass tap", stage: "WRITE", error_message: "Missing price" },
      {
        kind: "COLLECTION",
        product_id: "gid://shopify/Collection/7",
        product_title: "Summer sale",
        stage: "WRITE",
        error_message: "Refused",
      },
    ];
    const answer = {
      mode: "report",
      ...record({ state: "COMPLETE", succeeded: 1247, failed: 1, collections_total: 36, collections_failed: 1 }),
      failures,
      failures_total: 2,
      failures_shown: 2,
    };

    it("--json gives each failure its kind", async () => {
      fake.answers["nxis_shopify_import:report"] = answer;
      await cmdShopifyImportReport(ctx(), { ...quick, importId: "imp-1" });
      const out = emitted();
      expect((out["failures"] as { kind: string }[]).map((f) => f.kind)).toEqual(["PRODUCT", "COLLECTION"]);
    });

    it("prints the kind of each failure for a person", async () => {
      fake.answers["nxis_shopify_import:report"] = answer;
      await cmdShopifyImportReport(ctx(false), { ...quick, importId: "imp-1" });
      const out = stdout.join("");
      expect(out).toContain("2 failed in import imp-1:");
      expect(out).toMatch(/Product\s+Brass tap/);
      expect(out).toMatch(/Collection\s+Summer sale/);
    });

    it("--csv without CSV text from the server adds the kind as the last column", async () => {
      fake.answers["nxis_shopify_import:report"] = answer;
      await cmdShopifyImportReport(ctx(false), { ...quick, importId: "imp-1", csv: true });
      expect(stdout.join("")).toBe(
        "product_id,product_title,product_url,stage,error_message,kind\n" +
          "p1,Brass tap,,WRITE,Missing price,PRODUCT\n" +
          "gid://shopify/Collection/7,Summer sale,,WRITE,Refused,COLLECTION\n",
      );
    });
  });
});

// ── errors the user acts on ─────────────────────────────────────────────────

describe("service errors", () => {
  it("a store whose public product list can't be read is exit 2, storefront_unavailable, in the server's words", async () => {
    const words =
      "We couldn't read your store's public product list. If your store is password protected or headless, install the NxisAI app in Shopify instead.";
    fake.answers["nxis_shopify_import:plan"] = toolError("FAILED_PRECONDITION", words);
    const err = await caught(() => cmdShopifyImportPlan(ctx(), quick));
    expect(err.reason).toBe("storefront_unavailable");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.message).toBe(words);
  });

  it("a refused caller is exit 3", async () => {
    fake.answers["nxis_shopify_import:status"] = toolError("PERMISSION_DENIED", "This key can't manage imports for this site.");
    const err = await caught(() => cmdShopifyImportStatus(ctx(), { ...quick, importId: "imp-1" }));
    expect(err.reason).toBe("forbidden");
    expect(err.exitCode).toBe(ExitCode.NOT_AUTHORIZED);
  });
});

// ── helpers and dispatch ────────────────────────────────────────────────────

describe("the time estimate", () => {
  it("reads as the dashboard words it", () => {
    expect(aboutTime(240)).toBe("about 4 minutes");
    expect(aboutTime(30)).toBe("under a minute");
    expect(aboutTime(70)).toBe("about a minute");
    expect(aboutTime(7200)).toBe("about 2 hours");
    expect(aboutTime(0)).toBe("unknown");
    expect(aboutTime(null)).toBe("unknown");
  });
});

describe("nxis shopify dispatch", () => {
  it("refuses an unknown subcommand", async () => {
    const err = await caught(() => shopify(ctx(), ["import", "frobnicate"], parseArgs([]).flags));
    expect(err.reason).toBe("unknown_command");
  });

  it("refuses an empty --collections", async () => {
    const err = await caught(() => shopify(ctx(), ...splitArgs("import plan --collections ,")));
    expect(err.reason).toBe("invalid_input");
    expect(fake.calls).toEqual([]);
  });
});
