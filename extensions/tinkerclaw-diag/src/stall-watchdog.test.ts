import { afterEach, describe, expect, it } from "vitest";
import {
  createStallWatchdog,
  describeStall,
  formatStall,
  STALL_TICK_MS,
  type StallRecord,
} from "./stall-watchdog.js";

const KEY = Symbol.for("openclaw.mainThreadScopes");
type State = {
  inFlight: Map<number, { kind: string; name: string; startedAt: number }>;
  slowSync: Array<{ kind: string; name: string; startedAt: number; durationMs: number }>;
};
const g = globalThis as Record<symbol, unknown>;

afterEach(() => {
  delete g[KEY];
});

describe("describeStall", () => {
  const state: State = {
    inFlight: new Map([
      [2, { kind: "rpc", name: "sessions.list", startedAt: 900 }],
      [1, { kind: "hook", name: "before_prompt_build:total-recall", startedAt: 100 }],
    ]),
    slowSync: [
      { kind: "rpc", name: "chat.history", startedAt: 0, durationMs: 80 },
      { kind: "rpc", name: "amygdala2.feed", startedAt: 1000, durationMs: 1400 },
      { kind: "hook", name: "agent_end:thalamus", startedAt: 2450, durationMs: 60 },
    ],
  };

  it("names the longest synchronous part that overlaps the stall, and what was in flight", () => {
    expect(describeStall(state, 1000, 2500)).toEqual({
      culprit: "rpc amygdala2.feed",
      culpritMs: 1400,
      inFlight: ["hook before_prompt_build:total-recall (2.4 s)", "rpc sessions.list (1.6 s)"],
    });
  });

  it("names nothing when no slow part overlaps", () => {
    expect(describeStall(state, 3000, 3600).culprit).toBeNull();
    expect(describeStall(undefined, 0, 10)).toEqual({
      culprit: null,
      culpritMs: null,
      inFlight: [],
    });
  });

  it("formats one line", () => {
    const r: StallRecord = {
      at: "2026-11-28T20:00:00.000Z",
      stallMs: 1500,
      culprit: "rpc amygdala2.feed",
      culpritMs: 1400,
      inFlight: ["rpc sessions.list (1.6 s)"],
    };
    expect(formatStall(r, 500)).toBe(
      "[diag] event loop blocked 1500 ms (threshold 500 ms); longest synchronous call: rpc amygdala2.feed 1400 ms; in flight: rpc sessions.list (1.6 s)",
    );
    expect(formatStall({ ...r, culprit: null, culpritMs: null, inFlight: [] }, 500)).toContain(
      "no RPC or plugin hook ran synchronously that long",
    );
  });
});

describe("createStallWatchdog", () => {
  it("logs one line for a late tick at or over the threshold, nothing under it", () => {
    let t = 0;
    const lines: string[] = [];
    const state: State = {
      inFlight: new Map(),
      slowSync: [{ kind: "rpc", name: "demo.block", startedAt: 150, durationMs: 700 }],
    };
    const w = createStallWatchdog({
      thresholdMs: 500,
      log: (l) => lines.push(l),
      now: () => t,
      readState: () => state,
    });
    w.start();
    w.stop();
    t = STALL_TICK_MS;
    w.tick();
    t += STALL_TICK_MS + 499;
    w.tick();
    expect(lines).toEqual([]);
    t += STALL_TICK_MS + 700;
    w.tick();
    expect(lines).toHaveLength(1);
    expect(w.recent()[0]).toMatchObject({
      stallMs: 700,
      culprit: "rpc demo.block",
      culpritMs: 700,
    });
  });

  it("catches a real 600 ms block and names it from the published scope state", async () => {
    const { performance } = await import("node:perf_hooks");
    const state: State = { inFlight: new Map(), slowSync: [] };
    g[KEY] = state;
    const lines: string[] = [];
    const w = createStallWatchdog({ thresholdMs: 400, log: (l) => lines.push(l) });
    w.start();
    try {
      await new Promise((r) => setTimeout(r, 150));
      // What core's runSyncSection records around an RPC handler's synchronous part.
      const startedAt = performance.now();
      while (performance.now() - startedAt < 600) {
        // busy: the event loop is held
      }
      state.slowSync.push({
        kind: "rpc",
        name: "demo.block",
        startedAt,
        durationMs: performance.now() - startedAt,
      });
      await new Promise((r) => setTimeout(r, 250));
    } finally {
      w.stop();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/blocked \d+ ms .*longest synchronous call: rpc demo\.block \d+ ms/);
    expect(w.recent()[0]?.stallMs).toBeGreaterThanOrEqual(450);
  });

  it("does not start with a threshold of 0", () => {
    const w = createStallWatchdog({ thresholdMs: 0, log: () => {} });
    w.start();
    w.stop();
    expect(w.recent()).toEqual([]);
  });
});

