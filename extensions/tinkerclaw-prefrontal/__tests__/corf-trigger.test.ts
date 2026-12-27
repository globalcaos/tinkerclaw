import { describe, it, expect } from "vitest";
import { shouldTriggerCorf, getCorfDebatePrompt } from "../corf-trigger.js";

const ON = { enabled: true };

describe("shouldTriggerCorf", () => {
  it("triggers for architecture decisions", () => {
    expect(shouldTriggerCorf("architect the new payment system", ON)).toBe(true);
  });

  it("triggers for destructive operations", () => {
    expect(shouldTriggerCorf("delete all user records permanently", ON)).toBe(true);
    expect(shouldTriggerCorf("drop table users", ON)).toBe(true);
  });

  it("triggers for security tasks", () => {
    expect(shouldTriggerCorf("security review of the auth endpoints", ON)).toBe(true);
    expect(shouldTriggerCorf("rotate the credential keys", ON)).toBe(true);
  });

  it("triggers for migration tasks", () => {
    expect(shouldTriggerCorf("migrate the database to postgres", ON)).toBe(true);
  });

  it("triggers for production deployments", () => {
    expect(shouldTriggerCorf("deploy to prod the new API version", ON)).toBe(true);
  });

  it("triggers for explicit user requests", () => {
    expect(shouldTriggerCorf("debate this approach before we proceed", ON)).toBe(true);
    expect(shouldTriggerCorf("get a second opinion on this design", ON)).toBe(true);
    expect(shouldTriggerCorf("run a round table on the architecture", ON)).toBe(true);
  });

  it("does NOT trigger for regular coding", () => {
    expect(shouldTriggerCorf("add a button to the login page", ON)).toBe(false);
    expect(shouldTriggerCorf("fix the CSS alignment issue", ON)).toBe(false);
  });

  it("does NOT trigger for a risky word inside another word", () => {
    expect(shouldTriggerCorf("ask the secretary for the reproduction", ON)).toBe(false);
    expect(shouldTriggerCorf("validate within ten seconds", ON)).toBe(false);
    expect(shouldTriggerCorf("the migrated tables and two architectural changes", ON)).toBe(true);
  });

  it("does NOT trigger when disabled", () => {
    expect(shouldTriggerCorf("architect everything", { enabled: false })).toBe(false);
  });

  it("does NOT trigger for short messages", () => {
    expect(shouldTriggerCorf("delete", ON)).toBe(false);
  });

  it("an explicit request triggers however short the message is", () => {
    expect(shouldTriggerCorf("synapse", ON)).toBe(true);
    expect(shouldTriggerCorf("Synapse!", ON)).toBe(true);
    expect(shouldTriggerCorf("synapse", { enabled: false })).toBe(false);
  });

  it("matches whole words, with their plain endings", () => {
    for (const task of [
      "study the reproduction of the bug",
      "ask the secretary for the form",
      "deploy to product pages first",
      "validate within the limits given",
    ]) {
      expect(shouldTriggerCorf(task, ON), task).toBe(false);
    }
    for (const task of [
      "rotate the secrets this week",
      "the old rows were deleted today",
      "an architectural question for you",
      "restart it in production, please",
      "Migrations run at night",
    ]) {
      expect(shouldTriggerCorf(task, ON), task).toBe(true);
    }
  });

  it("does NOT trigger for empty input", () => {
    expect(shouldTriggerCorf("", ON)).toBe(false);
  });
});

describe("getCorfDebatePrompt", () => {
  it("includes the task description", () => {
    const prompt = getCorfDebatePrompt("migrate to postgres");
    expect(prompt).toContain("migrate to postgres");
  });

  it("quotes a long task only in part", () => {
    const prompt = getCorfDebatePrompt(`migrate ${"row ".repeat(1000)}`);
    expect(prompt).toContain("migrate row row");
    expect(prompt.length).toBeLessThan(getCorfDebatePrompt("").length + 310);
  });

  it("includes debate instructions", () => {
    const prompt = getCorfDebatePrompt("test");
    expect(prompt).toContain("Propose your approach");
    expect(prompt).toContain("failure modes");
    expect(prompt).toContain("alternative approaches");
  });
});
