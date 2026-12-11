/**
 * Builds a decomposed forensic dump of the full LLM request payload.
 * Each dump captures: system prompt (by section), tools, conversation history,
 * current prompt, and totals — so you can measure where tokens are spent.
 *
 * Dumps are kept **per session** on disk under `forensic-sessions/`, one log per chat that only grows
 * (`run-log.ts`). Disk reads are **lazy and single-key**: a session's log is indexed only when it is asked for
 * by key. Nothing ever enumerates `forensic-sessions/` — see the FORK 2026-08-28 note below for the 11–14 s
 * cold-start stall that rule exists to prevent.
 * Legacy `forensic-latest.json` is read once for cold-start migration and
 * never written to again.
 *
 * FORK 2026-12-09 (bug id `forensic-run-whole-reads`): memory holds an INDEX per chat (where each line is, a
 * digest per pool entry, a few fields per call), never the calls. A call appends what is new and nothing else;
 * a call is read back by range when the panel asks for it. Both the indexes and the calls read back are kept
 * under a byte budget derived from the heap limit, report on `diag.caches`, and log what they let go.
 *
 * Writing to the forensic-dumps/ archive only happens when forensic mode
 * is enabled.
 */

import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import { STATE_DIR } from "../config/paths.js";
import { registerCache } from "../infra/cache-accounting.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { redactDeep, redactText } from "../secret-keeper/api.js";
import { safeJsonStringify } from "../utils/safe-json.js";
import { isForensicMode } from "./mode.js";
import { parseSystemPromptSections } from "./parse-system-prompt.js";
import {
  type CallMeta,
  createRunLog,
  FileChangedError,
  forensicDigest,
  openRunLog,
  type RunLog,
} from "./run-log.js";

const DUMP_DIR = path.join(STATE_DIR, "forensic-dumps");
const FORENSIC_SESSION_DIR = path.join(STATE_DIR, "forensic-sessions");
const LEGACY_DUMP_PATH = path.join(STATE_DIR, "forensic-latest.json");

const log = createSubsystemLogger("forensic");

export interface ForensicDumpInput {
  runId: string;
  sessionKey: string;
  model: string;
  provider: string;
  modelApi: string;
  systemPrompt: string;
  messages: unknown[];
  tools: unknown[];
  effectivePrompt: string;
}

function charCount(v: unknown): number {
  if (typeof v === "string") {
    return v.length;
  }
  const s = safeJsonStringify(v);
  return s ? s.length : 0;
}

// FORK 2026-12-09 (bug id `forensic-run-whole-reads`): a message's JSON length, once per live message object, as its
// redaction is (the same rule: a context message is not changed after it is sent). Counting wrote the whole
// conversation out twice per call: 2 x 100 MB of strings per call of a 100 MB chat, 420 ms of the 430 ms an append took.
const messageChars = new WeakMap<object, number>();
function messageCharCount(m: unknown): number {
  if (m === null || typeof m !== "object") {
    return charCount(m);
  }
  let n = messageChars.get(m);
  if (n === undefined) {
    n = charCount(m);
    messageChars.set(m, n);
  }
  return n;
}

/** What `JSON.stringify(messages).length` is, from the messages' own lengths: brackets and a comma between two. */
function historyCharCount(msgs: unknown[]): number {
  let n = 2 + Math.max(0, msgs.length - 1);
  for (const m of msgs) {
    n +=
      m !== null && typeof m === "object"
        ? messageCharCount(m)
        : (safeJsonStringify(m) ?? "null").length;
  }
  return n;
}

function sanitizeFilenameSegment(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 60);
}

/** One call of a run, as the index knows it: enough for the run overview, nothing of its text. */
export interface ForensicCallSummary {
  timestamp: string;
  model: string;
  provider: string;
  chars: number;
  tokens: number;
}

/** A run as the index knows it. A call's text is read with `getDumpByIndexForSession`. */
export interface ForensicRunSummary {
  runId: string;
  startedAt: string;
  calls: readonly ForensicCallSummary[];
}

