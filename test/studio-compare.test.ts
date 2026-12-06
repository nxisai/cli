/**
 * Compare (Studio Phase 3): unsaved agent settings tested in a session or a set run only, the same
 * question asked of the live agents and the draft side by side, and saving exactly what was
 * compared, from the terminal and through `nxis mcp serve`.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../src/args.js";
import { checkFlags } from "../src/command-flags.js";
import { runStudio, STUDIO_POLL } from "../src/commands/studio.js";
import { CliError } from "../src/errors.js";
import type { Asker } from "../src/prompt.js";
import { capture, cleanFake, fake, resetFake, startFake, stopFake, type Emitted } from "./support/fake-endpoints.js";
import { resetStudio, SITE, studio, TOKEN_MARK } from "./support/fake-studio.js";
import { body, guidedServe, type GuidedSession } from "./support/guided.js";

const CONFIG = { page: { enabled: true, replies: { greeting: "Hi there" } }, policy: "{}" };

function asker(answer: boolean, interactive = true): Asker & { asked: string[] } {
  const asked: string[] = [];
  return { interactive, asked, confirm: async (q) => (asked.push(q), answer) };
}

async function run(argv: string[], opts: { ask?: Asker; json?: boolean } = {}): Promise<Emitted> {
  const { positional, flags } = parseArgs(["studio", ...argv]);
  checkFlags(positional, flags);
  const { ctx, out } = capture({ siteOverride: SITE });
  if (opts.json === false) ctx.io = { ...ctx.io, json: false };
  await runStudio(ctx, positional.slice(1), flags, opts.ask ?? asker(false, false));
  expect(JSON.stringify(out)).not.toContain(TOKEN_MARK);
  return out;
}

async function fails(argv: string[], reason: string, opts: { ask?: Asker } = {}): Promise<CliError> {
  const err = await run(argv, opts).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CliError);
  expect((err as CliError).reason).toBe(reason);
  return err as CliError;
}

const sitesCalls = (method: string, part: string) => fake.sitesCalls.filter((c) => c.method === method && c.url.includes(part));

let dir = "";
let draftFile = "";
let s: GuidedSession | null = null;
beforeAll(startFake);
afterAll(stopFake);
beforeEach(() => {
  resetFake();
  process.env.NXIS_TOKEN = "header.payload.sig";
  resetStudio();
  STUDIO_POLL.askMs = 1;
  STUDIO_POLL.runMs = 1;
  dir = mkdtempSync(join(tmpdir(), "nxis-compare-"));
  draftFile = join(dir, "draft.json");
  writeFileSync(draftFile, JSON.stringify({ agent_config: CONFIG, base_version: 7 }));
});
afterEach(async () => {
  await s?.close();
  s = null;
  cleanFake();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("studio start --draft", () => {
  it("seals the draft into the session and shows its digest and what changed", async () => {
    const out = await run(["start", "--draft", draftFile], { json: false });
    expect(sitesCalls("POST", "/studioSessions")[0]?.body).toEqual({ draft: { agentConfig: CONFIG, baseVersion: "7" } });
    expect(out.json["draft"]).toEqual({ sealed: true, digest: studio.digest, base_version: 7, changed: ["replies", "guardrails"] });
    expect(out.text).toContain("unsaved changes to replies, guardrails, from version 7");
  });

  it("sends the draft again when it renews the session", async () => {
    studio.ttlMs = 30_000;
    await run(["start", "--draft", draftFile]);
    await run(["ask", "Hi"]);
    const renewal = sitesCalls("POST", "/studioSessions")[1]?.body as Record<string, unknown>;
    expect(renewal).toMatchObject({ sessionId: "sess-1", draft: { agentConfig: CONFIG, baseVersion: "7" } });
  });

  it("takes the stored version as the base when the file names none, and says so", async () => {
    writeFileSync(draftFile, JSON.stringify(CONFIG));
    const out = await run(["start", "--draft", draftFile]);
    expect(out.notes.join("\n")).toContain("compared with the stored settings, version 7");
    expect((sitesCalls("POST", "/studioSessions")[0]?.body as Record<string, unknown>)["draft"]).toEqual({ agentConfig: CONFIG, baseVersion: "7" });
  });

  it("says the draft is out of date when the settings moved on", async () => {
    studio.version = 8;
    const err = await fails(["start", "--draft", draftFile], "draft_out_of_date");
    expect(err.exitCode).toBe(2);
  });

  it("refuses a file that isn't JSON", async () => {
    writeFileSync(draftFile, "{nope");
    await fails(["start", "--draft", draftFile], "invalid_draft");
    expect(fake.sitesCalls).toHaveLength(0);
  });
});

describe("studio compare", () => {
  it("asks the live agents and the draft the same question in two sessions, and marks the differences", async () => {
    const out = await run(["compare", "--draft", draftFile, "--agent", "page", "When is jazz night?"]);
    const starts = sitesCalls("POST", "/studioSessions").map((c) => c.body as Record<string, unknown>);
    expect(starts).toHaveLength(2);
    expect(starts.filter((b) => b["draft"])).toHaveLength(1);
    expect(starts.every((b) => b["startingAgent"] === "page")).toBe(true);
    expect(fake.edgeCalls.filter((c) => c.method === "POST").map((c) => (c.body as Record<string, unknown>)["text"])).toEqual([
      "When is jazz night?",
      "When is jazz night?",
    ]);
    expect(out.json).toMatchObject({
      ok: true,
      question: "When is jazz night?",
      live: { answer: "Jazz night is on Friday at 8 pm." },
      draft: { answer: "Jazz night is on Friday at 8 pm. Tickets are $15.", seal: { digest: studio.digest } },
      differences: ["answer", "handoffs"],
      save_with: { digest: studio.digest, base_version: 7 },
    });
  });

  it("prints both sides next to each other for a person", async () => {
    const out = await run(["compare", "--draft", draftFile, "When is jazz night?"], { json: false });
    expect(out.text).toMatch(/Live agent\s+\|\s+Unsaved changes/);
    expect(out.text).toContain("Answer (differs)");
    expect(out.text).toContain("Different: answer, handoffs.");
    expect(out.text).toContain(`--digest ${studio.digest} --base-version 7`);
  });

  it("needs the draft", async () => {
    await fails(["compare", "Hi"], "missing_draft_file");
  });
});

describe("studio run --draft", () => {
  it("estimates and runs the set against the draft", async () => {
    const out = await run(["run", "set-1", "--draft", draftFile, "--yes"]);
    expect(sitesCalls("POST", ":estimate")[0]?.body).toEqual({ draft: { agentConfig: CONFIG, baseVersion: "7" } });
    expect(sitesCalls("POST", ":run")[0]?.body).toEqual({ estimateToken: "est-1", draft: { agentConfig: CONFIG, baseVersion: "7" } });
    expect(out.json).toMatchObject({ ok: true, run: { draft: true, state: "passed" } });
  });

  it("says the run is against unsaved changes in the question", async () => {
    const err = await fails(["run", "set-1", "--draft", draftFile], "confirmation_required");
    expect(err.message).toContain('Run the test set "Booking basics" against your unsaved changes');
  });
});

describe("studio save-draft", () => {
  it("asks, then saves the compared settings with their version and digest", async () => {
    const yes = asker(true);
    const out = await run(["save-draft", draftFile, "--digest", studio.digest], { ask: yes });
    expect(yes.asked).toEqual(["Save them?"]);
    const save = studio.saves[0];
    expect(save?.url).toContain("expectedVersion=7");
    expect(save?.url).toContain(`studioDraftDigest=${encodeURIComponent(studio.digest)}`);
    expect(save?.body).toMatchObject({ ...CONFIG, name: `organizations/org-test/sites/${SITE}/agentConfig` });
    expect(out.json).toEqual({ ok: true, saved: true, version: 8, digest: studio.digest });
  });

  it("stops with confirmation_required without a terminal, until --yes", async () => {
    await fails(["save-draft", draftFile, "--digest", studio.digest], "confirmation_required");
    expect(studio.saves).toHaveLength(0);
    await run(["save-draft", draftFile, "--digest", studio.digest, "--yes"]);
    expect(studio.saves).toHaveLength(1);
  });

  it("refuses settings that aren't the ones compared", async () => {
    const err = await fails(["save-draft", draftFile, "--digest", `sha256:${"cd".repeat(32)}`, "--yes"], "studio_draft_changed");
    expect(err.message).toContain("aren't the ones that were compared, so nothing was saved");
  });

  it("refuses when the settings were changed since, with --base-version overriding the file", async () => {
    await fails(["save-draft", draftFile, "--digest", studio.digest, "--base-version", "6", "--yes"], "version_conflict");
  });

  it.each([
    [["save-draft", "x.json"], "missing_digest"],
    [["save-draft", "x.json", "--digest", "abc"], "invalid_digest"],
    [["save-draft"], "missing_draft_file"],
  ])("refuses %j before anything is sent", async (argv, reason) => {
    const args = argv.map((a) => (a === "x.json" ? draftFile : a));
    await fails(args, reason);
    expect(studio.saves).toHaveLength(0);
  });
});

describe("the Compare tools", () => {
  const draft = { agent_config: CONFIG, base_version: 7 };

  it("nxis_studio_start takes a draft and returns its seal, never a token", async () => {
    s = await guidedServe(null);
    const result = await s.call("nxis_studio_start", { site: SITE, draft });
    expect(JSON.stringify(result)).not.toContain(TOKEN_MARK);
    expect(result.structuredContent).toMatchObject({ session_id: "sess-1", draft: { digest: studio.digest } });
  });

  it("nxis_studio_compare returns both sides and the differences", async () => {
    s = await guidedServe(null);
    const result = await s.call("nxis_studio_compare", { site: SITE, question: "When is jazz night?", draft });
    expect(JSON.stringify(result)).not.toContain(TOKEN_MARK);
    expect(result.structuredContent).toMatchObject({ differences: ["answer", "handoffs"], save_with: { digest: studio.digest, base_version: 7 } });
  });

  it("nxis_studio_run_set runs against a draft after the estimate is agreed", async () => {
    s = await guidedServe(() => ({ action: "accept", content: { confirm: true } }));
    const result = await s.call("nxis_studio_run_set", { site: SITE, set: "set-1", draft });
    expect(s.asked[0]?.message).toContain("against your unsaved changes");
    expect(result.structuredContent).toMatchObject({ run: { draft: true } });
  });

  it("nxis_studio_save_draft asks first, and is refused when the client can't ask", async () => {
    s = await guidedServe(null);
    const refusedCall = await s.call("nxis_studio_save_draft", { site: SITE, draft, digest: studio.digest });
    expect(body(refusedCall)).toMatchObject({ reason: "confirmation_unavailable" });
    expect(studio.saves).toHaveLength(0);
    await s.close();

    s = await guidedServe(() => ({ action: "accept", content: { confirm: true } }));
    const saved = await s.call("nxis_studio_save_draft", { site: SITE, draft, digest: studio.digest });
    expect(s.asked[0]?.message).toContain("They replace version 7");
    expect(saved.structuredContent).toMatchObject({ ok: true, saved: true, version: 8 });
  });

  it("nxis_studio_save_draft does nothing when the person declines", async () => {
    s = await guidedServe(() => ({ action: "decline" }));
    const result = await s.call("nxis_studio_save_draft", { site: SITE, draft, digest: studio.digest });
    expect(body(result)).toMatchObject({ reason: "declined_by_user" });
    expect(String(body(result)["error"])).toContain("Nothing was saved.");
    expect(studio.saves).toHaveLength(0);
  });
});
