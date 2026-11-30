/**
 * `nxis agents handoff discord connect|status|test|disconnect`, against an in-process sites service
 * that answers DiscordHandoffService's HTTP routes as the gateway does: lowerCamelCase (or
 * snake_case) JSON, enums by name, and refusals as an HTTP status with the gRPC code in the body
 * (FAILED_PRECONDITION is 400 with code 9, UNAVAILABLE 503 with code 14).
 *
 * The wait runs on a fake clock: `sleep` moves it on, and the fake completes the install after a
 * set number of reads, as the dashboard's callback would.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";
import { parseTarget } from "../src/api/discord-handoff.js";
import {
  hoursAfter,
  hoursText,
  parseWeekly,
  POLL_MS,
  resolveChannel,
  runHandoff,
  type HandoffDeps,
} from "../src/commands/discord-handoff.js";
import { runHostedAgents } from "../src/commands/hosted-agents.js";
import { CliError, ExitCode } from "../src/errors.js";
import type { Asker } from "../src/prompt.js";
import { setTrace } from "../src/trace.js";
import { capture, cleanFake, fake, ORG, resetFake, startFake, stopFake, type Emitted } from "./support/fake-endpoints.js";

const SITE = "0123456789abcdef01234567";
const BASE = `/v1/organizations/${ORG}/sites/${SITE}/discordHandoff`;
const NAME = `organizations/${ORG}/sites/${SITE}/discordHandoff`;
const GUILD = "112233445566778899";
const SUPPORT = "998877665544332211";
const GENERAL = "998877665544332200";
const INSTALL = "https://discord.com/oauth2/authorize?client_id=1&scope=bot&state=abc";

/** The fake's target, in lowerCamelCase. */
let stored: Record<string, unknown>;
let channels: Array<{ id: string; name: string; category?: string }>;
let style: "camel" | "snake";
/** Reads of the target after a start before the install completes; null: never. */
let completeAfter: number | null;
let readsSinceStart: number;
let started: boolean;
/** Answers the next requests to a path suffix ("" for the target itself) with these, in order. */
let failures: Map<string, Array<{ status: number; body?: unknown; headers?: Record<string, string> }>>;
/** Applies the next write to a suffix, then answers with this instead: a write whose answer was lost. */
let lost: Map<string, { status: number; body?: unknown }>;
let testAnswer: { sent: boolean; problem?: string };
/** The fake clock, in ms. */
let clock: number;
/** The waits between tries while the service was starting. */
let retries: number[];

function snakeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(snakeKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), snakeKeys(v)]),
    );
  }
  return value;
}
const styled = (body: unknown) => (style === "snake" ? snakeKeys(body) : body);

const notConnected = (): Record<string, unknown> => ({ name: NAME, state: "DISCORD_NOT_CONNECTED", label: "", shareTranscript: false });

/** The answer to a write: as given, or the lost one set for its suffix, once. */
function lostOr(suffix: string, answer: { status: number; body?: unknown }): { status: number; body?: unknown } {
  const instead = lost.get(suffix);
  if (!instead) return answer;
  lost.delete(suffix);
  return instead;
}

function service(): void {
  fake.sites = (req) => {
    const [path = ""] = req.url.split("?");
    if (!path.startsWith(BASE)) return { status: 404 };
    const suffix = path.slice(BASE.length);
    const queued = failures.get(suffix)?.shift();
    if (queued) return queued;
    if (suffix === "" && req.method === "GET") {
      if (started && completeAfter !== null && ++readsSinceStart > completeAfter && stored["state"] !== "DISCORD_CHANNEL_NEEDED") {
        const hadChannel = Boolean(stored["channelId"]);
        stored = {
          ...stored,
          state: hadChannel ? "DISCORD_CONNECTED" : "DISCORD_CHANNEL_NEEDED",
          guildId: GUILD,
          guildName: "Acme Support",
          connectTime: new Date(clock).toISOString(),
          problem: "",
        };
        started = false;
      }
      return { status: 200, body: styled(stored) };
    }
    if (suffix === ":complete" && req.method === "POST") {
      const b = req.body as Record<string, unknown>;
      if (b["code"] === "used") return { status: 400, body: { code: 9, message: "Discord didn't accept this connection: it may have been used already, or expired. Start connecting Discord again." } };
      stored = {
        ...stored,
        state: stored["channelId"] ? "DISCORD_CONNECTED" : "DISCORD_CHANNEL_NEEDED",
        guildId: b["guildId"],
        guildName: "Acme Support",
        connectTime: new Date(clock).toISOString(),
        problem: "",
      };
      return lostOr(suffix, { status: 200, body: styled(stored) });
    }
    if (suffix === ":start" && req.method === "POST") {
      started = true;
      readsSinceStart = 0;
      return { status: 200, body: styled({ installUrl: INSTALL, state: "jwt", expireTime: new Date(clock + 600_000).toISOString() }) };
    }
    if (suffix === "/channels" && req.method === "GET") {
      if (stored["state"] === "DISCORD_NOT_CONNECTED") return { status: 400, body: { code: 9, message: "No Discord server is connected yet." } };
      return { status: 200, body: styled({ channels }) };
    }
    if (suffix === "" && req.method === "PATCH") {
      const b = req.body as Record<string, unknown>;
      const channelId = (b["channelId"] ?? b["channel_id"] ?? "") as string;
      const ch = channels.find((c) => c.id === channelId);
      if (channelId && !ch) return { status: 400, body: { code: 3, message: "That channel isn't a text channel of your server." } };
      stored = {
        ...stored,
        channelId,
        channelName: ch?.name ?? "",
        label: b["label"] ?? "",
        hours: b["hours"],
        shareTranscript: b["shareTranscript"] === true,
        state: channelId ? "DISCORD_CONNECTED" : stored["state"],
      };
      return lostOr(suffix, { status: 200, body: styled(stored) });
    }
    if (suffix === ":test" && req.method === "POST") {
      if (testAnswer.sent) stored = { ...stored, lastTestTime: "2026-11-17T10:00:00Z" };
      return lostOr(suffix, { status: 200, body: styled(testAnswer) });
    }
    if (suffix === ":disconnect" && req.method === "POST") {
      stored = notConnected();
      return lostOr(suffix, { status: 200, body: styled(stored) });
    }
    return { status: 404, body: { code: 5, message: "not found" } };
  };
}

