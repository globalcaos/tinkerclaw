/**
 * FORK 2026-12-09 (gateway RAM, megachat root lane): touch a pi transcript (`<sessionId>.jsonl`)
 * at its ends, never whole.
 *
 * pi's `SessionManager.open(file)` parses the WHOLE file twice (once in `open` for the header's
 * cwd, once in the constructor) and keeps every entry parsed for the life of the instance. The
 * gateway called it to append ONE line: an injected assistant message, a prompt-key marker, a
 * delivery mirror, the codex turn mirror. On a long-lived root chat that was 2x the file's bytes
 * read and ~2.6x parsed into the heap per append. An append needs three facts, all at the ends of
 * the file: the header is valid and current (pi would otherwise truncate or migrate), the leaf (pi's
 * leaf after open is the last entry line in file order), and, for an entry that is not an assistant
 * message, whether pi would write it at all (pi writes nothing until the file holds an assistant
 * message: `SessionManager._persist`).
 *
 * Every path that cannot prove those facts from the ends answers `{ ok: false, reason }` and the
 * caller runs pi's own open + append, so behaviour on odd files is pi's, byte for byte.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";

/** pi's `CURRENT_SESSION_VERSION` (0.70.5). A header below it makes pi migrate and rewrite on open. */
export const PI_SESSION_VERSION = 3;
/** How far into the file the header line may run before the probe gives up (pi's headers are ~200 B). */
const HEADER_PROBE_BYTES = 64 * 1024;
const TAIL_CHUNK_BYTES = 64 * 1024;
/**
 * How far back from the end an append looks for an assistant message before it hands the file to pi.
 * A safety ceiling: on a live chat the last assistant reply is a few KB back.
 */
export const TAIL_ASSISTANT_WINDOW_BYTES = 8 * 1024 * 1024;
/** Buffer for the whole-file line scans (idempotency keys). Constant, whatever the file size. */
const SCAN_CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
const ASSISTANT_ROLE_BYTES = Buffer.from('"role":"assistant"');

export type TranscriptTailFallback =
  | "missing"
  | "header"
  | "unterminated"
  | "leaf"
  | "no-assistant-in-window";

export type TranscriptTailDraft =
  | { kind: "message"; message: Record<string, unknown> }
  | { kind: "custom"; customType: string; data?: unknown };

export type TranscriptTailAppendResult =
  | { ok: true; ids: string[]; entries: Record<string, unknown>[]; bytesRead: number }
  | { ok: false; reason: TranscriptTailFallback; bytesRead: number };

/** Process counters, read by the tests and the bench (and by anyone asking `diag`). */
export const transcriptTailStats = {
  appends: 0,
  appendBytesRead: 0,
  fallbacks: {} as Partial<Record<TranscriptTailFallback, number>>,
  scans: 0,
  scanBytesRead: 0,
  scanLinesParsed: 0,
  opensOnce: 0,
};

export function __resetTranscriptTailStatsForTest(): void {
  transcriptTailStats.appends = 0;
  transcriptTailStats.appendBytesRead = 0;
  transcriptTailStats.fallbacks = {};
  transcriptTailStats.scans = 0;
  transcriptTailStats.scanBytesRead = 0;
  transcriptTailStats.scanLinesParsed = 0;
  transcriptTailStats.opensOnce = 0;
}

type HeaderProbe =
  | { kind: "valid"; header: Record<string, unknown>; bytesRead: number }
  /** pi's loadEntriesFromFile would return [] (missing, empty, or a first entry that is not a header). */
  | { kind: "none"; bytesRead: number }
  /** Not provable from the first line: pi decides. */
  | { kind: "unknown"; bytesRead: number };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPiHeader(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && value.type === "session" && typeof value.id === "string";
}

function probeHeader(fd: number, size: number): HeaderProbe {
  if (size === 0) {
    return { kind: "none", bytesRead: 0 };
  }
  const len = Math.min(HEADER_PROBE_BYTES, size);
  const buf = Buffer.alloc(len);
  const n = fs.readSync(fd, buf, 0, len, 0);
  const nl = buf.subarray(0, n).indexOf(NEWLINE);
  if (nl < 0 && n < size) {
    return { kind: "unknown", bytesRead: n };
  }
  const line = buf.subarray(0, nl < 0 ? n : nl).toString("utf8");
  if (!line.trim()) {
    // pi trims the whole file first, so a leading blank line moves its first entry: let pi decide.
    return { kind: "unknown", bytesRead: n };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // pi skips a malformed first line and takes the next parseable one as the header.
    return { kind: "unknown", bytesRead: n };
  }
  return isPiHeader(parsed)
    ? { kind: "valid", header: parsed, bytesRead: n }
    : { kind: "none", bytesRead: n };
}

