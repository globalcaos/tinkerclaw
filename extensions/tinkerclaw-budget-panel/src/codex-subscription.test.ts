import { describe, expect, it } from "vitest";
import { codexSubscriptionEvidence } from "./codex-subscription.js";

const usage = {
  credits: { has_credits: false, unlimited: false, balance: "0.00" },
  rate_limit: {
    limit_reached: false,
    primary_window: { used_percent: 25, reset_at: 300 },
  },
};

describe("Codex subscription evidence", () => {
  it("accepts an included quota window bound to the queried credential", () => {
    expect(codexSubscriptionEvidence(usage, "account", 1000)).toEqual({
      route: "chatgpt",
      account: "account",
      fetchedAtMs: 1000,
      overageDisabled: true,
      limitReached: false,
      windows: [{ usedPercent: 25, resetAtMs: 300_000 }],
    });
  });

  it.each([
    {},
    { has_credits: false, balance: 0 },
    { has_credits: true, unlimited: false, balance: 0 },
    { has_credits: false, unlimited: true, balance: 0 },
    { has_credits: false, unlimited: false, balance: "1.00" },
  ])("rejects uncertain or paid balances: %j", (credits) => {
    expect(codexSubscriptionEvidence({ ...usage, credits }, "account", 1000)).toBeUndefined();
  });

  it("preserves exhausted quota and does not invent a missing window value", () => {
    const rate_limit = {
      ...usage.rate_limit,
      limit_reached: true,
      secondary_window: { reset_at: 500 },
    };
    const evidence = codexSubscriptionEvidence({ ...usage, rate_limit }, "account", 1000);
    expect(evidence?.limitReached).toBe(true);
    expect(evidence?.windows[1]).toEqual({ usedPercent: Number.NaN, resetAtMs: 500_000 });
  });
});
