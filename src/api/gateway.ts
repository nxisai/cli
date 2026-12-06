/**
 * Sites API: a site's gateway presets (Calendly), the account consent that connects one, and the
 * checks that test it.
 *
 * @remarks
 * A preset is a booking service the site's actions and Booking agent can book into, connected once
 * with the owner's consent on the service's own page. The CLI never sees a token: consent finishes
 * on the dashboard's callback page, the service keeps the tokens, and the CLI only ever holds a
 * grant reference, which it passes back to make a connection.
 *
 * Responses may name fields in snake_case or lowerCamelCase; both are read.
 */

import type { Config } from "../config.js";
import { failed, needsUser } from "../errors.js";
import { ERROR_DOMAIN, request, type ErrorInfo } from "../http.js";
import { CliError } from "../errors.js";
import { plainText } from "../output.js";
import { camelKeys } from "./agent-config.js";
import type { SiteRef } from "./connections.js";

/** The dashboard page that finishes a consent. It must be on the service's redirect allow-list. */
export const CALLBACK_PATH = "/callback/mcp-oauth";

/** The dashboard's address; `NXIS_APP_URL` overrides it for another environment. */
export function appUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env["NXIS_APP_URL"]?.trim() || "https://app.nxis.ai").replace(/\/+$/, "");
}

/** A preset the organization can use. */
export interface GatewayPreset {
  provider: string;
  label: string;
  description: string;
  actionTypes: string[];
  serverUrl: string;
  toolName: string;
  checkToolName: string;
}

/** One thing a preset route can book into: for Calendly, an event type. */
export interface PresetChoice {
  id: string;
  label: string;
  durationMinutes: number;
  schedulingUrl: string;
  bookable: boolean;
  /** Why not, for people. */
  reason: string;
  /** Why not, for programs: paid, poll, required_questions, location_phone … */
  reasonCode: string;
}

/** Where a consent stands. */
export interface OAuthSession {
  status: "pending" | "done" | "expired";
  grantId: string;
}

/** What a test of a preset route found. */
export interface GatewayTest {
  ok: boolean;
  openSlots: number;
  /** NEEDS_RECONNECT, EVENT_TYPE_UNAVAILABLE, BOOKING_LIMIT, or "" for none. */
  problem: string;
  detail: string;
  checkedDate: string;
}

const object = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) || 0 : 0);

/** @returns An enum's name; GATEWAY_PROBLEM_UNSPECIFIED (or a 0) as "". */
export function problemName(v: unknown): string {
  const names: Record<number, string> = { 1: "NEEDS_RECONNECT", 2: "EVENT_TYPE_UNAVAILABLE", 3: "BOOKING_LIMIT" };
  const name = typeof v === "number" ? (names[v] ?? "") : text(v);
  return name === "GATEWAY_PROBLEM_UNSPECIFIED" ? "" : name;
}

function sitePath(config: Config, t: SiteRef): string {
  return `${config.endpoints.sites}/v1/organizations/${encodeURIComponent(t.orgId)}/sites/${encodeURIComponent(t.siteId)}`;
}

