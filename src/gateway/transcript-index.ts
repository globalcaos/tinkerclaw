import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import { registerCache } from "../infra/cache-accounting.js";
import { emitEvent } from "../infra/events/emit.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * Incremental index over one append-only transcript JSONL file (`<sessionId>.jsonl`): a
 * `{type:"session",...}` header line followed by pi session entries `{type, id, parentId, ...}`.
 *
 * `refresh()` re-reads only bytes appended since the last call when it can prove the previously
 * ingested region is untouched, and falls back to a full rebuild (new `epoch`) otherwise. See
 * Ruling R2 in the task-3 brief for why the rewrite probe reads from the START of the last
 * ingested line (where `id` lives) rather than the file's trailing bytes.
 */

const PROBE_BYTES = 4096;

// Ruling R19: an epoch is a cursor identity, so it must never repeat — not across two instances
// on the same path (registry eviction, then a rebuild after an in-place rewrite that kept the root
// entry), and not across gateway restarts. The generation counter is shared by every instance;
// the nonce separates this process from every earlier one.
const EPOCH_NONCE = randomBytes(4).toString("hex");
let epochGeneration = 0;

export type IndexedEntry = {
  id: string;
  parentId: string | null;
  /** `"parentId" in <parsed line>` — Task 4's legacy tree-transcript probe needs the KEY, not the value. */
  hasParentKey: boolean;
  type: string;
  /**
   * The parsed line. FORK 2026-11-29: undefined while the index is demoted (the registry dropped
   * the parsed rows to stay inside its byte budget); refresh() reads them back before it returns.
   */
  raw: unknown;
  /** FORK 2026-11-29: the line's bytes in the file, [start, end) without its newline. */
  start: number;
  end: number;
  /** FORK 2026-12-23: its place on the branch the last time it was on it (isOnBranch); -1: never. */
  branchAt: number;
};

/** root → leaf; seq = index + 1. */
export type BranchView = { epoch: string; entries: readonly IndexedEntry[] };

/**
 * Where this index and pi's `SessionManager.open` would disagree about the same bytes. A reader
 * that must match pi row-for-row serves a file from the index only when the header is current and
 * every divergence below is absent; anything else goes to pi. The one exception is
 * `parentCycleAt`: see there.
 */
export type IndexFidelity = {
  /** Parsed JSON of the line at byte 0 (the session header when well-formed); undefined if blank or not JSON. */
  header: unknown;
  /**
   * JSON lines that became neither an entry nor a `type:"session"` line: null, primitives, arrays,
   * objects without a string `id`. pi keeps them in `getEntries()` and moves its leaf onto them.
   */
  unindexedLines: number;
  /**
   * Entries whose `id` was already indexed. The index resolves them as pi does (the last copy wins
   * the id; allEntries() keeps every copy, as pi's `getEntries()` does), but an ACYCLIC file with
   * one still goes to pi: that routing predates the per-line allEntries and has not been re-proven
   * row-for-row. A looping one does not (see parentCycleAt).
   */
  duplicateIds: number;
  /** The file ends in a line with no newline that parses as JSON: pi reads it, the index waits for the newline. */
  unterminatedTail: boolean;
  /**
   * FORK 2026-09-24 (fix-cycle-hang) — the id at which the parent walk from the leaf first comes
   * back to an entry it already walked (walkParentChain), or null when the walk ends at a root or a
   * missing parent. pi's `getBranch()` is the same walk with no visited set: on such a chain it
   * never returns, a synchronous infinite loop on the caller's thread. When the index and pi read
   * the same graph (header current, no unindexed line, no unterminated tail, so a duplicated id,
   * the usual way a loop is made, is the only divergence) the reader serves the file from this
   * index's walk instead of sending it to pi on the duplicate-ids gap. Only the LEAF's chain is
   * checked: it is the only chain getBranch() walks, and findStrandedPromptRows carries its own
   * visited set for the fork-point walks it makes elsewhere.
   */
  parentCycleAt: string | null;
};

export class TranscriptIndex {
  readonly stats = { fullBuilds: 0, tailParses: 0, noops: 0 };
  /** FORK 2026-12-09: tail parses whose branch grew without a whole-chain walk (extendBranch). */
  branchExtends = 0;

  private ino = -1;
  private size = -1;
  private mtimeMs = -1;
  /** Byte offset up to which the file has been ingested (never includes a torn trailing line). */
  private offset = 0;
  /** First ≤4096 bytes of the header line, captured on the last full rebuild. */
  private headerProbe = Buffer.alloc(0);
  /** Start offset (in the file) of the last complete line ingested, and its first ≤4096 bytes. */
  private lastLineStart = 0;
  private lastLineProbe = Buffer.alloc(0);
  private byId = new Map<string, IndexedEntry>();
  /**
   * Every indexed entry line in file order, a duplicated id once per line (pi's getEntries()). One
   * more pointer per entry; the entries themselves are the objects byId holds.
   */
  private entryLines: IndexedEntry[] = [];
  private leafId: string | null = null;
  private linear = true;
  private branch: IndexedEntry[] = [];
  private epoch = "";
  private header: unknown = undefined;
  private unindexedLines = 0;
  private duplicateIds = 0;
  private unterminatedTail = false;
  private parentCycleAt: string | null = null;
  private lastRefreshMs = 0;
  /**
   * FORK 2026-11-29: false while the parsed rows are dropped (demote()). The structure stays: ids,
   * parents, byte ranges, the branch, the fidelity counters and the epoch, so a demoted index
   * answers its next refresh() by re-reading only the rows (same epoch, so cursors stay valid).
   */
  private materialized = true;
  /** Bumped on every change of state; an async materialization installs only if it is unchanged. */
  private generation = 0;
  /** Reads of the rows of a demoted index (refresh() or the sliced prewarm). */
  rematerializations = 0;
  /** FORK 2026-12-22: why the rows were last dropped (logged with the re-read that follows). */
  lastDropReason: TranscriptRowsDropReason = "other";
  /** FORK 2026-12-09: Date.now() when the registry last handed this index out (its idle clock). */
  lastUsedMs = 0;
  /**
   * FORK 2026-12-09 (gateway RAM, transcript lane): what a reader above derived from this file's
   * entries, keyed by entry id (session-utils.fs.ts keeps its per-call usage attribution here). It
   * survives demote(), because the ids and their bytes do not change; a full build clears it, and it
   * dies with the instance when the registry evicts it. Keyed by id where it used to be keyed by the
   * parsed object, which a demotion replaced, so every re-read of the rows paid the attribution again.
   */
  readonly projectionMemo = new Map<string, unknown>();

  constructor(private readonly filePath: string) {}

  refresh(): BranchView {
    return this.refreshIndex(false);
  }

  get isLinearBranch(): boolean {
    return this.linear && this.branch.length === this.entryLines.length && !this.duplicateIds;
  }

  hasEpoch(epoch: string): boolean {
    return this.epoch === epoch;
  }

  /**
   * Read a suffix in file order only while that order is the entire branch. A demotion
   * retained the byte ranges and the epoch. Leave the old rows dropped, including on an
   * append. Rewrites, switches, fidelity gaps and long appends need the ordinary prewarm.
   */
  readLinearTail(epoch: string, from: number): unknown[] | null {
    if (epoch !== this.epoch || from <= 0 || from > this.entryLines.length) {
      return null;
    }
    const view = this.refreshIndex(true);
    if (
      !view ||
      !this.isLinearBranch ||
      view.epoch !== epoch ||
      this.unindexedLines ||
      this.unterminatedTail ||
      this.parentCycleAt !== null
    ) {
      return null;
    }
    if (this.materialized) {
      return this.entryLines.slice(from).map((entry) => entry.raw);
    }
    const fd = fs.openSync(this.filePath, "r");
    try {
      return this.parseRowRange(fd, from, this.entryLines.length);
    } finally {
      fs.closeSync(fd);
    }
  }

