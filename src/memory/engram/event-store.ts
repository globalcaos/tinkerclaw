/**
 * ENGRAM Phase 1A: Core event store.
 * Append-only JSONL storage for memory events.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  type Stats,
} from "node:fs";
import { join, dirname } from "node:path";
import { registerCache } from "../../infra/cache-accounting.js";
import type { MemoryEvent, EventKind } from "./event-types.js";

// ULID-like ID generator (time-sortable, monotonic within ms)
let lastTime = 0;
let lastSeq = 0;
const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function encodeTime(time: number, len: number): string {
  let str = "";
  let t = time;
  for (let i = len; i > 0; i--) {
    const mod = t % 32;
    str = ENCODING[mod] + str;
    t = Math.floor(t / 32);
  }
  return str;
}

function randomPart(len: number): string {
  let str = "";
  for (let i = 0; i < len; i++) {
    str += ENCODING[Math.floor(Math.random() * 32)];
  }
  return str;
}

export function generateULID(): string {
  const now = Date.now();
  if (now === lastTime) {
    lastSeq++;
  } else {
    lastTime = now;
    lastSeq = 0;
  }
  // 10 chars time + 2 chars seq + 4 chars random (seq before random for monotonicity)
  const timePart = encodeTime(now, 10);
  const seqPart = encodeTime(lastSeq, 4);
  const randPart = randomPart(2);
  return timePart + seqPart + randPart;
}

/**
 * Simple token estimator (~4 chars per token for English text).
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface EventStoreOptions {
  baseDir: string;
  sessionKey: string;
  /**
   * FORK 2026-11-29: a file at least this large is not held parsed (see `EventSnapshot`). Default
   * `resolveEventCacheMaxBytes()`.
   */
  maxCachedBytes?: number;
}

/**
 * FORK 2026-11-29 (gateway-memory lane): what a search needs of the whole store, without the store
 * holding every event parsed: how many there are, their fingerprint (fts-worker-core.ts) and the
 * event at a position, read from the file when asked. `at` returns undefined when the file no
 * longer holds that event there; the caller treats that as a changed snapshot.
 */
export interface EventSnapshot {
  readonly length: number;
  /** Folds `(id, content length)` of each event in order into `h`, as `extendFingerprint` does. */
  fold(h: number, step: (h: number, id: string, contentLength: number) => number): number;
  at(pos: number): MemoryEvent | undefined;
}

export interface EventStore {
  append(event: Omit<MemoryEvent, "id" | "timestamp">): MemoryEvent;
  appendRaw(event: MemoryEvent): void;
  readAll(): MemoryEvent[];
  readByKind(kind: EventKind): MemoryEvent[];
  readRange(startTurnId: number, endTurnId: number): MemoryEvent[];
  readById(id: string): MemoryEvent | undefined;
  count(): number;
  /**
   * FORK 2026-11-28: bring a loaded store up to date with what another process appended, reading
   * only the new bytes. A file that shrank, was replaced or was rewritten in place is read again in
   * full on the next read. A no-op before the first read.
   */
  syncFromDisk?(): void;
  /** FORK 2026-11-29: see EventSnapshot. */
  snapshot?(): EventSnapshot;
  readonly filePath: string;
  readonly sessionKey: string;
}

function eventFilePath(baseDir: string, sessionKey: string): string {
  return join(baseDir, "events", `${sessionKey}.jsonl`);
}

/**
 * FORK 2026-11-29 (gateway-memory lane): an event file at least this large is indexed, not held
 * parsed. The shared experience log reached 147 MB and every reader kept all of it parsed for the
 * life of the process, although the gateway's hot path only counts it, fingerprints it and reads
 * the top hits the FTS worker (which keeps its own parsed copy) returns. Overridable in bytes by
 * OPENCLAW_ENGRAM_EVENT_CACHE_MAX_BYTES; per-session stores (a few MB) stay parsed as before.
 */
export const ENGRAM_EVENT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const ENGRAM_EVENT_CACHE_MAX_BYTES_ENV = "OPENCLAW_ENGRAM_EVENT_CACHE_MAX_BYTES";

export function resolveEventCacheMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[ENGRAM_EVENT_CACHE_MAX_BYTES_ENV]?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : ENGRAM_EVENT_CACHE_MAX_BYTES;
}

/** Bytes read at once when an indexed store reads its lines. */
const INDEX_READ_BYTES = 8 * 1024 * 1024;

/**
 * One line per event: where its text is in the file and the two fields a snapshot's fingerprint
 * needs. Parallel arrays that only grow, so a snapshot that captured them and a length stays valid
 * while events are appended; a reload replaces them.
 */
