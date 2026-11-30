/**
 * Sites API: handing a Support Agent visitor to a person in the site's own Discord server.
 *
 * @remarks
 * The site's Discord target lives at `organizations/{org}/sites/{site}/discordHandoff`, with the
 * same routes and bodies the dashboard uses:
 *
 * | Call | Route | Body |
 * | --- | --- | --- |
 * | read | `GET …/discordHandoff` | |
 * | start | `POST …/discordHandoff:start` | `{}` → `{ installUrl, state, expireTime }` |
 * | complete | `POST …/discordHandoff:complete` | `{ state, code, guildId }` |
 * | channels | `GET …/discordHandoff/channels` | |
 * | update | `PATCH …/discordHandoff` | `{ name, channelId, label, hours?, shareTranscript }` |
 * | test | `POST …/discordHandoff:test` | `{}` → `{ sent, problem }` |
 * | disconnect | `POST …/discordHandoff:disconnect` | `{}` |
 *
 * Connecting starts with `:start`, whose link adds NxisAI's bot to the owner's server. Discord then
 * sends the browser to the dashboard's callback page, which completes it with `:complete`; when that
 * page couldn't, the CLI completes it from the page's address. Then the owner picks a text channel,
 * and may set a label, the team's hours and whether the visitor's recent turns are shared.
 *
 * Responses may name fields in snake_case or lowerCamelCase, and are read either way. Each target is
 * normalized to snake_case, which is also how `--json` names it.
 *
 * The update replaces the label, the hours and the transcript switch (an empty `channelId` keeps
 * the stored channel), so a change is made on the target as read, with the other fields sent back
 * as they were.
 *
 * A service that is still starting: the reads and `:start` (which stores nothing) are tried again,
 * on the shared policy in {@link request}. `:complete`, the update, `:test` and `:disconnect` are
 * never sent twice, since one whose answer was lost may already have run: they fail with
 * `starting_up` and `may_have_run`, and the command reads the target back to say what happened.
 *
 * The service's refusals are mapped onto the exit-code contract in {@link discordError}.
 */

import type { Config } from "../config.js";
import { CliError, failed, needsUser } from "../errors.js";
import { request, type StartingUpPolicy } from "../http.js";
import { plainText } from "../output.js";
import { camelKeys } from "./agent-config.js";

/** Where the target stands, from the service's `DiscordConnectionState`. */
export type DiscordState = "not_connected" | "channel_needed" | "connected" | "disconnected";

/** A range of a day, `HH:MM` on a 24-hour clock in the hours' time zone; `24:00` closes at midnight. */
export interface TimeRange {
  open: string;
  close: string;
}

/** The weekdays, as the CLI names them, Monday first. */
export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** The service's names for them, in the same order. */
const WEEKDAY_ENUM = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"] as const;

/** When the team answers. No weekly ranges: always. */
export interface OpeningHours {
  /** An IANA time zone, such as `America/New_York`. */
  time_zone: string;
  /** Each weekday at most once; a weekday not listed is closed. */
  weekly: Array<{ day: Weekday; ranges: TimeRange[] }>;
  /** Dates whose hours differ from their weekday's. Kept as they are; the dashboard edits them. */
  exceptions: Array<{ date: string; closed: boolean; ranges: TimeRange[] }>;
}

/** A site's Discord target, normalized. */
export interface DiscordTarget {
  /** `organizations/{org}/sites/{site}/discordHandoff` */
  name: string;
  state: DiscordState;
  guild_id: string;
  guild_name: string;
  channel_id: string;
  channel_name: string;
  /** What the visitor reads; empty means "Our team". */
  label: string;
  /** Null: always. */
  hours: OpeningHours | null;
  share_transcript: boolean;
  connect_time: string;
  last_test_time: string;
  check_time: string;
  /** With `disconnected`: what went wrong, in the service's words for the owner. */
  problem: string;
}

/** A text channel of the connected server. */
export interface DiscordChannel {
  id: string;
  name: string;
  /** The category it is listed under; empty when none. */
  category: string;
}

/** The answer to a start: the link to open, its signed state, and when it stops working. */
export interface DiscordConnectStart {
  install_url: string;
  /** Sent back with `:complete`. Signed by NxisAI; it names the site and who started. Not a secret. */
  state: string;
  expire_time: string;
}