  private refreshIndex(tailOnly: false): BranchView;
  private refreshIndex(tailOnly: true): BranchView | null;
  private refreshIndex(tailOnly: boolean): BranchView | null {
    this.lastRefreshMs = Date.now();
    const st = fs.statSync(this.filePath);
    const unchanged = st.ino === this.ino && st.size === this.size && st.mtimeMs === this.mtimeMs;
    if (tailOnly && st.size - this.offset > TRANSCRIPT_INDEX_PREWARM_MIN_BYTES) {
      return null;
    }
    if (unchanged && (this.materialized || tailOnly)) {
      this.stats.noops++;
      return { epoch: this.epoch, entries: this.branch };
    }
    // A file that disappears between this stat and the open below throws ENOENT to the caller;
    // it is intentionally not caught here.
    const fd = fs.openSync(this.filePath, "r");
    try {
      // FORK 2026-11-29: a demoted index reads its rows back first. A row that no longer parses to
      // the entry it indexed means the file was rewritten in place: that is a full build.
      const rowsReadable = this.materialized || tailOnly || this.materializeRows(fd);
      if (unchanged && rowsReadable) {
        this.stats.noops++;
        return { epoch: this.epoch, entries: this.branch };
      }
      // FORK 2026-11-29 (secret keeper turn 20): the same size with a new mtime is an IN-PLACE rewrite (the
      // scrubber replaces a key with a label of the same length), never an append. The tail parse found no new
      // bytes and kept the old parsed rows, so chat.history went on serving the key from memory.
      const rewrittenInPlace =
        st.ino === this.ino && st.size === this.size && st.mtimeMs !== this.mtimeMs;
      const isGrowthCandidate =
        st.ino === this.ino && this.offset > 0 && st.size >= this.offset && !rewrittenInPlace;
      const canTailParse =
        rowsReadable &&
        isGrowthCandidate &&
        this.headerProbeMatches(fd) &&
        this.lastLineProbeMatches(fd);
      if (canTailParse) {
        this.stats.tailParses++;
        const prevLeaf = this.leafId;
        const prevEntryCount = this.entryLines.length;
        const prevDuplicates = this.duplicateIds;
        this.ingest(this.readRange(fd, this.offset, st.size), this.offset);
        if (!this.materialized) {
          for (let i = prevEntryCount; i < this.entryLines.length; i++) {
            this.entryLines[i]!.raw = undefined;
          }
        }
        if (!this.extendBranch(prevLeaf, prevEntryCount, prevDuplicates)) {
          this.rebuildBranch();
          if (prevLeaf && !this.branch.some((e) => e.id === prevLeaf)) {
            this.bumpEpoch(st.ino);
          }
        }
      } else {
        if (tailOnly) {
          return null;
        }
        // logging.md §4.4 transcript.index.build. The cause is read BEFORE the state is cleared.
        // `first` is "nothing was ever ingested", not "never refreshed": a file that held only a
        // header (or nothing) leaves `offset` at 0 with an inode already recorded, and calling the
        // build that finally reads content a "rewrite" would put a first build in the bucket meant
        // for in-place edits. One Date.now() pair per FULL build only — the tail-parse path, which
        // is the common one, is untouched.
        const buildStartedMs = Date.now();
        const cause =
          this.ino === -1 || this.offset === 0
            ? "first"
            : st.ino === this.ino
              ? "rewrite"
              : "inode";
        this.stats.fullBuilds++;
        this.materialized = true;
        this.projectionMemo.clear();
        this.byId.clear();
        this.entryLines = [];
        this.leafId = null;
        this.linear = true;
        this.offset = 0;
        this.headerProbe = Buffer.alloc(0);
        this.lastLineStart = 0;
        this.lastLineProbe = Buffer.alloc(0);
        this.header = undefined;
        this.unindexedLines = 0;
        this.duplicateIds = 0;
        this.parentCycleAt = null; // rebuildBranch below re-derives it; reset here like its siblings
        this.ingest(this.readRange(fd, 0, st.size), 0);
        this.rebuildBranch();
        this.bumpEpoch(st.ino);
        emitEvent("transcript.index.build", {
          label: cause,
          durMs: Date.now() - buildStartedMs,
          n1: st.size,
          n2: this.entryLines.length,
          n3: this.unindexedLines,
          n4: this.duplicateIds,
        });
      }
    } finally {
      fs.closeSync(fd);
    }
    this.ino = st.ino;
    this.size = st.size;
    this.mtimeMs = st.mtimeMs;
    this.generation++;
    return { epoch: this.epoch, entries: this.branch };
  }

  /**
   * FORK 2026-11-29: drop the parsed rows, keep the structure (see `materialized`). Returns false
   * when there was nothing to drop. The next refresh() reads the rows back from the file.
   */
  demote(reason: TranscriptRowsDropReason = "other"): boolean {
    if (!this.materialized || this.size < 0) {
      return false;
    }
    this.lastDropReason = reason;
    for (const entry of this.entryLines) {
      entry.raw = undefined;
    }
    this.materialized = false;
    this.generation++;
    return true;
  }

  /** False while demoted. */
  get isMaterialized(): boolean {
    return this.materialized;
  }

  /** File bytes whose rows this index holds parsed: indexedBytes, or 0 while demoted. */
  get materializedBytes(): number {
    return this.materialized ? this.indexedBytes : 0;
  }

  /** Indexed lines (the structure kept while demoted). */
  get entryCount(): number {
    return this.entryLines.length;
  }

  /** FORK 2026-12-09: heap estimate of what a demoted index still holds (structure + memo). */
  get structureBytes(): number {
    return (
      INDEX_FIXED_BYTES +
      this.entryLines.length * STRUCTURE_BYTES_PER_ENTRY +
      this.projectionMemo.size * MEMO_BYTES_PER_ENTRY
    );
  }

  /**
   * Read every indexed row again and check that each still parses to the entry it indexed (an
   * object with the same id). All or nothing: on any mismatch nothing is installed and the caller
   * rebuilds. Reads in pieces of about MATERIALIZE_READ_BYTES.
   */
  private materializeRows(fd: number): boolean {
    const startedMs = Date.now();
    const raws = this.parseRowRange(fd, 0, this.entryLines.length);
    if (!raws) {
      return false;
    }
    this.installRows(raws, 0);
    this.rematerializations++;
    noteRowsReread(this.filePath, {
      bytes: this.indexedBytes,
      rows: raws.length,
      ms: Date.now() - startedMs,
      via: "read",
      dropped: this.lastDropReason,
      caller: this.indexedBytes >= REREAD_LOG_MIN_BYTES ? callerOutsideTranscriptReads() : "",
    });
    return true;
  }

  /** Parsed rows of entryLines[from, to), or null when one no longer matches its entry. */
  private parseRowRange(fd: number, from: number, to: number): unknown[] | null {
    const raws: unknown[] = [];
    let i = from;
    while (i < to) {
      const first = this.entryLines[i]!;
      let j = i;
      while (j < to && this.entryLines[j]!.end - first.start <= MATERIALIZE_READ_BYTES) {
        j++;
      }
      if (j === i) {
        j = i + 1; // one line longer than a piece: read it alone
      }
      const last = this.entryLines[j - 1]!;
      const buf = this.readRange(fd, first.start, last.end);
      for (let k = i; k < j; k++) {
        const entry = this.entryLines[k]!;
        const raw = parseIndexedRow(
          buf.subarray(entry.start - first.start, entry.end - first.start),
        );
        if (raw === undefined || (raw as { id?: unknown }).id !== entry.id) {
          return null;
        }
        raws.push(raw);
      }
      i = j;
    }
    return raws;
  }

  private installRows(raws: readonly unknown[], from: number): void {
    for (let k = 0; k < raws.length; k++) {
      this.entryLines[from + k]!.raw = raws[k];
    }
    this.materialized = true;
    this.generation++;
  }

  /**
   * FORK 2026-11-29: what refresh() does for a demoted index (read its rows back), in slices of
   * about `sliceBytes` with `pause()` between them, so a 50 MB transcript does not hold the event
   * loop for one long parse. Installs the rows only if nothing touched the index meanwhile (a
   * refresh, a demotion); otherwise, or if a row no longer matches, it leaves the work to the next
   * refresh(), which reads them synchronously or rebuilds. Resolves true when it installed them.
   */
  async materializeInSlices(
    sliceBytes: number,
    pause: () => Promise<void>,
    runSlice: <T>(fn: () => T) => T = (fn) => fn(),
  ): Promise<boolean> {
    if (this.materialized) {
      return false;
    }
    // FORK 2026-12-22: the caller chain is only whole before the first await.
    const caller = this.indexedBytes >= REREAD_LOG_MIN_BYTES ? callerOutsideTranscriptReads() : "";
    const startedMs = Date.now();
    const generation = this.generation;
    const parsed: unknown[] = [];
    let from = 0;
    const want = Math.max(1, sliceBytes);
    while (from < this.entryLines.length) {
      let to = from + 1;
      const start = this.entryLines[from]!.start;
      while (to < this.entryLines.length && this.entryLines[to]!.end - start <= want) {
        to++;
      }
      const piece = runSlice(() => {
        const fd = fs.openSync(this.filePath, "r");
        try {
          return this.parseRowRange(fd, from, to);
        } finally {
          fs.closeSync(fd);
        }
      });
      if (!piece || this.generation !== generation) {
        return false;
      }
      parsed.push(...piece);
      from = to;
      if (from < this.entryLines.length) {
        await pause();
        if (this.generation !== generation) {
          return false;
        }
      }
    }
    runSlice(() => this.installRows(parsed, 0));
    this.rematerializations++;
    noteRowsReread(this.filePath, {
      bytes: this.indexedBytes,
      rows: parsed.length,
      ms: Date.now() - startedMs,
      via: "prewarm",
      dropped: this.lastDropReason,
      caller,
    });
    return true;
  }

