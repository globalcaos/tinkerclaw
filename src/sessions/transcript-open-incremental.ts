/**
 * FORK 2026-12-25 (s20, card t-mxx0ssfqazlu): the run-side open of a big transcript without
 * freezing the gateway's event loop.
 *
 * pi's SessionManager constructor reads and JSON-parses the WHOLE transcript synchronously. On a
 * 264 MB mega-chat that froze the loop 3.5-8.2 s on every run (19 times in 2 h on 25 Dec), and a
 * second multi-second freeze followed each one (the parse makes ~0.5 GB of short-lived garbage).
 *
 * What this does instead, for files of at least `minBytes`:
 * 1. Parses the file in time slices (`sliceMs`), yielding to the loop between them, with exactly
 *    pi's line rules (see `parseLines`).
 * 2. Keeps the parsed entries in a private per-file cache. The next open checks that the parsed
 *    prefix is untouched (same device and inode, file not shorter, and a SHA-256 of every byte of
 *    the prefix, read in slices) and parses only the bytes appended since. The hash is taken from
 *    the same bytes the parse read, so a rewrite during an open cannot pair old entries with a new
 *    hash. A full hash and not samples: the secret scrubber rewrites a line in place at the same
 *    length. The last non-blank line is never cached: its parse depends on being last (pi trims
 *    the whole file) and it may be torn. `forgetTranscriptOpenCache` drops a file at once; the
 *    gateway's rewrite watcher calls it.
 * 3. Gives every run its OWN copy of the entries: a structural copy that rebuilds objects and
 *    arrays and shares only strings (immutable). Runs edit messages in place (for example
 *    `enforceToolResultLimitInPlace` in tool-result-context-guard.ts truncates tool results), so
 *    sharing objects with the cache would leak one run's edits into the next run's context.
 * 4. Builds pi's own SessionManager from those entries with the same steps as its
 *    `setSessionFile` (header id, `_buildIndex`, `flushed = true`).
 * 5. Gives every manager it returns a linear `getBranch`: pi's builds the path with `unshift`,
 *    which is quadratic (313 ms per run on a 31,710-entry path, Spark, 25 Dec).
 *
 * Anything it cannot prove identical (a header that pi would reject or migrate, a SessionManager
 * that is not pi's class, any error) goes to the old synchronous `openSessionManagerOnce`.
 * Appends still go through pi's manager into the same file; other readers of the file are
 * untouched.
 */
import { createHash, type Hash } from "node:crypto";
import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { registerCache } from "../infra/cache-accounting.js";
import { openSessionManagerOnce } from "./transcript-open-once.js";
import { PI_SESSION_VERSION } from "./transcript-tail.js";

type Entry = Record<string, unknown>;

/** pi internals the open replays from `setSessionFile` (session-manager.js, pi 0.70.5). */
type PiManagerInternals = {
  sessionFile: string;
  sessionId: string;
  fileEntries: Entry[];
  flushed: boolean;
  _buildIndex: () => void;
};

type SessionManagerCtor = {
  new (
    cwd: string,
    sessionDir: string,
    sessionFile: string | undefined,
    persist: boolean,
  ): SessionManager;
  prototype?: { setSessionFile?: unknown; _buildIndex?: unknown };
};

type CachedTranscript = {
  dev: number;
  ino: number;
  /** Byte offset just after the last cached line's newline. Always > 0 for a cached file. */
  committedEnd: number;
  /** Cache-owned parsed entries of [0, committedEnd). Never handed to a run. */
  entries: Entry[];
  /** SHA-256 (hex) of the bytes [0, committedEnd). */
  fingerprint: string;
  lastUsed: number;
};

export type TranscriptOpenOptions = {
  /** Files below this size keep the old synchronous open. */
  minBytes?: number;
  /** Longest stretch of synchronous work between yields, in ms. */
  sliceMs?: number;
  /** Cache budget in transcript bytes; 0 disables the cache (the open still yields). */
  cacheBytes?: number;
};

const DEFAULT_MIN_BYTES = 8 * 1024 * 1024;
const DEFAULT_SLICE_MS = 12;
const DEFAULT_CACHE_MB = 512;
const CACHE_IDLE_MS = 30 * 60 * 1000;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const HASH_CHUNK_BYTES = 1024 * 1024;

