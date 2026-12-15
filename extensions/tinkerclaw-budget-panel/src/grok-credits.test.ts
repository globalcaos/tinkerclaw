import { describe, expect, it } from "vitest";
import { grokCreditsUsagePercent } from "./grok-credits.js";

const now = Date.parse("2026-12-15T11:22:00Z");
const ledger = {
  currentPeriod: {
    type: "USAGE_PERIOD_TYPE_WEEKLY",
    start: "2026-12-14T12:57:53Z",
    end: "2026-12-21T12:57:53Z",
  },
  isUnifiedBillingUser: true,
  onDemandCap: { val: 0 },
  onDemandUsed: { val: 0 },
  prepaidBalance: { val: 0 },
};

describe("Grok included usage", () => {
  it("reads a unified weekly ledger whose zero percentage is omitted", () => {
    expect(grokCreditsUsagePercent(ledger, now)).toBe(0);
  });

  it("keeps the authoritative percentage, including a spent allowance", () => {
    expect(grokCreditsUsagePercent({ ...ledger, creditUsagePercent: 100 }, now)).toBe(100);
  });

  it.each([
    undefined,
    {},
    { ...ledger, creditUsagePercent: null },
    { ...ledger, isUnifiedBillingUser: false },
    { ...ledger, currentPeriod: { ...ledger.currentPeriod, end: "2026-12-15T00:00:00Z" } },
    { ...ledger, monthlyLimit: { val: 500 } },
    { ...ledger, productUsage: [{ usagePercent: 50 }] },
    { ...ledger, onDemandCap: undefined },
    { ...ledger, onDemandCap: { val: 500 } },
    { ...ledger, onDemandUsed: { val: 100 } },
    { ...ledger, prepaidBalance: { val: 500 } },
  ])("keeps ambiguous or billable ledgers unverified without a percentage (%j)", (config) => {
    expect(grokCreditsUsagePercent(config, now)).toBeUndefined();
  });
});