  /**
   * What `refresh()` would do with the file as `st` describes it: nothing ("noop"), parse the
   * appended bytes ("tail"), or rebuild from byte 0 (the label refresh() gives that build).
   */
  plannedRefresh(st: fs.Stats): "noop" | "tail" | "first" | "rewrite" | "inode" {
    if (st.ino === this.ino && st.size === this.size && st.mtimeMs === this.mtimeMs) {
      return "noop";
    }
    // A same-size edit is a rewrite even if both probes survived (see refreshIndex).
    if (st.ino === this.ino && this.offset > 0 && st.size >= this.offset && st.size !== this.size) {
      const fd = fs.openSync(this.filePath, "r");
      try {
        if (this.headerProbeMatches(fd) && this.lastLineProbeMatches(fd)) {
          return "tail";
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    return this.ino === -1 || this.offset === 0
      ? "first"
      : st.ino === this.ino
        ? "rewrite"
        : "inode";
  }

  /**
   * FORK 2026-11-28 — `refresh()`'s full build, on a NEW instance, in slices of about `sliceBytes`
   * with `pause()` between them, so a 50 MB transcript does not hold the event loop for one
   * multi-second parse. Same `ingest`/`processLine` over the same lines in the same order (a slice
   * that holds no newline is re-read twice as long), so the state equals a one-piece build of the
   * first `st.size` bytes. Bytes appended meanwhile are left for the next `refresh()`, which sees a
   * newer size and parses only them.
   */
  async buildInSlices(
    st: fs.Stats,
    cause: string,
    sliceBytes: number,
    pause: () => Promise<void>,
    runSlice: <T>(fn: () => T) => T = (fn) => fn(),
  ): Promise<void> {
    if (this.ino !== -1) {
      throw new Error("buildInSlices: only on a fresh TranscriptIndex");
    }
    const buildStartedMs = Date.now();
    this.lastRefreshMs = buildStartedMs;
    this.stats.fullBuilds++;
    let want = Math.max(1, sliceBytes);
    for (;;) {
      const start = this.offset;
      const end = Math.min(st.size, start + want);
      runSlice(() => {
        const fd = fs.openSync(this.filePath, "r");
        try {
          this.ingest(this.readRange(fd, start, end), start);
        } finally {
          fs.closeSync(fd);
        }
      });
      if (end >= st.size) {
        break;
      }
      if (this.offset === start) {
        want *= 2;
        continue;
      }
      want = Math.max(1, sliceBytes);
      await pause();
    }
    runSlice(() => {
      this.rebuildBranch();
      this.bumpEpoch(st.ino);
    });
    this.ino = st.ino;
    this.size = st.size;
    this.mtimeMs = st.mtimeMs;
    this.lastRefreshMs = Date.now();
    emitEvent("transcript.index.build", {
      label: cause,
      durMs: Date.now() - buildStartedMs,
      n1: st.size,
      n2: this.entryLines.length,
      n3: this.unindexedLines,
      n4: this.duplicateIds,
    });
  }

  /** The file's byte size as of the last successful refresh() (0 before one) — R20's memory proxy. */
  get indexedBytes(): number {
    return Math.max(0, this.size);
  }

  /** Date.now() of the last refresh() call (0 before one) — the registry's thrash signal. */
  get lastRefreshAtMs(): number {
    return this.lastRefreshMs;
  }

  /**
   * Every indexed entry line in file order (a duplicated id once per line, as pi's `getEntries()`
   * has it) for stranded-row splicing. FORK 2026-09-24 (fix-cycle-hang): this was one entry per
   * id (first position, last copy), which silently dropped a prompt-key marker whose id a later line
   * reused, once a looping duplicated-id file began to be served from here.
   */
  allEntries(): readonly IndexedEntry[] {
    return this.entryLines.slice();
  }

  /** FORK 2026-12-23: the entry an id names (the last copy of it), without a walk or a copy. */
  entry(id: string): IndexedEntry | undefined {
    return this.byId.get(id);
  }

  /** FORK 2026-12-23: whether the branch of the last refresh() holds this very entry. */
  isOnBranch(entry: IndexedEntry): boolean {
    return this.branch[entry.branchAt] === entry;
  }

  /** As of the last refresh(); see IndexFidelity. */
  fidelity(): IndexFidelity {
    return {
      header: this.header,
      unindexedLines: this.unindexedLines,
      duplicateIds: this.duplicateIds,
      unterminatedTail: this.unterminatedTail,
      parentCycleAt: this.parentCycleAt,
    };
  }

  private headerProbeMatches(fd: number): boolean {
    if (this.headerProbe.length === 0) return true;
    return this.readRange(fd, 0, this.headerProbe.length).equals(this.headerProbe);
  }

  private lastLineProbeMatches(fd: number): boolean {
    if (this.lastLineProbe.length === 0) return true;
    return this.readRange(
      fd,
      this.lastLineStart,
      this.lastLineStart + this.lastLineProbe.length,
    ).equals(this.lastLineProbe);
  }

  private readRange(fd: number, start: number, end: number): Buffer {
    const len = Math.max(0, end - start);
    const buf = Buffer.alloc(len);
    if (len) fs.readSync(fd, buf, 0, len, start);
    return buf;
  }

  /** Consume complete lines only; a torn trailing line is left unconsumed for the next refresh. */
  private ingest(chunk: Buffer, chunkStart: number) {
    let cursor = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, cursor);
      if (nl < 0) break;
      this.processLine(chunk.subarray(cursor, nl), chunkStart + cursor);
      cursor = nl + 1;
    }
    this.offset = chunkStart + cursor;
    // Re-derived on every non-noop refresh: the unconsumed remainder is re-read from `offset`.
    this.unterminatedTail = cursor < chunk.length && parsesAsJson(chunk.subarray(cursor));
  }

  private processLine(lineBuf: Buffer, lineStart: number) {
    // Track rewrite-detection probes for every complete line consumed, regardless of whether it
    // parses: the header (always at byte 0) and the most recently ingested line.
    if (lineStart === 0) {
      this.headerProbe = Buffer.from(lineBuf.subarray(0, Math.min(PROBE_BYTES, lineBuf.length)));
    }
    this.lastLineStart = lineStart;
    this.lastLineProbe = Buffer.from(lineBuf.subarray(0, Math.min(PROBE_BYTES, lineBuf.length)));

    const text = lineBuf.toString("utf8");
    if (!text.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return; // corrupt line: skipped, offset/probes already advanced past it
    }
    if (lineStart === 0) this.header = raw;
    if (raw === null || typeof raw !== "object") {
      this.unindexedLines++;
      return;
    }
    const obj = raw as Record<string, unknown>;
    if (obj.type === "session") return; // header line, not an entry
    if (typeof obj.id !== "string") {
      this.unindexedLines++;
      return;
    }
    if (this.byId.has(obj.id)) this.duplicateIds++;
    const entry: IndexedEntry = {
      id: obj.id,
      parentId: typeof obj.parentId === "string" ? obj.parentId : null,
      hasParentKey: "parentId" in obj,
      type: String(obj.type),
      raw,
      start: lineStart,
      end: lineStart + lineBuf.length,
      branchAt: -1,
    };
    this.linear &&= entry.parentId === this.leafId;
    this.byId.set(obj.id, entry);
    this.entryLines.push(entry);
    this.leafId = obj.id;
  }

  /**
   * FORK 2026-12-09 (gateway RAM, transcript lane): after a tail parse, the branch is the old one
   * plus the new rows when the new leaf's parent chain reaches the old leaf through new rows only.
   * Walks the new rows, never the whole chain again (rebuildBranch walked every entry of a long root
   * chat on each append). Declines, and the caller walks the whole chain as before, when the old
   * branch held a loop, when an appended line repeated an id already indexed (last copy wins, so the
   * old branch may have changed), or when the chain leaves the new rows anywhere but at the old
   * leaf (a branch switch: the caller then bumps the epoch as before).
   */
  private extendBranch(
    prevLeaf: string | null,
    prevEntryCount: number,
    prevDuplicates: number,
  ): boolean {
    if (
      prevLeaf === null ||
      this.parentCycleAt !== null ||
      this.duplicateIds !== prevDuplicates ||
      this.branch.at(-1)?.id !== prevLeaf
    ) {
      return false;
    }
    const added = this.entryLines.length - prevEntryCount;
    const firstNewStart =
      added > 0 ? this.entryLines[prevEntryCount]!.start : Number.POSITIVE_INFINITY;
    const leafToOld: IndexedEntry[] = [];
    let id = this.leafId;
    while (id !== prevLeaf) {
      const entry = id ? this.byId.get(id) : undefined;
      if (!entry || entry.start < firstNewStart || leafToOld.length >= added) {
        return false;
      }
      leafToOld.push(entry);
      id = entry.parentId;
    }
    if (leafToOld.length > 0) {
      const from = this.branch.length;
      this.branch = this.branch.concat(leafToOld.reverse());
      for (let at = from; at < this.branch.length; at++) {
        this.branch[at].branchAt = at;
      }
    }
    this.branchExtends++;
    return true;
  }

  /** Parent walk from the leaf, root → leaf; cycle-safe (walkParentChain documents what a loop serves). */
  private rebuildBranch() {
    const walked = walkParentChain(this.leafId, (id) => this.byId.get(id));
    this.branch = walked.branch;
    for (let at = 0; at < this.branch.length; at++) {
      this.branch[at].branchAt = at;
    }
    this.parentCycleAt = walked.cycleAt;
  }

  private bumpEpoch(ino: number) {
    epochGeneration++;
    this.epoch = `${EPOCH_NONCE}:${ino}:${epochGeneration}:${this.branch[0]?.id ?? "-"}`;
  }
}

/** Bytes read at once when a demoted index reads its rows back. */
const MATERIALIZE_READ_BYTES = 4 * 1024 * 1024;

/**
 * One indexed line parsed again, exactly as processLine parsed it the first time (same text, same
 * JSON.parse), or undefined when it is no longer an object.
 */
function parseIndexedRow(lineBuf: Buffer): unknown {
  try {
    const raw: unknown = JSON.parse(lineBuf.toString("utf8"));
    return raw !== null && typeof raw === "object" ? raw : undefined;
  } catch {
    return undefined;
  }
}

function parsesAsJson(buf: Buffer): boolean {
  try {
    JSON.parse(buf.toString("utf8"));
    return true;
  } catch {
    return false;
  }
}

/**
 * FORK 2026-09-24 (fix-cycle-hang) — THE parent walk: from `leafId` through `parentId` links,
 * returned root → leaf. It ends at a falsy parentId (a root), at an id `get` does not know (a
 * dangling parent), or at the first id it has already walked — a loop, reported as `cycleAt`. On a
 * loop the branch is the leaf's chain up to, not including, that second visit: root-most first it
 * starts at the entry whose parent is `cycleAt`, and ends at the leaf.
 *
 * pi's `getBranch()` is this walk minus the `walked` set (`while (current) { path.unshift(current);
 * current = current.parentId ? byId.get(current.parentId) : undefined }`), so wherever the chain
 * ends the two return the same entries in the same order, and where it loops pi never returns: an
 * infinite loop on the gateway main thread (a probe also ignored SIGTERM). Loops come from a
 * duplicated id whose last copy points back down its own chain, or two entries naming each other.
 * Keyed on the id LOOKED UP, never on the returned object, so a `get` that wraps or copies entries
 * cannot defeat it. Used by TranscriptIndex.rebuildBranch and, over pi's own index, by
 * session-utils.fs.ts readSessionBranchCycleSafe: one walk, one key, two callers.
 */
export function walkParentChain<E extends { parentId: string | null }>(
  leafId: string | null | undefined,
  get: (id: string) => E | undefined,
): { branch: E[]; cycleAt: string | null } {
  const leafToRoot: E[] = [];
  const walked = new Set<string>();
  let id = leafId;
  while (id) {
    if (walked.has(id)) {
      return { branch: leafToRoot.reverse(), cycleAt: id };
    }
    const entry = get(id);
    if (!entry) break;
    walked.add(id);
    leafToRoot.push(entry);
    id = entry.parentId;
  }
  return { branch: leafToRoot.reverse(), cycleAt: null };
}

// Ruling R20: an index holds every parsed entry (measured ~2-4x the file's size on the heap), so a
// count cap alone does not bound memory — sixteen 20 MB transcripts would pin ~1 GB. The registry
// also caps the summed byte size of the indexed files as of each index's last refresh.
// Ruling R31: 192 MiB sat at the real open-tab set (~170 MB) and thrashed, so the default is
// 512 MiB, overridable in bytes by OPENCLAW_TRANSCRIPT_INDEX_MAX_BYTES.
//
// FORK 2026-11-29 (gateway-memory lane): the two caps now bound different things.
//   - maxBytes bounds the PARSED ROWS: over it, the least recently used index is demoted (its rows
//     dropped, its structure kept), not evicted. Its next read re-reads the rows with the same
//     epoch, so a client's cursor stays valid, where an eviction rebuilt it under a new epoch.
//   - maxEntries bounds the STRUCTURE (ids, parents, byte ranges: about STRUCTURE_BYTES_PER_ENTRY
//     per line). Beyond it the least recently used index is evicted as before. It was 16 with 17
//     open tabs on the Pi, so every poll round evicted one of them and rebuilt it; 32 holds the
//     open-tab set with room.
//   - maxBytes is 256 MiB (was 512). Measured with 17 tabs of 30-52 MB transcripts plus their
//     Claude Code transcripts (gateway-memory report): the transcript caches retained 1,076 MB of
//     heap at 512 + 256 MiB and 525 MB at 256 + 128 MiB, about 1.5x the file bytes they hold, and
//     a poll round of the 17 tabs took 3.9 s and 5.5 s (9.0 s before this lane). A gateway meant
//     to stay near 2 GB has no room for the first. The open-tab set R31 measured (~170 MB) fits.
//
// FORK 2026-12-09 (gateway RAM, transcript lane; memory-layout.md "Gateway RAM: transcript reads").
// The live Pi rebuilt 3,824 indexes from byte 0 in 24 h (1,742 s of main thread, cause "first",
// i.e. a NEW instance), 166 of them in the first 18 min after a start: every append of every session
// read its transcript through this registry, so more than 32 files were touched and the count cap
// evicted the open tabs' indexes, which then rebuilt whole. A demoted index costs its structure
// only (~STRUCTURE_BYTES_PER_ENTRY a line), so the bounds are now:
//   - parsed rows: a share of V8's heap limit (TRANSCRIPT_INDEX_ROWS_HEAP_SHARE), at most the old
//     256 MiB, overridable in bytes by OPENCLAW_TRANSCRIPT_INDEX_MAX_BYTES;
//   - structure: a smaller share (TRANSCRIPT_INDEX_STRUCTURE_HEAP_SHARE), in BYTES, LRU-evicted
//     over it; a file count of TRANSCRIPT_INDEX_REGISTRY_MAX_ENTRIES stays only as a ceiling;
//   - activity: an index nobody read for TRANSCRIPT_CACHE_IDLE_DEMOTE_MS drops its rows, and one
//     idle for TRANSCRIPT_CACHE_IDLE_EVICT_MS is evicted, so what stays parsed is the set of chats
//     read in the last minutes (the open tabs poll every few seconds), never every chat touched
//     since the start.
//
// FORK 2026-12-22 (gateway memory, bug transcript-rows-reread-churn): the rows budget is 8 % of the
// heap limit, at most 768 MiB (was 3 %, at most 256 MiB: 247 MB on the Pi). The chats the open tabs
// poll added up to ~440 MB of transcripts (one of 203 MB), so the budget dropped whichever chat came
// next and nearly every poll parsed a whole transcript again: a 120 s heap sample of the live gateway
// had 2.6 of 6.8 GB allocated under that re-read (parseRowRange and its buffer slices), the largest
// allocator by far, while the rows it puts back were 63 % of what was still alive after 300 s. Parsed
// rows cost ~1.25x their file bytes (measured on 17 and 35 MB transcripts), so holding the polled set
// costs ~0.3 GB more than the old budget and saves that re-parse. The idle rule still drops a chat
// nobody reads for 10 min; OPENCLAW_TRANSCRIPT_INDEX_MAX_BYTES still overrides it in bytes. Every
// re-read of 16 MiB or more is logged with its caller and why the rows were dropped, and a 10-minute
// summary names the files (noteRowsReread below).
/** Safety ceiling on held files; the working bound is structure bytes. */
export const TRANSCRIPT_INDEX_REGISTRY_MAX_ENTRIES = 1024;
/** Ceiling of the parsed-rows budget (file bytes); the budget itself is a share of the heap limit. */
export const TRANSCRIPT_INDEX_REGISTRY_MAX_BYTES = 768 * 1024 * 1024;
export const TRANSCRIPT_INDEX_ROWS_HEAP_SHARE = 0.08;
/** Ceiling and share of the structure budget (heap estimate of every held index's structure). */
export const TRANSCRIPT_INDEX_STRUCTURE_MAX_BYTES = 96 * 1024 * 1024;
export const TRANSCRIPT_INDEX_STRUCTURE_HEAP_SHARE = 0.01;
/** Floor of both budgets, so a tiny heap limit still holds the chat being read. */
export const TRANSCRIPT_CACHE_MIN_BYTES = 16 * 1024 * 1024;
/** A transcript cache entry nobody read for this long drops its parsed rows. */
export const TRANSCRIPT_CACHE_IDLE_DEMOTE_MS = 10 * 60_000;
/** ... and for this long it is dropped whole. */
export const TRANSCRIPT_CACHE_IDLE_EVICT_MS = 60 * 60_000;
const IDLE_SWEEP_INTERVAL_MS = 15_000;
/** Heap estimate of the structure a demoted index keeps, per indexed line. */
export const STRUCTURE_BYTES_PER_ENTRY = 256;
/** Heap estimate per projectionMemo entry (key string + value + map slot). */
const MEMO_BYTES_PER_ENTRY = 128;
/** Fixed cost of one held index (probes, maps, the instance). */
const INDEX_FIXED_BYTES = 16 * 1024;
export const TRANSCRIPT_INDEX_MAX_BYTES_ENV = "OPENCLAW_TRANSCRIPT_INDEX_MAX_BYTES";
/** Evicting an index refreshed this recently means the working set does not fit the cap. */
export const TRANSCRIPT_INDEX_THRASH_WINDOW_MS = 60_000;
const THRASH_WARN_INTERVAL_MS = 60_000;

/** V8's old-space limit for this process (what --max-old-space-size set). */
export function heapSizeLimitBytes(): number {
  try {
    return v8.getHeapStatistics().heap_size_limit;
  } catch {
    return 2 * 1024 * 1024 * 1024;
  }
}

/** `share` of the heap limit, within [TRANSCRIPT_CACHE_MIN_BYTES, ceiling]. */
export function deriveHeapShareBytes(
  share: number,
  ceiling: number,
  heapLimit: number = heapSizeLimitBytes(),
): number {
  const derived = Math.floor(heapLimit * share);
  return Math.max(TRANSCRIPT_CACHE_MIN_BYTES, Math.min(ceiling, derived));
}

/**
 * The parsed-rows cap: the environment's, in bytes, when set to a positive number; else
 * TRANSCRIPT_INDEX_ROWS_HEAP_SHARE of the heap limit, at most TRANSCRIPT_INDEX_REGISTRY_MAX_BYTES.
 */
export function resolveTranscriptIndexMaxBytes(
  env: NodeJS.ProcessEnv = process.env,
  heapLimit: number = heapSizeLimitBytes(),
): number {
  const raw = env[TRANSCRIPT_INDEX_MAX_BYTES_ENV]?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : deriveHeapShareBytes(
        TRANSCRIPT_INDEX_ROWS_HEAP_SHARE,
        TRANSCRIPT_INDEX_REGISTRY_MAX_BYTES,
        heapLimit,
      );
}

const defaultRegistryLimits = () => ({
  maxEntries: TRANSCRIPT_INDEX_REGISTRY_MAX_ENTRIES,
  maxBytes: resolveTranscriptIndexMaxBytes(),
  maxStructureBytes: deriveHeapShareBytes(
    TRANSCRIPT_INDEX_STRUCTURE_HEAP_SHARE,
    TRANSCRIPT_INDEX_STRUCTURE_MAX_BYTES,
  ),
  idleDemoteMs: TRANSCRIPT_CACHE_IDLE_DEMOTE_MS,
  idleEvictMs: TRANSCRIPT_CACHE_IDLE_EVICT_MS,
});
let registryLimits = defaultRegistryLimits();
const registry = new Map<string, TranscriptIndex>();
let lastIdleSweepMs = 0;

/** FORK 2026-11-29: the registry's current caps (the read cache above it shares them). */
export function transcriptIndexRegistryLimits(): {
  maxEntries: number;
  maxBytes: number;
  maxStructureBytes: number;
  idleDemoteMs: number;
  idleEvictMs: number;
} {
  return { ...registryLimits };
}

const log = createSubsystemLogger("gateway/transcript-index");

/**
 * FORK 2026-12-22 (bug transcript-rows-reread-churn): why an index's rows were dropped. "budget" =
 * the registry's rows budget, "idle" = nobody read it for idleDemoteMs, "read cache" / "read cache
 * budget" / "read cache idle" = the result cache above let go of it, "other" = a direct demote().
 */
export type TranscriptRowsDropReason =
  | "budget"
  | "idle"
  | "read cache"
  | "read cache budget"
  | "read cache idle"
  | "other";
/** A re-read of at least this many file bytes gets its own log line with its caller. */
export const REREAD_LOG_MIN_BYTES = 16 * 1024 * 1024;
/** The re-read summary covers this window. */
export const REREAD_SUMMARY_WINDOW_MS = 10 * 60_000;
type RereadTally = { reads: number; bytes: number; ms: number; dropped: Map<string, number> };
const rereadWindow = new Map<string, RereadTally>();
let rereadWindowStartMs = 0;
let rereadsTotal = 0;
let rereadBytesTotal = 0;
let rereadLog: ((message: string) => void) | undefined;

/**
 * The first stack frame outside this file and session-utils.fs (the readers that only pass a read
 * through), as `function file:line`. Taken only for re-reads of REREAD_LOG_MIN_BYTES or more, where
 * the parse costs far more than the stack.
 */
function callerOutsideTranscriptReads(): string {
  const lines = (new Error().stack ?? "").split("\n").slice(2);
  const out: string[] = [];
  for (const line of lines) {
    if (/transcript-index|session-utils\.fs|node:internal|\(native\)/.test(line)) {
      continue;
    }
    const m = /at (?:async )?(\S+) \(?(?:.*\/)?([^/:()\s]+):(\d+):\d+\)?/.exec(line.trim());
    out.push(m ? `${m[1]} ${m[2]}:${m[3]}` : line.trim().replace(/^at /, ""));
    if (out.length >= 3) {
      break;
    }
  }
  return out.join(" < ");
}

function flushRereadSummary(nowMs: number): void {
  {
    let reads = 0;
    let bytes = 0;
    for (const t of rereadWindow.values()) {
      reads += t.reads;
      bytes += t.bytes;
    }
    const top = [...rereadWindow]
      .toSorted((a, b) => b[1].bytes - a[1].bytes)
      .slice(0, 6)
      .map(([file, t]) => {
        const why = [...t.dropped].map(([k, v]) => `${k} ${v}`).join(", ");
        return `${file} ${t.reads}x ${Math.round(t.bytes / (1024 * 1024))} MB ${Math.round(t.ms)} ms (${why})`;
      });
    (rereadLog ?? log.info)(
      `transcript rows re-read in ${Math.round((nowMs - rereadWindowStartMs) / 60_000)} min: ` +
        `${reads} re-read(s) of ${rereadWindow.size} file(s), ${Math.round(bytes / (1024 * 1024))} MB ` +
        `parsed again; rows budget ${Math.round(registryLimits.maxBytes / (1024 * 1024))} MB; ` +
        `top: ${top.join("; ")}`,
    );
  }
  rereadWindow.clear();
  rereadWindowStartMs = nowMs;
}

/** Called after every re-read of a demoted index's rows (sync or sliced). */
function noteRowsReread(
  filePath: string,
  r: {
    bytes: number;
    rows: number;
    ms: number;
    via: "read" | "prewarm";
    dropped: TranscriptRowsDropReason;
    caller: string;
  },
): void {
  const nowMs = Date.now();
  if (rereadWindowStartMs === 0) {
    rereadWindowStartMs = nowMs;
  } else if (nowMs - rereadWindowStartMs >= REREAD_SUMMARY_WINDOW_MS) {
    flushRereadSummary(nowMs);
  }
  const file = path.basename(filePath);
  const tally = rereadWindow.get(file) ?? { reads: 0, bytes: 0, ms: 0, dropped: new Map() };
  tally.reads++;
  tally.bytes += r.bytes;
  tally.ms += r.ms;
  tally.dropped.set(r.dropped, (tally.dropped.get(r.dropped) ?? 0) + 1);
  rereadWindow.set(file, tally);
  rereadsTotal++;
  rereadBytesTotal += r.bytes;
  if (r.bytes >= REREAD_LOG_MIN_BYTES) {
    (rereadLog ?? log.info)(
      `transcript rows re-read: ${file} ${Math.round(r.bytes / (1024 * 1024))} MB, ${r.rows} rows ` +
        `in ${r.ms} ms (${r.via}; rows dropped by ${r.dropped}; rows budget ` +
        `${Math.round(registryLimits.maxBytes / (1024 * 1024))} MB; caller ${r.caller || "?"})`,
    );
  }
}

/** Test hook: capture the re-read lines (and the summary) instead of logging them. */
export function __setTranscriptRereadLogForTest(
  sink: ((message: string) => void) | undefined,
): void {
  rereadLog = sink;
}

/** Test hook: close the re-read summary window now. */
export function __flushTranscriptRereadSummaryForTest(nowMs: number = Date.now()): void {
  flushRereadSummary(nowMs);
}
/** FORK 2026-12-09: why an index let go of what it held. */
export type TranscriptIndexReleaseKind = "demote" | "evict";
// FORK 2026-11-29: told the path of every index the registry demotes or evicts, so a cache that
// holds rows projected from it (session-utils.fs.ts's read cache) lets them go as well.
const releaseListeners = new Set<(filePath: string, kind: TranscriptIndexReleaseKind) => void>();
// FORK 2026-11-29: files whose parsed rows a cache above holds (the read cache), which then owns
// their byte budget: the registry neither counts nor demotes them, so the two LRUs, which see
// different accesses, never undo each other's choices.
let heldAbove: (filePath: string) => boolean = () => false;

/** FORK 2026-11-29: see heldAbove. */
export function setTranscriptIndexHeldAbove(predicate: (filePath: string) => boolean): void {
  heldAbove = predicate;
}
let demotionsTotal = 0;
let evictionsTotal = 0;
let idleReleasesTotal = 0;
let thrashLog: ((message: string) => void) | undefined;
let lastThrashWarnMs = Number.NEGATIVE_INFINITY;
let thrashEvictionsSinceWarn = 0;

// ─── transcript.index.minute (logging.md §4.4) ──────────────────────────────
//
// Each TranscriptIndex counts its own noops, tail parses and full builds, and those counters DIE
// WITH THE INSTANCE when the LRU evicts it. The row is a DELTA, so an evicted index's totals are
// folded into `retired*` before the instance is dropped; without that the next window's delta
// would go negative, which is the exact failure a cumulative-minus-last-reported scheme invites.
// `reported*` is the cumulative total already emitted.
//
// The window is aligned to the MINUTE GRID, like the other rollups in this wave: a lazily-closed
// window that merely started at the first event would let a row stamped T0 cover a ten-minute idle
// gap, and a consumer reading a row named `.minute` would be wrong by that factor.
const TRANSCRIPT_ROLLUP_WINDOW_MS = 60_000;
let indexWindowStartMs = 0;
let retiredNoops = 0;
let retiredTailParses = 0;
let retiredFullBuilds = 0;
let reportedNoops = 0;
let reportedTailParses = 0;
let reportedFullBuilds = 0;
let windowEvictions = 0;
let windowThrashEvictions = 0;

function transcriptMinuteSlot(nowMs: number): number {
  return Math.floor(nowMs / TRANSCRIPT_ROLLUP_WINDOW_MS) * TRANSCRIPT_ROLLUP_WINDOW_MS;
}

/**
 * Emit the open window's row and open the next. Exported so the gateway's close prelude (and a
 * test) can close the last window deterministically. OWED: that wiring lives in server.impl.ts,
 * which this unit does not own, so today the window is closed only by a later registry call.
 *
 * `registry_entries`, `registry_bytes` and `cap_bytes` are GAUGES read at flush time and written
 * under the closing window's timestamp: they describe the state at the END of the minute the row
 * is stamped with, which is the only sampling point a lazily-closed rollup has.
 */
export function flushTranscriptIndexRollup(nowMs: number = Date.now()): void {
  let noops = retiredNoops;
  let tailParses = retiredTailParses;
  let fullBuilds = retiredFullBuilds;
  let bytes = 0;
  for (const held of registry.values()) {
    noops += held.stats.noops;
    tailParses += held.stats.tailParses;
    fullBuilds += held.stats.fullBuilds;
    bytes += held.materializedBytes;
  }
  emitEvent("transcript.index.minute", {
    tsMs: indexWindowStartMs === 0 ? transcriptMinuteSlot(nowMs) : indexWindowStartMs,
    n1: noops - reportedNoops,
    n2: tailParses - reportedTailParses,
    n3: fullBuilds - reportedFullBuilds,
    n4: windowEvictions,
    fields: {
      thrash_evictions: windowThrashEvictions,
      registry_entries: registry.size,
      registry_bytes: bytes,
      cap_bytes: registryLimits.maxBytes,
    },
  });
  reportedNoops = noops;
  reportedTailParses = tailParses;
  reportedFullBuilds = fullBuilds;
  windowEvictions = 0;
  windowThrashEvictions = 0;
  indexWindowStartMs = transcriptMinuteSlot(nowMs);
}

/**
 * FORK 2026-11-29: `listener` is called with the path of each index the registry demotes or
 * evicts. Returns the unsubscribe.
 */
export function onTranscriptIndexRelease(
  listener: (filePath: string, kind: TranscriptIndexReleaseKind) => void,
): () => void {
  releaseListeners.add(listener);
  return () => releaseListeners.delete(listener);
}

function notifyRelease(filePath: string, kind: TranscriptIndexReleaseKind): void {
  for (const listener of releaseListeners) {
    listener(filePath, kind);
  }
}

/**
 * FORK 2026-11-29 (secret keeper turn 20): forget the index for `filePath` whole, because the file was rewritten in
 * place: the next read builds it again under a new epoch. The caches above are told, as on an eviction.
 */
export function dropTranscriptIndex(filePath: string): boolean {
  const held = registry.get(filePath);
  if (!held) {
    return false;
  }
  registry.delete(filePath);
  retireIndexStats(held);
  notifyRelease(filePath, "evict");
  return true;
}

/**
 * FORK 2026-11-29: drop the parsed rows of the index for `filePath`, if the registry holds one,
 * because a cache above it let go of what it projected from them. No release notice: the caller
 * is the one letting go.
 */
export function demoteTranscriptIndex(
  filePath: string,
  reason: TranscriptRowsDropReason = "read cache",
): boolean {
  const held = registry.get(filePath);
  if (!held?.demote(reason)) {
    return false;
  }
  demotionsTotal++;
  return true;
}

function noteEviction(evicted: TranscriptIndex, key: string) {
  const now = Date.now();
  const age = now - evicted.lastRefreshAtMs;
  if (evicted.lastRefreshAtMs <= 0 || age >= TRANSCRIPT_INDEX_THRASH_WINDOW_MS) return;
  thrashEvictionsSinceWarn++;
  // logging.md §4.4: the exact COUNT rides transcript.index.minute (thrash_evictions), which is
  // why the per-occurrence mark below may be throttled without losing the volume signal. It is
  // throttled on the SAME clock as the journal warning, deliberately: a registry over its cap
  // evicts a recently-read index on essentially every chat.history poll, and an unthrottled mark
  // would fill the writer's bounded 20,000-record queue — which drops the NEWEST record — so one
  // pathological registry would blind every other subsystem's events for the duration.
  windowThrashEvictions++;
  if (now - lastThrashWarnMs < THRASH_WARN_INTERVAL_MS) return;
  emitEvent("transcript.index.thrash", {
    n1: age,
    n2: registryLimits.maxBytes,
    n3: registry.size,
  });
  lastThrashWarnMs = now;
  const count = thrashEvictionsSinceWarn;
  thrashEvictionsSinceWarn = 0;
  const capMiB = Math.round(registryLimits.maxBytes / (1024 * 1024));
  (thrashLog ?? log.warn)(
    `transcript index registry is thrashing: evicted ${path.basename(key)} ` +
      `${Math.round(age / 1000)}s after its last read (${count} such eviction(s) since the last ` +
      `warning; cap ${capMiB} MiB / ${registryLimits.maxEntries} files; raise ` +
      `${TRANSCRIPT_INDEX_MAX_BYTES_ENV} if this repeats)`,
  );
}

/**
 * LRU registry of `TranscriptIndex` instances, keyed by file path. Evicts least-recently-used
 * indexes while the count exceeds TRANSCRIPT_INDEX_REGISTRY_MAX_ENTRIES or the summed
 * `indexedBytes` exceeds TRANSCRIPT_INDEX_REGISTRY_MAX_BYTES — never the index being returned,
 * which alone may exceed the byte cap. Sizes are as of each index's last refresh, so the index
 * handed out here is counted from the next call on.
 */
export function getTranscriptIndex(filePath: string): TranscriptIndex {
  // The window is advanced FIRST, before this call changes anything: the registry is the one seam
  // every history read passes through, so riding it beats a timer (nothing to unref, and a quiet
  // gateway emits nothing rather than a run of zeroes). Advancing after the eviction loop would
  // fold this call's evictions into the window that is closing while its refresh counters land in
  // the next one — one call of skew, in opposite directions, at every boundary.
  const nowMs = Date.now();
  const slot = transcriptMinuteSlot(nowMs);
  if (indexWindowStartMs === 0) {
    indexWindowStartMs = slot;
  } else if (slot !== indexWindowStartMs) {
    flushTranscriptIndexRollup(nowMs);
  }
  if (rereadWindowStartMs === 0) {
    rereadWindowStartMs = nowMs;
  } else if (nowMs - rereadWindowStartMs >= REREAD_SUMMARY_WINDOW_MS) {
    flushRereadSummary(nowMs);
  }
  const ix = registry.get(filePath) ?? new TranscriptIndex(filePath);
  ix.lastUsedMs = nowMs;
  registry.delete(filePath);
  registry.set(filePath, ix);
  enforceRegistryLimits(ix);
  return ix;
}

function evictIndex(key: string, held: TranscriptIndex): void {
  registry.delete(key);
  // Fold the evicted index's counters in before the instance is dropped, or the next window's
  // delta goes negative (logging.md §4.4).
  retireIndexStats(held);
  windowEvictions++;
  evictionsTotal++;
  noteEviction(held, key);
  notifyRelease(key, "evict");
}

/**
 * FORK 2026-12-09: drop the rows of indexes nobody read for idleDemoteMs and the whole index after
 * idleEvictMs, at most once per IDLE_SWEEP_INTERVAL_MS. Files a cache above holds are its to
 * release (it runs the same clock). One log line per sweep that released something.
 */
function sweepIdleIndexes(keep: TranscriptIndex, nowMs: number): void {
  if (nowMs - lastIdleSweepMs < IDLE_SWEEP_INTERVAL_MS) {
    return;
  }
  lastIdleSweepMs = nowMs;
  let demoted = 0;
  let evicted = 0;
  let freedRows = 0;
  let freedStructure = 0;
  for (const [key, held] of registry) {
    if (held === keep || heldAbove(key) || held.lastUsedMs <= 0) {
      continue;
    }
    const idleMs = nowMs - held.lastUsedMs;
    if (idleMs >= registryLimits.idleEvictMs) {
      freedRows += held.materializedBytes;
      freedStructure += held.structureBytes;
      evictIndex(key, held);
      evicted++;
    } else if (idleMs >= registryLimits.idleDemoteMs && held.isMaterialized) {
      freedRows += held.materializedBytes;
      held.demote("idle");
      windowEvictions++;
      demotionsTotal++;
      notifyRelease(key, "demote");
      demoted++;
    }
  }
  if (demoted + evicted > 0) {
    idleReleasesTotal += demoted + evicted;
    log.info(
      `transcript index: released ${demoted + evicted} idle index(es) ` +
        `(${demoted} rows dropped after ${Math.round(registryLimits.idleDemoteMs / 60_000)} min, ` +
        `${evicted} evicted after ${Math.round(registryLimits.idleEvictMs / 60_000)} min; ` +
        `~${Math.round(freedRows / (1024 * 1024))} MB of file rows, ` +
        `~${Math.round(freedStructure / (1024 * 1024))} MB of structure)`,
    );
  }
}

/**
 * Idle indexes first (sweepIdleIndexes); then over the structure budget or the file ceiling, evict
 * least-recently-used indexes; over the rows budget, demote them (fork notes above
 * TRANSCRIPT_INDEX_REGISTRY_MAX_ENTRIES). Never `keep` (see getTranscriptIndex).
 */
function enforceRegistryLimits(keep: TranscriptIndex): void {
  sweepIdleIndexes(keep, Date.now());
  let structure = 0;
  for (const held of registry.values()) {
    structure += held.structureBytes;
  }
  for (const [key, held] of registry) {
    if (
      registry.size <= registryLimits.maxEntries &&
      structure <= registryLimits.maxStructureBytes
    ) {
      break;
    }
    if (held === keep) {
      continue;
    }
    structure -= held.structureBytes;
    evictIndex(key, held);
  }
  let bytes = 0;
  for (const [key, held] of registry) {
    if (!heldAbove(key)) bytes += held.materializedBytes;
  }
  for (const [key, held] of registry) {
    if (bytes <= registryLimits.maxBytes) break;
    if (held === keep || !held.isMaterialized || heldAbove(key)) {
      continue;
    }
    const freed = held.materializedBytes;
    held.demote("budget");
    bytes -= freed;
    windowEvictions++;
    demotionsTotal++;
    noteEviction(held, key);
    notifyRelease(key, "demote");
  }
}

function retireIndexStats(held: TranscriptIndex): void {
  retiredNoops += held.stats.noops;
  retiredTailParses += held.stats.tailParses;
  retiredFullBuilds += held.stats.fullBuilds;
}

/** Below this size a full build is short enough to run in one piece (the sync path). */
export const TRANSCRIPT_INDEX_PREWARM_MIN_BYTES = 2 * 1024 * 1024;
/** Bytes parsed per slice by prewarmTranscriptIndex: ~20-40 ms of parse on a Pi 5. */
export const TRANSCRIPT_INDEX_PREWARM_SLICE_BYTES = 1024 * 1024;
const prewarmsInFlight = new Map<string, Promise<void>>();

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * FORK 2026-11-28 — before a synchronous read of `filePath` (chat.history), do the one expensive
 * thing `refresh()` might do, a full build, in slices that give the event loop back. On the Pi a
 * full build of a 50 MB transcript was one 1.2 to 1.7 s block, and with 17 open tabs over a
 * 16-file / 512 MiB registry the evicted indexes were rebuilt on almost every poll (the thrash
 * warning, 168 times on 2026-11-28). The new index replaces the registry's (counted as a build,
 * not an eviction), so the read that follows is a noop or a short tail parse. A tail, a fresh
 * index, a small file, or a vanished one is left to `refresh()`. One build per file at a time.
 */
