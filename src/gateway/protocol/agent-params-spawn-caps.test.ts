import { describe, expect, it } from "vitest";
import { validateAgentParams } from "./index.js";

// FORK 2026-12-23: subagent-spawn.ts forwards a spawn's maxTokens and maxToolCalls into the agent method, as it does
// allowTools. Without the fields in AgentParamsSchema every spawn that named one was refused at validation.
describe("AgentParamsSchema maxTokens and maxToolCalls", () => {
  const base = { message: "x", sessionKey: "agent:main:subagent:t", idempotencyKey: "k1" };
  it("accepts a token cap and a tool-call cap", () => {
    expect(validateAgentParams({ ...base, maxTokens: 4096 })).toBe(true);
    expect(validateAgentParams({ ...base, maxToolCalls: 12 })).toBe(true);
  });
  it.each([-1, 1.5, "4096"])("rejects a cap of %j", (cap) => {
    expect(validateAgentParams({ ...base, maxTokens: cap })).toBe(false);
    expect(validateAgentParams({ ...base, maxToolCalls: cap })).toBe(false);
  });
});
