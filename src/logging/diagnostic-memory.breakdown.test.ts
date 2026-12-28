/**
 * The 10-minute memory breakdown (diagnostic-memory.ts, FORK 2026-12-09): the parts add up to the
 * RSS, what no owner claims is reported (P9), the cadence holds, and only opt-in growth
 * profiling starts a retained heap sample. Rows are captured at the emit.ts module boundary, like the heap-sample
 * test. Readers come in through the `breakdown` seam, so the numbers are exact.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CacheReportRow } from "../infra/cache-accounting.js";
import { resetDiagnosticEventsForTest } from "../infra/diagnostic-events.js";
import type { WorkerHeapRow } from "../infra/worker-registry.js";
import {
  computeMemoryBreakdown,
  emitDiagnosticMemorySample,
  formatMemoryBreakdown,
  HEAP_GROWTH_SAMPLE_FRACTION,
  HEAP_SAMPLE_WINDOW_MS,
  MEMORY_BREAKDOWN_INTERVAL_MS,
  MEMORY_BREAKDOWN_KEY,
  resetDiagnosticMemoryForTest,
  type DiagnosticHeapSampleSession,
  type MemoryBreakdownOptions,
} from "./diagnostic-memory.js";
import { diagnosticLogger } from "./diagnostic-runtime.js";

type Row = { name: string; record: Record<string, unknown> };

const { rows } = vi.hoisted(() => ({ rows: [] as Row[] }));

vi.mock("../infra/events/emit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/events/emit.js")>()),
  emitEvent: (name: string, record: Record<string, unknown> = {}) => {
    rows.push({ name, record });
  },
}));

const MB = 1024 * 1024;
const kB = (bytes: number) => `${bytes / 1024} kB`;

/** RSS 3,000 MB = anon 2,800 + file 190 + shmem 10, as /proc/self/status writes it. */
const PROC_STATUS = [
  "Name:\tnode",
  `VmRSS:\t${kB(3000 * MB)}`,
  `RssAnon:\t${kB(2800 * MB)}`,
  `RssFile:\t${kB(190 * MB)}`,
  `RssShmem:\t${kB(10 * MB)}`,
  "Threads:\t29",
].join("\n");

function worker(
  name: string,
  physicalMb: number,
  extra: Partial<WorkerHeapRow> = {},
): WorkerHeapRow {
  return {
    name,
    threadId: 1,
    physicalBytes: physicalMb * MB,
    usedBytes: physicalMb * MB - (physicalMb * MB) / 10,
    limitBytes: 8240 * MB,
    externalBytes: 5 * MB,
    mallocedBytes: MB,
    ...extra,
  };
}

function cache(name: string, bytes: number, space?: "heap" | "native"): CacheReportRow {
  return { name, entries: 1, bytes, limitBytes: null, ...(space ? { space } : {}) };
}

const WORKERS = [worker("events-writer", 20), worker("engram-fts", 1000)];
const CACHES = [
  cache("a", 300 * MB),
  cache("b", 100 * MB, "heap"),
  cache("onnx", 92 * MB, "native"),
];
const HEAP = {
  total_physical_size: 1400 * MB,
  heap_size_limit: 8240 * MB,
  malloced_memory: 8 * MB,
};

function memoryUsage(heapUsedMb: number): NodeJS.MemoryUsage {
  return {
    rss: 3000 * MB,
    heapTotal: 1450 * MB,
    heapUsed: heapUsedMb * MB,
    external: 180 * MB,
    arrayBuffers: 150 * MB,
  };
}

function seam(overrides: MemoryBreakdownOptions = {}): MemoryBreakdownOptions {
  return {
    readWorkers: async () => WORKERS,
    readProcStatus: () => PROC_STATUS,
    readHeap: () => HEAP,
    readCaches: () => CACHES,
    ...overrides,
  };
}

function breakdownRows(): Row[] {
  return rows.filter((row) => row.name === "gw.memory.breakdown");
}

function heapSampleRows(): Row[] {
  return rows.filter((row) => row.name === "gw.memory.heap_sample");
}

/** No threshold is crossed, so the breakdown is the only thing a tick can start. */
const QUIET = 10_000 * MB;

