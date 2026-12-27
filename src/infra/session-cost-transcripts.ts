/**
 * FORK 2026-12-23 (bug-log `sessions-usage-window-reread`): the cost rows of each transcript
 * (session-cost-rows.ts), read once and kept current.
 *
 * - A transcript that grew is read from where the last read stopped. It is taken to be the same file
 *   grown at the end only when its inode is the same, it is not shorter than that point, and the
 *   bytes at its head and at the start of its last line read are the same (the probes TranscriptIndex
 *   uses). Anything else is read from byte 0.
 * - After a gateway restart the rows come from a saved copy, one small file per transcript under
 *   <state>/cache/session-cost, checked by the same probes; only the bytes written since are read.
 *   There used to be one file with the 128 folds used last, against a window of a thousand
 *   transcripts.
 * - The work runs in slices (jsonl-slices.ts). Two reads of one transcript never run at once: the
 *   caller queues them (session-cost-usage.ts).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { registerCache } from "./cache-accounting.js";
import {
  READLINE_LINE_BREAK,
  readJsonlRangeInSlices,
  readProbe,
  type JsonlSliceOptions,
} from "./jsonl-slices.js";
import {
  COST_PARSER_VERSION,
  costRowWriter,
  newCostRows,
  trimCostRows,
  type CostEntry,
  type CostRows,
} from "./session-cost-rows.js";

export type TranscriptCosts = {
  /** Exact identity of the file the rows were read from (transcriptIdentity). */
  identity: string;
  ino: string;
  /** Bytes read into `rows`, always just after a newline, and the numbers of `rows` they gave. */
  offset: number;
  used: number;
  headHash: string;
  lastLineStart: number;
  lastLineHash: string;
  rows: CostRows;
  /**
   * The entries after the last newline, when there are any. A summary counts them, as readline does
   * at the end of a file, but their line may still be being written: the next read takes it again.
   */
  open: CostRows | undefined;
  /** Bytes the saved copy covers (0: there is none). */
  saved: number;
  /** Bytes of memory this transcript was last counted for. */
  counted: number;
  foldBytes: number;
  foldCount: number;
};

/**
 * The transcripts held, least recently used first. The largest request walks up to 2,000 sessions in
 * one order, so both limits must hold more than that walk (an LRU walked in order over more than it
 * holds hits nothing). The rows of the synthetic week are 1.6 % of its transcripts' size: at that rate
 * the 4 GB the live gateway wrote in the week before 2026-12-23 are some 65 MB.
 */
const HELD_MAX = 4096;
const HELD_MAX_BYTES = 128 * 1024 * 1024;
const held = new Map<string, TranscriptCosts>();
let heldBytes = 0;
let heldLimit = HELD_MAX_BYTES;
let evictions = 0;

function dataBytes(costs: TranscriptCosts): number {
  return costs.rows.data.byteLength + (costs.open?.data.byteLength ?? 0);
}

// Array slots, objects and up to two bytes per UTF-16 code unit. Names have no length bound.
function nameBytes(rows: CostRows): number {
  let bytes = 192;
  for (const name of rows.tools) {
    bytes += 48 + 2 * name.length;
  }
  for (const { provider, model } of rows.models) {
    bytes += 128 + 2 * ((provider?.length ?? 0) + (model?.length ?? 0));
  }
  return bytes;
}

// One LRU and one budget. Split the buffers from the heap for diagnostic-memory.
registerCache("infra.session-cost-rows", () => {
  let bytes = 0;
  for (const costs of held.values()) {
    bytes += dataBytes(costs);
  }
  return {
    entries: held.size,
    bytes,
    space: "native",
    limitBytes: heldLimit,
    limitEntries: HELD_MAX,
    note: "Packed rows including open lines. Shared limit with session-cost-usage.",
  };
});

registerCache("infra.session-cost-usage", () => {
  let bytes = heldBytes;
  let windows = 0;
  let folds = 0;
  for (const costs of held.values()) {
    bytes -= dataBytes(costs);
    windows += costs.foldCount;
    folds += costs.foldBytes;
  }
  return {
    entries: held.size,
    bytes,
    bytesBasis: "estimate",
    limitBytes: heldLimit,
    limitEntries: HELD_MAX,
    evictions,
    note: `${windows} window folds (${folds} bytes) plus row metadata. ${heldBytes} bytes including packed rows.`,
  };
});

function forget(filePath: string): void {
  const costs = held.get(filePath);
  if (costs) {
    held.delete(filePath);
    unsaved.delete(filePath);
    heldBytes -= costs.counted;
    costs.counted = 0;
  }
}