export async function prewarmTranscriptIndex(
  filePath: string,
  opts: {
    minBytes?: number;
    sliceBytes?: number;
    pause?: () => Promise<void>;
    runSlice?: <T>(fn: () => T) => T;
  } = {},
): Promise<void> {
  const running = prewarmsInFlight.get(filePath);
  if (running) {
    return await running;
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return;
  }
  if (st.size < (opts.minBytes ?? TRANSCRIPT_INDEX_PREWARM_MIN_BYTES)) {
    return;
  }
  const existing = registry.get(filePath);
  let cause: string;
  try {
    cause = existing ? existing.plannedRefresh(st) : "first";
  } catch {
    return;
  }
  if ((cause === "noop" || cause === "tail") && existing && !existing.isMaterialized) {
    // FORK 2026-11-29: a demoted index's rows, read back in slices (the refresh that follows
    // finds them, or reads them itself if this was overtaken).
    const materialize = (async () => {
      try {
        if (
          await existing.materializeInSlices(
            opts.sliceBytes ?? TRANSCRIPT_INDEX_PREWARM_SLICE_BYTES,
            opts.pause ?? yieldToEventLoop,
            opts.runSlice,
          )
        ) {
          enforceRegistryLimits(existing);
        }
      } catch {
        // vanished or unreadable: the synchronous read reports it as before
      }
    })();
    prewarmsInFlight.set(filePath, materialize);
    try {
      await materialize;
    } finally {
      prewarmsInFlight.delete(filePath);
    }
    return;
  }
  if (cause === "noop" || cause === "tail") {
    return;
  }
  const existingRefreshedAt = existing?.lastRefreshAtMs;
  const build = (async () => {
    const ix = new TranscriptIndex(filePath);
    try {
      await ix.buildInSlices(
        st,
        cause,
        opts.sliceBytes ?? TRANSCRIPT_INDEX_PREWARM_SLICE_BYTES,
        opts.pause ?? yieldToEventLoop,
        opts.runSlice,
      );
    } catch {
      return; // vanished or unreadable mid-build: the synchronous read reports it as before
    }
    const current = registry.get(filePath);
    if (current !== existing || current?.lastRefreshAtMs !== existingRefreshedAt) {
      return; // someone refreshed this path meanwhile; theirs stands
    }
    if (current) {
      retireIndexStats(current);
      registry.delete(filePath);
    }
    ix.lastUsedMs = Date.now();
    registry.set(filePath, ix);
    enforceRegistryLimits(ix);
  })();
  prewarmsInFlight.set(filePath, build);
  try {
    await build;
  } finally {
    prewarmsInFlight.delete(filePath);
  }
}

