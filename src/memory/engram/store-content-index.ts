/**
 * What "the same event" means in an engram store, and an index of a store file by it.
 *
 * FORK 2026-10-11 — two writers append to engram stores and must agree on identity: the ingestion
 * pipeline (one per chat store) and the compaction archive writer (compaction-engram.ts, the shared
 * `compaction` store). An event is keyed on its kind plus a hash of its content. An externalised
 * tool result is keyed on its raw output instead (metadata.rawKey), because its reference carries a
 * fresh artifact id every time and so never repeats.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { getHeapStatistics } from "node:v8";
import { registerCache } from "../../infra/cache-accounting.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { MemoryEvent } from "./event-types.js";

export function eventContentKey(kind: string, content: string): string {
  return `${kind}\u0000${createHash("sha256").update(content).digest("base64")}`;
}

/** The key of an event already in a store. */
export function storedEventKey(e: MemoryEvent): string {
  return typeof e.metadata?.rawKey === "string"
    ? e.metadata.rawKey
    : eventContentKey(e.kind, e.content);
}

/**
 * Content key -> the FIRST event in a store file with that key. Shaped like the Map it replaced
 * (FORK 2026-12-09), so a caller that did `index.get(key)` / `index.set(key, appended)` is
 * unchanged; but `get` reads the event from the file by its offset, and only the keys and two
 * numbers per key stay in memory.
 */
export interface StoreContentIndex {
  get(key: string): MemoryEvent | undefined;
  has(key: string): boolean;
  /** Record the event the caller just appended, until the next catch-up reads its line. */
  set(key: string, event: MemoryEvent): this;
  readonly size: number;
  /** Every indexed event, read from the file (tests and tools; never a hot path). */
  values(): IterableIterator<MemoryEvent>;
}

interface FileIndex {
  filePath: string;
  dev: number;
  ino: number;
  /** Bytes consumed: the end of the last complete line. */
  offset: number;
  /** Key -> its slot in `starts` / `lengths`. */
  slots: Map<string, number>;
  starts: number[];
  lengths: number[];
  /** Events a caller appended and `set`, whose line no catch-up has read yet. */
  pending: Map<string, MemoryEvent>;
  /** Sum of the keys' lengths, for the byte estimate. */
  keyChars: number;
  lastUsedMs: number;
  view: StoreContentIndex;
}

const indexes = new Map<string, FileIndex>();
const log = createSubsystemLogger("engram-content-index");

/** Bytes read at once while catching up with a store file. */
const READ_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Heap bytes one indexed key costs beyond its characters: the Map entry, the key string's header,
 * two numbers in packed arrays, with growth slack. Measured: 7.9 MiB retained for 37k keys of
 * ~58 chars, ~220 B a key. An estimate for the budget and diag.caches.
 */
const BYTES_PER_KEY = 160;

/**
 * FORK 2026-12-09: a file's index not used for this long is dropped, and rebuilt (one pass over
 * the file) by its next writer. The same window total-recall keeps a chat's memory after its last
 * turn (its pack's freshness window): a chat quiet for that long holds nothing.
 */
export const CONTENT_INDEX_IDLE_MS = 30 * 60 * 1000;

/**
 * FORK 2026-12-09: all files' indexes together stay under this share of the V8 heap limit; the
 * least recently used are dropped first. Derived from the heap the process runs with, so a
 * smaller heap keeps fewer; the ceiling only caps a very large heap.
 */
const CONTENT_INDEX_HEAP_SHARE = 0.005;
const CONTENT_INDEX_CEILING_BYTES = 64 * 1024 * 1024;

export function contentIndexBudgetBytes(): number {
  return Math.min(
    CONTENT_INDEX_CEILING_BYTES,
    Math.floor(getHeapStatistics().heap_size_limit * CONTENT_INDEX_HEAP_SHARE),
  );
}

let evictions = 0;

function heldBytesOf(index: FileIndex): number {
  return index.slots.size * BYTES_PER_KEY + index.keyChars;
}

