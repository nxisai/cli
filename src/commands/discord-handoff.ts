/**
 * `nxis agents handoff discord …` — the Support Agent hands a visitor to a person, in a thread in a
 * channel of the site's own Discord server.
 *
 * @remarks
 * `connect` prints the link that adds NxisAI's bot to the owner's server (and opens it, as the CLI
 * opens payment links, unless `--no-open`), then waits while the owner finishes in the browser;
 * Discord sends the browser to the dashboard's callback page, which completes it. When that page
 * couldn't (it was closed, or the browser isn't signed in to the dashboard), `--callback-url` takes
 * the page's address and the CLI completes it. Then the channel: `--channel`, or on a terminal a
 * pick from the server's text channels, or with neither a stop (exit 2, `channel_needed`) that says
 * how to pick one and lists them. `connect` on a site whose server is already connected skips the
 * link, so `connect --channel`, `--label`, `--hours` and the transcript switch also change a
 * connected site's settings.
 *
 * Through `nxis mcp serve` the same code runs with the server's guide: the link is put to the user
 * over elicitation while the call waits, and the channel is a choice.
 *
 * While the service is starting, the reads are tried again for up to about 45 seconds, and the
 * person reads "Starting up, this can take up to a minute…". A write whose answer was lost is never
 * sent again: the target is read back, and the command says what it found (`not_confirmed` when it
 * can't tell, or the change isn't there).
 *
 * Every change reads the target and sends back each settable field, changed or as read, since the
 * service's update replaces them all. When nothing would change, nothing is sent.
 *
 * Under `--json`, `connect` prints one line of JSON with the install link before it waits
 * (`"event": "install_url"`), so a script can show it, then the result as every command does.
 */

import { openUrl } from "../browser.js";
import {
  completeDiscordConnect,
  DEFAULT_LABEL,
  DISCORD_ID,
  disconnectDiscordHandoff,
  getDiscordHandoff,
  LABEL_MAX,
  listDiscordChannels,
  settingsOf,
  startDiscordConnect,
  testDiscordHandoff,
  updateDiscordHandoff,
  WEEKDAYS,
  type DiscordCallback,
  type DiscordChannel,
  type DiscordConnectStart,
  type DiscordSettings,
  type DiscordTarget,
  type OpeningHours,
  type StartingUp,
  type TimeRange,
  type Weekday,
} from "../api/discord-handoff.js";
import { bool, str, type Flags } from "../args.js";
import type { Ctx } from "../context.js";
import { CliError, ExitCode, failed, needsUser } from "../errors.js";
import { bold, dim, plainText } from "../output.js";
import { confirmOrStop, terminalAsker, type Asker } from "../prompt.js";
import { refused, type Guide } from "../guide.js";
import { STARTING_UP_MESSAGE } from "../http.js";
import { isDryRun } from "../trace.js";
import { target, type Target } from "./hosted-agents.js";

/** Usage, per subcommand. */
const USAGE = {
  connect:
    "`nxis agents handoff discord connect [--channel <name|id>] [--label <text>] [--hours <spec>] [--time-zone <zone>] " +
    "[--share-transcript | --no-share-transcript] [--no-open] [--no-wait] [--callback-url <url>]`",
  status: "`nxis agents handoff discord status`",
  test: "`nxis agents handoff discord test`",
  disconnect: "`nxis agents handoff discord disconnect [--yes]`",
} as const;

/** How often the wait reads the target. */
export const POLL_MS = 2_500;

/** How long the wait lasts when the service doesn't say when its link expires. */
export const DEFAULT_WAIT_MS = 10 * 60_000;

/** At most three ranges a day, as the service checks it. */
const RANGES_MAX = 3;

/** What a command needs besides the context; replaced in tests. */
export interface HandoffDeps {
  /** Who answers the channel pick and the disconnect's confirmation. */
  asker?: Asker;
  /** Opens the install link; the CLI's browser opener unless a test passes one. */
  open?: (url: string) => boolean;
  /** Waits, or stops early when the signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  /** How often the wait reads the target. */
  pollMs?: number;
  /** Aborting it stops the wait, as Ctrl-C does. */
  signal?: AbortSignal;
  /**
   * Through `nxis mcp serve`: the server's guide, which puts the install link and the channel to
   * the user over elicitation. Left out on the command line, which uses {@link asker}.
   */
  guide?: Guide;
  /** The wait between tries while the service is starting; replaced in tests. */
  retrySleep?: (ms: number) => Promise<void>;
}

/**
 * @returns How this command's calls treat a service that is still starting: tried again (reads),
 * with "Starting up…" said once, on the first retry.
 */
