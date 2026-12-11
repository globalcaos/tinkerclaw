/**
 * ENGRAM Phase 1A: Core event store.
 * Append-only JSONL storage for memory events.
 */

import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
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
  /**
   * FORK 2026-12-09: what this store holds in RAM, in bytes (an estimate of its line index; 0
   * before the first read). Cheap: a holder that bounds its stores by bytes calls it per sweep.
   */
  heldBytes?(): number;
  readonly filePath: string;
  readonly sessionKey: string;
}

function eventFilePath(baseDir: string, sessionKey: string): string {
  return join(baseDir, "events", `${sessionKey}.jsonl`);
}

/** Bytes read at once when a store scans or reads its lines. */
const INDEX_READ_BYTES = 8 * 1024 * 1024;

/**
 * FORK 2026-12-09: heap bytes one indexed line costs beyond its id's characters: three small
 * numbers in packed arrays, the id array slot and the id string's header, with array growth
 * slack. Measured: 6.2 MiB retained for an 87k-line index with 16-char ids, ~74 B a line (see
 * memory-layout.md, "Gateway RAM: bounded per-session memory"); an estimate for diag.caches and
 * for holders that bound stores by bytes.
 */
export const EVENT_INDEX_BYTES_PER_LINE = 58;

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
  /** Sum of the ids' lengths, for heldBytes. */
  idChars: number;
}

function contentLengthOf(event: MemoryEvent): number {
  return typeof event.content === "string" ? event.content.length : -1;
}

function idCharsOf(id: unknown): number {
  return typeof id === "string" ? id.length : 0;
}

// FORK 2026-11-29: every live store, held weakly, for its diag.caches row.
type StoreHeld = () => { indexedLines: number; heldBytes: number };
const storeStats = new WeakMap<EventStore, StoreHeld>();
const liveStores = new Set<WeakRef<EventStore>>();
let storesSincePrune = 0;

/** Drop the refs of stores already collected, so the set tracks live stores, not every store made. */
function pruneLiveStores(): void {
  for (const ref of liveStores) {
    if (!ref.deref()) {
      liveStores.delete(ref);
    }
  }
}

/**
 * FORK 2026-12-09 (gateway-memory lane BOUNDS): a store never holds its events parsed. It keeps
 * a line index (offset, length, id and content length per event, ~58 bytes plus the id) and reads
 * the lines a caller asks for by range. It used to hold every file under 32 MB parsed for the life
 * of the process: each session the gateway touched since its start kept its whole event log on
 * the heap (2-3x the file), and the ingestion and search memos keyed on those objects kept it
 * there. RAM is a cache over the file: the index is the small part, the file is the record.
 */
