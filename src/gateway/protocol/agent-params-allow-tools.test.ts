import { describe, expect, it } from "vitest";
import { validateAgentParams } from "./index.js";

// FORK 2026-12-18: subagent-spawn.ts forwards a spawn's allowTools into the agent method. Without the field in
// AgentParamsSchema every such spawn (the read-only Astra advisor) was refused with "unexpected property 'allowTools'".
describe("AgentParamsSchema: the limits of a spawn", () => {
  const base = { message: "x", sessionKey: "agent:main:subagent:t", idempotencyKey: "k1" };
  it("accepts a list of tool names", () => {
    expect(validateAgentParams({ ...base, allowTools: ["read", "web_search"] })).toBe(true);
  });
  it("rejects a bare string", () => {
    expect(validateAgentParams({ ...base, allowTools: "read" })).toBe(false);
  });
  it.each(["maxTokens", "maxToolCalls"])("accepts %s only as a whole number", (limit) => {
    expect(validateAgentParams({ ...base, [limit]: 40 })).toBe(true);
    expect(validateAgentParams({ ...base, [limit]: -1 })).toBe(false);
    expect(validateAgentParams({ ...base, [limit]: "40" })).toBe(false);
  });
});
