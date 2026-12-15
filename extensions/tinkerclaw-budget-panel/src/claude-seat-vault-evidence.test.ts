import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  CLAUDE_SEAT_MAX_AGE_MS,
  getBillingRouteView,
  setBillingSeatReader,
} from "openclaw/plugin-sdk/fork-usage-metrics";
import { afterEach, describe, expect, it, vi } from "vitest";
import { armSwitchRefetch } from "../index.js";
import { readKeeperReading, vaultSeatEvidence, type KeeperReading } from "./claude-accounts.js";

/**
 * Guards the 2026-12-12 gap: at 16:10:08 the seat keeper moved Claude Code to a fresh account
 * (week 0 %), the panel refused its report because the gateway still held the old login, and Auto
 * sent a chat to another model at 16:11:11 because the claude-code route was "unverified".
 */

const LIVE = "owner@acme.ai";
const OTHER = "owner@gmail.com";
const NOW = Date.parse("2026-12-12T16:11:00+01:00");
const s = (ms: number) => Math.floor(ms / 1000);
const WEEK_RESET = s(Date.parse("2026-12-19T07:00:00+01:00"));

/** The keeper's reading of the new seat, as claude-seat-vault.py writes it (16:10). */
const fresh = (over: Partial<KeeperReading> = {}): KeeperReading => ({
  utilization: 0,
  resetsAt: WEEK_RESET,
  status: "allowed",
  at: s(NOW - 60_000),
  overage: { status: "rejected", disabledReason: "org_level_disabled", using: false },
  ...over,
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("vaultSeatEvidence", () => {
  it("a fresh reading of the live account is claude-cli evidence for that account", () => {
    expect(vaultSeatEvidence(fresh(), LIVE, NOW, CLAUDE_SEAT_MAX_AGE_MS)).toEqual({
      route: "claude-cli",
      account: LIVE,
      fetchedAtMs: NOW - 60_000 - ((NOW - 60_000) % 1000),
      overageDisabled: true,
      limitReached: false,
      windows: [{ usedPercent: 0, resetAtMs: WEEK_RESET * 1000 }],
    });
  });

  it("carries the 5-hour window first when the keeper read one", () => {
    const five = { utilization: 0.4, resetsAt: s(NOW + 3_600_000), status: "allowed" };
    const ev = vaultSeatEvidence(
      fresh({ utilization: 0.25, fiveHour: five }),
      LIVE,
      NOW,
      CLAUDE_SEAT_MAX_AGE_MS,
    );
    expect(ev?.windows).toEqual([
      { usedPercent: 40, resetAtMs: five.resetsAt * 1000 },
      { usedPercent: 25, resetAtMs: WEEK_RESET * 1000 },
    ]);
  });

  it("no evidence from a stale, future, error-only or missing reading", () => {
    const max = CLAUDE_SEAT_MAX_AGE_MS;
    expect(vaultSeatEvidence(fresh({ at: s(NOW - max - 1000) }), LIVE, NOW, max)).toBeUndefined();
    expect(vaultSeatEvidence(fresh({ at: s(NOW + 5000) }), LIVE, NOW, max)).toBeUndefined();
    expect(vaultSeatEvidence({ at: s(NOW) } as KeeperReading, LIVE, NOW, max)).toBeUndefined();
    expect(vaultSeatEvidence(undefined, LIVE, NOW, max)).toBeUndefined();
  });

  it("overage counts as off only when the same line proved it", () => {
    const off = (overage?: KeeperReading["overage"]) =>
      vaultSeatEvidence(fresh({ overage }), LIVE, NOW, CLAUDE_SEAT_MAX_AGE_MS)?.overageDisabled;
    expect(off(undefined)).toBe(false); // a keeper from before 2026-12-12
    expect(off({ status: "allowed", using: false })).toBe(false);
    expect(off({ status: "rejected", using: false })).toBe(false); // no reason given
    expect(off({ status: "rejected", disabledReason: "org_level_disabled", using: true })).toBe(
      false,
    );
  });

  it("a rejected week or 5-hour window is a reached limit", () => {
    const ev = (over: Partial<KeeperReading>) =>
      vaultSeatEvidence(fresh(over), LIVE, NOW, CLAUDE_SEAT_MAX_AGE_MS)?.limitReached;
    expect(ev({ status: "rejected", utilization: 1 })).toBe(true);
    expect(
      ev({ fiveHour: { utilization: 1.01, resetsAt: s(NOW + 600_000), status: "rejected" } }),
    ).toBe(true);
  });

  it("readKeeperReading picks the named account only", () => {
    const dir = mkdtempSync(join(tmpdir(), "seat-vault-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "readings.json"),
      JSON.stringify({ [OTHER]: fresh({ utilization: 1, status: "rejected" }) }),
    );
    expect(readKeeperReading(LIVE, dir)).toBeUndefined();
    expect(readKeeperReading(OTHER, dir)?.utilization).toBe(1);
  });
});

describe("the core accepts it: empty usage cache + keeper reading → claude-code available", () => {
  it("binds the vault reading and Auto may use the seat", () => {
    // The reader the panel registers, reduced to its fallback branch: the usage cache holds
    // nothing for the live account (the refused report stored data: null).
    const readings: Record<string, KeeperReading> = { [LIVE]: fresh() };
    setBillingSeatReader("claude-code", () => {
      const evidence = vaultSeatEvidence(readings[LIVE], LIVE, NOW, CLAUDE_SEAT_MAX_AGE_MS);
      return evidence
        ? { route: { provider: "claude-code", auth: "cli-login", account: LIVE }, evidence }
        : undefined;
    });
    expect(getBillingRouteView("claude-code", undefined, NOW)).toEqual({
      kind: "subscription",
      availability: "available",
      headroom: 1,
    });
    // Without overage proof the spend guard still refuses it.
    readings[LIVE] = fresh({ overage: undefined });
    expect(getBillingRouteView("claude-code", undefined, NOW).availability).toBe("unverified");
    // A reading 33 minutes old is no evidence: back to unverified.
    readings[LIVE] = fresh({ at: s(NOW - 33 * 60_000) });
    expect(getBillingRouteView("claude-code", undefined, NOW)).toEqual({
      kind: "unknown",
      availability: "unverified",
    });
  });
});

describe("armSwitchRefetch: 'asking again in 2 min' is now true", () => {
  it("arms one refetch per profile and runs it after the failed-fetch TTL", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    expect(armSwitchRefetch("claude-cli", run)).toBe(true);
    expect(armSwitchRefetch("claude-cli", run)).toBe(false); // a second refusal meanwhile
    vi.advanceTimersByTime(2 * 60_000);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(run).toHaveBeenCalledTimes(1);
    // fired: the next refusal may arm again
    expect(armSwitchRefetch("claude-cli", run)).toBe(true);
    vi.advanceTimersByTime(2 * 60_000 + 1_000);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