export function createEventStore(options: EventStoreOptions): EventStore {
  const filePath = eventFilePath(options.baseDir, options.sessionKey);
  mkdirSync(dirname(filePath), { recursive: true });

  let index: LineIndex | null = null;
  // FORK 2026-11-28: how much of the file `index` covers (bytes up to the end of its last line),
  // the file's inode, and the bytes just before that offset, so syncFromDisk can append what is new.
  let indexedBytes = 0;
  let indexedIno = -1;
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
    index = null;
  }

  function emptyIndex(): LineIndex {
    return { starts: [], ends: [], ids: [], contentLengths: [], idChars: 0 };
  }

  function pushLine(at: LineIndex, event: MemoryEvent, start: number, end: number): void {
    at.starts.push(start);
    at.ends.push(end);
    at.ids.push(event.id);
    at.contentLengths.push(contentLengthOf(event));
    at.idChars += idCharsOf(event.id);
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
    const built = emptyIndex();
    const end = scanLines(0, size, true, (event, start, stop) => {
      pushLine(built, event, start, stop);
    });
    index = built;
    indexedBytes = end;
    indexedIno = ino;
    guard = readBytes(Math.max(0, end - GUARD_BYTES), end);
    return built;
  }

  /** The line index, built from the file on first use (an absent file is an empty store). */
  function ensureIndex(): LineIndex {
    if (index) {
      return index;
    }
    let size: number;
    let ino: number;
    try {
      const st = statSync(filePath);
      size = st.size;
      ino = st.ino;
    } catch {
      index = emptyIndex();
      indexedBytes = 0;
      indexedIno = -1;
      guard = Buffer.alloc(0);
      return index;
    }
    return loadIndex(size, ino);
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

  /** All events, parsed fresh from the file: the caller owns the array and its objects. */
  function allEvents(): MemoryEvent[] {
    const at = ensureIndex();
    const read = readIndexed(at, at.ids.length);
    if (read) {
      return read;
    }
    // The file changed under the index without a sync noticing (rewritten in place): read again.
    forget();
    const again = ensureIndex();
    return (
      readIndexed(again, again.ids.length) ?? parseLines(readFileSync(filePath).toString("utf-8"))
    );
  }

  /** After this process appended `line`: index it, or forget the index if others wrote too. */
  function noteOwnAppend(line: string, event: MemoryEvent): void {
    if (!index) {
      return;
    }
    const bytes = Buffer.from(line, "utf-8");
    try {
      const st = statSync(filePath);
      if ((indexedIno === -1 || st.ino === indexedIno) && st.size === indexedBytes + bytes.length) {
        pushLine(index, event, indexedBytes, indexedBytes + bytes.length - 1);
        indexedBytes = st.size;
        indexedIno = st.ino;
        guard = Buffer.concat([guard, bytes]).subarray(-GUARD_BYTES);
        return;
      }
    } catch {
      // fall through: read it all again next time
    }
    forget();
  }

  function syncFromDisk(): void {
    if (!index) {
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
      (indexedIno !== -1 && ino !== indexedIno) ||
      size < indexedBytes ||
      !readBytes(Math.max(0, indexedBytes - guard.length), indexedBytes).equals(guard)
    ) {
      forget();
      return;
    }
    if (size === indexedBytes) {
      return;
    }
    // FORK 2026-11-29: index the appended lines only.
    const at = index;
    const added: Array<[MemoryEvent, number, number]> = [];
    let complete: number;
    try {
      complete = scanLines(indexedBytes, size, false, (event, start, end) => {
        added.push([event, start, end]);
      });
    } catch {
      forget();
      return;
    }
    if (complete === indexedBytes) {
      return; // a line still being written; it is read once its newline lands
    }
    for (const [event, start, end] of added) {
      pushLine(at, event, start, end);
    }
    indexedBytes = complete;
    indexedIno = ino;
    guard = readBytes(Math.max(0, complete - GUARD_BYTES), complete);
  }

  function snapshot(): EventSnapshot {
    const at = ensureIndex();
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

  function heldBytes(): number {
    return index ? index.ids.length * EVENT_INDEX_BYTES_PER_LINE + index.idChars : 0;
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
      return allEvents();
    },

    readByKind(kind: EventKind): MemoryEvent[] {
      return allEvents().filter((e) => e.kind === kind);
    },

    readRange(startTurnId: number, endTurnId: number): MemoryEvent[] {
      return allEvents().filter((e) => e.turnId >= startTurnId && e.turnId <= endTurnId);
    },

    readById(id: string): MemoryEvent | undefined {
      const at = ensureIndex();
      const pos = at.ids.indexOf(id);
      if (pos === -1) {
        return undefined;
      }
      const event = snapshot().at(pos);
      return event ?? allEvents().find((e) => e.id === id);
    },

    count(): number {
      return ensureIndex().ids.length;
    },

    syncFromDisk,
    snapshot,
    heldBytes,
  };
  storeStats.set(store, () => ({
    indexedLines: index ? index.ids.length : 0,
    heldBytes: heldBytes(),
  }));
  liveStores.add(new WeakRef(store));
  if (++storesSincePrune >= 256) {
    storesSincePrune = 0;
    pruneLiveStores();
  }
  return store;
}

// FORK 2026-11-29: diag.caches row for every live event store (held weakly: a store dropped by
// its owner leaves the table at the next GC). FORK 2026-12-09: no store holds events parsed; the
// bytes are the line indexes' estimate.
registerCache("engram.event-stores", () => {
  let bytes = 0;
  let loaded = 0;
  let lines = 0;
  for (const ref of liveStores) {
    const store = ref.deref();
    const report = store && storeStats.get(store);
    if (!report) {
      liveStores.delete(ref);
      continue;
    }
    const held = report();
    bytes += held.heldBytes;
    loaded += held.heldBytes > 0 ? 1 : 0;
    lines += held.indexedLines;
  }
  return {
    entries: liveStores.size,
    bytes,
    bytesBasis: "estimate",
    limitBytes: null,
    note:
      `${loaded} indexed (${lines} lines, ~${EVENT_INDEX_BYTES_PER_LINE} B/line + id), ` +
      "none held parsed; events read from the file by range",
  };
});
