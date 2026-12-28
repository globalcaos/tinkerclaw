import { afterEach, describe, expect, it, vi } from "vitest";
import { TASK_COST, taskCostLead, taskWeekShare } from "./rel-cost-table.js";
import {
  fallbackThinkLevel,
  rankRoleRoutes,
  roleLead,
  rolePair,
  taskRoute,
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

describe("cost per finished task", () => {
  const [opus, astra] = THALAMUS_ROLE_PAIRS.worker;
  const luna = "openai-codex/gpt-6-luna";
  const haiku = "claude-code/claude-haiku-5-5";
  const sonnet = "claude-code/claude-sonnet-5-6";
  afterEach(() => vi.unstubAllEnvs());

  it("uses the observed cost per result within a pair, never a metered model", () => {
    expect(taskWeekShare(luna, TASK_COST.scan[luna]!)).toBeLessThan(
      taskWeekShare(haiku, TASK_COST.scan[haiku]!)!,
    );
    expect(taskWeekShare("openai/gpt-6-luna", TASK_COST.scan[luna]!)).toBeUndefined();
    expect(taskCostLead("scan", [haiku, luna], haiku)).toBe(luna);
    expect(taskCostLead("short", [sonnet, astra!], astra!)).toBe(sonnet);
    expect(taskCostLead("long", [opus!, astra!], astra!)).toBe(astra);
    expect(taskRoute("worker", "Investigate the cause")?.pair).toEqual([opus, astra]);
  });

  it("keeps the picker and restores the former policy with either switch", () => {
    expect(taskRoute("megachat", "Count lines: a")).toBeUndefined();
    vi.stubEnv("OPENCLAW_THALAMUS_TASK_COST", "off");
    expect(taskRoute("worker", "Count lines: a")).toBeUndefined();
    expect(rolePair("slave")[0]).toBe("claude-code/claude-sonnet-5-5");
    vi.stubEnv("OPENCLAW_THALAMUS_TASK_COST", "on");
    vi.stubEnv("OPENCLAW_THALAMUS_QUOTA_SHARE", "off");
    expect(taskRoute("slave", "Count lines: a")).toBeUndefined();
  });

  it("only narrows closed work, escalates on failure, and respects code marks and writes", () => {
    const q = "Count lines: red\nblue";
    expect(taskRoute("worker", q)).toEqual({ kind: "scan", pair: [haiku, luna], lead: luna });
    expect(taskRoute("slave", "Summarize this: A pear is green.")?.lead).toBe(sonnet);
    expect(taskRoute("slave", "Read the minutes")?.pair).toEqual([sonnet, astra]);
    for (const prompt of [
      "Count lines",
      "Extract dates and decide: today",
      "Format JSON: run the deploy",
      "Count lines: foo.ts",
      "Count lines: " + "x".repeat(4000),
    ]) {
      expect(taskRoute("worker", prompt)?.pair).toEqual([opus, astra]);
    }
    expect(taskRoute("slave", "Retry the extraction")?.pair).toEqual([opus, astra]);
    expect(taskRoute("slave", q, { code: true })?.pair).toEqual([opus, astra]);
    expect(taskRoute("slave", q, { writes: ["src/a.ts"] })?.pair).toEqual([opus, astra]);
    expect(taskRoute("slave", q, { writes: ["result.md"] })?.pair).toEqual([opus, astra]);
    for (const previousModel of [opus!, astra!, "codex/gpt-6.3-astra"]) {
      expect(taskRoute("slave", q, { previousModel })?.pair).toEqual([opus, astra]);
    }
    expect(taskRoute("slave", q, { previousModel: luna })?.pair).toEqual([haiku, luna]);
  });

  it("lets a tight window beat the cheap lead without bringing back Astra", () => {
    const promptText = "Sort names: Amy, Joe";
    const route = taskRoute("slave", promptText)!;
    const ranked = rankRoleRoutes({
      role: "slave",
      promptText,
      pair: route.pair,
      preferredKey: route.lead,
      candidates: [luna, haiku, astra!].map((key) => ({ key, effort: "low", strength: 0.6 })),
      share: {
        outlooks: new Map([
          ["openai", { supply: "openai", ratio: 0.1 }],
          ["anthropic", { supply: "anthropic", ratio: 1.5 }],
        ]),
      },
    });
    expect(ranked.map((r) => r.key)).toEqual([haiku, luna]);
  });
});
