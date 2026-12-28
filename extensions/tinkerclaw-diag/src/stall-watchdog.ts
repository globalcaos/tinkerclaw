/**
 * FORK 2026-11-28: one log line per event-loop stall longer than a threshold, naming what held it.
 *
 * A 100 ms unref'd timer notices, when it finally runs, how late it is. A lateness of at least
 * `thresholdMs` is a stall that just ended. The gateway marks each RPC and each plugin hook
 * handler at its dispatch point (core `src/infra/main-thread-scope.ts`, published on globalThis):
 * the synchronous part of each is timed and kept when slow, and each counts as in flight until it
 * settles. The line names the longest slow synchronous part that overlaps the stall, or, when none
 * does (a timer, an I/O callback, a continuation after an `await`, or GC), says so and lists what
 * was in flight. It cannot see a stack: that needs the inspector, whose CPU profiler costs too much
 * to run all the time on a multi-GB heap.
 *
 * FORK 2026-11-28: it also observes garbage collection (perf_hooks `gc` entries, a few per second,
 * kept 2 minutes): every line says how much GC fell inside the stall, and a stall that no RPC, hook
 * or marked timer explains and that is at least half GC is named `gc <kind>`. Core also marks its
 * own interval timers, the WebSocket broadcast and the chat agent-event handler, so fewer stalls
 * read "outside".
 *
 * FORK 2026-12-21: every line also says how much CPU the main thread itself used inside the stall. The rest of the
 * stall it was runnable without a core, or waiting for disk or swap: that part is the machine's load, not this code.
 */
import { constants as perfConstants, PerformanceObserver, performance } from "node:perf_hooks";
import { startStallProbe } from "./stall-probe.js";

export const DEFAULT_STALL_THRESHOLD_MS = 500;
export const STALL_TICK_MS = 100;
const KEEP_STALLS = 50;
const MAX_IN_FLIGHT_LISTED = 5;

/** One garbage collection as `perf_hooks` reports it (performance.now() times). */
export type GcEntry = { startTime: number; duration: number; kind: string };

const GC_KEEP_MS = 120_000;
const GC_KEEP_MAX = 512;
/** A stall at least this much GC is reported as GC when no RPC/hook/timer part explains it. */
const GC_CULPRIT_SHARE = 0.5;
/** perf_hooks queues gc entries behind an immediate; the line waits this long for them. */
export const GC_SETTLE_MS = 30;

function gcKindName(kind: unknown): string {
  switch (kind) {
    case perfConstants.NODE_PERFORMANCE_GC_MAJOR:
      return "major";
    case perfConstants.NODE_PERFORMANCE_GC_MINOR:
      return "minor";
    case perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL:
      return "incremental";
    case perfConstants.NODE_PERFORMANCE_GC_WEAKCB:
      return "weakcb";
    default:
      return "other";
  }
}

/** The fields of core's `MainThreadScopeState` this reads (see its module comment). */
type ScopeState = {
  inFlight: Map<number, { kind: string; name: string; startedAt: number }>;
  slowSync: Array<{ kind: string; name: string; startedAt: number; durationMs: number }>;
};

export type StallRecord = {
  /** Wall-clock end of the stall, ISO. */
  at: string;
  stallMs: number;
  /** `rpc <method>` or `hook <hook>:<plugin>`, when a slow synchronous part overlaps the stall. */
  culprit: string | null;
  culpritMs: number | null;
  /** What was in flight when the stall ended, oldest first: `<kind> <name> (<age> s)`. */
  inFlight: string[];
  /**
   * FORK 2026-11-28: garbage collection inside the stall (summed, clipped to it) and its longest
   * pause; null when GC is not observed. A stall mostly made of GC is named `gc <kind>`.
   */
  gcMs?: number | null;
  gcLongest?: string | null;
  /** FORK 2026-12-21: CPU time of the main thread over the stall; absent when the runtime cannot tell. */
  cpuMs?: number;
  /**
   * FORK 2026-12-24: the kernel's share of `cpuMs` and the process's major page faults over the stall.
   * High system time alongside major faults can indicate paging. Faults cover all threads and
   * can also come from file-backed pages, so neither counter identifies swap-in on its own.
   */
  cpuSysMs?: number;
  majorFaults?: number;
};

const SCOPES_KEY = Symbol.for("openclaw.mainThreadScopes");

export function readScopeState(): ScopeState | undefined {
  return (globalThis as Record<symbol, ScopeState | undefined>)[SCOPES_KEY];
}