/** An asker that answers as told, and records what it was asked. */
function asker(opts: { interactive?: boolean; yes?: boolean; answers?: string[] } = {}): Asker & { asked: string[] } {
  const asked: string[] = [];
  const answers = [...(opts.answers ?? [])];
  return {
    interactive: opts.interactive ?? false,
    asked,
    confirm: async (q) => (asked.push(q), opts.yes ?? false),
    ask: async (q) => (asked.push(q), answers.shift() ?? ""),
  };
}

interface Run {
  out: Emitted;
  opened: string[];
  sleeps: number[];
}

/** Deps on the fake clock, opening nothing. */
function deps(extra: Partial<HandoffDeps> = {}, opened: string[] = [], sleeps: number[] = []): HandoffDeps {
  return {
    asker: asker(),
    open: (url) => (opened.push(url), true),
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    retrySleep: async (ms) => {
      retries.push(ms);
      clock += ms;
    },
    ...extra,
  };
}

async function run(argv: string[], extra: Partial<HandoffDeps> = {}, json = true): Promise<Run> {
  const { positional, flags } = parseArgs(argv);
  const { ctx, out } = capture({ siteOverride: SITE });
  if (!json) ctx.io = { ...ctx.io, json: false };
  const opened: string[] = [];
  const sleeps: number[] = [];
  await runHandoff(ctx, ["discord", ...positional], flags, deps(extra, opened, sleeps));
  return { out, opened, sleeps };
}

async function fails(argv: string[], reason: string, extra: Partial<HandoffDeps> = {}, json = true): Promise<CliError> {
  const err = await run(argv, extra, json).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CliError);
  expect((err as CliError).reason).toBe(reason);
  return err as CliError;
}

const calls = (method: string, suffix: string) =>
  fake.sitesCalls.filter((c) => c.method === method && c.url.split("?")[0] === `${BASE}${suffix}`);

const connected = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: NAME,
  state: "DISCORD_CONNECTED",
  guildId: GUILD,
  guildName: "Acme Support",
  channelId: SUPPORT,
  channelName: "support",
  label: "Acme team",
  shareTranscript: false,
  connectTime: "2026-11-10T09:00:00Z",
  checkTime: "2026-11-17T09:00:00Z",
  ...extra,
});

beforeAll(startFake);
afterAll(stopFake);
beforeEach(() => {
  resetFake();
  process.env.NXIS_TOKEN = "header.payload.sig";
  stored = notConnected();
  channels = [
    { id: GENERAL, name: "general" },
    { id: SUPPORT, name: "support", category: "Help desk" },
  ];
  style = "camel";
  completeAfter = 2;
  readsSinceStart = 0;
  started = false;
  failures = new Map();
  lost = new Map();
  testAnswer = { sent: true };
  clock = Date.parse("2026-11-17T09:00:00Z");
  retries = [];
  service();
});
afterEach(() => {
  cleanFake();
});

