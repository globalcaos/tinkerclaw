/**
 * FORK 2026-09-23 (plan task 16) — the worker-thread half of the off-thread FTS, and the protocol
 * both halves speak.
 *
 * After task 14 one background pack refresh still cost 3.6-7.1 s of main-thread CPU on a copy of
 * the live cc-experience store, all of it in the FTS scan. The scan is pure CPU over data that
 * already sits in a file, so the worker reads that file ITSELF instead of receiving the events
 * over postMessage (~70M chars for cc-experience).
 *
 * FORK 2026-12-09 (gateway-memory lane ENGRAM) — THE WORKER HOLDS NO PARSED CORPUS. It used to keep
 * every event of up to 8 files parsed, lower-cased and trigram-indexed in its own heap: 1.9 GB at
 * every gateway start and ~1 GB steady for the 309 MB experience log. It now keeps one on-disk
 * SQLite FTS5 index per events file (fts-disk-index.ts), extended from the last indexed byte
 * offset, and reads only candidate lines, by offset, one at a time. The first build of a large
 * file runs in chunks between requests (`pump`); until it is done a request is answered for the
 * indexed prefix and the response says so (`coverage.complete: false`).
 *
 * EXACT PARITY WITH THE IN-THREAD SEARCH, as before. The worker searches exactly the first `count`
 * events of the file — the main store's snapshot length — and only after checking that those
 * events are the main store's events, via a fingerprint over (id, content length) of each, kept per
 * indexed line. An event store is append-only (`append` writes the line, THEN pushes to the cache),
 * so the main snapshot is a prefix of the file's complete lines; if it is not, the index is rebuilt
 * from byte 0 once, and if it still is not, the request is refused with `kind: "view"`. The scoring
 * is `ftsRawScore` (fts-scoring.ts), the function `ftsSearch` itself uses.
 *
 * This module holds no worker plumbing, so the tests can drive it in-thread.
 */

import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { FtsDiskIndex, ftsIndexPathFor } from "./fts-disk-index.js";
import { parseFtsQuery } from "./fts-scoring.js";
import type { SearchFilters } from "./search-index.js";

export {
  extendFingerprint,
  extendFingerprintParts,
  fingerprintEvents,
  FNV_OFFSET_BASIS,
} from "./fts-fingerprint.js";

// ─── protocol ────────────────────────────────────────────────────────────────

/** Everything is structured-cloneable: no event objects cross the port in either direction. */
export interface FtsWorkerRequest {
  id: number;
  filePath: string;
  query: string;
  topN: number;
  filters?: SearchFilters;
  /** The main store's snapshot length: the worker searches exactly this prefix of the file. */
  count: number;
  /** `fingerprintEvents(mainSnapshot)`, checked against the same prefix of the file. */
  fingerprint: number;
}

/** A ranked hit: `pos` indexes the main snapshot; `id` lets the main thread verify the mapping. */
export interface FtsWorkerHit {
  pos: number;
  id: string;
  score: number;
}

export interface FtsWorkerCorpusStats {
  /** Complete lines indexed from the file so far. */
  events: number;
  /** How many times this worker has built the file's index from byte 0. */
  loads: number;
}

/** How much of the caller's snapshot the answer covers (FORK 2026-12-09). */
export interface FtsWorkerCoverage {
  /** The snapshot length asked for. */
  requested: number;
  /** Events the search covered: `requested`, or fewer while the index is still being built. */
  searched: number;
  /** True when `searched === requested`: the answer is exactly `ftsSearch`'s. */
  complete: boolean;
  /** Bytes of the file indexed, and the file's size, when the answer was computed. */
  indexedBytes: number;
  fileBytes: number;
  /** Candidate lines the search read from the file. */
  linesRead: number;
}