/** Pure: what to say about a stall that ran over [start, end] (performance.now() times). */
export function describeStall(
  state: ScopeState | undefined,
  start: number,
  end: number,
  gc?: readonly GcEntry[],
): Pick<StallRecord, "culprit" | "culpritMs" | "inFlight" | "gcMs" | "gcLongest"> {
  let best: { kind: string; name: string; durationMs: number } | undefined;
  for (const s of state?.slowSync ?? []) {
    const overlaps = s.startedAt < end && s.startedAt + s.durationMs > start;
    if (overlaps && (!best || s.durationMs > best.durationMs)) {
      best = s;
    }
  }
  const inFlight = [...(state?.inFlight.values() ?? [])]
    .toSorted((a, b) => a.startedAt - b.startedAt)
    .slice(0, MAX_IN_FLIGHT_LISTED)
    .map((s) => `${s.kind} ${s.name} (${((end - s.startedAt) / 1000).toFixed(1)} s)`);
  let gcMs: number | null = null;
  let longest: GcEntry | undefined;
  if (gc) {
    gcMs = 0;
    for (const g of gc) {
      const overlap = Math.min(end, g.startTime + g.duration) - Math.max(start, g.startTime);
      if (overlap > 0) {
        gcMs += overlap;
        if (!longest || g.duration > longest.duration) {
          longest = g;
        }
      }
    }
    gcMs = Math.round(gcMs);
  }
  const gcLongest = longest ? `${longest.kind} ${Math.round(longest.duration)} ms` : null;
  if (!best && longest && gcMs !== null && gcMs >= (end - start) * GC_CULPRIT_SHARE) {
    return {
      culprit: `gc ${longest.kind}`,
      culpritMs: gcMs,
      inFlight,
      gcMs,
      gcLongest,
    };
  }
  return {
    culprit: best ? `${best.kind} ${best.name}` : null,
    culpritMs: best ? Math.round(best.durationMs) : null,
    inFlight,
    ...(gc ? { gcMs, gcLongest } : {}),
  };
}

export function formatStall(r: StallRecord, thresholdMs: number): string {
  const head = `[diag] event loop blocked ${r.stallMs} ms (threshold ${thresholdMs} ms)`;
  const where = r.culprit
    ? `longest synchronous call: ${r.culprit} ${r.culpritMs} ms`
    : "no RPC or plugin hook ran synchronously that long (timer, I/O callback, continuation after await, or GC)";
  const flight = r.inFlight.length > 0 ? `; in flight: ${r.inFlight.join(", ")}` : "";
  const gc =
    typeof r.gcMs === "number" && r.gcMs > 0
      ? `; gc ${r.gcMs} ms in it${r.gcLongest ? ` (longest ${r.gcLongest})` : ""}`
      : "";
  const split = [
    typeof r.cpuSysMs === "number" ? `system ${r.cpuSysMs} ms` : null,
    typeof r.majorFaults === "number" ? `${r.majorFaults} major faults` : null,
  ].filter(Boolean);
  const cpu =
    typeof r.cpuMs === "number"
      ? `; cpu ${r.cpuMs} ms of it${split.length > 0 ? ` (${split.join(", ")})` : ""}`
      : "";
  return `${head}; ${where}${cpu}${gc}${flight}`;
}

type CpuReading = { totalMs: number; sysMs?: number; majorFaults?: number };

function threadCpu(): CpuReading | undefined {
  const read = (process as { threadCpuUsage?: () => { user: number; system: number } })
    .threadCpuUsage;
  if (typeof read !== "function") {
    return undefined;
  }
  const u = read.call(process);
  return {
    totalMs: (u.user + u.system) / 1000,
    sysMs: u.system / 1000,
    majorFaults: process.resourceUsage().majorPageFault,
  };
}

export type StallWatchdog = {
  start: () => void;
  stop: () => void;
  /** Newest last. */
  recent: () => StallRecord[];
  /** One check now; the timer calls it every STALL_TICK_MS. */
  tick: () => void;
  readonly thresholdMs: number;
};