export const transcriptOpenStats = {
  /** Opens served by this module (cold or warm). */
  opens: 0,
  /** Opens that parsed the file from byte 0. */
  coldParses: 0,
  /** Opens that reused the cache and parsed only the appended bytes. */
  warmOpens: 0,
  /** Opens handed to the old synchronous path, by reason. */
  fallbacks: {} as Record<string, number>,
  /** Bytes read and parsed by the last open. */
  lastBytesParsed: 0,
  /** Loop yields during the last open. */
  lastYields: 0,
  /** Longest synchronous stretch between yields during the last open, in ms. */
  lastMaxSliceMs: 0,
};

const cache = new Map<string, CachedTranscript>();
let idleTimer: NodeJS.Timeout | undefined;
let cacheEvictions = 0;

registerCache("transcript-open.parsed-prefix", () => {
  let bytes = 0;
  for (const rec of cache.values()) {
    bytes += rec.committedEnd;
  }
  return {
    entries: cache.size,
    bytes,
    limitBytes: resolveCacheBytes(),
    bytesBasis: "file",
    hits: transcriptOpenStats.warmOpens,
    misses: transcriptOpenStats.coldParses,
    evictions: cacheEvictions,
    note: "parsed prefixes of big transcripts for the run-side open; the heap holds about 1.8x the file bytes",
  };
});

export function __resetTranscriptOpenCacheForTest(): void {
  cache.clear();
  cacheEvictions = 0;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  transcriptOpenStats.opens = 0;
  transcriptOpenStats.coldParses = 0;
  transcriptOpenStats.warmOpens = 0;
  transcriptOpenStats.fallbacks = {};
  transcriptOpenStats.lastBytesParsed = 0;
  transcriptOpenStats.lastYields = 0;
  transcriptOpenStats.lastMaxSliceMs = 0;
}

/**
 * Drops the cached parse of one transcript. For a writer that changed bytes already parsed (the
 * secret scrubber's same-length rewrite); the next open hashes the prefix anyway, this only saves
 * that read and frees the memory at once.
 */
export function forgetTranscriptOpenCache(sessionFile: string): void {
  cache.delete(path.resolve(sessionFile));
}

/** Cached transcripts and their byte cost (tests and diagnostics). */
export function transcriptOpenCacheSnapshot(): Array<{ file: string; committedEnd: number }> {
  return [...cache.entries()].map(([file, rec]) => ({ file, committedEnd: rec.committedEnd }));
}

function resolveCacheBytes(options?: TranscriptOpenOptions): number {
  if (typeof options?.cacheBytes === "number") {
    return Math.max(0, options.cacheBytes);
  }
  const raw = process.env.OPENCLAW_TRANSCRIPT_OPEN_CACHE_MB;
  const mb = raw === undefined || raw.trim() === "" ? DEFAULT_CACHE_MB : Number(raw);
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : 0;
}

function noteFallback(reason: string): void {
  transcriptOpenStats.fallbacks[reason] = (transcriptOpenStats.fallbacks[reason] ?? 0) + 1;
}

/** Yields to the event loop once the current slice is over budget. */
class Slicer {
  private started = performance.now();
  yields = 0;
  maxSliceMs = 0;
  constructor(private readonly sliceMs: number) {}
  async maybeYield(): Promise<void> {
    const elapsed = performance.now() - this.started;
    if (elapsed < this.sliceMs) {
      return;
    }
    this.maxSliceMs = Math.max(this.maxSliceMs, elapsed);
    this.yields++;
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.started = performance.now();
  }
  finish(): void {
    this.maxSliceMs = Math.max(this.maxSliceMs, performance.now() - this.started);
  }
}

type ParsedRegion = {
  /** Entries of every line from the region start, in file order (pi's skip rules applied). */
  entries: Entry[];
  /** How many of `entries` come from lines before the last non-blank line (cacheable). */
  committedCount: number;
  /** Byte offset (absolute) where the last non-blank line starts; = start when there is none. */
  committedEnd: number;
  bytesRead: number;
};

const digestOf = (hash: Hash): string => hash.copy().digest("hex");

/** Feeds [from, to) of the file into `hash`. False when the file ends before `to`. */
async function hashRange(
  handle: FileHandle,
  hash: Hash,
  from: number,
  to: number,
  slicer: Slicer,
): Promise<boolean> {
  const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(1, to - from)));
  let offset = from;
  while (offset < to) {
    const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, to - offset), offset);
    if (bytesRead <= 0) {
      return false;
    }
    hash.update(buf.subarray(0, bytesRead));
    offset += bytesRead;
    await slicer.maybeYield();
  }
  return true;
}

