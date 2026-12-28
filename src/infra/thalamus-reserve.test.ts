import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudeReserveVerdict,
  noteClaudeDispatch,
  reserveBlocks,
  resetReserveLedgerForTest,
} from "./thalamus-reserve.js";
import { setUsageSnapshot, type UsageSnapshot } from "./usage-snapshot-store.js";

const NOW = Date.parse("2026-12-24T14:00:00+01:00");
const MIN = 60_000;
const OPUS = "claude-code/claude-opus-5-5";
const ASTRA = "openai-codex/gpt-6.3-astra";

function snap(fives: number[], readAt = NOW - MIN): UsageSnapshot {
  return {
    lastSuccessfulFetch: readAt,
    windowsUpdatedAt: readAt,
    providers: {
      anthropic: {
        sevenDayUtilization: 50,
        fiveHourUtilization: Math.max(...fives),
        accounts: fives.map((f, i) => ({
          label: `s${i}`,
          sevenDayUtilization: 50,
          fiveHourUtilization: f,
          sevenDayResetAt: NOW + 86_400_000,
          fiveHourResetAt: NOW + 120 * MIN,
        })),
      },
    },
  };
}

describe("thalamus reserve (live ledger)", () => {
  beforeEach(() => {
    resetReserveLedgerForTest();
    delete process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE;
  });
  afterEach(() => setUsageSnapshot(null));

  it("binds automatic Claude picks of every role but the mega-chat, never other providers", () => {
    setUsageSnapshot(snap([95, 96]));
    expect(reserveBlocks(OPUS, "worker", NOW)).toMatch(/five-hour reserve/);
    expect(reserveBlocks(OPUS, "megachat", NOW)).toBeUndefined();
    expect(reserveBlocks(ASTRA, "worker", NOW)).toBeUndefined();
  });

  it("simultaneous starts: dispatches in this process push the projection past the limit", () => {
    setUsageSnapshot(snap([88]));
    expect(reserveBlocks(OPUS, "worker", NOW)).toBeUndefined();
    noteClaudeDispatch(OPUS, NOW - 1000);
    noteClaudeDispatch(OPUS, NOW - 1000);
    expect(reserveBlocks(OPUS, "worker", NOW)).toBeUndefined(); // 90
    noteClaudeDispatch(OPUS, NOW - 1000);
    expect(reserveBlocks(OPUS, "worker", NOW)).toMatch(/91% of 5h/);
    noteClaudeDispatch(ASTRA, NOW - 1000); // not Claude: not counted
    expect(claudeReserveVerdict(NOW)).toMatchObject({ room: false });
  });

  it("no snapshot or an old one holds Claude for automatic picks", () => {
    setUsageSnapshot(null);
    expect(reserveBlocks(OPUS, "worker", NOW)).toMatch(/no seat reading/);
    setUsageSnapshot(snap([10], NOW - 45 * MIN));
    expect(reserveBlocks(OPUS, "worker", NOW)).toMatch(/old reading/);
  });

  it("the env switch turns it off", () => {
    setUsageSnapshot(snap([99]));
    process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = "off";
    expect(reserveBlocks(OPUS, "worker", NOW)).toBeUndefined();
  });

  it("learns the climb only from a changed value, not from a republish of the same reading", () => {
    setUsageSnapshot(snap([70], NOW - 20 * MIN));
    claudeReserveVerdict(NOW - 19 * MIN);
    setUsageSnapshot(snap([70], NOW - 19 * MIN)); // republish, same value
    claudeReserveVerdict(NOW - 18 * MIN);
    setUsageSnapshot(snap([80], NOW - MIN)); // +10 in 19 min
    // 80 + ~0.53 %/min * (1 + 10) min ≈ 85.8: still room
    const v = claudeReserveVerdict(NOW);
    expect(v).toMatchObject({ room: true });
    expect((v as { projectedPercent: number }).projectedPercent).toBeGreaterThan(85);
    expect((v as { projectedPercent: number }).projectedPercent).toBeLessThan(86.5);
  });

  describe("the ChatGPT plan (2026-12-25)", () => {
    const H = 60 * MIN;
    function gpt(
      windows: { label: string; usedPercent: number; resetAtMs?: number }[],
    ): UsageSnapshot {
      return { ...snap([10]), windows: { "openai-codex": windows } };
    }

    it("holds a week at 90 % and a 5-hour window at 90 %, never below", () => {
      setUsageSnapshot(gpt([{ label: "Weekly", usedPercent: 89, resetAtMs: NOW + 40 * H }]));
      expect(reserveBlocks(ASTRA, "worker", NOW)).toBeUndefined();
      setUsageSnapshot(gpt([{ label: "Weekly", usedPercent: 90, resetAtMs: NOW + 40 * H }]));
      expect(reserveBlocks(ASTRA, "worker", NOW)).toMatch(
        /ChatGPT plan reserve: Weekly 90% \(limit 90%\)/,
      );
      expect(reserveBlocks(ASTRA, "megachat", NOW)).toBeUndefined();
      expect(reserveBlocks("codex/gpt-6.3-astra", "worker", NOW)).toMatch(/ChatGPT plan reserve/);
      setUsageSnapshot(gpt([{ label: "5h", usedPercent: 89, resetAtMs: NOW + 2 * H }]));
      expect(reserveBlocks(ASTRA, "worker", NOW)).toBeUndefined();
      setUsageSnapshot(gpt([{ label: "5h", usedPercent: 90, resetAtMs: NOW + 2 * H }]));
      expect(reserveBlocks(ASTRA, "cron", NOW)).toMatch(/5h 90% \(limit 90%\)/);
    });

    it("a spent window is the billing check's, not the reserve's: paid credit may follow a spent plan", () => {
      setUsageSnapshot(gpt([{ label: "Weekly", usedPercent: 100, resetAtMs: NOW + 40 * H }]));
      expect(reserveBlocks(ASTRA, "worker", NOW)).toBeUndefined();
      setUsageSnapshot(gpt([{ label: "5h", usedPercent: 100, resetAtMs: NOW + H }]));
      expect(reserveBlocks(ASTRA, "worker", NOW)).toBeUndefined();
      // One spent window spends the plan, whatever the other reads.
      setUsageSnapshot(
        gpt([
          { label: "5h", usedPercent: 100, resetAtMs: NOW + H },
          { label: "Weekly", usedPercent: 98, resetAtMs: NOW + 40 * H },
        ]),
      );
      expect(reserveBlocks(ASTRA, "worker", NOW)).toBeUndefined();
      setUsageSnapshot(
        gpt([
          { label: "5h", usedPercent: 95, resetAtMs: NOW + H },
          { label: "Weekly", usedPercent: 100, resetAtMs: NOW + 40 * H },
        ]),
      );
      expect(reserveBlocks(ASTRA, "worker", NOW)).toBeUndefined();
    });

    it("a window past its reset, or no reading, holds nothing; the mega-chat and the off switch are free", () => {
      setUsageSnapshot(gpt([{ label: "Weekly", usedPercent: 100, resetAtMs: NOW - MIN }]));
      expect(reserveBlocks(ASTRA, "worker", NOW)).toBeUndefined();
      setUsageSnapshot(snap([10]));
      expect(reserveBlocks(ASTRA, "worker", NOW)).toBeUndefined();
      setUsageSnapshot(gpt([{ label: "Weekly", usedPercent: 99, resetAtMs: NOW + H }]));
      expect(reserveBlocks(ASTRA, "megachat", NOW)).toBeUndefined();
      process.env.OPENCLAW_THALAMUS_FIVEH_RESERVE = "off";
      expect(reserveBlocks(ASTRA, "worker", NOW)).toBeUndefined();
    });

    it("a held ChatGPT plan leaves Claude to its own reserve", () => {
      setUsageSnapshot(gpt([{ label: "Weekly", usedPercent: 99, resetAtMs: NOW + H }]));
      expect(reserveBlocks(ASTRA, "worker", NOW)).toMatch(/ChatGPT plan reserve/);
      expect(reserveBlocks(OPUS, "worker", NOW)).toBeUndefined();
    });
  });
});
