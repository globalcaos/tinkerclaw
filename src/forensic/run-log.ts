/* oxlint-disable typescript/no-explicit-any -- forensic dumps are dynamic JSON structures */
/**
 * A chat's forensic run as a log on disk, read by address (2026-12-09, bug id `forensic-run-whole-reads`).
 *
 * WHY. The pool form of 2026-12-03 (`run-store.ts`) kept each piece once, but the whole run still lived in the
 * gateway's heap: a call of a chat that had dropped out of the 20 held in memory read its file whole again
 * (`readRunFile`), and every call and every turn's end wrote the file whole again from memory. On busy boots
 * the gateway heap grew 300-750 MB/h; a 300 s sample of what stayed referenced had 89 MB from those reads.
 * The folder is 11 GB in 51k files, the largest 535 MB.
 *
 * WHAT IT IS. One file per chat (the same name as before), one JSON object per line, only ever appended:
 *
 *   {"v":3}                                   the first line
 *   {"p":<value>}                             pool entry n (n counts these lines): a message, a section, a tool list
 *   {"d":<call>,"la":<n>}                     a call pointing into the pool ({"$pool":…}, {"$join":…}); `la` is the
 *                                             pool entry of the last assistant message it was sent, -1 for none
 *   {"r":{"runId":…,"startedAt":…,"start":n}} the run's own fields; the last one counts
 *   {"a":<i>,"c":<content>}                   the answer to call i; the last one for i counts
 *
 * A call appends only what is new: the pool entries it adds and its own line. Nothing is ever rewritten, so a key
 * the scrubber took out of a line stays out. In memory a log is an index only: where each line is (offset,
 * length), a digest per pool entry to find a known piece, and a few fields per call. A call is read back by
 * range when someone asks for it. The scrubber's in-place rewrite keeps every line at its offset and length, and
 * pads with spaces, which JSON allows.
 *
 * A file of the earlier forms (everything spelled out, or the pool form) is turned into this form once, by a
 * streaming read that holds one piece at a time, the first time the chat is touched.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { safeJsonStringify } from "../utils/safe-json.js";
import { scanRunFile } from "./run-store.js";

export const LOG_HEADER = '{"v":3}\n';
const READ_CHUNK = 4 * 1024 * 1024;
/** A shorter section costs as much to point at as to spell out. */
const MIN_JOIN_CHARS = 64;
const READ_TRIES = 3;
/** Pool lines closer than this are read with one call; a span is never longer than SPAN_MAX. */
const GAP_MAX = 64 * 1024;
const SPAN_MAX = 8 * 1024 * 1024;
/** Rough heap cost of one index row; the index reports `bytes` on this basis ("estimate"). */
const POOL_ROW_BYTES = 112;
const CALL_ROW_BYTES = 224;
const ANSWER_ROW_BYTES = 64;

type Parts = Array<number | string>;

export type CallMeta = {
  off: number;
  len: number;
  timestamp: string;
  model: string;
  provider: string;
  chars: number;
  tokens: number;
  /** Pool entry of the last assistant message this call was sent (the answer to the call before), -1 for none. */
  lastAssistant: number;
};

export type RunFields = { runId: string; startedAt: string; start: number };

function poolRef(value: any): any {
  return value && typeof value === "object" && !Array.isArray(value) ? value.$pool : undefined;
}

function digest(text: string | Buffer): string {
  return crypto.createHash("sha1").update(text).digest("base64");
}

/** What shows that a file was written to: the scrubber keeps its inode and length, so the times tell. */
export function fileStamp(file: string): string {
  const s = fs.statSync(file, { bigint: true });
  return `${s.ino} ${s.size} ${s.mtimeNs} ${s.ctimeNs}`;
}

function stampOrNull(file: string): string | null {
  try {
    return fileStamp(file);
  } catch {
    return null;
  }
}

