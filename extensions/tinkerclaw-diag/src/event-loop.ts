/**
 * FORK 2026-11-28: event-loop delay since the last reset.
 *
 * `monitorEventLoopDelay` records the time between two ticks of a timer that is
 * due every `resolution` ms, so an idle loop reads about `resolution` ms. The
 * delay a chat actually waits is that interval minus the resolution, which is
 * what this module reports.
 *
 * A running CPU profile makes `eventLoopUtilization` read busy (0.29 -> 0.89 in a
 * probe where process CPU only went from 29 % to 32 % of a core): the sampling
 * signals distort libuv's idle accounting. So time spent inside `exclude()` is
 * left out of `utilization`, and `excluded_s` says how much was left out.
 */
import {
  type EventLoopUtilization,
  type IntervalHistogram,
  monitorEventLoopDelay,
  performance,
} from "node:perf_hooks";

export const DEFAULT_RESOLUTION_MS = 10;
/** Below this much measured (not excluded) time, a busy share is noise. */
export const DEFAULT_MIN_MEASURED_MS = 1000;

export type EventLoopSummary = {
  window_s: number;
  /** Timer ticks recorded in the window. */
  samples: number;
  resolution_ms: number;
  /** Null when the window holds no tick yet. */
  mean_ms: number | null;
  p50_ms: number | null;
  p90_ms: number | null;
  p99_ms: number | null;
  max_ms: number | null;
  /**
   * Share of the window the loop was busy, 0..1, without the excluded time.
   * Null when less than 1 s is left to measure (e.g. right after a reset or a profile).
   */
  utilization: number | null;
  /** Seconds of the window left out of `utilization` (CPU profiles). */
  excluded_s: number;
};

/** The parts of a perf_hooks histogram the summary reads (values in nanoseconds). */
export type HistogramReading = {
  count: number;
  mean: number;
  max: number;
  percentile: (p: number) => number;
};

const round = (n: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

export function summarizeEventLoop(input: {
  histogram: HistogramReading;
  resolutionMs: number;
  windowMs: number;
  utilization: number | null;
  excludedMs?: number;
}): EventLoopSummary {
  const { histogram: h, resolutionMs } = input;
  const delay = (ns: number) => round(Math.max(0, ns / 1e6 - resolutionMs), 2);
  const empty = h.count === 0;
  return {
    window_s: round(input.windowMs / 1000, 1),
    samples: h.count,
    resolution_ms: resolutionMs,
    mean_ms: empty ? null : delay(h.mean),
    p50_ms: empty ? null : delay(h.percentile(50)),
    p90_ms: empty ? null : delay(h.percentile(90)),
    p99_ms: empty ? null : delay(h.percentile(99)),
    max_ms: empty ? null : delay(h.max),
    utilization: input.utilization === null ? null : round(input.utilization, 4),
    excluded_s: round((input.excludedMs ?? 0) / 1000, 1),
  };
}

export type EventLoopMonitor = {
  start: () => void;
  stop: () => void;
  /** Summary of the window since start or the last reset; `reset` starts a new window. */
  read: (opts?: { reset?: boolean }) => EventLoopSummary;
  /** Runs `work` with its time left out of `utilization`. */
  exclude: <T>(work: () => Promise<T>) => Promise<T>;
};

type Elu = { idle: number; active: number };

export function createEventLoopMonitor(
  opts: { resolutionMs?: number; minMeasuredMs?: number } = {},
): EventLoopMonitor {
  const resolutionMs = opts.resolutionMs ?? DEFAULT_RESOLUTION_MS;
  const minMeasuredMs = opts.minMeasuredMs ?? DEFAULT_MIN_MEASURED_MS;
  let histogram: IntervalHistogram | undefined;
  let windowStart = 0;
  let eluBase: EventLoopUtilization | undefined;
  // Excluded time already closed in this window, and the start of the open exclusion.
  let excluded: Elu = { idle: 0, active: 0 };
  let excludeSince: EventLoopUtilization | undefined;

  const openWindow = () => {
    // Node's reset() also drops the timer interval in progress: a stall that spans
    // the reset counts in neither window (measured, Node 22).
    histogram?.reset();
    windowStart = performance.now();
    eluBase = performance.eventLoopUtilization();
    excluded = { idle: 0, active: 0 };
    if (excludeSince) {
      excludeSince = eluBase;
    }
  };

  const excludedNow = (): Elu => {
    if (!excludeSince) {
      return excluded;
    }
    const open = performance.eventLoopUtilization(excludeSince);
    return { idle: excluded.idle + open.idle, active: excluded.active + open.active };
  };

  const start = () => {
    if (histogram) {
      return;
    }
    histogram = monitorEventLoopDelay({ resolution: resolutionMs });
    histogram.enable();
    openWindow();
  };

  return {
    start,
    stop() {
      histogram?.disable();
      histogram = undefined;
    },
    read(opts = {}) {
      start();
      const win = performance.eventLoopUtilization(eluBase);
      const out = excludedNow();
      const idle = Math.max(0, win.idle - out.idle);
      const active = Math.max(0, win.active - out.active);
      const summary = summarizeEventLoop({
        histogram: histogram!,
        resolutionMs,
        windowMs: performance.now() - windowStart,
        utilization: idle + active >= minMeasuredMs ? active / (idle + active) : null,
        excludedMs: out.idle + out.active,
      });
      if (opts.reset) {
        openWindow();
      }
      return summary;
    },
    async exclude(work) {
      if (excludeSince) {
        // Already excluding (only one profile runs at a time; a second call is refused).
        return work();
      }
      excludeSince = performance.eventLoopUtilization();
      try {
        return await work();
      } finally {
        const closed = performance.eventLoopUtilization(excludeSince);
        excluded = { idle: excluded.idle + closed.idle, active: excluded.active + closed.active };
        excludeSince = undefined;
      }
    },
  };
}