describe("garbage collection in a stall (FORK 2026-11-28)", () => {
  const gc = [
    { startTime: 100, duration: 30, kind: "minor" },
    { startTime: 1050, duration: 1200, kind: "major" },
    { startTime: 2300, duration: 20, kind: "minor" },
    { startTime: 9000, duration: 900, kind: "major" },
  ];

  it("names a stall that is mostly GC, with the GC time clipped to the stall", () => {
    const d = describeStall(undefined, 1000, 2500, gc);
    expect(d).toEqual({
      culprit: "gc major",
      culpritMs: 1220,
      inFlight: [],
      gcMs: 1220,
      gcLongest: "major 1200 ms",
    });
  });

  it("keeps a slow RPC as the culprit and reports the GC inside it", () => {
    const state = {
      inFlight: new Map(),
      slowSync: [{ kind: "rpc", name: "chat.history", startedAt: 1000, durationMs: 1500 }],
    };
    const d = describeStall(state, 1000, 2500, gc);
    expect(d.culprit).toBe("rpc chat.history");
    expect(d.gcMs).toBe(1220);
    expect(formatStall({ at: "t", stallMs: 1500, ...d }, 500)).toBe(
      "[diag] event loop blocked 1500 ms (threshold 500 ms); longest synchronous call: rpc chat.history 1500 ms; gc 1220 ms in it (longest major 1200 ms)",
    );
  });

  it("does not blame GC for a stall it is only a small part of", () => {
    const d = describeStall(undefined, 2200, 3200, gc);
    expect(d.culprit).toBeNull();
    expect(d.gcMs).toBe(70); // 50 ms of the major pause plus a 20 ms minor one
  });

  it("the watchdog passes the GC it observed into the record", () => {
    let t = 0;
    const lines: string[] = [];
    const w = createStallWatchdog({
      thresholdMs: 500,
      log: (line) => lines.push(line),
      now: () => t,
      readState: () => undefined,
      readGc: () => [{ startTime: 150, duration: 700, kind: "major" }],
    });
    w.tick();
    t = STALL_TICK_MS + 800;
    w.tick();
    expect(w.recent()[0]).toMatchObject({ stallMs: 800, culprit: "gc major", gcMs: 700 });
    expect(lines[0]).toContain("gc 700 ms in it (longest major 700 ms)");
  });

  it("observes real GC entries when asked to (gc exposed)", async () => {
    const gcFn = (globalThis as { gc?: () => void }).gc;
    if (!gcFn) {
      return; // --expose-gc is not set in this runner; the PerformanceObserver path is the same API
    }
    const lines: string[] = [];
    const w = createStallWatchdog({ thresholdMs: 1, log: (l) => lines.push(l), observeGc: true });
    w.start();
    gcFn();
    await new Promise((r) => setTimeout(r, 250));
    w.stop();
    expect(w.recent().some((r) => typeof r.gcMs === "number")).toBe(true);
  });
});
