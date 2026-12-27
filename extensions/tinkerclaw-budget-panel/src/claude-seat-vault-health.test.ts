import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_SEAT_MAX_AGE_MS,
  getBillingRouteView,
  setBillingSeatReader,
} from "openclaw/plugin-sdk/fork-usage-metrics";
import { afterEach, describe, expect, it } from "vitest";
import {
  claudeKeeperExtraUsage,
  primeVaultHealth,
  readKeeperReading,
  readingsFromVaultHealth,
  snapshotSeats,
  vaultSeatEvidence,
  vaultSeatLabel,
  type VaultHealthRow,
} from "./claude-accounts.js";

// 2026-12-19, 19:11: the pinned seat ran out of week and extra usage; the Pi moved to a seat at 0 %,
// and Thalamus still held every code turn. readings.json (frozen since the vault went live on 12-17)
// held a 53-hour-old row for every account, so `readKeeperReading(account) ?? <vault health>` took
// the stale row and dropped it as too old; and the vault row it never reached had no reset times and
// no extra-usage flag, so it could not have opened the seat either. These tests walk the same path
// Thalamus takes: health row -> reading -> seat evidence -> getBillingRouteView.

const LIVE = "live@example.com";
const OTHER = "other@example.com";
const NOW = Date.parse("2026-12-19T19:30:00+01:00");
const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

function row(over: Partial<VaultHealthRow> = {}, account = LIVE): VaultHealthRow {
  return {
    provider: "claude",
    seat: vaultSeatLabel(account),
    ok: true,
    weekPct: 0,
    fivePct: null,
    observedAt: iso(NOW - 4 * MIN),
    weekResetsAt: iso(NOW + 6 * 24 * 60 * MIN),
    fiveResetsAt: null,
    extraUsageEnabled: false,
    ...over,
  };
}

/** What Thalamus sees for claude-code when the seat reader serves this reading. */
function routeView(reading: ReturnType<typeof readKeeperReading>) {
  const evidence = vaultSeatEvidence(reading, LIVE, NOW, CLAUDE_SEAT_MAX_AGE_MS);
  setBillingSeatReader("claude-code", () =>
    evidence
      ? { route: { provider: "claude-code", auth: "cli-login", account: LIVE }, evidence }
      : undefined,
  );
  return getBillingRouteView("claude-code", undefined, NOW);
}

function seatDir(accounts: string[], readings: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "seat-vault-"));
  for (const a of accounts) {
    mkdirSync(join(dir, a));
  }
  writeFileSync(join(dir, "readings.json"), JSON.stringify(readings));
  const client = join(dir, "client.json");
  writeFileSync(client, JSON.stringify({ endpoints: [] }));
  return { dir, client };
}

afterEach(() => primeVaultHealth(undefined, NOW));

