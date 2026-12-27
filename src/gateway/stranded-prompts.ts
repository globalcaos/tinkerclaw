import { isGatewayNotice } from "../fork/turn-outcome.js";
import {
  findStrandedPromptRowsIn,
  isPromptKeyMarkerEntry,
  type StrandedPromptRow,
} from "./prompt-key-marker.js";
import type { IndexedEntry, TranscriptIndex } from "./transcript-index.js";

type KnownMarker = { marker: IndexedEntry; row: IndexedEntry | undefined };

/** The prompt-key markers of a transcript, found once and carried on from as the file grows. */
type KnownMarkers = {
  /** Entries looked at so far, in file order. */
  seen: number;
  inOrder: KnownMarker[];
  byId: Map<string, KnownMarker>;
  /** First child of each id that no entry before it has, should a marker with that id follow. */
  early: Map<string, IndexedEntry>;
  /**
   * FORK 2026-12-24 (bug-log `typed-in-prompt-not-in-the-chat`): the first child of each gateway line ("Model set to …"),
   * undefined until one comes. Such a line can stand between a marker and its prompt's row, and the search asks only
   * a gateway line for its child (findStrandedPromptRowsIn `firstChildOf`).
   */
  afterNotice: Map<string, IndexedEntry | undefined>;
};

const MEMO_KEY = "prompt-key-markers";

/**
 * findStrandedPromptRows (prompt-key-marker.ts) over a TranscriptIndex: the prompts a concurrent
 * append forked off the served branch.
 *
 * FORK 2026-12-23 (bug-log `chat-history-costs-whole-chat`): it mapped every entry of the file by id, by
 * parent and by branch at every read of a transcript that grew: 12 ms for 28,000 entries, whatever
 * had been appended. The index knows ids, parents and the branch, and a file only grows, so what is
 * left to remember is which entries are markers and the row each one got. That list lives with the
 * index (its projectionMemo: a full build clears it) and only entries it has not seen are read.
 *
 * `entries` is index.allEntries() and `branch` the view of the refresh() before it. Not for a file
 * with a duplicated id (IndexFidelity): there an id names two entries.
 */
export function strandedPromptsOf(
  index: TranscriptIndex,
  entries: readonly IndexedEntry[],
  branch: readonly IndexedEntry[],
): StrandedPromptRow[] {
  const known = knownMarkers(index, entries);
  return findStrandedPromptRowsIn<IndexedEntry>({
    markers: known.inOrder,
    read: (entry) => entry.raw as { id?: unknown },
    onBranch: (entry) => index.isOnBranch(entry),
    parentOf: (entry) => (entry.parentId === null ? undefined : index.entry(entry.parentId)),
    nextOnBranch: (entry) => branch[entry.branchAt + 1],
    firstChildOf: (entry) => known.afterNotice.get(entry.id),
  });
}

function knownMarkers(index: TranscriptIndex, entries: readonly IndexedEntry[]): KnownMarkers {
  let known = index.projectionMemo.get(MEMO_KEY) as KnownMarkers | undefined;
  if (!known) {
    known = { seen: 0, inOrder: [], byId: new Map(), early: new Map(), afterNotice: new Map() };
    index.projectionMemo.set(MEMO_KEY, known);
  }
  for (; known.seen < entries.length; known.seen += 1) {
    const entry = entries[known.seen];
    const parentId = entry.parentId;
    if (parentId !== null) {
      const parent = known.byId.get(parentId);
      if (parent) {
        parent.row ??= entry;
      } else if (known.afterNotice.has(parentId)) {
        if (known.afterNotice.get(parentId) === undefined) {
          known.afterNotice.set(parentId, entry);
        }
      } else if (!known.early.has(parentId) && !isBefore(index.entry(parentId), entry)) {
        known.early.set(parentId, entry);
      }
    }
    if (isPromptKeyMarkerEntry(entry.raw)) {
      const found = { marker: entry, row: known.early.get(entry.id) };
      known.inOrder.push(found);
      known.byId.set(entry.id, found);
    } else if (isGatewayNotice((entry.raw as { message?: unknown } | undefined)?.message)) {
      known.afterNotice.set(entry.id, known.early.get(entry.id));
    }
  }
  return known;
}

function isBefore(entry: IndexedEntry | undefined, other: IndexedEntry): boolean {
  return entry !== undefined && entry.start < other.start;
}
