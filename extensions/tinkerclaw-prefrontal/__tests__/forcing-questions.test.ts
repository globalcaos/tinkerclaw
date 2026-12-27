import { describe, it, expect } from "vitest";
import { shouldInjectForcingQuestions, getForcingQuestionsPrompt } from "../forcing-questions.js";

describe("shouldInjectForcingQuestions", () => {
  it("injects for implementation keywords", () => {
    expect(shouldInjectForcingQuestions("implement the new auth flow")).toBe(true);
    expect(shouldInjectForcingQuestions("refactor the database layer")).toBe(true);
    expect(shouldInjectForcingQuestions("debug the login failure")).toBe(true);
  });

  it("injects for long messages", () => {
    expect(shouldInjectForcingQuestions("x".repeat(600))).toBe(true);
  });

  it("injects for multiple file paths", () => {
    expect(
      shouldInjectForcingQuestions("Fix errors in /src/a/b.ts, /src/c/d.ts, and /src/e/f.ts"),
    ).toBe(true);
  });

  it.each([
    "Fix src/a.ts, src/b.ts and src/c.ts",
    "Compare ./a.md with ../b.md and ~/notes",
    "Move `/a.ts`, (docs/b.md) and lib/c.d.ts:12.",
    "What is in /etc/hosts, /var/log and src/agents/tools?",
  ])("counts every kind of path: %s", (message) => {
    expect(shouldInjectForcingQuestions(message)).toBe(true);
  });

  it.each([
    "List the hostnames in https://a.example/x, https://b.example/y/z and https://c.example/z.html",
    "What do /compact, /model and /new do?",
    "Sum up 10/11/2026, 11/11/2026 and 12/11/2026",
    "Is it and/or, he/she or TCP/IP?",
    "Read src/a.ts and src/b.ts",
  ])("counts nothing that only looks like a path: %s", (message) => {
    expect(shouldInjectForcingQuestions(message)).toBe(false);
  });

  it("skips for simple messages", () => {
    expect(shouldInjectForcingQuestions("what time is it?")).toBe(false);
    expect(shouldInjectForcingQuestions("hi")).toBe(false);
  });

  it("reads the keywords as whole words, with their endings", () => {
    expect(shouldInjectForcingQuestions("We are optimizing the start-up")).toBe(true);
    expect(shouldInjectForcingQuestions("Finish the implementation")).toBe(true);
    expect(shouldInjectForcingQuestions("What is a debugger?")).toBe(false);
    expect(shouldInjectForcingQuestions("Why has the old tire disintegrated?")).toBe(false);
  });

  it.each([
    "Refactoriza la base de datos",
    "Refactoritza la base de dades",
    "Implementa el nuevo acceso",
    "Debuguea el arranque",
  ])("reads the stems that Spanish and Catalan share with English: %s", (message) => {
    expect(shouldInjectForcingQuestions(message)).toBe(true);
  });

  it("skips for heartbeat", () => {
    expect(shouldInjectForcingQuestions("implement X", { trigger: "heartbeat" })).toBe(false);
  });

  it("skips for cron", () => {
    expect(shouldInjectForcingQuestions("implement X", { trigger: "cron" })).toBe(false);
  });

  it("skips for empty message", () => {
    expect(shouldInjectForcingQuestions("")).toBe(false);
  });

  it("skips for very short message", () => {
    expect(shouldInjectForcingQuestions("ok")).toBe(false);
  });
});

describe("getForcingQuestionsPrompt", () => {
  it("contains all 5 questions", () => {
    const text = getForcingQuestionsPrompt();
    expect(text).toContain("SIMPLEST solution");
    expect(text).toContain("existing code/patterns");
    expect(text).toContain("What could go wrong");
    expect(text).toContain("How will I verify");
    expect(text).toContain("What should I NOT touch");
  });
});
