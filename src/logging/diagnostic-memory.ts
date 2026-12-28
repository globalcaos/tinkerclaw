// FORK 2026-10-29: areDiagnosticsEnabledForProcess, emitEvent and the diagnostic logger serve the
// heap sample at the end of this file.
// FORK 2026-12-09: fs, v8, the cache table and the worker registry serve the memory breakdown.
import { readFileSync } from "node:fs";
import v8 from "node:v8";
import { listCaches, type CacheReportRow } from "../infra/cache-accounting.js";
import {
  areDiagnosticsEnabledForProcess,
  emitDiagnosticEvent,
  type DiagnosticMemoryPressureEvent,
  type DiagnosticMemoryUsage,
} from "../infra/diagnostic-events.js";
import { emitEvent, MAX_FIELDS_JSON_CHARS } from "../infra/events/emit.js";
import { readWorkerHeaps, type WorkerHeapRow } from "../infra/worker-registry.js";
import { diagnosticLogger as diag } from "./diagnostic-runtime.js";

const MB = 1024 * 1024;
const DEFAULT_RSS_WARNING_BYTES = 1536 * MB;
const DEFAULT_RSS_CRITICAL_BYTES = 3072 * MB;
const DEFAULT_HEAP_WARNING_BYTES = 1024 * MB;
const DEFAULT_HEAP_CRITICAL_BYTES = 2048 * MB;
const DEFAULT_RSS_GROWTH_WARNING_BYTES = 512 * MB;
const DEFAULT_RSS_GROWTH_CRITICAL_BYTES = 1024 * MB;
const DEFAULT_GROWTH_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_PRESSURE_REPEAT_MS = 5 * 60 * 1000;

export type DiagnosticMemoryThresholds = {
  rssWarningBytes?: number;
  rssCriticalBytes?: number;
  heapUsedWarningBytes?: number;
  heapUsedCriticalBytes?: number;
  rssGrowthWarningBytes?: number;
  rssGrowthCriticalBytes?: number;
  growthWindowMs?: number;
  pressureRepeatMs?: number;
};

type DiagnosticMemorySample = {
  ts: number;
  memory: DiagnosticMemoryUsage;
};

type DiagnosticMemoryState = {
  lastSample: DiagnosticMemorySample | null;
  lastPressureAtByKey: Map<string, number>;
};

const state: DiagnosticMemoryState = {
  lastSample: null,
  lastPressureAtByKey: new Map(),
};

function normalizeMemoryUsage(memory: NodeJS.MemoryUsage): DiagnosticMemoryUsage {
  return {
    rssBytes: memory.rss,
    heapTotalBytes: memory.heapTotal,
    heapUsedBytes: memory.heapUsed,
    externalBytes: memory.external,
    arrayBuffersBytes: memory.arrayBuffers,
  };
}

function resolveThresholds(
  thresholds?: DiagnosticMemoryThresholds,
): Required<DiagnosticMemoryThresholds> {
  return {
    rssWarningBytes: thresholds?.rssWarningBytes ?? DEFAULT_RSS_WARNING_BYTES,
    rssCriticalBytes: thresholds?.rssCriticalBytes ?? DEFAULT_RSS_CRITICAL_BYTES,
    heapUsedWarningBytes: thresholds?.heapUsedWarningBytes ?? DEFAULT_HEAP_WARNING_BYTES,
    heapUsedCriticalBytes: thresholds?.heapUsedCriticalBytes ?? DEFAULT_HEAP_CRITICAL_BYTES,
    rssGrowthWarningBytes: thresholds?.rssGrowthWarningBytes ?? DEFAULT_RSS_GROWTH_WARNING_BYTES,
    rssGrowthCriticalBytes: thresholds?.rssGrowthCriticalBytes ?? DEFAULT_RSS_GROWTH_CRITICAL_BYTES,
    growthWindowMs: thresholds?.growthWindowMs ?? DEFAULT_GROWTH_WINDOW_MS,
    pressureRepeatMs: thresholds?.pressureRepeatMs ?? DEFAULT_PRESSURE_REPEAT_MS,
  };
}

function pickThresholdPressure(params: {
  memory: DiagnosticMemoryUsage;
  thresholds: Required<DiagnosticMemoryThresholds>;
}): Omit<DiagnosticMemoryPressureEvent, "seq" | "ts" | "type"> | null {
  const { memory, thresholds } = params;
  if (memory.rssBytes >= thresholds.rssCriticalBytes) {
    return {
      level: "critical",
      reason: "rss_threshold",
      memory,
      thresholdBytes: thresholds.rssCriticalBytes,
    };
  }
  if (memory.heapUsedBytes >= thresholds.heapUsedCriticalBytes) {
    return {
      level: "critical",
      reason: "heap_threshold",
      memory,
      thresholdBytes: thresholds.heapUsedCriticalBytes,
    };
  }
  if (memory.rssBytes >= thresholds.rssWarningBytes) {
    return {
      level: "warning",
      reason: "rss_threshold",
      memory,
      thresholdBytes: thresholds.rssWarningBytes,
    };
  }
  if (memory.heapUsedBytes >= thresholds.heapUsedWarningBytes) {
    return {
      level: "warning",
      reason: "heap_threshold",
      memory,
      thresholdBytes: thresholds.heapUsedWarningBytes,
    };
  }
  return null;
}

