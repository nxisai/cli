/**
 * The HTTP layer.
 *
 * @remarks
 * Two things matter here beyond "call the endpoint". First, mapping transport failures onto
 * the exit-code contract, so a 401 becomes "re-authenticate" rather than a generic failure.
 * Second, polling — two of the nine steps end with the CLI waiting on something a human is
 * doing in a browser, and a wait has to stay legible while it happens.
 */

import { CliError, ExitCode, failed, notAuthorized, reauthRequired } from "./errors.js";
import { configuredIssuer } from "./config.js";
import { decodeJwt } from "./tokens.js";
import { isDryRun, redactBody, traceRequest, traceResponse } from "./trace.js";
import { plainText } from "./output.js";

/**
 * A service's machine-readable reason for an error: the `google.rpc.ErrorInfo` detail in its
 * body.
 *
 * @remarks
 * Through the HTTP transcoder an error body reads
 * `{"code":9,"message":"…","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"CONNECTION_IN_USE","domain":"nxis.ai","metadata":{"agents":"quote,booking"}}]}`.
 * A caller tells refusals apart by `reason`, which stays the same when the message's words change.
 */
export interface ErrorInfo {
  /** UPPER_SNAKE_CASE, stable: `CONNECTION_IN_USE`, `SITE_NOT_VERIFIED` … */
  reason: string;
  /** Who defines the reason: `nxis.ai` for NxisAI's services. */
  domain: string;
  /** Names and ids that go with the reason. Never a secret. */
  metadata: Record<string, string>;
}

/** The domain of NxisAI's own reasons. */
export const ERROR_DOMAIN = "nxis.ai";

/** A reason as the services write them; anything else in the field is ignored. */
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * The first `google.rpc.ErrorInfo` in an error body's `details`.
 *
 * @returns The reason, domain and metadata, or undefined when the body has none (an older
 * service, or one that does not send reasons).
 */
export function errorInfoOf(body: string): ErrorInfo | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const details = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)["details"] : undefined;
  if (!Array.isArray(details)) return undefined;
  for (const d of details) {
    if (!d || typeof d !== "object") continue;
    const entry = d as Record<string, unknown>;
    const type = entry["@type"];
    if (typeof type !== "string" || !type.endsWith("/google.rpc.ErrorInfo")) continue;
    const reason = entry["reason"];
    if (typeof reason !== "string" || !REASON.test(reason)) continue;
    const domain = typeof entry["domain"] === "string" ? plainText(entry["domain"]) : "";
    const raw = entry["metadata"];
    const metadata: Record<string, string> = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === "string") metadata[plainText(k)] = plainText(v);
      }
    }
    return { reason, domain, metadata };
  }
  return undefined;
}

/** Options for {@link request}. */
export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  token?: string;
  /**
   * More request headers, such as a test session's `Nxis-Studio-Session`. Any credential among
   * them is redacted from the trace by name (see `trace.ts`).
   */
  headers?: Record<string, string>;
  timeoutMs?: number;
  /**
   * The body as the `--verbose` trace and `--dry-run` show it, when it holds a credential the
   * field names alone don't mark (a Zapier address). The request sends `body`.
   */
  traceBody?: unknown;
  /** Treated as success and returned as null rather than throwing. */
  allow404?: boolean;
  /**
   * What to do when the service answers that it is still starting (see {@link isStartingUp}).
   *
   * @remarks
   * Left out, such an answer fails as any other does. `retry` is for a call that is safe to send
   * again: a read, or a write the service documents as safe to repeat. It waits and tries again on
   * {@link STARTING_UP_SCHEDULE_MS}, and gives up with `starting_up` (exit 1). `report` is for a
   * write that may already have run: it is never sent again, and fails at once with `starting_up`
   * and `may_have_run: true`, for the caller to read the state back and say what happened.
   */
  startingUp?: StartingUpPolicy;
}

/** How {@link request} treats a service that is still starting. */
export interface StartingUpPolicy {
  mode: "retry" | "report";
  /** Called before each wait, so a command can say it is starting up. */
  onRetry?: (info: { retry: number; delayMs: number; status: number }) => void;
  /** Waits; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock, in ms; replaced in tests. */
  now?: () => number;
}