describe("claude-code seat evidence from the LLM vault health", () => {
  it("labels a seat by the same hash the vault publishes", () => {
    // Values from the server's own formula (llmvaultd.py health(): sha256("claude:" + e-mail)[:8]).
    expect(vaultSeatLabel(LIVE)).toBe("seat-fcaf9147");
    expect(vaultSeatLabel(OTHER)).toBe("seat-f3d0c57b");
  });

  it("a served seat with room and extra usage off reads available", () => {
    const r = readingsFromVaultHealth({ logins: [row()] }, [LIVE, OTHER], NOW)[LIVE];
    expect(routeView(r)).toMatchObject({ kind: "subscription", availability: "available" });
  });

  it("a stale readings.json row does not hide the vault (the 12-19 hold)", () => {
    const stale = { utilization: 1, status: "rejected", at: Math.floor(NOW / 1000) - 53 * 3600 };
    const { dir, client } = seatDir([LIVE, OTHER], { [LIVE]: stale, [OTHER]: stale });
    primeVaultHealth({ logins: [row(), row({ weekPct: 100 }, OTHER)] }, NOW);
    const r = readKeeperReading(LIVE, dir, client, NOW);
    expect(r?.utilization).toBe(0);
    expect(routeView(r).availability).toBe("available");
    expect(readKeeperReading(OTHER, dir, client, NOW)?.status).toBe("rejected");
  });

  it("without a vault client the keeper file is still read", () => {
    const { dir } = seatDir([LIVE], { [LIVE]: { utilization: 0.5, at: 1 } });
    expect(readKeeperReading(LIVE, dir, join(dir, "missing.json"), NOW)?.utilization).toBe(0.5);
  });

  it("the spend guard keeps its force: extra usage on or unstated is not room", () => {
    for (const extraUsageEnabled of [true, null]) {
      const r = readingsFromVaultHealth({ logins: [row({ extraUsageEnabled })] }, [LIVE], NOW)[
        LIVE
      ];
      expect(routeView(r).availability).toBe("unverified");
    }
  });

  it("a granted seat with extra usage on: subscription while it has room, paid credit only after", () => {
    const view = (over: Partial<VaultHealthRow>) => {
      const r = readingsFromVaultHealth(
        { logins: [row({ extraUsageEnabled: true, extraUsagePayable: true, ...over })] },
        [LIVE],
        NOW,
      )[LIVE];
      const evidence = vaultSeatEvidence(r, LIVE, NOW, CLAUDE_SEAT_MAX_AGE_MS)!;
      setBillingSeatReader("claude-code", () => ({
        route: { provider: "claude-code", auth: "cli-login", account: LIVE },
        evidence: { ...evidence, extraUsage: claudeKeeperExtraUsage(r) },
      }));
      return getBillingRouteView("claude-code", undefined, NOW);
    };
    for (const extraUsagePayable of [false, null]) {
      expect(view({ weekPct: 100, extraUsagePayable }).extraUsageUntilMs).toBeUndefined();
    }
    const open = view({ weekPct: 40 });
    expect(open).toMatchObject({ availability: "available", headroom: 0.6 });
    expect(open.extraUsageUntilMs).toBeUndefined();
    const five = { fivePct: 98, fiveResetsAt: iso(NOW + 60 * MIN) };
    for (const over of [{ weekPct: 97 }, { weekPct: 100 }, five]) {
      const spent = view(over);
      expect(spent.availability).toBe("unverified");
      expect(spent.extraUsageUntilMs).toBeGreaterThan(NOW);
    }
  });

  it("publishes every seat with its own week and reset", () => {
    const readings = readingsFromVaultHealth(
      { logins: [row({ weekPct: 62 }), row({ weekPct: 100 }, OTHER)] },
      [LIVE, OTHER],
      NOW,
    );
    const reset = Math.floor((NOW + 6 * 24 * 60 * MIN) / 1000) * 1000;
    const vault = { accounts: [LIVE, OTHER, "unread@example.com"], readings };
    expect(snapshotSeats(vault, NOW + CLAUDE_SEAT_MAX_AGE_MS, CLAUDE_SEAT_MAX_AGE_MS)).toEqual([]);
    expect(snapshotSeats(vault, NOW, CLAUDE_SEAT_MAX_AGE_MS)).toEqual([
      { label: "live", sevenDayUtilization: 62, fiveHourUtilization: 0, sevenDayResetAt: reset },
      { label: "other", sevenDayUtilization: 100, fiveHourUtilization: 0, sevenDayResetAt: reset },
    ]);
  });

  it("a full week, a full 5-hour window or an unpaid seat is exhausted", () => {
    const five = { fivePct: 100, fiveResetsAt: iso(NOW + 60 * MIN) };
    for (const over of [{ weekPct: 100 }, five, { unpaid: true }]) {
      const r = readingsFromVaultHealth({ logins: [row(over)] }, [LIVE], NOW)[LIVE];
      expect(routeView(r).availability).toBe("exhausted");
    }
  });

  it("no reading from a seat the vault cannot serve, an old vault, a passed reset or another seat", () => {
    const cases: Array<Partial<VaultHealthRow>> = [
      { ok: false },
      { refreshBlocked: true },
      { observedAt: null },
      { weekResetsAt: null },
      { weekResetsAt: iso(NOW - MIN) },
    ];
    for (const over of cases) {
      expect(readingsFromVaultHealth({ logins: [row(over)] }, [LIVE], NOW)[LIVE]).toBeUndefined();
    }
    expect(
      readingsFromVaultHealth({ logins: [row({}, OTHER)] }, [LIVE], NOW)[LIVE],
    ).toBeUndefined();
  });

  it("a reading older than the seat evidence limit opens nothing", () => {
    const old = row({ observedAt: iso(NOW - CLAUDE_SEAT_MAX_AGE_MS - MIN) });
    const r = readingsFromVaultHealth({ logins: [old] }, [LIVE], NOW)[LIVE];
    expect(r).toBeDefined();
    expect(routeView(r).availability).toBe("unverified");
  });
});
