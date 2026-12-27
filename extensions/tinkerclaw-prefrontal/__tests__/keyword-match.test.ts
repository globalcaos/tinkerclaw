import { describe, expect, it } from "vitest";
import {
  buildEffortGuidance,
  classifyComplexity,
  classifyEffort,
  type ComplexityLevel,
} from "../effort-router.js";
import { classifyTask, type TaskCategory } from "../faar-tracker.js";
import { hasKeyword, hasWords } from "../keyword-match.js";

// The lists used to match as raw substrings. The second column is what that code answered, so the table shows what moved.
const LEVELS: Array<[sentence: string, before: ComplexityLevel, now: ComplexityLevel]> = [
  // a listed word inside another word
  ["I thankfully noted every issue", "ultra", "standard"],
  ["I carefully checked every item", "ultra", "standard"],
  ["Successfully deployed, hopefully every user sees it", "ultra", "standard"],
  ["It crashes every time I call the endpoint", "ultra", "standard"],
  ["Install the package and run it every morning", "ultra", "standard"],
  ["What time does the airplane leave?", "standard", "trivial"],
  ["Thanks for the explanation", "standard", "trivial"],
  ["Ok, show me a preview", "standard", "trivial"],
  ["The user forgot it again, add a reminder", "trivial", "standard"],
  // plain words that only hint at breadth
  ["Is everything fully charged?", "ultra", "standard"],
  ["Fix all the typos across the page", "ultra", "standard"],
  ["Make the button fully visible on every page", "ultra", "standard"],
  ["No questions, everything is clear, thanks", "ultra", "standard"],
  ["Run the end-to-end tests across the three browsers", "ultra", "standard"],
  ["Implement the feature end to end with all the tests", "ultra", "standard"],
  // "tracing" counts now as "refactoring" always did
  ["Investigating, tracing and comparing the two logs", "standard", "deep"],
  // unchanged
  ["thanks", "trivial", "trivial"],
  ["Audit every module for security problems", "deep", "deep"],
  ["Compare every provider and evaluate the prices", "deep", "deep"],
  ["Refactoriza el parser, audita el acceso y planifica el cambio", "deep", "deep"],
  ["Refactoritza el parser, audita l'accés i planifica el canvi", "deep", "deep"],
  ["Rename the variable in the parser", "standard", "standard"],
  ["audit and review all the tests", "deep", "deep"],
  ["Refactoring the parser, debugging the lexer and reviewing the tests", "deep", "deep"],
  ["We migrated the store, now optimize and audit it", "deep", "deep"],
  ["Review the architecture and redesign the cache for performance", "deep", "deep"],
  ["Do a thorough review of everything", "ultra", "ultra"],
  ["Audit the entire codebase exhaustively", "ultra", "ultra"],
  ["Fix every single warning in the entire codebase", "ultra", "ultra"],
  ["Be generous with tokens and check everything", "ultra", "ultra"],
  ["Fix everything in one shot, no questions", "ultra", "ultra"],
];

describe("effort level of ordinary sentences", () => {
  it.each(LEVELS)("%s (was %s) is %s", (sentence, _before, now) => {
    expect(classifyComplexity(sentence, "neutral").level).toBe(now);
  });

  it("does not order maximum effort for a status line", () => {
    expect(buildEffortGuidance("I thankfully noted every issue", "neutral")).not.toContain(
      "highest gear",
    );
  });

  it("classifyEffort does not read a keyword inside another word", () => {
    expect(classifyEffort("another token in this file")).toBe("standard");
    expect(classifyEffort("the designated reviewer replied")).toBe("standard");
    expect(classifyEffort("redesign the storage architecture")).toBe("maximum");
  });
});

const CATEGORIES: Array<[label: string, before: TaskCategory, now: TaskCategory]> = [
  ["Please review the architecture", "conversation", "unknown"],
  ["this week's shopping list", "conversation", "unknown"],
  ["Change the prefix", "debugging", "unknown"],
  ["Call the emergency contact", "operational", "unknown"],
  ["Creating the invoice", "unknown", "coding"],
  // unchanged: the separators and the derived words of task labels
  ["fix_login-2", "debugging", "debugging"],
  ["bugfix-session-store", "debugging", "debugging"],
  ["hotfix", "debugging", "debugging"],
  ["debugger", "debugging", "debugging"],
  ["implementation of the parser", "coding", "coding"],
  ["implementer", "coding", "coding"],
  ["researcher", "research", "research"],
  ["redeploy gateway", "operational", "operational"],
  ["configure the proxy", "operational", "operational"],
  ["deployment of the gateway", "operational", "operational"],
];

describe("task category of a label", () => {
  it.each(CATEGORIES)("%s (was %s) is %s", (label, _before, now) => {
    expect(classifyTask(label)).toBe(now);
  });
});

describe("keyword matching", () => {
  it.each([
    ["plan", "plan plans planned planning"],
    ["migrate", "migrate migrates migrated migrating"],
    ["fix", "fix fixes fixed fixing"],
    ["thorough", "thorough thoroughly"],
    ["comprehensive", "comprehensive comprehensively"],
    ["deep dive", "deep%dive deep%dives"],
  ])("finds the forms of %s", (keyword, forms) => {
    for (const form of forms.split(" ").map((f) => f.replace("%", " "))) {
      expect(hasKeyword(`Please ${form}, then stop`, keyword), form).toBe(true);
      expect(hasKeyword(form.toUpperCase(), keyword), form).toBe(true);
    }
  });

  it("takes any ending for a stem with a star", () => {
    for (const form of [
      "refactor",
      "refactoring",
      "refactoriza",
      "refactoritza",
      "Refactorización",
    ]) {
      expect(hasKeyword(`Please ${form}, then stop`, "refactor*"), form).toBe(true);
    }
    expect(hasKeyword("prerefactor", "refactor*")).toBe(false);
  });

  it.each([
    ["plan", "airplane explanation planes plants planet"],
    ["fix", "prefix fixture fixate"],
    ["review", "preview reviewer"],
    ["debug", "debugger"],
    ["hi", "this his architecture"],
    ["merge", "emergency submerged"],
  ])("does not find %s inside other words", (keyword, words) => {
    for (const word of words.split(" ")) {
      expect(hasKeyword(word, keyword), word).toBe(false);
    }
  });

  it("treats everything but a letter as the end of a word", () => {
    expect(hasKeyword("fix_login", "fix")).toBe(true);
    expect(hasKeyword("step2-review.md", "review")).toBe(true);
    expect(hasKeyword("(plan)", "plan")).toBe(true);
    expect(hasKeyword("replaní", "plan")).toBe(false);
  });

  it("hasWords takes the words exactly as written", () => {
    expect(hasWords("Check all the tests", "all the")).toBe(true);
    expect(hasWords("install the package", "all the")).toBe(false);
    expect(hasWords("the formats", "format")).toBe(false);
  });
});