export function startingUpFor(ctx: Ctx, deps: HandoffDeps): StartingUp {
  let said = false;
  return {
    onRetry: () => {
      if (said) return;
      said = true;
      ctx.io.note(STARTING_UP_MESSAGE);
    },
    ...(deps.retrySleep ? { sleep: deps.retrySleep } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  };
}

/**
 * Dispatches `nxis agents handoff discord <sub> …`.
 *
 * @throws CliError `unknown_command` for anything but `discord connect|status|test|disconnect`,
 * and whatever the subcommand throws.
 */
export async function runHandoff(ctx: Ctx, args: string[], flags: Flags, deps: HandoffDeps = {}): Promise<void> {
  const [kind, sub] = args;
  const all = `Try ${USAGE.connect}, ${USAGE.status}, ${USAGE.test} or ${USAGE.disconnect}.`;
  if (kind !== "discord") throw new CliError(all, { reason: "unknown_command" });
  switch (sub) {
    case "connect": {
      const share = bool(flags, "share-transcript");
      const noShare = bool(flags, "no-share-transcript");
      if (share && noShare) throw failed("Either --share-transcript or --no-share-transcript, not both.", "conflicting_flags");
      const value = (name: string): string | undefined => {
        if (!flags.has(name)) return undefined;
        const v = str(flags, name);
        if (v === undefined) throw failed(`--${name} needs a value. ${USAGE.connect}.`, `missing_${name.replace(/-/g, "_")}`);
        return v;
      };
      const channel = value("channel");
      const label = value("label");
      const hours = value("hours");
      const timeZone = value("time-zone");
      const callbackUrl = value("callback-url");
      await cmdDiscordConnect(
        ctx,
        {
          ...(channel !== undefined ? { channel } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(hours !== undefined ? { hours } : {}),
          ...(timeZone !== undefined ? { timeZone } : {}),
          ...(callbackUrl !== undefined ? { callbackUrl } : {}),
          ...(share ? { shareTranscript: true } : noShare ? { shareTranscript: false } : {}),
          noOpen: bool(flags, "no-open"),
          noWait: bool(flags, "no-wait"),
        },
        deps,
      );
      return;
    }
    case "status":
      await cmdDiscordStatus(ctx, deps);
      return;
    case "test":
      await cmdDiscordTest(ctx, deps);
      return;
    case "disconnect":
      await cmdDiscordDisconnect(ctx, { yes: bool(flags, "yes") }, deps);
      return;
    default:
      throw new CliError(all, { reason: "unknown_command" });
  }
}

// ── Hours ───────────────────────────────────────────────────────────────

/** @returns The weekday a word names (`mon`, `Monday`), or undefined. */
function dayOf(word: string): Weekday | undefined {
  const w = word.trim().toLowerCase();
  const full = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  const i = WEEKDAYS.findIndex((d, n) => w === d || w === full[n]);
  return i >= 0 ? WEEKDAYS[i] : undefined;
}

/** @returns Minutes since midnight for `HH:MM` (`24:00` allowed when `close`), or undefined. */
function minutesOf(hhmm: string, close: boolean): number | undefined {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h === 24 && min === 0 && close) return 24 * 60;
  return h < 24 && min < 60 ? h * 60 + min : undefined;
}

/** @throws CliError `invalid_hours` (exit 1) with the message and the spec. */
function badHours(message: string, spec: string): never {
  throw failed(
    `${message} --hours is like "mon-fri 09:00-17:00; sat 10:00-14:00", or "always".`,
    "invalid_hours",
    { hours: plainText(spec) },
  );
}

/**
 * Reads `--hours`: `;`-separated parts, each days then ranges. Days are a day (`mon`, `monday`), a
 * span (`mon-fri`, which may wrap: `fri-mon`) or a comma list of them; ranges are `HH:MM-HH:MM`,
 * comma-separated, at most three a day. A day not named is closed. `always` clears the hours.
 *
 * @returns The weekly ranges, Monday first; null for `always`.
 * @throws CliError `invalid_hours` (exit 1) for anything else.
 */
export function parseWeekly(spec: string): OpeningHours["weekly"] | null {
  const s = spec.trim();
  if (/^(always|24\/7|none)$/i.test(s)) return null;
  if (!s) badHours("--hours is empty.", spec);
  const byDay = new Map<Weekday, TimeRange[]>();
  for (const part of s.split(";").map((p) => p.trim()).filter(Boolean)) {
    const m = /^(\S+)\s+(.+)$/.exec(part);
    if (!m) badHours(`"${plainText(part)}" needs days, then hours.`, spec);
    const [, daysText = "", rangesText = ""] = m;
    const days: Weekday[] = [];
    for (const item of daysText.split(",").filter(Boolean)) {
      const [from = "", to, extra] = item.split("-");
      const a = dayOf(from);
      const b = to === undefined ? a : dayOf(to);
      if (!a || !b || extra !== undefined) badHours(`"${plainText(item)}" is not a day or a span of days.`, spec);
      for (let i = WEEKDAYS.indexOf(a); ; i = (i + 1) % 7) {
        days.push(WEEKDAYS[i] as Weekday);
        if (WEEKDAYS[i] === b) break;
      }
    }
    const ranges: Array<TimeRange & { from: number; to: number }> = [];
    for (const r of rangesText.split(",").map((x) => x.trim()).filter(Boolean)) {
      const [open = "", close = "", extra] = r.split("-").map((x) => x.trim());
      const from = minutesOf(open, false);
      const to = minutesOf(close, true);
      if (from === undefined || to === undefined || extra !== undefined) {
        badHours(`"${plainText(r)}" is not a range like 09:00-17:00, on a 24-hour clock.`, spec);
      }
      if (to <= from) badHours(`In "${plainText(r)}" the close is not after the open; a range over midnight is two, one each day.`, spec);
      ranges.push({ open, close, from, to });
    }
    if (!ranges.length) badHours(`"${plainText(part)}" has no hours.`, spec);
    ranges.sort((x, y) => x.from - y.from);
    for (let i = 1; i < ranges.length; i++) {
      if ((ranges[i]?.from ?? 0) < (ranges[i - 1]?.to ?? 0)) badHours(`The ranges in "${plainText(part)}" overlap.`, spec);
    }
    if (ranges.length > RANGES_MAX) badHours(`At most ${RANGES_MAX} ranges a day.`, spec);
    for (const day of days) {
      if (byDay.has(day)) badHours(`${day} is named twice.`, spec);
      byDay.set(day, ranges.map(({ open, close }) => ({ open, close })));
    }
  }
  return WEEKDAYS.filter((d) => byDay.has(d)).map((day) => ({ day, ranges: byDay.get(day) ?? [] }));
}

/** @returns Whether the runtime knows the IANA time zone. */
export function isTimeZone(zone: string): boolean {
  if (!zone || !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The hours after `--hours` and `--time-zone`, given the hours as stored.
 *
 * @returns The hours as they should be (null: always), or undefined when neither flag was given.
 * @throws CliError `invalid_hours`, `invalid_time_zone`, `missing_time_zone` or `missing_hours`
 * (exit 1), before anything is sent.
 */
export function hoursAfter(spec: string | undefined, zone: string | undefined, before: OpeningHours | null): OpeningHours | null | undefined {
  if (spec === undefined && zone === undefined) return undefined;
  const tz = zone?.trim();
  if (tz !== undefined && !isTimeZone(tz)) {
    throw failed(`"${plainText(tz)}" is not a time zone. Use an IANA name, such as America/New_York or Europe/London.`, "invalid_time_zone", {
      time_zone: plainText(tz),
    });
  }
  if (spec === undefined) {
    if (!before) {
      throw failed("--time-zone sets the zone of the team's hours, and none are set. Pass --hours too.", "missing_hours");
    }
    return { ...before, time_zone: tz as string };
  }
  const weekly = parseWeekly(spec);
  if (weekly === null) return null;
  const finalZone = tz || before?.time_zone || "";
  if (!finalZone) {
    throw failed("The team's hours need a time zone: pass --time-zone, such as America/New_York.", "missing_time_zone");
  }
  return { time_zone: finalZone, weekly, exceptions: before?.exceptions ?? [] };
}

/** @returns The hours as `--hours` reads them, with the zone: `Mon-Fri 09:00-17:00; Sat 10:00-14:00 (Europe/London)`. */
export function hoursText(hours: OpeningHours | null): string {
  if (!hours || (!hours.weekly.length && !hours.exceptions.length)) return "always";
  const cap = (d: Weekday) => d.charAt(0).toUpperCase() + d.slice(1);
  const key = (r: TimeRange[]) => r.map((x) => `${x.open}-${x.close}`).join(",");
  const groups: Array<{ from: Weekday; to: Weekday; ranges: string }> = [];
  let prev = -2;
  for (const d of hours.weekly) {
    const i = WEEKDAYS.indexOf(d.day);
    const ranges = key(d.ranges);
    const last = groups.at(-1);
    if (last && prev === i - 1 && last.ranges === ranges) last.to = d.day;
    else groups.push({ from: d.day, to: d.day, ranges });
    prev = i;
  }
  const weekly = groups.length
    ? groups.map((g) => `${cap(g.from)}${g.to !== g.from ? `-${cap(g.to)}` : ""} ${g.ranges}`).join("; ")
    : "closed every weekday";
  const dated = hours.exceptions.length
    ? `, and ${hours.exceptions.length} dated exception${hours.exceptions.length === 1 ? "" : "s"} (see the dashboard)`
    : "";
  return `${weekly}${hours.time_zone ? ` (${plainText(hours.time_zone)})` : ""}${dated}`;
}

// ── Output ──────────────────────────────────────────────────────────────

/** @returns `#name`, or the id when the name isn't known. */
function channelText(t: Pick<DiscordTarget, "channel_name" | "channel_id">): string {
  return t.channel_name ? `#${plainText(t.channel_name)}` : `channel ${t.channel_id}`;
}

/** @returns The server's name, or what stands in for it. */
function serverText(t: DiscordTarget): string {
  return t.guild_name ? plainText(t.guild_name) : "your server";
}

/** @returns The state in the dashboard's words. */
export function stateText(t: DiscordTarget): string {
  switch (t.state) {
    case "not_connected":
      return "Not connected";
    case "channel_needed":
      return `Pick a channel (server ${serverText(t)})`;
    case "connected":
      return `Connected to ${channelText(t)} in ${serverText(t)}`;
    case "disconnected":
      return "Discord disconnected";
  }
}

/** The target in `--json` results. */
export function targetJson(t: DiscordTarget): Record<string, unknown> {
  const orNull = (s: string) => s || null;
  return {
    state: t.state,
    guild_id: orNull(t.guild_id),
    guild_name: orNull(t.guild_name),
    channel_id: orNull(t.channel_id),
    channel_name: orNull(t.channel_name),
    label: orNull(t.label),
    hours: t.hours,
    share_transcript: t.share_transcript,
    connect_time: orNull(t.connect_time),
    last_test_time: orNull(t.last_test_time),
    check_time: orNull(t.check_time),
    problem: orNull(t.problem),
  };
}

/** @returns A time as `2026-11-14 09:30 UTC`, or `never` when unset or unreadable. */
function when(ts: string): string {
  if (!ts) return "never";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "never" : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The target, for a person. */
function targetText(site: string, t: DiscordTarget): string {
  const row = (name: string, value: string) => `  ${name.padEnd(17)} ${value}`;
  const head = `Discord handoff for site ${bold(site)}`;
  if (t.state === "not_connected") {
    return [head, row("State", "Not connected"), "", "`nxis agents handoff discord connect` connects your Discord server."].join("\n");
  }
  const lines = [head, row("State", stateText(t))];
  if (t.state === "disconnected") {
    lines.push(row("Problem", t.problem ? plainText(t.problem) : "NxisAI's bot can no longer reach the channel."));
    if (t.channel_id) lines.push(row("Channel", `${channelText(t)} in ${serverText(t)}`));
  }
  lines.push(
    row("Visitors read", `"${plainText(t.label || DEFAULT_LABEL)}"`),
    row("Hours", hoursText(t.hours)),
    row("Transcript", t.share_transcript ? "the visitor's recent turns are posted in the thread" : "not shared: only the handoff summary"),
    row("Last test", when(t.last_test_time)),
  );
  if (t.state === "channel_needed") {
    lines.push("", "Pick the channel handoffs open in: `nxis agents handoff discord connect --channel <name>`.");
  } else if (t.state === "disconnected") {
    lines.push(
      "",
      "Add the bot back with `nxis agents handoff discord connect`, or pick another channel with `--channel <name>`.",
    );
  }
  return lines.join("\n");
}

// ── A write whose answer was lost ───────────────────────────────────────

/** @returns Whether a write failed because the service was starting, and may have run anyway. */
function lostAnswer(err: unknown): err is CliError {
  return err instanceof CliError && err.reason === "starting_up" && err.details["may_have_run"] === true;
}

/**
 * Makes a write once, and when its answer is lost while the service is starting, reads the target
 * back and decides from it what happened. The write is never sent again.
 *
 * @param settle - What the target as read back says: the write's result when it shows the write
 * went through, or null when it doesn't.
 * @param unconfirmed - What to say when it doesn't, or the target can't be read.
 * @throws CliError `not_confirmed` (exit 1), with the target as read back (or null), and whatever
 * the write throws otherwise.
 */
async function writeOnce<T>(
  ctx: Ctx,
  t: Target,
  deps: HandoffDeps,
  write: (startingUp: StartingUp) => Promise<T>,
  settle: (after: DiscordTarget) => T | null,
  unconfirmed: string,
): Promise<T> {
  const startingUp = startingUpFor(ctx, deps);
  try {
    return await write(startingUp);
  } catch (err) {
    if (!lostAnswer(err)) throw err;
  }
  startingUp.onRetry?.({ retry: 0, delayMs: 0, status: 0 });
  let after: DiscordTarget | null = null;
  try {
    after = await getDiscordHandoff(ctx.config, t.token, t.orgId, t.siteId, startingUp);
  } catch (err) {
    if (!(err instanceof CliError) || err.exitCode === ExitCode.NOT_AUTHORIZED) throw err;
  }
  const settled = after ? settle(after) : null;
  if (settled !== null) return settled;
  throw failed(unconfirmed, "not_confirmed", {
    org: t.orgId,
    site: t.siteId,
    discord: after ? targetJson(after) : null,
  });
}

// ── status ──────────────────────────────────────────────────────────────

/** Runs `nxis agents handoff discord status`: where the site's Discord handoff stands. */
export async function cmdDiscordStatus(ctx: Ctx, deps: HandoffDeps = {}): Promise<void> {
  const t = await target(ctx);
  const d = await getDiscordHandoff(ctx.config, t.token, t.orgId, t.siteId, startingUpFor(ctx, deps));
  ctx.io.emit({ ok: true, org: t.orgId, site: t.siteId, discord: targetJson(d) }, () => targetText(t.siteId, d));
}

// ── test ────────────────────────────────────────────────────────────────

/**
 * Runs `nxis agents handoff discord test`: posts one test message in the channel.
 *
 * @throws CliError `discord_not_connected` or `channel_needed` (exit 2) before anything is sent,
 * when there is nowhere to post; `discord_test_failed` (exit 1) with the service's `problem` when it
 * wasn't sent; `not_confirmed` (exit 1) when the answer was lost and the target doesn't show a new
 * test.
 */
export async function cmdDiscordTest(ctx: Ctx, deps: HandoffDeps = {}): Promise<void> {
  const t = await target(ctx);
  const before = await getDiscordHandoff(ctx.config, t.token, t.orgId, t.siteId, startingUpFor(ctx, deps));
  if (before.state === "not_connected") {
    throw needsUser(
      "No Discord server is connected yet. `nxis agents handoff discord connect` connects one.",
      "discord_not_connected",
      { org: t.orgId, site: t.siteId },
    );
  }
  if (before.state === "channel_needed") {
    throw needsUser(
      "Pick a channel first: `nxis agents handoff discord connect --channel <name>`.",
      "channel_needed",
      { org: t.orgId, site: t.siteId },
    );
  }
  const where = `${channelText(before)} in ${serverText(before)}`;
  const result = await writeOnce(
    ctx,
    t,
    deps,
    (startingUp) => testDiscordHandoff(ctx.config, t.token, t.orgId, t.siteId, startingUp),
    (after) =>
      after.last_test_time && after.last_test_time !== before.last_test_time
        ? { sent: true, problem: "" }
        : after.state === "disconnected" && after.problem && after.problem !== before.problem
          ? { sent: false, problem: after.problem }
          : null,
    `NxisAI didn't confirm whether the test message was sent. Look in ${where} before sending another.`,
  );
  if (!result.sent) {
    throw failed(
      `The test message wasn't sent to ${where}: ${result.problem ? plainText(result.problem) : "Discord refused it."}`,
      "discord_test_failed",
      { org: t.orgId, site: t.siteId, sent: false, problem: result.problem || null },
    );
  }
  ctx.io.emit(
    { ok: true, org: t.orgId, site: t.siteId, sent: true, channel_id: before.channel_id, channel_name: before.channel_name || null },
    () => `Test message sent to ${where}. Your team should see it there now.`,
  );
}

// ── disconnect ──────────────────────────────────────────────────────────

/**
 * Runs `nxis agents handoff discord disconnect`: the site stops handing visitors to Discord.
 *
 * @throws CliError `confirmation_required` or `cancelled` (exit 2) without a yes; `dry_run` with the
 * request that would be sent; `not_confirmed` (exit 1) when the answer was lost and the site is
 * still connected.
 */
export async function cmdDiscordDisconnect(ctx: Ctx, args: { yes?: boolean } = {}, deps: HandoffDeps = {}): Promise<void> {
  const t = await target(ctx);
  const before = await getDiscordHandoff(ctx.config, t.token, t.orgId, t.siteId, startingUpFor(ctx, deps));
  if (before.state === "not_connected") {
    ctx.io.emit({ ok: true, org: t.orgId, site: t.siteId, changed: false, discord: targetJson(before) }, () =>
      "No Discord server is connected; nothing changed.",
    );
    return;
  }
  if (!args.yes && !isDryRun()) {
    await confirmOrStop(deps.asker ?? terminalAsker, {
      summary:
        `${bold("Disconnect Discord")}\n  Site ${t.siteId}: ${stateText(before)}.\n` +
        "  The Support Agent stops offering your team; threads already in your server stay there.",
      needsYes: "This stops handoffs to the site's Discord server, so it needs a yes. Ask the user, then run again with --yes.",
      question: `Disconnect site ${t.siteId} from ${serverText(before)}?`,
      cancelled: "Cancelled. Nothing changed.",
      details: { org: t.orgId, site: t.siteId, discord: targetJson(before) },
    });
  }
  const after = await writeOnce(
    ctx,
    t,
    deps,
    (startingUp) => disconnectDiscordHandoff(ctx.config, t.token, t.orgId, t.siteId, startingUp),
    (read) => (read.state === "not_connected" ? read : null),
    `NxisAI didn't confirm the disconnect, and ${serverText(before)} is still connected. Run the same command again.`,
  );
  ctx.io.emit({ ok: true, org: t.orgId, site: t.siteId, changed: true, discord: targetJson(after) }, () =>
    `Disconnected from ${serverText(before)}. Threads already there stay; NxisAI's bot leaves the server unless another ` +
      "of your sites uses it.",
  );
}

// ── connect ─────────────────────────────────────────────────────────────

/** Options for `nxis agents handoff discord connect`. */
export interface ConnectArgs {
  /** A channel id, `#name` or `name`. */
  channel?: string;
  label?: string;
  /** The `--hours` spec; `always` clears them. */
  hours?: string;
  timeZone?: string;
  shareTranscript?: boolean;
  /** Print the install link without opening a browser. */
  noOpen?: boolean;
  /** Print the install link and stop (exit 2) rather than wait. */
  noWait?: boolean;
  /** The address of the page Discord sent the browser back to, to complete the connection from. */
  callbackUrl?: string;
}

/** @returns A channel id from `<#id>` or a bare id, or undefined for a name. */
function channelIdIn(input: string): string | undefined {
  const s = input.trim();
  const mention = /^<#(\d{17,20})>$/.exec(s);
  if (mention) return mention[1];
  return DISCORD_ID.test(s) ? s : undefined;
}

/**
 * The channel a `--channel` value names: by id, or by name (`#support` or `support`, any case)
 * among the server's text channels.
 *
 * @throws CliError `channel_not_found` or `ambiguous_channel` (exit 1), with the channels.
 */
export function resolveChannel(input: string, channels: DiscordChannel[]): DiscordChannel {
  const id = channelIdIn(input);
  if (id) return channels.find((c) => c.id === id) ?? { id, name: "", category: "" };
  const name = input.trim().replace(/^#/, "").toLowerCase();
  const matches = channels.filter((c) => c.name.toLowerCase() === name);
  const list = channels.map(channelJson);
  if (matches.length === 1) return matches[0] as DiscordChannel;
  if (!matches.length) {
    const some = channels.slice(0, 10).map((c) => `#${plainText(c.name)}`).join(", ");
    throw failed(
      `The server has no text channel called #${plainText(name)} that NxisAI's bot can see.` +
        (some ? ` Its channels: ${some}${channels.length > 10 ? ", …" : ""}.` : ""),
      "channel_not_found",
      { channel: plainText(input), channels: list },
    );
  }
  throw failed(
    `More than one channel is called #${plainText(name)}: ` +
      matches.map((c) => `${c.id}${c.category ? ` (in ${plainText(c.category)})` : ""}`).join(", ") +
      ". Pass the channel's id to --channel.",
    "ambiguous_channel",
    { channel: plainText(input), channels: matches.map(channelJson) },
  );
}

/** A channel in `--json` results. */
export function channelJson(c: DiscordChannel): Record<string, unknown> {
  return { id: c.id, name: c.name, category: c.category || null };
}

/**
 * Reads the address of the page Discord sent the browser back to: its `code`, `state` and
 * `guild_id`. Nothing from it is printed: the code works once, and is the owner's.
 *
 * @throws CliError `discord_install_declined` (exit 2) when Discord says the bot wasn't added;
 * `invalid_callback_url` (exit 1) for an address without the three.
 */
export function parseCallbackUrl(input: string): DiscordCallback {
  let q: URLSearchParams;
  try {
    q = new URL(input.trim()).searchParams;
  } catch {
    throw failed(
      "--callback-url takes the whole address of the page Discord opened after you added the bot, starting with https://.",
      "invalid_callback_url",
    );
  }
  if (q.get("error")) {
    throw needsUser(
      "Discord says the bot wasn't added to a server. Run `nxis agents handoff discord connect` again, and pick a server.",
      "discord_install_declined",
      { error: plainText(q.get("error") ?? "") },
    );
  }
  const state = q.get("state") ?? "";
  const code = q.get("code") ?? "";
  const guild = q.get("guild_id") ?? "";
  if (!state || !code || !DISCORD_ID.test(guild)) {
    throw failed(
      "That address doesn't have what Discord sends back (code, state and guild_id). Copy the whole address of the page " +
        "Discord opened after you added the bot.",
      "invalid_callback_url",
    );
  }
  return { state, code, guild_id: guild };
}

/** Sleeps, or stops early when the signal aborts. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}

/** Whether a failed read is worth another try while waiting: the network, or the service starting. */
function transient(err: unknown): boolean {
  if (!(err instanceof CliError)) return false;
  if (err.reason === "network" || err.reason === "timeout" || err.reason === "starting_up") return true;
  const status = err.details["status"];
  return err.reason === "request_failed" && typeof status === "number" && status >= 500;
}

/** How a wait for the install ended. */
type WaitEnd = { done: DiscordTarget } | { stopped: "expired" | "cancelled" };

/**
 * Waits until the owner has added the bot: until the target leaves `not_connected`, or, for a site
 * whose bot was lost, until it is connected again (a newer connect time).
 *
 * @returns The target once added; `expired` once the link expires; `cancelled` on Ctrl-C or when
 * `signal` aborts.
 * @throws CliError whatever reading the target throws that is not worth retrying.
 */
async function waitForInstall(
  ctx: Ctx,
  t: Target,
  before: DiscordTarget,
  start: DiscordConnectStart,
  deps: HandoffDeps,
  signal?: AbortSignal,
): Promise<WaitEnd> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? abortableSleep;
  const pollMs = deps.pollMs ?? POLL_MS;
  const begun = now();
  const expires = Date.parse(start.expire_time);
  const deadline = Number.isFinite(expires) && expires > begun ? Math.min(expires, begun + 2 * DEFAULT_WAIT_MS) : begun + DEFAULT_WAIT_MS;
  const startingUp = startingUpFor(ctx, deps);

  const stop = new AbortController();
  const onSigint = () => stop.abort();
  const onAbort = () => stop.abort();
  process.once("SIGINT", onSigint);
  deps.signal?.addEventListener("abort", onAbort);
  signal?.addEventListener("abort", onAbort);
  if (deps.signal?.aborted || signal?.aborted) stop.abort();
  let lastNote = begun;
  try {
    for (;;) {
      if (stop.signal.aborted) return { stopped: "cancelled" };
      let cur: DiscordTarget | null = null;
      try {
        cur = await getDiscordHandoff(ctx.config, t.token, t.orgId, t.siteId, startingUp);
      } catch (err) {
        if (!transient(err)) throw err;
      }
      if (cur && cur.state !== "not_connected" && (before.state === "not_connected" || cur.connect_time !== before.connect_time)) {
        return { done: cur };
      }
      const left = deadline - now();
      if (left <= 0) return { stopped: "expired" };
      if (now() - lastNote >= 60_000) {
        lastNote = now();
        ctx.io.note(`Still waiting for the bot to be added (${Math.round((lastNote - begun) / 60_000)}m). Ctrl-C stops waiting.`);
      }
      await sleep(Math.min(pollMs, left), stop.signal);
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
    deps.signal?.removeEventListener("abort", onAbort);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** What to do when the page after Discord didn't connect the site, for a person or an agent. */
const CALLBACK_HINT =
  "If the page Discord opened afterwards didn't finish connecting, run `nxis agents handoff discord connect " +
  "--callback-url '<that page's address>'`.";

/**
 * Asks on the terminal which channel handoffs open in.
 *
 * @returns The channel picked, or undefined when the user skips.
 */
async function pickChannel(ctx: Ctx, asker: Asker, server: string, channels: DiscordChannel[]): Promise<DiscordChannel | undefined> {
  const width = String(channels.length).length;
  process.stderr.write(
    `Text channels in ${server}:\n` +
      channels
        .map((c, i) => `  ${String(i + 1).padStart(width)}  #${plainText(c.name)}${c.category ? dim(`  (${plainText(c.category)})`) : ""}`)
        .join("\n") +
      "\n",
  );
  for (let tries = 0; tries < 3; tries++) {
    const answer = (await asker.ask?.("Which channel should handoffs open in? A number or a name (Enter to skip):")) ?? "";
    if (!answer) return undefined;
    if (/^\d+$/.test(answer) && Number(answer) >= 1 && Number(answer) <= channels.length && !DISCORD_ID.test(answer)) {
      return channels[Number(answer) - 1];
    }
    try {
      return resolveChannel(answer, channels);
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      ctx.io.note(err.message);
    }
  }
  return undefined;
}

/** @returns Whether two settings would store the same. */
function sameSettings(a: DiscordSettings, b: DiscordSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Connects the server: from `--callback-url`, or by the install link and the wait.
 *
 * @returns The target once connected, and the start when one was made.
 */
async function install(
  ctx: Ctx,
  t: Target,
  cur: DiscordTarget,
  args: ConnectArgs,
  deps: HandoffDeps,
): Promise<{ target: DiscordTarget; start: DiscordConnectStart | null }> {
  const facts = { org: t.orgId, site: t.siteId };

  if (args.callbackUrl !== undefined) {
    const cb = parseCallbackUrl(args.callbackUrl);
    const connected = (after: DiscordTarget) => (after.state !== "not_connected" && after.connect_time !== cur.connect_time ? after : null);
    let done: DiscordTarget;
    try {
      done = await writeOnce(
        ctx,
        t,
        deps,
        (startingUp) => completeDiscordConnect(ctx.config, t.token, t.orgId, t.siteId, cb, startingUp),
        connected,
        "NxisAI didn't confirm the connection, and Discord isn't connected yet. Run `nxis agents handoff discord connect` " +
          "again for a new link.",
      );
    } catch (err) {
      // Discord's code works once: when the dashboard's page used it first, the site is connected already.
      if (!(err instanceof CliError) || err.reason !== "discord_not_ready") throw err;
      const after = await getDiscordHandoff(ctx.config, t.token, t.orgId, t.siteId, startingUpFor(ctx, deps)).catch(() => null);
      const already = after && connected(after);
      if (!already) throw err;
      done = already;
    }
    ctx.io.note(`Added to ${serverText(done)}.`);
    return { target: done, start: null };
  }

  const start = await startDiscordConnect(ctx.config, t.token, t.orgId, t.siteId, startingUpFor(ctx, deps));
  const linkFacts = { ...facts, install_url: start.install_url, expire_time: start.expire_time || null };
  const guide = deps.guide;

  // Through an agent: the link goes to the user over elicitation, and the call waits.
  if (guide?.kind === "agent") {
    if (!guide.interactive || args.noWait) {
      throw needsUser(
        `Show the user this link to add NxisAI's bot to their Discord server (it works for 10 minutes): ${start.install_url} ` +
          "Once they have added it, call nxis_connect_discord_handoff again with the channel.",
        "discord_install_pending",
        linkFacts,
      );
    }
    const answer = await guide.visit({
      message:
        "Add NxisAI's bot to your Discord server, so the Support Agent can hand visitors to your team there. Pick the " +
        "server on Discord's page and approve. This waits until it's added (the link works for 10 minutes).",
      url: start.install_url,
      until: async (signal) => {
        const end = await waitForInstall(ctx, t, cur, start, deps, signal);
        return "done" in end ? end.done : null;
      },
    });
    if (!answer.ok) throw refused(guide, answer.why, "The bot wasn't added, so nothing was changed.", linkFacts);
    if (!answer.value) {
      throw needsUser(
        "The link expired before the bot was added to a server. Call nxis_connect_discord_handoff again for a new one.",
        "discord_connect_timeout",
        linkFacts,
      );
    }
    return { target: answer.value, start };
  }

  ctx.io.note("");
  ctx.io.note(`  Add NxisAI's bot to your Discord server: ${start.install_url}`);
  ctx.io.note("");
  if (args.noWait) {
    throw needsUser(
      `Open ${start.install_url} and add NxisAI's bot to your Discord server (the link works for 10 minutes). ` +
        "Then `nxis agents handoff discord connect --channel <name>` picks the channel.",
      "discord_install_pending",
      linkFacts,
    );
  }
  ctx.io.event?.({ ok: true, event: "install_url", ...linkFacts });
  if (!args.noOpen) (deps.open ?? openUrl)(start.install_url);
  ctx.io.note("Waiting for you to finish in the browser. The link works for 10 minutes; Ctrl-C stops waiting.");
  const end = await waitForInstall(ctx, t, cur, start, deps);
  if ("stopped" in end) {
    throw needsUser(
      end.stopped === "expired"
        ? `The link expired before the bot was added to a server. Run \`nxis agents handoff discord connect\` again for a new one. ${CALLBACK_HINT}`
        : "Stopped waiting. If you finish adding the bot in the browser, `nxis agents handoff discord status` shows it, " +
            `and \`nxis agents handoff discord connect --channel <name>\` picks the channel. ${CALLBACK_HINT}`,
      end.stopped === "expired" ? "discord_connect_timeout" : "cancelled",
      linkFacts,
    );
  }
  ctx.io.note(`Added to ${serverText(end.done)}.`);
  return { target: end.done, start };
}

/**
 * The channel to set: `--channel`, or the person's pick (a terminal, or the user through an agent),
 * or none.
 */
async function chooseChannel(
  ctx: Ctx,
  cur: DiscordTarget,
  args: ConnectArgs,
  deps: HandoffDeps,
  channelsOf: () => Promise<DiscordChannel[]>,
): Promise<DiscordChannel | undefined> {
  if (args.channel !== undefined) {
    return channelIdIn(args.channel) ? resolveChannel(args.channel, []) : resolveChannel(args.channel, await channelsOf());
  }
  if (cur.channel_id) return undefined;
  const guide = deps.guide;
  if (guide?.kind === "agent") {
    if (!guide.interactive) return undefined;
    const list = await channelsOf();
    if (!list.length) return undefined;
    const answer = await guide.choose({
      title: "Channel",
      message: `Which channel in ${serverText(cur)} should visitors' handoffs open in? Your team answers them there.`,
      options: list.map((c) => ({ value: c, label: `#${plainText(c.name)}${c.category ? ` (${plainText(c.category)})` : ""}` })),
    });
    return answer.ok ? answer.value : undefined;
  }
  const asker = deps.asker ?? terminalAsker;
  if (asker.interactive && asker.ask && !ctx.io.json) {
    const list = await channelsOf();
    if (list.length) return pickChannel(ctx, asker, serverText(cur), list);
  }
  return undefined;
}

/**
 * Runs `nxis agents handoff discord connect`.
 *
 * @remarks
 * Not connected (or the bot lost, with no `--channel`): starts connecting, prints the link (and
 * opens it unless `--no-open`), and waits for the owner to finish, polling every few seconds until
 * the link expires. With `--callback-url`, completes the connection from the page Discord opened
 * instead. Then, or straight away for a connected server, sets the channel and the other settings
 * given.
 *
 * @throws CliError `label_too_long`, `invalid_hours`, `invalid_time_zone`, `missing_time_zone`,
 * `missing_hours`, `invalid_callback_url` (exit 1, before anything is sent);
 * `discord_install_pending` (exit 2) with `--no-wait`; `discord_connect_timeout` or `cancelled`
 * (exit 2) while waiting; `discord_install_declined` (exit 2); `channel_not_found` or
 * `ambiguous_channel` (exit 1); `channel_needed` (exit 2, with the channels) when the server is
 * connected and no channel was picked; `not_confirmed` (exit 1) when a write's answer was lost; and
 * whatever the service refuses.
 */
export async function cmdDiscordConnect(ctx: Ctx, args: ConnectArgs = {}, deps: HandoffDeps = {}): Promise<void> {
  const label = args.label?.trim();
  if (label !== undefined && [...label].length > LABEL_MAX) {
    throw failed(`--label is at most ${LABEL_MAX} characters (got ${[...label].length}).`, "label_too_long", {
      limit: LABEL_MAX,
      length: [...label].length,
    });
  }
  // The spec and the zone are checked before anything is sent; whether a zone is needed, once the
  // hours as stored are read.
  hoursAfter(args.hours, args.timeZone, { time_zone: "UTC", weekly: [], exceptions: [] });
  if (args.channel !== undefined && !args.channel.trim().replace(/^#/, "")) {
    throw failed(`Which channel? ${USAGE.connect}.`, "missing_channel");
  }
  if (args.callbackUrl !== undefined) parseCallbackUrl(args.callbackUrl);

  const t = await target(ctx);
  let cur = await getDiscordHandoff(ctx.config, t.token, t.orgId, t.siteId, startingUpFor(ctx, deps));
  const installing =
    args.callbackUrl !== undefined || cur.state === "not_connected" || (cur.state === "disconnected" && args.channel === undefined);
  let start: DiscordConnectStart | null = null;
  if (installing) ({ target: cur, start } = await install(ctx, t, cur, args, deps));

  // The channel.
  let channels: DiscordChannel[] | null = null;
  const channelsOf = async () => (channels ??= await listDiscordChannels(ctx.config, t.token, t.orgId, t.siteId, startingUpFor(ctx, deps)));
  const channel = await chooseChannel(ctx, cur, args, deps, channelsOf);

  const before = settingsOf(cur);
  const hours = hoursAfter(args.hours, args.timeZone, cur.hours);
  const next: DiscordSettings = {
    channel_id: channel?.id ?? before.channel_id,
    label: label ?? before.label,
    hours: hours === undefined ? before.hours : hours,
    share_transcript: args.shareTranscript ?? before.share_transcript,
  };
  const changed = !sameSettings(before, next);
  if (changed) {
    cur = await writeOnce(
      ctx,
      t,
      deps,
      (startingUp) => updateDiscordHandoff(ctx.config, t.token, t.orgId, t.siteId, next, startingUp),
      (after) => (sameSettings(settingsOf(after), next) ? after : null),
      "NxisAI didn't confirm the change, and it isn't saved. Run the same command again.",
    );
  }

  const facts = {
    org: t.orgId,
    site: t.siteId,
    installed: installing,
    ...(start ? { install_url: start.install_url } : {}),
    changed,
    discord: targetJson(cur),
  };

  if (!cur.channel_id) {
    const list = await channelsOf().catch(() => [] as DiscordChannel[]);
    const names = list.slice(0, 10).map((c) => `#${plainText(c.name)}`).join(", ");
    throw needsUser(
      `${serverText(cur)} is connected. Pick the channel handoffs open in: ` +
        "`nxis agents handoff discord connect --channel <name>`" +
        (names ? ` (its text channels: ${names}${list.length > 10 ? ", …" : ""}).` : "."),
      "channel_needed",
      { ...facts, channels: list.map(channelJson) },
    );
  }

  ctx.io.emit({ ok: true, ...facts }, () => {
    const head = installing ? `Connected to ${serverText(cur)}.` : changed ? "Saved." : "Already set; nothing changed.";
    const lines = [head, targetText(t.siteId, cur)];
    if (cur.state === "connected" && !cur.last_test_time) {
      lines.push("", "Send a test message to check it works: `nxis agents handoff discord test`.");
    }
    return lines.join("\n");
  });
}
