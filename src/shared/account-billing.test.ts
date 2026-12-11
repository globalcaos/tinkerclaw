import { describe, expect, it } from "vitest";
import {
  billingRoute,
  classifyAccountRoute,
  seatAvailability,
  type SeatEvidence,
} from "./account-billing.js";

const now = 100_000;
const report: SeatEvidence = {
  route: "chatgpt",
  account: "a",
  fetchedAtMs: now - 60,
  overageDisabled: true,
  windows: [
    { usedPercent: 11, resetAtMs: now + 100 },
    { usedPercent: 89, resetAtMs: now + 200 },
  ],
};
const route = {
  provider: "openai-codex",
  endpoint: "https://chatgpt.com/backend-api/codex",
  auth: "oauth",
  account: "a",
} as const;

describe("account billing", () => {
  it("does not borrow a subscription from the same model family or another login", () => {
    expect(classifyAccountRoute(route, report)).toBe("subscription");
    expect(classifyAccountRoute({ ...route, account: "b" }, report)).toBe("unknown");
    expect(classifyAccountRoute({ ...route, auth: "api-key" }, report)).toBe("metered");
    expect(
      classifyAccountRoute({ ...route, endpoint: "https://chatgpt.com.example.test" }, report),
    ).toBe("unknown");
    expect(billingRoute("openai", "gpt-6.2-sol")).toBe("metered");
    expect(billingRoute("openai-codex", "gpt-6.2-sol")).toBe("unknown");
  });
  it("does not infer local billing from a proxy or vendor name", () => {
    expect(classifyAccountRoute({ provider: "ollama", endpoint: "http://127.0.0.1:11434" })).toBe(
      "local",
    );
    expect(
      classifyAccountRoute({ provider: "ollama", endpoint: "https://example.test/ollama" }),
    ).toBe("unknown");
    expect(
      classifyAccountRoute({ provider: "deepinfra", endpoint: "http://127.0.0.1:18921" }),
    ).toBe("metered");
  });
  it("waits for new evidence after a binding window rolls over", () => {
    expect(seatAvailability(report, now, 1000)).toBe("available");
    const spent = {
      ...report,
      windows: [report.windows[0], { usedPercent: 100, resetAtMs: now + 100 }],
    };
    expect(seatAvailability(spent, now, 1000)).toBe("exhausted");
    expect(seatAvailability(spent, now + 100, 1000)).toBe("unverified");
    expect(
      seatAvailability(
        { ...report, fetchedAtMs: now + 101, windows: [{ usedPercent: 0, resetAtMs: now + 1000 }] },
        now + 101,
        1000,
      ),
    ).toBe("available");
  });
  it("rejects stale, errored, missing and overage-capable evidence", () => {
    expect(seatAvailability(undefined, now, 1000)).toBe("unverified");
    expect(seatAvailability(report, now, 59)).toBe("unverified");
    expect(seatAvailability({ ...report, error: true }, now, 1000)).toBe("unverified");
    expect(seatAvailability({ ...report, overageDisabled: false }, now, 1000)).toBe("unverified");
  });
});