describe("status", () => {
  it.each(["camel", "snake"] as const)("reads a connected target from a %s answer", async (s) => {
    style = s;
    stored = connected({ hours: { timeZone: "America/New_York", weekly: [{ day: "MONDAY", ranges: [{ open: "09:00", close: "17:00" }] }] } });
    const { out } = await run(["status"]);
    expect(out.json).toEqual({
      ok: true,
      org: ORG,
      site: SITE,
      discord: {
        state: "connected",
        guild_id: GUILD,
        guild_name: "Acme Support",
        channel_id: SUPPORT,
        channel_name: "support",
        label: "Acme team",
        hours: { time_zone: "America/New_York", weekly: [{ day: "mon", ranges: [{ open: "09:00", close: "17:00" }] }], exceptions: [] },
        share_transcript: false,
        connect_time: "2026-11-10T09:00:00Z",
        last_test_time: null,
        check_time: "2026-11-17T09:00:00Z",
        problem: null,
      },
    });
    expect(out.text).toContain("Connected to #support in Acme Support");
    expect(out.text).toContain('"Acme team"');
    expect(out.text).toContain("Mon 09:00-17:00 (America/New_York)");
    expect(out.text).toContain("not shared: only the handoff summary");
    expect(out.text).toContain("Last test         never");
  });

  it("says Not connected, and how to connect", async () => {
    const { out } = await run(["status"]);
    expect((out.json["discord"] as Record<string, unknown>)["state"]).toBe("not_connected");
    expect(out.text).toContain("Not connected");
    expect(out.text).toContain("nxis agents handoff discord connect");
  });

  it("says Pick a channel when the server is connected without one, and the default label", async () => {
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "", channelName: "", label: "" };
    const { out } = await run(["status"]);
    expect((out.json["discord"] as Record<string, unknown>)["state"]).toBe("channel_needed");
    expect(out.text).toContain("Pick a channel (server Acme Support)");
    expect(out.text).toContain("--channel <name>");
    expect(out.text).toContain('"Our team"');
  });

  it("says Discord disconnected, with the problem", async () => {
    const problem = "NxisAI's bot can no longer see #support. Add the bot back to your server, or pick another channel.";
    stored = connected({ state: "DISCORD_DISCONNECTED", problem });
    const { out } = await run(["status"]);
    expect((out.json["discord"] as Record<string, unknown>)["problem"]).toBe(problem);
    expect(out.text).toContain("Discord disconnected");
    expect(out.text).toContain(problem);
  });

  it.each([
    [{ status: 400, body: { code: 9, message: "Discord isn't set up on this deployment." } }, "discord_not_ready", ExitCode.NEEDS_USER],
    [{ status: 400, body: { code: 3, message: "bad name" } }, "invalid_argument", ExitCode.ERROR],
    [{ status: 404, body: { code: 5, message: "no such site" } }, "discord_handoff_not_found", ExitCode.ERROR],
    [{ status: 403, body: { code: 7, message: "not a member of this organization" } }, "forbidden", ExitCode.NOT_AUTHORIZED],
    [{ status: 401, body: { code: 16, message: "expired" } }, "signed_out", ExitCode.NOT_AUTHORIZED],
  ])("maps %j to %s", async (answer, reason, exit) => {
    failures.set("", [answer]);
    const err = await fails(["status"], reason);
    expect(err.exitCode).toBe(exit);
  });
});

