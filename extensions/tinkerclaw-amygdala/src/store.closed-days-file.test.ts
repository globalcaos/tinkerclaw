/**
 * FORK 2026-12-25 (ticket mxxo8hld): the 30-day spend's whole days are kept in the database file too
 * (store.ts `closedDaysSpend`, tables closed_day_spend and closed_day_spend_mark).
 * - A store opened on the file (a gateway start, or one of the plugin's three registrations) reads the days from the
 *   file instead of summing 29 days of verdicts again: 6.1 s and 11.2 s of the gateway's event loop on 2026-12-25.
 * - The file's days stay right: a verdict written behind them while no store was open, a replay deleted right after a
 *   store opened, and a rowid taken again after the newest verdicts were deleted each make the day they touch summed
 *   again, and only that day.
 * Each total is checked against one SUM over the window. Every database here is a temp file under the OS temp folder.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSituation } from "./situation.js";
import { spendBetween, spendLast30Days } from "./spend.js";
import { AmygdalaStore } from "./store.js";
import type { Situation, Verdict } from "./types.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WINDOW = 30 * DAY;
const RATE = 0.92;
/** 11 Nov 10:30 in Madrid: the window's whole days run from 13 Oct to 10 Nov. */
const NOW = Date.UTC(2026, 10, 11, 9, 30);
/** The two live edges and the 29 whole days. */
const ALL = 31;
/** The two live edges only. */
const CACHED = 2;
/** The two live edges and one whole day. */
const ONE_DAY = 3;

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

function tempPath(): string {
  const d = mkdtempSync(join(tmpdir(), "amy-closed-days-"));
  dirs.push(d);
  return join(d, "amygdala.sqlite");
}

function openStore(path: string): AmygdalaStore {
  const s = new AmygdalaStore(path);
  stores.push(s);
  return s;
}

function situation(id: string, ts: number, turnId = "tab-a#1"): Situation {
  const s = buildSituation(
    {
      seam: "pre-tool",
      sessionKey: "tab-a",
      turnId,
      now: ts,
      tool: "Bash",
      toolInput: { command: `ls /work/demo/${id}` },
    },
    { workspaceRoot: "/work/demo", homeDir: "/home/demo" },
  );
  return { ...s, id };
}

/** Its cost is a whole multiple of 2^-12 USD, so sums in any order agree exactly. */
function verdict(id: string, ts: number, k: number, situationId = "live"): Verdict {
  return {
    id,
    situationId,
    questionId: "danger-level",
    questionVersion: 1,
    type: "score",
    answer: k % 4,
    prob: 0.25,
    confidence: 0.9,
    cacheHit: k % 5 === 0,
    latencyMs: 40,
    tokensIn: 100 + k,
    tokensOut: 5 + (k % 3),
    costUsd: ((k % 7) + 1) / 4096,
    ts,
  };
}

/** A verdict every 3 h over the 33 days before NOW. */
function seed(store: AmygdalaStore): void {
  store.saveSituation(situation("live", NOW - 33 * DAY));
  const vs: Verdict[] = [];
  let k = 0;
  for (let ts = NOW - 33 * DAY; ts < NOW; ts += 3 * HOUR) {
    vs.push(verdict(`g${k}`, ts, k));
    k += 1;
  }
  store.saveVerdicts(vs);
}

/** A replay turn's situation and verdicts, stamped with the exchange's own time `ts`. */
function replay(store: AmygdalaStore, at: number, n: number): string {
  const turnId = `tab-a#replay-${at}`;
  store.saveSituation(situation(`replay-${at}`, at, turnId));
  store.saveVerdicts(
    Array.from({ length: n }, (_, i) => verdict(`r${at}-${i}`, at, 40 + i, `replay-${at}`)),
  );
  return turnId;
}

/** A verdict committed by a connection of its own, as a script or another process writes one. */
function outsideVerdict(path: string, id: string, ts: number, k: number): void {
  const db = new Database(path);
  try {
    db.prepare(
      "INSERT INTO verdicts(id, situation_id, question_id, question_version, type, cache_hit, tokens_in, tokens_out, cost_usd, ts) VALUES (?, 'live', 'danger-level', 1, 'score', 0, ?, ?, ?, ?)",
    ).run(id, 100 + k, 5 + (k % 3), ((k % 7) + 1) / 4096, ts);
  } finally {
    db.close();
  }
}