/** What Discord sent the browser back with, as `:complete` takes it. */
export interface DiscordCallback {
  state: string;
  code: string;
  guild_id: string;
}

/** The answer to a test message. */
export interface DiscordTestResult {
  sent: boolean;
  problem: string;
}

/** What a visitor reads when no label is set. */
export const DEFAULT_LABEL = "Our team";

/** The label's length limit, as the service checks it. */
export const LABEL_MAX = 100;

/** A server or channel id: 17 to 20 digits. */
export const DISCORD_ID = /^\d{17,20}$/;

/** @returns The value when it is a plain object, else undefined. */
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** @returns The value as a string: "" for anything else. */
function text(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

/** @returns The state, from its enum name or number; an unknown value reads as not connected. */
export function stateOf(raw: unknown): DiscordState {
  const byNumber: Record<number, DiscordState> = { 1: "not_connected", 2: "channel_needed", 3: "connected", 4: "disconnected" };
  if (typeof raw === "number") return byNumber[raw] ?? "not_connected";
  switch (text(raw).toUpperCase()) {
    case "DISCORD_CHANNEL_NEEDED":
      return "channel_needed";
    case "DISCORD_CONNECTED":
      return "connected";
    case "DISCORD_DISCONNECTED":
      return "disconnected";
    default:
      return "not_connected";
  }
}

/** @returns A weekday from its enum name (`MONDAY`) or number (1 is Monday); undefined otherwise. */
function weekdayOf(raw: unknown): Weekday | undefined {
  if (typeof raw === "number") return WEEKDAYS[raw - 1];
  const i = WEEKDAY_ENUM.indexOf(text(raw).toUpperCase() as (typeof WEEKDAY_ENUM)[number]);
  return i >= 0 ? WEEKDAYS[i] : undefined;
}

/** @returns The ranges of a day, normalized. */
function rangesOf(raw: unknown): TimeRange[] {
  return Array.isArray(raw) ? raw.map((r) => ({ open: text(object(r)?.["open"]), close: text(object(r)?.["close"]) })) : [];
}

/** @returns The hours, normalized; null when unset, or set without a time zone or any range. */
export function parseHours(raw: unknown): OpeningHours | null {
  const h = object(raw);
  if (!h) return null;
  const weekly = (Array.isArray(h["weekly"]) ? h["weekly"] : []).flatMap((d) => {
    const day = weekdayOf(object(d)?.["day"]);
    return day ? [{ day, ranges: rangesOf(object(d)?.["ranges"]) }] : [];
  });
  const exceptions = (Array.isArray(h["exceptions"]) ? h["exceptions"] : []).map((e) => ({
    date: text(object(e)?.["date"]),
    closed: object(e)?.["closed"] === true,
    ranges: rangesOf(object(e)?.["ranges"]),
  }));
  const timeZone = text(h["timeZone"]);
  if (!timeZone && !weekly.length && !exceptions.length) return null;
  return { time_zone: timeZone, weekly, exceptions };
}

/**
 * @returns The hours as the service takes them (lowerCamelCase, weekdays by enum name), or null to
 * clear them. A closed date is sent without ranges, an open one without `closed`.
 */
export function hoursBody(hours: OpeningHours | null): Record<string, unknown> | null {
  if (!hours) return null;
  const ranges = (r: TimeRange[]) => r.map((x) => ({ open: x.open, close: x.close }));
  return {
    timeZone: hours.time_zone,
    weekly: hours.weekly.map((d) => ({ day: WEEKDAY_ENUM[WEEKDAYS.indexOf(d.day)], ranges: ranges(d.ranges) })),
    exceptions: hours.exceptions.map((x) => (x.closed ? { date: x.date, closed: true } : { date: x.date, ranges: ranges(x.ranges) })),
  };
}

/** @returns A target as the service answered it, normalized. */
export function parseTarget(raw: unknown, fallbackName = ""): DiscordTarget {
  const t = object(camelKeys(raw)) ?? {};
  return {
    name: text(t["name"]) || fallbackName,
    state: stateOf(t["state"]),
    guild_id: text(t["guildId"]),
    guild_name: text(t["guildName"]),
    channel_id: text(t["channelId"]),
    channel_name: text(t["channelName"]),
    label: text(t["label"]),
    hours: parseHours(t["hours"]),
    share_transcript: t["shareTranscript"] === true,
    connect_time: text(t["connectTime"]),
    last_test_time: text(t["lastTestTime"]),
    check_time: text(t["checkTime"]),
    problem: text(t["problem"]),
  };
}

/** @returns The target's resource name. */
export function targetName(orgId: string, siteId: string): string {
  return `organizations/${orgId}/sites/${siteId}/discordHandoff`;
}

/** @returns `…/v1/organizations/{org}/sites/{site}/discordHandoff`. */
function targetUrl(config: Config, orgId: string, siteId: string): string {
  return `${config.endpoints.sites}/v1/organizations/${encodeURIComponent(orgId)}/sites/${encodeURIComponent(siteId)}/discordHandoff`;
}

/** gRPC status codes the service's error bodies carry. */
const RPC = { INVALID_ARGUMENT: 3, NOT_FOUND: 5, FAILED_PRECONDITION: 9 } as const;

/**
 * Maps one of the service's refusals onto the exit-code contract.
 *
 * @remarks
 * - A wrong state (no server connected yet, no channel picked, the link expired, or Discord not set
 *   up for this NxisAI environment) is `discord_not_ready`, exit 2: something for the owner to do,
 *   not to retry.
 * - A bad field is `invalid_argument`, exit 1, with the service's message.
 * - No such site is `discord_handoff_not_found`, exit 1.
 * - Not permitted (another organization's site, or a connection started for another site or by
 *   someone else) is already `forbidden`, exit 3, from {@link request}.
 * - Still starting is already `starting_up`, exit 1, from {@link request}.
 *
 * @returns The error to throw: the mapped one, or the error as it was.
 */
export function discordError(err: unknown, siteId: string): unknown {
  if (!(err instanceof CliError) || err.reason !== "request_failed") return err;
  const status = err.details["status"];
  const code = err.details["rpc_code"];
  const message = plainText(err.message);
  if (code === RPC.FAILED_PRECONDITION || status === 412) {
    return needsUser(message, "discord_not_ready", { site: siteId });
  }
  if (code === RPC.INVALID_ARGUMENT || status === 400) return failed(message, "invalid_argument", { site: siteId });
  if (code === RPC.NOT_FOUND || status === 404) {
    return failed(
      `NxisAI found no site ${siteId} in this organization. Check --site, or \`nxis sites list\`.`,
      "discord_handoff_not_found",
      { site: siteId },
    );
  }
  return err;
}

/** How a call treats a service that is still starting: the note to show, and a clock in tests. */
export type StartingUp = Omit<StartingUpPolicy, "mode">;

/** One call to the service, with its refusals mapped by {@link discordError}. */
async function call(
  config: Config,
  token: string,
  orgId: string,
  siteId: string,
  route: { suffix: string; method: "GET" | "POST" | "PATCH"; body?: unknown; safe: boolean },
  startingUp: StartingUp = {},
): Promise<Record<string, unknown>> {
  try {
    const raw = await request<unknown>(`${targetUrl(config, orgId, siteId)}${route.suffix}`, {
      method: route.method,
      token,
      ...(route.body !== undefined ? { body: route.body } : {}),
      startingUp: { ...startingUp, mode: route.safe ? "retry" : "report" },
    });
    return object(camelKeys(raw)) ?? {};
  } catch (err) {
    throw discordError(err, siteId);
  }
}

/** The site's Discord target. With a channel set, the service re-checks the bot's access first. */
export async function getDiscordHandoff(
  config: Config,
  token: string,
  orgId: string,
  siteId: string,
  startingUp?: StartingUp,
): Promise<DiscordTarget> {
  const raw = await call(config, token, orgId, siteId, { suffix: "", method: "GET", safe: true }, startingUp);
  return parseTarget(raw, targetName(orgId, siteId));
}

/** @returns Whether a link is Discord's own https page: the only kind the CLI shows as the install. */
export function isDiscordUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "discord.com" || u.hostname.endsWith(".discord.com"));
  } catch {
    return false;
  }
}