// ─── Budgets: derived from the heap this process may use; the fixed numbers are floors and ceilings ───
const MIB = 1024 * 1024;
function heapLimit(): number {
  return v8.getHeapStatistics().heap_size_limit;
}
function derived(share: number, floor: number, ceiling: number): number {
  return Math.min(ceiling, Math.max(floor, Math.floor(heapLimit() * share)));
}
/** Indexes: 1/256 of the heap limit (32 MiB at the gateway's 8 GiB), within 4..32 MiB. */
const indexBudget = () => derived(1 / 256, 4 * MIB, 32 * MIB);
/** Calls read back for the panel: 1/256 of the heap limit, within 8..64 MiB. */
const viewBudget = () => derived(1 / 256, 8 * MIB, 64 * MIB);
/** An index not touched for this long is let go: memory follows the chats that are active. */
const INDEX_IDLE_MS = 30 * 60_000;
/** A call read back serves the clicks on one panel; after this it is read again. */
const VIEW_IDLE_MS = 2 * 60_000;
/** A parsed object costs a multiple of its JSON text on the heap. */
const PARSED_FACTOR = 3;

// ─── Per-file indexes (Map order = least recently used first) ───
type Held = { log: RunLog; at: number };
const logs = new Map<string, Held>();
let lastSessionKey: string | null = null;
const indexStats = { hits: 0, misses: 0, evictions: 0, evictedBytes: 0 };

type View = { view: any; bytes: number; at: number };
const views = new Map<string, View>();
let viewBytes = 0;
const viewStats = { hits: 0, misses: 0, evictions: 0 };

let lastEvictionLog = 0;
const EVICTION_LOG_EVERY_MS = 10 * 60_000;
function noteEvictions(): void {
  const now = Date.now();
  if (now - lastEvictionLog < EVICTION_LOG_EVERY_MS) {
    return;
  }
  lastEvictionLog = now;
  let held = 0;
  for (const h of logs.values()) {
    held += h.log.bytes();
  }
  log.info(
    `let go: ${indexStats.evictions} run indexes (${Math.round(indexStats.evictedBytes / 1024)} KiB), ` +
      `${viewStats.evictions} calls read back, since start; holding ${logs.size} indexes ` +
      `(${Math.round(held / 1024)} KiB of ${Math.round(indexBudget() / 1024)} KiB), ` +
      `${views.size} calls (${Math.round(viewBytes / 1024)} KiB of ${Math.round(viewBudget() / 1024)} KiB)`,
  );
}

registerCache("forensic.run-index", () => {
  let bytes = 0;
  for (const h of logs.values()) {
    bytes += h.log.bytes();
  }
  return {
    entries: logs.size,
    bytes,
    limitBytes: indexBudget(),
    bytesBasis: "estimate",
    hits: indexStats.hits,
    misses: indexStats.misses,
    evictions: indexStats.evictions,
    note: `one index per chat log: line places, a digest per pool entry, a few fields per call; idle ${INDEX_IDLE_MS / 60_000} min`,
  };
});

registerCache("forensic.call-views", () => ({
  entries: views.size,
  bytes: viewBytes,
  limitBytes: viewBudget(),
  bytesBasis: "estimate",
  hits: viewStats.hits,
  misses: viewStats.misses,
  evictions: viewStats.evictions,
  note: `calls read back by range for the forensic panel (JSON bytes x${PARSED_FACTOR}); idle ${VIEW_IDLE_MS / 1000} s`,
}));

function dropViewsOf(file: string): void {
  const prefix = `${file}\0`;
  for (const [k, v] of views) {
    if (k.startsWith(prefix)) {
      views.delete(k);
      viewBytes -= v.bytes;
    }
  }
}

function trimIndexes(keep: string): void {
  const now = Date.now();
  let total = 0;
  for (const h of logs.values()) {
    total += h.log.bytes();
  }
  const budget = indexBudget();
  for (const [file, h] of logs) {
    if (file === keep) {
      continue;
    }
    if (total <= budget && now - h.at < INDEX_IDLE_MS) {
      break; // oldest first: the rest are newer
    }
    const b = h.log.bytes();
    logs.delete(file);
    dropViewsOf(file);
    total -= b;
    indexStats.evictions++;
    indexStats.evictedBytes += b;
  }
  noteEvictions();
}

function trimViews(): void {
  const now = Date.now();
  const budget = viewBudget();
  for (const [k, v] of views) {
    if (viewBytes <= budget && now - v.at < VIEW_IDLE_MS) {
      break;
    }
    views.delete(k);
    viewBytes -= v.bytes;
    viewStats.evictions++;
  }
}