function keep(filePath: string, costs: TranscriptCosts): void {
  forget(filePath);
  trimCostRows(costs.rows);
  if (costs.open) {
    trimCostRows(costs.open);
  }
  costs.counted =
    640 +
    2 * filePath.length +
    dataBytes(costs) +
    nameBytes(costs.rows) +
    (costs.open ? nameBytes(costs.open) : 0) +
    costs.foldBytes;
  held.set(filePath, costs);
  heldBytes += costs.counted;
  enforceBudget(filePath, costs);
}

/** Charge the weakly owned folds only while this exact transcript is in the LRU. */
export function accountTranscriptFolds(
  filePath: string,
  costs: TranscriptCosts,
  count: number,
  bytes: number,
): void {
  if (held.get(filePath) !== costs) {
    return; // another file evicted it while the fold yielded
  }
  heldBytes += bytes - costs.foldBytes;
  costs.counted += bytes - costs.foldBytes;
  costs.foldBytes = bytes;
  costs.foldCount = count;
  enforceBudget(filePath, costs);
}

function enforceBudget(filePath: string, costs: TranscriptCosts): void {
  // A single oversized file is served uncached without displacing every other transcript.
  if (costs.counted > heldLimit) {
    forget(filePath);
    evictions++;
    return;
  }
  while (held.size > HELD_MAX || heldBytes > heldLimit) {
    const oldest = held.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    forget(oldest);
    evictions++;
  }
}

/**
 * Exact content identity: `ino` catches an atomic rename that preserves mtime and size;
 * `mtimeNs` catches a same-size write inside one millisecond that float `mtimeMs` would miss.
 */
function transcriptIdentity(stats: fs.BigIntStats): string {
  return `${stats.ino}|${stats.mtimeNs}|${stats.size}`;
}

/** The rows held for `filePath` when the file on disk is the one they were read from. */
export function heldTranscriptCosts(filePath: string): TranscriptCosts | "stale" | "missing" {
  let identity: string;
  try {
    identity = transcriptIdentity(fs.statSync(filePath, { bigint: true }));
  } catch {
    return "missing";
  }
  const costs = held.get(filePath);
  if (costs?.identity !== identity) {
    return "stale";
  }
  // LRU: re-insert, so what is being read outlives what was merely written.
  held.delete(filePath);
  held.set(filePath, costs);
  return costs;
}

/** A tool result as pi writes it. It is never a cost entry, and most of a transcript's bytes. */
const TOOL_RESULT_HEAD =
  /^\{"type":"message","id":"[^"\\]*","parentId":(?:null|"[^"\\]*"),"timestamp":"[^"\\]*","message":\{"role":"toolResult"/;
const TOOL_RESULT_HEAD_BYTES = 256;

function isToolResultLine(chunk: Buffer, start: number, end: number): boolean {
  return TOOL_RESULT_HEAD.test(
    chunk.toString("latin1", start, Math.min(end, start + TOOL_RESULT_HEAD_BYTES)),
  );
}

const LF = 0x0a;
const sha1 = (bytes: Buffer | string): string =>
  crypto.createHash("sha1").update(bytes).digest("hex");

/** Is the file now on disk the one `costs` was read from, with lines added at most? */
function isSameFileGrown(
  filePath: string,
  costs: TranscriptCosts,
  ino: string,
  size: number,
): boolean {
  return (
    costs.ino === ino &&
    size >= costs.offset &&
    sha1(readProbe(filePath, 0, costs.offset)) === costs.headHash &&
    (costs.lastLineStart < 0 ||
      sha1(readProbe(filePath, costs.lastLineStart, costs.offset)) === costs.lastLineHash)
  );
}

/**
 * The rows of `filePath` as it is now: those held or saved, with the lines written since read in.
 * `parseLine` gives a line's cost entry, or null for a line that is none. The caller lets only one
 * call per file run at a time: two of them would both add the same lines.
 */
export async function readTranscriptCosts(params: {
  filePath: string;
  parseLine: (line: string) => CostEntry | null;
  slices?: JsonlSliceOptions;
}): Promise<TranscriptCosts> {
  const { filePath, parseLine, slices } = params;
  const stats = fs.statSync(filePath, { bigint: true });
  const identity = transcriptIdentity(stats);
  const current = held.get(filePath);
  if (current?.identity === identity) {
    return current;
  }
  const ino = String(stats.ino);
  const size = Number(stats.size);
  // Until this read is done nothing is held for the file, so a read that fails is never served:
  // half a transcript would show as a cheaper session.
  forget(filePath);
  let costs = current && isSameFileGrown(filePath, current, ino, size) ? current : undefined;
  if (!costs) {
    const saved = readSavedCosts(filePath);
    costs = saved && isSameFileGrown(filePath, saved, ino, size) ? saved : emptyCosts();
  }
  const write = costRowWriter(costs.rows);
  // Both probes are of what the rows were made from, not of the file afterwards: when it is written
  // over while it is being read, the next call must not take these rows for the file it finds.
  const head = readProbe(filePath, 0, size);
  const range = await readJsonlRangeInSlices({
    filePath,
    start: costs.offset,
    end: size,
    onLine: (line) => {
      const entry = parseLine(line);
      if (entry) {
        write(entry);
      }
    },
    skipLine: isToolResultLine,
    opts: slices,
  });
  costs.identity = identity;
  costs.ino = ino;
  costs.offset = range.offset;
  costs.used = costs.rows.used;
  costs.headHash = sha1(head.subarray(0, range.offset));
  if (range.lastLineProbe) {
    costs.lastLineStart = range.lastLineStart;
    costs.lastLineHash = sha1(range.lastLineProbe);
  }
  costs.open = openRows(range.partial, parseLine);
  keep(filePath, costs);
  if (held.has(filePath)) {
    noteUnsaved(filePath, costs);
  }
  return costs;
}