// FORK 2026-11-29 (gateway-memory lane): diag.caches row. FORK 2026-12-09: bounded, and it holds
// keys and offsets only; the events stay in the file.
registerCache("engram.store-content-index", () => {
  let keys = 0;
  let bytes = 0;
  let pending = 0;
  for (const index of indexes.values()) {
    keys += index.slots.size;
    bytes += heldBytesOf(index);
    pending += index.pending.size;
  }
  return {
    entries: indexes.size,
    bytes,
    bytesBasis: "estimate",
    limitBytes: contentIndexBudgetBytes(),
    evictions,
    note:
      `${keys} distinct events indexed by kind + content hash (offset and length each, read from ` +
      `the file on a hit), ${pending} appended and not yet caught up; idle files dropped after ` +
      `${CONTENT_INDEX_IDLE_MS / 60_000} min`,
  };
});

/** Drop indexes idle past CONTENT_INDEX_IDLE_MS, then the least recently used beyond the budget. */
function sweep(nowMs: number, keep: string): void {
  const dropped: string[] = [];
  let reason = "";
  for (const [path, index] of indexes) {
    if (path !== keep && nowMs - index.lastUsedMs > CONTENT_INDEX_IDLE_MS) {
      indexes.delete(path);
      dropped.push(path);
      reason = "idle";
    }
  }
  let total = 0;
  for (const index of indexes.values()) {
    total += heldBytesOf(index);
  }
  const budget = contentIndexBudgetBytes();
  if (total > budget) {
    const byAge = [...indexes.values()].toSorted((a, b) => a.lastUsedMs - b.lastUsedMs);
    for (const index of byAge) {
      if (total <= budget) {
        break;
      }
      if (index.filePath === keep) {
        continue;
      }
      total -= heldBytesOf(index);
      indexes.delete(index.filePath);
      dropped.push(index.filePath);
      reason = reason ? `${reason}+budget` : "budget";
    }
  }
  if (dropped.length > 0) {
    evictions += dropped.length;
    log.info(
      `content index dropped ${dropped.length} (${reason}): ` +
        `${dropped.slice(0, 5).join(", ")}${dropped.length > 5 ? ", ..." : ""}; ` +
        `held ${Math.round(total / 1024)} KiB of ${Math.round(budget / 1024)} KiB`,
    );
  }
}

/** The line at [start, start + length) of the file, parsed; undefined if it cannot be read. */
function readEventAt(filePath: string, start: number, length: number): MemoryEvent | undefined {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return undefined;
  }
  try {
    const buf = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const n = readSync(fd, buf, got, length - got, start + got);
      if (n === 0) {
        break;
      }
      got += n;
    }
    return JSON.parse(buf.toString("utf-8", 0, got)) as MemoryEvent;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function resetIndex(index: FileIndex, dev: number, ino: number): void {
  index.dev = dev;
  index.ino = ino;
  index.offset = 0;
  index.slots = new Map();
  index.starts = [];
  index.lengths = [];
  index.keyChars = 0;
  // `pending` stays: those events were appended by this process and their lines will be read.
}

function indexLine(index: FileIndex, line: string, start: number, length: number): void {
  if (!line) {
    return;
  }
  let e: MemoryEvent;
  try {
    e = JSON.parse(line) as MemoryEvent;
  } catch {
    return;
  }
  if (typeof e?.content !== "string" || typeof e.kind !== "string") {
    return;
  }
  const key = storedEventKey(e);
  index.pending.delete(key);
  if (!index.slots.has(key)) {
    index.slots.set(key, index.starts.length);
    index.starts.push(start);
    index.lengths.push(length);
    index.keyChars += key.length;
  }
}

/** Read the complete lines past `index.offset`, in chunks; a last line without newline waits. */
function catchUp(index: FileIndex, fd: number, size: number): void {
  let pos = index.offset;
  let carry = Buffer.alloc(0);
  let carryStart = pos;
  while (pos < size) {
    const want = Math.min(READ_CHUNK_BYTES, size - pos);
    const chunk = Buffer.alloc(want);
    const n = readSync(fd, chunk, 0, want, pos);
    if (n <= 0) {
      break;
    }
    const buf =
      carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
    const base = carry.length > 0 ? carryStart : pos;
    let lineStart = 0;
    for (let nl = buf.indexOf(0x0a); nl !== -1; nl = buf.indexOf(0x0a, lineStart)) {
      indexLine(index, buf.toString("utf-8", lineStart, nl), base + lineStart, nl - lineStart);
      lineStart = nl + 1;
    }
    carry = Buffer.from(buf.subarray(lineStart));
    carryStart = base + lineStart;
    pos += n;
    index.offset = carryStart;
  }
}

