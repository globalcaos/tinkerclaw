import { beforeEach, describe, expect, it } from "vitest";
import {
  CLAUDE_RECHECK_AT_MS as recheck,
  getBillingRouteView,
  setBillingSeatReader,
} from "./usage-snapshot-store.js";

function seat(fetchedAtMs: number, usedPercent = 25) {
  setBillingSeatReader("claude-code", () => ({
    route: { provider: "claude-code", auth: "cli-login", account: "fixture" },
    evidence: {
      route: "claude-cli",
      account: "fixture",
      fetchedAtMs,
      overageDisabled: true,
      windows: [{ usedPercent, resetAtMs: recheck + 86_400_000 }],
    },
  }));
}
const availability = (at: number) => getBillingRouteView("claude-code", undefined, at).availability;

describe("December 10 Claude hold", () => {
  beforeEach(() => seat(recheck - 1_000));
  it("closes even a good reading before 18:00 Madrid", () => {
    expect(availability(recheck - 1)).toBe("exhausted");
  });
  it("does not interpret the clock as a quota reading", () => {
    expect(availability(recheck)).toBe("exhausted");
    expect(availability(recheck + 33 * 60_000)).toBe("unverified");
    seat(recheck + 100, 100);
    expect(availability(recheck + 100)).toBe("exhausted");
    seat(recheck + 100);
    expect(getBillingRouteView("claude-code", undefined, recheck + 200)).toEqual({
      kind: "subscription",
      availability: "available",
      headroom: 0.75,
    });
  });
});

describe("Claude seat reading age", () => {
  it("stays valid for the 30-minute poll, not for 11 minutes only", () => {
    seat(recheck + 12 * 60_000);
    expect(availability(recheck + 12 * 60_000 + 25 * 60_000)).toBe("available");
    expect(availability(recheck + 12 * 60_000 + 40 * 60_000)).toBe("unverified");
  });
});
