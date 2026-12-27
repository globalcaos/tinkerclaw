/**
 * FORK 2026-12-26 (bug id engram-consolidate-blocks-loop, second half): read only the events a
 * session's nightly consolidation has not processed yet, without building the store's line index.
 *
 * The old path called `store.readAll()`: it JSON-parsed every line of the file twice (index, then
 * events), held them all, and only then looked for the last processed id. For the two big stores
 * (cc-experience.jsonl ~407 MB, compaction.jsonl ~202 MB) that was a 31.6 s and a 17.6 s block of
 * the gateway's event loop every night, and a few GB of heap.
 *
 * Now the state carries a marker: the byte range of the last processed line and the file's inode.
 * When the marker still holds (same inode, file not shorter, the line at that range still parses to
 * the last processed id, and a newline after it) only the bytes after it are read. Otherwise the
 * file is read in full, as before, but in small pieces that give the event loop a turn: first a
 * cheap pass that finds the last processed id (only lines containing its text are parsed), then
 * the events after it. The file is only ever read; it is never shortened, rewritten or deleted.
 */
import { open, type FileHandle } from "node:fs/promises";
import type { MemoryEvent } from "./event-types.js";

/** Byte range [start, end) of the last processed line (end = its newline, or EOF), and the inode. */
export interface ConsolidationMarker {
  ino: number;
  start: number;
  end: number;
}

export interface UnprocessedRead {
  /** Events after the last processed one, in file order. */
  events: MemoryEvent[];
  /** Marker for the last event read (or the last processed one when nothing is new). */
  marker: ConsolidationMarker | undefined;
  /** "tail": the marker held; "full": the whole file was searched. */
  mode: "tail" | "full";
  /** Bytes read from the file by this call. */
  bytesRead: number;
}

export interface UnprocessedReadOptions {
  /** Give the event loop a turn when this long has passed since the last one (default 50 ms). */
  yieldAfterMs?: number;
}

/** Bytes read at once: small, so a single piece never holds the loop for long. */
const READ_CHUNK_BYTES = 1024 * 1024;

const DEFAULT_YIELD_AFTER_MS = 50;

/** A saved marker range longer than this is not trusted (the longest real line seen is 81 KB). */
const MAX_MARKER_LINE_BYTES = 4 * 1024 * 1024;

/**
 * True when [m.start, m.end) of this file is still one whole line holding the event `id`: same
 * inode, a newline (or the start of the file) before it, a newline (or the end) after it.
 */
async function lineHolds(
  fh: FileHandle,
  ino: number,
  size: number,
  id: string,
  m: ConsolidationMarker,
): Promise<boolean> {
  if (ino !== m.ino || !(m.start >= 0) || !(m.end > m.start) || size < m.end) {
    return false;
  }
  try {
    const from = m.start > 0 ? m.start - 1 : 0;
    const to = Math.min(size, m.end + 1);
    const bytes = Buffer.alloc(to - from);
    const { bytesRead } = await fh.read(bytes, 0, bytes.length, from);
    if (bytesRead < bytes.length) {
      return false;
    }
    const lead = m.start - from;
    if (lead === 1 && bytes[0] !== 0x0a) {
      return false; // the line was joined to the one before it
    }
    if (size > m.end && bytes[lead + m.end - m.start] !== 0x0a) {
      return false; // the line was rewritten or joined to the next one
    }
    const event = JSON.parse(bytes.toString("utf-8", lead, lead + m.end - m.start)) as MemoryEvent;
    return event?.id === id;
  } catch {
    return false;
  }
}

/** One clock for the whole read, so two short passes in a row still give the loop its turn. */
function makePacer(yieldAfterMs: number): () => Promise<void> {
  let lastYield = Date.now();
  return async () => {
    if (Date.now() - lastYield >= yieldAfterMs) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      lastYield = Date.now();
    }
  };
}

/**
 * Calls `onLine` for each line of [from, to) with its byte range; the last piece without a newline
 * is passed with `terminated` false. Gives the event loop a turn through `pace`. `onLine` returning
 * true stops the scan. `short` is true when the file ended before `to` (it shrank meanwhile).
 */
async function forEachLine(
  fh: FileHandle,
  from: number,
  to: number,
  pace: () => Promise<void>,
  onLine: (line: Buffer, start: number, end: number, terminated: boolean) => boolean | void,
): Promise<{ bytesRead: number; short: boolean }> {
  let bytesRead = 0;
  let pos = from;
  let carry = Buffer.alloc(0);
  let carryStart = from;
  // One piece buffer for the whole scan: a fresh 1 MB per piece left GC work for later blocks.
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, to - from)));
  while (pos < to) {
    const want = Math.min(chunk.length, to - pos);
    // Async reads: on a busy disk (the Pi at night, swap and the backup) the wait for each piece
    // happens off the event loop, not inside it.
    const { bytesRead: n } = await fh.read(chunk, 0, want, pos);
    if (n <= 0) {
      return { bytesRead, short: true };
    }
    bytesRead += n;
    const buf =
      carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
    const base = carry.length > 0 ? carryStart : pos;
    let lineStart = 0;
    for (let nl = buf.indexOf(0x0a); nl !== -1; nl = buf.indexOf(0x0a, lineStart)) {
      if (onLine(buf.subarray(lineStart, nl), base + lineStart, base + nl, true) === true) {
        return { bytesRead, short: false };
      }
      lineStart = nl + 1;
      await pace();
    }
    // Copied: the next read overwrites `chunk`.
    carry = Buffer.from(buf.subarray(lineStart));
    carryStart = base + lineStart;
    pos += n;
    await pace();
  }
  if (carry.length > 0) {
    onLine(carry, carryStart, carryStart + carry.length, false);
  }
  return { bytesRead, short: false };
}