/** Bring `index` up to date with its file (rebuilding it if the file was replaced or shrank). */
function refresh(index: FileIndex): void {
  let fd: number;
  try {
    fd = openSync(index.filePath, "r");
  } catch {
    resetIndex(index, -1, -1);
    return;
  }
  try {
    const st = fstatSync(fd);
    if (index.dev !== st.dev || index.ino !== st.ino || st.size < index.offset) {
      resetIndex(index, st.dev, st.ino);
    }
    if (st.size > index.offset) {
      catchUp(index, fd, st.size);
    }
  } finally {
    closeSync(fd);
  }
}

function lookup(index: FileIndex, key: string): MemoryEvent | undefined {
  const pending = index.pending.get(key);
  if (pending) {
    return pending;
  }
  const slot = index.slots.get(key);
  if (slot === undefined) {
    return undefined;
  }
  const event = readEventAt(index.filePath, index.starts[slot]!, index.lengths[slot]!);
  if (event && typeof event.content === "string" && storedEventKey(event) === key) {
    return event;
  }
  // The line no longer holds that event (the file was rewritten in place): index it again.
  resetIndex(index, -1, -1);
  refresh(index);
  const again = index.slots.get(key);
  if (again === undefined) {
    return undefined;
  }
  const reread = readEventAt(index.filePath, index.starts[again]!, index.lengths[again]!);
  return reread && typeof reread.content === "string" && storedEventKey(reread) === key
    ? reread
    : undefined;
}

function createView(index: FileIndex): StoreContentIndex {
  const view: StoreContentIndex = {
    get: (key) => lookup(index, key),
    has: (key) => index.pending.has(key) || index.slots.has(key),
    set(key, event) {
      if (!index.slots.has(key)) {
        index.pending.set(key, event);
      }
      return view;
    },
    get size() {
      let size = index.slots.size;
      for (const key of index.pending.keys()) {
        size += index.slots.has(key) ? 0 : 1;
      }
      return size;
    },
    *values() {
      for (const key of index.slots.keys()) {
        const event = lookup(index, key);
        if (event) {
          yield event;
        }
      }
      for (const event of index.pending.values()) {
        yield event;
      }
    },
  };
  return view;
}

/**
 * The content index of the store file at `filePath`.
 *
 * Kept per process and caught up from the last byte read on every call, so a long archive is
 * read once rather than once per compaction. A file that shrank or was replaced (a cleanup
 * rewrites a store by rename) is read again from the start. A last line without its newline is a
 * write still in progress and is left for the next call. A caller that appends should `set` the
 * event it wrote; the next catch-up then sees that line and keeps the entry already there.
 *
 * FORK 2026-12-09 (gateway-memory lane BOUNDS): it held every distinct event of the file parsed
 * (the 71 MB `compaction` archive: ~60-100 MB of heap, never freed). It now holds the key and the
 * line's (offset, length); `get` reads that line. A file not used for CONTENT_INDEX_IDLE_MS, or
 * beyond the derived byte budget, is dropped and rebuilt by its next writer.
 */
export function storeContentIndex(filePath: string, nowMs: number = Date.now()): StoreContentIndex {
  let index = indexes.get(filePath);
  if (!index) {
    const created: FileIndex = {
      filePath,
      dev: -1,
      ino: -1,
      offset: 0,
      slots: new Map(),
      starts: [],
      lengths: [],
      pending: new Map(),
      keyChars: 0,
      lastUsedMs: nowMs,
      view: undefined as unknown as StoreContentIndex,
    };
    created.view = createView(created);
    index = created;
  } else {
    indexes.delete(filePath); // re-inserted below: the map stays in least-recently-used order
  }
  index.lastUsedMs = nowMs;
  indexes.set(filePath, index);
  refresh(index);
  sweep(nowMs, filePath);
  return index.view;
}