describe("connect: the install link and the wait", () => {
  it("prints the link, opens it, waits for the server, then sets --channel by name", async () => {
    const { out, opened, sleeps } = await run(["connect", "--channel", "#Support"]);
    expect(calls("POST", ":start")).toHaveLength(1);
    expect(out.events).toEqual([
      { ok: true, event: "install_url", org: ORG, site: SITE, install_url: INSTALL, expire_time: "2026-11-17T09:10:00.000Z" },
    ]);
    expect(out.notes.join("\n")).toContain(INSTALL);
    expect(opened).toEqual([INSTALL]);
    // Two reads before the fake completes it, a third sees it.
    expect(sleeps).toEqual([POLL_MS, POLL_MS]);
    expect(calls("GET", "/channels")).toHaveLength(1);
    expect(calls("PATCH", "")[0]?.body).toEqual({ name: NAME, channelId: SUPPORT, label: "", shareTranscript: false });
    expect(out.json["installed"]).toBe(true);
    expect(out.json["install_url"]).toBe(INSTALL);
    expect(out.json["changed"]).toBe(true);
    expect((out.json["discord"] as Record<string, unknown>)["state"]).toBe("connected");
    expect(out.text).toContain("Connected to Acme Support.");
    expect(out.text).toContain("nxis agents handoff discord test");
  });

  it("polls every 2.5 seconds by default, and removes its Ctrl-C handler when done", async () => {
    const before = process.listenerCount("SIGINT");
    let during = 0;
    await run(["connect", "--channel", SUPPORT], {
      sleep: async (ms) => {
        during = process.listenerCount("SIGINT");
        clock += ms;
      },
    });
    expect(POLL_MS).toBe(2_500);
    expect(during).toBe(before + 1);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("does not open a browser with --no-open, and still prints the link", async () => {
    const { opened, out } = await run(["connect", "--no-open", "--channel", "support"]);
    expect(opened).toEqual([]);
    expect(out.events[0]?.["install_url"]).toBe(INSTALL);
  });

  it("stops with the link and exit 2 under --no-wait", async () => {
    const err = await fails(["connect", "--no-wait"], "discord_install_pending");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.details).toMatchObject({ install_url: INSTALL, site: SITE });
    expect(calls("GET", "")).toHaveLength(1);
  });

  it("gives up when the link expires: discord_connect_timeout, exit 2", async () => {
    completeAfter = null;
    const sleeps: number[] = [];
    const err = await fails(["connect"], "discord_connect_timeout", {
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.details["install_url"]).toBe(INSTALL);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(600_000);
    expect(sleeps).toHaveLength(600_000 / POLL_MS);
    expect(calls("PATCH", "")).toHaveLength(0);
  });

  it("stops cleanly when cancelled (Ctrl-C): cancelled, exit 2, nothing set", async () => {
    completeAfter = null;
    const stop = new AbortController();
    let n = 0;
    const err = await fails(["connect", "--channel", "support"], "cancelled", {
      signal: stop.signal,
      sleep: async (ms) => {
        clock += ms;
        if (++n === 3) stop.abort();
      },
    });
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.message).toContain("Stopped waiting");
    expect(calls("PATCH", "")).toHaveLength(0);
  });

  it("keeps waiting through a brief outage, but stops when signed out", async () => {
    failures.set("", [{ status: 200, body: styled(stored) }, { status: 503, body: { code: 14, message: "down" } }]);
    const { out } = await run(["connect", "--channel", "support"]);
    expect(out.json["ok"]).toBe(true);

    stored = notConnected();
    failures.set("", [{ status: 200, body: styled(stored) }, { status: 401, body: { message: "expired" } }]);
    const err = await fails(["connect", "--channel", "support"], "signed_out");
    expect(err.exitCode).toBe(ExitCode.NOT_AUTHORIZED);
  });

  it("puts the link in a person's notes, not the JSON events, without --json", async () => {
    const { out } = await run(["connect", "--channel", "support"], {}, false);
    expect(out.notes.some((n) => n.includes(INSTALL))).toBe(true);
    expect(out.notes.join("\n")).toContain("Ctrl-C stops waiting");
  });

  it("starts again for a site whose bot was removed, and waits for a newer connection", async () => {
    stored = connected({ state: "DISCORD_DISCONNECTED", problem: "The bot was removed from your server." });
    const { out } = await run(["connect"]);
    expect(calls("POST", ":start")).toHaveLength(1);
    expect(calls("GET", "").length).toBeGreaterThanOrEqual(3);
    expect(out.json["installed"]).toBe(true);
    expect((out.json["discord"] as Record<string, unknown>)["state"]).toBe("connected");
  });

  it("refuses --dry-run's start without sending it", async () => {
    setTrace({ verbose: false, dryRun: true });
    const err = await fails(["connect"], "dry_run");
    expect(err.details["url"]).toContain(":start");
    expect(fake.sitesCalls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });
});

describe("connect: the channel", () => {
  it("skips the link on a site already installed, and just sets the channel", async () => {
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "", channelName: "" };
    const { out, opened } = await run(["connect", "--channel", "support"]);
    expect(calls("POST", ":start")).toHaveLength(0);
    expect(opened).toEqual([]);
    expect(out.events).toEqual([]);
    expect(out.json["installed"]).toBe(false);
    expect((calls("PATCH", "")[0]?.body as Record<string, unknown>)["channelId"]).toBe(SUPPORT);
    expect(out.text).toContain("Saved.");
  });

  it("takes an id, or a <#id> mention, without listing the channels", async () => {
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "" };
    await run(["connect", "--channel", `<#${GENERAL}>`]);
    expect(calls("GET", "/channels")).toHaveLength(0);
    expect((calls("PATCH", "")[0]?.body as Record<string, unknown>)["channelId"]).toBe(GENERAL);
  });

  it("stops with channel_not_found, listing the channels, for a name the server doesn't have", async () => {
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "" };
    const err = await fails(["connect", "--channel", "#help"], "channel_not_found");
    expect(err.exitCode).toBe(ExitCode.ERROR);
    expect(err.message).toContain("#general, #support");
    expect(calls("PATCH", "")).toHaveLength(0);
  });

  it("stops with ambiguous_channel when two channels share the name", async () => {
    channels.push({ id: "998877665544332222", name: "support", category: "Sales" });
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "" };
    const err = await fails(["connect", "--channel", "support"], "ambiguous_channel");
    expect(err.message).toContain("998877665544332222 (in Sales)");
  });

  it("passes the service's refusal of a channel on (invalid_argument, exit 1)", async () => {
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "" };
    const err = await fails(["connect", "--channel", "123456789012345678"], "invalid_argument");
    expect(err.message).toContain("isn't a text channel");
  });

  it("without --channel and no terminal, ends with channel_needed (exit 2) and the channels", async () => {
    const err = await fails(["connect"], "channel_needed");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.message).toContain("--channel <name>");
    expect(err.message).toContain("#general, #support");
    expect(err.details["channels"]).toEqual([
      { id: GENERAL, name: "general", category: null },
      { id: SUPPORT, name: "support", category: "Help desk" },
    ]);
    expect(err.details["installed"]).toBe(true);
    expect(err.toJSON()["ok"]).toBe(false);
    expect(calls("PATCH", "")).toHaveLength(0);
  });

  it("on a terminal, lists the channels and takes a number", async () => {
    const a = asker({ interactive: true, answers: ["2"] });
    const { out } = await run(["connect"], { asker: a }, false);
    expect(a.asked).toHaveLength(1);
    expect((calls("PATCH", "")[0]?.body as Record<string, unknown>)["channelId"]).toBe(SUPPORT);
    expect(out.text).toContain("Connected to #support in Acme Support");
  });

  it("on a terminal, takes a name, asks again after a wrong one, and stops when skipped", async () => {
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "" };
    const a = asker({ interactive: true, answers: ["nope", "#general"] });
    await run(["connect"], { asker: a }, false);
    expect(a.asked).toHaveLength(2);
    expect((calls("PATCH", "")[0]?.body as Record<string, unknown>)["channelId"]).toBe(GENERAL);

    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "" };
    await fails(["connect"], "channel_needed", { asker: asker({ interactive: true, answers: [""] }) }, false);
  });

  it("does not ask under --json, even on a terminal", async () => {
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "" };
    const a = asker({ interactive: true, answers: ["1"] });
    await fails(["connect"], "channel_needed", { asker: a });
    expect(a.asked).toHaveLength(0);
  });
});

