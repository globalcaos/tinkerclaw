/**
 * FORK 2026-11-28: which named piece of work holds the gateway's main thread.
 *
 * Every gateway RPC and every plugin hook handler is marked here at its dispatch point: its
 * synchronous part is timed (kept only when it ran at least `slowSyncFloorMs`), and it counts
 * as in flight until its promise settles. A stall watchdog (the tinkerclaw-diag plugin) reads
 * this after a stall to name what held the loop. Cost per call: two `performance.now()` reads
 * and one Map set/delete.
 *
 * Published on `globalThis` under `Symbol.for("openclaw.mainThreadScopes")` so a plugin can read
 * it without importing core. The shape is `MainThreadScopeState` below; readers must treat it as
 * read-only.
 */
import { performance } from "node:perf_hooks";

// FORK 2026-12-21: "http" (a plugin route) and "stage" (a synchronous turn stage) joined; both froze the loop unnamed.
export type MainThreadScopeKind = "rpc" | "hook" | "timer" | "event" | "http" | "stage";

export type MainThreadScope = {
  id: number;
  kind: MainThreadScopeKind;
  name: string;
  /** `performance.now()` when it started. */
  startedAt: number;
};

export type SlowSyncSection = {
  kind: MainThreadScopeKind;
  name: string;
  /** `performance.now()` when its synchronous part started. */
  startedAt: number;
  durationMs: number;
};

export type MainThreadScopeState = {
  inFlight: Map<number, MainThreadScope>;
  /** Newest last; at most `SLOW_SYNC_KEEP` entries. */
  slowSync: SlowSyncSection[];
  slowSyncFloorMs: number;
  nextId: number;
};

export const MAIN_THREAD_SCOPES_KEY = Symbol.for("openclaw.mainThreadScopes");
const SLOW_SYNC_KEEP = 64;
const DEFAULT_SLOW_SYNC_FLOOR_MS = 50;

export function mainThreadScopeState(): MainThreadScopeState {
  const g = globalThis as Record<symbol, MainThreadScopeState | undefined>;
  let s = g[MAIN_THREAD_SCOPES_KEY];
  if (!s) {
    s = {
      inFlight: new Map(),
      slowSync: [],
      slowSyncFloorMs: DEFAULT_SLOW_SYNC_FLOOR_MS,
      nextId: 1,
    };
    g[MAIN_THREAD_SCOPES_KEY] = s;
  }
  return s;
}

export function beginMainThreadScope(kind: MainThreadScopeKind, name: string): MainThreadScope {
  const s = mainThreadScopeState();
  const scope: MainThreadScope = { id: s.nextId++, kind, name, startedAt: performance.now() };
  s.inFlight.set(scope.id, scope);
  return scope;
}

export function endMainThreadScope(scope: MainThreadScope): void {
  mainThreadScopeState().inFlight.delete(scope.id);
}

/** Runs `fn` (the synchronous part of a dispatch) and keeps its duration when it was slow. */
export function runSyncSection<T>(kind: MainThreadScopeKind, name: string, fn: () => T): T {
  const startedAt = performance.now();
  try {
    return fn();
  } finally {
    const durationMs = performance.now() - startedAt;
    const s = mainThreadScopeState();
    if (durationMs >= s.slowSyncFloorMs) {
      s.slowSync.push({ kind, name, startedAt, durationMs });
      if (s.slowSync.length > SLOW_SYNC_KEEP) {
        s.slowSync.splice(0, s.slowSync.length - SLOW_SYNC_KEEP);
      }
    }
  }
}

/** Test seam. */
export function resetMainThreadScopesForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[MAIN_THREAD_SCOPES_KEY];
}

/**
 * FORK 2026-11-28 — `fn` as a callback whose synchronous part is timed like an RPC's (a timer, an
 * event handler), and which counts as in flight until a promise it returns settles. For the
 * gateway's own intervals, its broadcast and its chat event handler, so a stall in them is named
 * instead of reading "outside RPC/hook".
 */
export function markMainThreadCallback<A extends unknown[], R>(
  kind: MainThreadScopeKind,
  name: string,
  fn: (...args: A) => R,
): (...args: A) => R {
  return (...args: A): R => {
    const result = runSyncSection(kind, name, () => fn(...args));
    if (result && typeof (result as { then?: unknown }).then === "function") {
      const scope = beginMainThreadScope(kind, name);
      void (result as unknown as Promise<unknown>).then(
        () => endMainThreadScope(scope),
        () => endMainThreadScope(scope),
      );
    }
    return result;
  };
}