/**
 * Starts connecting: the link that adds NxisAI's bot to the owner's server, good for 10 minutes.
 * Safe to repeat (it stores nothing), so it is tried again while the service is starting.
 *
 * @throws CliError `bad_response` (exit 1) for an answer without a link, or with a link that isn't
 * Discord's.
 */
export async function startDiscordConnect(
  config: Config,
  token: string,
  orgId: string,
  siteId: string,
  startingUp?: StartingUp,
): Promise<DiscordConnectStart> {
  const raw = await call(config, token, orgId, siteId, { suffix: ":start", method: "POST", body: {}, safe: true }, startingUp);
  const installUrl = text(raw["installUrl"]);
  if (!installUrl) throw failed("NxisAI answered without an install link. Try again.", "bad_response", { site: siteId });
  if (!isDiscordUrl(installUrl)) {
    throw failed("NxisAI answered with an install link that isn't Discord's, so it isn't shown. Try again.", "bad_response", {
      site: siteId,
    });
  }
  return { install_url: installUrl, state: text(raw["state"]), expire_time: text(raw["expireTime"]) };
}

/**
 * Finishes connecting with what Discord sent the browser back with. Never sent twice: Discord's
 * code works once.
 */
export async function completeDiscordConnect(
  config: Config,
  token: string,
  orgId: string,
  siteId: string,
  cb: DiscordCallback,
  startingUp?: StartingUp,
): Promise<DiscordTarget> {
  const body = { state: cb.state, code: cb.code, guildId: cb.guild_id };
  const raw = await call(config, token, orgId, siteId, { suffix: ":complete", method: "POST", body, safe: false }, startingUp);
  return parseTarget(raw, targetName(orgId, siteId));
}