function emptyCosts(): TranscriptCosts {
  return {
    identity: "",
    ino: "",
    offset: 0,
    used: 0,
    headHash: "",
    lastLineStart: -1,
    lastLineHash: "",
    rows: newCostRows(),
    open: undefined,
    saved: 0,
    counted: 0,
    foldBytes: 0,
    foldCount: 0,
  };
}

function openRows(
  partial: string,
  parseLine: (line: string) => CostEntry | null,
): CostRows | undefined {
  if (partial.length === 0) {
    return undefined;
  }
  const rows = newCostRows();
  const write = costRowWriter(rows);
  for (const line of partial.split(READLINE_LINE_BREAK)) {
    const entry = parseLine(line);
    if (entry) {
      write(entry);
    }
  }
  return rows.used > 0 ? rows : undefined;
}

// ── The saved copies ──
//
// A saved copy is the hash of the rest of the file on one line, one line of JSON (what the rows were
// read from, and their names), then the numbers as they are in memory. It is written once a
// transcript has SAVE_MIN_BYTES that its copy lacks: a smaller one is read again as fast as its copy
// would be. One file at a time, some seconds after the read, through a temporary file; a copy that
// does not check out is ignored, and the transcript read. Nothing is written under vitest unless a
// test names the folder.
const SAVE_MIN_BYTES = 256 * 1024;
const SAVE_DELAY_MS = 10_000;
/** Older copies are dropped: only the usage view looks back further than this, at 50 sessions. */
const SAVED_MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000;
const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
const SAVED_VERSION = 1;
const SAVED_SUFFIX = ".rows";

type SavedHead = {
  version: number;
  parserVersion: number;
  file: string;
  /** Byte order of the numbers. */
  endian: string;
  ino: string;
  offset: number;
  used: number;
  headHash: string;
  lastLineStart: number;
  lastLineHash: string;
  tools: string[];
  models: Array<[string | null, string | null]>;
  minTs?: number;
  maxTs?: number;
};

const unsaved = new Set<string>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saving: Promise<void> | undefined;
let prunedAt = Number.NEGATIVE_INFINITY;
let savedDirForTest: string | null | undefined;

function savedDir(): string | null {
  if (savedDirForTest !== undefined) {
    return savedDirForTest;
  }
  return process.env.VITEST ? null : path.join(resolveStateDir(), "cache", "session-cost");
}

const savedPath = (dir: string, filePath: string): string =>
  path.join(dir, `${sha1(filePath)}${SAVED_SUFFIX}`);

function readSavedCosts(filePath: string): TranscriptCosts | undefined {
  const dir = savedDir();
  if (dir === null) {
    return undefined;
  }
  try {
    const bytes = fs.readFileSync(savedPath(dir, filePath));
    const copy = bytes.subarray(bytes.indexOf(LF) + 1);
    if (sha1(copy) !== bytes.toString("latin1", 0, bytes.length - copy.length - 1)) {
      return undefined;
    }
    const eol = copy.indexOf(LF);
    const head = JSON.parse(copy.toString("utf8", 0, eol)) as SavedHead;
    const body = copy.subarray(eol + 1);
    if (
      head.version !== SAVED_VERSION ||
      head.parserVersion !== COST_PARSER_VERSION ||
      head.file !== filePath ||
      head.endian !== os.endianness() ||
      body.length !== head.used * Float64Array.BYTES_PER_ELEMENT
    ) {
      return undefined;
    }
    const rows = newCostRows();
    if (head.used > rows.data.length) {
      rows.data = new Float64Array(head.used);
    }
    Buffer.from(rows.data.buffer).set(body);
    rows.used = head.used;
    rows.tools = head.tools;
    rows.models = head.models.map(([provider, model]) => ({
      provider: provider ?? undefined,
      model: model ?? undefined,
    }));
    rows.minTs = head.minTs;
    rows.maxTs = head.maxTs;
    return {
      ...emptyCosts(),
      ino: head.ino,
      offset: head.offset,
      used: head.used,
      headHash: head.headHash,
      lastLineStart: head.lastLineStart,
      lastLineHash: head.lastLineHash,
      rows,
      saved: head.offset,
    };
  } catch {
    return undefined; // none, or not readable: the transcript itself is
  }
}

