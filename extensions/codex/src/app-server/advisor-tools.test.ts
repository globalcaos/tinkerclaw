import { describe, expect, it } from "vitest";
import { ADVISOR_READ_TOOLS as SHARED } from "../../../../src/shared/thalamus-advisor.js";
import { ADVISOR_READ_TOOLS, isAdvisorToolSet } from "./advisor-tools.js";

describe("advisor tool set (codex harness)", () => {
  it("matches the shared advisor list", () => {
    expect([...ADVISOR_READ_TOOLS]).toEqual([...SHARED]);
  });
  it("is read-only only when every tool reads", () => {
    expect(isAdvisorToolSet(["read", "web_search"])).toBe(true);
    expect(isAdvisorToolSet(["read", "exec"])).toBe(false);
    expect(isAdvisorToolSet([])).toBe(false);
    expect(isAdvisorToolSet(undefined)).toBe(false);
  });
});
