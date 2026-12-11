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