async function writeSavedCosts(
  dir: string,
  filePath: string,
  costs: TranscriptCosts,
): Promise<void> {
  // Taken in one go: the next read may add to the rows while this copy is being written.
  const { rows, offset, used } = costs;
  const body = Buffer.from(rows.data.buffer, 0, used * Float64Array.BYTES_PER_ELEMENT);
  const head: SavedHead = {
    version: SAVED_VERSION,
    parserVersion: COST_PARSER_VERSION,
    file: filePath,
    endian: os.endianness(),
    ino: costs.ino,
    offset,
    used,
    headHash: costs.headHash,
    lastLineStart: costs.lastLineStart,
    lastLineHash: costs.lastLineHash,
    tools: rows.tools,
    models: rows.models.map((m) => [m.provider ?? null, m.model ?? null]),
    minTs: rows.minTs,
    maxTs: rows.maxTs,
  };
  const copy = Buffer.concat([Buffer.from(`${JSON.stringify(head)}\n`), body]);
  const bytes = Buffer.concat([Buffer.from(`${sha1(copy)}\n`), copy]);
  const target = savedPath(dir, filePath);
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, bytes, { mode: 0o600 });
  await fs.promises.rename(tmp, target);
  costs.saved = offset;
}

function noteUnsaved(filePath: string, costs: TranscriptCosts): void {
  if (costs.offset - costs.saved >= SAVE_MIN_BYTES && savedDir() !== null) {
    unsaved.add(filePath);
    scheduleSave();
  }
}

function scheduleSave(): void {
  if (saveTimer || saving || unsaved.size === 0) {
    return;
  }
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    void saveUnsaved();
  }, SAVE_DELAY_MS);
  saveTimer.unref?.();
}

/** Writes every copy due, one after another. Best effort: without it the next start reads more. */
async function saveUnsaved(): Promise<void> {
  if (saving) {
    await saving;
    return;
  }
  saving = writeUnsaved(savedDir());
  await saving;
  saving = undefined;
  scheduleSave(); // what was read while the last copy was being written
}

async function writeUnsaved(dir: string | null): Promise<void> {
  try {
    if (dir === null) {
      unsaved.clear();
      return;
    }
    await fs.promises.mkdir(dir, { recursive: true });
    for (let next = nextUnsaved(); next; next = nextUnsaved()) {
      await writeSavedCosts(dir, ...next);
    }
    await pruneSaved(dir);
  } catch {
    unsaved.clear(); // no room or no right to write: do not hold the rows for it
  }
}

function nextUnsaved(): [string, TranscriptCosts] | undefined {
  for (const file of unsaved) {
    unsaved.delete(file);
    const costs = held.get(file);
    if (costs) {
      return [file, costs];
    }
  }
  return undefined;
}

/** Once a day: drop copies no window can ask for any more, and the one file they replace. */
async function pruneSaved(dir: string): Promise<void> {
  if (performance.now() - prunedAt < PRUNE_EVERY_MS || savedDirForTest !== undefined) {
    return;
  }
  prunedAt = performance.now();
  const oldest = Date.now() - SAVED_MAX_AGE_MS;
  for (const name of await fs.promises.readdir(dir)) {
    const file = path.join(dir, name);
    const stats = await fs.promises.stat(file).catch(() => null);
    if (stats?.isFile() && stats.mtimeMs < oldest) {
      await fs.promises.rm(file, { force: true });
    }
  }
  await fs.promises.rm(path.join(path.dirname(dir), "session-cost-folds.json"), { force: true });
}

/** Test seam: forget everything held in memory. */
export function resetTranscriptCostsForTest(maxBytes = HELD_MAX_BYTES): void {
  heldLimit = maxBytes;
  evictions = 0;
  held.clear();
  heldBytes = 0;
  unsaved.clear();
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
}

/** Test seam: the folder the copies are saved in (null: none, the default under vitest). */
export function setSavedTranscriptCostsDirForTest(dir: string | null | undefined): void {
  savedDirForTest = dir;
}

/** Test seam: save every transcript held now, however small. */
export async function flushSavedTranscriptCostsForTest(): Promise<void> {
  await saving;
  for (const [filePath, costs] of held) {
    if (costs.offset > costs.saved) {
      unsaved.add(filePath);
    }
  }
  await saveUnsaved();
}
