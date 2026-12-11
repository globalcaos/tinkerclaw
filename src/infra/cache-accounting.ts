/**
 * FORK 2026-11-29: what each long-lived cache in the gateway holds, in one table.
 *
 * FORK 2026-12-09: every 10 minutes the memory breakdown sums these rows against the RSS; heap
 * bytes no row claims are reported as UNOWNED, never assumed zero (owner principle P9). A new
 * long-lived cache registers here in the same change that adds it.
 *
 * A cache registers a name and a function that reports its size on demand. Nothing is measured
 * until someone asks (the tinkerclaw-diag plugin's `diag.caches`), so registering costs one Map
 * entry. A report must be cheap: count what the cache already tracks (entries, the file bytes it
 * parsed), never walk the objects it holds.
 *
 * Published on `globalThis` under `Symbol.for("openclaw.cacheAccounting")` so a plugin can read
 * it without importing core, and so two copies of this module in one process (bundled chunks)
 * share one table. The shape is `CacheAccountingState`; readers treat it as read-only.
 */

export type CacheReport = {
  entries: number;
  /** What the cache holds, in bytes, on the basis `bytesBasis` names. */
  bytes: number;
  /** Byte limit enforced by the cache; null when it has none. */
  limitBytes: number | null;
  /** Entry limit enforced by the cache; null when it has none. */
  limitEntries?: number | null;
  /**
   * How `bytes` was counted. "file": the size of the files parsed into it (the parsed objects
   * take a multiple of that on the heap); "utf8": the UTF-8 length of what it holds; "estimate":
   * a fixed per-entry estimate.
   */
  bytesBasis?: "file" | "utf8" | "estimate";
  /**
   * FORK 2026-12-09: where the bytes live. "heap" (the default): the main thread's V8 heap.
   * "native": outside every V8 heap (an addon's arena, a model loaded by a native runtime). The
   * memory breakdown (src/logging/diagnostic-memory.ts) subtracts each from its own pool, so
   * what no row claims shows up as unowned heap or as unattributed RSS (owner principle P9).
   */
  space?: "heap" | "native";
  hits?: number;
  misses?: number;
  evictions?: number;
  note?: string;
};

export type CacheReportRow = CacheReport & { name: string; error?: string };

export type CacheAccountingState = {
  reporters: Map<string, () => CacheReport>;
};

export const CACHE_ACCOUNTING_KEY = Symbol.for("openclaw.cacheAccounting");

export function cacheAccountingState(): CacheAccountingState {
  const g = globalThis as Record<symbol, CacheAccountingState | undefined>;
  let s = g[CACHE_ACCOUNTING_KEY];
  if (!s) {
    s = { reporters: new Map() };
    g[CACHE_ACCOUNTING_KEY] = s;
  }
  return s;
}

/**
 * Register (or replace) the reporter for `name`. Returns a function that removes it, only if it
 * is still this reporter.
 */
export function registerCache(name: string, report: () => CacheReport): () => void {
  const { reporters } = cacheAccountingState();
  reporters.set(name, report);
  return () => {
    if (reporters.get(name) === report) {
      reporters.delete(name);
    }
  };
}

/** Every registered cache, sorted by name. A reporter that throws gives a row with `error`. */
export function listCaches(): CacheReportRow[] {
  return readCacheReports(cacheAccountingState());
}

/** Shared by `listCaches` and the diag plugin, which reads the state from `globalThis`. */
export function readCacheReports(state: CacheAccountingState): CacheReportRow[] {
  const rows: CacheReportRow[] = [];
  for (const [name, report] of state.reporters) {
    try {
      rows.push({ name, ...report() });
    } catch (err) {
      rows.push({
        name,
        entries: 0,
        bytes: 0,
        limitBytes: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return rows.toSorted((a, b) => a.name.localeCompare(b.name));
}
