import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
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
  it("answers from the last count inside the window and counts again after it", () => {
    const s = new ThalamusStore(join(tmp, "a.sqlite"));
    const t0 = Date.now();
    s.insertFreshPoint(fp("p1", 1000));
    expect(s.countsCached(60_000, t0).freshPoints).toBe(1);
    s.insertFreshPoint(fp("p2", 1001));
    // Inside the window the heartbeat sees the memo, not a new scan.
    expect(s.countsCached(60_000, t0 + 1_000).freshPoints).toBe(1);
    // The exact read is unchanged and refreshes the memo.
    expect(s.counts().freshPoints).toBe(2);
    expect(s.countsCached(60_000).freshPoints).toBe(2);
    // Past the window: a new scan.
    s.insertFreshPoint(fp("p3", 1002));
    expect(s.countsCached(60_000, Date.now() + 120_000).freshPoints).toBe(3);
    s.close();
  });

  it("dates a refresh by the clock it was given", () => {
    const s = new ThalamusStore(join(tmp, "d.sqlite"));
    const t0 = 5_000_000;
    expect(s.countsCached(60_000, t0).freshPoints).toBe(0);
    s.insertFreshPoint(fp("p1", 1000));
    expect(s.countsCached(60_000, t0 + 59_000).freshPoints).toBe(0);
    expect(s.countsCached(60_000, t0 + 60_000).freshPoints).toBe(1);
    s.insertFreshPoint(fp("p2", 1001));
    expect(s.countsCached(60_000, t0 + 119_000).freshPoints).toBe(1);
    s.close();
  });

  it("forgets the memo when old rows are pruned", () => {
    const s = new ThalamusStore(join(tmp, "b.sqlite"));
    s.insertFreshPoint(fp("p1", 1000));
    expect(s.countsCached(60_000).freshPoints).toBe(1);
    s.pruneDecisions(5000);
    expect(s.countsCached(60_000).freshPoints).toBe(0);
    s.close();
  });

  it("hands out a copy, so a caller cannot change the memo", () => {
    const s = new ThalamusStore(join(tmp, "c.sqlite"));
    const first = s.countsCached(60_000);
    first.decisions = 99;
    expect(s.countsCached(60_000).decisions).toBe(0);
    s.close();
  });
});
