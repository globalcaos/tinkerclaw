import { afterEach, describe, expect, it } from "vitest";
import { createEventLoopMonitor, summarizeEventLoop } from "./event-loop.js";

const MS = 1e6; // the histogram counts nanoseconds

describe("summarizeEventLoop", () => {
  it("reports delay as the recorded interval minus the timer resolution", () => {
    const percentiles: Record<number, number> = { 50: 10.5 * MS, 90: 15 * MS, 99: 40 * MS };
    expect(
      summarizeEventLoop({
        histogram: { count: 600, mean: 12 * MS, max: 210 * MS, percentile: (p) => percentiles[p] },
        resolutionMs: 10,
        windowMs: 60_000,
        utilization: 0.834_56,
      }),
    ).toEqual({
      window_s: 60,
      samples: 600,
      resolution_ms: 10,
      mean_ms: 2,
      p50_ms: 0.5,
      p90_ms: 5,
      p99_ms: 30,
      max_ms: 200,
      utilization: 0.8346,
      excluded_s: 0,
    });
  });

  it("clamps timer jitter below the resolution to zero", () => {
    const s = summarizeEventLoop({
      histogram: { count: 3, mean: 9.9 * MS, max: 9.95 * MS, percentile: () => 9.9 * MS },
      resolutionMs: 10,
      windowMs: 30,
      utilization: 0,
    });
    expect([s.mean_ms, s.p50_ms, s.max_ms]).toEqual([0, 0, 0]);
  });

  it("passes a null utilization through", () => {
    const s = summarizeEventLoop({
      histogram: { count: 3, mean: 10 * MS, max: 10 * MS, percentile: () => 10 * MS },
      resolutionMs: 10,
      windowMs: 30,
      utilization: null,
    });
    expect(s.utilization).toBeNull();
  });

  it("gives null delays for an empty window instead of a fake zero", () => {
    const s = summarizeEventLoop({
      histogram: { count: 0, mean: Number.NaN, max: 0, percentile: () => 0 },
      resolutionMs: 10,
      windowMs: 0,
      utilization: 0,
    });
    expect(s).toMatchObject({ samples: 0, mean_ms: null, p99_ms: null, max_ms: null });
  });
});

const blockLoop = (ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // block the loop
  }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("createEventLoopMonitor", () => {
  // A short threshold so the tests can read utilization from windows under a second.
  const monitor = createEventLoopMonitor({ minMeasuredMs: 50 });
  afterEach(() => monitor.stop());

  it("sees a blocked loop, and a reset starts a fresh window", async () => {
    monitor.start();
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        blockLoop(120);
        setTimeout(resolve, 50);
      }, 30),
    );
    const blocked = monitor.read({ reset: true });
    expect(blocked.samples).toBeGreaterThan(0);
    expect(blocked.max_ms).toBeGreaterThanOrEqual(90);
    expect(blocked.utilization).toBeGreaterThan(0.3);

    await sleep(60);
    const fresh = monitor.read();
    // The 120 ms block belongs to the old window only.
    expect(fresh.window_s).toBeLessThan(1);
    expect(fresh.max_ms ?? 0).toBeLessThan(blocked.max_ms ?? 0);
  });

  it("leaves time inside exclude() out of utilization", async () => {
    monitor.start();
    // Neither a fresh histogram nor a reset one records the interval in progress;
    // let the timer tick after each.
    await sleep(30);
    monitor.read({ reset: true });
    await sleep(15);
    await monitor.exclude(async () => {
      blockLoop(200);
      await sleep(10);
    });
    await sleep(100);
    const s = monitor.read();
    // Counted, the 200 ms block would make the window about two-thirds busy.
    expect(s.excluded_s).toBeGreaterThanOrEqual(0.2);
    expect(s.utilization).toBeLessThan(0.3);
    // The delay histogram still saw the block: that wait was real.
    expect(s.max_ms).toBeGreaterThanOrEqual(150);
  });

  it("gives no utilization until a second is left to measure", async () => {
    const strict = createEventLoopMonitor();
    strict.start();
    try {
      await strict.exclude(() => sleep(60));
      const s = strict.read();
      expect(s.excluded_s).toBeGreaterThan(0);
      expect(s.utilization).toBeNull();
    } finally {
      strict.stop();
    }
  });
});