describe("connect: label, hours and the transcript", () => {
  it("changes what it is given and sends the rest back as read", async () => {
    stored = connected({ shareTranscript: true });
    const { out } = await run(["connect", "--label", "  Support crew ", "--hours", "mon-fri 09:00-17:00; sat 10:00-14:00", "--time-zone", "Europe/London"]);
    expect(calls("POST", ":start")).toHaveLength(0);
    expect(calls("PATCH", "")[0]?.body).toEqual({
      name: NAME,
      channelId: SUPPORT,
      label: "Support crew",
      hours: {
        timeZone: "Europe/London",
        weekly: [
          ...["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"].map((day) => ({ day, ranges: [{ open: "09:00", close: "17:00" }] })),
          { day: "SATURDAY", ranges: [{ open: "10:00", close: "14:00" }] },
        ],
        exceptions: [],
      },
      shareTranscript: true,
    });
    expect(out.text).toContain("Mon-Fri 09:00-17:00; Sat 10:00-14:00 (Europe/London)");
  });

  it("turns transcript sharing on and off, and clears the hours with always", async () => {
    stored = connected({ hours: { timeZone: "UTC", weekly: [{ day: "MONDAY", ranges: [{ open: "09:00", close: "17:00" }] }] } });
    await run(["connect", "--share-transcript", "--hours", "always"]);
    expect(calls("PATCH", "")[0]?.body).toEqual({ name: NAME, channelId: SUPPORT, label: "Acme team", shareTranscript: true });
    await run(["connect", "--no-share-transcript"]);
    expect((calls("PATCH", "")[1]?.body as Record<string, unknown>)["shareTranscript"]).toBe(false);
  });

  it("keeps the dated exceptions and changes the zone alone with --time-zone", async () => {
    const exceptions = [
      { date: "2026-12-25", closed: true, ranges: [] },
      { date: "2026-12-24", ranges: [{ open: "09:00", close: "12:00" }] },
    ];
    stored = connected({ hours: { timeZone: "UTC", weekly: [{ day: "MONDAY", ranges: [{ open: "09:00", close: "17:00" }] }], exceptions } });
    const { out } = await run(["connect", "--time-zone", "Asia/Tokyo"]);
    // As the dashboard sends them: a closed date without ranges, an open one without closed.
    expect((calls("PATCH", "")[0]?.body as Record<string, unknown>)["hours"]).toEqual({
      timeZone: "Asia/Tokyo",
      weekly: [{ day: "MONDAY", ranges: [{ open: "09:00", close: "17:00" }] }],
      exceptions: [
        { date: "2026-12-25", closed: true },
        { date: "2026-12-24", ranges: [{ open: "09:00", close: "12:00" }] },
      ],
    });
    expect(out.text).toContain("2 dated exceptions");
  });

  it("sends nothing when everything is already as asked", async () => {
    stored = connected();
    const { out } = await run(["connect", "--channel", "support", "--label", "Acme team", "--no-share-transcript"]);
    expect(calls("PATCH", "")).toHaveLength(0);
    expect(out.json["changed"]).toBe(false);
    expect(out.text).toContain("Already set; nothing changed.");
  });

  it.each([
    [["--label", "x".repeat(101)], "label_too_long"],
    [["--hours", "mon 9-5"], "invalid_hours"],
    [["--hours", "mon 09:00-17:00", "--time-zone", "Mars/Olympus"], "invalid_time_zone"],
    [["--share-transcript", "--no-share-transcript"], "conflicting_flags"],
    [["--channel"], "missing_channel"],
  ])("refuses %j before anything is sent: %s", async (flags, reason) => {
    const err = await fails(["connect", ...flags], reason);
    expect(err.exitCode).toBe(ExitCode.ERROR);
    expect(fake.sitesCalls).toHaveLength(0);
  });

  it("needs a time zone for new hours, and hours for a zone alone, before writing", async () => {
    stored = connected();
    await fails(["connect", "--hours", "mon 09:00-17:00"], "missing_time_zone");
    await fails(["connect", "--time-zone", "UTC"], "missing_hours");
    expect(calls("PATCH", "")).toHaveLength(0);
  });
});

describe("test", () => {
  it("posts a test message and says where", async () => {
    stored = connected();
    const { out } = await run(["test"]);
    expect(calls("POST", ":test")).toHaveLength(1);
    expect(out.json).toEqual({ ok: true, org: ORG, site: SITE, sent: true, channel_id: SUPPORT, channel_name: "support" });
    expect(out.text).toContain("Test message sent to #support in Acme Support");
  });

  it("exits 1 with the problem when it wasn't sent", async () => {
    stored = connected();
    testAnswer = { sent: false, problem: "NxisAI's bot can no longer see #support." };
    const err = await fails(["test"], "discord_test_failed");
    expect(err.exitCode).toBe(ExitCode.ERROR);
    expect(err.details).toMatchObject({ sent: false, problem: "NxisAI's bot can no longer see #support." });
    expect(err.message).toContain("can no longer see #support");
  });

  it("stops before sending when there is no server or no channel (exit 2)", async () => {
    let err = await fails(["test"], "discord_not_connected");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "" };
    err = await fails(["test"], "channel_needed");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(calls("POST", ":test")).toHaveLength(0);
  });

  it("maps the service's refusals: FAILED_PRECONDITION exit 2", async () => {
    stored = connected();
    failures.set(":test", [{ status: 400, body: { code: 9, message: "Pick a channel first." } }]);
    expect((await fails(["test"], "discord_not_ready")).exitCode).toBe(ExitCode.NEEDS_USER);
  });
});

