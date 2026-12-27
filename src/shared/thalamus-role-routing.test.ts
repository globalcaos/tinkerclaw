import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fallbackThinkLevel,
  rankRoleRoutes,
  roleLead,
  rolePair,
  THALAMUS_ROLE_PAIRS,
} from "./thalamus-role-routing.js";

const roles = ["megachat", "worker", "slave"] as const;

describe.each(roles)("%s role", (role) => {
  const [claude, gpt] = THALAMUS_ROLE_PAIRS[role];
  const seat = (key: string, headroom = 0.8, strength = 0.5) => ({
    key,
    effort: "medium",
    headroom,
    strength,
  });
  it("never climbs or drops a role when a seat is exhausted", () => {
    const other = { key: "openai/gpt-6.2-sol", effort: "high", headroom: 1, strength: 1 };
    for (const key of [gpt, claude]) {
      expect(
        rankRoleRoutes({
          role,
          promptText: "Implement the patch",
          candidates: [other, seat(key)],
        }).map((r) => r.key),
      ).toEqual([key]);
    }
    expect(
      rankRoleRoutes({ role, promptText: "Implement the patch", candidates: [other] }),
    ).toEqual([]);
  });
  it("can prefer either peer on merits when both have room", () => {
    for (const [best, other] of [
      [claude, gpt],
      [gpt, claude],
    ]) {
      expect(
        rankRoleRoutes({
          role,
          promptText: "Audit the regression",
          candidates: [seat(other, 0.95, 0.6), seat(best, 0.5, 0.9)],
        })[0]?.key,
      ).toBe(best);
    }
    expect(
      rankRoleRoutes({
        role,
        promptText: "Check status",
        candidates: [seat(claude, 0.01), seat(gpt, 0.95)],
      })[0]?.key,
    ).toBe(gpt);
  });
  it.each([
    ["List the files", "low"],
    ["Implement the patch", "medium"],
    ["Debug a concurrency regression", "high"],
  ])("adapts effort for %s", (promptText, effort) => {
    const candidates = ["low", "medium", "high"].map((e) => ({
      key: claude,
      effort: e,
    }));
    expect(rankRoleRoutes({ role, promptText, candidates })[0]?.effort).toBe(effort);
  });
});

it("runs the bias row's model at the row's effort, outside its role pair too", () => {
  const astra = "openai-codex/gpt-6.3-astra";
  const candidates = ["low", "medium", "high"].flatMap((effort) => [
    { key: astra, effort },
    { key: THALAMUS_ROLE_PAIRS.worker[0], effort },
  ]);
  const ranked = rankRoleRoutes({
    role: "worker",
    promptText: "List the files",
    candidates,
    preferredKey: astra,
    preferredEffort: "high",
  });
  expect(ranked.map((r) => `${r.key}@${r.effort}`)).toEqual([
    `${astra}@high`,
    `${THALAMUS_ROLE_PAIRS.worker[0]}@low`,
  ]);
});

describe("role leads (2026-12-21: Astra at max for every chat but the mega-chats)", () => {
  const astra = "openai-codex/gpt-6.3-astra";
  const opus = "claude-code/claude-opus-5-5";
  const sonnet = "claude-code/claude-sonnet-5-5";
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it("names Astra for workers and slaves, and no lead for mega-chats", () => {
    expect(roleLead("worker")).toBe(astra);
    expect(roleLead("slave")).toBe(astra);
    expect(roleLead("megachat")).toBeUndefined();
  });
  it("gives the old leads and pairs back with one setting", () => {
    vi.stubEnv("OPENCLAW_THALAMUS_QUOTA_SHARE", "off");
    expect(roleLead("worker")).toBe(opus);
    expect(roleLead("slave")).toBe(sonnet);
    expect(rolePair("worker")).toEqual([opus, "openai-codex/gpt-6.2-sol"]);
    expect(rolePair("slave")).toEqual([sonnet, "openai-codex/gpt-6.1-terra"]);
  });
  it("runs Astra at max whatever the task, and Opus at the row's effort", () => {
    const candidates = ["low", "medium", "high", "max"].flatMap((effort) => [
      { key: astra, effort },
      { key: opus, effort },
    ]);
    const ranked = rankRoleRoutes({
      role: "worker",
      promptText: "List the files",
      candidates,
      preferredKey: astra,
      rowKey: opus,
      preferredEffort: "medium",
      share: { outlooks: new Map() },
    });
    expect(ranked.map((r) => `${r.key}@${r.effort}`)).toEqual([`${astra}@max`, `${opus}@medium`]);
  });
  it("puts paid extra usage after a model with room, the mega-chat's row included", () => {
    expect(
      rankRoleRoutes({
        role: "megachat",
        promptText: "Plan the week",
        candidates: [
          { key: opus, effort: "medium", extraUsage: true },
          { key: astra, effort: "max" },
        ],
        preferredKey: opus,
      }).map((r) => r.key),
    ).toEqual([astra, opus]);
  });
  it("does not carry Astra's max to a fallback on Opus, nor Opus's medium to Astra", () => {
    const base = { thinkSource: "thalamus", primaryKey: "codex/gpt-6.3-astra", key: opus };
    expect(fallbackThinkLevel({ ...base, thinkLevel: "max" })).toBe("medium");
    expect(fallbackThinkLevel({ ...base, thinkSource: "pin", thinkLevel: "max" })).toBe("max");
    expect(
      fallbackThinkLevel({
        thinkSource: "thalamus",
        primaryKey: opus,
        key: "codex/gpt-6.3-astra",
        thinkLevel: "medium",
      }),
    ).toBe("max");
  });
});