/** The refusal reasons a preset call can carry, as the CLI's. */
function mappedGateway(site: string, details: Record<string, unknown>): (err: unknown) => never {
  return (err) => {
    if (!(err instanceof CliError) || err.reason !== "request_failed") throw err;
    const info = err.details["error_info"] as ErrorInfo | undefined;
    const message = plainText(err.message);
    const reason = info && info.domain === ERROR_DOMAIN ? info.reason : undefined;
    switch (reason) {
      case "EVENT_TYPE_NOT_FOUND":
        throw needsUser(message, "event_type_not_found", { site, ...details });
      case "EVENT_TYPE_UNBOOKABLE":
        throw needsUser(message, "event_type_unbookable", { site, ...details, reason_code: info?.metadata["reason_code"] ?? null });
      case "GATEWAY_PRESETS_OFF":
        throw needsUser(message, "calendly_unavailable", { site, ...details });
      case "CALENDLY_NEEDS_RECONNECT":
        throw needsUser(message, "calendly_needs_reconnect", { site, ...details });
      case "CONNECTION_KIND_NOT_ALLOWED":
        throw failed(message, "invalid_input", { field: "connection", site, ...details });
      case "SITE_NOT_VERIFIED":
        throw needsUser(
          `${site} is not verified yet, and bookings are only set up on a verified site. ` +
            "Run `nxis sites verify --token`, deploy the tag, then `nxis sites verify --check`.",
          "site_not_verified",
          { site, ...details },
        );
    }
    if (err.details["rpc_code"] === 9) {
      if (/isn't available for this organization/i.test(message)) throw needsUser(message, "calendly_unavailable", { site, ...details });
      throw needsUser(message, "precondition_failed", { site, ...details });
    }
    throw err;
  };
}

/** @returns The site's MCP settings resource name: what gateway grants and preset calls are addressed by. */
export async function mcpSettingsName(t: SiteRef): Promise<string> {
  const raw = object(await request<unknown>(`${sitePath(t.config, t)}/mcpSettings`, { token: t.token }));
  const idOf = (v: unknown): string => text(v) || text(object(v)?.["value"]);
  const id = idOf(raw?.["_id"]) || idOf(raw?.["Id"]) || idOf(raw?.["id"]);
  if (!id) {
    throw needsUser(
      "This site has no MCP server yet, which bookings are set up on. Run `nxis mcp install` first.",
      "mcp_server_not_set_up",
      { site: t.siteId },
    );
  }
  return `organizations/${t.orgId}/sites/${t.siteId}/mcpSettings/${id}`;
}

function nameUrl(config: Config, name: string, verb: string): string {
  return `${config.endpoints.sites}/v1/${name}:${verb}`;
}

/** @returns The presets the organization can use: empty while they are off for it. */
export async function listGatewayPresets(t: SiteRef, name: string): Promise<GatewayPreset[]> {
  const raw = object(camelKeys(await request<unknown>(nameUrl(t.config, name, "listGatewayPresets"), { token: t.token })));
  const list = Array.isArray(raw?.["presets"]) ? (raw?.["presets"] as unknown[]) : [];
  return list.map((p) => {
    const o = object(p) ?? {};
    return {
      provider: typeof o["provider"] === "number" ? (o["provider"] === 3 ? "CALENDLY" : String(o["provider"])) : text(o["provider"]),
      label: text(o["label"]),
      description: text(o["description"]),
      actionTypes: Array.isArray(o["actionTypes"]) ? (o["actionTypes"] as unknown[]).map(String) : [],
      serverUrl: text(o["mcpServerUrl"]),
      toolName: text(o["toolName"]),
      checkToolName: text(o["checkToolName"]),
    };
  });
}

/** @returns Calendly's preset, or a stop when presets are off for the organization. */
export async function calendlyPreset(t: SiteRef, name: string): Promise<GatewayPreset> {
  const presets = await listGatewayPresets(t, name).catch(mappedGateway(t.siteId, {}));
  const found = presets.find((p) => p.provider === "CALENDLY");
  if (!found) {
    throw needsUser("Calendly isn't available for this organization yet.", "calendly_unavailable", { site: t.siteId });
  }
  return found;
}

/** Starts a consent: the link to Calendly's page, and the state to wait on. */
export async function startGatewayOAuth(
  t: SiteRef,
  name: string,
  serverUrl: string,
  redirectUri: string,
): Promise<{ authorizationUrl: string; state: string }> {
  const raw = object(
    camelKeys(
      await request<unknown>(nameUrl(t.config, name, "startGatewayOAuth"), {
        method: "POST",
        token: t.token,
        body: { name, mcp_server_url: serverUrl, redirect_uri: redirectUri },
      }).catch(mappedGateway(t.siteId, {})),
    ),
  );
  const authorizationUrl = text(raw?.["authorizationUrl"]);
  const state = text(raw?.["state"]);
  if (!authorizationUrl || !state) throw failed("The sites service answered without a consent link.", "bad_response");
  return { authorizationUrl, state };
}

/** @returns Where the consent stands: pending, done (with the grant reference) or expired. */
export async function getGatewayOAuthSession(t: SiteRef, name: string, state: string): Promise<OAuthSession> {
  const raw = object(
    camelKeys(
      await request<unknown>(nameUrl(t.config, name, "getGatewayOAuthSession"), {
        method: "POST",
        token: t.token,
        body: { name, state },
      }),
    ),
  );
  const status = text(raw?.["status"]);
  return {
    status: status === "done" ? "done" : status === "pending" ? "pending" : "expired",
    grantId: text(raw?.["grantId"]),
  };
}

/** @returns The account's name and its event types, each with whether it can be booked here. */
export async function listPresetChoices(
  t: SiteRef,
  name: string,
  grantId: string,
): Promise<{ accountName: string; choices: PresetChoice[] }> {
  const raw = object(
    camelKeys(
      await request<unknown>(nameUrl(t.config, name, "listPresetChoices"), {
        method: "POST",
        token: t.token,
        body: { name, provider: "CALENDLY", oauth_grant_id: grantId },
      }).catch(mappedGateway(t.siteId, {})),
    ),
  );
  const list = Array.isArray(raw?.["choices"]) ? (raw?.["choices"] as unknown[]) : [];
  return {
    accountName: text(raw?.["accountName"]),
    choices: list.map((c) => {
      const o = object(c) ?? {};
      return {
        id: text(o["id"]),
        label: text(o["label"]),
        durationMinutes: num(o["durationMinutes"]),
        schedulingUrl: text(o["schedulingUrl"]),
        bookable: o["bookable"] === true,
        reason: text(o["reason"]),
        reasonCode: text(o["reasonCode"]),
      };
    }),
  };
}

/** @returns What one availability check for tomorrow on a gateway route found. Never books. */
export async function testGatewayBinding(t: SiteRef, name: string, actionType: string): Promise<GatewayTest> {
  const raw = object(
    camelKeys(
      await request<unknown>(nameUrl(t.config, name, "testGatewayBinding"), {
        method: "POST",
        token: t.token,
        body: { name, action_type: actionType },
      }).catch(mappedGateway(t.siteId, { action_type: actionType })),
    ),
  );
  return {
    ok: raw?.["ok"] === true,
    openSlots: num(raw?.["openSlots"]),
    problem: problemName(raw?.["problem"]),
    detail: text(raw?.["detail"]),
    checkedDate: text(raw?.["checkedDate"]),
  };
}

/** @returns The site's MCP settings as read: its action routes. */
export async function getMcpSettings(t: SiteRef): Promise<Record<string, unknown>> {
  return object(camelKeys(await request<unknown>(`${sitePath(t.config, t)}/mcpSettings`, { token: t.token }))) ?? {};
}

export { mappedGateway };
