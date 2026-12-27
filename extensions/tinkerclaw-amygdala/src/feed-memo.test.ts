/**
 * FORK 2026-11-28: the feed's cheaper reads answer as the reads they replace did.
 * - verdictDay: one read of today's verdicts equals the three it replaced.
 * - verdictCountsByQuestionSince: one grouped count equals the per-question parsed read, filtered.
 * - createSpendLast30DaysMemo: equal to spendLast30Days when fresh; today's verdicts show at once; a verdict stamped
 *   before today shows once the memo is older than its age; a new day starts over.
 * Every database here is a temp file under the OS temp folder.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSituation } from "./situation.js";
import {
  createSpendLast30DaysMemo,
  createTodayFiguresMemo,
  dayBounds,
  spendLast30Days,
} from "./spend.js";
import { AmygdalaStore } from "./store.js";
import type { Verdict } from "./types.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RATE = 0.92;
const NOW = Date.UTC(2026, 10, 11, 9, 30); // 11 Nov 10:30 Madrid

const dirs: string[] = [];
const stores: AmygdalaStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) {
    s.close();
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function openStore(): AmygdalaStore {
  const d = mkdtempSync(join(tmpdir(), "amy-feed-memo-"));
  dirs.push(d);
  const s = new AmygdalaStore(join(d, "amygdala.sqlite"));
  stores.push(s);
  s.saveSituation({
    ...buildSituation(
      {
        seam: "pre-tool",
        sessionKey: "tab-a",
        turnId: "tab-a#1",
        now: NOW - 40 * DAY,
        tool: "Bash",
        toolInput: { command: "ls /work/demo" },
      },
      { workspaceRoot: "/work/demo", homeDir: "/home/demo" },
    ),
    id: "live",
  });
  return s;
}

/** Costs are whole multiples of 2^-12 USD, so any summing order gives the same float. */
function verdict(id: string, ts: number, k: number, over: Partial<Verdict> = {}): Verdict {
  return {
    id,
    situationId: "live",
    questionId: ["danger-level", "runs-or-quotes", "leaks-secret"][k % 3] ?? "danger-level",
    questionVersion: 1 + (k % 2),
    type: "score",
    answer: k % 4,
    prob: 0.25,
    confidence: 0.9,
    cacheHit: k % 5 === 0,
    latencyMs: 40,
    tokensIn: 100 + k,
    tokensOut: 5,
    costUsd: ((k % 7) + 1) / 4096,
    ...(k % 4 === 0 ? { skipped: "timeout" as const } : {}),
    ts,
    ...over,
  };
}

function seed(store: AmygdalaStore): void {
  const vs: Verdict[] = [];
  let k = 0;
  for (let ts = NOW - 35 * DAY; ts <= NOW; ts += 2 * HOUR + 17) {
    vs.push(verdict(`v${k}`, ts, k++));
  }
  store.saveVerdicts(vs);
}

describe("verdictCountsByQuestionSince", () => {
  it("equals the per-question read without skipped verdicts, for several cut-offs", () => {
    const store = openStore();
    seed(store);
    for (const since of [0, dayBounds(NOW).start, NOW - 3 * DAY, NOW + 1]) {
      const counts = store.verdictCountsByQuestionSince(since);
      for (const q of ["danger-level", "runs-or-quotes", "leaks-secret", "never-asked"]) {
        const old = store
          .queryVerdicts({ questionId: q, sinceTs: since })
          .filter((v) => !v.skipped);
        expect(counts.get(q) ?? 0).toBe(old.length);
      }
    }
  });
});

describe("verdictCountsByQuestionSince plan", () => {
  it("reads only the verdicts since the cut-off, never the whole table", () => {
    const store = openStore();
    const spy = vi.spyOn(Database.prototype, "prepare");
    let sql = "";
    try {
      store.verdictCountsByQuestionSince(NOW);
      sql = spy.mock.calls[0][0];
    } finally {
      spy.mockRestore();
    }
    const db = new Database(join(dirs.at(-1)!, "amygdala.sqlite"), { readonly: true });
    try {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(NOW) as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join(" | ");
      expect(plan).toContain("SEARCH verdicts USING INDEX v_ts");
      expect(plan).not.toContain("SCAN");
    } finally {
      db.close();
    }
  });
});