/** The 30-day spend through `store` equals one SUM over the window, and took `sums` range sums. */
function check(store: AmygdalaStore, sums: number): void {
  const spy = vi.spyOn(store, "verdictSpend");
  let spend;
  let calls;
  try {
    spend = spendLast30Days(store, NOW, RATE);
    calls = spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
  expect(spend).toEqual(spendBetween(store, NOW - WINDOW, NOW, RATE));
  expect(calls).toBe(sums);
}

function fileRows(path: string): { days: number; watermark: number | undefined; maxRowid: number } {
  const db = new Database(path, { readonly: true });
  try {
    const days = (db.prepare("SELECT COUNT(*) AS n FROM closed_day_spend").get() as { n: number })
      .n;
    const mark = db.prepare("SELECT watermark FROM closed_day_spend_mark WHERE id = 1").get() as
      | { watermark: number }
      | undefined;
    const maxRowid = (
      db.prepare("SELECT COALESCE(MAX(rowid), 0) AS r FROM verdicts").get() as { r: number }
    ).r;
    return { days, watermark: mark?.watermark, maxRowid };
  } finally {
    db.close();
  }
}

describe("the 30-day spend's whole days are kept in the file", () => {
  it("are read from the file by a store opened later, in this process or the next", () => {
    const path = tempPath();
    const a = openStore(path);
    seed(a);
    check(a, ALL);
    expect(fileRows(path).days).toBe(29);
    // A second registration opens its own store, which empties the cache in memory: the days come from the file.
    const b = openStore(path);
    check(b, CACHED);
    check(a, CACHED);
    // A new process: every store closed, then one opened.
    for (const s of stores.splice(0)) s.close();
    const c = openStore(path);
    check(c, CACHED);
  });

  it("sum again the one day a verdict written while no store was open fell in", () => {
    const path = tempPath();
    const a = openStore(path);
    seed(a);
    check(a, ALL);
    a.close();
    stores.splice(0);
    outsideVerdict(path, "outside-down", NOW - 8 * DAY, 3);
    const b = openStore(path);
    check(b, ONE_DAY);
    check(b, CACHED);
  });

  it("sum again only the replay's day when the replay is deleted, also right after a store opened", () => {
    const path = tempPath();
    const a = openStore(path);
    seed(a);
    const turn = replay(a, NOW - 9 * DAY, 4);
    check(a, ALL);
    // In a running store: only the replay's day is summed again.
    a.deleteReplayTurn(turn);
    check(a, ONE_DAY);
    // Right after another store opened (cache empty in memory, days in the file): the file's day goes with the delete.
    const turn2 = replay(a, NOW - 14 * DAY, 3);
    check(a, ONE_DAY);
    const b = openStore(path);
    b.deleteReplayTurn(turn2);
    check(b, ONE_DAY);
    check(a, CACHED);
  });

  it("see a verdict that takes a rowid again after the newest verdicts were deleted", () => {
    const path = tempPath();
    const a = openStore(path);
    seed(a);
    // The replay's verdicts are the newest rows: deleting them lowers MAX(rowid) under the watermark.
    const turn = replay(a, NOW - 9 * DAY, 4);
    check(a, ALL);
    const before = fileRows(path);
    a.deleteReplayTurn(turn);
    const after = fileRows(path);
    expect(after.maxRowid).toBeLessThan(before.maxRowid);
    expect(after.watermark).toBe(after.maxRowid);
    // The next insert takes a rowid the old watermark already covered.
    outsideVerdict(path, "reused", NOW - 15 * DAY, 5);
    check(a, 4); // the replay's day and the reused rowid's day
    // And through the file, from a store opened after the same sequence.
    const turn2 = replay(a, NOW - 9 * DAY, 2);
    check(a, ONE_DAY);
    a.deleteReplayTurn(turn2);
    for (const s of stores.splice(0)) s.close();
    outsideVerdict(path, "reused-2", NOW - 16 * DAY, 6);
    const b = openStore(path);
    check(b, 4);
  });

  it("sum every day again when the file's watermark sits above the newest rowid (an older build's replay delete)", () => {
    const path = tempPath();
    const a = openStore(path);
    seed(a);
    replay(a, NOW - 9 * DAY, 4);
    check(a, ALL);
    for (const s of stores.splice(0)) s.close();
    // A build from before the file kept the days deletes the replay (the newest rows) without lowering the mark, then
    // writes one verdict that takes a rowid the mark already covers.
    const db = new Database(path);
    try {
      db.prepare("DELETE FROM verdicts WHERE situation_id = ?").run(`replay-${NOW - 9 * DAY}`);
    } finally {
      db.close();
    }
    outsideVerdict(path, "older-build", NOW - 12 * DAY, 2);
    const rows = fileRows(path);
    expect(rows.watermark).toBeGreaterThan(rows.maxRowid);
    const b = openStore(path);
    check(b, ALL);
    check(b, CACHED);
    expect(fileRows(path).watermark).toBe(fileRows(path).maxRowid);
  });

  it("move the file's watermark on every 5,000 verdicts, so the check after a reload stays short", () => {
    const path = tempPath();
    const a = openStore(path);
    seed(a);
    check(a, ALL);
    const first = fileRows(path);
    expect(first.watermark).toBe(first.maxRowid);
    a.saveVerdicts(
      Array.from({ length: 4_000 }, (_, i) => verdict(`live-${i}`, NOW - 1000 + (i % 500), i)),
    );
    check(a, CACHED);
    expect(fileRows(path).watermark).toBe(first.watermark);
    a.saveVerdicts(
      Array.from({ length: 1_500 }, (_, i) => verdict(`live2-${i}`, NOW - 400 + (i % 300), i)),
    );
    check(a, CACHED);
    const moved = fileRows(path);
    expect(moved.watermark).toBe(moved.maxRowid);
  });
});