function pickGrowthPressure(params: {
  previous: DiagnosticMemorySample | null;
  current: DiagnosticMemorySample;
  thresholds: Required<DiagnosticMemoryThresholds>;
}): Omit<DiagnosticMemoryPressureEvent, "seq" | "ts" | "type"> | null {
  const { previous, current, thresholds } = params;
  if (!previous) {
    return null;
  }
  const windowMs = current.ts - previous.ts;
  if (windowMs <= 0 || windowMs > thresholds.growthWindowMs) {
    return null;
  }
  const rssGrowthBytes = current.memory.rssBytes - previous.memory.rssBytes;
  if (rssGrowthBytes >= thresholds.rssGrowthCriticalBytes) {
    return {
      level: "critical",
      reason: "rss_growth",
      memory: current.memory,
      thresholdBytes: thresholds.rssGrowthCriticalBytes,
      rssGrowthBytes,
      windowMs,
    };
  }
  if (rssGrowthBytes >= thresholds.rssGrowthWarningBytes) {
    return {
      level: "warning",
      reason: "rss_growth",
      memory: current.memory,
      thresholdBytes: thresholds.rssGrowthWarningBytes,
      rssGrowthBytes,
      windowMs,
    };
  }
  return null;
}

function shouldEmitPressure(
  pressure: Omit<DiagnosticMemoryPressureEvent, "seq" | "ts" | "type">,
  now: number,
  repeatMs: number,
): boolean {
  const key = `${pressure.level}:${pressure.reason}`;
  const lastAt = state.lastPressureAtByKey.get(key);
  if (lastAt !== undefined && now - lastAt < repeatMs) {
    return false;
  }
  state.lastPressureAtByKey.set(key, now);
  return true;
}

export function emitDiagnosticMemorySample(options?: {
  now?: number;
  memoryUsage?: NodeJS.MemoryUsage;
  uptimeMs?: number;
  thresholds?: DiagnosticMemoryThresholds;
  emitSample?: boolean;
  /** Profiling is opt-in. The live heartbeat never requests it. */
  heapSample?: DiagnosticHeapSampleOptions;
  /** FORK 2026-12-09: test seam for the 10-minute memory breakdown (below); false skips it. */
  breakdown?: MemoryBreakdownOptions | false;
}): DiagnosticMemoryUsage {
  const now = options?.now ?? Date.now();
  const memory = normalizeMemoryUsage(options?.memoryUsage ?? process.memoryUsage());
  const current = { ts: now, memory };
  const thresholds = resolveThresholds(options?.thresholds);
  const shouldEmitSample = options?.emitSample !== false;

  if (shouldEmitSample) {
    emitDiagnosticEvent({
      type: "diagnostic.memory.sample",
      memory,
      uptimeMs: options?.uptimeMs ?? Math.round(process.uptime() * 1000),
    });
  }

  const pressure =
    pickThresholdPressure({ memory, thresholds }) ??
    pickGrowthPressure({ previous: state.lastSample, current, thresholds });
  state.lastSample = current;
  if (pressure && shouldEmitPressure(pressure, now, thresholds.pressureRepeatMs)) {
    emitDiagnosticEvent({
      type: "diagnostic.memory.pressure",
      ...pressure,
    });
    // Only explicit profiling callers may sample allocation sites (end of file).
    if (pressure.level === "critical") {
      maybeStartHeapSample(pressure, now, options?.heapSample);
    }
  }
  // FORK 2026-12-09: every MEMORY_BREAKDOWN_INTERVAL_MS, where the RSS is (below).
  if (options?.breakdown !== false) {
    maybeStartMemoryBreakdown(now, memory, options?.breakdown, options?.heapSample);
  }
  return memory;
}

export function resetDiagnosticMemoryForTest(): void {
  state.lastSample = null;
  state.lastPressureAtByKey.clear();
  resetHeapSampleState(); // FORK 2026-10-29: the heap sample's throttle (below).
  resetMemoryBreakdownState(); // FORK 2026-12-09: the breakdown's cadence (below).
}

