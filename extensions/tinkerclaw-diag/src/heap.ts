/**
 * FORK 2026-11-28: memory numbers of this process. Numbers only: no heap
 * snapshot, which on a gateway holding several GB could take the process down.
 */
import v8 from "node:v8";

export type HeapReport = {
  uptime_s: number;
  heap: v8.HeapInfo;
  heap_spaces: v8.HeapSpaceInfo[];
  memory: NodeJS.MemoryUsage;
  resource: NodeJS.ResourceUsage;
  /** From process.getActiveResourcesInfo(): live handles, requests and timers, by type. */
  active_handles: Record<string, number>;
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

export function heapReport(): HeapReport {
  return {
    uptime_s: Math.round(process.uptime()),
    heap: v8.getHeapStatistics(),
    heap_spaces: v8.getHeapSpaceStatistics(),
    memory: process.memoryUsage(),
    resource: process.resourceUsage(),
    active_handles: countByType(process.getActiveResourcesInfo()),
  };
}
