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

/** Every gateway preset tool, in the order an agent uses them. */
export const GATEWAY_TOOLS = [connectGateway, listPresetChoices, routeStatus, routeTest] as const;
