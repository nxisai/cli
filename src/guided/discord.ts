/**
 * The Support Agent's Discord handoff, through `nxis mcp serve`: what the Discord tools run, the
 * next step each refusal points to, and what the server asks the user before a write.
 *
 * @remarks
 * Every tool runs the `nxis agents handoff discord` command's own code and returns the object its
 * `--json` prints, so a terminal and an agent see the same facts. The differences:
 *
 * - Connecting puts Discord's install link to the user over elicitation (a URL where the client
 *   takes one, else a form with the link) and waits while they add the bot; with no channel given,
 *   the channel is a choice among the server's text channels. A client that can't elicit gets
 *   `discord_install_pending` with the link, to show the user.
 * - A refusal carries `next`: the tool call that takes the next step.
 *
 * What is confirmed first, by the server's guard (see `mcp-guard.ts`): changing the settings of a
 * server already connected, a test message, and a disconnect. Connecting a server that isn't is
 * not: the user adds the bot themselves on Discord's page, and picks the channel.
 */

import type { Ctx } from "../context.js";
import { CliError, failed } from "../errors.js";
import type { Io } from "../output.js";
import { plainText } from "../output.js";
import { noGuide } from "../guide.js";

type Result = Record<string, unknown>;

/** @returns The context, for the site the tool names (or the CLI's own). */
function scoped(ctx: Ctx, site: string | undefined): Ctx {
  return site?.trim() ? { ...ctx, siteOverride: site.trim() } : ctx;
}

/**
 * The next step for a refusal, as the tool call that takes it.
 *
 * @returns Null when there is no step to take.
 */
export function discordNext(reason: string): string | null {
  switch (reason) {
    case "discord_install_pending":
      return "Show the user install_url. Once they have added NxisAI's bot to their server, call nxis_connect_discord_handoff again with channel set to the one they choose.";
    case "discord_connect_timeout":
    case "cancelled":
      return "Call nxis_connect_discord_handoff again for a new link, when the user wants to.";
    case "discord_install_declined":
      return "The bot wasn't added. Call nxis_connect_discord_handoff again only if the user wants to connect.";
    case "channel_needed":
      return "Ask the user which of `channels` handoffs should open in, then call nxis_connect_discord_handoff with channel set to its id.";
    case "channel_not_found":
    case "ambiguous_channel":
      return "Call nxis_connect_discord_handoff again with channel set to the id of one of `channels`, the one the user chooses.";
    case "discord_not_connected":
      return "Call nxis_connect_discord_handoff to connect the user's Discord server.";
    case "discord_test_failed":
      return "Tell the user the problem. Once it's fixed in Discord, or another channel is set with nxis_connect_discord_handoff, call nxis_test_discord_handoff again.";
    case "not_confirmed":
      return "Call nxis_discord_handoff_status to see where it stands before trying again.";
    case "starting_up":
      return "Call the tool again in a moment.";
    default:
      return null;
  }
}

/**
 * Runs a command and returns the object it emits, its `--json` result, instead of printing it.
 *
 * @throws CliError `bad_response` when the command emits nothing; what the command throws, with
 * `next` added where there is a step that meets it.
 */
async function emitted(ctx: Ctx, run: (ctx: Ctx) => Promise<void>): Promise<Result> {
  let payload: Result | null = null;
  const io: Io = { json: true, note: ctx.io.note, emit: (p) => void (payload = p) };
  try {
    await run({ ...ctx, io });
  } catch (err) {
    if (!(err instanceof CliError) || err.details["next"] !== undefined) throw err;
    const next = discordNext(err.reason);
    if (!next) throw err;
    throw new CliError(err.message, { exitCode: err.exitCode, reason: err.reason, details: { ...err.details, next } });
  }
  if (!payload) throw failed("The command finished without a result.", "bad_response");
  return payload;
}

/** @returns `nxis_discord_handoff_status`: the target, and the server's channels once one is connected. */
export async function discordStatusOp(ctx: Ctx, args: { site?: string | undefined }): Promise<Result> {
  const c = scoped(ctx, args.site);
  const [{ cmdDiscordStatus, channelJson, startingUpFor }, { listDiscordChannels }, { target }] = await Promise.all([
    import("../commands/discord-handoff.js"),
    import("../api/discord-handoff.js"),
    import("../commands/hosted-agents.js"),
  ]);
  const out = await emitted(c, (cc) => cmdDiscordStatus(cc));
  const state = (out["discord"] as Result | undefined)?.["state"];
  if (state === "channel_needed" || state === "connected") {
    // The channels are extra: the status still answers when they can't be read.
    const t = await target(c);
    out["channels"] = await listDiscordChannels(c.config, t.token, t.orgId, t.siteId, startingUpFor(c, {}))
      .then((list) => list.map(channelJson))
      .catch(() => null);
  }
  const next =
    state === "not_connected"
      ? "nxis_connect_discord_handoff connects the user's Discord server."
      : state === "channel_needed"
        ? discordNext("channel_needed")
        : state === "disconnected"
          ? "Tell the user the problem. nxis_connect_discord_handoff adds the bot back, or sets another channel."
          : null;
  if (next) out["next"] = next;
  return out;
}

/** What `nxis_connect_discord_handoff` takes. */
export interface ConnectToolArgs {
  site?: string | undefined;
  channel?: string | undefined;
  label?: string | undefined;
  hours?: string | undefined;
  time_zone?: string | undefined;
  share_transcript?: boolean | undefined;
  callback_url?: string | undefined;
}