/** What a person reads once a call is being tried again. */
export const STARTING_UP_MESSAGE = "Starting up, this can take up to a minute…";

/** What a call that is still starting says when it gives up. */
export const STARTING_UP_GAVE_UP = "NxisAI is taking longer than usual to respond. Try again in a moment.";

/** The waits between tries, in ms; the last one repeats. */
export const STARTING_UP_SCHEDULE_MS = [2_000, 4_000, 8_000] as const;

/** No wait is started that would end later than this after the first try, in ms. */
export const STARTING_UP_MAX_MS = 45_000;

const STARTING_TEXT = /upstream request timeout|no healthy upstream|upstream connect error/i;
const STARTING_STATUS = new Set([502, 503, 504]);
/** gRPC UNAVAILABLE and DEADLINE_EXCEEDED, by number or name. */
const STARTING_CODES = new Set<unknown>([14, 4, "UNAVAILABLE", "DEADLINE_EXCEEDED"]);

/**
 * Whether an answer means the service is still starting, and is worth asking again shortly.
 *
 * @remarks
 * HTTP 502, 503 or 504; any other 5xx whose body says `upstream request timeout`, `no healthy
 * upstream` or `upstream connect error`, or carries the gRPC code UNAVAILABLE or
 * DEADLINE_EXCEEDED; and no answer at all (status 0: a timeout or a network error). A 2xx or a
 * 4xx is a real answer, whatever its body says.
 */
export function isStartingUp(status: number, body = ""): boolean {
  if (!status) return true;
  if (status < 500) return false;
  if (STARTING_STATUS.has(status) || STARTING_TEXT.test(body)) return true;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object") return false;
    const obj = parsed as Record<string, unknown>;
    const err = obj["error"] && typeof obj["error"] === "object" ? (obj["error"] as Record<string, unknown>) : {};
    const message = typeof obj["message"] === "string" ? obj["message"] : "";
    return [obj["code"], obj["status"], err["code"], err["status"]].some((c) => STARTING_CODES.has(c)) || STARTING_TEXT.test(message);
  } catch {
    return false;
  }
}

/**
 * The wait a `Retry-After` header asks for: seconds, or an HTTP date.
 *
 * @returns Milliseconds, or null when there is no usable header.
 */
export function retryAfterMs(value: string | null | undefined, nowMs = Date.now()): number | null {
  const s = (value ?? "").trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const at = Date.parse(s);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

/** @returns The wait before retry `n` (0 for the first), the schedule's last step repeating. */
export function startingUpDelay(n: number): number {
  return STARTING_UP_SCHEDULE_MS[Math.min(n, STARTING_UP_SCHEDULE_MS.length - 1)] as number;
}

/**
 * @returns The `starting_up` failure (exit 1): the plain message, never the gateway's own text.
 * `may_have_run` says whether a write could have gone through before the answer was lost.
 */
export function startingUpError(url: string, method: string, status: number, mayHaveRun: boolean): CliError {
  return failed(STARTING_UP_GAVE_UP, "starting_up", { url, method, status: status || null, may_have_run: mayHaveRun });
}

/**
 * Pulls the service's own message out of an error response.
 *
 * @remarks
 * An error body is either `{"code":7,"message":"…"}` or `{"error":{"message":"…"}}`, depending
 * on the failure. Surfacing the service's message matters: "not an owner of this organization"
 * is actionable in a way that "request failed" is not. A non-JSON body is used as-is when short.
 *
 * @param status - The HTTP status.
 * @param body - The raw response body.
 * @returns A human-readable message.
 */
function extractMessage(status: number, body: string): string {
  return plainText(rawMessage(status, body));
}

/**
 * The gRPC status code in an error body, as the HTTP transcoder sends it (`{"code":9,…}`).
 *
 * @remarks
 * Several codes share one HTTP status (INVALID_ARGUMENT and FAILED_PRECONDITION are both 400), so
 * a caller that has to tell them apart reads this.
 */
function rpcCode(body: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    const code = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)["code"] : undefined;
    return typeof code === "number" && Number.isInteger(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/** The message as the service sent it, before {@link plainText}. */
function rawMessage(status: number, body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj["message"] === "string") return obj["message"];
      const err = obj["error"];
      if (err && typeof err === "object") {
        const msg = (err as Record<string, unknown>)["message"];
        if (typeof msg === "string") return msg;
      }
    }
  } catch {
    return fallbackMessage(status, body);
  }
  return fallbackMessage(status, body);
}