/** The index of one run log. Holds positions, digests and per-call fields, never a message. */
export class RunLog {
  file: string;
  /** The file as this index last saw it; a different stamp means someone else wrote it. */
  stamp = "";
  /** End of the last whole line. */
  end = 0;
  /** A last line with no newline (a write cut short): cut off before the next append. */
  tail = false;
  run: RunFields | null = null;
  readonly poolOff: number[] = [];
  readonly poolLen: number[] = [];
  /** Digest of a pool entry's text -> its first entry number. */
  readonly ids = new Map<string, number>();
  readonly calls: CallMeta[] = [];
  /** Call index -> [offset, length] of its last answer line. */
  readonly answers = new Map<number, [number, number]>();
  /** Set while the log is written in one go (a conversion); appends then go through it. */
  fd: number | undefined;

  constructor(file: string) {
    this.file = file;
  }

  bytes(): number {
    return (
      256 +
      this.poolOff.length * POOL_ROW_BYTES +
      this.calls.length * CALL_ROW_BYTES +
      this.answers.size * ANSWER_ROW_BYTES
    );
  }

  /** True when the file is still as this index left it (one stat). */
  fresh(): boolean {
    return stampOrNull(this.file) === this.stamp;
  }

  private addPool(text: string | Buffer, off: number, len: number): number {
    const id = this.poolOff.length;
    this.poolOff.push(off);
    this.poolLen.push(len);
    const h = digest(text);
    if (!this.ids.has(h)) {
      this.ids.set(h, id);
    }
    return id;
  }

  /** Lines that are not JSON (damage from outside): skipped, never a reason to drop the run. */
  badLines = 0;

  addCall(stored: any, la: number, off: number, len: number): CallMeta {
    const meta: CallMeta = {
      off,
      len,
      timestamp: typeof stored?.meta?.timestamp === "string" ? stored.meta.timestamp : "",
      model: typeof stored?.meta?.model === "string" ? stored.meta.model : "",
      provider: typeof stored?.meta?.provider === "string" ? stored.meta.provider : "",
      chars: Number(stored?.totals?.chars) || 0,
      tokens: Number(stored?.totals?.estimated_tokens) || 0,
      lastAssistant: Number.isInteger(la) ? la : -1,
    };
    this.calls.push(meta);
    return meta;
  }

