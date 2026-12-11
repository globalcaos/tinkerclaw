/**
 * FORK 2026-12-09 (gateway-memory lane ENGRAM) — the FTS worker's on-disk index over one engram
 * events file. The worker holds NO parsed corpus any more.
 *
 * WHY. Measured on the live gateway (develop 7897441): the FTS worker parsed the whole shared
 * experience log (309 MB, 34,870 lines, growing 3-47 MB a day) into its own heap and kept it, with
 * a lower-cased copy and a trigram index beside it: 1.9 GB at every gateway start, ~1 GB steady, 30 %
 * of the process RSS. Its 2048 MB `resourceLimits` cap did nothing, because the gateway's global
 * `--max-old-space-size` wins over a Worker's limits in V8. The owner's rule (J1 §1.5, §4.2): RAM is
 * a cache over the record on disk, one record, read by address.
 *
 * SHAPE. One SQLite file per events file, `<events dir>/.fts-index/<file>.sqlite`:
 *   - `ev(pos, off, len, fp)`: one row per event line, `pos` its 0-based ordinal, `[off, off+len)`
 *     the bytes JSON.parse reads, `fp` the snapshot fingerprint of events [0..pos] (fts-fingerprint).
 *   - `fts`: a contentless FTS5 table (`tokenize='trigram case_sensitive 1'`, `detail=none`) over
 *     each event's JS-lower-cased content, rowid = pos. Contentless: the text stays in the events
 *     file only, so the index is not a second copy of the record.
 *   - `meta`: the file identity (dev, ino), the byte offset indexed so far (the end of the last
 *     complete line), the 64 bytes before it (a rewrite-in-place guard), the event count and the
 *     running fingerprint.
 *
 * INCREMENTAL. Each `step` indexes the next chunk of complete lines from the stored offset, in one
 * IMMEDIATE transaction (so two processes never index the same bytes). A replaced file (new inode),
 * a shorter file, or changed bytes before the offset resets the index to byte 0. A trailing line
 * without its newline is left for a later step. The first build of a large file runs in chunks the
 * worker interleaves with requests; until it is done a request is answered for the indexed prefix
 * and says so (`complete: false`).
 *
 * EXACT. A search returns what `ftsSearch` (search-index.ts) returns over the same events:
 *   1. per distinct query term, the FTS5 rows holding every trigram of the term — a SUPERSET of
 *      the events containing it (the content was lower-cased by JS before indexing, and the trigram
 *      tokenizer folds nothing with case_sensitive 1). A term FTS5 cannot index (fewer than 3 code
 *      points, or a lone surrogate) gets every row as candidates.
 *   2. the candidates' lines are read from the events file by offset, in file order, parsed one at
 *      a time, filtered and scored by `ftsRawScore` with those candidate sets as masks — the same
 *      function, the same term order, so the same float sums — and dropped.
 *   3. a stable sort by score: ties keep file order, as in `ftsSearch`.
 * `detail=none` stores no positions, so a term is matched as an AND of its trigrams (FTS5 refuses
 * phrase queries without positions). That only widens the superset; step 2's indexOf decides.
 */

import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import type { MemoryEvent } from "./event-types.js";
import {
  contentLengthForFingerprint,
  extendFingerprintParts,
  FNV_OFFSET_BASIS,
} from "./fts-fingerprint.js";
import {
  ftsFilterPredicate,
  ftsNormalisedScore,
  ftsRawScore,
  type ParsedFtsQuery,
} from "./fts-scoring.js";
import type { SearchFilters } from "./search-index.js";

/** Bump when the tables or what a row means change: an older index is rebuilt. */
const SCHEMA_VERSION = 1;
/** Bytes before the indexed offset that must still be the same for an append to be trusted. */
const GUARD_BYTES = 64;
/**
 * File bytes one step reads and indexes in one transaction. A request waits behind at most one
 * step of a background build, so this bounds that wait (measured on the Spark: see the bible).
 */
export const FTS_INDEX_STEP_BYTES = 2 * 1024 * 1024;
/** Candidate lines read in one go, when they sit close together in the file. */
const READ_BATCH_BYTES = 4 * 1024 * 1024;
/** Two candidates further apart than this are read separately rather than across the gap. */
const READ_GAP_BYTES = 64 * 1024;