describe("verdictDay (FORK 2026-12-23: today's verdicts, read once per feed)", () => {
  it("gives the two spends and the counts per question that three reads of the day gave", () => {
    const store = openStore();
    seed(store);
    const { start, end } = dayBounds(NOW);
    store.saveVerdicts([
      verdict("at-start", start, 6),
      verdict("stand-in", NOW - HOUR, 3, { standIn: "judge-b" }),
      verdict("skipped-only", NOW - HOUR, 4, { questionId: "asked-once" }),
      verdict("at-now", NOW, 5),
      // Later today than now, and after today: only the counts, which have no upper bound, take the last one.
      verdict("later", NOW + HOUR, 1),
      verdict("tomorrow", end + HOUR, 2),
    ]);
    for (const now of [start, start + 1, NOW, NOW + 1, NOW + 2 * HOUR, end - 1]) {
      expect(store.verdictDay(start, end, now)).toEqual({
        day: store.verdictSpend(start, end),
        soFar: store.verdictSpend(start, now),
        byQuestion: store.verdictCountsByQuestionSince(start),
      });
    }
  });

  it("reads only the verdicts since the start of the day, never the whole table", () => {
    const store = openStore();
    const spy = vi.spyOn(Database.prototype, "prepare");
    let sql = "";
    try {
      store.verdictDay(NOW, NOW + DAY, NOW + HOUR);
      sql = spy.mock.calls[0][0];
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    const db = new Database(join(dirs.at(-1)!, "amygdala.sqlite"), { readonly: true });
    try {
      const plan = (
        db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(NOW, NOW, NOW) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(" | ");
      expect(plan).toContain("SEARCH verdicts USING INDEX v_ts");
      expect(plan).not.toContain("SCAN");
    } finally {
      db.close();
    }
  });
});

describe("createSpendLast30DaysMemo", () => {
  it("equals spendLast30Days when fresh and reads the part before today once inside its age", () => {
    const store = openStore();
    seed(store);
    const memo = createSpendLast30DaysMemo(60_000);
    expect(memo(store, NOW, RATE)).toEqual(spendLast30Days(store, NOW, RATE));
    const closed = vi.spyOn(store, "closedDaysSpend");
    try {
      const later = NOW + 30_000;
      memo(store, later, RATE);
      expect(closed).not.toHaveBeenCalled();
      memo(store, NOW + 60_000, RATE);
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      closed.mockRestore();
    }
  });

  it("shows a verdict written today at once and one stamped before today after the memo's age", () => {
    const store = openStore();
    seed(store);
    const memo = createSpendLast30DaysMemo(60_000);
    const before = memo(store, NOW, RATE);
    store.saveVerdicts([
      verdict("today", NOW - 5_000, 1, { costUsd: 8 / 4096, skipped: undefined }),
    ]);
    const withToday = memo(store, NOW + 1_000, RATE);
    expect(withToday.usd).toBe(before.usd + 8 / 4096);
    expect(withToday).toEqual(spendLast30Days(store, NOW + 1_000, RATE));
    store.saveVerdicts([
      verdict("replay", NOW - 5 * DAY, 1, { costUsd: 16 / 4096, skipped: undefined }),
    ]);
    expect(memo(store, NOW + 2_000, RATE).usd).toBe(withToday.usd);
    expect(memo(store, NOW + 61_000, RATE)).toEqual(spendLast30Days(store, NOW + 61_000, RATE));
  });

  it("starts over on a new day and on another store", () => {
    const store = openStore();
    seed(store);
    const memo = createSpendLast30DaysMemo(10 * DAY);
    memo(store, NOW, RATE);
    const tomorrow = dayBounds(NOW).end + HOUR;
    expect(memo(store, tomorrow, RATE)).toEqual(spendLast30Days(store, tomorrow, RATE));
    const other = openStore();
    expect(memo(other, tomorrow, RATE)).toEqual(spendLast30Days(other, tomorrow, RATE));
  });
});

describe("createTodayFiguresMemo (FORK 2026-12-22: three runtimes, one read a minute)", () => {
  const DAY_START = dayBounds(NOW).start;

  it("three callers on one store inside the window read once", () => {
    const memo = createTodayFiguresMemo<number>(60_000);
    const read = vi.fn(() => 7);
    expect(memo("store-a", NOW, DAY_START, read)).toBe(7);
    expect(memo("store-a", NOW + 10_000, DAY_START, read)).toBe(7);
    expect(memo("store-a", NOW + 59_999, DAY_START, read)).toBe(7);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads again after the window, on a new day, for another store, and when the clock goes back", () => {
    const memo = createTodayFiguresMemo<number>(60_000);
    let n = 0;
    const read = vi.fn(() => ++n);
    expect(memo("store-a", NOW, DAY_START, read)).toBe(1);
    expect(memo("store-a", NOW + 60_000, DAY_START, read)).toBe(2);
    expect(memo("store-a", NOW + 61_000, DAY_START + DAY, read)).toBe(3);
    expect(memo("store-b", NOW + 61_000, DAY_START + DAY, read)).toBe(4);
    expect(memo("store-a", NOW + 1_000, DAY_START + DAY, read)).toBe(5);
    expect(read).toHaveBeenCalledTimes(5);
  });
});