/** The connected server's text channels, in Discord's order. */
export async function listDiscordChannels(
  config: Config,
  token: string,
  orgId: string,
  siteId: string,
  startingUp?: StartingUp,
): Promise<DiscordChannel[]> {
  const raw = await call(config, token, orgId, siteId, { suffix: "/channels", method: "GET", safe: true }, startingUp);
  const list = Array.isArray(raw["channels"]) ? raw["channels"] : [];
  return list
    .map((c) => ({ id: text(object(c)?.["id"]), name: text(object(c)?.["name"]), category: text(object(c)?.["category"]) }))
    .filter((c) => c.id);
}

/** The fields an update sets. */
export interface DiscordSettings {
  channel_id: string;
  label: string;
  hours: OpeningHours | null;
  share_transcript: boolean;
}

/** @returns The settable fields of a target, as read. */
export function settingsOf(t: DiscordTarget): DiscordSettings {
  return { channel_id: t.channel_id, label: t.label, hours: t.hours, share_transcript: t.share_transcript };
}

/** @returns The update's body: `{ name, channelId, label, hours?, shareTranscript }`; no hours, none sent. */
export function updateBody(name: string, s: DiscordSettings): Record<string, unknown> {
  return {
    name,
    channelId: s.channel_id,
    label: s.label,
    ...(s.hours ? { hours: hoursBody(s.hours) } : {}),
    shareTranscript: s.share_transcript,
  };
}

/** Sets the channel, the label, the hours and the transcript switch, as given. @returns The target as stored. */
export async function updateDiscordHandoff(
  config: Config,
  token: string,
  orgId: string,
  siteId: string,
  s: DiscordSettings,
  startingUp?: StartingUp,
): Promise<DiscordTarget> {
  const name = targetName(orgId, siteId);
  const raw = await call(config, token, orgId, siteId, { suffix: "", method: "PATCH", body: updateBody(name, s), safe: false }, startingUp);
  return parseTarget(raw, name);
}

/** Posts one test message in the channel. Never sent twice: a repeat posts a second message. */
export async function testDiscordHandoff(
  config: Config,
  token: string,
  orgId: string,
  siteId: string,
  startingUp?: StartingUp,
): Promise<DiscordTestResult> {
  const raw = await call(config, token, orgId, siteId, { suffix: ":test", method: "POST", body: {}, safe: false }, startingUp);
  return { sent: raw["sent"] === true, problem: text(raw["problem"]) };
}

/** Disconnects the site from its server. @returns The target, not connected. */
export async function disconnectDiscordHandoff(
  config: Config,
  token: string,
  orgId: string,
  siteId: string,
  startingUp?: StartingUp,
): Promise<DiscordTarget> {
  const raw = await call(config, token, orgId, siteId, { suffix: ":disconnect", method: "POST", body: {}, safe: false }, startingUp);
  return parseTarget(raw, targetName(orgId, siteId));
}
