/**
 * FORK 2026-11-29: diag.caches -- every long-lived cache that registered with the core's cache
 * accounting (src/infra/cache-accounting.ts), with its entry count, bytes and limit.
 *
 * The core publishes the table on `globalThis` under `Symbol.for("openclaw.cacheAccounting")`;
 * this plugin reads it there instead of importing core. Each reporter counts what its cache
 * already tracks, so the call is cheap; a reporter that throws gives a row with `error`.
 */

const CACHE_ACCOUNTING_KEY = Symbol.for("openclaw.cacheAccounting");

export type CacheRow = {
  name: string;
  entries: number;
  bytes: number;
  limitBytes: number | null;
  limitEntries?: number | null;
  bytesBasis?: string;
  hits?: number;
  misses?: number;
  evictions?: number;
  note?: string;
  error?: string;
};

export type CachesReport = {
  caches: CacheRow[];
  total_bytes: number;
  memory: NodeJS.MemoryUsage;
};

type Reporter = () => Omit<CacheRow, "name">;

function registeredReporters(): Map<string, Reporter> {
  const state = (globalThis as Record<symbol, { reporters?: unknown } | undefined>)[
    CACHE_ACCOUNTING_KEY
  ];
  return state?.reporters instanceof Map ? (state.reporters as Map<string, Reporter>) : new Map();
}

export function cachesReport(
  reporters: Map<string, Reporter> = registeredReporters(),
): CachesReport {
  const caches: CacheRow[] = [];
  for (const [name, report] of reporters) {
    try {
      caches.push({ name, ...report() });
    } catch (err) {
      caches.push({
        name,
        entries: 0,
        bytes: 0,
        limitBytes: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  caches.sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    caches,
    total_bytes: caches.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0),
    memory: process.memoryUsage(),
  };
}