export function createStallWatchdog(opts: {
  thresholdMs?: number;
  log: (line: string) => void;
  now?: () => number;
  readState?: () => ScopeState | undefined;
  /**
   * FORK 2026-11-28: observe garbage collection (perf_hooks `gc` entries) and attribute it.
   * The line then waits GC_SETTLE_MS for the entries, which perf_hooks delivers after the pause.
   */
  observeGc?: boolean;
  /** Sample Linux main-thread waits while the event loop cannot run. */
  observeWaits?: boolean;
  /** Test seam: GC entries instead of a PerformanceObserver; with it the line is not deferred. */
  readGc?: () => readonly GcEntry[];
  /** Test seam: CPU ms the main thread has used so far. */
  readCpuMs?: () => number | undefined;
  /** Test seam: the main thread's CPU so far with its system share and the process's major faults. */
  readCpu?: () => CpuReading | undefined;
}): StallWatchdog {
  const thresholdMs = opts.thresholdMs ?? DEFAULT_STALL_THRESHOLD_MS;
  const now = opts.now ?? (() => performance.now());
  const readState = opts.readState ?? readScopeState;
  const stalls: StallRecord[] = [];
  const gcEntries: GcEntry[] = [];
  let gcObserver: PerformanceObserver | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let probe: ReturnType<typeof startStallProbe>;
  let last = 0;
  const readCpuMs = opts.readCpuMs;
  const readCpu =
    opts.readCpu ??
    (readCpuMs
      ? () => {
          const ms = readCpuMs();
          return ms === undefined ? undefined : { totalMs: ms };
        }
      : threadCpu);
  let lastCpu: CpuReading | undefined;

  const readGc = opts.readGc ?? (opts.observeGc ? () => gcEntries : undefined);

  const report = (
    start: number,
    end: number,
    stallMs: number,
    at: string,
    cpu?: Pick<StallRecord, "cpuMs" | "cpuSysMs" | "majorFaults">,
  ) => {
    const record: StallRecord = {
      at,
      stallMs,
      ...describeStall(readState(), start, end, readGc?.()),
      ...cpu,
    };
    stalls.push(record);
    if (stalls.length > KEEP_STALLS) {
      stalls.splice(0, stalls.length - KEEP_STALLS);
    }
    opts.log(formatStall(record, thresholdMs));
  };

  const tick = () => {
    probe?.tick();
    const t = now();
    const late = t - last - STALL_TICK_MS;
    last = t;
    const reading = readCpu();
    let cpu: Pick<StallRecord, "cpuMs" | "cpuSysMs" | "majorFaults"> | undefined;
    if (reading && lastCpu) {
      // The tick's own interval is in the reading, so the CPU is capped at the stall.
      const cpuMs = Math.round(Math.min(reading.totalMs - lastCpu.totalMs, late));
      cpu = { cpuMs };
      if (reading.sysMs !== undefined && lastCpu.sysMs !== undefined) {
        cpu.cpuSysMs = Math.round(Math.min(reading.sysMs - lastCpu.sysMs, cpuMs));
      }
      if (reading.majorFaults !== undefined && lastCpu.majorFaults !== undefined) {
        cpu.majorFaults = reading.majorFaults - lastCpu.majorFaults;
      }
    }
    lastCpu = reading;
    if (late < thresholdMs) {
      return;
    }
    const at = new Date().toISOString();
    if (opts.observeGc && !opts.readGc) {
      setTimeout(() => report(t - late, t, Math.round(late), at, cpu), GC_SETTLE_MS).unref?.();
      return;
    }
    report(t - late, t, Math.round(late), at, cpu);
  };

  return {
    thresholdMs,
    start() {
      if (timer || thresholdMs <= 0) {
        return;
      }
      if (opts.observeGc && !opts.readGc && !gcObserver) {
        gcObserver = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            const detail = (e as { detail?: { kind?: unknown } }).detail;
            gcEntries.push({
              startTime: e.startTime,
              duration: e.duration,
              kind: gcKindName(detail?.kind),
            });
          }
          const horizon = performance.now() - GC_KEEP_MS;
          let drop = 0;
          while (
            drop < gcEntries.length &&
            (gcEntries.length - drop > GC_KEEP_MAX || (gcEntries[drop]?.startTime ?? 0) < horizon)
          ) {
            drop++;
          }
          if (drop > 0) {
            gcEntries.splice(0, drop);
          }
        });
        gcObserver.observe({ entryTypes: ["gc"] });
      }
      if (opts.observeWaits) {
        probe = startStallProbe(opts.log);
      }
      last = now();
      lastCpu = readCpu();
      timer = setInterval(tick, STALL_TICK_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      probe?.stop();
      probe = undefined;
      gcObserver?.disconnect();
      gcObserver = undefined;
    },
    recent: () => stalls.slice(),
    tick,
  };
}
