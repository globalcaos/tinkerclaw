import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import {
  getGrokSeatAvailability,
  getUsageSnapshot,
  isGrokCliEndpoint,
  setUsageSnapshot,
} from "./usage-snapshot-store.js";

const now = 1_000_000;
const snapshot = { lastSuccessfulFetch: 0, providers: {} };
const evidence = {
  route: "grok-cli" as const,
  account: createHash("sha256").update("test-credential").digest("hex"),
  fetchedAtMs: now,
  windows: [{ usedPercent: 50, resetAtMs: now + 60 * 60_000 }],
  overageDisabled: true,
};

afterEach(() => setUsageSnapshot(null));

it("binds private proof to the exact credential and revokes it without wiping UI data", () => {
  setUsageSnapshot(snapshot, evidence);
  expect(getUsageSnapshot()).toEqual(snapshot);
  expect(getGrokSeatAvailability("test-credential", now)).toBe("available");
  expect(getGrokSeatAvailability("rotated", now)).toBe("unverified");
  expect(getGrokSeatAvailability("test-credential", now + 12 * 60_000)).toBe("unverified");
  setUsageSnapshot(undefined);
  expect(getUsageSnapshot()).toEqual(snapshot);
  expect(getGrokSeatAvailability("test-credential", now)).toBe("unverified");
});

it("refuses overage-enabled, exhausted and incomplete quota", () => {
  setUsageSnapshot(snapshot, { ...evidence, overageDisabled: false });
  expect(getGrokSeatAvailability("test-credential", now)).toBe("unverified");
  setUsageSnapshot(snapshot, { ...evidence, windows: [{ usedPercent: 100, resetAtMs: now + 1 }] });
  expect(getGrokSeatAvailability("test-credential", now)).toBe("exhausted");
  setUsageSnapshot(snapshot, { ...evidence, windows: [{ usedPercent: 50 }] });
  expect(getGrokSeatAvailability("test-credential", now)).toBe("unverified");
});

it("accepts only the canonical Grok CLI transport base URL", () => {
  expect(isGrokCliEndpoint("https://cli-chat-proxy.grok.com/v1")).toBe(true);
  expect(isGrokCliEndpoint("https://api.x.ai/v1")).toBe(false);
  expect(isGrokCliEndpoint("https://cli-chat-proxy.grok.com.example.org/v1")).toBe(false);
});