// Secret keeper turn 21 (2026-11-29): persistSessionRun rewrote a session's file whole from memory on every dump, so
// a key the scrubber redacted on disk came back at the next turn. A dump is redacted ONCE, as it enters memory
// (`<redacted:RULE>`, rules/detectors.json; the live context is not touched). Messages are the live context objects,
// the same from call to call, so each one is redacted once and its copy shared by every later dump; the system prompt
// and tool schemas repeat as equal strings, so the last few are kept. Measured on the Pi, 3.3 MB dump, 456 messages:
// redactDeep of the whole dump 205-633 ms per call; see status/21b-stores-real-size.md for the cached cost.
const redactedMessages = new WeakMap<object, unknown>();
/** Digest of a redacted message's stored text, so a known message is found without writing it out again. */
const messageDigests = new WeakMap<object, string>();
const redactedStrings = new Map<string, string>();
let redactedStringChars = 0;
/** Byte bound of the redacted-strings memo: one system prompt and a tool list per active chat fit (2-8 MiB). */
const redactedStringsBudget = () => derived(1 / 1024, 2 * MIB, 8 * MIB);

registerCache("forensic.redacted-strings", () => ({
  entries: redactedStrings.size,
  bytes: redactedStringChars * 2,
  limitBytes: redactedStringsBudget(),
  bytesBasis: "utf8",
  note: "system prompts and tool schemas redacted once (key and value, 2 bytes a character counted as 1 each)",
}));

function redactStringCached(s: string): string {
  const hit = redactedStrings.get(s);
  if (hit !== undefined) {
    // most recently used last
    redactedStrings.delete(s);
    redactedStrings.set(s, hit);
    return hit;
  }
  const out = redactText(s);
  redactedStrings.set(s, out);
  redactedStringChars += s.length + out.length;
  const budget = redactedStringsBudget() / 2;
  for (const [k, v] of redactedStrings) {
    if (redactedStringChars <= budget || redactedStrings.size <= 1) {
      break;
    }
    redactedStrings.delete(k);
    redactedStringChars -= k.length + v.length;
  }
  return out;
}

function redactMessageCached(m: unknown): unknown {
  if (m === null || typeof m !== "object") {
    return redactDeep(m);
  }
  const hit = redactedMessages.get(m);
  if (hit !== undefined) {
    return hit;
  }
  const out = redactDeep(m);
  redactedMessages.set(m, out);
  return out;
}

function digestOfMessage(m: object): string {
  let h = messageDigests.get(m);
  if (h === undefined) {
    h = forensicDigest(safeJsonStringify(m) ?? "null");
    messageDigests.set(m, h);
  }
  return h;
}

function sessionFilePath(sk: string): string {
  return path.join(FORENSIC_SESSION_DIR, `forensic-${sanitizeFilenameSegment(sk)}.json`);
}

/**
 * Turn 21: the scrubber rewrote `filePath` in place (transcript-rewrite-watch.ts reads its signal). Drop the index
 * held for that file and the calls read back from it. Since 2026-12-09 nothing is written back from memory, so this
 * only saves the stat that would find the change; it is kept so a rewrite shows at once.
 */
export function forgetForensicSessionFile(filePath: string): boolean {
  const held = logs.delete(filePath);
  const before = views.size;
  dropViewsOf(filePath);
  return held || views.size !== before;
}

function setAside(fp: string, err: unknown): void {
  // The next call writes this path anew, and all call traffic is kept: a file that cannot be read moves aside.
  const aside = `${fp}.unreadable-${Date.now()}`;
  try {
    fs.renameSync(fp, aside);
    console.warn(`[forensic] unreadable session file kept as ${aside}:`, err);
  } catch (renameErr) {
    console.warn(`[forensic] unreadable session file ${fp} could not be set aside:`, renameErr);
  }
}

