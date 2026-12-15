/**
 * Signing in with NxisAI's own issuer (the authorization service), next to Auth0: which one a run
 * uses, the device flow on it, refreshing and revoking where credentials came from, and the
 * `reauth_required` answer when old credentials stop working.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAccessToken,
  pollForDeviceToken,
  requestDeviceCode,
  revokeRefreshToken,
} from "../src/auth.js";
import { configuredIssuer, resolveConfig } from "../src/config.js";
import { loadCredentials, saveCredentials } from "../src/credentials.js";
import { request } from "../src/http.js";

/** An unsigned JWT with this payload; the CLI never checks signatures. */
function jwt(payload: Record<string, unknown>): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(payload)}.sig`;
}

const now = () => Math.floor(Date.now() / 1000);
const nxisToken = (exp = now() + 3600) =>
  jwt({
    iss: "https://authorization.nxis.ai",
    exp,
    "https://nxis.ai/user_data": { account: { _id: { value: "acct-1" } } },
  });
const auth0Token = (exp = now() + 3600) =>
  jwt({
    iss: "https://nxis-ai.us.auth0.com/",
    exp,
    "https://nxis.ai/user_data": { account: { _id: { value: "acct-1" } } },
  });

/** A fetch stub that records each call and answers from `answer`. */
function stubFetch(answer: (url: string, form: URLSearchParams) => Response) {
  const calls: Array<{ url: string; form: URLSearchParams }> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const form = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    calls.push({ url: String(url), form });
    return answer(String(url), form);
  });
  return calls;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let dir: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nxis-issuer-"));
  for (const k of ["XDG_CONFIG_HOME", "NXIS_NO_KEYCHAIN", "NXIS_AUTH_ISSUER", "NXIS_TOKEN", "NXIS_API", "NXIS_AUTH_CLIENT_ID"]) {
    saved[k] = process.env[k];
  }
  process.env.XDG_CONFIG_HOME = dir;
  process.env.NXIS_NO_KEYCHAIN = "1";
  process.env.NXIS_AUTH_CLIENT_ID = "test-client-id-0000";
  delete process.env.NXIS_AUTH_ISSUER;
  delete process.env.NXIS_TOKEN;
  delete process.env.NXIS_API;
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("which identity provider", () => {
  it("is the build's (Auth0 in source builds) unless NXIS_AUTH_ISSUER says", () => {
    expect(configuredIssuer()).toBe("auth0");
    expect(resolveConfig({}).auth).toMatchObject({ issuer: "auth0", baseUrl: "https://nxis-ai.us.auth0.com" });
  });

  it("NXIS_AUTH_ISSUER=nxis: the authorization service, with the CLI's NxisAI client id", () => {
    process.env.NXIS_AUTH_ISSUER = "nxis";
    expect(resolveConfig({}).auth).toEqual({
      issuer: "nxis",
      domain: "authorization.nxis.ai",
      baseUrl: "https://authorization.nxis.ai",
      clientId: "nxis-cli",
      audience: "https://accounts.nxis.ai",
    });
  });

  it("follows --api, so a local or staging run signs in there", () => {
    process.env.NXIS_AUTH_ISSUER = "NXIS";
    expect(resolveConfig({ api: "http://localhost:9090/" }).auth.baseUrl).toBe("http://localhost:9090");
  });

  it("refuses anything else", () => {
    process.env.NXIS_AUTH_ISSUER = "okta";
    expect(() => resolveConfig({})).toThrowError(expect.objectContaining({ reason: "invalid_auth_issuer" }));
  });
});

describe("the device flow on NxisAI's issuer", () => {
  it("asks for a code, polls through pending and slow_down, and keeps who issued the tokens", async () => {
    process.env.NXIS_AUTH_ISSUER = "nxis";
    const config = resolveConfig({});
    let polls = 0;
    const calls = stubFetch((url) => {
      if (url.endsWith("/oauth/device/code")) {
        return json({
          device_code: "dc",
          user_code: "BXQK-7MRT",
          verification_uri: "https://app.nxis.ai/device",
          verification_uri_complete: "https://app.nxis.ai/device?code=BXQK-7MRT",
          expires_in: 600,
          interval: 0,
        });
      }
      polls++;
      // The gateway's OAuth body first; then a refusal passed through as the transcoder writes it.
      if (polls === 1) return json({ error: "authorization_pending", error_description: "Waiting." }, 400);
      if (polls === 2) return json({ code: 3, message: "slow_down: Polling too often." }, 400);
      return json({ access_token: nxisToken(), refresh_token: "nxrt_1", expires_in: 3600, account_id: "acct-1", new_account: true });
    });

    const grant = await requestDeviceCode(config);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const pending = pollForDeviceToken(config, grant);
    await vi.runAllTimersAsync();
    const creds = await pending;
    vi.useRealTimers();

    expect(calls[0]?.url).toBe("https://authorization.nxis.ai/oauth/device/code");
    expect(Object.fromEntries(calls[0]!.form)).toMatchObject({ client_id: "nxis-cli", audience: "https://accounts.nxis.ai" });
    expect(calls[0]!.form.get("scope")).toContain("offline_access");
    expect(calls.slice(1).map((c) => c.url)).toEqual(Array(3).fill("https://authorization.nxis.ai/oauth/token"));
    expect(calls[1]!.form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
    expect(creds).toMatchObject({ issuer: "nxis", refreshToken: "nxrt_1", newAccount: true });
  });

  it("a declined sign-in still says why, from either body shape", async () => {
    process.env.NXIS_AUTH_ISSUER = "nxis";
    const config = resolveConfig({});
    stubFetch(() => json({ code: 3, message: "access_denied: The sign-in was declined." }, 400));
    const grant = { device_code: "d", user_code: "BXQK-7MRT", verification_uri: "x", expires_in: 60, interval: 0 };
    await expect(pollForDeviceToken(config, grant)).rejects.toMatchObject({
      reason: "access_denied",
      exitCode: 3,
      message: "Sign-in was declined: The sign-in was declined.",
    });
  });
});

describe("refreshing where the credentials came from", () => {
  const expired = now() - 10;

  it("NxisAI credentials refresh at the authorization service, whatever this run signs in with", async () => {
    const config = resolveConfig({});
    saveCredentials({ accessToken: nxisToken(expired), refreshToken: "nxrt_old", issuer: "nxis", endpoints: undefined });
    const fresh = nxisToken();
    const calls = stubFetch(() => json({ access_token: fresh, refresh_token: "nxrt_new", expires_in: 3600 }));
    await expect(getAccessToken(config)).resolves.toBe(fresh);
    expect(calls[0]?.url).toBe("https://authorization.nxis.ai/oauth/token");
    expect(Object.fromEntries(calls[0]!.form)).toEqual({ grant_type: "refresh_token", client_id: "nxis-cli", refresh_token: "nxrt_old" });
    expect(loadCredentials()).toMatchObject({ refreshToken: "nxrt_new", issuer: "nxis" });
  });

  it("old Auth0 credentials refresh at Auth0 until it refuses them; then reauth_required, exit 2", async () => {
    process.env.NXIS_AUTH_ISSUER = "nxis";
    const config = resolveConfig({});
    // Saved before the issuer was recorded.
    saveCredentials({ accessToken: auth0Token(expired), refreshToken: "v1.auth0" });
    const calls = stubFetch(() => json({ error: "invalid_grant", error_description: "Unknown or invalid refresh token." }, 403));
    await expect(getAccessToken(config)).rejects.toMatchObject({
      reason: "reauth_required",
      exitCode: 2,
      message: "Your sign-in has expired. Run `nxis login` to sign in again.",
    });
    expect(calls[0]?.url).toBe("https://nxis-ai.us.auth0.com/oauth/token");
  });

  it("a retired provider's page that isn't OAuth is reauth_required too", async () => {
    saveCredentials({ accessToken: auth0Token(expired), refreshToken: "v1.auth0", issuer: "auth0" });
    stubFetch(() => new Response("<html>Not found</html>", { status: 404 }));
    await expect(getAccessToken(resolveConfig({}))).rejects.toMatchObject({ reason: "reauth_required" });
  });

  it("a provider that's down for now, or no network, isn't a reason to sign in again", async () => {
    saveCredentials({ accessToken: nxisToken(expired), refreshToken: "nxrt_old", issuer: "nxis" });
    stubFetch(() => json({ code: 14, message: "temporarily_unavailable: Try again." }, 503));
    await expect(getAccessToken(resolveConfig({}))).rejects.not.toMatchObject({ reason: "reauth_required" });
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await expect(getAccessToken(resolveConfig({}))).rejects.toThrow("fetch failed");
  });
});

describe("logout", () => {
  it("revokes an NxisAI refresh token at the authorization service", async () => {
    const calls = stubFetch(() => json({}));
    const ok = await revokeRefreshToken(resolveConfig({}), { accessToken: nxisToken(), refreshToken: "nxrt_1", issuer: "nxis" });
    expect(ok).toBe(true);
    expect(calls[0]?.url).toBe("https://authorization.nxis.ai/oauth/revoke");
    expect(Object.fromEntries(calls[0]!.form)).toEqual({ token: "nxrt_1", client_id: "nxis-cli" });
  });

  it("leaves Auth0 refresh tokens alone, and never fails for the network", async () => {
    const calls = stubFetch(() => json({}));
    expect(await revokeRefreshToken(resolveConfig({}), { accessToken: auth0Token(), refreshToken: "v1", issuer: "auth0" })).toBe(false);
    expect(calls).toHaveLength(0);
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    expect(await revokeRefreshToken(resolveConfig({}), { accessToken: nxisToken(), refreshToken: "nxrt_1", issuer: "nxis" })).toBe(false);
  });
});

describe("a 401 for an Auth0 token once this build signs in with NxisAI", () => {
  it("is reauth_required (exit 2), not signed_out", async () => {
    process.env.NXIS_AUTH_ISSUER = "nxis";
    stubFetch(() => json({ code: 16, message: "Jwt issuer is not configured" }, 401));
    await expect(request("https://accounts.nxis.ai/v1alpha/accounts/acct-1", { token: auth0Token() })).rejects.toMatchObject({
      reason: "reauth_required",
      exitCode: 2,
    });
  });

  it("stays signed_out for an NxisAI token, or while this build still signs in with Auth0", async () => {
    stubFetch(() => json({ code: 16, message: "Jwt is expired" }, 401));
    await expect(request("https://accounts.nxis.ai/x", { token: auth0Token() })).rejects.toMatchObject({ reason: "signed_out" });
    process.env.NXIS_AUTH_ISSUER = "nxis";
    await expect(request("https://accounts.nxis.ai/x", { token: nxisToken() })).rejects.toMatchObject({ reason: "signed_out" });
  });
});