/**
 * The cwd pi's `SessionManager.open` would take from this file's header, from its first line only.
 * `settled: false` when the first line cannot say what pi's whole-file parse would (pi decides).
 */
export function probeTranscriptHeaderCwd(
  sessionFile: string,
): { settled: true; cwd: string | undefined } | { settled: false } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(sessionFile, "r");
    const probe = probeHeader(fd, fs.fstatSync(fd).size);
    if (probe.kind === "unknown") {
      return { settled: false };
    }
    const cwd = probe.kind === "valid" ? probe.header.cwd : undefined;
    return { settled: true, cwd: typeof cwd === "string" ? cwd : undefined };
  } catch {
    return { settled: false };
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

type TailFacts = {
  /** pi's leaf after open: the id of the last entry line, or null when the file holds only a header. */
  leafId: string | null;
  hasAssistant: boolean;
  ids: Set<string>;
};

/**
 * Walk complete lines backward from the end of the file (which ends in a newline). Stops as soon as
 * the leaf is known and, when `needAssistant`, an assistant message has been seen.
 */
function scanTailFacts(
  fd: number,
  size: number,
  needAssistant: boolean,
  counter: { bytesRead: number },
): TailFacts | TranscriptTailFallback {
  let pos = size;
  let carry = Buffer.alloc(0);
  let leafId: string | null | undefined;
  let hasAssistant = false;
  const ids = new Set<string>();
  const done = () => leafId !== undefined && (!needAssistant || hasAssistant);
  while (pos > 0) {
    if (size - pos >= TAIL_ASSISTANT_WINDOW_BYTES) {
      return leafId === undefined ? "leaf" : "no-assistant-in-window";
    }
    // A line longer than a chunk doubles the next read, so a long line costs O(its length) copies.
    const len = Math.min(Math.max(TAIL_CHUNK_BYTES, carry.length), pos);
    pos -= len;
    const chunk = Buffer.alloc(len);
    counter.bytesRead += fs.readSync(fd, chunk, 0, len, pos);
    const data = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
    // Segments between newlines, last to first. The first one is a whole line only at byte 0.
    let end = data.length;
    for (;;) {
      const nl = end > 0 ? data.lastIndexOf(NEWLINE, end - 1) : -1;
      if (nl < 0 && pos > 0) {
        carry = Buffer.from(data.subarray(0, end));
        break;
      }
      const start = nl + 1;
      const line = data.subarray(start, end);
      const atFileStart = nl < 0;
      end = nl < 0 ? 0 : nl;
      const verdict = readTailLine(line, atFileStart && pos === 0, leafId, needAssistant);
      if (verdict === "fallback-leaf") {
        return "leaf";
      }
      if (verdict && typeof verdict === "object") {
        if (verdict.id !== undefined) {
          ids.add(verdict.id);
          if (leafId === undefined) {
            leafId = verdict.id;
          }
        }
        if (verdict.assistant) {
          hasAssistant = true;
        }
      }
      if (verdict === "header" && leafId === undefined) {
        leafId = null;
      }
      if (done()) {
        return { leafId: leafId ?? null, hasAssistant, ids };
      }
      if (atFileStart) {
        carry = Buffer.alloc(0);
        break;
      }
    }
  }
  if (leafId === undefined) {
    return "leaf";
  }
  if (needAssistant && !hasAssistant) {
    // The whole file was read and holds no assistant message: pi would not write the entry.
    return "no-assistant-in-window";
  }
  return { leafId, hasAssistant, ids };
}

function readTailLine(
  line: Buffer,
  isFirstLineOfFile: boolean,
  leafId: string | null | undefined,
  needAssistant: boolean,
): { id?: string; assistant: boolean } | "header" | "fallback-leaf" | undefined {
  const leafKnown = leafId !== undefined;
  if (leafKnown && (!needAssistant || line.indexOf(ASSISTANT_ROLE_BYTES) < 0)) {
    // Nothing left to learn from this line without parsing it.
    return undefined;
  }
  const text = line.toString("utf8");
  if (!text.trim()) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // pi skips a malformed line; so does its leaf.
    return undefined;
  }
  if (isFirstLineOfFile && isPiHeader(parsed)) {
    return "header";
  }
  if (!isPlainObject(parsed) || typeof parsed.id !== "string" || parsed.type === "session") {
    // pi would make something odd its leaf (an id-less row, a second header it skips): pi decides.
    return leafKnown ? undefined : "fallback-leaf";
  }
  const message = parsed.message;
  const assistant =
    parsed.type === "message" && isPlainObject(message) && message.role === "assistant";
  return { id: parsed.id, assistant };
}

