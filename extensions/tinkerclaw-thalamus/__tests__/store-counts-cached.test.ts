import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ThalamusStore, type FreshPointRow } from "../src/store.js";

const tmp = mkdtempSync(join(tmpdir(), "thalamus-counts-cached-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const fp = (id: string, ts: number): FreshPointRow => ({
  id,
  ts,
  session: "agent:main:tinker:x",
  runId: "run-1",
  callIndex: 0,
  kind: "digest",
  mode: "shadow",
  acted: false,
  reason: "pays",
  model: "claude-code/claude-haiku-4-5",
  family: "anthropic",
  detail: {},
});

describe("countsCached", () => {
  it("uses a covering index for the status filter", () => {
    const file = join(tmp, "plan.sqlite");
    new ThalamusStore(file).close();
    const db = new Database(file, { readonly: true });
    const plan = db
      .prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM decisions WHERE would_change=1")
      .all();
    db.close();
    expect(JSON.stringify(plan)).toContain("COVERING INDEX decisions_would_change");
  });

  it("never recounts on the gateway connection on a cold or expired status read", async () => {
    const s = new ThalamusStore(join(tmp, "cold.sqlite"));
    const sync = vi.spyOn(s, "counts");
    try {
      s.insertFreshPoint(fp("p1", 1));
      const first = await s.countsCached(100, 1000);
      s.insertFreshPoint(fp("p2", 2));
      const next = await Promise.all([s.countsCached(100, 1100), s.countsCached(100, 1100)]);
      expect(sync).not.toHaveBeenCalled();
      expect(first.freshPoints).toBe(1);
      expect(next[0]).toEqual(s.counts());
      expect(next[1]).toEqual(next[0]);
      expect(next[1]).not.toBe(next[0]);
    } finally {
      s.close();
    }
  });
  it("joins simultaneous readers and never installs a pre-prune snapshot", async () => {
    const s = new ThalamusStore(join(tmp, "pending.sqlite"));
    const refreshed = vi.fn();
    try {
      s.insertFreshPoint(fp("p1", 1));
      const read = () => s.countsCached(60000, Date.now(), refreshed);
      const old = read();
      s.pruneDecisions(2);
      await old;
      expect(refreshed).not.toHaveBeenCalled();
      const results = await Promise.all([read(), read()]);
      expect(refreshed).toHaveBeenCalledTimes(1);
      expect(results.map((r) => r.freshPoints)).toEqual([0, 0]);
    } finally {
      s.close();
    }
  });

  it("answers from the last count inside the window and counts again after it", async () => {
    const s = new ThalamusStore(join(tmp, "a.sqlite"));
    const t0 = Date.now();
    s.insertFreshPoint(fp("p1", 1000));
    expect((await s.countsCached(60_000, t0)).freshPoints).toBe(1);
    s.insertFreshPoint(fp("p2", 1001));
    // Inside the window the heartbeat sees the memo, not a new scan.
    expect((await s.countsCached(60_000, t0 + 1_000)).freshPoints).toBe(1);
    // The exact read is unchanged and refreshes the memo.
    expect(s.counts().freshPoints).toBe(2);
    expect((await s.countsCached(60_000)).freshPoints).toBe(2);
    // Past the window: a new scan.
    s.insertFreshPoint(fp("p3", 1002));
    expect((await s.countsCached(60_000, Date.now() + 120_000)).freshPoints).toBe(3);
    s.close();
  });

  it("dates a refresh by the clock it was given", async () => {
    const s = new ThalamusStore(join(tmp, "d.sqlite"));
    const t0 = 5_000_000;
    expect((await s.countsCached(60_000, t0)).freshPoints).toBe(0);
    s.insertFreshPoint(fp("p1", 1000));
    expect((await s.countsCached(60_000, t0 + 59_000)).freshPoints).toBe(0);
    expect((await s.countsCached(60_000, t0 + 60_000)).freshPoints).toBe(1);
    s.insertFreshPoint(fp("p2", 1001));
    expect((await s.countsCached(60_000, t0 + 119_000)).freshPoints).toBe(1);
    s.close();
  });

  it("forgets the memo when old rows are pruned", async () => {
    const s = new ThalamusStore(join(tmp, "b.sqlite"));
    s.insertFreshPoint(fp("p1", 1000));
    expect((await s.countsCached(60_000)).freshPoints).toBe(1);
    s.pruneDecisions(5000);
    expect((await s.countsCached(60_000)).freshPoints).toBe(0);
    s.close();
  });

  it("hands out a copy, so a caller cannot change the memo", async () => {
    const s = new ThalamusStore(join(tmp, "c.sqlite"));
    const first = await s.countsCached(60_000);
    first.decisions = 99;
    expect((await s.countsCached(60_000)).decisions).toBe(0);
    s.close();
  });
});