describe("disconnect", () => {
  it("stops for a yes without a terminal (exit 2), sending nothing", async () => {
    stored = connected();
    const err = await fails(["disconnect"], "confirmation_required");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
    expect(err.message).toContain("--yes");
    expect(calls("POST", ":disconnect")).toHaveLength(0);
  });

  it("disconnects with --yes", async () => {
    stored = connected();
    const { out } = await run(["disconnect", "--yes"]);
    expect(calls("POST", ":disconnect")).toHaveLength(1);
    expect(out.json["changed"]).toBe(true);
    expect((out.json["discord"] as Record<string, unknown>)["state"]).toBe("not_connected");
    expect(out.text).toContain("Disconnected from Acme Support");
  });

  it("asks on a terminal: yes disconnects, anything else cancels", async () => {
    stored = connected();
    const no = asker({ interactive: true, yes: false });
    expect((await fails(["disconnect"], "cancelled", { asker: no })).exitCode).toBe(ExitCode.NEEDS_USER);
    expect(no.asked[0]).toContain("Acme Support");
    expect(calls("POST", ":disconnect")).toHaveLength(0);
    await run(["disconnect"], { asker: asker({ interactive: true, yes: true }) });
    expect(calls("POST", ":disconnect")).toHaveLength(1);
  });

  it("sends nothing when nothing is connected", async () => {
    const { out } = await run(["disconnect", "--yes"]);
    expect(out.json["changed"]).toBe(false);
    expect(calls("POST", ":disconnect")).toHaveLength(0);
  });

  it("shows the request under --dry-run without asking or sending", async () => {
    stored = connected();
    setTrace({ verbose: false, dryRun: true });
    const err = await fails(["disconnect"], "dry_run");
    expect(err.details["url"]).toContain(":disconnect");
    expect(calls("POST", ":disconnect")).toHaveLength(0);
  });
});

describe("routing, flags and wording", () => {
  it("is reached through `nxis agents handoff`", async () => {
    stored = connected();
    const { positional, flags } = parseArgs(["handoff", "discord", "status"]);
    const { ctx, out } = capture({ siteOverride: SITE });
    await runHostedAgents(ctx, positional, flags);
    expect((out.json["discord"] as Record<string, unknown>)["state"]).toBe("connected");
  });

  it.each([[["handoff"]], [["handoff", "slack", "status"]], [["handoff", "discord", "open"]]])("refuses %j", async (argv) => {
    const { positional, flags } = parseArgs(argv);
    const { ctx } = capture({ siteOverride: SITE });
    const err = await runHostedAgents(ctx, positional, flags).catch((e: unknown) => e);
    expect((err as CliError).reason).toBe("unknown_command");
    expect((err as CliError).message).toContain("nxis agents handoff discord connect");
  });

  it("reads the transcript and wait flags as booleans, wherever they are", () => {
    const { positional, flags } = parseArgs(["--share-transcript", "--no-wait", "agents", "handoff", "--no-share-transcript", "discord", "connect"]);
    expect(positional).toEqual(["agents", "handoff", "discord", "connect"]);
    expect(flags.get("share-transcript")).toBe(true);
    expect(flags.get("no-share-transcript")).toBe(true);
    expect(flags.get("no-wait")).toBe(true);
  });

  it("never says internal names or issue refs to the user", async () => {
    const texts: string[] = [];
    const collect = (r: Run) => texts.push(r.out.text, ...r.out.notes);
    const caught = async (p: Promise<unknown>) => {
      const e = await p.catch((x: unknown) => x);
      if (e instanceof CliError) texts.push(e.message);
    };
    collect(await run(["status"], {}, false));
    collect(await run(["connect", "--channel", "support"], {}, false));
    collect(await run(["status"], {}, false));
    collect(await run(["test"], {}, false));
    stored = connected({ state: "DISCORD_DISCONNECTED", problem: "" });
    collect(await run(["status"], {}, false));
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "" };
    collect(await run(["status"], {}, false));
    await caught(run(["connect"], {}, false));
    await caught(run(["disconnect"], {}, false));
    await caught(run(["connect", "--hours", "x"], {}, false));
    stored = notConnected();
    completeAfter = null;
    await caught(run(["connect"], {}, false));
    await caught(run(["connect", "--no-wait"], {}, false));
    await caught(run(["test"], {}, false));
    const all = texts.join("\n");
    expect(all.length).toBeGreaterThan(500);
    expect(all).not.toMatch(/\b(edge|sync|synced|worker|relay|a2a|snowflake|guild)\b/i);
    expect(all).not.toMatch(/nxisai\/|#\d+\b/);
  });
});