// FORK 2026-09-24 (final whole-branch review item 10) — a tree transcript the index cannot serve
// row-for-row (session-utils.fs.ts loadTreeTranscriptFromIndex) goes to the legacy loader, which
// re-reads and re-parses the whole file on every cache miss: the M20 cost this branch removes,
// silently back for that file. Logged once per file per process, with the reason and the basename.
const legacyFallbackLogged = new Set<string>();
let legacyFallbackLog: ((message: string) => void) | undefined;

/**
 * logging.md L1/L4: a label is ONE categorical dimension, so the reason is folded to a lowercase
 * token. `indexFidelityGap` returns prose for two of its five cases ("no session header", "header
 * version 3"), and those contain spaces — the writer's label rule would NULL them rather than
 * reject them, so the row would land looking valid and saying nothing. That silent shape is the
 * failure mode this optic exists to end, which is why the fold is mechanical and not a convention.
 */
function fallbackReasonLabel(reason: string): string {
  const folded = reason
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return folded === "" ? "unknown" : folded;
}

export function noteLegacyLoaderFallback(filePath: string, reason: string): void {
  if (legacyFallbackLogged.has(filePath)) {
    return;
  }
  legacyFallbackLogged.add(filePath);
  // AFTER the dedupe guard, so the cadence is §4.4's "once per file per boot". Before it, a
  // transcript with a fidelity gap — i.e. one already paying the whole-file re-read — would emit
  // on every poll. KNOWN GAP: the row says WHY but not WHICH transcript, because its catalog row
  // declares no field that could carry a file identity and this unit does not own catalog.ts.
  emitEvent("transcript.legacy_fallback", { label: fallbackReasonLabel(reason) });
  (legacyFallbackLog ?? log.info)(
    `transcript ${path.basename(filePath)} is read by the legacy loader (${reason}): ` +
      "every change re-reads the whole file (logged once per file)",
  );
}

