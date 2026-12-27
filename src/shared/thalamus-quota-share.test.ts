import { describe, expect, it } from "vitest";
import {
  formatOutlook,
  formatShare,
  quotaOutlook,
  quotaTerm,
  QUOTA_UNKNOWN,
  rankByShare,
  STALE_MS,
  type QuotaOutlook,
} from "./thalamus-quota-share.js";
import { supplyStates, type SupplyId } from "./thalamus-supply.js";

const NOW = Date.UTC(2026, 11, 21, 13, 0);
const H = 3_600_000;
const D = 24 * H;
const OPUS = "claude-code/claude-opus-5-5";
const ASTRA = "openai-codex/gpt-6.3-astra";

const state = (windows: Record<string, unknown[]>, id: SupplyId) =>
  supplyStates(windows as never, NOW).get(id);
const gpt = (usedPercent: number, resetInMs: number, readAtMs = NOW) =>
  quotaOutlook({
    supply: "openai",
    state: state(
      { chatgpt: [{ label: "Weekly", usedPercent, resetAtMs: NOW + resetInMs }] },
      "openai",
    ),
    readAtMs,
    nowMs: NOW,
  });
const claude = (
  live: number,
  fiveHour: { used: number; resetIn: number },
  seats?: { usedPercent: number; resetAtMs: number }[],
) =>
  quotaOutlook({
    supply: "anthropic",
    state: state(
      {
        anthropic: [
          { label: "7-day", usedPercent: live, resetAtMs: NOW + 5.7 * D },
          { label: "5-hour", usedPercent: fiveHour.used, resetAtMs: NOW + fiveHour.resetIn },
        ],
      },
      "anthropic",
    ),
    ...(seats ? { seats } : {}),
    nowMs: NOW,
  });
const map = (...o: QuotaOutlook[]) => new Map(o.map((x) => [x.supply, x]));

describe("quotaOutlook: what is left against the time to the reset", () => {
  it("is 1 on an even pace, above 1 with unused quota coming, below 1 when it will run dry", () => {
    expect(gpt(50, 3.5 * D).ratio).toBeCloseTo(1, 5);
    expect(gpt(10, 1 * D).ratio).toBeGreaterThan(5);
    const tight = gpt(80, 5 * D);
    expect(tight.ratio).toBeLessThan(0.3);
    expect(tight.dryAtMs).toBeLessThan(tight.resetAtMs as number);
    expect(gpt(10, 1 * D).dryAtMs).toBeUndefined();
  });

  it("never reads a missing, old or already reset window as room", () => {
    expect(quotaOutlook({ supply: "openai", state: undefined, nowMs: NOW }).ratio).toBeUndefined();
    expect(gpt(5, 5 * D, NOW - STALE_MS - 1).ratio).toBeUndefined();
    expect(gpt(5, -1 * H).ratio).toBeUndefined();
    expect(quotaTerm(gpt(5, 5 * D, NOW - STALE_MS - 1))).toBe(QUOTA_UNKNOWN);
    expect(QUOTA_UNKNOWN).toBeLessThan(quotaTerm(gpt(50, 3.5 * D)));
  });

  it("pools the seats and lets the tightest coming reset bind", () => {
    const seats = [
      { usedPercent: 62, resetAtMs: NOW + 5.7 * D },
      { usedPercent: 100, resetAtMs: NOW + 3.2 * D },
      { usedPercent: 100, resetAtMs: NOW + 4.8 * D },
    ];
    const pool = claude(62, { used: 10, resetIn: 2 * H }, seats);
    expect(pool.seats).toBe(3);
    expect(pool.left).toBeCloseTo(0.38, 5);
    // 0.38 of a seat has to last the 3.2 days until the first refill.
    expect(pool.resetAtMs).toBe(NOW + 3.2 * D);
    expect(pool.ratio).toBeCloseTo((0.38 * 7) / (3 * 3.2), 5);
    const rested = claude(62, { used: 10, resetIn: 2 * H }, [
      { usedPercent: 62, resetAtMs: NOW + 5.7 * D },
      { usedPercent: 0, resetAtMs: NOW + 3.2 * D },
      { usedPercent: 0, resetAtMs: NOW + 4.8 * D },
    ]);
    expect(rested.ratio).toBeGreaterThan(1.5);
  });

  it("counts the 5-hour window only when it is nearly full", () => {
    const half = claude(20, { used: 60, resetIn: 4 * H });
    expect(half.note).toBeUndefined();
    const full = claude(20, { used: 95, resetIn: 4 * H });
    expect(full.note).toContain("5-hour");
    expect(full.ratio).toBeLessThan(0.1);
  });
});

