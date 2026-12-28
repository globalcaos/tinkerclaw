import { describe, it, expect } from "vitest";
import { maxOutputTokensFor } from "./defaults.js";

// 2026-12-17: Opus 5.5 was pinned at 32k, the old Opus 4.0 output ceiling, while its documented
// ceiling is 128K. At max effort three turns (14, 15 and 17 Dec) spent exactly 32,000 tokens
// thinking and stopped on max_tokens before any tool call. The pin is the documented ceiling.
describe("per-model output ceiling (CLAUDE_CODE_MAX_OUTPUT_TOKENS)", () => {
  it.each([
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-fable-5-1",
    "claude-sonnet-5-5",
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
  ])("%s gets its documented 128K output ceiling", (id) => {
    expect(maxOutputTokensFor(id)).toBe(128_000);
  });

  it("the opus alias resolves to the same ceiling", () => {
    expect(maxOutputTokensFor("opus")).toBe(128_000);
  });
});