/** Test hook: capture the legacy-loader fallback line instead of logging it. */
export function __setLegacyLoaderFallbackLogForTest(sink: (message: string) => void): void {
  legacyFallbackLog = sink;
}

// FORK 2026-09-24 (fix-cycle-hang) — a transcript whose leaf chain loops is served from a
// cycle-safe walk (walkParentChain: this index's, or the legacy loader's over pi's own index)
// instead of pi's getBranch(), which never returns on it. Same once-per-file-per-process pattern as
// the legacy-loader note above, but a WARN: a loop means the file is damaged, and the rows served
// stop at the first repeated id. Basename only, never the directory.
const parentCycleLogged = new Set<string>();
let parentCycleLog: ((message: string) => void) | undefined;

export function noteTranscriptParentCycle(
  filePath: string,
  cycleAtId: string,
  walk: "index" | "legacy",
): void {
  if (parentCycleLogged.has(filePath)) {
    return;
  }
  parentCycleLogged.add(filePath);
  (parentCycleLog ?? log.warn)(
    `transcript ${path.basename(filePath)} has a parentId cycle at entry ${cycleAtId} ` +
      `(${walk} walk): serving the leaf's chain up to the first repeated id instead of pi's ` +
      "getBranch(), which never returns on a cycle (logged once per file)",
  );
}

