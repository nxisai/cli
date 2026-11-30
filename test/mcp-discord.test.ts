/**
 * The Discord handoff tools of `nxis mcp serve`: status, connect (the install link put to the user
 * over elicitation, then the channel as a choice), test and disconnect, with the server's
 * confirmations, against an in-process sites service.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ElicitRequest } from "@modelcontextprotocol/sdk/types.js";
import { DISCORD_TOOLS, TOOLS } from "../src/tools/index.js";
import { cleanFake, fake, ORG, resetFake, startFake, stopFake, type AuthSeen } from "./support/fake-endpoints.js";
import { body, expectNoSecrets, guidedServe, type GuidedSession } from "./support/guided.js";

const SITE = "site-1";
const BASE = `/v1/organizations/${ORG}/sites/${SITE}/discordHandoff`;
const GUILD = "112233445566778899";
const SUPPORT = "998877665544332211";
const INSTALL = "https://discord.com/oauth2/authorize?client_id=1&scope=bot&state=abc";

type Json = Record<string, unknown>;
let stored: Json;
let started: boolean;
let sent: AuthSeen[];

const connected = (): Json => ({
  state: "DISCORD_CONNECTED",
  guildId: GUILD,
  guildName: "Acme Support",
  channelId: SUPPORT,
  channelName: "support",
  label: "Acme team",
  shareTranscript: false,
  connectTime: "2026-11-10T09:00:00Z",
});

function service(req: AuthSeen): { status: number; body?: unknown } {
  const [path = ""] = req.url.split("?");
  if (!path.startsWith(BASE)) return { status: 404 };
  const suffix = path.slice(BASE.length);
  if (req.method !== "GET") sent.push(req);
  if (suffix === "" && req.method === "GET") {
    // The owner adds the bot as soon as the link is out: the first read after the start sees it.
    if (started && stored["state"] === "DISCORD_NOT_CONNECTED") {
      stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "", channelName: "", label: "", connectTime: "2026-11-30T09:00:00Z" };
    }
    return { status: 200, body: stored };
  }
  if (suffix === ":start") {
    started = true;
    return { status: 200, body: { installUrl: INSTALL, state: "jwt", expireTime: new Date(Date.now() + 600_000).toISOString() } };
  }
  if (suffix === "/channels") return { status: 200, body: { channels: [{ id: "998877665544332200", name: "general" }, { id: SUPPORT, name: "support", category: "Help desk" }] } };
  if (suffix === "" && req.method === "PATCH") {
    const b = req.body as Json;
    stored = { ...stored, channelId: b["channelId"], channelName: b["channelId"] === SUPPORT ? "support" : "general", label: b["label"], state: "DISCORD_CONNECTED" };
    return { status: 200, body: stored };
  }
  if (suffix === ":test") return { status: 200, body: { sent: true } };
  if (suffix === ":disconnect") {
    stored = { state: "DISCORD_NOT_CONNECTED" };
    return { status: 200, body: stored };
  }
  return { status: 404 };
}

type Reply = { action: "accept" | "decline" | "cancel"; content?: Json };

/** A person who accepts the link, picks channel `pick`, and answers confirmations with `confirm`. */
function person(opts: { pick?: number; confirm?: boolean } = {}) {
  return (params: ElicitRequest["params"]): Reply => {
    if ((params as { mode?: string }).mode === "url") return { action: "accept" };
    const props = ((params as { requestedSchema?: { properties?: Json } }).requestedSchema?.properties ?? {}) as Json;
    if ("choice" in props) return { action: "accept", content: { choice: String(opts.pick ?? 1) } };
    if ("done" in props) return { action: "accept", content: { done: true } };
    return opts.confirm === false ? { action: "decline" } : { action: "accept", content: { confirm: true } };
  };
}

async function withServe(answer: Parameters<typeof guidedServe>[0], run: (s: GuidedSession) => Promise<void>, url = true): Promise<void> {
  const s = await guidedServe(answer, { url, ctx: { siteOverride: SITE } });
  try {
    await run(s);
  } finally {
    await s.close();
  }
}

beforeAll(startFake);
afterAll(stopFake);
beforeEach(() => {
  resetFake();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  process.env.NXIS_TOKEN = "header.payload.sig";
  stored = { state: "DISCORD_NOT_CONNECTED" };
  started = false;
  sent = [];
  fake.sites = service;
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanFake();
});

