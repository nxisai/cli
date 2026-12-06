/**
 * The Studio test sessions this CLI started, kept between invocations.
 *
 * @remarks
 * A test session is a short-lived signed token (about 30 minutes) that lets the edge run the
 * site's real agents as a test. `nxis studio start` saves it so `ask`, `events` and `chats` can use
 * it, and renews it with the same session id when it is close to expiring.
 *
 * The token is a credential: it is kept in this file, readable by its owner only (0600, in the
 * CLI's own 0700 directory), and never printed, never put in `--json`, and never returned by a
 * tool of `nxis mcp serve`. Commands and tools name a session by its id.
 *
 * A session is bound to the endpoints, organization and site it was started for, like a sign-in,
 * so it is never sent anywhere else. Sessions unused for longer than the edge keeps their events
 * are forgotten.
 */

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./config.js";
import { writePrivateFile } from "./files.js";

/** How the visitor arrives, as the session was checked. */
export interface StudioVisitor {
  /** A path on the site, from `/`. */
  page_path: string;
  /** RFC 3339 with offset; empty: the real now. */
  now: string;
  /** IANA zone; empty: from `now`, else the site's. */
  time_zone: string;
  device: "desktop" | "phone";
}

/** What was asked to start a session, so a renewal asks the same. */
export interface StudioStartRequest {
  active_agents: string[];
  starting_agent: string;
  visitor: Partial<StudioVisitor>;
  /** Phase 3: the draft config sealed into the token, sent again on renewal. */
  draft?: StudioDraft;
}

/** A draft agent config: the settings as a save would send them, and the version they were made from. */
export interface StudioDraft {
  agent_config: Record<string, unknown>;
  base_version: number;
}

/** What the service says about a draft sealed into a session. */
export interface StudioDraftSeal {
  sealed: boolean;
  /** `sha256:<hex>`: what a save from this comparison must carry. */
  digest: string;
  base_version: number;
  /** Which parts differ from the stored settings: `replies`, `guardrails`, `branding`, `agents` … */
  changed: string[];
}

/** One question asked in a session through the CLI. */
export interface StudioChat {
  run_id: string;
  question: string;
  /** Epoch ms. */
  asked_at: number;
  /** The session's last event before this question. */
  after: number;
  /** The last event of the answer, once known. */
  last_seq?: number;
  /** The start of the answer, for a list. */
  answer?: string;
  status?: string;
}

/** A saved session. */
export interface StoredStudioSession {
  session_id: string;
  /** The credential. Never printed. */
  token: string;
  /** Epoch ms. */
  expire_time: number;
  /** The endpoints the session was started against, as `endpointKey` names them. */
  endpoints: string;
  org_id: string;
  /** The site id in the sites service. */
  site_id: string;
  /** The site id the edge knows the site by. */
  edge_site: string;
  /** Empty when the deployment didn't say: nothing can be asked. */
  edge_url: string;
  active_agents: string[];
  starting_agent: string;
  visitor: StudioVisitor;
  draft: StudioDraftSeal | null;
  /** What was asked, for a renewal. */
  request: StudioStartRequest;
  chats: StudioChat[];
  /** Epoch ms. */
  created_at: number;
  /** Epoch ms. */
  used_at: number;
}

/** The file. */
interface SessionFile {
  sessions: Record<string, StoredStudioSession>;
  /** The session `ask` uses by default, per endpoints, organization and site. */
  current: Record<string, string>;
}

/** Sessions unused for this long are forgotten: the edge has deleted their events by then. */
export const FORGET_AFTER_MS = 7 * 24 * 60 * 60_000;

/** The chats kept per session, newest last. */
const MAX_CHATS = 200;

/** @returns The file that holds the sessions. */
export function studioSessionsPath(): string {
  return join(configDir(), "studio-sessions.json");
}

/** @returns The key of the current session for a site. */
function scopeKey(endpoints: string, orgId: string, siteId: string): string {
  return `${endpoints}|${orgId}|${siteId}`;
}

function read(): SessionFile {
  try {
    const parsed: unknown = JSON.parse(readFileSync(studioSessionsPath(), "utf8"));
    const obj = parsed && typeof parsed === "object" ? (parsed as Partial<SessionFile>) : {};
    return {
      sessions: obj.sessions && typeof obj.sessions === "object" ? obj.sessions : {},
      current: obj.current && typeof obj.current === "object" ? obj.current : {},
    };
  } catch {
    return { sessions: {}, current: {} };
  }
}

function write(file: SessionFile, now: number): void {
  for (const [id, s] of Object.entries(file.sessions)) {
    if (now - (s.used_at || s.created_at || 0) > FORGET_AFTER_MS) delete file.sessions[id];
  }
  for (const [key, id] of Object.entries(file.current)) {
    if (!file.sessions[id]) delete file.current[key];
  }
  writePrivateFile(studioSessionsPath(), `${JSON.stringify(file, null, 2)}\n`, { privateDir: true });
}

/**
 * Saves a session.
 *
 * @param opts - `current`: make it the one `ask` uses by default for its site.
 */
export function saveStudioSession(session: StoredStudioSession, opts: { current?: boolean; now?: number } = {}): void {
  const now = opts.now ?? Date.now();
  const file = read();
  const kept = session.chats.slice(-MAX_CHATS);
  file.sessions[session.session_id] = { ...session, chats: kept, used_at: now };
  if (opts.current) file.current[scopeKey(session.endpoints, session.org_id, session.site_id)] = session.session_id;
  write(file, now);
}

/**
 * @returns The saved session with this id, when it belongs to these endpoints and organization
 * (and site, when given); else null.
 */
export function loadStudioSession(id: string, scope: { endpoints: string; orgId: string; siteId?: string }): StoredStudioSession | null {
  const s = read().sessions[id];
  if (!s || s.endpoints !== scope.endpoints || s.org_id !== scope.orgId) return null;
  if (scope.siteId && s.site_id !== scope.siteId) return null;
  return s;
}

/** @returns The current session for a site, or null. */
export function currentStudioSession(scope: { endpoints: string; orgId: string; siteId: string }): StoredStudioSession | null {
  const file = read();
  const id = file.current[scopeKey(scope.endpoints, scope.orgId, scope.siteId)];
  return id ? loadStudioSession(id, scope) : null;
}

/** Forgets every saved session, for `logout`. */
export function clearStudioSessions(): void {
  try {
    rmSync(studioSessionsPath());
  } catch {
    return;
  }
}