// ─── FORK 2026-12-09: the memory breakdown (owner principle P9) ──────────────────────────────
//
// WHY. On 2026-12-09 nobody could say who owned about 250 MB of V8 pages, 600 MB of malloc or the
// main heap's growth: process.memoryUsage() sees one isolate, the heap sample below ran only under
// pressure and counted churn, and diag.caches lists only what registered. The owner's rule P9
// (J1 §7.3): memory no owner claims is a reported error, never an assumed zero. So every
// MEMORY_BREAKDOWN_INTERVAL_MS one journal line and one `gw.memory.breakdown` row split the RSS
// into parts that add up:
//
//   rss = file-backed + shmem              /proc/self/status RssFile, RssShmem
//       + main V8 heap pages               v8 total_physical_size
//       + each worker's V8 heap pages      worker.getHeapStatistics() (src/infra/worker-registry.ts)
//       + native bytes an owner reports    external and V8 malloced (main and workers), and
//                                          registerCache rows with space "native"
//       + UNATTRIBUTED                     the rest: glibc arenas and fragmentation, addons that
//                                          report nothing, thread stacks
//
// Inside the main heap, used = registered heap caches + UNOWNED (used bytes no cache claims). A
// breakdown whose unowned heap grew by HEAP_GROWTH_SAMPLE_FRACTION of the used heap since the
// previous one can start the retained heap sample below only with explicit opt-in.
//
// COST. One /proc/self/status read, v8.getHeapStatistics(), one getHeapStatistics() per worker
// (an interrupt on its isolate, bounded by WORKER_HEAP_TIMEOUT_MS), and each cache reporter, cheap
// by contract. Never a heap walk. Fire-and-forget from the heartbeat; a failure is one warn line.

/**
 * Objective: see a growth of a few hundred MB an hour while it happens, not only its end. The
 * owner asked for 10 minutes; at that cadence the 300-750 MB/h main-heap growth measured on
 * 2026-12-09 moves the row by 50-125 MB, well above the reporters' own noise. 144 rows a day.
 */
export const MEMORY_BREAKDOWN_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Unowned main-heap growth between two breakdowns, as a share of the used heap, that starts a
 * retained heap sample when enabled (at most one an hour, HEAP_SAMPLE_MIN_INTERVAL_MS). 1/32 is about
 * 40 MB at the 1.3 GB used heap of 2026-12-09, under that night's 50-125 MB per 10 minutes and
 * above a quiet heap's drift between two GCs. Derived from the live heap, so it scales with it.
 */
export const HEAP_GROWTH_SAMPLE_FRACTION = 1 / 32;

/** Workers kept in a row, largest heap first; the rest sum into workers_heap all the same. */
const BREAKDOWN_MAX_WORKERS = 16;

const MEMORY_BREAKDOWN_EVENT = "gw.memory.breakdown";

/** The last breakdown, on globalThis so the diag plugin's diag.heap can show it without core. */
export const MEMORY_BREAKDOWN_KEY = Symbol.for("openclaw.memoryBreakdown");

export type MemoryBreakdown = {
  tsMs: number;
  rssBytes: number;
  /** /proc/self/status; null where the kernel gives none (not Linux). */
  rssAnonBytes: number | null;
  rssFileBytes: number | null;
  rssShmemBytes: number | null;
  heapUsedBytes: number;
  heapTotalBytes: number;
  heapPhysicalBytes: number;
  heapLimitBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  v8MallocedBytes: number;
  workers: WorkerHeapRow[];
  workersHeapBytes: number;
  workersExternalBytes: number;
  workersMallocedBytes: number;
  cachesHeapBytes: number;
  cachesNativeBytes: number;
  /** Main heap used that no registered cache claims. Negative means caches over-claim. */
  heapUnownedBytes: number;
  /** Anonymous RSS outside every V8 heap: malloc, arenas, stacks, addons. */
  mallocEstimateBytes: number | null;
  nativeKnownBytes: number;
  /** RSS no part explains. Negative means two parts counted the same bytes. */
  unattributedBytes: number | null;
};

export type MemoryBreakdownInputs = {
  tsMs: number;
  memory: DiagnosticMemoryUsage;
  heap: Pick<v8.HeapInfo, "total_physical_size" | "heap_size_limit" | "malloced_memory">;
  procStatus: string | null;
  workers: readonly WorkerHeapRow[];
  caches: readonly CacheReportRow[];
};

export type MemoryBreakdownOptions = {
  readWorkers?: () => Promise<WorkerHeapRow[]>;
  readProcStatus?: () => string | null;
  readHeap?: () => MemoryBreakdownInputs["heap"];
  readCaches?: () => CacheReportRow[];
};

type MemoryBreakdownState = { lastStartAtMs: number | null; inFlight: boolean };

const breakdownState: MemoryBreakdownState = { lastStartAtMs: null, inFlight: false };

function resetMemoryBreakdownState(): void {
  breakdownState.lastStartAtMs = null;
  breakdownState.inFlight = false;
  (globalThis as Record<symbol, unknown>)[MEMORY_BREAKDOWN_KEY] = undefined;
}

/** A `Key:   1234 kB` line of /proc/self/status, in bytes; null when absent. */
function procStatusBytes(text: string | null, key: string): number | null {
  const match = text === null ? null : new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(text);
  return match ? Number(match[1]) * 1024 : null;
}

