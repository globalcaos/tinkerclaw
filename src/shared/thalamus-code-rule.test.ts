import { afterEach, describe, expect, it } from "vitest";
import {
  codeSessionMarked,
  codeTurn,
  isCodeGradeKey,
  isCodeWork,
  markCodeSession,
  resetCodeMarksForTest,
  THALAMUS_CODE_KEY,
} from "./thalamus-code-rule.js";
import { CODE_OPUS_MARGIN, learnedStrengthFor } from "./thalamus-learning.js";

afterEach(() => {
  resetCodeMarksForTest();
  delete process.env.OPENCLAW_THALAMUS_CODE_OPUS;
});

describe("isCodeWork", () => {
  it.each([
    // The vault lane that ran on GPT Sol on 2026-12-17.
    "LANE SERVER. Worktree ~/x/wt-server (branch feat/llm-vault-server). Build server/: llmvaultd.py, test_llmvaultd.py",
    // ORCA's cross-provider critic.
    "Review this proposed patch for correctness bugs, missed edge cases and wrong assumptions.",
    "Merge feat/pace-auto into develop, rebuild, and prove it on a ticket turn",
    "Refactor the TypeScript resolver and run vitest",
    "fix the stack trace in the gateway",
    "Edit tinker-ui/src/app.ts so the picker shows the code rule",
  ])("is code: %s", (text) => {
    expect(isCodeWork(text)).toBe(true);
  });

  it.each([
    "General question, no code.",
    "Draft a reply to Lena about Friday's meeting",
    "What is the weather in Valencia?",
    "Fix the date of the dentist appointment",
    "Build a slide deck for the family meeting",
    "Summarize the API pricing news",
    "",
  ])("is not code: %s", (text) => {
    expect(isCodeWork(text)).toBe(false);
  });

  it("counts declared writes to code files", () => {
    expect(isCodeWork("Do the unit", { writes: ["src/a.ts"] })).toBe(true);
    expect(isCodeWork("Do the unit", { writes: ["docs/notes.md"] })).toBe(false);
  });
});

describe("isCodeGradeKey", () => {
  it("keeps Opus and Fable, nothing else", () => {
    expect(isCodeGradeKey(THALAMUS_CODE_KEY)).toBe(true);
    expect(isCodeGradeKey("claude-code/claude-fable-5-2")).toBe(true);
    expect(isCodeGradeKey("openai-codex/gpt-6.3-astra")).toBe(true);
    expect(isCodeGradeKey("codex/gpt-6.3-astra")).toBe(true);
    expect(isCodeGradeKey("openai-codex/gpt-6.2-astra")).toBe(false);
    expect(isCodeGradeKey("claude-code/claude-sonnet-5-5")).toBe(false);
    expect(isCodeGradeKey("openai-codex/gpt-6.2-sol")).toBe(false);
    expect(isCodeGradeKey("xai/grok-4.6")).toBe(false);
    expect(isCodeGradeKey(undefined)).toBe(false);
  });
});

describe("codeTurn and the session mark", () => {
  it("a ticket that did code stays code on a plain continue turn", () => {
    const key = "agent:main:tinker:t1";
    expect(
      codeTurn({ sessionKey: key, promptText: "Implement the parser in parser.ts", sticky: true }),
    ).toEqual({
      code: true,
      why: "words",
    });
    expect(codeTurn({ sessionKey: key, promptText: "continue", sticky: true })).toEqual({
      code: true,
      why: "session-mark",
    });
  });

  it("a mega-chat is judged turn by turn", () => {
    const key = "agent:main:tinker:root";
    expect(
      codeTurn({ sessionKey: key, promptText: "Implement the parser in parser.ts", sticky: false })
        .code,
    ).toBe(true);
    expect(codeSessionMarked(key)).toBe(false);
    expect(codeTurn({ sessionKey: key, promptText: "continue", sticky: false }).code).toBe(false);
  });

  it("a mark expires after three days", () => {
    markCodeSession("k", 0);
    expect(codeSessionMarked("k", 1000)).toBe(true);
    expect(codeSessionMarked("k", 4 * 24 * 60 * 60 * 1000)).toBe(false);
  });

  it("the kill switch turns the rule off", () => {
    process.env.OPENCLAW_THALAMUS_CODE_OPUS = "off";
    expect(
      codeTurn({ sessionKey: "k2", promptText: "Implement parser.ts", sticky: true }).code,
    ).toBe(false);
  });
});

describe("learnedStrengthFor: no model is believed stronger than Opus at code", () => {
  const base = (key: string, domain: string) =>
    ({
      [`${THALAMUS_CODE_KEY}|code`]: 0.8,
      ["openai-codex/gpt-6.2-sol|code"]: 0.9,
      ["openai-codex/gpt-6.2-sol|research"]: 0.9,
      ["claude-code/claude-fable-5-2|code"]: 0.95,
    })[`${key}|${domain}`];

  it("caps another model under Opus in the code domain only", () => {
    const f = learnedStrengthFor(base, []);
    expect(f("openai-codex/gpt-6.2-sol", "code")).toBeCloseTo(0.8 - CODE_OPUS_MARGIN);
    expect(f("openai-codex/gpt-6.2-sol", "research")).toBe(0.9);
    expect(f(THALAMUS_CODE_KEY, "code")).toBe(0.8);
    expect(f("claude-code/claude-fable-5-2", "code")).toBe(0.95);
  });

  it("is off with the kill switch", () => {
    process.env.OPENCLAW_THALAMUS_CODE_OPUS = "off";
    expect(learnedStrengthFor(base, [])("openai-codex/gpt-6.2-sol", "code")).toBe(0.9);
  });
});
