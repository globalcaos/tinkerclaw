import { describe, expect, it } from "vitest";
import { rankRoleRoutes, THALAMUS_ROLE_PAIRS } from "./thalamus-role-routing.js";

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
      key: gpt.replace(/^openai-codex\//, "codex/"),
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

describe("paced role ranking (2026-12-13)", () => {
  const [opus, sol] = THALAMUS_ROLE_PAIRS.worker;
  const seat = (key: string, pace: number | undefined, strength = 0.5) => ({
    key,
    effort: "medium",
    headroom: 0.8,
    strength,
    pace,
  });
  it("gives the turn to the supply furthest behind its pace", () => {
    for (const [behind, ahead] of [
      [opus, sol],
      [sol, opus],
    ]) {
      expect(
        rankRoleRoutes({
          role: "worker",
          promptText: "Implement the patch",
          candidates: [seat(ahead, 0.05), seat(behind, -0.01)],
          paced: true,
        })[0]?.key,
      ).toBe(behind);
    }
  });
  it("lets the preferred row lead only without pace", () => {
    const candidates = [seat(opus, 0.2), seat(sol, -0.1)];
    const args = { role: "worker" as const, promptText: "Implement the patch", candidates };
    expect(rankRoleRoutes({ ...args, preferredKey: opus })[0]?.key).toBe(opus);
    expect(rankRoleRoutes({ ...args, preferredKey: opus, paced: true })[0]?.key).toBe(sol);
  });
  it("keeps the stronger model when the strength gap beats the allowed trade", () => {
    expect(
      rankRoleRoutes({
        role: "worker",
        promptText: "Implement the patch",
        candidates: [seat(opus, 0.3, 0.9), seat(sol, -0.3, 0.7)],
        paced: true,
      })[0]?.key,
    ).toBe(opus);
    expect(
      rankRoleRoutes({
        role: "worker",
        promptText: "Implement the patch",
        candidates: [seat(opus, 0.3, 0.75), seat(sol, -0.3, 0.7)],
        paced: true,
      })[0]?.key,
    ).toBe(sol);
  });
  it("falls back to the old rule, row lead included, when a pace is unknown", () => {
    expect(
      rankRoleRoutes({
        role: "worker",
        promptText: "Implement the patch",
        candidates: [seat(opus, undefined, 0.9), seat(sol, -0.5, 0.5)],
        paced: true,
      })[0]?.key,
    ).toBe(opus);
    expect(
      rankRoleRoutes({
        role: "worker",
        promptText: "Implement the patch",
        candidates: [seat(opus, undefined, 0.1), seat(sol, -0.5, 0.9)],
        preferredKey: opus,
        paced: true,
      })[0]?.key,
    ).toBe(opus);
  });
});