/** Test hook: capture the parent-cycle warning instead of logging it. */
export function __setTranscriptParentCycleLogForTest(sink: (message: string) => void): void {
  parentCycleLog = sink;
}

/**
 * Also restores the default registry limits (re-reading the env), the thrash-warning state, the
 * legacy-loader fallback log, the parent-cycle log and the `transcript.index.minute` rollup.
 * The rollup MUST be reset here: `registry.clear()` drops instances without folding their stats
 * into `retired*`, so a surviving `reported*` would make the next window's delta negative.
 */
export function __resetTranscriptIndexRegistryForTest(): void {
  registry.clear();
  heldAbove = () => false;
  demotionsTotal = 0;
  evictionsTotal = 0;
  idleReleasesTotal = 0;
  lastIdleSweepMs = 0;
  prewarmsInFlight.clear();
  registryLimits = defaultRegistryLimits();
  thrashLog = undefined;
  lastThrashWarnMs = Number.NEGATIVE_INFINITY;
  thrashEvictionsSinceWarn = 0;
  legacyFallbackLogged.clear();
  legacyFallbackLog = undefined;
  parentCycleLogged.clear();
  parentCycleLog = undefined;
  indexWindowStartMs = 0;
  retiredNoops = 0;
  retiredTailParses = 0;
  retiredFullBuilds = 0;
  reportedNoops = 0;
  reportedTailParses = 0;
  reportedFullBuilds = 0;
  windowEvictions = 0;
  windowThrashEvictions = 0;
  rereadWindow.clear();
  rereadWindowStartMs = 0;
  rereadsTotal = 0;
  rereadBytesTotal = 0;
  rereadLog = undefined;
}