interface LineIndex {
  starts: number[];
  ends: number[];
  ids: unknown[];
  contentLengths: number[];
}

function contentLengthOf(event: MemoryEvent): number {
  return typeof event.content === "string" ? event.content.length : -1;
}

// FORK 2026-11-29: every live store, held weakly, for its diag.caches row.
type StoreHeld = () => { parsedBytes: number; indexedLines: number; lean: boolean };
const storeStats = new WeakMap<EventStore, StoreHeld>();
const liveStores = new Set<WeakRef<EventStore>>();

export function createEventStore(options: EventStoreOptions): EventStore {
  const filePath = eventFilePath(options.baseDir, options.sessionKey);
  mkdirSync(dirname(filePath), { recursive: true });
  const maxCachedBytes = options.maxCachedBytes ?? resolveEventCacheMaxBytes();

  let cache: MemoryEvent[] | null = null;
  // FORK 2026-11-29: set instead of `cache` when the file is at least maxCachedBytes.
  let index: LineIndex | null = null;
  // FORK 2026-11-28: how much of the file `cache` holds (bytes up to the end of its last line), the
  // file's inode, and the bytes just before that offset, so syncFromDisk can append what is new.
  let cacheBytes = 0;
  let cacheIno = -1;
  let guard: Buffer = Buffer.alloc(0);
  const GUARD_BYTES = 64;

  function readBytes(start: number, end: number): Buffer {
    const fd = openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(Math.max(0, end - start));
      const n = buf.length > 0 ? readSync(fd, buf, 0, buf.length, start) : 0;
      return buf.subarray(0, n);
    } finally {
      closeSync(fd);
    }
  }

  function parseLines(text: string): MemoryEvent[] {
    return text
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as MemoryEvent);
  }

  function forget(): void {
    cache = null;
    index = null;
  }

  function loadCache(): MemoryEvent[] {
    if (cache) {
      return cache;
    }
    if (!existsSync(filePath)) {
      cache = [];
      cacheBytes = 0;
      cacheIno = -1;
      guard = Buffer.alloc(0);
      return cache;
    }
    const ino = statSync(filePath).ino;
    const raw = readFileSync(filePath);
    cache = parseLines(raw.toString("utf-8"));
    cacheBytes = raw.length;
    cacheIno = ino;
    guard = Buffer.from(raw.subarray(Math.max(0, raw.length - GUARD_BYTES)));
    return cache;
  }

  /**
   * FORK 2026-11-29: the lines of [from, to) of the file, each with its byte range, in pieces of
   * INDEX_READ_BYTES. `final` says whether the last line may lack its newline (a full read takes
   * it, as parseLines does; a tail read leaves it for later). Splits as parseLines does: empty
   * lines dropped, whitespace trimmed only at the ends of the whole text, any other line given to
   * JSON.parse as is.
   */
  function scanLines(
    from: number,
    to: number,
    final: boolean,
    onLine: (event: MemoryEvent, start: number, end: number) => void,
  ): number {
    const fd = openSync(filePath, "r");
    let blankRun = false;
    let seenContent = false;
    const take = (text: string, start: number, end: number) => {
      const line = seenContent ? text : text.trimStart();
      if (line === "") {
        return;
      }
      if (line.length !== text.length) {
        start += Buffer.byteLength(text.slice(0, text.length - line.length), "utf-8");
      }
      if (line.trim() === "") {
        blankRun = true; // only legal at the very end, where the whole-text trim removes it
        return;
      }
      if (blankRun) {
        JSON.parse(" "); // what parseLines meets on a whitespace line between two events
      }
      seenContent = true;
      onLine(JSON.parse(line) as MemoryEvent, start, end);
    };
    try {
      let pos = from;
      let carry = Buffer.alloc(0);
      let carryStart = from;
      while (pos < to) {
        const want = Math.min(INDEX_READ_BYTES, to - pos);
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
          take(buf.toString("utf-8", lineStart, nl), base + lineStart, base + nl);
          lineStart = nl + 1;
        }
        carry = Buffer.from(buf.subarray(lineStart));
        carryStart = base + lineStart;
        pos += n;
      }
      if (!final) {
        return carryStart;
      }
      if (carry.length > 0) {
        const text = carry.toString("utf-8").trimEnd();
        if (text !== "") {
          take(text, carryStart, carryStart + Buffer.byteLength(text, "utf-8"));
        }
      }
      return pos;
    } finally {
      closeSync(fd);
    }
  }

  function loadIndex(size: number, ino: number): LineIndex {
    const built: LineIndex = { starts: [], ends: [], ids: [], contentLengths: [] };
    const end = scanLines(0, size, true, (event, start, stop) => {
      built.starts.push(start);
      built.ends.push(stop);
      built.ids.push(event.id);
      built.contentLengths.push(contentLengthOf(event));
    });
    index = built;
    cacheBytes = end;
    cacheIno = ino;
    guard = readBytes(Math.max(0, end - GUARD_BYTES), end);
    return built;
  }

  /** Loads the store: parsed when small, indexed when at least maxCachedBytes. */
  function ensureLoaded(): void {
    if (cache || index) {
      return;
    }
    let st: Stats | undefined;
    try {
      st = statSync(filePath);
    } catch {
      st = undefined;
    }
    if (st && st.size >= maxCachedBytes) {
      loadIndex(st.size, st.ino);
      return;
    }
    loadCache();
  }

  /** The event an indexed line holds, or undefined when the line no longer holds it. */
  function parseIndexed(
    buf: Buffer,
    at: LineIndex,
    i: number,
    base: number,
  ): MemoryEvent | undefined {
    try {
      const event = JSON.parse(
        buf.toString("utf-8", at.starts[i]! - base, at.ends[i]! - base),
      ) as MemoryEvent;
      return event !== null &&
        typeof event === "object" &&
        event.id === at.ids[i] &&
        contentLengthOf(event) === at.contentLengths[i]
        ? event
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Every indexed event, read from the file; null when a line no longer matches its entry. */
  function readIndexed(at: LineIndex, length: number): MemoryEvent[] | null {
    const out: MemoryEvent[] = [];
    let i = 0;
    while (i < length) {
      let j = i + 1;
      while (j < length && at.ends[j]! - at.starts[i]! <= INDEX_READ_BYTES) {
        j++;
      }
      const base = at.starts[i]!;
      const buf = readBytes(base, at.ends[j - 1]!);
      for (let k = i; k < j; k++) {
        const event = parseIndexed(buf, at, k, base);
        if (!event) {
          return null;
        }
        out.push(event);
      }
      i = j;
    }
    return out;
  }

  /** All events, parsed (a copy of the cache, or a fresh read of an indexed store). */
  function allEvents(): MemoryEvent[] {
    ensureLoaded();
    if (cache) {
      return cache;
    }
    const read = readIndexed(index!, index!.ids.length);
    if (read) {
      return read;
    }
    // The file changed under the index without a sync noticing (rewritten in place): read again.
    forget();
    ensureLoaded();
    return (
      cache ??
      readIndexed(index!, index!.ids.length) ??
      parseLines(readFileSync(filePath).toString("utf-8"))
    );
  }

  /** After this process appended `line`: account for it, or forget the cache if others wrote too. */
  function noteOwnAppend(line: string, event: MemoryEvent): void {
    if (!cache && !index) {
      return;
    }
    const bytes = Buffer.from(line, "utf-8");
    try {
      const st = statSync(filePath);
      if ((cacheIno === -1 || st.ino === cacheIno) && st.size === cacheBytes + bytes.length) {
        if (cache) {
          cache.push(event);
        } else if (index) {
          index.starts.push(cacheBytes);
          index.ends.push(cacheBytes + bytes.length - 1);
          index.ids.push(event.id);
          index.contentLengths.push(contentLengthOf(event));
        }
        cacheBytes = st.size;
        cacheIno = st.ino;
        guard = Buffer.concat([guard, bytes]).subarray(-GUARD_BYTES);
        if (cache && cacheBytes >= maxCachedBytes) {
          cache = null; // grown past the cap: indexed from the next read
        }
        return;
      }
    } catch {
      // fall through: read it all again next time
    }
    forget();
  }

  function syncFromDisk(): void {
    if (!cache && !index) {
      return;
    }
    let size: number;
    let ino: number;
    try {
      const st = statSync(filePath);
      size = st.size;
      ino = st.ino;
    } catch {
      forget();
      return;
    }
    if (
      (cacheIno !== -1 && ino !== cacheIno) ||
      size < cacheBytes ||
      !readBytes(Math.max(0, cacheBytes - guard.length), cacheBytes).equals(guard)
    ) {
      forget();
      return;
    }
    if (size === cacheBytes) {
      return;
    }
    if (index) {
      // FORK 2026-11-29: an indexed store indexes the appended lines, as the cache parses them.
      const at = index;
      const added: Array<[MemoryEvent, number, number]> = [];
      let complete: number;
      try {
        complete = scanLines(cacheBytes, size, false, (event, start, end) => {
          added.push([event, start, end]);
        });
      } catch {
        forget();
        return;
      }
      if (complete === cacheBytes) {
        return; // a line still being written; it is read once its newline lands
      }
      for (const [event, start, end] of added) {
        at.starts.push(start);
        at.ends.push(end);
        at.ids.push(event.id);
        at.contentLengths.push(contentLengthOf(event));
      }
      cacheBytes = complete;
      cacheIno = ino;
      guard = readBytes(Math.max(0, complete - GUARD_BYTES), complete);
      return;
    }
    const added = readBytes(cacheBytes, size);
    const lastNewline = added.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      return; // a line still being written; it is read once its newline lands
    }
    const complete = added.subarray(0, lastNewline + 1);
    try {
      cache!.push(...parseLines(complete.toString("utf-8")));
    } catch {
      cache = null;
      return;
    }
    cacheBytes += complete.length;
    cacheIno = ino;
    guard = Buffer.concat([guard, complete]).subarray(-GUARD_BYTES);
    if (cacheBytes >= maxCachedBytes) {
      cache = null; // grown past the cap: indexed from the next read
    }
  }

  function snapshot(): EventSnapshot {
    ensureLoaded();
    if (cache) {
      const events = [...cache];
      return {
        length: events.length,
        fold: (h, step) => {
          let out = h;
          for (const event of events) {
            out = step(out, String(event.id), contentLengthOf(event));
          }
          return out;
        },
        at: (pos) => events[pos],
      };
    }
    const at = index!;
    const length = at.ids.length;
    return {
      length,
      fold: (h, step) => {
        let out = h;
        for (let i = 0; i < length; i++) {
          out = step(out, String(at.ids[i]), at.contentLengths[i]!);
        }
        return out;
      },
      at: (pos) => {
        if (pos < 0 || pos >= length) {
          return undefined;
        }
        try {
          return parseIndexed(readBytes(at.starts[pos]!, at.ends[pos]!), at, pos, at.starts[pos]!);
        } catch {
          return undefined;
        }
      },
    };
  }

  const store: EventStore = {
    filePath,
    sessionKey: options.sessionKey,

    append(partial: Omit<MemoryEvent, "id" | "timestamp">): MemoryEvent {
      const event: MemoryEvent = {
        id: generateULID(),
        timestamp: new Date().toISOString(),
        ...partial,
      };
      const line = JSON.stringify(event) + "\n";
      appendFileSync(filePath, line);
      noteOwnAppend(line, event);
      return event;
    },

    appendRaw(event: MemoryEvent): void {
      const line = JSON.stringify(event) + "\n";
      appendFileSync(filePath, line);
      noteOwnAppend(line, event);
    },

    readAll(): MemoryEvent[] {
      const events = allEvents();
      return events === cache ? [...events] : events;
    },

    readByKind(kind: EventKind): MemoryEvent[] {
      return allEvents().filter((e) => e.kind === kind);
    },

    readRange(startTurnId: number, endTurnId: number): MemoryEvent[] {
      return allEvents().filter((e) => e.turnId >= startTurnId && e.turnId <= endTurnId);
    },

    readById(id: string): MemoryEvent | undefined {
      ensureLoaded();
      if (cache) {
        return cache.find((e) => e.id === id);
      }
      const at = index!;
      const pos = at.ids.indexOf(id);
      if (pos === -1) {
        return undefined;
      }
      const event = snapshot().at(pos);
      return event ?? allEvents().find((e) => e.id === id);
    },

    count(): number {
      ensureLoaded();
      return cache ? cache.length : index!.ids.length;
    },

    syncFromDisk,
    snapshot,
  };
  storeStats.set(store, () => ({
    parsedBytes: cache ? cacheBytes : 0,
    indexedLines: index ? index.ids.length : 0,
    lean: index !== null,
  }));
  liveStores.add(new WeakRef(store));
  return store;
}

// FORK 2026-11-29: diag.caches row for every live event store (held weakly: a store dropped by
// its owner leaves the table at the next GC).
registerCache("engram.event-stores", () => {
  let parsedBytes = 0;
  let parsed = 0;
  let lean = 0;
  let lines = 0;
  for (const ref of liveStores) {
    const store = ref.deref();
    const report = store && storeStats.get(store);
    if (!report) {
      liveStores.delete(ref);
      continue;
    }
    const held = report();
    parsedBytes += held.parsedBytes;
    parsed += held.parsedBytes > 0 ? 1 : 0;
    lean += held.lean ? 1 : 0;
    lines += held.indexedLines;
  }
  return {
    entries: liveStores.size,
    bytes: parsedBytes,
    bytesBasis: "file",
    limitBytes: null,
    note:
      `${parsed} held parsed (each under ${Math.round(resolveEventCacheMaxBytes() / (1024 * 1024))} MB), ` +
      `${lean} indexed (${lines} lines, read on demand)`,
  };
});