export type FtsWorkerResponse =
  | {
      id: number;
      ok: true;
      hits: FtsWorkerHit[];
      corpus: FtsWorkerCorpusStats;
      /** Absent from a worker older than 2026-12-09 (and from test stubs): read as complete. */
      coverage?: FtsWorkerCoverage;
    }
  | {
      id: number;
      ok: false;
      /** view: the file's events are not the main snapshot. request: the search itself threw. */
      kind: "view" | "request";
      message: string;
    };

// ─── per-file indexes ────────────────────────────────────────────────────────

/** Index files kept open at once; the least recently searched is closed first (it stays on disk). */
export const FTS_WORKER_MAX_FILES = 8;

/**
 * How long a request may spend extending an index before it answers from what is indexed. One step
 * always runs, so a small file is always complete in its first request; the rest of a large first
 * build continues between requests (`pump`).
 */
export const FTS_WORKER_REQUEST_BUILD_MS = 250;

export interface FtsWorkerHandlerOptions {
  maxFiles?: number;
  /** See FTS_WORKER_REQUEST_BUILD_MS. */
  requestBuildMs?: number;
  /** Test seam: where a file's index lives. */
  indexPathFor?: (filePath: string) => string;
}

/** The worker's request handler, with its open indexes. One per worker thread. */
export interface FtsWorkerHandler {
  (request: FtsWorkerRequest): FtsWorkerResponse;
  /**
   * Extend the most recently searched index that is not caught up by one step. Returns true while
   * any open index still has work (the worker calls it again on its next turn).
   */
  pump(): boolean;
  /** Paths with an open index, least recently searched first. */
  openPaths(): string[];
  /** Close every index (they stay on disk). */
  close(): void;
}

interface OpenIndex {
  index: FtsDiskIndex;
  /** The file's (size, mtime) when a fingerprint mismatch last triggered a rebuild (R34). */
  r34Stamp: string | null;
  /** A step failed (a line that does not parse): pump leaves it until a request retries. */
  stalled: boolean;
}

function fileStamp(filePath: string): string {
  try {
    const st = statSync(filePath);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return "absent";
  }
}

