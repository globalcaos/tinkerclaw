/**
 * FORK 2026-11-29 (gateway-memory lane): rows a transcript cache let go of.
 *
 * chat.history's memos (the import merge's in cli-session-history.ts, the display projection's in
 * server-methods/chat.ts) key their entries on the IDENTITY of the rows they were computed from,
 * and hold those rows. When the cache that served the rows drops them (the session transcript's
 * read cache or index, the claude-cli transcript cache), the next read hands out new objects, so
 * such a memo entry can never hit again, but it kept the whole transcript alive: with 17 open tabs
 * the memos pinned every transcript the caches had already let go of.
 *
 * A cache calls `releaseTranscriptRows` with the rows it served; each memo drops what holds one of
 * them. Nothing is computed when no memo listens or the list is empty.
 */

type ReleaseListener = (released: ReadonlySet<unknown>) => void;

const listeners = new Set<ReleaseListener>();

export function onTranscriptRowsReleased(listener: ReleaseListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function releaseTranscriptRows(rows: readonly unknown[]): void {
  if (listeners.size === 0 || rows.length === 0) {
    return;
  }
  const released = new Set<unknown>(rows);
  for (const listener of listeners) {
    listener(released);
  }
}

const SAMPLE_POSITIONS = 64;

/**
 * Whether `rows` holds released rows, judged from both ends and up to 64 evenly spaced positions:
 * a memo entry holds the rows of one read of each transcript, so when it holds a released read at
 * all it holds it at most positions. A miss only keeps the entry until the memo replaces it; it
 * never changes an answer. Bounded so that an append to an active session, which releases its
 * previous rows, costs each memo entry a few dozen lookups rather than a scan.
 */
export function holdsReleasedRow(
  rows: readonly unknown[],
  released: ReadonlySet<unknown>,
): boolean {
  const n = rows.length;
  if (n === 0) {
    return false;
  }
  if (released.has(rows[0]) || released.has(rows[n - 1])) {
    return true;
  }
  const step = Math.max(1, Math.floor(n / SAMPLE_POSITIONS));
  for (let i = step; i < n - 1; i += step) {
    if (released.has(rows[i])) {
      return true;
    }
  }
  return false;
}
