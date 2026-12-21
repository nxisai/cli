#!/usr/bin/env node
/**
 * Measures what each MCP toolset costs, and holds the default to its budget.
 *
 * @remarks
 * An MCP client sends the `tools/list` result (every listed tool's name, description, input schema
 * and annotations) to the model on every turn. This builds the server from `dist/` for each
 * toolset, lists its tools over an in-memory transport exactly as a client would, and prints the
 * characters of that list, with a token estimate (3.2 to 4 characters a token; not counted with a
 * tokenizer). The server's instructions are printed too, for the default and for `all`.
 *
 * It exits 1 when the default toolsets' list is more than {@link TOLERANCE} over the budget in
 * `scripts/toolset-budget.json`. To accept a larger default, update the budget in the same change
 * and say why. `--write` records the current size as the budget.
 *
 * @example
 * ```sh
 * npm run build
 * node scripts/toolset-budget.mjs          # print, and check the default
 * node scripts/toolset-budget.mjs --write  # record the default's size as the budget
 * ```
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BUDGET_FILE = resolve(root, "scripts/toolset-budget.json");

/** How far over its budget the default may grow before the check fails. */
export const TOLERANCE = 0.2;

/**
 * @param {number} chars - The size of a list.
 * @returns {string} Its token estimate, as a range.
 */
export function tokens(chars) {
  const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));
  return `${k(Math.round(chars / 4))}–${k(Math.round(chars / 3.2))}`;
}

/**
 * @param {number} chars - The default's size now.
 * @param {number} budget - Its recorded budget.
 * @returns {{ ok: boolean, limit: number, growth: number }} Whether it is within the tolerance.
 */
export function checkBudget(chars, budget) {
  const limit = Math.floor(budget * (1 + TOLERANCE));
  return { ok: chars <= limit, limit, growth: chars / budget - 1 };
}

/**
 * Lists the tools of each toolset through the built server.
 *
 * @returns {Promise<Array<{ name: string, sets: string[], tools: number, chars: number, instructions: number }>>}
 */
export async function measure() {
  const dist = (path) => import(pathToFileURL(resolve(root, "dist", path)).href);
  const { createServeServer, ProvisioningConnection } = await dist("commands/mcp-serve.js");
  const { TOOLSET_NAMES, DEFAULT_TOOLSETS } = await dist("tools/toolsets.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  const list = async (sets) => {
    // Nothing runs a tool here, so the context is never read.
    const ctx = /** @type {any} */ ({});
    const server = createServeServer(ctx, new ProvisioningConnection(ctx), { toolsets: sets });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "toolset-budget", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    const instructions = client.getInstructions() ?? "";
    await client.close();
    await server.close();
    return { tools: tools.length, chars: JSON.stringify(tools).length, instructions: instructions.length };
  };

  const rows = [];
  for (const set of TOOLSET_NAMES) rows.push({ name: set, sets: [set], ...(await list([set])) });
  rows.push({ name: `default (${DEFAULT_TOOLSETS.join(",")})`, sets: [...DEFAULT_TOOLSETS], ...(await list(DEFAULT_TOOLSETS)) });
  rows.push({ name: "all", sets: [...TOOLSET_NAMES], ...(await list(TOOLSET_NAMES)) });
  return rows;
}

async function main() {
  const rows = await measure();
  const all = rows.at(-1);
  const def = rows.at(-2);
  const pad = (s, n) => String(s).padEnd(n);
  const padL = (s, n) => String(s).padStart(n);
  console.log(`${pad("toolset", 30)}${padL("tools", 6)}${padL("chars", 9)}  ${pad("≈ tokens", 14)}${padL("of all", 7)}`);
  for (const row of rows) {
    const share = `${Math.round((row.chars / all.chars) * 100)}%`;
    console.log(`${pad(row.name, 30)}${padL(row.tools, 6)}${padL(row.chars, 9)}  ${pad(tokens(row.chars), 14)}${padL(share, 7)}`);
  }
  console.log(`\nInstructions: ${def.instructions} characters with the default, ${all.instructions} with all.`);

  if (process.argv.includes("--write")) {
    const budget = { about: "The default toolsets' tools/list size in characters. See scripts/toolset-budget.mjs.", default: def.chars };
    writeFileSync(BUDGET_FILE, `${JSON.stringify(budget, null, 2)}\n`);
    console.log(`Recorded a budget of ${def.chars} characters.`);
    return;
  }
  const { default: budget } = JSON.parse(readFileSync(BUDGET_FILE, "utf8"));
  const check = checkBudget(def.chars, budget);
  const growth = `${check.growth >= 0 ? "+" : ""}${(check.growth * 100).toFixed(1)}%`;
  if (!check.ok) {
    console.error(
      `\nThe default toolsets list ${def.chars} characters, ${growth} over the budget of ${budget} (limit ${check.limit}). ` +
        "Trim the descriptions or schemas, move a tool out of the default, or update scripts/toolset-budget.json " +
        "(node scripts/toolset-budget.mjs --write) and say why in the pull request.",
    );
    process.exit(1);
  }
  console.log(`Default: ${def.chars} characters, ${growth} against the budget of ${budget} (limit ${check.limit}).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