  /** One line of the file at `off` (its length with the newline is `len`). */
  private takeLine(line: Buffer, off: number, len: number): void {
    let end = line.length;
    while (
      end > 0 &&
      (line[end - 1] === 0x20 || line[end - 1] === 0x0d || line[end - 1] === 0x09)
    ) {
      end--;
    }
    if (end === 0) {
      return;
    }
    if (line[0] !== 0x7b || line[1] !== 0x22 || line[3] !== 0x22 || line[4] !== 0x3a) {
      return; // not a line of this form: left alone
    }
    const parse = (): any => {
      try {
        return JSON.parse(line.subarray(0, end).toString("utf8"));
      } catch {
        this.badLines++;
        return undefined;
      }
    };
    switch (line[2]) {
      case 0x70: // p
        this.addPool(line.subarray(5, end - 1), off, len);
        return;
      case 0x64: {
        // d
        const row = parse();
        if (row) {
          this.addCall(row.d, row.la, off, len);
        }
        return;
      }
      case 0x72: {
        // r
        const row = parse();
        if (row) {
          this.run = {
            runId: String(row.r?.runId ?? ""),
            startedAt: String(row.r?.startedAt ?? ""),
            start: Number(row.r?.start) || 0,
          };
        }
        return;
      }
      case 0x61: {
        // a
        const m = /^\{"a":(\d+),/.exec(line.subarray(0, 32).toString("latin1"));
        if (m) {
          this.answers.set(Number(m[1]), [off, len]);
        }
        return;
      }
      default:
    }
  }

  /** Build the index from the file, one line in memory at a time. */
  scan(): void {
    const fd = fs.openSync(this.file, "r");
    try {
      const chunk = Buffer.allocUnsafe(READ_CHUNK);
      let carried: Buffer[] = [];
      let lineStart = 0;
      let pos = 0;
      for (;;) {
        const n = fs.readSync(fd, chunk, 0, READ_CHUNK, pos);
        if (n === 0) {
          break;
        }
        const got = chunk.subarray(0, n);
        let from = 0;
        for (let i = got.indexOf(0x0a, 0); i >= 0; i = got.indexOf(0x0a, i + 1)) {
          const piece = got.subarray(from, i);
          const line = carried.length ? Buffer.concat([...carried, piece]) : piece;
          carried = [];
          const end = pos + i + 1;
          this.takeLine(line, lineStart, end - lineStart);
          lineStart = end;
          from = i + 1;
        }
        if (from < n) {
          carried.push(Buffer.from(got.subarray(from)));
        }
        pos += n;
      }
      this.end = lineStart;
      this.tail = pos > lineStart;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Append lines with one write; the index already counts them. */
  write(lines: string[]): void {
    if (lines.length === 0) {
      return;
    }
    const buf = Buffer.from(lines.join(""), "utf8");
    if (this.fd !== undefined) {
      fs.writeSync(this.fd, buf);
      this.end += buf.length;
      return;
    }
    if (this.tail) {
      fs.truncateSync(this.file, this.end);
      this.tail = false;
    }
    const fd = fs.openSync(this.file, "a");
    try {
      fs.writeSync(fd, buf);
    } finally {
      fs.closeSync(fd);
    }
    this.end += buf.length;
    this.stamp = fileStamp(this.file);
  }

  /** A writer for this log's next lines: pool entries and a call, as one write. */
  batch(): LineBatch {
    return new LineBatch(this);
  }

  /** Keep a call of the full shape; returns its row. */
  appendCall(dump: any, hashOf?: (m: object) => string): CallMeta {
    const b = this.batch();
    const row = b.call(dump, hashOf);
    b.flush();
    return row;
  }

  setRun(run: RunFields): void {
    this.run = { ...run };
    this.write([`${JSON.stringify({ r: this.run })}\n`]);
  }

  /** Answers to calls, one line each. */
  appendAnswers(entries: Array<[number, unknown]>): void {
    const lines: string[] = [];
    let off = this.end;
    for (const [i, content] of entries) {
      const line = `{"a":${i},"c":${safeJsonStringify(content) ?? "[]"}}\n`;
      const len = Buffer.byteLength(line);
      this.answers.set(i, [off, len]);
      off += len;
      lines.push(line);
    }
    this.write(lines);
  }

  // ─── reading by address ───

  /** Lines at the given [offset, length] places, read in a few spans. Returns them in the order asked. */
  private readLines(fd: number, places: Array<[number, number]>): Buffer[] {
    const order = places.map((_p, k) => k).toSorted((a, b) => places[a][0] - places[b][0]);
    const out: Buffer[] = Array.from({ length: places.length });
    let k = 0;
    while (k < order.length) {
      const first = places[order[k]];
      let spanEnd = first[0] + first[1];
      let j = k + 1;
      while (j < order.length) {
        const [o, l] = places[order[j]];
        if (o - spanEnd > GAP_MAX || o + l - first[0] > SPAN_MAX) {
          break;
        }
        spanEnd = Math.max(spanEnd, o + l);
        j++;
      }
      const span = Buffer.allocUnsafe(spanEnd - first[0]);
      const got = fs.readSync(fd, span, 0, span.length, first[0]);
      if (got !== span.length) {
        throw new Error("the run file is shorter than its index");
      }
      for (let m = k; m < j; m++) {
        const [o, l] = places[order[m]];
        out[order[m]] = span.subarray(o - first[0], o - first[0] + l);
      }
      k = j;
    }
    return out;
  }

  private parseLine(line: Buffer, key: string): any {
    const row = JSON.parse(line.toString("utf8"));
    if (!row || typeof row !== "object" || !(key in row)) {
      throw new Error(`the run file has no "${key}" line where its index points`);
    }
    return row[key];
  }

  private readCallOnce(i: number): { view: any; bytes: number } {
    const meta = this.calls[i];
    const fd = fs.openSync(this.file, "r");
    try {
      const [line] = this.readLines(fd, [[meta.off, meta.len]]);
      const stored = this.parseLine(line, "d");
      if (!stored || typeof stored !== "object") {
        return { view: stored, bytes: meta.len };
      }
      const tools = poolRef(stored.tools);
      const messages = poolRef(stored.conversation_history?.messages);
      const sections = poolRef(stored.system_prompt?.sections);
      const wanted = new Set<number>();
      for (const id of [
        ...(tools !== undefined ? [tools] : []),
        ...(Array.isArray(messages) ? messages : []),
        ...(Array.isArray(sections) ? sections : []),
      ]) {
        if (!Number.isInteger(id) || id < 0 || id >= this.poolOff.length) {
          throw new Error(
            `forensic run points at pool entry ${String(id)} of ${this.poolOff.length}`,
          );
        }
        wanted.add(id);
      }
      const ids = [...wanted];
      const lines = this.readLines(
        fd,
        ids.map((id) => [this.poolOff[id], this.poolLen[id]]),
      );
      const values = new Map<number, any>();
      let bytes = meta.len;
      ids.forEach((id, k) => {
        values.set(id, this.parseLine(lines[k], "p"));
        bytes += lines[k].length;
      });
      const at = (id: number) => values.get(id);
      const out = { ...stored };
      if (tools !== undefined) {
        out.tools = at(tools);
      }
      if (Array.isArray(messages)) {
        out.conversation_history = {
          ...stored.conversation_history,
          messages: messages.map(at),
        };
      }
      if (Array.isArray(sections)) {
        const prompt = { ...stored.system_prompt, sections: sections.map(at) };
        const parts: Parts | undefined = stored.system_prompt.full_text?.$join;
        if (parts) {
          Object.defineProperty(prompt, "full_text", {
            enumerable: true,
            configurable: true,
            get: () => parts.map((p) => (typeof p === "number" ? at(p)?.text : p)).join(""),
          });
        }
        out.system_prompt = prompt;
      }
      return { view: out, bytes };
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Call i as callers see it, read by range: its line and the pool lines it points at. `bytes` is what was read.
   * A read during which the file changed (the scrubber's write) is not taken: the caller re-indexes and asks again.
   */
  readCall(i: number): { view: any; bytes: number } | null {
    if (i < 0 || i >= this.calls.length) {
      return null;
    }
    const before = stampOrNull(this.file);
    const got = this.readCallOnce(i);
    if (stampOrNull(this.file) !== before) {
      throw new FileChangedError();
    }
    return got;
  }

  /** Every answer, as a list as long as the run (an empty list where none was kept); null when there is none. */
  readAnswers(): any[] | null {
    if (this.answers.size === 0) {
      return null;
    }
    const keys = [...this.answers.keys()];
    const before = stampOrNull(this.file);
    const fd = fs.openSync(this.file, "r");
    let lines: Buffer[];
    try {
      lines = this.readLines(
        fd,
        keys.map((k) => this.answers.get(k)!),
      );
    } finally {
      fs.closeSync(fd);
    }
    if (stampOrNull(this.file) !== before) {
      throw new FileChangedError();
    }
    let length = this.calls.length;
    for (const k of keys) {
      length = Math.max(length, k + 1);
    }
    const out: any[] = Array.from({ length }, () => []);
    keys.forEach((k, n) => {
      const c = this.parseLine(lines[n], "c");
      out[k] = Array.isArray(c) ? c : [];
    });
    return out;
  }

  /** The pool entry `id`, read by range (one message: the answer finalize looks for). */
  readPool(id: number): any {
    if (!Number.isInteger(id) || id < 0 || id >= this.poolOff.length) {
      return undefined;
    }
    const fd = fs.openSync(this.file, "r");
    try {
      const [line] = this.readLines(fd, [[this.poolOff[id], this.poolLen[id]]]);
      return this.parseLine(line, "p");
    } finally {
      fs.closeSync(fd);
    }
  }
}

export class FileChangedError extends Error {
  constructor() {
    super("the run file changed while it was read");
  }
}

/** The lines of one call: the pool entries it adds, then its own line, written with one write. */
export class LineBatch {
  private readonly lines: string[] = [];
  private bytes = 0;

  constructor(private readonly log: RunLog) {}

  private push(line: string): [number, number] {
    const len = Buffer.byteLength(line);
    const off = this.log.end + this.bytes;
    this.lines.push(line);
    this.bytes += len;
    return [off, len];
  }

  /** Pool entry for this text: a known one, or a new line. */
  intern(text: string, h = digest(text)): number {
    const known = this.log.ids.get(h);
    if (known !== undefined) {
      return known;
    }
    const [off, len] = this.push(`{"p":${text}}\n`);
    const id = this.log.poolOff.length;
    this.log.poolOff.push(off);
    this.log.poolLen.push(len);
    this.log.ids.set(h, id);
    return id;
  }

  /** A pool entry as it stands in an old file: always a line of its own, so the numbers stay. */
  pool(text: string): number {
    const [off, len] = this.push(`{"p":${text}}\n`);
    const id = this.log.poolOff.length;
    this.log.poolOff.push(off);
    this.log.poolLen.push(len);
    const h = digest(text);
    if (!this.log.ids.has(h)) {
      this.log.ids.set(h, id);
    }
    return id;
  }

  private internValue(value: unknown, hashOf?: (m: object) => string): number {
    if (hashOf && value && typeof value === "object") {
      const h = hashOf(value);
      const known = this.log.ids.get(h);
      if (known !== undefined) {
        return known;
      }
      return this.intern(safeJsonStringify(value) ?? "null", h);
    }
    return this.intern(safeJsonStringify(value) ?? "null");
  }

  /** A call that already points into this log's pool, with its text as stored. */
  stored(text: string, stored: any, la: number): CallMeta {
    const line = `{"d":${text},"la":${la}}\n`;
    const [off, len] = this.push(line);
    return this.log.addCall(stored, la, off, len);
  }

  /** A call of the full shape (as the writer builds it, or spelled out in an old file). */
  call(dump: any, hashOf?: (m: object) => string): CallMeta {
    const stored = { ...dump };
    if (dump?.tools && typeof dump.tools === "object") {
      stored.tools = { $pool: this.internValue(dump.tools) };
    }
    let la = -1;
    const messages = dump?.conversation_history?.messages;
    if (Array.isArray(messages)) {
      const ids = messages.map((m) => this.internValue(m, hashOf));
      for (let j = messages.length - 1; j >= 0; j--) {
        if ((messages[j] as any)?.role === "assistant") {
          la = ids[j];
          break;
        }
      }
      stored.conversation_history = { ...dump.conversation_history, messages: { $pool: ids } };
    }
    const prompt = dump?.system_prompt;
    if (Array.isArray(prompt?.sections)) {
      const ids: number[] = prompt.sections.map((s: unknown) => this.internValue(s));
      stored.system_prompt = { ...prompt, sections: { $pool: ids } };
      if (typeof prompt.full_text === "string") {
        stored.system_prompt.full_text = {
          $join: splitPrompt(prompt.full_text, prompt.sections, ids),
        };
      }
    }
    return this.stored(safeJsonStringify(stored) ?? "null", stored, la);
  }

  flush(): void {
    const lines = this.lines.splice(0);
    this.bytes = 0;
    this.log.write(lines);
  }

  get size(): number {
    return this.bytes;
  }
}

/** The full prompt as the text between its sections and the sections' pool numbers. */
function splitPrompt(full: string, sections: any[], ids: number[]): Parts {
  const parts: Parts = [];
  let from = 0;
  sections.forEach((section, k) => {
    const text = section?.text;
    if (typeof text !== "string" || text.length < MIN_JOIN_CHARS) {
      return;
    }
    const i = full.indexOf(text, from);
    if (i < 0) {
      return;
    }
    if (i > from) {
      parts.push(full.slice(from, i));
    }
    parts.push(ids[k]);
    from = i + text.length;
  });
  if (from < full.length) {
    parts.push(full.slice(from));
  }
  return parts;
}

function compact(text: string): string {
  return text.includes("\n") ? (safeJsonStringify(JSON.parse(text)) ?? "null") : text;
}

/** Flush the batch when it holds this much; a conversion never keeps more than that of the new file in memory. */
const CONVERT_FLUSH_BYTES = 1024 * 1024;

/**
 * Turn a file of an earlier form into a log at `out`, reading one piece at a time. Throws on a file that is not a
 * run. Pool entries keep their numbers; a spelled-out call is put through the pool; each answer gets its line.
 */
function convertOnce(file: string, out: string): RunLog {
  const log = new RunLog(out);
  const fd = fs.openSync(out, "w");
  log.fd = fd;
  try {
    log.write([LOG_HEADER]);
    let batch = log.batch();
    const assistants = new Set<number>();
    const own: Record<string, unknown> = {};
    let answers: unknown;
    let hasDumps = false;
    scanRunFile(file, (key, text, item) => {
      if (item && key === "pool") {
        const t = compact(text);
        const id = batch.pool(t);
        if ((JSON.parse(t) as any)?.role === "assistant") {
          assistants.add(id);
        }
      } else if (item && key === "dumps") {
        hasDumps = true;
        const stored = JSON.parse(text);
        const spelledOut =
          Array.isArray(stored?.conversation_history?.messages) ||
          Array.isArray(stored?.system_prompt?.sections);
        if (spelledOut) {
          batch.call(stored);
        } else {
          const ids = poolRef(stored?.conversation_history?.messages);
          let la = -1;
          if (Array.isArray(ids)) {
            for (let j = ids.length - 1; j >= 0; j--) {
              if (assistants.has(ids[j])) {
                la = ids[j];
                break;
              }
            }
          }
          batch.stored(compact(text), stored, la);
        }
      } else if (key === "dumps") {
        throw new Error("`dumps` is not a list");
      } else if (key === "responses") {
        answers = JSON.parse(text);
      } else if (key !== "v" && key !== "pool") {
        own[key] = JSON.parse(text);
      }
      if (batch.size >= CONVERT_FLUSH_BYTES) {
        batch.flush();
        batch = log.batch();
      }
    });
    batch.flush();
    if (!own.runId || !hasDumps) {
      throw new Error("no run in the file");
    }
    if (Array.isArray(answers)) {
      log.appendAnswers(
        answers
          .map((c, i): [number, unknown] => [i, c])
          .filter(([, c]) => Array.isArray(c) && c.length > 0),
      );
    }
    log.setRun({
      runId: String(own.runId),
      startedAt: typeof own.startedAt === "string" ? own.startedAt : "",
      start: Number(own._currentRunStart) || 0,
    });
  } finally {
    log.fd = undefined;
    fs.closeSync(fd);
  }
  return log;
}

/**
 * The log of `file`: indexed from a file of this form, or converted from an earlier form and put in its place.
 * Null when there is no file. Throws on a file that is not a run; the caller sets it aside.
 *
 * The secret keeper's scrubber rewrites a quiet record in place. A read during which the file changed is not taken
 * (bug id `forensic-run-torn-read`); after three such reads the last error stands.
 */
export function openRunLog(file: string): RunLog | null {
  let lastErr: unknown = new Error("the run file changed during every read of it");
  for (let attempt = 1; attempt <= READ_TRIES; attempt++) {
    const before = stampOrNull(file);
    if (before === null) {
      return null;
    }
    const head = Buffer.alloc(8);
    const fd = fs.openSync(file, "r");
    let n: number;
    try {
      n = fs.readSync(fd, head, 0, 8, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (n === 0) {
      // created and never written (a write cut short): an empty log
      const log = new RunLog(file);
      fs.writeFileSync(file, LOG_HEADER);
      log.end = Buffer.byteLength(LOG_HEADER);
      log.stamp = fileStamp(file);
      return log;
    }
    if (head.toString("latin1", 0, n).startsWith('{"v":3}')) {
      const log = new RunLog(file);
      try {
        log.scan();
      } catch (err) {
        if (stampOrNull(file) === before) {
          throw err;
        }
        lastErr = err;
        continue;
      }
      if (stampOrNull(file) === before) {
        log.stamp = before;
        return log;
      }
      continue;
    }
    const tmp = `${file}.v3-${process.pid}`;
    let log: RunLog;
    try {
      log = convertOnce(file, tmp);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      if (stampOrNull(file) === before) {
        throw err; // nothing changed under us: the file itself is not a run
      }
      lastErr = err;
      continue;
    }
    if (stampOrNull(file) !== before) {
      fs.rmSync(tmp, { force: true });
      continue;
    }
    fs.renameSync(tmp, file);
    log.file = file;
    log.stamp = fileStamp(file);
    return log;
  }
  throw lastErr;
}

/** A new, empty log at `file` (its first line only). */
export function createRunLog(file: string): RunLog {
  const log = new RunLog(file);
  fs.writeFileSync(file, LOG_HEADER, { flag: "wx" });
  log.end = Buffer.byteLength(LOG_HEADER);
  log.stamp = fileStamp(file);
  return log;
}

export { digest as forensicDigest };