/** Where the index for `filePath` lives: a hidden folder beside it (readers list only *.jsonl). */
export function ftsIndexPathFor(filePath: string): string {
  return join(dirname(filePath), ".fts-index", `${basename(filePath)}.sqlite`);
}

export interface FtsIndexHit {
  pos: number;
  id: string;
  score: number;
}

interface Meta {
  dev: number;
  ino: number;
  offset: number;
  events: number;
  fp: number;
  guard: Buffer;
}

function freshMeta(dev: number, ino: number): Meta {
  return { dev, ino, offset: 0, events: 0, fp: FNV_OFFSET_BASIS, guard: Buffer.alloc(0) };
}

function readAt(fd: number, start: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const n = readSync(fd, buf, read, length - read, start + read);
    if (n === 0) {
      break;
    }
    read += n;
  }
  return read === length ? buf : buf.subarray(0, read);
}

/** True when `s` holds no lone surrogate (ES2024's isWellFormed, which the ES2023 lib lacks). */
function isWellFormedUtf16(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (d < 0xdc00 || d > 0xdfff) {
        return false;
      }
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * The FTS5 query that matches every row holding all of `term`'s trigrams, or null when FTS5 cannot
 * narrow the term (fewer than three code points, a lone surrogate, or a NUL).
 */
export function trigramMatchQuery(term: string): string | null {
  if (!isWellFormedUtf16(term) || term.includes("\u0000")) {
    return null;
  }
  const points = Array.from(term);
  if (points.length < 3) {
    return null;
  }
  const trigrams = new Set<string>();
  for (let i = 0; i + 3 <= points.length; i++) {
    trigrams.add(points[i] + points[i + 1] + points[i + 2]);
  }
  return [...trigrams].map((t) => `"${t.replaceAll('"', '""')}"`).join(" AND ");
}

export interface FtsIndexStepResult {
  /** True when no complete line is left past the indexed offset. */
  caughtUp: boolean;
  /** Events this step added. */
  added: number;
}

export interface FtsIndexSearchResult {
  hits: FtsIndexHit[];
  /** Events the search covered: min(requested, indexed). */
  searched: number;
  /** Candidate lines read from the events file. */
  linesRead: number;
}

/**
 * One events file's index. Not thread-safe; one per file per thread. Throws on I/O errors and on a
 * line that does not parse (after committing every line before it).
 */
export class FtsDiskIndex {
  readonly filePath: string;
  readonly indexPath: string;
  private db: Database.Database;
  private meta: Meta;
  /** Builds from byte 0 this object started (opening an empty index counts as one). */
  builds = 0;
  /** True when the last step found no complete line past the offset. */
  caughtUp = false;
  /** File size seen by the last step. */
  fileBytes = 0;
  private readonly stmts: {
    getMeta: Database.Statement;
    putMeta: Database.Statement;
    insEv: Database.Statement;
    insFts: Database.Statement;
    fpAt: Database.Statement;
    rowsFrom: Database.Statement;
    clearEv: Database.Statement;
    clearFts: Database.Statement;
  };
  private readonly matchStmt: Database.Statement;

  constructor(filePath: string, indexPath: string = ftsIndexPathFor(filePath)) {
    this.filePath = filePath;
    this.indexPath = indexPath;
    mkdirSync(dirname(indexPath), { recursive: true });
    this.db = FtsDiskIndex.openDb(indexPath);
    const db = this.db;
    this.stmts = {
      getMeta: db.prepare(
        "SELECT version, dev, ino, off, events, fp, guard FROM meta WHERE id = 1",
      ),
      putMeta: db.prepare(
        "INSERT OR REPLACE INTO meta(id, version, dev, ino, off, events, fp, guard) VALUES (1, ?, ?, ?, ?, ?, ?, ?)",
      ),
      insEv: db.prepare("INSERT INTO ev(pos, off, len, fp) VALUES (?, ?, ?, ?)"),
      insFts: db.prepare("INSERT INTO fts(rowid, body) VALUES (?, ?)"),
      fpAt: db.prepare("SELECT fp FROM ev WHERE pos = ?").pluck(),
      rowsFrom: db.prepare("SELECT pos, off, len FROM ev WHERE pos < ? ORDER BY pos").raw(),
      clearEv: db.prepare("DELETE FROM ev"),
      clearFts: db.prepare("INSERT INTO fts(fts) VALUES('delete-all')"),
    };
    this.matchStmt = db.prepare("SELECT rowid FROM fts WHERE fts MATCH ?").pluck();
    const row = this.stmts.getMeta.get() as
      | {
          version: number;
          dev: number;
          ino: number;
          off: number;
          events: number;
          fp: number;
          guard: Buffer;
        }
      | undefined;
    if (row && row.version === SCHEMA_VERSION) {
      this.meta = {
        dev: row.dev,
        ino: row.ino,
        offset: row.off,
        events: row.events,
        fp: row.fp,
        guard: Buffer.from(row.guard ?? Buffer.alloc(0)),
      };
    } else {
      this.meta = freshMeta(-1, -1);
      this.db.transaction(() => this.clear(this.meta)).immediate();
    }
    if (this.meta.offset === 0 && this.meta.events === 0) {
      this.builds = 1;
    }
  }

  /** Opens (or creates) the index database; a file SQLite cannot read is deleted and recreated. */
  private static openDb(indexPath: string): Database.Database {
    const open = (): Database.Database => {
      const db = new Database(indexPath);
      try {
        db.pragma("journal_mode = WAL");
        db.pragma("synchronous = NORMAL");
        db.pragma("busy_timeout = 5000");
        db.exec(`
          CREATE TABLE IF NOT EXISTS meta(
            id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, dev INTEGER NOT NULL,
            ino INTEGER NOT NULL, off INTEGER NOT NULL, events INTEGER NOT NULL, fp INTEGER NOT NULL,
            guard BLOB);
          CREATE TABLE IF NOT EXISTS ev(
            pos INTEGER PRIMARY KEY, off INTEGER NOT NULL, len INTEGER NOT NULL, fp INTEGER NOT NULL);
          CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
            body, content='', columnsize=0, detail=none, tokenize='trigram case_sensitive 1');
        `);
        return db;
      } catch (err) {
        db.close();
        throw err;
      }
    };
    try {
      return open();
    } catch {
      // Corrupt or foreign: the index is rebuildable from the record, so start a new one.
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${indexPath}${suffix}`, { force: true });
      }
      return open();
    }
  }

  get indexedEvents(): number {
    return this.meta.events;
  }

  get indexedBytes(): number {
    return this.meta.offset;
  }

  /** Empty both tables and store `meta` as the new state. Call inside a write transaction. */
  private clear(meta: Meta): void {
    this.stmts.clearEv.run();
    this.stmts.clearFts.run();
    this.writeMeta(meta);
  }

  private writeMeta(meta: Meta): void {
    this.stmts.putMeta.run(
      SCHEMA_VERSION,
      meta.dev,
      meta.ino,
      meta.offset,
      meta.events,
      meta.fp,
      meta.guard,
    );
  }

  /** Forget everything indexed; the next step starts from byte 0. */
  reset(): void {
    this.db
      .transaction(() => {
        this.meta = freshMeta(-1, -1);
        this.clear(this.meta);
      })
      .immediate();
    this.builds += 1;
    this.caughtUp = false;
  }

  /**
   * Index the next chunk of complete lines. Returns undefined when the events file does not exist.
   * A line that does not parse throws, after the lines before it are committed.
   */
  step(): FtsIndexStepResult | undefined {
    let fd: number;
    try {
      fd = openSync(this.filePath, "r");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw err;
    }
    try {
      // Nothing new since this object's last step (the common request): no write transaction.
      const pre = fstatSync(fd);
      if (
        this.meta.events + this.meta.offset > 0 &&
        pre.size === this.meta.offset &&
        !this.mustReset(fd, pre.dev, pre.ino, pre.size)
      ) {
        this.fileBytes = pre.size;
        this.caughtUp = true;
        return { caughtUp: true, added: 0 };
      }
      let parseError: unknown;
      const result = this.db
        .transaction((): FtsIndexStepResult => {
          // Re-read inside the write lock: another process may have indexed since.
          const stored = this.stmts.getMeta.get() as
            | { dev: number; ino: number; off: number; events: number; fp: number; guard: Buffer }
            | undefined;
          if (stored) {
            this.meta = {
              dev: stored.dev,
              ino: stored.ino,
              offset: stored.off,
              events: stored.events,
              fp: stored.fp,
              guard: Buffer.from(stored.guard ?? Buffer.alloc(0)),
            };
          }
          const st = fstatSync(fd);
          this.fileBytes = st.size;
          let dirty = false;
          if (this.mustReset(fd, st.dev, st.ino, st.size)) {
            this.meta = freshMeta(st.dev, st.ino);
            this.clear(this.meta);
            this.builds += 1;
          } else if (this.meta.dev !== st.dev || this.meta.ino !== st.ino) {
            this.meta.dev = st.dev; // a fresh index learns its file
            this.meta.ino = st.ino;
            dirty = true;
          }
          const start = this.meta.offset;
          if (st.size <= start) {
            if (dirty) {
              this.writeMeta(this.meta);
            }
            return { caughtUp: true, added: 0 };
          }
          let want = Math.min(FTS_INDEX_STEP_BYTES, st.size - start);
          let buf = readAt(fd, start, want);
          let lastNewline = buf.lastIndexOf(0x0a);
          // One line longer than a step: widen the read until its newline (or the end) is in it.
          while (lastNewline < 0 && start + buf.length < st.size) {
            want = Math.min(want * 2, st.size - start);
            buf = readAt(fd, start, want);
            lastNewline = buf.lastIndexOf(0x0a);
          }
          const readToEnd = start + buf.length >= st.size;
          if (lastNewline < 0) {
            if (dirty) {
              this.writeMeta(this.meta);
            }
            return { caughtUp: true, added: 0 }; // only a line still being written
          }
          let consumed = 0;
          let added = 0;
          let lineStart = 0;
          for (let nl = buf.indexOf(0x0a); nl !== -1 && nl <= lastNewline; ) {
            let text = buf.toString("utf8", lineStart, nl);
            let lineByte = start + lineStart;
            const next = nl + 1;
            if (this.meta.events === 0) {
              // `loadCache` trims the whole file, which reaches only the first line's lead.
              const trimmed = text.trimStart();
              if (trimmed.length !== text.length) {
                lineByte += Buffer.byteLength(text.slice(0, text.length - trimmed.length), "utf8");
                text = trimmed;
              }
            }
            if (text !== "") {
              let event: MemoryEvent;
              try {
                event = JSON.parse(text) as MemoryEvent;
              } catch (err) {
                parseError = err;
                break;
              }
              const pos = this.meta.events;
              const fp = extendFingerprintParts(
                this.meta.fp,
                String(event.id),
                contentLengthForFingerprint(event),
              );
              // The raw byte range, not the decoded text's length: invalid UTF-8 decodes to U+FFFD.
              this.stmts.insEv.run(pos, lineByte, start + nl - lineByte, fp);
              this.stmts.insFts.run(
                pos,
                typeof event.content === "string" ? event.content.toLowerCase() : "",
              );
              this.meta.events = pos + 1;
              this.meta.fp = fp;
              added++;
            }
            consumed = next;
            lineStart = next;
            nl = buf.indexOf(0x0a, lineStart);
          }
          if (consumed > 0) {
            this.meta.offset = start + consumed;
            this.meta.guard =
              consumed >= GUARD_BYTES
                ? Buffer.from(buf.subarray(consumed - GUARD_BYTES, consumed))
                : readAt(
                    fd,
                    Math.max(0, this.meta.offset - GUARD_BYTES),
                    Math.min(GUARD_BYTES, this.meta.offset),
                  );
            dirty = true;
          }
          if (dirty) {
            this.writeMeta(this.meta);
          }
          return { caughtUp: parseError === undefined && readToEnd, added };
        })
        .immediate();
      this.caughtUp = result.caughtUp;
      if (parseError !== undefined) {
        this.caughtUp = false;
        throw parseError;
      }
      return result;
    } finally {
      closeSync(fd);
    }
  }

  /** The file is not an append to what was indexed: replaced, shorter, or changed before the offset. */
  private mustReset(fd: number, dev: number, ino: number, size: number): boolean {
    const m = this.meta;
    if (m.offset === 0 && m.events === 0) {
      return false;
    }
    if (m.dev !== dev || m.ino !== ino || size < m.offset) {
      return true;
    }
    const guardStart = m.offset - m.guard.length;
    return !readAt(fd, guardStart, m.guard.length).equals(m.guard);
  }

  /** The fingerprint of the first `count` indexed events, or undefined past the indexed end. */
  prefixFingerprint(count: number): number | undefined {
    if (count === 0) {
      return FNV_OFFSET_BASIS;
    }
    if (count > this.meta.events) {
      return undefined;
    }
    return this.stmts.fpAt.get(count - 1) as number | undefined;
  }

  /** Bitset over [0, n): the rows that may contain `term`. */
  private candidates(term: string, n: number, words: number): Uint32Array {
    const mask = new Uint32Array(words);
    const match = trigramMatchQuery(term);
    if (match === null) {
      mask.fill(0xffffffff);
      if (n & 31) {
        mask[words - 1] = (1 << (n & 31)) - 1;
      }
      return mask;
    }
    for (const rowid of this.matchStmt.iterate(match) as IterableIterator<number>) {
      if (rowid < n) {
        mask[rowid >>> 5] |= 1 << (rowid & 31);
      }
    }
    return mask;
  }

  /**
   * `ftsSearch` over the first `count` events (or all indexed ones, if fewer), reading candidates
   * from the events file by offset. Positions are the events' ordinals in the file.
   */
  search(
    parsed: ParsedFtsQuery,
    count: number,
    topN: number,
    filters?: SearchFilters,
  ): FtsIndexSearchResult {
    const n = Math.min(count, this.meta.events);
    if (n === 0) {
      return { hits: [], searched: 0, linesRead: 0 };
    }
    const words = (n + 31) >>> 5;
    // One read snapshot of the index for the masks and the offsets.
    const { masks, rows } = this.db
      .transaction(() => {
        const masks = parsed.terms.map(([term]) => this.candidates(term, n, words));
        const union = new Uint32Array(words);
        for (const mask of masks) {
          for (let w = 0; w < words; w++) {
            union[w] |= mask[w];
          }
        }
        const rows: Array<[number, number, number]> = [];
        for (const row of this.stmts.rowsFrom.iterate(n) as IterableIterator<
          [number, number, number]
        >) {
          const pos = row[0];
          if (union[pos >>> 5] & (1 << (pos & 31))) {
            rows.push(row);
          }
        }
        return { masks, rows };
      })
      .deferred();
    const keep = ftsFilterPredicate(filters);
    const { terms, termCount } = parsed;
    const scored: FtsIndexHit[] = [];
    const fd = openSync(this.filePath, "r");
    try {
      let i = 0;
      while (i < rows.length) {
        // A batch of candidates close together in the file, read in one go.
        const batchStart = rows[i][1];
        let j = i + 1;
        while (
          j < rows.length &&
          rows[j][1] + rows[j][2] - batchStart <= READ_BATCH_BYTES &&
          rows[j][1] - (rows[j - 1][1] + rows[j - 1][2]) <= READ_GAP_BYTES
        ) {
          j++;
        }
        const last = rows[j - 1];
        const buf = readAt(fd, batchStart, last[1] + last[2] - batchStart);
        for (let k = i; k < j; k++) {
          const [pos, off, len] = rows[k];
          const event = JSON.parse(
            buf.toString("utf8", off - batchStart, off - batchStart + len),
          ) as MemoryEvent;
          if (keep !== null && !keep(event)) {
            continue;
          }
          const raw = ftsRawScore(event.content.toLowerCase(), terms, masks, pos);
          if (raw > 0) {
            scored.push({ pos, id: event.id, score: ftsNormalisedScore(raw, termCount) });
          }
        }
        i = j;
      }
    } finally {
      closeSync(fd);
    }
    // Stable: tied scores keep file order, as `ftsSearch` keeps corpus order.
    scored.sort((a, b) => b.score - a.score);
    return { hits: scored.slice(0, topN), searched: n, linesRead: rows.length };
  }

  /** True when the index database file is still the one this object has open. */
  stillOnDisk(): boolean {
    return existsSync(this.indexPath);
  }

  close(): void {
    if (this.db.open) {
      this.db.close();
    }
  }
}