describe("the Discord handoff tools", () => {
  it("are listed, local, with site, and read-only only for status", () => {
    expect(DISCORD_TOOLS.map((t) => t.name)).toEqual([
      "nxis_discord_handoff_status",
      "nxis_connect_discord_handoff",
      "nxis_test_discord_handoff",
      "nxis_disconnect_discord_handoff",
    ]);
    for (const t of DISCORD_TOOLS) {
      expect(TOOLS).toContain(t);
      expect(t.surface).toBe("local");
      expect(t.takesSite).toBe(true);
      expect(t.readOnly, t.name).toBe(t.name === "nxis_discord_handoff_status");
    }
  });

  it("status returns the command's --json, the channels once connected, and next, without asking", async () => {
    stored = connected();
    await withServe(person(), async (s) => {
      const out = body(await s.call("nxis_discord_handoff_status"));
      expect(out).toMatchObject({ ok: true, discord: { state: "connected", channel_name: "support" } });
      expect(out["channels"]).toHaveLength(2);
      expect(s.asked).toHaveLength(0);
      stored = { state: "DISCORD_NOT_CONNECTED" };
      expect(body(await s.call("nxis_discord_handoff_status"))["next"]).toContain("nxis_connect_discord_handoff");
    });
  });
});

describe("nxis_connect_discord_handoff", () => {
  it("puts the install link to the user, waits, then asks which channel, and saves it", async () => {
    await withServe(person({ pick: 1 }), async (s) => {
      const r = await s.call("nxis_connect_discord_handoff");
      expect(r.isError).toBeFalsy();
      const out = body(r);
      expect(out).toMatchObject({ ok: true, installed: true, discord: { state: "connected", channel_id: SUPPORT } });
      expect((s.asked[0] as { url?: string }).url).toBe(INSTALL);
      expect(JSON.stringify(s.asked[1])).toContain("#support (Help desk)");
      // Connecting isn't confirmed on top: the user added the bot and picked the channel.
      expect(s.asked).toHaveLength(2);
      expectNoSecrets(s.asked);
    });
  });

  it("gives a client that can't elicit the link, with next", async () => {
    await withServe(null, async (s) => {
      const r = await s.call("nxis_connect_discord_handoff");
      expect(r.isError).toBe(true);
      const out = body(r);
      expect(out).toMatchObject({ reason: "discord_install_pending", install_url: INSTALL });
      expect(out["next"]).toContain("channel");
    });
  });

  it("confirms a change to a connected server, and sends nothing on a no", async () => {
    stored = connected();
    await withServe(person({ confirm: false }), async (s) => {
      const r = await s.call("nxis_connect_discord_handoff", { label: "Night shift" });
      expect(body(r)).toMatchObject({ reason: "declined_by_user" });
      expect(s.asked[0]?.message).toContain('what visitors read "Night shift"');
      expect(sent).toHaveLength(0);
    });
    await withServe(person(), async (s) => {
      const out = body(await s.call("nxis_connect_discord_handoff", { label: "Night shift" }));
      expect(out).toMatchObject({ ok: true, changed: true, discord: { label: "Night shift" } });
      expect(sent.map((r) => r.method)).toEqual(["PATCH"]);
    });
  });
});

describe("nxis_test_discord_handoff and nxis_disconnect_discord_handoff", () => {
  it("confirm first, then post or disconnect", async () => {
    stored = connected();
    await withServe(person(), async (s) => {
      expect(body(await s.call("nxis_test_discord_handoff"))).toMatchObject({ ok: true, sent: true });
      expect(s.asked[0]?.message).toContain("#support in Acme Support");
      expect(body(await s.call("nxis_disconnect_discord_handoff"))).toMatchObject({ ok: true, changed: true });
      expect(s.asked[1]?.message).toContain("Disconnect Discord");
      expect(sent.map((r) => r.url.split("/").pop())).toEqual(["discordHandoff:test", "discordHandoff:disconnect"]);
    });
  });

  it("send nothing when the user declines", async () => {
    stored = connected();
    await withServe(person({ confirm: false }), async (s) => {
      expect(body(await s.call("nxis_disconnect_discord_handoff"))).toMatchObject({ reason: "declined_by_user" });
      expect(body(await s.call("nxis_test_discord_handoff"))).toMatchObject({ reason: "declined_by_user" });
      expect(sent).toHaveLength(0);
    });
  });

  it("refuse without elicitation: confirmation_unavailable with the terminal command", async () => {
    stored = connected();
    await withServe(null, async (s) => {
      const out = body(await s.call("nxis_disconnect_discord_handoff"));
      expect(out).toMatchObject({ reason: "confirmation_unavailable", terminal_command: "nxis agents handoff discord disconnect" });
      expect(sent).toHaveLength(0);
    });
  });
});
