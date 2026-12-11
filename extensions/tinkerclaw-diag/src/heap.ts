/**
 * FORK 2026-11-28: memory numbers of this process. Numbers only: no heap
 * snapshot, which on a gateway holding several GB could take the process down.
 *
 * FORK 2026-12-09: also every worker thread's heap (each is its own V8 isolate, invisible to
 * process.memoryUsage()) and the last 10-minute memory breakdown, both read from the core through
 * globalThis like diag.caches does: the worker registry (src/infra/worker-registry.ts) and the
 * breakdown (src/logging/diagnostic-memory.ts). Owner principle P9: memory no owner claims is
 * reported, never assumed zero.
 */
import v8 from "node:v8";
import type { Worker } from "node:worker_threads";

const WORKER_REGISTRY_KEY = Symbol.for("openclaw.workerRegistry");
const MEMORY_BREAKDOWN_KEY = Symbol.for("openclaw.memoryBreakdown");
/** A worker that does not answer in this time is listed with an error instead of stalling the RPC. */
const WORKER_HEAP_TIMEOUT_MS = 2_000;

export type WorkerHeap = {
  name: string;
  thread_id: number;
  heap?: v8.HeapInfo;
  error?: string;
};

export type HeapReport = {
  uptime_s: number;
  heap: v8.HeapInfo;
  heap_spaces: v8.HeapSpaceInfo[];
  memory: NodeJS.MemoryUsage;
  resource: NodeJS.ResourceUsage;
  /** From process.getActiveResourcesInfo(): live handles, requests and timers, by type. */
  active_handles: Record<string, number>;
  /** Every worker the core's registry knows, with its own V8 heap numbers. */
  workers: WorkerHeap[];
  /** The last gw.memory.breakdown the core computed, or null before the first one. */
  breakdown: unknown;
};

export function countByType(types: readonly string[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const t of types) {
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return Object.fromEntries(
    [...counts].toSorted((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  );
}

type RegistryState = { workers?: Map<Worker, { name: string; threadId: number }> };

export async function workerHeaps(
  timeoutMs: number = WORKER_HEAP_TIMEOUT_MS,
): Promise<WorkerHeap[]> {
  const state = (globalThis as Record<symbol, RegistryState | undefined>)[WORKER_REGISTRY_KEY];
  const workers = state?.workers instanceof Map ? [...state.workers] : [];
  return Promise.all(
    workers.map(async ([worker, entry]) => {
      const row: WorkerHeap = { name: entry.name, thread_id: entry.threadId };
      let timer: NodeJS.Timeout | undefined;
      try {
        const heap = await Promise.race([
          worker.getHeapStatistics(),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs);
            timer.unref?.();
          }),
        ]);
        if (heap === null) {
          row.error = `no answer in ${timeoutMs} ms`;
        } else {
          row.heap = heap;
        }
      } catch (err) {
        row.error = err instanceof Error ? err.message : String(err);
      } finally {
        clearTimeout(timer);
      }
      return row;
    }),
  );
}

export async function heapReport(): Promise<HeapReport> {
  return {
    uptime_s: Math.round(process.uptime()),
    heap: v8.getHeapStatistics(),
    heap_spaces: v8.getHeapSpaceStatistics(),
    memory: process.memoryUsage(),
    resource: process.resourceUsage(),
    active_handles: countByType(process.getActiveResourcesInfo()),
    workers: await workerHeaps(),
    breakdown: (globalThis as Record<symbol, unknown>)[MEMORY_BREAKDOWN_KEY] ?? null,
  };
}