/** Test hook: capture the thrash warning instead of logging it. */
export function __setTranscriptIndexThrashLogForTest(sink: (message: string) => void): void {
  thrashLog = sink;
}

/** Test hook: shrink the registry limits so eviction can be exercised with tiny files. */
export function __setTranscriptIndexRegistryLimitsForTest(limits: {
  maxEntries?: number;
  maxBytes?: number;
  maxStructureBytes?: number;
  idleDemoteMs?: number;
  idleEvictMs?: number;
}): void {
  registryLimits = { ...registryLimits, ...limits };
  lastIdleSweepMs = 0;
}

/** Test hook: registry keys, least- to most-recently used, without touching LRU order. */
export function __transcriptIndexRegistryKeysForTest(): string[] {
  return [...registry.keys()];
}

// FORK 2026-11-29: diag.caches row. Bytes = file bytes whose rows are held parsed (about 1.15x
// that on the heap); the structure of every held index is in the note.
registerCache("gateway.transcript-index", () => {
  let parsedBytes = 0;
  let parsed = 0;
  let lines = 0;
  let noops = retiredNoops;
  let tailParses = retiredTailParses;
  let fullBuilds = retiredFullBuilds;
  let rereads = 0;
  let structure = 0;
  let memo = 0;
  for (const held of registry.values()) {
    parsedBytes += held.materializedBytes;
    parsed += held.isMaterialized ? 1 : 0;
    lines += held.entryCount;
    structure += held.structureBytes;
    memo += held.projectionMemo.size;
    noops += held.stats.noops;
    tailParses += held.stats.tailParses;
    fullBuilds += held.stats.fullBuilds;
    rereads += held.rematerializations;
  }
  return {
    entries: registry.size,
    bytes: parsedBytes,
    bytesBasis: "file",
    limitBytes: registryLimits.maxBytes,
    limitEntries: registryLimits.maxEntries,
    hits: noops + tailParses,
    misses: fullBuilds + rereads,
    evictions: evictionsTotal + demotionsTotal,
    note:
      `${parsed} of ${registry.size} hold parsed rows; structure ${lines} lines + ${memo} memo ` +
      `(~${Math.round(structure / (1024 * 1024))} of ` +
      `${Math.round(registryLimits.maxStructureBytes / (1024 * 1024))} MB est.); ` +
      `${demotionsTotal} demoted, ${evictionsTotal} evicted (${idleReleasesTotal} idle), ` +
      `${rereads} row re-reads, ${fullBuilds} full builds; ` +
      `${rereadsTotal} re-reads since start, ${Math.round(rereadBytesTotal / (1024 * 1024))} MB parsed again`,
  };
});