/** A fresh entry id: 16 hex, so it can never equal one of pi's 8-hex ids, and is unique among ours. */
function newEntryId(taken: Set<string>): string {
  for (;;) {
    const id = randomUUID().replaceAll("-", "").slice(0, 16);
    if (!taken.has(id)) {
      return id;
    }
  }
}

function isAssistantDraft(draft: TranscriptTailDraft | undefined): boolean {
  return (
    draft?.kind === "message" &&
    isPlainObject(draft.message) &&
    (draft.message as { role?: unknown }).role === "assistant"
  );
}

/**
 * Append entries to an existing pi transcript as pi's `appendMessage` / `appendCustomEntry` would
 * after `SessionManager.open`, chained from the current leaf, reading only the ends of the file.
 * `{ ok: false }` means "not provable here": run pi's own path. Never throws for a missing file.
 */
export function appendTranscriptEntriesAtTail(
  sessionFile: string,
  drafts: readonly TranscriptTailDraft[],
): TranscriptTailAppendResult {
  const counter = { bytesRead: 0 };
  const fail = (reason: TranscriptTailFallback): TranscriptTailAppendResult => {
    transcriptTailStats.fallbacks[reason] = (transcriptTailStats.fallbacks[reason] ?? 0) + 1;
    transcriptTailStats.appendBytesRead += counter.bytesRead;
    return { ok: false, reason, bytesRead: counter.bytesRead };
  };
  let fd: number;
  try {
    fd = fs.openSync(sessionFile, "r");
  } catch {
    return fail("missing");
  }
  let facts: TailFacts | TranscriptTailFallback;
  try {
    const size = fs.fstatSync(fd).size;
    const header = probeHeader(fd, size);
    counter.bytesRead += header.bytesRead;
    if (header.kind !== "valid") {
      return fail("header");
    }
    const version = typeof header.header.version === "number" ? header.header.version : 1;
    if (version < PI_SESSION_VERSION) {
      return fail("header");
    }
    const last = Buffer.alloc(1);
    counter.bytesRead += fs.readSync(fd, last, 0, 1, size - 1);
    if (last[0] !== NEWLINE) {
      // pi would glue the new line onto the last one: let pi do exactly that.
      return fail("unterminated");
    }
    // pi writes a non-assistant entry only once the session holds an assistant message, then
    // flushes every entry it held back. A batch that brings its own assistant message ends where
    // pi would end, so only a batch with none needs one already on disk. FORK 2026-12-14
    // (refused-turn-keeps-prompt): a refused prompt and its error row, in a chat with no answer yet.
    const needAssistant = drafts.length > 0 && !drafts.some((draft) => isAssistantDraft(draft));
    facts = scanTailFacts(fd, size, needAssistant, counter);
  } finally {
    fs.closeSync(fd);
  }
  if (typeof facts === "string") {
    return fail(facts);
  }
  let parentId = facts.leafId;
  const ids: string[] = [];
  const entries: Record<string, unknown>[] = [];
  const lines: string[] = [];
  for (const draft of drafts) {
    const id = newEntryId(facts.ids);
    facts.ids.add(id);
    const timestamp = new Date().toISOString();
    // Same keys, same order as pi's appendMessage / appendCustomEntry.
    const entry: Record<string, unknown> =
      draft.kind === "message"
        ? { type: "message", id, parentId, timestamp, message: draft.message }
        : {
            type: "custom",
            customType: draft.customType,
            data: draft.data,
            id,
            parentId,
            timestamp,
          };
    lines.push(`${JSON.stringify(entry)}\n`);
    entries.push(entry);
    ids.push(id);
    parentId = id;
  }
  if (lines.length > 0) {
    fs.appendFileSync(sessionFile, lines.join(""));
  }
  transcriptTailStats.appends++;
  transcriptTailStats.appendBytesRead += counter.bytesRead;
  return { ok: true, ids, entries, bytesRead: counter.bytesRead };
}

/**
 * Call `onLine` with every line of the file that contains `needle` (raw text, newline removed), in
 * file order, until it returns true. Reads the file in fixed 1 MiB steps and never builds a string
 * of the whole file: a line becomes a string only when its bytes contain the needle. The needle
 * must not contain a newline (a JSON-encoded key never does). Returns the bytes read; a missing
 * file reads 0.
 */