function finiteBytes(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Pure: the parts of the RSS from one set of readings (formula above). */
export function computeMemoryBreakdown(inputs: MemoryBreakdownInputs): MemoryBreakdown {
  const { memory, heap, procStatus } = inputs;
  const workers = [...inputs.workers].toSorted((a, b) => b.physicalBytes - a.physicalBytes);
  const sum = (pick: (row: WorkerHeapRow) => number) =>
    workers.reduce((total, row) => total + finiteBytes(pick(row)), 0);
  const workersHeapBytes = sum((row) => row.physicalBytes);
  const workersExternalBytes = sum((row) => row.externalBytes);
  const workersMallocedBytes = sum((row) => row.mallocedBytes);
  let cachesHeapBytes = 0;
  let cachesNativeBytes = 0;
  for (const row of inputs.caches) {
    if (row.space === "native") {
      cachesNativeBytes += finiteBytes(row.bytes);
    } else {
      cachesHeapBytes += finiteBytes(row.bytes);
    }
  }
  const rssAnonBytes = procStatusBytes(procStatus, "RssAnon");
  const rssFileBytes = procStatusBytes(procStatus, "RssFile");
  const rssShmemBytes = procStatusBytes(procStatus, "RssShmem");
  const heapPhysicalBytes = finiteBytes(heap.total_physical_size);
  const v8MallocedBytes = finiteBytes(heap.malloced_memory);
  const nativeKnownBytes =
    memory.externalBytes +
    v8MallocedBytes +
    workersExternalBytes +
    workersMallocedBytes +
    cachesNativeBytes;
  const haveProc = rssAnonBytes !== null && rssFileBytes !== null;
  return {
    tsMs: inputs.tsMs,
    rssBytes: memory.rssBytes,
    rssAnonBytes,
    rssFileBytes,
    rssShmemBytes,
    heapUsedBytes: memory.heapUsedBytes,
    heapTotalBytes: memory.heapTotalBytes,
    heapPhysicalBytes,
    heapLimitBytes: finiteBytes(heap.heap_size_limit),
    externalBytes: memory.externalBytes,
    arrayBuffersBytes: memory.arrayBuffersBytes,
    v8MallocedBytes,
    workers,
    workersHeapBytes,
    workersExternalBytes,
    workersMallocedBytes,
    cachesHeapBytes,
    cachesNativeBytes,
    heapUnownedBytes: memory.heapUsedBytes - cachesHeapBytes,
    mallocEstimateBytes: haveProc ? rssAnonBytes - heapPhysicalBytes - workersHeapBytes : null,
    nativeKnownBytes,
    unattributedBytes: haveProc
      ? memory.rssBytes -
        rssFileBytes -
        (rssShmemBytes ?? 0) -
        heapPhysicalBytes -
        workersHeapBytes -
        nativeKnownBytes
      : null,
  };
}

const mbText = (bytes: number) => `${Math.round(bytes / MB)}`;

/** One journal line, MB, no host path (worker names are file:line from worker-registry.ts). */
export function formatMemoryBreakdown(b: MemoryBreakdown): string {
  const workers = b.workers
    .slice(0, BREAKDOWN_MAX_WORKERS)
    .map(
      (w) =>
        `${w.name} ${mbText(w.physicalBytes)}/${mbText(w.limitBytes)}${w.error ? ` (${w.error})` : ""}`,
    )
    .join(", ");
  const unattributed =
    b.unattributedBytes === null
      ? "UNATTRIBUTED=unknown (no /proc/self/status)"
      : `UNATTRIBUTED=${mbText(b.unattributedBytes)}MB (${Math.round((100 * b.unattributedBytes) / Math.max(1, b.rssBytes))}% of rss${b.unattributedBytes < 0 ? ", negative: a part is double counted" : ""})`;
  return (
    `memory breakdown: rss=${mbText(b.rssBytes)}MB` +
    ` file=${b.rssFileBytes === null ? "?" : mbText(b.rssFileBytes)}` +
    ` shmem=${b.rssShmemBytes === null ? "?" : mbText(b.rssShmemBytes)}` +
    ` | main heap pages=${mbText(b.heapPhysicalBytes)} used=${mbText(b.heapUsedBytes)}` +
    ` (caches ${mbText(b.cachesHeapBytes)}, UNOWNED ${mbText(b.heapUnownedBytes)}) limit=${mbText(b.heapLimitBytes)}` +
    ` | workers=${mbText(b.workersHeapBytes)} [${workers || "none"}]` +
    ` | native known=${mbText(b.nativeKnownBytes)} (external ${mbText(b.externalBytes)},` +
    ` v8 malloc ${mbText(b.v8MallocedBytes)}, workers ${mbText(b.workersExternalBytes + b.workersMallocedBytes)},` +
    ` native caches ${mbText(b.cachesNativeBytes)})` +
    ` malloc~${b.mallocEstimateBytes === null ? "?" : mbText(b.mallocEstimateBytes)}` +
    ` | ${unattributed}`
  );
}

function readProcStatus(): string | null {
  try {
    return readFileSync("/proc/self/status", "utf8");
  } catch {
    return null;
  }
}

function maybeStartMemoryBreakdown(
  now: number,
  memory: DiagnosticMemoryUsage,
  options: MemoryBreakdownOptions | undefined,
  heapSample: DiagnosticHeapSampleOptions | undefined,
): void {
  try {
    const last = breakdownState.lastStartAtMs;
    if (
      breakdownState.inFlight ||
      (last !== null && now >= last && now - last < MEMORY_BREAKDOWN_INTERVAL_MS)
    ) {
      return;
    }
    breakdownState.lastStartAtMs = now;
    breakdownState.inFlight = true;
    void runMemoryBreakdown(now, memory, options ?? {}, heapSample).catch(() => {
      // runMemoryBreakdown logs its own failures; nothing may reach the heartbeat.
    });
  } catch {
    // The breakdown must never disturb the pressure check that called it.
  }
}

async function runMemoryBreakdown(
  now: number,
  memory: DiagnosticMemoryUsage,
  options: MemoryBreakdownOptions,
  heapSample: DiagnosticHeapSampleOptions | undefined,
): Promise<void> {
  try {
    const workers = await (options.readWorkers ?? readWorkerHeaps)();
    const breakdown = computeMemoryBreakdown({
      tsMs: now,
      memory,
      heap: (options.readHeap ?? v8.getHeapStatistics)(),
      procStatus: (options.readProcStatus ?? readProcStatus)(),
      workers,
      caches: (options.readCaches ?? listCaches)(),
    });
    const g = globalThis as Record<symbol, MemoryBreakdown | undefined>;
    const previous = g[MEMORY_BREAKDOWN_KEY];
    g[MEMORY_BREAKDOWN_KEY] = breakdown;
    diag.info(formatMemoryBreakdown(breakdown));
    emitEvent(MEMORY_BREAKDOWN_EVENT, {
      tsMs: now,
      n1: breakdown.rssBytes,
      n2: breakdown.heapUsedBytes,
      n3: breakdown.workersHeapBytes,
      n4: breakdown.unattributedBytes,
      fields: {
        rss_anon: breakdown.rssAnonBytes,
        rss_file: breakdown.rssFileBytes,
        rss_shmem: breakdown.rssShmemBytes,
        heap_total: breakdown.heapTotalBytes,
        heap_physical: breakdown.heapPhysicalBytes,
        heap_limit: breakdown.heapLimitBytes,
        external: breakdown.externalBytes,
        array_buffers: breakdown.arrayBuffersBytes,
        v8_malloced: breakdown.v8MallocedBytes,
        workers_external: breakdown.workersExternalBytes,
        workers_malloced: breakdown.workersMallocedBytes,
        caches_heap: breakdown.cachesHeapBytes,
        caches_native: breakdown.cachesNativeBytes,
        heap_unowned: breakdown.heapUnownedBytes,
        malloc_estimate: breakdown.mallocEstimateBytes,
        workers: breakdown.workers.slice(0, BREAKDOWN_MAX_WORKERS).map((w) => ({
          name: w.name.slice(-HEAP_SAMPLE_TEXT_MAX_CHARS),
          heap: w.physicalBytes,
          used: w.usedBytes,
          limit: w.limitBytes,
          ...(w.error ? { error: w.error.slice(0, HEAP_SAMPLE_TEXT_MAX_CHARS) } : {}),
        })),
      },
    });
    // The same opt-in covers growth no cache claims (at most hourly).
    if (
      previous &&
      breakdown.heapUnownedBytes - previous.heapUnownedBytes >=
        HEAP_GROWTH_SAMPLE_FRACTION * previous.heapUsedBytes
    ) {
      maybeStartHeapSample(
        {
          level: "growth",
          reason: "heap_unowned",
          memory: { heapUsedBytes: memory.heapUsedBytes },
        },
        now,
        heapSample,
      );
    }
  } catch (err) {
    diag.warn(`memory breakdown failed: ${String(err)}`);
  } finally {
    breakdownState.inFlight = false;
  }
}

// ─── FORK 2026-10-29: allocation sites behind a critical memory pressure event ────────────────
//
// WHY. The gateway heap jumps from 0.4-0.8 GB to as much as 4.5 GB in turn bursts, and no record
// says what allocates it: the pressure event above names a level and a reason, never a site, so a
// cut would be a guess. When explicitly enabled, a critical event runs V8's profiler for one bounded
// window and writes the top allocation sites as one log line and one `gw.memory.heap_sample`
// events row (logging.md §4.1), stamped with the time and level:reason of the pressure event.
//
// HOW. A same-thread node:inspector session: HeapProfiler.startSampling at V8's default interval
// (one sample per ~32 KiB allocated), then HeapProfiler.stopSampling when the window ends. Never a
// heap snapshot: it serializes the whole heap and stops the main thread for seconds.
//
// RETAINED, NOT CHURN (FORK 2026-12-09). Until then both includeObjectsCollected* flags were set,
// so a site's size was everything it allocated in the window, freed or not. On 2026-12-09 that
// answered the wrong question: the main heap grew 300-750 MB an hour while the samples named
// ~96 MB/s of garbage (registry rereads, transcript entries, shell splitting), and nobody could say
// what was KEPT. With both flags off V8 drops a sample when its object is collected, and the stop
// forces a full GC, so a site's size is what it allocated in the window and still holds: the
// accumulation. Run by hand that night (diag.heapSample, includeCollected false, 300 s), it named
// the holders at once (forensic run loads 89 MB, transcript cache refresh 77 MB, ...). Churn stays
// one call away: diag.heapSample {includeCollected: true}. Both critical pressure and unowned
// growth require opt-in. On the Pi on 2026-12-27 the stop alone took 18,296 ms on the live thread.
//
// COST. Each sampled allocation records a stack (its CPU share is not measured here). The stop
// forces one full GC (V8's inspector always asks for it) and parses the profile on the main
// thread: 8 ms with an empty heap, 146 ms with 271 MB live and 333 ms with 603 MB live in a probe
// on the reference host, about 0.55 ms per live MB. Each row records its own stop time (n4), so
// the gateway's figure is measured, not extrapolated.
//
// SAFETY. Fire-and-forget from the heartbeat, every step inside try/catch: a failure is one warn
// line and never reaches the caller. With no inspector (a node built without it, a runtime with no
// Session) the sampler logs one line and stays off for the life of the process.

/**
 * One sample's window. Objective: catch enough retained growth to name its holders. FORK
 * 2026-12-09: 300 s, the window that named them by hand that night; the main heap then grew
 * 300-750 MB/h, so 25-60 MB of new retained bytes land in a window, hundreds of samples at V8's
 * 32 KiB interval. The 30 s it replaced (sized for a churn burst) would hold 2.5-6 MB of growth,
 * mostly in-flight state. Break-even: with collected objects dropped the profile holds only what
 * survives, so a longer window costs the sampler's stack captures, not a bigger profile; a much
 * longer one blurs which hour grew. What moves it: rows whose n1 stays too small to name a site.
 */
export const HEAP_SAMPLE_WINDOW_MS = 300_000;

/**
 * At most one sample starts per interval, and never while one runs. Objective: cap the sampler's
 * own cost (one forced full GC each) and still cover every hour that has a burst. Derived from 73
 * critical pressure rows in 30 h (72 critical:rss, 1 critical:heap; events.sqlite, 2026-10-29),
 * about 2.4 an hour, so hourly caps the sampler at 24 runs a day. Break-even: each run costs its
 * stop time on the main thread, and once successive rows name the same top sites the next one
 * adds nothing. What moves it: stop times (n4) well past a second, or rows that stop naming new
 * sites.
 */
export const HEAP_SAMPLE_MIN_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Sites kept per sample, largest self size first. Objective: name the burst's allocators, not only
 * the largest one. Bounded by the writer's fields cap (MAX_FIELDS_JSON_CHARS, 8,192): 20 sites at
 * HEAP_SAMPLE_TEXT_MAX_CHARS stay under about 6,800 characters. What moves it: a top 20 that sums
 * to too small a share of a row's n1 to name the burst.
 */
export const HEAP_SAMPLE_TOP_SITES = 20;

/** Bound on a function name and on each file:line, sized so the top sites fit the fields cap. */
const HEAP_SAMPLE_TEXT_MAX_CHARS = 96;

/** The events row. The writer drops, and counts, any name src/infra/events/catalog.ts lacks. */
const HEAP_SAMPLE_EVENT = "gw.memory.heap_sample";

/** The part of a node:inspector/promises Session the sampler uses; tests pass a fake. */
export type DiagnosticHeapSampleSession = {
  post(method: string, params?: Record<string, unknown>): Promise<unknown>;
  disconnect(): void;
};

export type DiagnosticHeapSampleOptions = {
  /** Stopping the inspector forces a full GC. Never opt the gateway heartbeat in. */
  enabled?: boolean;
  /** Returns a connected session, or null when this runtime has no inspector. */
  openSession?: () => DiagnosticHeapSampleSession | null;
};

/** The fields of a CDP HeapProfiler.SamplingHeapProfileNode that the summary reads. */
export type HeapSamplingProfileNode = {
  callFrame: { functionName: string; url: string; lineNumber: number };
  selfSize: number;
  children?: HeapSamplingProfileNode[];
};

/** One allocation site: the function, its file:line (no host path) and the sampled bytes. */
export type DiagnosticHeapSampleSite = { fn: string; site: string; bytes: number };

type InspectorSession = DiagnosticHeapSampleSession & { connect(): void };

type HeapSampleTrigger = { atMs: number; label: string; heapUsedBytes: number };

type HeapSampleState = { lastStartAtMs: number | null; inFlight: boolean; unavailable: boolean };

const heapSampleState: HeapSampleState = {
  lastStartAtMs: null,
  inFlight: false,
  unavailable: false,
};

function resetHeapSampleState(): void {
  heapSampleState.lastStartAtMs = null;
  heapSampleState.inFlight = false;
  heapSampleState.unavailable = false;
}

/** What starts a sample: a critical pressure event, or unowned heap growth ("growth"). */
type HeapSampleCause = {
  level: DiagnosticMemoryPressureEvent["level"] | "growth";
  reason: string;
  memory: Pick<DiagnosticMemoryUsage, "heapUsedBytes">;
};

function maybeStartHeapSample(
  pressure: HeapSampleCause,
  now: number,
  options: DiagnosticHeapSampleOptions | undefined,
): void {
  if (options?.enabled !== true) {
    return;
  }
  try {
    const last = heapSampleState.lastStartAtMs;
    if (
      heapSampleState.unavailable ||
      heapSampleState.inFlight ||
      !areDiagnosticsEnabledForProcess() ||
      (last !== null && now - last < HEAP_SAMPLE_MIN_INTERVAL_MS)
    ) {
      return;
    }
    const trigger: HeapSampleTrigger = {
      atMs: now,
      label: `${pressure.level}:${pressure.reason}`,
      heapUsedBytes: pressure.memory.heapUsedBytes,
    };
    heapSampleState.lastStartAtMs = now;
    heapSampleState.inFlight = true;
    void runHeapSample(trigger, options.openSession ?? openInspectorSession).catch(() => {
      // runHeapSample logs its own failures; nothing may reach the heartbeat.
    });
  } catch {
    // The sampler must never disturb the pressure check that called it.
  }
}

async function runHeapSample(
  trigger: HeapSampleTrigger,
  openSession: () => DiagnosticHeapSampleSession | null,
): Promise<void> {
  let session: DiagnosticHeapSampleSession | null = null;
  try {
    session = openHeapSampleSession(openSession, trigger.label);
    if (session === null) {
      return;
    }
    const startedAtMs = Date.now();
    // No samplingInterval, so V8's default; both flags off: retained objects only (above).
    await session.post("HeapProfiler.startSampling", {
      includeObjectsCollectedByMajorGC: false,
      includeObjectsCollectedByMinorGC: false,
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, HEAP_SAMPLE_WINDOW_MS).unref?.();
    });
    const stopAtMs = Date.now();
    const stopped = await session.post("HeapProfiler.stopSampling");
    const stopMs = Date.now() - stopAtMs;
    const windowMs = stopAtMs - startedAtMs;
    const heapAfterStopBytes = process.memoryUsage().heapUsed;
    const { totalBytes, sites } = summarizeHeapSamplingProfile(readSamplingProfile(stopped));
    const topText = sites
      .map((entry, index) => `${index + 1}) ${formatMb(entry.bytes)} ${entry.fn} ${entry.site}`)
      .join("; ");
    diag.info(
      `heap sample ${trigger.label}: window=${windowMs}ms stop=${stopMs}ms ` +
        `sampled=${formatMb(totalBytes)} heapUsed=${formatMb(trigger.heapUsedBytes)}` +
        `->${formatMb(heapAfterStopBytes)} top: ${topText || "(none)"}`,
    );
    // Unguarded, like gw.profile.captured: a name the catalog does not declare is counted under
    // logs.writer.stats unknown_names, so a missing declaration shows up instead of passing.
    emitEvent(HEAP_SAMPLE_EVENT, {
      tsMs: trigger.atMs,
      label: trigger.label,
      durMs: windowMs,
      n1: totalBytes,
      n2: trigger.heapUsedBytes,
      n3: heapAfterStopBytes,
      n4: stopMs,
      fields: { top: fitToFieldsCap(sites) },
    });
  } catch (err) {
    diag.warn(`heap sample failed (${trigger.label}): ${String(err)}`);
  } finally {
    try {
      // Disconnecting also stops V8's sampler if the stop never ran (a failed run).
      session?.disconnect();
    } catch {
      // Already closed: nothing left to release.
    }
    heapSampleState.inFlight = false;
  }
}