function tick(
  now: number,
  heapUsedMb: number,
  options: Parameters<typeof emitDiagnosticMemorySample>[0] = {},
) {
  emitDiagnosticMemorySample({
    now,
    emitSample: false,
    memoryUsage: memoryUsage(heapUsedMb),
    thresholds: {
      rssCriticalBytes: QUIET,
      rssWarningBytes: QUIET,
      heapUsedCriticalBytes: QUIET,
      heapUsedWarningBytes: QUIET,
    },
    breakdown: seam(),
    ...options,
  });
}

function fakeSession() {
  const methods: string[] = [];
  const session: DiagnosticHeapSampleSession = {
    post: async (method) => {
      methods.push(method);
      return method === "HeapProfiler.stopSampling"
        ? {
            profile: {
              head: {
                callFrame: { functionName: "(root)", url: "", lineNumber: -1 },
                selfSize: MB,
              },
            },
          }
        : {};
    },
    disconnect: () => {},
  };
  return { session, methods };
}

describe("memory breakdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    rows.length = 0;
    resetDiagnosticEventsForTest();
    resetDiagnosticMemoryForTest();
    vi.spyOn(diagnosticLogger, "info").mockImplementation(() => {});
    vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetDiagnosticEventsForTest();
    resetDiagnosticMemoryForTest();
  });

  it("splits the RSS into parts that add up, and names what no owner claims", () => {
    const b = computeMemoryBreakdown({
      tsMs: 1,
      memory: {
        rssBytes: 3000 * MB,
        heapTotalBytes: 1450 * MB,
        heapUsedBytes: 1300 * MB,
        externalBytes: 180 * MB,
        arrayBuffersBytes: 150 * MB,
      },
      heap: HEAP,
      procStatus: PROC_STATUS,
      workers: WORKERS,
      caches: CACHES,
    });
    expect(b.rssFileBytes).toBe(190 * MB);
    expect(b.rssShmemBytes).toBe(10 * MB);
    expect(b.workersHeapBytes).toBe(1020 * MB);
    expect(b.workers.map((w) => w.name)).toEqual(["engram-fts", "events-writer"]);
    // Heap caches (no space, or "heap") against the main heap; native rows against the RSS.
    expect(b.cachesHeapBytes).toBe(400 * MB);
    expect(b.cachesNativeBytes).toBe(92 * MB);
    expect(b.heapUnownedBytes).toBe(900 * MB);
    // external 180 + v8 malloc 8 + workers (5 + 1) x 2 + native caches 92.
    expect(b.nativeKnownBytes).toBe(292 * MB);
    expect(b.mallocEstimateBytes).toBe((2800 - 1400 - 1020) * MB);
    expect(b.unattributedBytes).toBe((3000 - 190 - 10 - 1400 - 1020 - 292) * MB);
    const parts =
      b.rssFileBytes! +
      b.rssShmemBytes! +
      b.heapPhysicalBytes +
      b.workersHeapBytes +
      b.nativeKnownBytes +
      b.unattributedBytes!;
    expect(parts).toBe(b.rssBytes);

    const line = formatMemoryBreakdown(b);
    expect(line).not.toContain("\n");
    expect(line).toContain("UNOWNED 900");
    expect(line).toContain("engram-fts 1000/8240");
    expect(line).toContain("UNATTRIBUTED=88MB (3% of rss)");
  });

  it("CONTROL: with no /proc/self/status the remainder is unknown, never zero", () => {
    const b = computeMemoryBreakdown({
      tsMs: 1,
      memory: {
        rssBytes: 3000 * MB,
        heapTotalBytes: 1450 * MB,
        heapUsedBytes: 1300 * MB,
        externalBytes: 0,
        arrayBuffersBytes: 0,
      },
      heap: HEAP,
      procStatus: null,
      workers: [],
      caches: [],
    });
    expect(b.unattributedBytes).toBeNull();
    expect(b.mallocEstimateBytes).toBeNull();
    expect(formatMemoryBreakdown(b)).toContain("UNATTRIBUTED=unknown");
  });

  it("writes one row and one line per 10 minutes from the heartbeat, and none with breakdown: false", async () => {
    tick(1_000, 1300);
    await vi.advanceTimersByTimeAsync(0);
    tick(1_000 + MEMORY_BREAKDOWN_INTERVAL_MS - 1, 1300);
    await vi.advanceTimersByTimeAsync(0);
    expect(breakdownRows()).toHaveLength(1);

    tick(1_000 + MEMORY_BREAKDOWN_INTERVAL_MS, 1300);
    await vi.advanceTimersByTimeAsync(0);
    expect(breakdownRows()).toHaveLength(2);

    tick(1_000 + 3 * MEMORY_BREAKDOWN_INTERVAL_MS, 1300, { breakdown: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(breakdownRows()).toHaveLength(2);

    const { record } = breakdownRows()[0];
    expect(record).toMatchObject({ tsMs: 1_000, n1: 3000 * MB, n2: 1300 * MB, n3: 1020 * MB });
    expect(record.n4).toBe((3000 - 190 - 10 - 1400 - 1020 - 292) * MB);
    const fields = record.fields as Record<string, unknown>;
    expect(fields.heap_unowned).toBe(900 * MB);
    expect(fields.caches_native).toBe(92 * MB);
    expect(fields.workers).toEqual([
      { name: "engram-fts", heap: 1000 * MB, used: 900 * MB, limit: 8240 * MB },
      { name: "events-writer", heap: 20 * MB, used: 18 * MB, limit: 8240 * MB },
    ]);
    const lines = vi
      .mocked(diagnosticLogger.info)
      .mock.calls.map(([message]) => message)
      .filter((line) => line.startsWith("memory breakdown:"));
    expect(lines).toHaveLength(2);
    expect((globalThis as Record<symbol, unknown>)[MEMORY_BREAKDOWN_KEY]).toMatchObject({
      tsMs: 1_000 + MEMORY_BREAKDOWN_INTERVAL_MS,
    });
  });

  it("a worker that does not answer is a row with its error, and the breakdown still lands", async () => {
    tick(1_000, 1300, {
      breakdown: seam({
        readWorkers: async () => [worker("stuck", 0, { error: "no answer in 2000 ms" })],
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(breakdownRows()).toHaveLength(1);
    const fields = breakdownRows()[0].record.fields as { workers: Array<Record<string, unknown>> };
    expect(fields.workers[0]).toMatchObject({ name: "stuck", error: "no answer in 2000 ms" });
    expect(vi.mocked(diagnosticLogger.warn)).not.toHaveBeenCalled();
  });

  it("records unowned growth without starting a profiler by default", async () => {
    const openSession = vi.fn(() => fakeSession().session);
    tick(1_000, 1300, { heapSample: { openSession } });
    await vi.advanceTimersByTimeAsync(0);
    tick(1_000 + MEMORY_BREAKDOWN_INTERVAL_MS, 1500, { heapSample: { openSession } });
    await vi.advanceTimersByTimeAsync(0);
    expect(breakdownRows()).toHaveLength(2);
    expect(openSession).not.toHaveBeenCalled();
  });

  it("unowned heap growth past the fraction starts an opted-in sample, labelled growth", async () => {
    const fake = fakeSession();
    const openSession = vi.fn(() => fake.session);
    const grownMb = 1300 + Math.ceil(1300 * HEAP_GROWTH_SAMPLE_FRACTION) + 1;

    tick(1_000, 1300, { heapSample: { enabled: true, openSession } });
    await vi.advanceTimersByTimeAsync(0);
    tick(1_000 + MEMORY_BREAKDOWN_INTERVAL_MS, grownMb, {
      heapSample: { enabled: true, openSession },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(openSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HEAP_SAMPLE_WINDOW_MS);

    expect(heapSampleRows()).toHaveLength(1);
    expect(heapSampleRows()[0].record).toMatchObject({ label: "growth:heap_unowned" });
  });

  it("CONTROL: growth under the fraction starts no sample", async () => {
    const openSession = vi.fn(() => fakeSession().session);
    const grownMb = 1300 + Math.floor(1300 * HEAP_GROWTH_SAMPLE_FRACTION) - 1;

    tick(1_000, 1300, { heapSample: { enabled: true, openSession } });
    await vi.advanceTimersByTimeAsync(0);
    tick(1_000 + MEMORY_BREAKDOWN_INTERVAL_MS, grownMb, {
      heapSample: { enabled: true, openSession },
    });
    await vi.advanceTimersByTimeAsync(HEAP_SAMPLE_WINDOW_MS);

    expect(openSession).not.toHaveBeenCalled();
    expect(heapSampleRows()).toEqual([]);
  });
});
