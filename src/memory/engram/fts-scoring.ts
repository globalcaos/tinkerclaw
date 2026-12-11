/**
 * FORK 2026-12-09 (gateway-memory lane ENGRAM): THE ONE COPY of the engram FTS scoring rules, moved
 * here unchanged from search-index.ts so two scanners share it:
 *   - `ftsSearch` (search-index.ts): the in-thread scan over a store's parsed events, and
 *   - the FTS worker's disk index (fts-disk-index.ts): the same scan over events it reads from the
 *     file by offset, one at a time, holding none of them.
 * This module imports no logger and no main-thread state, so the worker thread can load it.
 * search-index.ts re-exports `countOccurrences`; the comments below are the originals.
 */

import type { MemoryEvent } from "./event-types.js";
import type { SearchFilters } from "./search-index.js";

/**
 * Count non-overlapping occurrences of `term` in `haystack`.
 *
 * Replaces `haystack.split(term).length - 1`, which allocated an array of every substring
 * between matches — on a 15MB corpus, per matching term, per event — purely to read its
 * length. `String.prototype.split` on a string separator scans left to right and does not
 * consider overlapping matches, which is exactly what stepping by `term.length` does, so
 * the count is identical.
 */
export function countOccurrences(haystack: string, term: string): number {
  // An empty term would make the loop below spin forever: indexOf("") returns the search
  // position, and stepping by term.length steps by zero. `ftsSearch` filters terms to
  // 3+ characters so it cannot happen on the live path, but this is exported now and a
  // hang is a far worse failure than a wrong count. Deliberately NOT matching
  // `"abc".split("").length - 1` (which is 2, a character count) — that reading has no
  // meaning as an occurrence count and no caller wants it.
  if (!term) {
    return 0;
  }
  let count = 0;
  let idx = haystack.indexOf(term);
  while (idx !== -1) {
    count++;
    idx = haystack.indexOf(term, idx + term.length);
  }
  return count;
}

export interface ParsedFtsQuery {
  /** Distinct terms, first-seen order, each with how often the query repeated it. */
  terms: Array<[string, number]>;
  /** Every 3+ char term INCLUDING repeats — the score's divisor. */
  termCount: number;
}

export function parseFtsQuery(query: string): ParsedFtsQuery | undefined {
  const rawTerms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 2);
  if (rawTerms.length === 0) {
    return undefined;
  }

  // FORK 2026-08-22 — SCORE EACH DISTINCT TERM ONCE, WEIGHTED BY HOW OFTEN IT WAS ASKED.
  //
  // The scoring loop (`ftsRawScore`) runs once per event PER TERM, so its cost is
  // O(events x terms) and `terms` is the whole user prompt. Measured on the architect's live
  // cc-experience store (3,081 events / 15.6MB), holding everything else fixed:
  //
  //     query chars    terms   unique   pack ms
  //            400       51       43       439
  //          4,000      466      176     3,456
  //         12,324    1,358      262    10,261
  //
  // A real turn of his measured 10,735ms at 12,324 chars, so the model is the whole story.
  // Note the fourth column: 1,358 terms but only 262 DISTINCT ones — 5.2x redundancy, and
  // every duplicate re-scanned all 3,081 events.
  //
  // EXACTLY EQUIVALENT, not an approximation. The old loop did `score += contribution` once
  // per occurrence of a term in the array; k occurrences of the same term therefore added
  // k x contribution, and the contribution depends only on (content, term). Multiplying a
  // single evaluation by its multiplicity is the same number. `rawTerms.length` is retained
  // as `termCount` for the normalisation so the divisor is unchanged too — deduping THAT would
  // have silently rescaled every score.
  const termCounts = new Map<string, number>();
  for (const t of rawTerms) {
    termCounts.set(t, (termCounts.get(t) ?? 0) + 1);
  }
  return { terms: [...termCounts.entries()], termCount: rawTerms.length };
}

/**
 * The summed term contributions for one event's lower-cased content — the ONE copy of the FTS
 * scoring rules, shared by the linear scan, the prefiltered one and the worker's disk index.
 *
 * `masks[j]`, when given, is term j's candidate bitset (see trigram-index.ts) and `e` this
 * event's bit in it. A clear bit means term j cannot occur in `content`, i.e. `indexOf` would
 * return -1 and the loop below would add nothing for it — so skipping it leaves the sum, and
 * the order of its additions, exactly as they were.
 */
export function ftsRawScore(
  content: string,
  terms: ReadonlyArray<[string, number]>,
  masks?: readonly Uint32Array[],
  e = 0,
): number {
  const word = e >>> 5;
  const bit = 1 << (e & 31);
  let score = 0;

  for (let j = 0; j < terms.length; j++) {
    if (masks && (masks[j][word] & bit) === 0) {
      continue;
    }
    const [term, multiplicity] = terms[j];
    const firstMatchIdx = content.indexOf(term);
    if (firstMatchIdx !== -1) {
      // Frequency bonus: more occurrences = higher confidence.
      const occurrences = countOccurrences(content, term);
      // Earlier match position indicates higher relevance.
      const contribution =
        1.0 +
        Math.log2(occurrences + 1) * 0.5 +
        (1.0 - firstMatchIdx / Math.max(content.length, 1)) * 0.3;
      // x multiplicity: the old loop added this once per OCCURRENCE of the term in the
      // query, and the value does not depend on which occurrence it was.
      score += contribution * multiplicity;
    }
  }
  return score;
}

/** The score a hit is ranked by: the raw sum over EVERY query term, repeats included. */
export function ftsNormalisedScore(raw: number, termCount: number): number {
  return raw / termCount;
}

/**
 * Apply search filters to an event list: taskId, then kinds, then since, then until, each an
 * order-preserving filter.
 */
export function applyFtsFilters(events: MemoryEvent[], filters?: SearchFilters): MemoryEvent[] {
  let filtered = events;
  if (filters?.taskId) {
    filtered = filtered.filter((e) => e.metadata.taskId === filters.taskId);
  }
  if (filters?.kinds) {
    const kindSet = new Set(filters.kinds);
    filtered = filtered.filter((e) => kindSet.has(e.kind));
  }
  if (filters?.since) {
    filtered = filtered.filter((e) => e.timestamp >= filters.since!);
  }
  if (filters?.until) {
    filtered = filtered.filter((e) => e.timestamp <= filters.until!);
  }
  return filtered;
}

/**
 * `applyFtsFilters` for one event at a time: true exactly when the list filter keeps it (the same
 * four tests, in the same order, each pure). Null when there is nothing to filter.
 */
export function ftsFilterPredicate(
  filters?: SearchFilters,
): ((event: MemoryEvent) => boolean) | null {
  if (!filters?.taskId && !filters?.kinds && !filters?.since && !filters?.until) {
    return null;
  }
  const kindSet = filters.kinds ? new Set(filters.kinds) : null;
  return (e) =>
    (!filters.taskId || e.metadata.taskId === filters.taskId) &&
    (kindSet === null || kindSet.has(e.kind)) &&
    (!filters.since || e.timestamp >= filters.since) &&
    (!filters.until || e.timestamp <= filters.until);
}
