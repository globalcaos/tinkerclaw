/**
 * ENGRAM Phase 1D: Search index for event retrieval.
 * Provides full-text search (FTS) and placeholder for vector search.
 */

import { statSync } from "node:fs";
import { getHeapStatistics } from "node:v8";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { EmbeddingCache } from "./embedding-cache.js";
import type { EmbedFn } from "./embedding-worker.js";
import type { EventStore } from "./event-store.js";
import type { MemoryEvent, EventKind } from "./event-types.js";
import {
  applyFtsFilters as applyFilters,
  ftsNormalisedScore,
  ftsRawScore as rawScore,
  parseFtsQuery as parseQuery,
  type ParsedFtsQuery as ParsedQuery,
} from "./fts-scoring.js";
import { TrigramIndex } from "./trigram-index.js";

// FORK 2026-12-09: the scoring rules moved to fts-scoring.ts (shared with the worker's disk index).
export { countOccurrences } from "./fts-scoring.js";

export interface SearchResult {
  event: MemoryEvent;
  score: number;
  matchType: "fts" | "vector";
}

export interface SearchFilters {
  taskId?: string;
  kinds?: EventKind[];
  since?: string;
  until?: string;
}

/**
 * FORK 2026-08-22 — LOWERCASE ONCE PER EVENT, NOT ONCE PER SEARCH.
 *
 * `ftsSearch` lowercased `event.content` for every event on every call. The architect's
 * live stores are 2,995 events / 15MB (cc-experience) and 2,307 / 6MB (his own session),
 * both scanned in full on every pack build — so each build lowercased ~21MB of text that
 * had not changed since the last build.
 *
 * Keyed on the event OBJECT, not its id: the store hands out entries from a parsed cache,
 * so identity is stable for as long as the cache lives, and a WeakMap lets a dropped cache
 * be collected without a manual eviction policy. Content is immutable once appended
 * (`append`/`appendRaw` only ever push new objects), so a memo can never go stale.
 */
const lowerContentCache = new WeakMap<MemoryEvent, string>();

function lowerContent(event: MemoryEvent): string {
  const cached = lowerContentCache.get(event);
  if (cached !== undefined) {
    return cached;
  }
  const lowered = event.content.toLowerCase();
  lowerContentCache.set(event, lowered);
  return lowered;
}

/** False when `ftsSearch` would return [] for any store without reading it (no 3+ char term). */
export function ftsQueryHasTerms(query: string): boolean {
  return parseQuery(query) !== undefined;
}

/**
 * Push a hit if the event matched anything. Partial matches get a natural penalty via dividing
 * by the total term count. Deliberately `termCount` (every term, repeats included), NOT the
 * deduped count — the divisor is part of the score's meaning and changing it would rescale
 * every result while looking like a tidy-up.
 */
function pushHit(scored: SearchResult[], event: MemoryEvent, raw: number, termCount: number) {
  if (raw > 0) {
    scored.push({ event, score: ftsNormalisedScore(raw, termCount), matchType: "fts" });
  }
}

function topHits(scored: SearchResult[], topN: number): SearchResult[] {
  // Stable: tied scores keep corpus order.
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topN);
}

/**
 * The full linear scan — every event against every distinct term. Kept as the ORACLE the
 * prefiltered path is pinned against (search-index.prefilter-parity.test.ts), and as the
 * readable statement of what `ftsSearch` returns. Nothing on a live path should call it.
 */
export function ftsSearchLinear(
  store: EventStore,
  query: string,
  topN: number = 20,
  filters?: SearchFilters,
): SearchResult[] {
  const parsed = parseQuery(query);
  if (!parsed) {
    return [];
  }
  const scored: SearchResult[] = [];
  for (const event of applyFilters(store.readAll(), filters)) {
    pushHit(scored, event, rawScore(lowerContent(event), parsed.terms), parsed.termCount);
  }
  return topHits(scored, topN);
}

// FORK 2026-09-23 — THE PREFILTERED SCAN (plan task 14).
//
// MEASURED: `ftsSearch` + `countOccurrences` were ~35-42% of the gateway's main thread in a live
// CPU profile, under the background pack refresh. On a copy of the architect's cc-experience
// store (10,173 events, 69.7M chars) the linear scan took 11.0 / 19.6 / 25.7 s for synthetic
// 2k / 6k / 12k-char prompts (183 / 316 / 432 distinct terms), while only 16-24% of (event, term)
// pairs are actual hits: most of the time went on proving that a term is NOT in an event.
//
// EXACTLY THE SAME RESULTS, not an approximation. An event scores > 0 only through a term it
// contains; the trigram index yields a SUPERSET of the events containing each term; `rawScore`
// skips only terms whose candidate bit is clear, for which the linear loop adds nothing. Events
// are visited in the same (filtered) order, so the stable sort ties identically. Pinned against
// `ftsSearchLinear` by a property test, not by this paragraph.

const trigramIndexes = new WeakMap<EventStore, TrigramIndex>();