/**
 * Reads [start, end) of the file and parses it line by line with pi's rules.
 *
 * pi (`loadEntriesFromFile`): `content.trim().split("\n")`, skip lines whose `trim()` is empty,
 * `JSON.parse` the rest and skip the ones that throw. Per raw line that is: the first non-blank
 * line of the FILE is `trimStart()`ed, the last non-blank line `trimEnd()`ed, every other line
 * is parsed as is. Splitting the bytes on 0x0A and decoding each line alone gives the same
 * strings as decoding the whole file first, because 0x0A is never part of a multi-byte UTF-8
 * sequence. `sawContent` says whether the first non-blank line of the file lies before `start`.
 *
 * `hash` holds the state for [0, start) and leaves holding [0, committedEnd): every byte read is
 * kept until a later non-blank line commits it, then hashed.
 */
async function parseRegion(
  handle: FileHandle,
  start: number,
  end: number,
  sawContent: boolean,
  slicer: Slicer,
  hash: Hash,
): Promise<ParsedRegion> {
  const entries: Entry[] = [];
  // The last non-blank line is held back until we know a later non-blank line exists.
  let pending: { text: string; start: number } | undefined;
  let lastCommittedEnd = start;
  let committedCount = 0;
  let firstContent = !sawContent;
  // Raw bytes read but not yet hashed, in file order, from `tailStart`.
  const tail: Buffer[] = [];
  let tailStart = start;
  const hashUpTo = (to: number) => {
    while (tail.length > 0 && tailStart < to) {
      const head = tail[0];
      const take = Math.min(head.length, to - tailStart);
      hash.update(take === head.length ? head : head.subarray(0, take));
      if (take === head.length) {
        tail.shift();
      } else {
        tail[0] = head.subarray(take);
      }
      tailStart += take;
    }
  };

  const parseInto = (text: string) => {
    try {
      entries.push(JSON.parse(text) as Entry);
    } catch {
      // Skip malformed lines, as pi does.
    }
  };
  const takeLine = (text: string, lineStart: number) => {
    if (!text.trim()) {
      return;
    }
    if (pending) {
      parseInto(pending.text);
      committedCount = entries.length;
      lastCommittedEnd = lineStart;
      hashUpTo(lineStart);
    }
    pending = { text: firstContent ? text.trimStart() : text, start: lineStart };
    firstContent = false;
  };

  let carry: Buffer | undefined;
  let carryStart = start;
  let offset = start;
  let bytesRead = 0;
  while (offset < end) {
    const want = Math.min(READ_CHUNK_BYTES, end - offset);
    // A fresh buffer per read: `tail` keeps views of it until they are hashed.
    const chunk = Buffer.allocUnsafe(want);
    const { bytesRead: got } = await handle.read(chunk, 0, want, offset);
    if (got <= 0) {
      break;
    }
    bytesRead += got;
    tail.push(chunk.subarray(0, got));
    let data = chunk.subarray(0, got);
    let dataStart = offset;
    if (carry) {
      data = Buffer.concat([carry, data]);
      dataStart = carryStart;
      carry = undefined;
    }
    offset += got;
    let lineStart = 0;
    for (;;) {
      const nl = data.indexOf(0x0a, lineStart);
      if (nl < 0) {
        break;
      }
      takeLine(data.toString("utf8", lineStart, nl), dataStart + lineStart);
      lineStart = nl + 1;
      await slicer.maybeYield();
    }
    if (lineStart < data.length) {
      // Copy, so the carry does not pin the whole chunk.
      carry = Buffer.from(data.subarray(lineStart));
      carryStart = dataStart + lineStart;
    }
  }
  if (carry) {
    takeLine(carry.toString("utf8"), carryStart);
  }
  if (pending) {
    parseInto(pending.text.trimEnd());
  }
  return { entries, committedCount, committedEnd: lastCommittedEnd, bytesRead };
}

/**
 * A copy of a JSON.parse result that shares no object or array with it. Strings, numbers,
 * booleans and null are immutable values and are shared; that is what keeps it cheap.
 */
function copyParsed(value: unknown): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      out.push(copyParsed(value[i]));
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const copied = copyParsed((value as Record<string, unknown>)[key]);
    if (key === "__proto__") {
      // JSON.parse makes an own "__proto__" property; a plain assignment would set the prototype.
      Object.defineProperty(out, key, {
        value: copied,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      out[key] = copied;
    }
  }
  return out;
}

