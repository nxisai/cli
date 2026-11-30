/**
 * The shared HTTP client's rules for a service that is still starting: what counts, the schedule,
 * `Retry-After`, and that a write is never sent twice.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { isStartingUp, request, retryAfterMs, startingUpDelay, STARTING_UP_GAVE_UP } from "../src/http.js";
import { CliError } from "../src/errors.js";

describe("isStartingUp", () => {
  it.each([
    [0, "", true],
    [502, "", true],
    [503, "", true],
    [504, "", true],
    [500, "upstream request timeout", true],
    [500, "no healthy upstream", true],
    [500, "upstream connect error or disconnect", true],
    [500, JSON.stringify({ code: 14, message: "unavailable" }), true],
    [500, JSON.stringify({ code: 4, message: "deadline" }), true],
    [500, JSON.stringify({ error: { status: "UNAVAILABLE" } }), true],
    [500, JSON.stringify({ code: 13, message: "internal" }), false],
    [400, "upstream request timeout", false],
    [404, JSON.stringify({ code: 14 }), false],
    [200, "", false],
  ])("status %i body %j: %s", (status, body, expected) => {
    expect(isStartingUp(status, body)).toBe(expected);
  });
});

describe("the schedule", () => {
  it("waits 2, 4, then 8 s, 8 s from then on", () => {
    expect([0, 1, 2, 3, 4, 9].map(startingUpDelay)).toEqual([2_000, 4_000, 8_000, 8_000, 8_000, 8_000]);
  });

  it("reads Retry-After as seconds or an HTTP date", () => {
    expect(retryAfterMs("3")).toBe(3_000);
    expect(retryAfterMs("1.5")).toBe(1_500);
    const now = Date.parse("2026-11-30T12:00:00Z");
    expect(retryAfterMs("Mon, 30 Nov 2026 12:00:10 GMT", now)).toBe(10_000);
    expect(retryAfterMs("soon")).toBeNull();
    expect(retryAfterMs(null)).toBeNull();
  });
});

describe("request with startingUp", () => {
  let server: Server;
  let url: string;
  let answers: Array<{ status: number; body: string; headers?: Record<string, string> }>;
  let hits: string[];

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(req.method ?? "");
      const a = answers.shift() ?? { status: 200, body: "{\"ok\":true}" };
      res.writeHead(a.status, { "content-type": "application/json", ...a.headers });
      res.end(a.body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    answers = [];
    hits = [];
  });

  const clock = () => {
    let t = 0;
    const waits: number[] = [];
    return { waits, now: () => t, sleep: async (ms: number) => void (waits.push(ms), (t += ms)) };
  };

  it("retries a read until it answers, calling onRetry before each wait", async () => {
    answers = [{ status: 504, body: "upstream request timeout" }, { status: 503, body: "", headers: { "retry-after": "1" } }];
    const c = clock();
    const seen: number[] = [];
    const out = await request<{ ok: boolean }>(url, { startingUp: { mode: "retry", ...c, onRetry: (i) => seen.push(i.retry) } });
    expect(out).toEqual({ ok: true });
    expect(c.waits).toEqual([2_000, 1_000]);
    expect(seen).toEqual([1, 2]);
  });

  it("reports a write at once, with may_have_run, and never sends it again", async () => {
    answers = [{ status: 504, body: "upstream request timeout" }];
    const c = clock();
    const err = await request(url, { method: "POST", body: {}, startingUp: { mode: "report", ...c } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).reason).toBe("starting_up");
    expect((err as CliError).message).toBe(STARTING_UP_GAVE_UP);
    expect((err as CliError).details["may_have_run"]).toBe(true);
    expect(hits).toEqual(["POST"]);
    expect(c.waits).toEqual([]);
  });

  it("keeps the gateway's body and headers out of --json", async () => {
    answers = [{ status: 500, body: JSON.stringify({ code: 13, message: "internal" }) }];
    const err = (await request(url, { startingUp: { mode: "retry", ...clock() } }).catch((e: unknown) => e)) as CliError;
    expect(err.reason).toBe("request_failed");
    expect(Object.keys(err.toJSON())).not.toContain("__body");
    expect(JSON.stringify(err.toJSON())).not.toContain("__retry_after");
  });
});