/** A search that can be run in slices. `ftsSearch` runs it in one; the async assembler yields. */
export interface FtsScan {
  /** Work until finished or `shouldPause()` returns true. Returns true once finished. */
  step(shouldPause: () => boolean): boolean;
  /** The top `topN` hits. Call once, after `step` has returned true. */
  results(topN: number): SearchResult[];
}

class PrefilteredScan implements FtsScan {
  private masks: Uint32Array[] | undefined;
  private resumed = false;
  private filteredPos = 0;
  private eventPos = 0;
  private readonly scored: SearchResult[] = [];

  constructor(
    private readonly parsed: ParsedQuery,
    /** This scan's snapshot of the corpus — `readAll()` returns a copy. */
    private readonly events: MemoryEvent[],
    private readonly filtered: MemoryEvent[],
    /** Shared with every other scan of the same store — until it is taken away (see step). */
    private index: TrigramIndex,
  ) {}

  step(shouldPause: () => boolean): boolean {
    if (!this.masks) {
      // Re-verified on EVERY resume: while this scan was paused another search of the same store
      // may have extended the shared index with ITS snapshot, or discarded it. Reconciling
      // against this scan's own snapshot, then computing every mask in this same synchronous
      // step, means the masks describe exactly these events.
      if (!this.index.reconcile(this.events) && this.resumed) {
        // Another scan rewrote the shared index under this one, so their snapshots disagree.
        // Two such scans would otherwise discard each other's work on every resume, forever.
        // Finish on a private index instead.
        this.index = new TrigramIndex();
      }
      this.resumed = true;
      while (this.index.size < this.events.length) {
        const event = this.events[this.index.size];
        this.index.append(event, lowerContent(event));
        if (shouldPause()) {
          return false;
        }
      }
      // One pass per term over events/32 words — bounded, so no pause inside it.
      this.masks = this.parsed.terms.map(([term]) => this.index.candidates(term));
    }

    const { events, filtered, masks } = this;
    const { terms, termCount } = this.parsed;
    const unfiltered = filtered === events;
    while (this.filteredPos < filtered.length) {
      const event = filtered[this.filteredPos++];
      if (!unfiltered) {
        // `applyFilters` only removes events, so `filtered` is an order-preserving subsequence of
        // `events` and a forward walk finds each one's position.
        while (this.eventPos < events.length && events[this.eventPos] !== event) {
          this.eventPos++;
        }
      }
      const e = unfiltered ? this.filteredPos - 1 : this.eventPos++;
      const content = lowerContent(event);
      // `e < events.length` always holds; the unmasked branch keeps it exact if it ever did not.
      const raw = e < events.length ? rawScore(content, terms, masks, e) : rawScore(content, terms);
      pushHit(this.scored, event, raw, termCount);
      if (shouldPause()) {
        return false;
      }
    }
    return true;
  }

  results(topN: number): SearchResult[] {
    return topHits(this.scored, topN);
  }
}

// FORK 2026-12-09 (gateway-memory lane ENGRAM) — NO IN-THREAD SCAN OF A LARGE STORE.
//
// MEASURED on the live gateway: when the FTS worker failed, the pack fell back to this scan, and
// for the shared experience log (309 MB, not held parsed since 2026-11-29) `store.readAll()` parsed
// the WHOLE file on the gateway's event loop, lower-cased it, and `trigramIndexes` (keyed on the
// long-lived store) then held every one of those events through its TrigramIndex for the life of
// the process: a second parsed copy of the biggest store, on the main heap, after a worker failure.
//
// So a store whose file is at least `inThreadFtsMaxFileBytes()` is never scanned here: the scan
// returns no hits and logs why (at most one line per file per minute). Large stores are searched by
// the FTS worker over its on-disk index (fts-disk-index.ts), which holds no events at all.
//
// The bound is DERIVED: a fraction of this isolate's heap limit (an in-thread scan holds the
// events, their lower-cased copies and a 1 KiB/event index, ~3x the file), with the event store's
// 32 MiB "held parsed" size as the ceiling, so a store small enough to be held parsed is still
// searched here exactly as before.
//
// Alternatives rejected: searching big stores here from the disk index (synchronous SQLite and file
// reads on the event loop: seconds per pack); keeping the fallback and dropping the TrigramIndex
// afterwards (still a whole-file parse on the event loop per failed request).
const IN_THREAD_FTS_CEILING_BYTES = 32 * 1024 * 1024;
const IN_THREAD_FTS_HEAP_FRACTION = 64;
const IN_THREAD_REFUSAL_LOG_INTERVAL_MS = 60_000;

let inThreadMaxBytesOverride: number | undefined;
let inThreadMaxBytesDerived: number | undefined;
const refusalLog = createSubsystemLogger("engram-fts");
const refusalLoggedAt = new Map<string, number>();
let refusals = 0;

