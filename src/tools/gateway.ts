/**
 * The gateway preset tools (Calendly): connect an account, list what it can book into, and read or
 * test the Booking agent's route. The hosted provisioning endpoint answers them; `nxis mcp serve`
 * passes them through.
 *
 * @remarks
 * Consent happens on Calendly's own page. No tool result ever carries a token: the service keeps
 * it, and a result carries at most a grant reference, to pass back to `nxis_bind_mcp_action` or
 * `nxis_create_connection`.
 */

import { z } from "zod";
import { defineTool } from "./define.js";

/** The `site` argument: an id or a domain, defaulting to the CLI's current site. */
const site = z.string().describe("Site id. Required on the provisioning endpoint.").optional();

const provider = z.enum(["calendly"]).describe("The booking service to connect. Only calendly for now.");

type Result = Record<string, unknown>;

export const connectGateway = defineTool<Result>()({
  name: "nxis_connect_gateway",
  description:
    "Connect the user's booking service account (Calendly) so the site's Booking agent and booking actions can " +
    "check availability and book into it. The first call returns consent_url, the page where the user approves " +
    "access (shown to them directly where the client supports it), and state. Then call again with the same state " +
    "and wait set to true: it returns grant_id once the user has approved, or status expired. Pass grant_id to " +
    "nxis_list_preset_choices, then to nxis_bind_mcp_action. The link works for 10 minutes. Never returns a token.",
  input: z.strictObject({
    site,
    provider,
    state: z.string().min(1).describe("The state from the first call, to wait for that consent.").optional(),
    wait: z.boolean().describe("With state: wait up to a minute for the user to approve.").optional(),
  }),
  surface: "provisioning",
  takesSite: true,
  readOnly: false,
  hints: { destructive: false, idempotent: false, openWorld: true },
});

export const listPresetChoices = defineTool<Result>()({
  name: "nxis_list_preset_choices",
  description:
    "List what a connected booking service account can book into: for Calendly, its active event types, each with " +
    "its duration, its own booking page, bookable, and when it can't be booked through an agent, the reason " +
    "(requires payment, group poll, required questions, a location that needs the visitor's input). Read-only. Ask " +
    "the user which bookable one visitors book; never choose for them.",
  input: z.strictObject({
    site,
    provider,
    grant_id: z.string().min(1).describe("From nxis_connect_gateway."),
  }),
  surface: "provisioning",
  takesSite: true,
  readOnly: true,
  hints: { openWorld: true },
});

const bookingAction = z.enum(["booking"]).describe("The Booking agent's route. Defaults to booking.").optional();

export const routeStatus = defineTool<Result>()({
  name: "nxis_route_status",
  description:
    "Where the site's Booking agent books: for Calendly, the account, the event type, its booking page and its " +
    "status (connected, or the problem: needs_reconnect, event_type_unavailable, booking_limit, with what to do). " +
    "Read-only.",
  input: z.strictObject({ site, action: bookingAction }),
  surface: "provisioning",
  takesSite: true,
  readOnly: true,
  hints: { openWorld: false },
});

export const routeTest = defineTool<Result>()({
  name: "nxis_route_test",
  description:
    "Test the Booking agent's Calendly route: one availability check for tomorrow with the route's own event type. " +
    "Never books. Returns ok, open_slots and any problem it found, which is recorded on the route.",
  input: z.strictObject({ site, action: bookingAction }),
  surface: "provisioning",
  takesSite: true,
  readOnly: false,
  hints: { destructive: false, idempotent: true, openWorld: true },
});

const gatewayActions = ["default", "reserve", "schedule", "quote", "ask", "apply", "buy", "order", "donate", "pay"] as const;

export const gatewayConnections = defineTool<Result>()({
  name: "nxis_gateway_connections",
  description:
    "List the site's Zapier and MCP server connections: each one's name, kind (zapier or mcp_server), server, whether " +
    "it is signed in and how (oauth, token, address), its status (connected, or the problem with what to do), and " +
    "the actions routed to it with the tool each runs. set_up_in_actions lists servers set up inside an action " +
    "before Connections could hold them, with the actions that use each; they keep working, and " +
    "nxis_gateway_connection op move moves one into Connections. Never returns a credential. Read-only.",
  input: z.strictObject({ site }),
  surface: "provisioning",
  takesSite: true,
  readOnly: true,
  hints: { openWorld: false },
});

export const gatewayConnection = defineTool<Result>()({
  name: "nxis_gateway_connection",
  description:
    "Change the site's Zapier and MCP server connections. op connect_oauth adds an MCP server (any MCP server, the " +
    "user's or another company's) that signs in with OAuth 2.1: the first call, with url and name, returns " +
    "consent_url for the user to approve and a state; call again with that state and wait true to finish. op test " +
    "lists the connection's tools (for Zapier, the Zapier actions turned on, by key) and records any problem. op " +
    "route sends one action to the connection with the tool it runs (for Zapier, a Zapier action's key, never one " +
    "of Zapier's own tools), an optional check_tool for availability, and fixed arguments; " +
    "op unroute clears the action's route, so it falls back to the site's default route. op remove deletes the " +
    "connection, refused while actions use it. op move moves a server set up inside actions (gateway, from " +
    "nxis_gateway_connections set_up_in_actions) into a connection named name, with its address and sign-in as they " +
    "are, and switches every action that used it; all or nothing. Never takes or returns a credential: to add a " +
    "Zapier connection or one that signs in with a token, use the nxis CLI (nxis connections create) or the dashboard.",
  input: z.strictObject({
    site,
    op: z.enum(["connect_oauth", "test", "route", "unroute", "remove", "move"]).describe("What to do."),
    connection: z.string().min(1).describe("test, route, remove: the connection's name (any case) or id.").optional(),
    name: z.string().min(1).describe("connect_oauth, move: the connection's name. Defaults to the server's host, or Zapier.").optional(),
    gateway: z.string().min(1).describe("move: the gateway from set_up_in_actions.").optional(),
    url: z.string().min(1).describe("connect_oauth: the MCP server's https address.").optional(),
    state: z.string().min(1).describe("connect_oauth: the state from the first call, to finish that sign-in.").optional(),
    wait: z.boolean().describe("connect_oauth with state: wait up to a minute for the user to approve.").optional(),
    action: z.enum(gatewayActions).describe("route, unroute: the action.").optional(),
    tool: z
      .string()
      .min(1)
      .describe("route: the tool it runs; for Zapier, a Zapier action's key (<app>:<action>), as op test lists them under actions.")
      .optional(),
    check_tool: z.string().min(1).describe("route: the tool that checks availability first; for Zapier, a read action's key. Leave out for none.").optional(),
    arguments: z.record(z.string(), z.unknown()).describe("route, MCP server only: fixed argument defaults for the tool.").optional(),
  }),
  surface: "provisioning",
  takesSite: true,
  readOnly: false,
  hints: { destructive: true, idempotent: false, openWorld: true },
});

/** Every gateway preset tool, in the order an agent uses them; then the Zapier and MCP server connection tools. */
export const GATEWAY_TOOLS = [connectGateway, listPresetChoices, routeStatus, routeTest, gatewayConnections, gatewayConnection] as const;