describe("hours", () => {
  it("reads days, spans, lists, wrap-around spans and several ranges", () => {
    expect(parseWeekly("Monday 09:00-12:00, 13:00-17:00; sat,sun 10:00-14:00")).toEqual([
      { day: "mon", ranges: [{ open: "09:00", close: "12:00" }, { open: "13:00", close: "17:00" }] },
      { day: "sat", ranges: [{ open: "10:00", close: "14:00" }] },
      { day: "sun", ranges: [{ open: "10:00", close: "14:00" }] },
    ]);
    expect(parseWeekly("fri-mon 20:00-24:00")?.map((d) => d.day)).toEqual(["mon", "fri", "sat", "sun"]);
    expect(parseWeekly("always")).toBeNull();
  });

  it.each([
    ["mon 09:00"],
    ["mon 17:00-09:00"],
    ["mon 09:00-13:00,12:00-17:00"],
    ["mon 01:00-02:00,03:00-04:00,05:00-06:00,07:00-08:00"],
    ["mon 09:00-17:00; mon 18:00-19:00"],
    ["funday 09:00-17:00"],
    ["mon 24:00-24:00"],
    ["09:00-17:00"],
    [""],
  ])("refuses %j", (spec) => {
    expect(() => parseWeekly(spec)).toThrow(expect.objectContaining({ reason: "invalid_hours" }));
  });

  it("writes them back as --hours reads them", () => {
    const weekly = parseWeekly("mon-fri 09:00-17:00; sun 10:00-12:00");
    const text = hoursText({ time_zone: "UTC", weekly: weekly ?? [], exceptions: [] });
    expect(text).toBe("Mon-Fri 09:00-17:00; Sun 10:00-12:00 (UTC)");
    expect(parseWeekly(text.replace(/ \(UTC\)$/, ""))).toEqual(weekly);
    expect(hoursText(null)).toBe("always");
  });

  it("keeps the stored zone when --time-zone isn't given", () => {
    expect(hoursAfter("tue 09:00-10:00", undefined, { time_zone: "Europe/Paris", weekly: [], exceptions: [] })?.time_zone).toBe("Europe/Paris");
    expect(hoursAfter(undefined, undefined, null)).toBeUndefined();
  });

  it("reads weekdays from numbers too", () => {
    const t = parseTarget({ hours: { time_zone: "UTC", weekly: [{ day: 7, ranges: [{ open: "10:00", close: "11:00" }] }] }, state: 3 });
    expect(t.state).toBe("connected");
    expect(t.hours?.weekly[0]?.day).toBe("sun");
  });
});

describe("resolveChannel", () => {
  it("matches a name in any case, with or without #", () => {
    const list = [{ id: SUPPORT, name: "support", category: "" }];
    expect(resolveChannel("#SUPPORT", list).id).toBe(SUPPORT);
    expect(resolveChannel("support", list).id).toBe(SUPPORT);
  });
});

describe("the production API's routes and bodies", () => {
  it("sends {} to :start, :test and :disconnect, as the dashboard does", async () => {
    await run(["connect", "--channel", "support"]);
    expect(calls("POST", ":start")[0]?.body).toEqual({});
    await run(["test"]);
    expect(calls("POST", ":test")[0]?.body).toEqual({});
    await run(["disconnect", "--yes"]);
    expect(calls("POST", ":disconnect")[0]?.body).toEqual({});
  });

  it("refuses an install link that isn't Discord's, without opening or printing it", async () => {
    failures.set(":start", [{ status: 200, body: { installUrl: "https://example.com/phish", state: "s", expireTime: "2026-11-17T09:10:00Z" } }]);
    const opened: string[] = [];
    const err = await run(["connect"], { open: (u) => (opened.push(u), true) }).then(
      () => null,
      (e: unknown) => e as CliError,
    );
    expect(err?.reason).toBe("bad_response");
    expect(err?.message).not.toContain("example.com");
    expect(opened).toEqual([]);
  });
});

describe("connect --callback-url", () => {
  const callback = (q: string) => `https://dashboard.example.com/integrations/discord/handoff-callback?${q}`;

  it("completes from the page's address with { state, code, guildId }, then sets the channel", async () => {
    const { out } = await run(["connect", "--callback-url", callback(`code=one-use-code-xyz&state=jwt&guild_id=${GUILD}&permissions=0`), "--channel", "support"]);
    expect(calls("POST", ":start")).toHaveLength(0);
    expect(calls("POST", ":complete")[0]?.body).toEqual({ state: "jwt", code: "one-use-code-xyz", guildId: GUILD });
    expect(out.json["installed"]).toBe(true);
    expect((out.json["discord"] as Record<string, unknown>)["state"]).toBe("connected");
    // The code works once, and is the owner's: never printed.
    expect(JSON.stringify(out.json)).not.toContain("one-use-code-xyz");
  });

  it("refuses an address without code, state and guild_id before anything is sent (exit 1)", async () => {
    const err = await fails(["connect", "--callback-url", callback("state=jwt")], "invalid_callback_url");
    expect(err.exitCode).toBe(ExitCode.ERROR);
    await fails(["connect", "--callback-url", "not a url"], "invalid_callback_url");
    expect(fake.sitesCalls).toHaveLength(0);
  });

  it("says when Discord didn't add the bot (exit 2)", async () => {
    const err = await fails(["connect", "--callback-url", callback("error=access_denied&state=jwt")], "discord_install_declined");
    expect(err.exitCode).toBe(ExitCode.NEEDS_USER);
  });

  it("is fine when the dashboard's page used the code first and the site is connected", async () => {
    // The dashboard connected it a moment ago: the first read is still from before.
    failures.set("", [{ status: 200, body: styled(notConnected()) }]);
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "", channelName: "", connectTime: "2026-11-17T09:00:00Z" };
    const { out } = await run(["connect", "--callback-url", callback(`code=used&state=jwt&guild_id=${GUILD}`), "--channel", "support"]);
    expect(out.json["ok"]).toBe(true);
    expect((out.json["discord"] as Record<string, unknown>)["state"]).toBe("connected");
  });

  it("is taken by the flag table", async () => {
    const { checkFlags } = await import("../src/command-flags.js");
    const { positional, flags } = parseArgs(["agents", "handoff", "discord", "connect", "--callback-url", "https://x.example.com/?a=1"]);
    expect(() => checkFlags(positional, flags)).not.toThrow();
    const bad = parseArgs(["agents", "handoff", "discord", "status", "--channel", "x"]);
    expect(() => checkFlags(bad.positional, bad.flags)).toThrow(/channel/);
  });
});