/** The session, or null (logged once, then off for good) when the runtime has no inspector. */
function openHeapSampleSession(
  openSession: () => DiagnosticHeapSampleSession | null,
  label: string,
): DiagnosticHeapSampleSession | null {
  let reason = "this runtime has no node:inspector Session";
  try {
    const session = openSession();
    if (session !== null) {
      return session;
    }
  } catch (err) {
    reason = String(err);
  }
  heapSampleState.unavailable = true;
  diag.info(`heap sample off (${label}): ${reason}; this process records no allocation sites`);
  return null;
}

/**
 * A connected same-thread session, or null when this runtime has no node:inspector Session.
 * Loaded through process.getBuiltinModule (the logger.ts and subsystem.ts precedent), never a
 * static import: a node built without the inspector throws ERR_INSPECTOR_NOT_AVAILABLE as the
 * module loads, which would take this module and everything importing it down.
 */
function openInspectorSession(): DiagnosticHeapSampleSession | null {
  const getBuiltinModule = (
    process as NodeJS.Process & { getBuiltinModule?: (id: string) => unknown }
  ).getBuiltinModule;
  if (typeof getBuiltinModule !== "function") {
    return null;
  }
  const inspector: unknown = getBuiltinModule("node:inspector/promises");
  const SessionCtor = (inspector as { Session?: unknown } | undefined)?.Session;
  if (typeof SessionCtor !== "function") {
    return null;
  }
  const session = new (SessionCtor as new () => InspectorSession)();
  session.connect();
  return session;
}