export function createFtsWorkerHandler(options: FtsWorkerHandlerOptions = {}): FtsWorkerHandler {
  const maxFiles = options.maxFiles ?? FTS_WORKER_MAX_FILES;
  const requestBuildMs = options.requestBuildMs ?? FTS_WORKER_REQUEST_BUILD_MS;
  const indexPathFor = options.indexPathFor ?? ftsIndexPathFor;
  /** Insertion order = recency order (touched entries are re-inserted). */
  const open = new Map<string, OpenIndex>();
  /** Builds from byte 0 per path, kept across closes (one number per path ever searched). */
  const loads = new Map<string, number>();

  function closeEntry(filePath: string): void {
    const entry = open.get(filePath);
    if (entry) {
      open.delete(filePath);
      entry.index.close();
    }
  }

  function noteBuilds(filePath: string, index: FtsDiskIndex, before: number): void {
    if (index.builds > before) {
      loads.set(filePath, (loads.get(filePath) ?? 0) + (index.builds - before));
    }
  }

  function entryFor(filePath: string): OpenIndex {
    let entry = open.get(filePath);
    open.delete(filePath);
    if (entry && !entry.index.stillOnDisk()) {
      entry.index.close(); // deleted under us: reopen (rebuilds from byte 0)
      entry = undefined;
    }
    if (!entry) {
      const index = new FtsDiskIndex(filePath, indexPathFor(filePath));
      noteBuilds(filePath, index, 0);
      entry = { index, r34Stamp: null, stalled: false };
    }
    open.set(filePath, entry);
    while (open.size > maxFiles) {
      closeEntry(open.keys().next().value as string);
    }
    return entry;
  }

  /** Extend `entry` until it is caught up or the deadline passes; at least one step. */
  function sync(filePath: string, entry: OpenIndex, deadline: number): void {
    const { index } = entry;
    const before = index.builds;
    try {
      do {
        const step = index.step();
        if (step === undefined || step.caughtUp) {
          break;
        }
      } while (performance.now() < deadline);
      entry.stalled = false;
    } catch (err) {
      entry.stalled = true;
      throw err;
    } finally {
      noteBuilds(filePath, index, before);
    }
  }

  /** Why `index` cannot answer for the request's snapshot, or null when it can (possibly partly). */
  function mismatch(index: FtsDiskIndex, request: FtsWorkerRequest): string | null {
    if (index.indexedEvents < request.count) {
      // Still building: answer for the indexed prefix. Caught up: the file really holds fewer.
      return index.caughtUp
        ? `file holds ${index.indexedEvents} complete events, main snapshot ${request.count}`
        : null;
    }
    if (index.prefixFingerprint(request.count) !== request.fingerprint) {
      return `first ${request.count} events of the file are not the main snapshot`;
    }
    return null;
  }

  const handle = ((request: FtsWorkerRequest): FtsWorkerResponse => {
    const { id } = request;
    const filePath = resolve(request.filePath);
    try {
      if (!existsSync(filePath)) {
        closeEntry(filePath);
        return { id, ok: false, kind: "view", message: "event file does not exist" };
      }
      const entry = entryFor(filePath);
      const { index } = entry;
      const loadsBefore = loads.get(filePath) ?? 0;
      sync(filePath, entry, performance.now() + requestBuildMs);
      let refused = mismatch(index, request);
      // FORK 2026-09-24 (ruling R34) — an index built from an earlier read may no longer be the
      // file: a rewrite in place keeps the inode, need not shrink, and may leave the guard bytes
      // alone. Rebuild ONCE before refusing (not when this request already built from byte 0).
      // FORK 2026-12-09: at most once per (inode, size, mtime) of the file, so a caller whose
      // snapshot never matches cannot make every request rebuild a 300 MB index from byte 0.
      if (refused !== null && (loads.get(filePath) ?? 0) === loadsBefore) {
        const stamp = fileStamp(filePath);
        if (entry.r34Stamp !== stamp) {
          entry.r34Stamp = stamp;
          const before = index.builds;
          index.reset();
          noteBuilds(filePath, index, before);
          sync(filePath, entry, performance.now() + requestBuildMs);
          refused = mismatch(index, request);
        }
      }
      if (refused !== null) {
        return { id, ok: false, kind: "view", message: refused };
      }
      const parsed = parseFtsQuery(request.query);
      const result = parsed
        ? index.search(parsed, request.count, request.topN, request.filters)
        : { hits: [], searched: Math.min(request.count, index.indexedEvents), linesRead: 0 };
      return {
        id,
        ok: true,
        hits: result.hits,
        corpus: { events: index.indexedEvents, loads: loads.get(filePath) ?? 0 },
        coverage: {
          requested: request.count,
          searched: result.searched,
          complete: result.searched === request.count,
          indexedBytes: index.indexedBytes,
          fileBytes: index.fileBytes,
          linesRead: result.linesRead,
        },
      };
    } catch (err) {
      // A line that does not parse, say. The lines before it stay indexed; the next request
      // retries from there.
      return { id, ok: false, kind: "request", message: String(err) };
    }
  }) as FtsWorkerHandler;

  handle.pump = () => {
    // Most recently searched first: that is the file a caller is waiting on.
    const entries = [...open.entries()].toReversed();
    const pending = entries.filter(([, e]) => !e.stalled && !e.index.caughtUp);
    if (pending.length === 0) {
      return false;
    }
    const [filePath, entry] = pending[0];
    const before = entry.index.builds;
    try {
      const step = entry.index.step();
      if (step === undefined) {
        closeEntry(filePath);
      }
    } catch {
      entry.stalled = true; // the next request for this file retries and reports the error
    } finally {
      noteBuilds(filePath, entry.index, before);
    }
    return entries.some(([, e]) => !e.stalled && !e.index.caughtUp);
  };

  handle.openPaths = () => [...open.keys()];

  handle.close = () => {
    for (const filePath of [...open.keys()]) {
      closeEntry(filePath);
    }
  };

  return handle;
}
