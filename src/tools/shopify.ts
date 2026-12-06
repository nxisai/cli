/**
 * The Shopify import tools on the organization's provisioning endpoint.
 *
 * @remarks
 * An import runs in the background, outside any request: `start` answers at once, and the import
 * carries on whether or not anyone polls it. So the rules are the ones `nxis_bulk_autofill`
 * follows: `plan` first, `start` once, then `status`. After a `start` whose answer was lost, call
 * `status` with no `import_id` to find the import it began, never `start` again.
 *
 * Each import's `message` is the sentence to show the owner, the same words the dashboard shows.
 *
 * Each mode answers with the import's fields at the top level. A `start` while an import is open
 * is not an error: it answers `started: false` with the open import's fields.
 *
 * A failure is a tool error whose text is a JSON object with `mode`, `message`, `next` and a
 * `code`, the service's status name: `FAILED_PRECONDITION` where background imports aren't on
 * yet, `RESOURCE_EXHAUSTED` for the daily limit, `NOT_FOUND` for an import id the site doesn't
 * have, `UNAVAILABLE` or `DEADLINE_EXCEEDED` when the service didn't answer in time (for `start`,
 * whether it started is then unknown), and `NOT_CONNECTED` for a site with no store connected.
 */

import { z } from "zod";
import { defineTool } from "./define.js";

/** The `site` argument, as every site-scoped provisioning tool declares it. */
const site = z.string().describe("Site id. Required on the provisioning endpoint, rejected elsewhere.").optional();

/** Fields a result may carry beyond the ones typed here. */
type Open = Record<string, unknown>;

/** The states an import moves through. `QUEUED` and `RUNNING` are open; one site has one open import at most. */
export const IMPORT_STATES = ["QUEUED", "RUNNING", "COMPLETE", "FAILED", "CANCELED"] as const;

/** One of {@link IMPORT_STATES}. */
export type ImportState = (typeof IMPORT_STATES)[number];

/** One collection in the store. */
export interface ShopifyCollection extends Open {
  id?: string;
  title?: string;
  handle?: string;
  products_count?: number;
}

/** One import, as the tools report it. Every field may be absent. */
export interface ShopifyImport extends Open {
  /** `organizations/{o}/sites/{s}/shopify/imports/{id}` */
  name?: string;
  /** Also the id `report` takes. */
  import_id?: string;
  state?: ImportState | string;
  /** `READING`, `WRITING`, `WAITING_FOR_SHOPIFY` or `COLLECTIONS` while it runs. */
  phase?: string;
  /** `ADMIN_API` or `SITE_URL`. */
  source?: string;
  /** Absent while unknown. */
  total?: number;
  total_is_estimate?: boolean;
  succeeded?: number;
  failed?: number;
  created_at?: string;
  started_at?: string;
  finished_at?: string;
  /** Why it failed, e.g. `STOREFRONT_UNAVAILABLE`. */
  reason?: string;
  /** The sentence to show the owner. */
  message?: string;
  cancel_requested?: boolean;
  collection_ids?: string[];
  collection_handles?: string[];
  /** The collections the import writes as records, once it has counted them. Absent when it writes none. */
  collections_total?: number;
  collections_succeeded?: number;
  collections_failed?: number;
}

/** `nxis_shopify_collections`. */
export interface ShopifyCollectionsResult extends Open {
  /** The store's domain, when the server names it. */
  store?: string;
  collections?: ShopifyCollection[];
  count?: number;
  message?: string;
}

export const shopifyCollections = defineTool<ShopifyCollectionsResult>()({
  name: "nxis_shopify_collections",
  description:
    "List the connected Shopify store's collections, with their ids, handles and product counts. " +
    "Pass ids as collection_ids, or handles as collection_handles, to nxis_shopify_import to import only " +
    "those collections. Changes nothing.",
  input: z.strictObject({ site }),
  surface: "provisioning",
  takesSite: true,
  readOnly: true,
  hints: { openWorld: true },
});

/** One product an import could not bring in. */
export interface ShopifyImportEntry extends Open {
  product_id?: string;
  product_title?: string;
  product_url?: string;
  status?: string;
  stage?: string;
  error_message?: string;
  /** `PRODUCT` or `COLLECTION`; absent for an import that writes no collections. */
  kind?: string;
}