function isBlank(line: Buffer): boolean {
  for (const b of line) {
    if (b !== 0x20 && b !== 0x09 && b !== 0x0d) {
      return false;
    }
  }
  return true;
}

interface OneRead extends UnprocessedRead {
  /** The last processed line this read started after, if it found one. */
  anchor: ConsolidationMarker | undefined;
  size: number;
  short: boolean;
}

async function readOnce(
  fh: FileHandle,
  lastId: string | null,
  marker: ConsolidationMarker | undefined,
  pace: () => Promise<void>,
): Promise<OneRead> {
  const st = await fh.stat();
  const ino = st.ino;
  const size = st.size;
  let bytesRead = 0;
  let short = false;
  let from = 0;
  let mode: UnprocessedRead["mode"] = "full";
  let anchor: ConsolidationMarker | undefined;

  // The cap applies to a marker from the saved state only, never to a line this read found.
  if (
    lastId &&
    marker &&
    marker.end - marker.start <= MAX_MARKER_LINE_BYTES &&
    (await lineHolds(fh, ino, size, lastId, marker))
  ) {
    mode = "tail";
    from = marker.end;
    anchor = { ino, start: marker.start, end: marker.end };
    bytesRead += marker.end - marker.start;
  } else if (lastId) {
    // Pass 1: where is the last processed line? Only lines holding the id's text are parsed.
    const needle = Buffer.from(JSON.stringify(lastId), "utf-8");
    const r = await forEachLine(fh, 0, size, pace, (line, start, end, terminated) => {
      if (line.indexOf(needle) === -1) {
        return false;
      }
      try {
        const event = JSON.parse(line.toString("utf-8")) as MemoryEvent;
        if (event?.id === lastId) {
          anchor = { ino, start, end };
          from = terminated ? end : size;
          return true;
        }
      } catch {
        // not this line (a corrupt line before the last processed one was never re-read)
      }
      return false;
    });
    bytesRead += r.bytesRead;
    short ||= r.short;
  }

  // Pass 2 (or the tail): parse every line after the last processed one. When pass 1 did not find
  // the id (it may be stored in another JSON spelling), every line is parsed from the start and the
  // first event with that id still resets the list: exactly the old `findIndex` + `slice`.
  const lookFor = lastId && !anchor ? lastId : null;
  const events: MemoryEvent[] = [];
  let last = anchor;
  if (from < size) {
    const r = await forEachLine(fh, from, size, pace, (line, start, end, terminated) => {
      if (line.length === 0 || isBlank(line)) {
        return false;
      }
      let event: MemoryEvent;
      try {
        event = JSON.parse(line.toString("utf-8")) as MemoryEvent;
      } catch (err) {
        if (!terminated) {
          return true; // a line still being written: read it once its newline lands
        }
        throw err;
      }
      if (lookFor && !anchor && event?.id === lookFor) {
        events.length = 0;
        anchor = { ino, start, end };
        last = anchor;
        return false;
      }
      events.push(event);
      last = { ino, start, end };
      return false;
    });
    bytesRead += r.bytesRead;
    short ||= r.short;
  }
  return { events, marker: last, mode, bytesRead, anchor, size, short };
}

/** The file still holds what this read saw: not shorter, its anchor and last line unchanged. */
async function readStillHolds(fh: FileHandle, lastId: string | null, r: OneRead): Promise<boolean> {
  if (r.short) {
    return false;
  }
  const st = await fh.stat();
  if (st.size < r.size) {
    return false;
  }
  if (r.anchor && lastId && !(await lineHolds(fh, st.ino, st.size, lastId, r.anchor))) {
    return false;
  }
  const lastEvent = r.events.at(-1);
  if (lastEvent && r.marker && !(await lineHolds(fh, st.ino, st.size, lastEvent.id, r.marker))) {
    return false;
  }
  return true;
}

/**
 * The events after `lastId` (all events when `lastId` is null or not in the file, as the old
 * `findIndex` path did), read by tail when `marker` still holds and in full otherwise. An absent
 * file is an empty store; any other open error throws. A last line without its newline is read
 * when it parses (a complete event whose newline is not written yet) and left for next time when
 * it does not (a write in progress). A corrupt line among the events to process throws, as
 * `readAll()` did. When the file changed under the read (shorter, or the anchor or last line no
 * longer there), it is read once more in full; a second change throws, and the next night retries.
 */
export async function readUnprocessedEvents(
  filePath: string,
  lastId: string | null,
  marker: ConsolidationMarker | undefined,
  options: UnprocessedReadOptions = {},
): Promise<UnprocessedRead> {
  const pace = makePacer(options.yieldAfterMs ?? DEFAULT_YIELD_AFTER_MS);
  // One handle for the whole read: the size, inode, marker check and both passes all see the same
  // file, even if it is replaced by a rename meanwhile.
  let fh: FileHandle;
  try {
    fh = await open(filePath, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { events: [], marker: undefined, mode: "full", bytesRead: 0 };
    }
    throw err;
  }
  try {
    let bytesRead = 0;
    for (const useMarker of [true, false]) {
      const r = await readOnce(fh, lastId, useMarker ? marker : undefined, pace);
      bytesRead += r.bytesRead;
      if (await readStillHolds(fh, lastId, r)) {
        return { events: r.events, marker: r.marker, mode: r.mode, bytesRead };
      }
    }
    throw new Error(`event store changed during the consolidation read: ${filePath}`);
  } finally {
    await fh.close();
  }
}