/** @returns `nxis_connect_discord_handoff`: what `connect --json` prints. */
export async function connectDiscordOp(ctx: Ctx, args: ConnectToolArgs): Promise<Result> {
  const c = scoped(ctx, args.site);
  const { cmdDiscordConnect } = await import("../commands/discord-handoff.js");
  return emitted(c, (cc) =>
    cmdDiscordConnect(
      cc,
      {
        ...(args.channel !== undefined ? { channel: args.channel } : {}),
        ...(args.label !== undefined ? { label: args.label } : {}),
        ...(args.hours !== undefined ? { hours: args.hours } : {}),
        ...(args.time_zone !== undefined ? { timeZone: args.time_zone } : {}),
        ...(args.share_transcript !== undefined ? { shareTranscript: args.share_transcript } : {}),
        ...(args.callback_url !== undefined ? { callbackUrl: args.callback_url } : {}),
        noOpen: true,
      },
      // The server's guide; through a client that can't elicit, one that asks nobody.
      { guide: c.guide ?? noGuide("agent") },
    ),
  );
}

/** @returns `nxis_test_discord_handoff`: what `test --json` prints. */
export async function testDiscordOp(ctx: Ctx, args: { site?: string | undefined }): Promise<Result> {
  const c = scoped(ctx, args.site);
  const { cmdDiscordTest } = await import("../commands/discord-handoff.js");
  return emitted(c, (cc) => cmdDiscordTest(cc));
}

/** @returns `nxis_disconnect_discord_handoff`: what `disconnect --json` prints. The guard asked first. */
export async function disconnectDiscordOp(ctx: Ctx, args: { site?: string | undefined }): Promise<Result> {
  const c = scoped(ctx, args.site);
  const { cmdDiscordDisconnect } = await import("../commands/discord-handoff.js");
  return emitted(c, (cc) => cmdDiscordDisconnect(cc, { yes: true }));
}

/** The Discord calls the server confirms. */
export type DiscordRiskKind = "discord_connect" | "discord_test" | "discord_disconnect";

/** What the guard asks, once it has read the target. */
export interface DiscordPrep {
  /** No question: nothing would change (or the user decides on Discord's page and the channel pick). */
  skip: boolean;
  describe: (host: string) => { message: string; details: Record<string, unknown> };
}

/** @returns A line of the user's own text, cut short, for a question. */
function clean(s: string, max = 120): string {
  return plainText(s).replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Reads the target, and says what the guard should ask before a Discord write.
 *
 * @throws CliError what reading the target throws: the call fails before anything is asked.
 */
export async function prepareDiscordCall(ctx: Ctx, kind: DiscordRiskKind, args: Record<string, unknown>): Promise<DiscordPrep> {
  const c = scoped(ctx, typeof args["site"] === "string" ? args["site"] : undefined);
  const [{ getDiscordHandoff }, { target }, { startingUpFor }] = await Promise.all([
    import("../api/discord-handoff.js"),
    import("../commands/hosted-agents.js"),
    import("../commands/discord-handoff.js"),
  ]);
  const t = await target(c);
  const cur = await getDiscordHandoff(c.config, t.token, t.orgId, t.siteId, startingUpFor(c, {}));
  const server = cur.guild_name ? clean(cur.guild_name) : "your Discord server";
  const channel = cur.channel_name ? `#${clean(cur.channel_name)}` : "the handoff channel";
  const base = { discord_state: cur.state, guild_name: cur.guild_name || null, channel_name: cur.channel_name || null };

  switch (kind) {
    case "discord_disconnect":
      return {
        skip: cur.state === "not_connected",
        describe: (host) => ({
          message:
            `Disconnect Discord from ${host}? The Support Agent stops handing visitors to your team in ${server}. ` +
            "Threads already there stay, and NxisAI's bot leaves the server unless another of your sites uses it.",
          details: base,
        }),
      };
    case "discord_test":
      return {
        // Nowhere to post: the command says so, without asking.
        skip: cur.state === "not_connected" || cur.state === "channel_needed",
        describe: (host) => ({
          message: `Post a test message from ${host}'s Support Agent in ${channel} in ${server}? Your team will see it there.`,
          details: base,
        }),
      };
    case "discord_connect": {
      // Not connected, or the bot lost: the user adds it on Discord's page, which is their yes.
      const installing =
        typeof args["callback_url"] === "string" || cur.state === "not_connected" || (cur.state === "disconnected" && args["channel"] === undefined);
      const changes = [
        typeof args["channel"] === "string" ? `channel ${clean(args["channel"])}` : "",
        typeof args["label"] === "string" ? `what visitors read "${clean(args["label"])}"` : "",
        typeof args["hours"] === "string" ? `hours ${clean(args["hours"])}` : "",
        typeof args["time_zone"] === "string" ? `time zone ${clean(args["time_zone"])}` : "",
        typeof args["share_transcript"] === "boolean"
          ? args["share_transcript"]
            ? "post the visitor's recent turns in the thread"
            : "post only the handoff summary"
          : "",
      ].filter(Boolean);
      return {
        skip: installing || changes.length === 0,
        describe: (host) => ({
          message: `Change how ${host}'s Support Agent hands visitors to your team in ${server}? Set: ${changes.join("; ")}.`,
          details: { ...base, changes },
        }),
      };
    }
  }
}
