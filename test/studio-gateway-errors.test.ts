/**
 * Two things a real-model Studio run showed: an error a gateway sent with no body (the status in its gRPC headers
 * only), and a guardrail rule that already names its stage.
 */

import { describe, expect, it } from "vitest";
import { withGrpcStatus } from "../src/http.js";
import { stepLines, summarize } from "../src/studio-steps.js";

describe("withGrpcStatus", () => {
  it("keeps a body the gateway sent", () => {
    const h = new Headers({ "grpc-status": "9", "grpc-message": "other" });
    expect(withGrpcStatus('{"code":9,"message":"x"}', h)).toBe('{"code":9,"message":"x"}');
  });

  it("reads the status and the percent-encoded message from the headers when the body is empty", () => {
    const h = new Headers({ "grpc-status": "9", "grpc-message": "These%20settings%20aren't%20the%20ones%20you%20compared." });
    expect(JSON.parse(withGrpcStatus("", h))).toEqual({ code: 9, message: "These settings aren't the ones you compared." });
  });

  it("leaves an empty body empty without gRPC headers", () => {
    expect(withGrpcStatus("", new Headers())).toBe("");
  });
});

describe("a guardrail row", () => {
  const guard = (stage: string, rule: string) =>
    summarize([{ seq: 1, event: { type: "CUSTOM", name: "nxis.guardrail", value: { agent: "page", stage, rule, severity: "warning" } } }] as never);

  it("names the rule once when it already carries its stage", () => {
    expect(stepLines(guard("input", "input/length")).join("\n")).toContain("Guardrail: input/length (warning)");
  });

  it("adds the stage to a bare rule", () => {
    expect(stepLines(guard("output", "canary")).join("\n")).toContain("Guardrail: output/canary (warning)");
  });
});