/** The CDP boundary: HeapProfiler.stopSampling answers { profile: { head, samples } }. */
function readSamplingProfile(result: unknown): { head: HeapSamplingProfileNode } {
  const head = (result as { profile?: { head?: unknown } } | null | undefined)?.profile?.head;
  if (typeof head !== "object" || head === null) {
    throw new Error("HeapProfiler.stopSampling answered without a profile");
  }
  return { head: head as HeapSamplingProfileNode };
}

/**
 * A sampling profile's allocation sites by self size, largest first, and the sampled total. A
 * frame with no app url of its own (a builtin, a `node:` internal) is tagged with the nearest app
 * frame above it, so JSON.parse in a store loader reads `parse (native) via store-<hash>.js:41`
 * and not a bare `(native)`. The same function at the same site sums across call paths.
 */
export function summarizeHeapSamplingProfile(
  profile: { head: HeapSamplingProfileNode },
  top = HEAP_SAMPLE_TOP_SITES,
): { totalBytes: number; sites: DiagnosticHeapSampleSite[] } {
  const bySite = new Map<string, DiagnosticHeapSampleSite>();
  let totalBytes = 0;
  const pending: Array<{ node: HeapSamplingProfileNode; via: string | undefined }> = [
    { node: profile.head, via: undefined },
  ];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    const { node, via } = item;
    const frame = node.callFrame;
    const own = heapSampleSite(frame);
    const isApp = frame.url !== "" && !frame.url.startsWith("node:");
    if (node.selfSize > 0) {
      totalBytes += node.selfSize;
      const fn = (frame.functionName || "(anonymous)").slice(0, HEAP_SAMPLE_TEXT_MAX_CHARS);
      const site = isApp || via === undefined ? own : `${own} via ${via}`;
      const key = `${fn}\n${site}`;
      const entry = bySite.get(key);
      if (entry) {
        entry.bytes += node.selfSize;
      } else {
        bySite.set(key, { fn, site, bytes: node.selfSize });
      }
    }
    for (const child of node.children ?? []) {
      pending.push({ node: child, via: isApp ? own : via });
    }
  }
  const sites = [...bySite.values()].toSorted((a, b) => b.bytes - a.bytes).slice(0, top);
  return { totalBytes, sites };
}