function evictForBudget(budget: number, keep: string): void {
  let total = 0;
  for (const rec of cache.values()) {
    total += rec.committedEnd;
  }
  if (total <= budget) {
    return;
  }
  const byAge = [...cache.entries()]
    .filter(([file]) => file !== keep)
    .toSorted((a, b) => a[1].lastUsed - b[1].lastUsed);
  for (const [file, rec] of byAge) {
    if (total <= budget) {
      break;
    }
    cache.delete(file);
    cacheEvictions++;
    total -= rec.committedEnd;
  }
  if (total > budget && cache.delete(keep)) {
    cacheEvictions++;
  }
}

/**
 * Arms one timer for the moment the least recently used entry turns idle. A running timer is
 * never reset: resetting it on every open kept every idle entry alive while any big chat was in
 * use (review B1, 25 Dec). The sweep drops only entries idle for CACHE_IDLE_MS, then re-arms for
 * the oldest one left. An entry used again since the timer was armed only makes it fire early.
 */
function armIdleSweep(): void {
  if (idleTimer || cache.size === 0) {
    return;
  }
  let oldest = Infinity;
  for (const rec of cache.values()) {
    oldest = Math.min(oldest, rec.lastUsed);
  }
  idleTimer = setTimeout(
    () => {
      idleTimer = undefined;
      const now = Date.now();
      for (const [file, rec] of cache) {
        if (now - rec.lastUsed >= CACHE_IDLE_MS) {
          cache.delete(file);
          cacheEvictions++;
        }
      }
      armIdleSweep();
    },
    Math.max(0, oldest + CACHE_IDLE_MS - Date.now()),
  );
  idleTimer.unref?.();
}

/**
 * Reads the entries pi's `loadEntriesFromFile` would return, as fresh objects the caller owns,
 * using and refreshing the cache. Returns null when the file cannot be read.
 */
async function loadEntriesForRun(
  file: string,
  options: TranscriptOpenOptions | undefined,
  slicer: Slicer,
): Promise<{ entries: Entry[]; size: number } | null> {
  const handle = await fs.promises.open(file, "r");
  try {
    const stat = await handle.stat();
    const size = stat.size;
    const budget = resolveCacheBytes(options);
    let base: CachedTranscript | undefined = budget > 0 ? cache.get(file) : undefined;
    if (base && (base.dev !== stat.dev || base.ino !== stat.ino || size < base.committedEnd)) {
      cache.delete(file);
      base = undefined;
    }
    let hash = createHash("sha256");
    if (base) {
      const whole = await hashRange(handle, hash, 0, base.committedEnd, slicer);
      if (!whole || digestOf(hash) !== base.fingerprint) {
        cache.delete(file);
        base = undefined;
        hash = createHash("sha256");
      }
    }

    const start = base ? base.committedEnd : 0;
    const region = await parseRegion(handle, start, size, Boolean(base), slicer, hash);
    transcriptOpenStats.lastBytesParsed = region.bytesRead;
    if (base) {
      transcriptOpenStats.warmOpens++;
    } else {
      transcriptOpenStats.coldParses++;
    }

    // The run's own copy: cached prefix copied, plus the newly parsed lines copied too (the
    // cache keeps the parsed originals of the committed ones).
    const entries: Entry[] = [];
    const prefix = base?.entries ?? [];
    for (let i = 0; i < prefix.length; i++) {
      entries.push(copyParsed(prefix[i]) as Entry);
      if ((i & 63) === 63) {
        await slicer.maybeYield();
      }
    }
    for (let i = 0; i < region.entries.length; i++) {
      entries.push(copyParsed(region.entries[i]) as Entry);
    }

    if (budget > 0 && region.committedEnd > 0) {
      const committed =
        region.committedCount > 0
          ? prefix.concat(region.entries.slice(0, region.committedCount))
          : prefix;
      if (committed.length > 0 && region.committedEnd <= budget) {
        cache.set(file, {
          dev: stat.dev,
          ino: stat.ino,
          committedEnd: region.committedEnd,
          entries: committed,
          fingerprint: digestOf(hash),
          lastUsed: Date.now(),
        });
        evictForBudget(budget, file);
        armIdleSweep();
      } else {
        cache.delete(file);
      }
    }
    return { entries, size };
  } finally {
    await handle.close();
  }
}

