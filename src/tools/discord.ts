/**
 * The Support Agent's Discord handoff tools, which the CLI answers itself (surface `local`) over
 * the sites API.
 *
 * @remarks
 * They do what `nxis agents handoff discord status|connect|test|disconnect` do, through the same
 * code, so a tool result is the command's `--json` object; a refusal carries `next`, the tool call
 * that takes the next step.
 *
 * Connecting puts Discord's install link to the user over elicitation and waits while they add the
 * bot, then asks which channel, when none is given. `nxis mcp serve` confirms with the user before
 * changing a connected server's settings, posting a test message, and disconnecting.
 *
 * The operations are imported when a tool runs, so importing the registry loads zod alone.
 */

import { z } from "zod";
import { defineLocalTool } from "./define.js";

type Result = Record<string, unknown>;

/** @returns The operations, loaded on first use. */
const ops = () => import("../guided/discord.js");

/** The `site` argument: an id or a domain, defaulting to the CLI's current site. */
const site = z.string().describe("Site id or domain. Defaults to the site saved in the CLI.").optional();

export const discordHandoffStatusTool = defineLocalTool<Result>()({
  name: "nxis_discord_handoff_status",
  description:
    "Where the site's Discord handoff stands: not_connected, channel_needed, connected or disconnected (with the " +
    "problem), the server and channel, what visitors read, the team's hours, whether recent turns are shared, and the " +
    "last test. Once a server is connected, `channels` lists its text channels. The same facts as " +
    "`nxis agents handoff discord status`. Read-only.",
  input: z.strictObject({ site }),
  takesSite: true,
  readOnly: true,
  hints: { openWorld: true },
  async call(ctx, args) {
    const { discordStatusOp } = await ops();
    return discordStatusOp(ctx, args);
  },
});

export const connectDiscordHandoffTool = defineLocalTool<Result>()({
  name: "nxis_connect_discord_handoff",
  description:
    "Let the Support Agent hand visitors to the user's team in their own Discord server. Not connected: the server " +
    "shows the user Discord's link to add NxisAI's bot and waits while they add it, then asks which text channel " +
    "handoffs open in when channel isn't given. Already connected: changes the channel, label, hours or transcript " +
    "sharing, after the server confirms with the user. A client that can't show the link gets " +
    "discord_install_pending with install_url: show it to the user, then call again with channel. callback_url " +
    "finishes a connection from the address of the page Discord opened afterwards, when that page didn't.",
  input: z.strictObject({
    site,
    channel: z.string().trim().min(1).describe("The text channel: its id, or its name (#support or support).").optional(),
    label: z.string().max(100).describe("What visitors read as who they're handed to; empty for \"Our team\".").optional(),
    hours: z
      .string()
      .min(1)
      .describe("When the team answers, like \"mon-fri 09:00-17:00; sat 10:00-14:00\", or \"always\". Needs time_zone the first time.")
      .optional(),
    time_zone: z.string().min(1).describe("The hours' IANA time zone, such as America/New_York.").optional(),
    share_transcript: z.boolean().describe("Post the visitor's recent turns in the thread; false posts only the handoff summary.").optional(),
    callback_url: z
      .string()
      .min(1)
      .describe("The whole address of the page Discord opened after the user added the bot, when it didn't finish connecting.")
      .optional(),
  }),
  takesSite: true,
  readOnly: false,
  // Visitors are handed to the team's Discord server, with what they said.
  hints: { destructive: true, idempotent: true, openWorld: true },
  async call(ctx, args) {
    const { connectDiscordOp } = await ops();
    return connectDiscordOp(ctx, args);
  },
});

export const testDiscordHandoffTool = defineLocalTool<Result>()({
  name: "nxis_test_discord_handoff",
  description:
    "Post one test message in the site's Discord handoff channel, so the user's team sees it works. The server " +
    "confirms with the user first. discord_test_failed carries the problem (the bot can't see or post in the channel).",
  input: z.strictObject({ site }),
  takesSite: true,
  readOnly: false,
  hints: { destructive: false, idempotent: false, openWorld: true },
  async call(ctx, args) {
    const { testDiscordOp } = await ops();
    return testDiscordOp(ctx, args);
  },
});

export const disconnectDiscordHandoffTool = defineLocalTool<Result>()({
  name: "nxis_disconnect_discord_handoff",
  description:
    "Stop handing the site's visitors to the user's team on Discord. Threads already in the server stay there, and " +
    "NxisAI's bot leaves it unless another of their sites uses it. The server confirms with the user first.",
  input: z.strictObject({ site }),
  takesSite: true,
  readOnly: false,
  hints: { destructive: true, idempotent: true, openWorld: true },
  async call(ctx, args) {
    const { disconnectDiscordOp } = await ops();
    return disconnectDiscordOp(ctx, args);
  },
});

/** Every Discord handoff tool, in the order an agent uses them. */
export const DISCORD_TOOLS = [
  discordHandoffStatusTool,
  connectDiscordHandoffTool,
  testDiscordHandoffTool,
  disconnectDiscordHandoffTool,
] as const;