/**
 * A frame's file:line with no host path in it (logging.md L4): the package path after the last
 * node_modules/, the build path after the last dist/, else the file name; `node:` urls stay as
 * they are. The line is 1-based. A frame with no url (a builtin, V8's own pseudo frames) is
 * `(native)`.
 */
function heapSampleSite(frame: HeapSamplingProfileNode["callFrame"]): string {
  if (frame.url === "") {
    return "(native)";
  }
  const url = frame.url.replaceAll("\\", "/");
  const modules = url.lastIndexOf("/node_modules/");
  const dist = url.lastIndexOf("/dist/");
  const file = url.startsWith("node:")
    ? url
    : modules >= 0
      ? url.slice(modules + "/node_modules/".length)
      : dist >= 0
        ? url.slice(dist + "/dist/".length)
        : url.slice(url.lastIndexOf("/") + 1);
  const site = frame.lineNumber >= 0 ? `${file}:${frame.lineNumber + 1}` : file;
  return site.length > HEAP_SAMPLE_TEXT_MAX_CHARS ? site.slice(-HEAP_SAMPLE_TEXT_MAX_CHARS) : site;
}

/** The leading sites that fit the writer's fields cap, so `top` is never dropped whole. */
function fitToFieldsCap(sites: readonly DiagnosticHeapSampleSite[]): DiagnosticHeapSampleSite[] {
  const top = [...sites];
  while (top.length > 0 && JSON.stringify({ top }).length > MAX_FIELDS_JSON_CHARS) {
    top.pop();
  }
  return top;
}

function formatMb(bytes: number): string {
  return `${(bytes / MB).toFixed(1)}MB`;
}