/**
 * An error body, or, when a gateway sent none, the gRPC status from its headers in the body's own shape
 * (`{"code":9,"message":"…"}`), so the service's message still reaches the person.
 */
export function withGrpcStatus(body: string, headers: Headers): string {
  if (body.trim()) return body;
  const status = headers.get("grpc-status");
  const message = headers.get("grpc-message");
  if (!status || !message) return body;
  let text = message;
  try {
    text = decodeURIComponent(message);
  } catch {
    // Not percent-encoded: use it as sent.
  }
  const code = Number(status);
  return JSON.stringify(Number.isInteger(code) ? { code, message: text } : { message: text });
}

/** @returns The trimmed body when it is short and non-empty, otherwise `HTTP <status>`. */
function fallbackMessage(status: number, body: string): string {
  const trimmed = body.trim();
  return trimmed.length > 0 && trimmed.length < 500 ? trimmed : `HTTP ${status}`;
}

/**
 * Whether a token comes from Auth0 while this run signs in with NxisAI's issuer.
 *
 * @remarks
 * Such a token keeps working until the services stop accepting Auth0's. A 401 for one then means
 * signing in again, which `reauth_required` says, rather than a plain `signed_out`.
 */
function fromRetiredIssuer(token: string): boolean {
  let issuer: string;
  try {
    issuer = configuredIssuer();
  } catch {
    return false;
  }
  const iss = decodeJwt(token)?.["iss"];
  return issuer === "nxis" && typeof iss === "string" && /^https:\/\/[^/]+\.auth0\.com\/?$/.test(iss);
}

/**
 * Calls a JSON endpoint and maps failures onto the exit-code contract.
 *
 * @param url - The full URL.
 * @param opts - Method, body, bearer token, timeout and 404 handling.
 * @returns The parsed body, or null for an empty body or an allowed 404.
 * @throws CliError `signed_out` or `forbidden` (exit 3) for 401 and 403; `timeout`, `network`,
 * `request_failed` or `bad_response` (exit 1) otherwise.
 */
export async function request<T>(url: string, opts: RequestOptions = {}): Promise<T | null> {
  const policy = opts.startingUp;
  if (!policy) return requestOnce<T>(url, opts);
  const method = opts.method ?? "GET";
  const now = policy.now ?? Date.now;
  const sleep = policy.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const started = now();
  for (let retry = 0; ; retry++) {
    try {
      return await requestOnce<T>(url, opts);
    } catch (err) {
      const starting = startingUpOf(err);
      if (!starting) throw err;
      if (policy.mode === "report") throw startingUpError(url, method, starting.status, method !== "GET");
      const asked = retryAfterMs(starting.retryAfter, now());
      const delayMs = asked ?? startingUpDelay(retry);
      if (now() - started + delayMs > STARTING_UP_MAX_MS) throw startingUpError(url, method, starting.status, false);
      try {
        policy.onRetry?.({ retry: retry + 1, delayMs, status: starting.status });
      } catch {
        // A note is never worth failing the call.
      }
      await sleep(delayMs);
    }
  }
}

/** @returns The status and `Retry-After` of a failure that means the service is still starting, or null. */
function startingUpOf(err: unknown): { status: number; retryAfter: string | null } | null {
  if (!(err instanceof CliError)) return null;
  if (err.reason === "timeout" || err.reason === "network") return { status: 0, retryAfter: null };
  if (err.reason !== "request_failed") return null;
  const status = typeof err.details["status"] === "number" ? err.details["status"] : 0;
  const body = typeof err.details[BODY] === "string" ? (err.details[BODY] as string) : "";
  if (!isStartingUp(status, body)) return null;
  const retryAfter = typeof err.details[RETRY_AFTER] === "string" ? (err.details[RETRY_AFTER] as string) : null;
  return { status, retryAfter };
}

/**
 * Where {@link requestOnce} keeps a failure's raw body and `Retry-After` for the policy above.
 * Not enumerable, so neither reaches `--json`.
 */
const BODY = "__body";
const RETRY_AFTER = "__retry_after";

