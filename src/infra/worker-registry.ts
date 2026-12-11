/**
 * FORK 2026-12-09: every worker thread of the gateway, so its heap is counted (P9: unattributed
 * memory is an error, never an assumed zero).
 *
 * WHY. On 2026-12-09 the gateway's RSS was 3.3 GB and about 1 GB of it was the engram FTS
 * worker's heap, which `process.memoryUsage()` and `diag.heap` cannot see: each worker is its own
 * V8 isolate. The memory breakdown (src/logging/diagnostic-memory.ts) asks each worker here for
 * its heap through `worker.getHeapStatistics()` (node >= 22.16).
 *
 * HOW. node's `worker_threads` diagnostics channel publishes `{ worker }` from inside the Worker
 * constructor, so subscribing at import sees every worker created afterwards with no call at its
 * site. Its name is the first app frame of the creating stack (`fts-worker-client.ts:209`, no
 * host path). `registerWorker(name, worker)` gives a clearer name and also tracks a worker
 * created before this module loaded. A worker leaves the table when it exits.
 *
 * Published on `globalThis` under `Symbol.for("openclaw.workerRegistry")`, like the cache
 * accounting table, so two copies of this module (bundled chunks) share one table and a plugin
 * can register its worker without importing core.
 */
import diagnosticsChannel from "node:diagnostics_channel";
import type { HeapInfo } from "node:v8";
import v8 from "node:v8";
import type { Worker } from "node:worker_threads";

export type WorkerEntry = { name: string; threadId: number; startedAtMs: number };

export type WorkerRegistryState = {
  workers: Map<Worker, WorkerEntry>;
  /** Name (or rename) a worker; also tracks it if the channel missed it. */
  register: (name: string, worker: Worker) => void;
  /** Whether the `worker_threads` diagnostics channel is subscribed in this process. */
  channel: boolean;
};

/** One worker's heap, or why it could not be read. Bytes are V8's own counters. */
export type WorkerHeapRow = {
  name: string;
  threadId: number;
  /** total_physical_size: heap pages resident in RAM. */
  physicalBytes: number;
  usedBytes: number;
  /** heap_size_limit: the worker's real cap (a global --max-old-space-size overrides resourceLimits). */
  limitBytes: number;
  externalBytes: number;
  mallocedBytes: number;
  error?: string;
};

export const WORKER_REGISTRY_KEY = Symbol.for("openclaw.workerRegistry");

/**
 * A worker that does not answer within this time is reported with an error and zero bytes, so
 * its heap lands in the breakdown's unattributed remainder instead of stalling the breakdown. The
 * call is served by an interrupt on the worker's isolate, so a worker busy in a long synchronous
 * parse still answers at its next stack check; two seconds is far above that.
 */
export const WORKER_HEAP_TIMEOUT_MS = 2_000;

const WORKER_CHANNEL = "worker_threads";

function track(state: WorkerRegistryState, worker: Worker, name: string): void {
  const known = state.workers.get(worker);
  if (known) {
    known.name = name;
    return;
  }
  state.workers.set(worker, { name, threadId: worker.threadId, startedAtMs: Date.now() });
  worker.once("exit", () => {
    state.workers.delete(worker);
  });
}

export function workerRegistryState(): WorkerRegistryState {
  const g = globalThis as Record<symbol, WorkerRegistryState | undefined>;
  let state = g[WORKER_REGISTRY_KEY];
  if (!state) {
    const created: WorkerRegistryState = {
      workers: new Map(),
      register: (name, worker) => track(created, worker, name),
      channel: false,
    };
    g[WORKER_REGISTRY_KEY] = created;
    state = created;
  }
  return state;
}

/** Give a worker a stable name in the breakdown (and track it if the channel missed it). */
export function registerWorker(name: string, worker: Worker): void {
  workerRegistryState().register(name, worker);
}

/**
 * The creating code's file:line from a stack taken inside the Worker constructor: the first app
 * frame below `new Worker` (in a bundle this module's own frame sits in some shared chunk, so it is
 * skipped by position, not by name). Host paths are cut the way the heap sampler cuts them (after
 * the last node_modules/ or dist/, else the file name).
 */