// FORK 2026-08-28 (R4 — no multi-second event-loop stalls): the eager sweep is GONE.
// `loadAllSessionsFromDisk()` used to `readdirSync` the whole `forensic-sessions/`
// directory on the first touch after every gateway start, then `readFileSync` +
// `JSON.parse` EVERY file. That directory is 0.97 GB / 3,269 files (individual dumps up
// to 31.8 MB) and `touchSession` immediately evicted through MAX_SESSIONS = 20 — so
// 3,249 of the 3,269 parses were discarded in the same tick. Measured cold-start cost on
// four separate gateway starts: 11,658 / 11,172 / 11,132 / 14,612 ms of synchronous
// blocking in a single tick (warm figure the same day: 309 ms).
//
// HONESTY: adversarial verification REFUTED this as the cause of the 12:39 tab freeze —
// it fires once per process and had already fired 3h20m earlier. It is removed because it
// independently violates R4 with a hard receipt, NOT because it caused that incident.
//
// Everything now goes through this: one stat for the ONE session asked for, by key, and an index of its log built
// by a streaming read only when none is held or the file changed under it.
function indexFor(sk: string, create: boolean): RunLog | null {
  const file = sessionFilePath(sk);
  const held = logs.get(file);
  let runLog: RunLog | null = null;
  if (held && held.log.fresh()) {
    indexStats.hits++;
    runLog = held.log;
  } else {
    if (held) {
      logs.delete(file); // written by someone else (the scrubber): index it again
      dropViewsOf(file);
    }
    indexStats.misses++;
    try {
      runLog = openRunLog(file);
    } catch (err) {
      setAside(file, err);
      runLog = null;
    }
    if (!runLog && create) {
      fs.mkdirSync(FORENSIC_SESSION_DIR, { recursive: true });
      runLog = createRunLog(file);
    }
  }
  if (runLog) {
    logs.delete(file);
    logs.set(file, { log: runLog, at: Date.now() });
    lastSessionKey = sk;
    trimIndexes(file);
  }
  return runLog;
}

// FORK 2026-08-28 — cold-start migration of the pre-per-session `forensic-latest.json`.
// Kept, but lazy + one-shot: it costs one `existsSync` on the first miss of a cold
// store and never repeats. Deliberately NOT called from `getLatestRun()`: see the note there.
let legacyMigrationAttempted = false;
function migrateLegacyDumpOnce(): void {
  if (legacyMigrationAttempted || logs.size > 0) {
    return;
  }
  legacyMigrationAttempted = true;
  try {
    if (!fs.existsSync(LEGACY_DUMP_PATH)) {
      return;
    }
    const parsed = JSON.parse(fs.readFileSync(LEGACY_DUMP_PATH, "utf-8"));
    const dumps: any[] = parsed && !parsed.dumps ? [parsed] : (parsed?.dumps ?? []);
    const runId = parsed?.dumps ? parsed.runId : (parsed?.meta?.runId ?? "unknown");
    const sk = dumps[0]?.meta?.sessionKey ?? "main";
    // The per-session file is authoritative: if one already exists for this key the
    // legacy blob is stale and must NOT overwrite it.
    if (fs.existsSync(sessionFilePath(sk))) {
      return;
    }
    const runLog = indexFor(sk, true);
    if (!runLog) {
      return;
    }
    for (const d of dumps) {
      runLog.appendCall(d);
    }
    runLog.setRun({
      runId: String(runId),
      startedAt: parsed?.startedAt ?? parsed?.meta?.timestamp ?? new Date().toISOString(),
      start: 0,
    });
  } catch {
    /* no legacy file — fresh install */
  }
}

// ─── Session-aware exports ───

// FORK 2026-08-28 — the ONE disk path into the forensic store: the held index, else the log of this key
// indexed from its file, then the one-shot legacy migration.
function existingIndex(sk: string): RunLog | null {
  const runLog = indexFor(sk, false);
  if (runLog) {
    return runLog;
  }
  migrateLegacyDumpOnce();
  return logs.has(sessionFilePath(sk)) ? indexFor(sk, false) : null;
}

function summaryOf(runLog: RunLog): ForensicRunSummary | null {
  if (runLog.calls.length === 0) {
    return null;
  }
  return {
    runId: runLog.run?.runId ?? "",
    startedAt: runLog.run?.startedAt ?? "",
    calls: runLog.calls.map((c: CallMeta) => ({
      timestamp: c.timestamp,
      model: c.model,
      provider: c.provider,
      chars: c.chars,
      tokens: c.tokens,
    })),
  };
}

export function getRunForSession(sk: string): ForensicRunSummary | null {
  const runLog = existingIndex(sk);
  return runLog ? summaryOf(runLog) : null;
}

/** Call `index` of a log, read by range; the calls read back are kept a short while under a byte budget. */
function readCall(sk: string, runLog: RunLog, index: number): any {
  if (index < 0 || index >= runLog.calls.length) {
    return null;
  }
  const key = `${runLog.file}\0${index}`;
  const hit = views.get(key);
  if (hit) {
    views.delete(key);
    hit.at = Date.now();
    views.set(key, hit);
    viewStats.hits++;
    return hit.view;
  }
  viewStats.misses++;
  let current = runLog;
  for (let attempt = 1; ; attempt++) {
    try {
      const got = current.readCall(index);
      if (!got) {
        return null;
      }
      const bytes = got.bytes * PARSED_FACTOR;
      if (bytes <= viewBudget()) {
        views.set(key, { view: got.view, bytes, at: Date.now() });
        viewBytes += bytes;
        trimViews();
      }
      return got.view;
    } catch (err) {
      if (!(err instanceof FileChangedError) || attempt >= 3) {
        throw err;
      }
      logs.delete(current.file);
      dropViewsOf(current.file);
      const again = indexFor(sk, false);
      if (!again) {
        return null;
      }
      current = again;
    }
  }
}