/** `nxis_shopify_import`: the import's fields at the top level, and what the mode adds. */
export interface ShopifyImportResult extends ShopifyImport {
  mode?: string;
  /** The store's domain, when the server names it. */
  store?: string;
  /** `plan`: the collections in scope. */
  collections?: ShopifyCollection[];
  /** `plan`: about how long an import of this size takes; absent when the total is unknown. */
  estimated_seconds?: number;
  /** `plan`: the site's open import, when there is one. */
  open_import?: ShopifyImport;
  /** `start`: whether this call began a new import. False when one was already open. */
  started?: boolean;
  /** Older answers nest the import here instead of at the top level. */
  import?: ShopifyImport;
  /** `status` with no `import_id`: the site's latest imports, newest first. */
  imports?: ShopifyImport[];
  /** `report`: the failed products, at most 100. */
  failures?: ShopifyImportEntry[];
  /** `report`: how many products failed in all. */
  failures_total?: number;
  /** `report`: how many are in `failures`. */
  failures_shown?: number;
  truncated?: boolean;
  /** `report` with `format` csv: the whole report as CSV. */
  csv?: string;
  /** `report`: where the full CSV can be downloaded; `csv_path` is the same route without a host. */
  csv_url?: string;
  csv_path?: string;
  note?: string;
  /** What to call next, for an agent. */
  next?: string;
}

/** The modes that change nothing. */
const READ_MODES: ReadonlySet<string> = new Set(["plan", "status", "report"]);

export const shopifyImport = defineTool<ShopifyImportResult>()({
  name: "nxis_shopify_import",
  description:
    "Import the connected Shopify store's products as structured data, in the background. " +
    "`plan` counts the products in scope and estimates the time, changing nothing: use it to get consent. " +
    "`start` starts one import and answers at once with its import_id; the import keeps running on its own. " +
    "If a `start` answer is lost or times out, call `status` with no import_id (it lists the latest imports) " +
    "and never call `start` again: only one import runs per site. " +
    "`status` reports one import, or the latest ones when import_id is omitted, and is always safe to call again. " +
    "`cancel` stops an open import; products already imported are kept. " +
    "`report` lists up to 100 failed products with the reason, plus a link to the full CSV. " +
    "Show the user the `message` field as it is, and follow `next`. " +
    "Use nxis_shopify_collections to choose collections.",
  input: z.strictObject({
    mode: z
      .enum(["plan", "start", "status", "cancel", "report"])
      .describe(
        "plan = count and estimate, changing nothing. start = start the import. status = one import, or the " +
          "latest ones when import_id is omitted. cancel = stop an open import. report = the failed products.",
      ),
    import_id: z
      .string()
      .describe(
        "The import, for status, cancel and report. Omit it with status to list the latest imports, " +
          "e.g. after a lost start answer.",
      )
      .optional(),
    collection_ids: z
      .array(z.string())
      .describe("Import only these collections, by id (from nxis_shopify_collections). Omit for all products.")
      .optional(),
    collection_handles: z
      .array(z.string())
      .describe("Import only these collections, by handle, for a store connected by its address. Omit for all products.")
      .optional(),
    product_type: z
      .enum(["PRODUCT", "PRODUCT_GROUP"])
      .describe("start only: PRODUCT (default) or PRODUCT_GROUP, for products with variants.")
      .optional(),
    currency: z
      .string()
      .describe("start only, for a store connected by its address: the price currency, e.g. USD.")
      .optional(),
    format: z
      .enum(["json", "csv"])
      .describe("report only: json (default) or csv, which also returns every entry of the report as CSV text in `csv`.")
      .optional(),
    site,
  }),
  surface: "provisioning",
  takesSite: true,
  readOnly: (input) => READ_MODES.has(input.mode),
  // An import writes each product's structured data, replacing what an earlier import wrote.
  hints: { destructive: true, idempotent: false, openWorld: true },
});

/** The Shopify tools, in the order they are used. */
export const SHOPIFY_TOOLS = [shopifyCollections, shopifyImport] as const;