describe("rankByShare: strength, room and reset together", () => {
  const code = "Implement the retry in src/gateway/call.ts and run vitest";
  const both = [{ key: OPUS }, { key: ASTRA }];
  const pick = (o: ReadonlyMap<SupplyId, QuotaOutlook>, promptText = code, warmKey?: string) =>
    rankByShare({ candidates: both, promptText, leadKey: ASTRA, outlooks: o, warmKey })[0]
      ?.candidate.key;

  it("gives 21 December's work to Astra, code and 3D, over a chat warm on Opus", () => {
    const today = map(
      gpt(12, 5.4 * D),
      claude(62, { used: 89, resetIn: 1 * H }, [
        { usedPercent: 62, resetAtMs: NOW + 5.7 * D },
        { usedPercent: 100, resetAtMs: NOW + 3.2 * D },
        { usedPercent: 100, resetAtMs: NOW + 4.8 * D },
      ]),
    );
    expect(pick(today)).toBe(ASTRA);
    expect(pick(today, code, OPUS)).toBe(ASTRA);
    expect(pick(today, "Model the terrain mesh and its shader for the three.js scene")).toBe(ASTRA);
  });

  it("keeps Astra in the lead when both plans run at an even pace", () => {
    expect(pick(map(gpt(50, 3.5 * D), claude(18.6, { used: 5, resetIn: 4 * H })))).toBe(ASTRA);
  });

  it("leaves code with Astra when Claude's week is fresh, and shares it back once ChatGPT falls behind", () => {
    // Opus is measured better at code (0.93 against 0.78): the head start has to outweigh that at an even pace.
    const fresh = claude(10, { used: 5, resetIn: 4 * H });
    expect(pick(map(gpt(50, 3.5 * D), fresh))).toBe(ASTRA);
    expect(pick(map(gpt(60, 3.5 * D), fresh))).toBe(OPUS);
  });

  it("keeps the work on Astra when ChatGPT's week cannot be read and Claude is behind its pace", () => {
    const unread = map(
      { supply: "openai", note: "no reading" },
      claude(71, { used: 61, resetIn: 3 * H }),
    );
    expect(pick(unread)).toBe(ASTRA);
  });

  it("moves work back to Claude EARLY, while ChatGPT still has room", () => {
    // 45 % left with 5 days to go: it would run dry in about two days.
    expect(pick(map(gpt(65, 5.5 * D), claude(18, { used: 5, resetIn: 4 * H })))).toBe(OPUS);
  });

  it("gives more to a seat that would reset with much unused", () => {
    const o = map(gpt(60, 4 * D), claude(20, { used: 5, resetIn: 4 * H }));
    expect(pick(o)).toBe(OPUS);
    expect(pick(map(gpt(60, 0.5 * D), claude(20, { used: 5, resetIn: 4 * H })))).toBe(ASTRA);
  });

  it("puts a model that can only run on paid credit last, whatever its score", () => {
    const o = map(gpt(97, 6 * D), claude(5, { used: 5, resetIn: 4 * H }));
    const ranked = rankByShare({
      candidates: [{ key: OPUS, extraUsage: true }, { key: ASTRA }],
      promptText: code,
      leadKey: OPUS,
      outlooks: o,
    });
    expect(ranked.map((r) => r.candidate.key)).toEqual([ASTRA, OPUS]);
    expect(formatShare(ranked, o, NOW)).toContain("(paid extra, last)");
  });

  it("reads the codex runtime's name as the same model and names both plans in the reason", () => {
    const o = map(gpt(12, 5.4 * D), claude(62, { used: 10, resetIn: 4 * H }));
    const ranked = rankByShare({
      candidates: [{ key: OPUS }, { key: "codex/gpt-6.3-astra" }],
      promptText: code,
      leadKey: ASTRA,
      outlooks: o,
    });
    expect(ranked[0]).toMatchObject({ lead: true, candidate: { key: "codex/gpt-6.3-astra" } });
    expect(formatShare(ranked, o, NOW)).toMatch(
      /openai 88% left, resets 5\.4d.*anthropic 38% left/,
    );
  });
});

describe("formatOutlook: the journal line", () => {
  const now = 1_000_000_000_000;
  it("shows the room of several seats as a share of all of them, not of one seat", () => {
    const line = formatOutlook(
      { supply: "anthropic", ratio: 0.98, left: 0.91, seats: 3, resetAtMs: now + 2.2 * 86_400_000 },
      now,
    );
    expect(line).toContain("anthropic 30% left of 3 seats");
    expect(line).not.toContain("91%");
  });
  it("keeps the one-seat line as it was", () => {
    expect(formatOutlook({ supply: "openai", ratio: 0.73, left: 0.46, seats: 1 }, now)).toBe(
      "openai 46% left, x0.73",
    );
  });
});