export function workerNameFromStack(stack: string | undefined, threadId: number): string {
  const frames = (stack ?? "").split("\n").slice(1);
  const ctor = frames.findIndex((line) => /\bnew Worker\b|\(node:internal\/worker:/.test(line));
  // No constructor frame (an unusual runtime): drop the subscriber's own frame and go on.
  for (const line of frames.slice(ctor >= 0 ? ctor + 1 : 1)) {
    const match = /\(?((?:file:\/\/)?[^()\s]+):(\d+):\d+\)?\s*$/.exec(line.trim());
    if (!match) {
      continue;
    }
    const url = match[1].replaceAll("\\", "/");
    if (url.startsWith("node:") || /worker-registry\.[cm]?[jt]s$/.test(url)) {
      continue;
    }
    const modules = url.lastIndexOf("/node_modules/");
    const dist = url.lastIndexOf("/dist/");
    const file =
      modules >= 0
        ? url.slice(modules + "/node_modules/".length)
        : dist >= 0
          ? url.slice(dist + "/dist/".length)
          : url.slice(url.lastIndexOf("/") + 1);
    return `${file}:${match[2]}`;
  }
  return `worker#${threadId}`;
}

/** Subscribe once per process; later copies of this module find the flag set. */
function watchWorkerCreation(): void {
  const state = workerRegistryState();
  if (state.channel) {
    return;
  }
  try {
    diagnosticsChannel.subscribe(WORKER_CHANNEL, (message) => {
      const worker = (message as { worker?: Worker } | undefined)?.worker;
      if (worker && !state.workers.has(worker)) {
        track(state, worker, workerNameFromStack(new Error().stack, worker.threadId));
      }
    });
    state.channel = true;
  } catch {
    // A runtime with no such channel: only registerWorker() calls are seen.
  }
}

watchWorkerCreation();

/** Every live worker's heap, largest first. Never throws; a worker that fails gets `error`. */
export async function readWorkerHeaps(
  timeoutMs: number = WORKER_HEAP_TIMEOUT_MS,
): Promise<WorkerHeapRow[]> {
  const entries = [...workerRegistryState().workers];
  const rows = await Promise.all(
    entries.map(async ([worker, entry]): Promise<WorkerHeapRow> => {
      const empty = {
        name: entry.name,
        threadId: entry.threadId,
        physicalBytes: 0,
        usedBytes: 0,
        limitBytes: 0,
        externalBytes: 0,
        mallocedBytes: 0,
      };
      let timer: NodeJS.Timeout | undefined;
      try {
        if (typeof worker.getHeapStatistics !== "function") {
          return { ...empty, error: "this node has no worker.getHeapStatistics" };
        }
        const stats = await Promise.race([
          worker.getHeapStatistics(),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs);
            timer.unref?.();
          }),
        ]);
        if (stats === null) {
          return { ...empty, error: `no answer in ${timeoutMs} ms` };
        }
        return { ...empty, ...heapRowBytes(stats) };
      } catch (err) {
        return { ...empty, error: err instanceof Error ? err.message : String(err) };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return rows.toSorted((a, b) => b.physicalBytes - a.physicalBytes);
}

function heapRowBytes(stats: HeapInfo) {
  return {
    physicalBytes: stats.total_physical_size,
    usedBytes: stats.used_heap_size,
    limitBytes: stats.heap_size_limit,
    externalBytes: stats.external_memory,
    mallocedBytes: stats.malloced_memory,
  };
}

/**
 * Let Worker resourceLimits bind under a process-wide `--max-old-space-size`.
 *
 * Measured on node 22.23 (2026-12-09): with `--max-old-space-size=8192` in NODE_OPTIONS or on the
 * command line, a worker created with `resourceLimits.maxOldGenerationSizeMb: 64` reported a
 * heap_size_limit of 8,240 MB and kept 600 MB alive; without the flag it got 112 MB and died with
 * ERR_WORKER_OUT_OF_MEMORY at about 50 MB. V8 reads the flag when each isolate is created, and it
 * overrides the limits node passes. Setting the flag to 0 on the main thread after start keeps the
 * main heap's limit (already configured, 8,240 MB in the probe), lets each LATER worker's
 * resourceLimits bind again (64 MB asked, OOM at about 50 MB), and gives a worker with no
 * resourceLimits V8's default sized from physical memory (4,144 MB on the probe host).
 *
 * Not called by default: every worker cap in the gateway (engram FTS 2,048 MB, events writer,
 * ONNX worker) starts to bind once it is, so whoever turns it on owns that change. Idempotent.
 */
export function enforceWorkerHeapLimits(): { applied: boolean; detail: string } {
  const g = globalThis as Record<symbol, boolean | undefined>;
  const key = Symbol.for("openclaw.workerHeapLimitsEnforced");
  const flag = /--max-old-space-size[= ](\d+)/;
  const source = [...process.execArgv, process.env.NODE_OPTIONS ?? ""].join(" ");
  const found = flag.exec(source);
  if (!found) {
    return { applied: false, detail: "no process-wide --max-old-space-size; resourceLimits bind" };
  }
  if (g[key]) {
    return { applied: true, detail: "already applied" };
  }
  const before = v8.getHeapStatistics().heap_size_limit;
  v8.setFlagsFromString("--max-old-space-size=0");
  g[key] = true;
  const after = v8.getHeapStatistics().heap_size_limit;
  return {
    applied: true,
    detail:
      `--max-old-space-size=${found[1]} kept for the main heap ` +
      `(limit ${Math.round(before / 1048576)} -> ${Math.round(after / 1048576)} MB); ` +
      "workers created from now on get their resourceLimits",
  };
}