export function getDumpForSession(sk: string): any {
  const runLog = existingIndex(sk);
  if (!runLog || !runLog.calls.length) {
    return null;
  }
  return readCall(sk, runLog, runLog.calls.length - 1);
}

export function getDumpByIndexForSession(sk: string, index: number): any {
  const runLog = existingIndex(sk);
  if (!runLog) {
    return null;
  }
  return readCall(sk, runLog, index);
}

// ─── Backward-compat exports (fall back to most-recently-accessed session) ───

// FORK 2026-08-28 — deliberately never guesses a session.
// `lastSessionKey` means "most recently touched IN THIS PROCESS", so on a cold
// store the only honest answer is `null`. Re-deriving a "latest" from `readdir` + mtime
// would silently hand back a DIFFERENT session's run — a correctness regression far worse
// than the latency it would save. Every caller already handles null: `forensic.getLive`,
// `getLiveDetail`, `summarize`, `getResponseLive` and `getResponseDetail` all respond
// NO_DATA ("No context captured yet." / "No response data yet.").
export function getLatestRun(): ForensicRunSummary | null {
  return lastSessionKey ? getRunForSession(lastSessionKey) : null;
}

export function getLatestDump(): any {
  return lastSessionKey ? getDumpForSession(lastSessionKey) : null;
}

export function getDumpByIndex(index: number): any {
  return lastSessionKey ? getDumpByIndexForSession(lastSessionKey, index) : null;
}

// ─── Build dump object ───
function buildDump(input: ForensicDumpInput): any {
  const now = new Date();

  const systemText = redactStringCached(input.systemPrompt);
  const sections = parseSystemPromptSections(systemText);
  const systemChars = input.systemPrompt.length;

  const toolDefs = (input.tools ?? []).map((t: any) => ({
    name: t?.name ?? "unknown",
    schema_chars: charCount(t),
    schema_text: redactStringCached(safeJsonStringify(t) ?? ""),
  }));
  const toolsJson = safeJsonStringify(input.tools) ?? "[]";
  const toolsChars = toolsJson.length;

  const msgs = input.messages ?? [];
  const byRole: Record<string, { count: number; chars: number }> = {};
  for (const m of msgs) {
    const role = (m as any)?.role ?? "unknown";
    const entry = (byRole[role] ??= { count: 0, chars: 0 });
    entry.count++;
    entry.chars += messageCharCount(m);
  }
  const historyChars = historyCharCount(msgs);
  const promptChars = input.effectivePrompt.length;
  const totalChars = systemChars + toolsChars + historyChars + promptChars;

  return {
    meta: {
      timestamp: now.toISOString(),
      runId: input.runId,
      sessionKey: input.sessionKey,
      model: input.model,
      provider: input.provider,
      modelApi: input.modelApi,
    },
    system_prompt: {
      full_text: systemText,
      chars: systemChars,
      sections,
    },
    tools: {
      count: toolDefs.length,
      chars: toolsChars,
      definitions: toolDefs,
    },
    conversation_history: {
      message_count: msgs.length,
      chars: historyChars,
      by_role: byRole,
      messages: msgs.map(redactMessageCached),
    },
    current_prompt: {
      text: redactText(input.effectivePrompt),
      chars: promptChars,
    },
    totals: {
      chars: totalChars,
      estimated_tokens: Math.ceil(totalChars / 4),
    },
  };
}

// ─── Append one call to the session's log ───
// Keeps dumps across runs so the timeline can access all historical calls. Costs what the call adds: its new pool
// entries and its own line, never the rest of the chat (bug id `forensic-run-whole-reads`).
function upsertRun(sk: string, dump: any, runId: string): void {
  const runLog = indexFor(sk, true);
  if (!runLog) {
    return;
  }
  try {
    if (runLog.run?.runId !== runId) {
      // New run — the calls from here on are its calls; earlier answers stay in the log.
      runLog.setRun({ runId, startedAt: dump.meta.timestamp, start: runLog.calls.length });
    }
    runLog.appendCall(dump, digestOfMessage);
  } catch (err) {
    // the index may count lines that did not reach the file: build it again from the file next time
    logs.delete(runLog.file);
    dropViewsOf(runLog.file);
    console.warn(`[forensic] call not kept for ${sk}:`, err);
  }
}