export function scanTranscriptLinesContaining(
  filePath: string,
  needle: string,
  onLine: (line: string) => boolean | void,
): number {
  if (!needle || needle.includes("\n")) {
    return 0;
  }
  const needleBytes = Buffer.from(needle, "utf8");
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return 0;
  }
  transcriptTailStats.scans++;
  let bytesRead = 0;
  const chunk = Buffer.alloc(SCAN_CHUNK_BYTES);
  // Only the last needle-1 bytes of an unfinished line are carried (a match may straddle two
  // reads); a line that matched is read back whole by its byte range, so a long line without a
  // match (an inlined image) is never copied.
  let tail: Buffer = Buffer.alloc(0);
  let lineStart = 0;
  let hitInLine = false;
  const emit = (start: number, end: number): boolean => {
    const line = Buffer.alloc(end - start);
    bytesRead += fs.readSync(fd, line, 0, line.length, start);
    transcriptTailStats.scanLinesParsed++;
    return onLine(line.toString("utf8")) === true;
  };
  try {
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) {
        break;
      }
      const data =
        tail.length > 0 ? Buffer.concat([tail, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      const base = pos - tail.length;
      pos += n;
      bytesRead += n;
      let segStart = 0;
      for (;;) {
        const nl = data.indexOf(NEWLINE, segStart);
        const segEnd = nl < 0 ? data.length : nl;
        if (!hitInLine && data.subarray(segStart, segEnd).indexOf(needleBytes) >= 0) {
          hitInLine = true;
        }
        if (nl < 0) {
          break;
        }
        if (hitInLine && emit(lineStart, base + nl)) {
          return bytesRead;
        }
        lineStart = base + nl + 1;
        hitInLine = false;
        segStart = nl + 1;
      }
      tail = Buffer.from(data.subarray(Math.max(segStart, data.length - (needleBytes.length - 1))));
    }
    if (hitInLine && lineStart < pos) {
      emit(lineStart, pos);
    }
    return bytesRead;
  } finally {
    fs.closeSync(fd);
    transcriptTailStats.scanBytesRead += bytesRead;
  }
}

/** The text an idempotency key has inside a JSON line (`JSON.stringify` escapes quotes and backslashes). */
export function jsonStringBody(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

/**
 * The id of the first entry whose `message.idempotencyKey` is `idempotencyKey`, or undefined. Only
 * lines whose bytes contain the key are parsed; a malformed one is skipped.
 */
export function findTranscriptMessageIdByIdempotencyKey(
  filePath: string,
  idempotencyKey: string,
): { found: boolean; id?: string } {
  let result: { found: boolean; id?: string } = { found: false };
  scanTranscriptLinesContaining(filePath, jsonStringBody(idempotencyKey), (line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    if (!isPlainObject(parsed)) {
      return false;
    }
    const message = parsed.message;
    if (isPlainObject(message) && message.idempotencyKey === idempotencyKey) {
      result = { found: true, ...(typeof parsed.id === "string" ? { id: parsed.id } : {}) };
      return true;
    }
    return false;
  });
  return result;
}

/**
 * Call `visit` with the file's lines from the LAST to the first (raw text, newline removed, blank
 * lines skipped) until it returns true. Reads backward in 64 KiB steps (doubling across a long
 * line), so finding the latest assistant reply costs the bytes after it, not the file. Returns the
 * bytes read; a missing file reads 0.
 */
export function readTranscriptLinesFromEnd(
  filePath: string,
  visit: (line: string) => boolean | void,
): number {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return 0;
  }
  let bytesRead = 0;
  try {
    let pos = fs.fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    while (pos > 0) {
      const len = Math.min(Math.max(TAIL_CHUNK_BYTES, carry.length), pos);
      pos -= len;
      const chunk = Buffer.alloc(len);
      bytesRead += fs.readSync(fd, chunk, 0, len, pos);
      const data = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      let end = data.length;
      for (;;) {
        const nl = end > 0 ? data.lastIndexOf(NEWLINE, end - 1) : -1;
        if (nl < 0 && pos > 0) {
          carry = Buffer.from(data.subarray(0, end));
          break;
        }
        const text = data.subarray(nl + 1, end).toString("utf8");
        end = nl < 0 ? 0 : nl;
        if (text.trim() && visit(text) === true) {
          return bytesRead;
        }
        if (nl < 0) {
          carry = Buffer.alloc(0);
          break;
        }
      }
    }
    return bytesRead;
  } finally {
    fs.closeSync(fd);
  }
}