type BranchWalk = {
  leafId?: string | null;
  byId?: Map<string, { parentId?: string | null }>;
};

/**
 * pi's `getBranch(fromId)` with `push` + `reverse` in place of `unshift`: the same entries, in the
 * same order, root first. Set as a non-enumerable own property, only on a manager that has pi's
 * `byId` map; it reads `this.byId` and `this.leafId` on every call, as pi's does.
 */
function attachLinearGetBranch(manager: SessionManager): SessionManager {
  const probe = manager as unknown as BranchWalk & { getBranch?: unknown };
  if (!(probe.byId instanceof Map) || typeof probe.getBranch !== "function") {
    return manager;
  }
  Object.defineProperty(manager, "getBranch", {
    configurable: true,
    enumerable: false,
    writable: true,
    value: function getBranch(this: BranchWalk, fromId?: string) {
      const path: unknown[] = [];
      const byId = this.byId as Map<string, { parentId?: string | null }>;
      const startId = fromId ?? this.leafId;
      let current = startId ? byId.get(startId) : undefined;
      while (current) {
        path.push(current);
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
      return path.toReversed();
    },
  });
  return manager;
}

/**
 * The run-side open: the same SessionManager as `openSessionManagerOnce(sessionFile)` (pi's
 * `SessionManager.open`), without a long synchronous parse on a big transcript.
 */
export async function openSessionManagerForRun(
  sessionFile: string,
  options?: TranscriptOpenOptions,
): Promise<SessionManager> {
  const Ctor = SessionManager as unknown as SessionManagerCtor;
  if (
    typeof Ctor !== "function" ||
    typeof Ctor.prototype?.setSessionFile !== "function" ||
    typeof Ctor.prototype?._buildIndex !== "function"
  ) {
    noteFallback("not-pi-class");
    return attachLinearGetBranch(openSessionManagerOnce(sessionFile));
  }
  let size: number;
  try {
    size = (await fs.promises.stat(sessionFile)).size;
  } catch {
    noteFallback("missing");
    return attachLinearGetBranch(openSessionManagerOnce(sessionFile));
  }
  if (size < (options?.minBytes ?? DEFAULT_MIN_BYTES)) {
    noteFallback("small");
    return attachLinearGetBranch(openSessionManagerOnce(sessionFile));
  }

  const slicer = new Slicer(options?.sliceMs ?? DEFAULT_SLICE_MS);
  let loaded: Awaited<ReturnType<typeof loadEntriesForRun>>;
  try {
    loaded = await loadEntriesForRun(path.resolve(sessionFile), options, slicer);
  } catch {
    noteFallback("read-error");
    return attachLinearGetBranch(openSessionManagerOnce(sessionFile));
  }
  const resolved = path.resolve(sessionFile);
  const entries = loaded?.entries ?? [];
  // pi's loadEntriesFromFile returns [] for a file whose first entry is not a valid header, and
  // setSessionFile then rewrites the file; a header below the current version is migrated and
  // rewritten. Both stay with pi.
  const header = entries[0];
  if (!header || header.type !== "session" || typeof header.id !== "string") {
    noteFallback("no-header");
    cache.delete(resolved);
    return attachLinearGetBranch(openSessionManagerOnce(sessionFile));
  }
  const version = (header.version as number | undefined) ?? 1;
  if (!(version >= PI_SESSION_VERSION)) {
    noteFallback("migration");
    cache.delete(resolved);
    return attachLinearGetBranch(openSessionManagerOnce(sessionFile));
  }

  // pi's `open`: cwd from the header, else process.cwd(); sessionDir = the file's directory.
  const cwd = (header.cwd as string | undefined) ?? process.cwd();
  // No session file: pi starts an empty in-memory session (no write), which the lines below
  // replace with what `setSessionFile` does for an existing, valid, current-version file.
  const manager = new Ctor(cwd, path.resolve(sessionFile, ".."), undefined, true);
  const internals = manager as unknown as PiManagerInternals;
  internals.sessionFile = resolved;
  internals.fileEntries = entries;
  internals.sessionId = header.id;
  internals._buildIndex();
  internals.flushed = true;

  slicer.finish();
  transcriptOpenStats.opens++;
  transcriptOpenStats.lastYields = slicer.yields;
  transcriptOpenStats.lastMaxSliceMs = slicer.maxSliceMs;
  return attachLinearGetBranch(manager);
}
