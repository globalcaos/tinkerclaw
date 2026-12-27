import { describe, expect, it } from "vitest";
import { isAstraKey, isReadOnlyToolSet } from "./thalamus-advisor.js";
import { isCodeWork } from "./thalamus-code-rule.js";

describe("thalamus advisor", () => {
  it("marks only read-only tool sets as advisors", () => {
    expect(isReadOnlyToolSet(["read", "web_search", "web_fetch", "memory_search"])).toBe(true);
    expect(isReadOnlyToolSet(["read", "write"])).toBe(false);
    expect(isReadOnlyToolSet(["exec"])).toBe(false);
    expect(isReadOnlyToolSet([])).toBe(false);
    expect(isReadOnlyToolSet(undefined)).toBe(false);
  });
  it("knows Astra by key", () => {
    expect(isAstraKey("codex/gpt-6.3-astra")).toBe(true);
    expect(isAstraKey("gpt-6.3-astra")).toBe(true);
    expect(isAstraKey("claude-code/claude-opus-5-5")).toBe(false);
  });
  it("a code question is still code work: the advisor exemption comes from the tools, not the words", () => {
    expect(isCodeWork("Review this TypeScript refactor of src/agents/foo.ts before we merge")).toBe(
      true,
    );
  });
});
