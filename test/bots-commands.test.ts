/**
 * `nxis bots check` and `nxis bots allowlist`, against an in-process provisioning endpoint: the
 * `--json` output is the tool's result, exactly, and the text lays out the same facts.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkLines, cmdBotsAllowlist, cmdBotsCheck, statusLabel } from "../src/commands/bots.js";
import { endpointKey, resolveConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { saveProvisioningKey } from "../src/credentials.js";
import { CliError, ExitCode } from "../src/errors.js";
import { createIo } from "../src/output.js";
import { callsTo, KEY, ORG, startFake, type Fake } from "./support/fake-provisioning.js";

let fake: Fake;
let dir: string;
const savedEnv = { ...process.env };
let stdout: string[];

const CHECK = {
  site: "site-1",
  cloudflare: true,
  blocked: true,
  tools: [
    {
      name: "NxisAI-Autofill",
      status: "blocked_challenge",
      checked_at: "2026-12-03T10:00:00Z",
      http_status: 403,
      cloudflare: true,
      last_blocked_at: "2026-12-03T10:00:00Z",
      verified: false,
      does: "fills in your business details",
    },
    { name: "NxisAI-Audit", status: "ok", checked_at: "2026-12-02T10:00:00Z", http_status: 200, cloudflare: true, verified: true, does: "checks how agents see your site" },
    { name: "NxisAI-Sitemap", status: "ok", checked_at: "2026-12-01T10:00:00Z", http_status: 200, cloudflare: true, verified: true, does: "builds your sitemap" },
  ],
  message: "Cloudflare is blocking NxisAI's tools on your site. Here's what to allow on your plan.",
  next: "Read what to allow on the site's Cloudflare plan with nxis_bot_allowlist (in a terminal: nxis bots allowlist --plan free|pro|business|enterprise).",
};

const FREE = {
  plan: "free",
  title: "Free",
  steps: [
    "In Cloudflare, open Security, then Bots.",
    "Leave Bot Fight Mode as it is: NxisAI-Audit and NxisAI-Sitemap are verified by Cloudflare.",
    "Turn Bot Fight Mode off only if a check still fails after NxisAI's tools next visit your site. On the Free plan it can't make an exception for one bot.",
    "Leave AI Crawler and Agent access at Allow.",
  ],
  rule: { action: "skip", expression: '(cf.client.bot and http.user_agent contains "NxisAI-")', note: "Optional." },
  note: "Cloudflare doesn't verify NxisAI-Autofill yet, so settings for verified bots don't cover it until it does. NxisAI-Audit and NxisAI-Sitemap are verified.",
  tools: [{ name: "NxisAI-Autofill", does: "fills in your business details", user_agent: "NxisAI-Autofill/1.0 (+https://nxis.ai/bot)", verified: false }],
  details_url: "https://nxis.ai/bot",
};

beforeAll(async () => {
  fake = await startFake();
});

afterAll(async () => {
  await fake.close();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nxis-bots-"));
  process.env.XDG_CONFIG_HOME = dir;
  process.env.NXIS_NO_KEYCHAIN = "1";
  process.env.NO_COLOR = "1";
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
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  process.env = { ...savedEnv };
});

function ctx(json = true): Ctx {
  return { config: resolveConfig({ api: fake.base }), io: createIo(json), orgOverride: ORG, siteOverride: "site-1" };
}

describe("bots check", () => {
  it("--json is the tool's result, exactly", async () => {
    fake.answers["nxis_bot_check"] = CHECK;
    await cmdBotsCheck(ctx());
    expect(callsTo(fake, "nxis_bot_check")).toEqual([{ tool: "nxis_bot_check", args: { site: "site-1" } }]);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0] as string)).toEqual(CHECK);
  });

  it("the text names the blocked tool as the mock does, and points to the allowlist", async () => {
    fake.answers["nxis_bot_check"] = CHECK;
    await cmdBotsCheck(ctx(false));
    const text = stdout.join("");
    expect(text).toContain("Cloudflare is in front of your site.");
    expect(text).toMatch(/NxisAI-Autofill\s+blocked \(challenge\)\s+since Dec 3/);
    expect(text).toMatch(/NxisAI-Audit\s+ok/);
    expect(text).toContain("Run: nxis bots allowlist --plan free|pro|business|enterprise");
  });

  it("labels each status", () => {
    expect(["ok", "blocked_challenge", "blocked_other", "unknown"].map(statusLabel)).toEqual([
      "ok",
      "blocked (challenge)",
      "blocked",
      "not seen in the last 30 days",
    ]);
    expect(checkLines({ tools: [{ name: "NxisAI-Audit", status: "unknown" }] }).join("\n")).not.toContain("Run:");
  });
});

describe("bots allowlist", () => {
  it("--plan free sends the plan, and --json is the tool's result", async () => {
    fake.answers["nxis_bot_allowlist"] = FREE;
    await cmdBotsAllowlist(ctx(), { plan: "Free" });
    expect(callsTo(fake, "nxis_bot_allowlist")).toEqual([{ tool: "nxis_bot_allowlist", args: { plan: "free" } }]);
    expect(JSON.parse(stdout[0] as string)).toEqual(FREE);
  });

  it("the text numbers the steps and shows the optional rule", async () => {
    fake.answers["nxis_bot_allowlist"] = FREE;
    await cmdBotsAllowlist(ctx(false), { plan: "free" });
    const text = stdout.join("");
    expect(text).toContain("1. In Cloudflare, open Security, then Bots.");
    expect(text).toContain("3. Turn Bot Fight Mode off only if a check still fails");
    expect(text).toContain('Optional: a custom rule with the action Skip:\n   (cf.client.bot and http.user_agent contains "NxisAI-")');
    expect(text).toContain("Note: Cloudflare doesn't verify NxisAI-Autofill yet");
  });

  it("without --plan, sends no plan", async () => {
    fake.answers["nxis_bot_allowlist"] = { plans: [FREE], tools: FREE.tools, details_url: FREE.details_url };
    await cmdBotsAllowlist(ctx());
    expect(callsTo(fake, "nxis_bot_allowlist")).toEqual([{ tool: "nxis_bot_allowlist", args: {} }]);
  });

  it("an unknown plan is invalid_input, exit 1, before anything is sent", async () => {
    let err: unknown;
    try {
      await cmdBotsAllowlist(ctx(), { plan: "gold" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).reason).toBe("invalid_input");
    expect((err as CliError).exitCode).toBe(ExitCode.ERROR);
    expect(fake.calls).toEqual([]);
  });
});