/** One call of {@link request}, without the starting-up policy. */
async function requestOnce<T>(url: string, opts: RequestOptions): Promise<T | null> {
  const { method = "GET", body, token, timeoutMs = 30_000, allow404 = false } = opts;
  const shownBody = opts.traceBody !== undefined ? opts.traceBody : body;

  const headers: Record<string, string> = {
    ...opts.headers,
    ...(token ? { authorization: `bearer ${token}` } : {}),
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };

  // A dry run still reads, so a command can get far enough to show the write it would make.
  // Only the write itself is withheld.
  const changesSomething = method !== "GET";
  if (isDryRun() && changesSomething) {
    traceRequest({ method, url, headers, body: shownBody }, "would send");
    throw new CliError(`Dry run: would ${method} ${url}. Nothing was sent.`, {
      exitCode: ExitCode.OK,
      reason: "dry_run",
      // Redacted as the trace is: the result is printed, and a dry run must not print a secret it would have sent.
      details: { dry_run: true, method, url, ...(shownBody !== undefined ? { body: redactBody(shownBody) } : {}) },
    });
  }

  traceRequest({ method, url, headers, body: shownBody });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    const reason = controller.signal.aborted ? "timeout" : "network";
    const detail = controller.signal.aborted
      ? `Timed out after ${Math.round(timeoutMs / 1000)}s calling ${url}`
      : `Could not reach ${url}: ${(err as Error).message}`;
    throw failed(detail, reason, { url });
  } finally {
    clearTimeout(timer);
  }

  traceResponse(res.status, url);

  if (res.status === 404 && allow404) return null;

  if (!res.ok) {
    const text = withGrpcStatus(await res.text().catch(() => ""), res.headers);
    const message = extractMessage(res.status, text);
    if (res.status === 401) {
      // A token from a provider this build no longer signs in with: only a new sign-in helps.
      if (token && fromRetiredIssuer(token)) throw reauthRequired({ status: 401 });
      throw notAuthorized(`${message} — run \`nxis login\``, "signed_out", { status: 401 });
    }
    if (res.status === 403) {
      throw notAuthorized(message, "forbidden", { status: 403 });
    }
    const code = rpcCode(text);
    const info = errorInfoOf(text);
    const error = failed(message, "request_failed", {
      status: res.status,
      url,
      ...(code !== undefined ? { rpc_code: code } : {}),
      ...(info ? { error_info: info } : {}),
    });
    Object.defineProperty(error.details, BODY, { value: text, enumerable: false });
    Object.defineProperty(error.details, RETRY_AFTER, { value: res.headers.get("retry-after"), enumerable: false });
    throw error;
  }

  const text = await res.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw failed(`Expected JSON from ${url} but got something else`, "bad_response", { url });
  }
}

/** Options for {@link pollUntil}. */
export interface PollOptions<T> {
  /** One attempt. Return a value to stop, or null to keep waiting. */
  attempt: () => Promise<T | null>;
  timeoutMs: number;
  /** Called on each tick so a waiting terminal doesn't look hung. */
  onTick?: (elapsedMs: number) => void;
  signal?: AbortSignal;
}

/**
 * Poll with backoff until something shows up or the clock runs out.
 *
 * @remarks
 * The interval grows from 2s to 10s: quick enough that a fast payment feels immediate,
 * slow enough that a fifteen-minute wait isn't four hundred requests. A timeout here is
 * never a failure — the webhook may still land — so callers map it to exit 2.
 */
export async function pollUntil<T>(opts: PollOptions<T>): Promise<T | null> {
  const { attempt, timeoutMs, onTick, signal } = opts;
  const started = Date.now();
  let intervalMs = 2_000;

  for (;;) {
    if (signal?.aborted) return null;

    const found = await attempt();
    if (found !== null) return found;

    const elapsed = Date.now() - started;
    if (elapsed >= timeoutMs) return null;

    onTick?.(elapsed);
    const wait = Math.min(intervalMs, timeoutMs - elapsed);
    await new Promise((resolve) => setTimeout(resolve, wait));
    intervalMs = Math.min(intervalMs * 1.25, 10_000);
  }
}

/** @returns True when the error is a {@link CliError}. */
export function isCliError(err: unknown): err is CliError {
  return err instanceof CliError;
}

export { ExitCode };