describe("a backend that is starting up", () => {
  const starting = (n: number, extra: Partial<{ status: number; body: unknown; headers: Record<string, string> }> = {}) =>
    Array.from({ length: n }, () => ({ status: extra.status ?? 504, body: extra.body ?? "upstream request timeout", ...(extra.headers ? { headers: extra.headers } : {}) }));

  it("retries a read on 502, 503, 504 and UNAVAILABLE, waiting 2, 4, 8, 8 s, and says Starting up once", async () => {
    stored = connected();
    failures.set("", [
      { status: 502, body: "bad gateway" },
      { status: 503, body: { code: 14, message: "no healthy upstream" } },
      { status: 500, body: { code: 14, message: "unavailable" } },
      { status: 504, body: "upstream request timeout" },
    ]);
    const { out } = await run(["status"], {}, false);
    expect(retries).toEqual([2_000, 4_000, 8_000, 8_000]);
    expect(out.notes.filter((n) => n === "Starting up, this can take up to a minute…")).toHaveLength(1);
    expect(out.text).toContain("Connected to #support");
  });

  it("honors Retry-After", async () => {
    stored = connected();
    failures.set("", starting(1, { status: 503, headers: { "retry-after": "5" } }));
    await run(["status"]);
    expect(retries).toEqual([5_000]);
  });

  it("gives up at about 45 seconds with starting_up (exit 1), never the gateway's text", async () => {
    failures.set("", starting(20));
    const err = await fails(["status"], "starting_up");
    expect(err.exitCode).toBe(ExitCode.ERROR);
    expect(err.message).toBe("NxisAI is taking longer than usual to respond. Try again in a moment.");
    expect(err.message).not.toMatch(/upstream|scal|idle|cold/i);
    expect(retries).toEqual([2_000, 4_000, 8_000, 8_000, 8_000, 8_000]);
    expect(retries.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(45_000);
  });

  it("never retries a real answer: a 4xx, or a 500 that isn't a starting answer", async () => {
    failures.set("", [{ status: 500, body: { code: 13, message: "GetDiscordHandoff failed" } }]);
    await fails(["status"], "request_failed");
    expect(retries).toEqual([]);
  });

  it("retries the channels and :start, which store nothing", async () => {
    failures.set(":start", starting(1));
    failures.set("/channels", starting(1));
    stored = { ...connected(), state: "DISCORD_CHANNEL_NEEDED", channelId: "", channelName: "" };
    await run(["connect", "--channel", "support"]);
    expect(retries).toEqual([2_000]);
    stored = notConnected();
    retries = [];
    await run(["connect", "--channel", SUPPORT]);
    // The one that was starting, and the one that answered.
    expect(calls("POST", ":start")).toHaveLength(2);
    expect(retries).toEqual([2_000]);
  });

  it("never sends a write twice: a PATCH that went through is read back and reported saved", async () => {
    stored = connected();
    lost.set("", { status: 504, body: "upstream request timeout" });
    const { out } = await run(["connect", "--label", "Night shift"], {}, false);
    expect(calls("PATCH", "")).toHaveLength(1);
    expect(out.json["changed"]).toBe(true);
    expect((out.json["discord"] as Record<string, unknown>)["label"]).toBe("Night shift");
    expect(out.notes).toContain("Starting up, this can take up to a minute…");
  });

  it("a PATCH that didn't go through is not_confirmed (exit 1), sent once", async () => {
    stored = connected();
    // Not applied: the gateway gave up before the service saw it.
    fake.sites = ((inner) => (req) => (req.method === "PATCH" ? { status: 504, body: "upstream request timeout" } : inner!(req)))(fake.sites);
    const err = await fails(["connect", "--label", "Night shift"], "not_confirmed");
    expect(err.exitCode).toBe(ExitCode.ERROR);
    expect(calls("PATCH", "")).toHaveLength(1);
    expect((err.details["discord"] as Record<string, unknown>)["label"]).toBe("Acme team");
  });

  it("a test whose answer was lost: sent when the target shows a new test, else not_confirmed", async () => {
    stored = connected();
    lost.set(":test", { status: 504 });
    const { out } = await run(["test"]);
    expect(out.json["sent"]).toBe(true);
    expect(calls("POST", ":test")).toHaveLength(1);

    stored = connected({ lastTestTime: "2026-11-17T10:00:00Z" });
    testAnswer = { sent: false };
    lost.set(":test", { status: 503, body: { code: 14, message: "Discord didn't answer." } });
    const err = await fails(["test"], "not_confirmed");
    expect(err.message).toContain("before sending another");
    expect(calls("POST", ":test")).toHaveLength(2);
  });

  it("a disconnect whose answer was lost is read back: disconnected", async () => {
    stored = connected();
    lost.set(":disconnect", { status: 502 });
    const { out } = await run(["disconnect", "--yes"]);
    expect(out.json["changed"]).toBe(true);
    expect((out.json["discord"] as Record<string, unknown>)["state"]).toBe("not_connected");
    expect(calls("POST", ":disconnect")).toHaveLength(1);
  });

  it("a complete whose answer was lost is read back, and sent once", async () => {
    lost.set(":complete", { status: 504 });
    const { out } = await run([
      "connect",
      "--callback-url",
      `https://dashboard.example.com/cb?code=abc&state=jwt&guild_id=${GUILD}`,
      "--channel",
      "support",
    ]);
    expect(calls("POST", ":complete")).toHaveLength(1);
    expect((out.json["discord"] as Record<string, unknown>)["state"]).toBe("connected");
  });
});