// ─── Finalize run: extract per-call responses from the calls' history + messagesSnapshot ───
export async function finalizeForensicRun(
  sk: string,
  runId: string,
  messagesSnapshot: unknown[],
): Promise<void> {
  const runLog = existingIndex(sk);
  const run = runLog?.run;
  if (!runLog || !run || run.runId !== runId) {
    return;
  }
  const total = runLog.calls.length;
  const startIdx = run.start;
  const answers: Array<[number, unknown]> = [];

  // Strategy: each call i was sent the messages BEFORE it. So call i+1's last assistant message (its pool entry,
  // noted when the call was kept) is the answer to call i. Only calls of the CURRENT run (startIdx onwards).
  for (let i = startIdx; i < total - 1; i++) {
    const la = runLog.calls[i + 1].lastAssistant;
    if (la < 0) {
      continue;
    }
    const m = runLog.readPool(la);
    const content = Array.isArray(m?.content) ? m.content : [];
    if (content.length > 0) {
      answers.push([i, content]);
    }
  }

  // For the LAST call, extract from messagesSnapshot (has full thinking)
  for (let j = messagesSnapshot.length - 1; j >= 0; j--) {
    const m = messagesSnapshot[j] as any;
    if (m?.role === "assistant") {
      const content = Array.isArray(m.content) ? m.content : [];
      if (content.length > 0 && total > 0) {
        answers.push([total - 1, redactDeep(content)]);
      }
      break;
    }
  }
  try {
    runLog.appendAnswers(answers);
  } catch (err) {
    logs.delete(runLog.file);
    dropViewsOf(runLog.file);
    throw err;
  }
}

// ─── Get response data for a session ───
function answersOf(sk: string): any[] | null {
  const runLog = existingIndex(sk);
  if (!runLog) {
    return null;
  }
  try {
    return runLog.readAnswers();
  } catch (err) {
    if (!(err instanceof FileChangedError)) {
      throw err;
    }
    logs.delete(runLog.file);
    return indexFor(sk, false)?.readAnswers() ?? null;
  }
}

export function getResponseForSession(sk: string, callIndex?: number): any {
  const responses = answersOf(sk);
  if (!responses?.length) {
    return null;
  }
  if (callIndex != null) {
    return responses[callIndex] ?? null;
  }
  return responses;
}

export function getLatestResponses(): any {
  return lastSessionKey ? getResponseForSession(lastSessionKey) : null;
}

// ─── Capture: always persisted, forensic-mode also archives ───
export async function captureForensicDump(input: ForensicDumpInput): Promise<void> {
  const dump = buildDump(input);
  const sk = input.sessionKey || "main";

  upsertRun(sk, dump, input.runId);

  if (isForensicMode()) {
    const now = new Date();
    const ts = now.toISOString().replace(/[:.]/g, "").slice(0, -1) + "Z";
    fs.mkdirSync(DUMP_DIR, { recursive: true });
    const json = safeJsonStringify(dump) ?? JSON.stringify(dump);
    const filename = `${ts}_${sanitizeFilenameSegment(input.sessionKey)}_${sanitizeFilenameSegment(input.provider)}_${sanitizeFilenameSegment(input.model)}.json`;
    fs.writeFileSync(path.join(DUMP_DIR, filename), json, "utf-8");
  }
}

// ─── Legacy: always writes to disk (kept for backwards compat) ───
export async function writeForensicDump(input: ForensicDumpInput): Promise<string> {
  const dump = buildDump(input);
  const sk = input.sessionKey || "main";

  upsertRun(sk, dump, input.runId);

  const now = new Date();
  const ts = now.toISOString().replace(/[:.]/g, "").slice(0, -1) + "Z";
  fs.mkdirSync(DUMP_DIR, { recursive: true });
  const json = safeJsonStringify(dump) ?? JSON.stringify(dump);
  const filename = `${ts}_${sanitizeFilenameSegment(input.sessionKey)}_${sanitizeFilenameSegment(input.provider)}_${sanitizeFilenameSegment(input.model)}.json`;
  const filePath = path.join(DUMP_DIR, filename);
  fs.writeFileSync(filePath, json, "utf-8");
  return filePath;
}