/** The largest store file an in-thread FTS scan may read. */
export function inThreadFtsMaxFileBytes(): number {
  if (inThreadMaxBytesOverride !== undefined) {
    return inThreadMaxBytesOverride;
  }
  inThreadMaxBytesDerived ??= Math.min(
    IN_THREAD_FTS_CEILING_BYTES,
    Math.floor(getHeapStatistics().heap_size_limit / IN_THREAD_FTS_HEAP_FRACTION),
  );
  return inThreadMaxBytesDerived;
}

/** Test seam: replace the derived bound (undefined restores it). */
export function setInThreadFtsMaxFileBytesForTest(bytes: number | undefined): void {
  inThreadMaxBytesOverride = bytes;
}

/**
 * Why `store` must not be scanned on this thread, or null when it may be. A file that cannot be
 * stat'ed (absent, or a test double's placeholder path) holds nothing to parse, so it may.
 */
export function inThreadFtsRefusal(store: EventStore): string | null {
  let size: number;
  try {
    size = statSync(store.filePath).size;
  } catch {
    return null;
  }
  const max = inThreadFtsMaxFileBytes();
  if (size < max) {
    return null;
  }
  return `store file ${Math.round(size / 1048576)} MB >= in-thread bound ${Math.round(max / 1048576)} MB`;
}

function noteInThreadRefusal(store: EventStore, reason: string): void {
  refusals++;
  const now = Date.now();
  const last = refusalLoggedAt.get(store.filePath);
  if (last !== undefined && now - last < IN_THREAD_REFUSAL_LOG_INTERVAL_MS) {
    return;
  }
  if (refusalLoggedAt.size >= 64) {
    refusalLoggedAt.clear(); // a bound on the memo itself; at worst one extra line per file
  }
  refusalLoggedAt.set(store.filePath, now);
  refusalLog.info(
    `in-thread FTS refused for ${store.sessionKey}: ${reason}; no hits ` +
      `(refusals=${refusals}; the FTS worker's disk index serves large stores)`,
  );
}

/**
 * Start a prefiltered FTS scan. `undefined` when the query has no 3+ char term (no store read),
 * which is `ftsSearch`'s empty result, and when the store is too large to scan on this thread
 * (see `inThreadFtsRefusal`; logged).
 */
export function beginFtsScan(
  store: EventStore,
  query: string,
  filters?: SearchFilters,
): FtsScan | undefined {
  const parsed = parseQuery(query);
  if (!parsed) {
    return undefined;
  }
  const refusal = inThreadFtsRefusal(store);
  if (refusal !== null) {
    noteInThreadRefusal(store, refusal);
    return undefined;
  }
  const events = store.readAll();
  let index = trigramIndexes.get(store);
  if (!index) {
    index = new TrigramIndex();
    trigramIndexes.set(store, index);
  }
  return new PrefilteredScan(parsed, events, applyFilters(events, filters), index);
}

const neverPause = (): boolean => false;

/**
 * Full-text search over an event store. Scores by term frequency (TF) with a position boost
 * for earlier matches. Returns exactly what {@link ftsSearchLinear} returns, via the trigram
 * prefilter.
 */
export function ftsSearch(
  store: EventStore,
  query: string,
  topN: number = 20,
  filters?: SearchFilters,
): SearchResult[] {
  const scan = beginFtsScan(store, query, filters);
  if (!scan) {
    return [];
  }
  scan.step(neverPause);
  return scan.results(topN);
}

/**
 * Cosine similarity between two Float32Arrays.
 */
function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Vector search using embedding cache.
 * Embeds the query, then computes cosine similarity against all cached event embeddings.
 */
export async function vectorSearch(
  store: EventStore,
  query: string,
  topN: number = 20,
  filters?: SearchFilters,
  embeddingCache?: EmbeddingCache,
  embedFn?: EmbedFn,
): Promise<SearchResult[]> {
  if (!embeddingCache || !embedFn) {
    return [];
  }

  const [queryEmbedding] = await embedFn([query]);
  if (!queryEmbedding) {
    return [];
  }

  const events = applyFilters(store.readAll(), filters);

  const scored: SearchResult[] = [];
  for (const event of events) {
    const emb = embeddingCache.get(event.id);
    if (!emb) {
      continue;
    }
    const score = cosineSimilarity(queryEmbedding, emb);
    if (score > 0) {
      scored.push({ event, score, matchType: "vector" });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topN);
}

/**
 * Combined search: merge FTS and vector results, deduplicate.
 */
export async function combinedSearch(
  store: EventStore,
  query: string,
  topN: number = 20,
  filters?: SearchFilters,
  embeddingCache?: EmbeddingCache,
  embedFn?: EmbedFn,
): Promise<SearchResult[]> {
  const ftsResults = ftsSearch(store, query, topN, filters);
  const vecResults = await vectorSearch(store, query, topN, filters, embeddingCache, embedFn);

  // Merge and deduplicate by event ID
  const seen = new Set<string>();
  const merged: SearchResult[] = [];

  for (const r of [...vecResults, ...ftsResults]) {
    if (!seen.has(r.event.id)) {
      seen.add(r.event.id);
      merged.push(r);
    }
  }

  merged.sort((a, b) => b.score - a.score);
  return merged.slice(0, topN);
}
