import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRetryAfterSeconds } from "../agents/rate-limit-reset.js";
import {
  isToolCallBlock,
  isToolResultBlock,
  resolveToolUseId,
  type ToolContentBlock,
} from "../chat/tool-content.js";
import type { SessionEntry } from "../config/sessions.js";
import { classifyErrorText, type TurnOutcome, type TurnOutcomeKind } from "../fork/turn-outcome.js";
import { registerCache } from "../infra/cache-accounting.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeOptionalString } from "../shared/string-coerce.js";
import { isLongUsageWindow } from "../shared/usage-window.js";
import { attachOpenClawTranscriptMeta } from "./session-utils.fs.js";
import { releaseTranscriptRows } from "./transcript-index-release.js";
import {
  deriveHeapShareBytes,
  heapSizeLimitBytes,
  transcriptIndexRegistryLimits,
} from "./transcript-index.js";

export const CLAUDE_CLI_PROVIDER = "claude-cli";
const CLAUDE_PROJECTS_RELATIVE_DIR = path.join(".claude", "projects");

type ClaudeCliProjectEntry = {
  type?: unknown;
  timestamp?: unknown;
  uuid?: unknown;
  isSidechain?: unknown;
  isMeta?: unknown;
  /**
   * FORK 2026-09-29 — the CLI's typed failure fields live at the TOP level of
   * the JSONL row, NOT inside `message`.
   */
  isApiErrorMessage?: unknown;
  error?: unknown;
  apiErrorStatus?: unknown;
  message?: {
    role?: unknown;
    content?: unknown;
    model?: unknown;
    stop_reason?: unknown;
    /** `{ type:"refusal", category, explanation }` on a refused turn. */
    stop_details?: unknown;
    usage?: {
      input_tokens?: unknown;
      output_tokens?: unknown;
      cache_read_input_tokens?: unknown;
      cache_creation_input_tokens?: unknown;
    };
  };
};

type ClaudeCliMessage = NonNullable<ClaudeCliProjectEntry["message"]>;
type ClaudeCliUsage = ClaudeCliMessage["usage"];
type TranscriptLikeMessage = Record<string, unknown>;
type ToolNameRegistry = Map<string, string>;

function resolveHistoryHomeDir(homeDir?: string): string {
  return normalizeOptionalString(homeDir) || process.env.HOME || os.homedir();
}

export function resolveClaudeProjectsDir(homeDir?: string): string {
  return path.join(resolveHistoryHomeDir(homeDir), CLAUDE_PROJECTS_RELATIVE_DIR);
}

export function resolveClaudeCliBindingSessionId(
  entry: SessionEntry | undefined,
): string | undefined {
  const bindingSessionId = normalizeOptionalString(
    entry?.cliSessionBindings?.[CLAUDE_CLI_PROVIDER]?.sessionId,
  );
  if (bindingSessionId) {
    return bindingSessionId;
  }
  const legacyMapSessionId = normalizeOptionalString(entry?.cliSessionIds?.[CLAUDE_CLI_PROVIDER]);
  if (legacyMapSessionId) {
    return legacyMapSessionId;
  }
  const legacyClaudeSessionId = normalizeOptionalString(entry?.claudeCliSessionId);
  return legacyClaudeSessionId || undefined;
}

function resolveFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function resolveTimestampMs(value: unknown): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resolveClaudeCliUsage(raw: ClaudeCliUsage) {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const input = resolveFiniteNumber(raw.input_tokens);
  const output = resolveFiniteNumber(raw.output_tokens);
  const cacheRead = resolveFiniteNumber(raw.cache_read_input_tokens);
  const cacheWrite = resolveFiniteNumber(raw.cache_creation_input_tokens);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

function cloneJsonValue<T>(value: T): T {
  return structuredClone(value);
}

function normalizeClaudeCliContent(
  content: string | unknown[],
  toolNameRegistry: ToolNameRegistry,
): string | unknown[] {
  if (!Array.isArray(content)) {
    return cloneJsonValue(content);
  }

  const normalized: ToolContentBlock[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") {
      normalized.push(cloneJsonValue(item as ToolContentBlock));
      continue;
    }
    const block = cloneJsonValue(item as ToolContentBlock);
    const type = typeof block.type === "string" ? block.type : "";
    if (type === "tool_use") {
      const id = normalizeOptionalString(block.id) ?? "";
      const name = normalizeOptionalString(block.name) ?? "";
      if (id && name) {
        toolNameRegistry.set(id, name);
      }
      if (block.input !== undefined && block.arguments === undefined) {
        block.arguments = cloneJsonValue(block.input);
      }
      block.type = "toolcall";
      delete block.input;
      normalized.push(block);
      continue;
    }
    if (type === "tool_result") {
      const toolUseId = resolveToolUseId(block);
      if (!block.name && toolUseId) {
        const toolName = toolNameRegistry.get(toolUseId);
        if (toolName) {
          block.name = toolName;
        }
      }
      normalized.push(block);
      continue;
    }
    normalized.push(block);
  }
  return normalized;
}

function getMessageBlocks(message: unknown): ToolContentBlock[] | null {
  if (!message || typeof message !== "object") {
    return null;
  }
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content) ? (content as ToolContentBlock[]) : null;
}

function isAssistantToolCallMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const role = (message as { role?: unknown }).role;
  if (role !== "assistant") {
    return false;
  }
  const blocks = getMessageBlocks(message);
  return Boolean(blocks && blocks.length > 0 && blocks.every(isToolCallBlock));
}

function isUserToolResultMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const role = (message as { role?: unknown }).role;
  if (role !== "user") {
    return false;
  }
  const blocks = getMessageBlocks(message);
  return Boolean(blocks && blocks.length > 0 && blocks.every(isToolResultBlock));
}

/**
 * FORK 2026-12-23 (bug-log `chat-history-costs-whole-chat`): the row a tool call and its result were
 * made into, kept with the call. A transcript that grew is folded again from its first message, and
 * a new row for each of its pairs, about half of an import, made every memo chat.history keeps per
 * row miss on all of them, at each tool step of a running turn.
 */
const foldedToolSteps = new WeakMap<
  TranscriptLikeMessage,
  { result: TranscriptLikeMessage; row: TranscriptLikeMessage }
>();

function coalesceClaudeCliToolMessages(messages: TranscriptLikeMessage[]): TranscriptLikeMessage[] {
  const coalesced: TranscriptLikeMessage[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const current = messages[index];
    const next = messages[index + 1];
    const folded = foldedToolSteps.get(current);
    if (folded && folded.result === next) {
      coalesced.push(folded.row);
      index += 1;
      continue;
    }
    if (!isAssistantToolCallMessage(current) || !isUserToolResultMessage(next)) {
      coalesced.push(current);
      continue;
    }

    const callBlocks = getMessageBlocks(current) ?? [];
    const resultBlocks = getMessageBlocks(next) ?? [];
    const callIds = new Set(
      callBlocks.map(resolveToolUseId).filter((id): id is string => Boolean(id)),
    );
    const allResultsMatch =
      resultBlocks.length > 0 &&
      resultBlocks.every((block) => {
        const toolUseId = resolveToolUseId(block);
        return Boolean(toolUseId && callIds.has(toolUseId));
      });
    if (!allResultsMatch) {
      coalesced.push(current);
      continue;
    }

    // FORK 2026-11-29: the pair's blocks are shared with the two messages it merges, not cloned.
    // Every caller hands this freshly parsed messages it never writes to (the transcript cache
    // copies on a non-shared serve), and the clone held every tool call and result of a cached
    // transcript twice: about half of the cache's heap on a tool-heavy transcript.
    const row = {
      ...current,
      content: [...callBlocks, ...resultBlocks],
    };
    foldedToolSteps.set(current, { result: next, row });
    coalesced.push(row);
    index += 1;
  }
  return coalesced;
}

// ── FORK 2026-09-29: typed outcomes for Claude CLI failure rows ──────────────
//
// WHY. Claude Code records a failed turn as a SYNTHETIC assistant entry whose
// typed fields sit at the TOP level of the JSONL row rather than inside
// `message`: `isApiErrorMessage:true`, a machine-readable `error` code and
// `apiErrorStatus`, with `message.model:"<synthetic>"`,
// `message.stop_reason:"stop_sequence"` and the human copy as the only text
// block. A refused turn is a different shape again:
// `message.stop_reason:"refusal"` plus `message.stop_details.explanation`,
// where the text block holds whatever partial answer streamed before the
// block landed.
//
// Census of ~/.claude/projects on 2026-09-29 (every row JSON-parsed, 8,631
// files) — 1,457 `isApiErrorMessage` rows (1,200 rate_limit, 131 server_error,
// 34 authentication_failed, 31 billing_error, 27 invalid_request = the
// safeguards copy, 17 unknown, 16 model_not_found, 1 max_output_tokens) plus
// 23 `stop_reason:"refusal"` rows (7 of them on those same error rows). Every
// one of them imported as an ordinary assistant answer, so after a reload a
// rate-limit wall read exactly like a reply.
//
// WHAT. Those rows now carry `stopReason:"error"`, `errorMessage` and a typed
// `outcome` (src/fork/turn-outcome.ts), so the UI renders one outcome bubble
// from the typed field instead of guessing from prose. The content blocks are
// untouched: a refusal keeps its partial answer above the bubble, and a client
// that knows nothing about `outcome` renders what it rendered before.
//
// WHY THE `error` CODE OVERRIDES THE TEXT. The CLI's copy is prose and often
// classifies wrong. Measured against classifyErrorText on 2026-09-29:
// "You've hit your weekly limit · resets 6pm (Europe/Madrid)" → `error` (it
// carries no rate-limit keyword at all) and "Failed to authenticate: OAuth
// session expired" → `error` ("authenticate"/"OAuth" miss the auth rule's word
// boundaries). The structured field is the signal the plan asks for; the text
// supplies only `detail` and the reset clock.

/**
 * The CLI's `error` code → the kind the plan fixes for it. Codes with no entry
 * (server_error, invalid_request, unknown, max_output_tokens, disabled) fall
 * through to the text classifier, which already reads them correctly —
 * measured: "API Error: 529 Overloaded…" → overload, the safeguards copy →
 * refusal.
 */
const CLAUDE_CLI_ERROR_KIND: Readonly<Record<string, TurnOutcomeKind>> = {
  rate_limit: "rate_limit",
  auth: "auth",
  authentication_failed: "auth",
  billing: "billing",
  billing_error: "billing",
  model_not_found: "error",
};

/**
 * One probe string per forced kind, run through `classifyErrorText` itself so
 * `recoverable` and `headline` are BORROWED from turn-outcome.ts rather than
 * copied into a second table here that could silently drift from it. The probe
 * text is discarded. If a probe ever stops yielding its own kind the override
 * degrades to the plain text classification instead of inventing a headline —
 * and `cli-session-history.outcome.test.ts` goes red.
 */
const CLAUDE_CLI_KIND_PROBE: Readonly<Partial<Record<TurnOutcomeKind, string>>> = {
  rate_limit: "429 rate limit",
  auth: "401 unauthorized",
  billing: "402 credit balance",
  refusal: "safeguards",
  error: "",
};

function extractClaudeCliText(content: string | unknown[]): string {
  if (typeof content === "string") {
    return content.trim();
  }
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const block = item as { type?: unknown; text?: unknown };
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function claudeCliRefusalExplanation(message: ClaudeCliMessage): string | undefined {
  const raw = message.stop_details;
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const details = raw as { type?: unknown; explanation?: unknown };
  if (details.type !== "refusal") {
    return undefined;
  }
  return normalizeOptionalString(details.explanation);
}

function isClaudeCliRefusal(message: ClaudeCliMessage): boolean {
  if (message.stop_reason === "refusal") {
    return true;
  }
  const raw = message.stop_details;
  return Boolean(raw && typeof raw === "object" && (raw as { type?: unknown }).type === "refusal");
}

/**
 * Classify CLI failure text, forcing `kind` when the structured `error` code
 * (or a refusal stop reason) knows better than the prose. `retryAfter` is
 * re-derived through the existing reset parser, because `classifyErrorText`
 * only looks for a reset when ITS OWN kind is recoverable — and for the
 * dominant rate-limit copy its own kind is `error`.
 */
function claudeCliOutcome(rawText: string, forcedKind: TurnOutcomeKind | undefined): TurnOutcome {
  const fromText = classifyErrorText(rawText, { source: "cli" });
  if (!forcedKind || forcedKind === fromText.kind) {
    return fromText;
  }
  const probe = CLAUDE_CLI_KIND_PROBE[forcedKind];
  if (probe === undefined) {
    return fromText;
  }
  const shaped = classifyErrorText(probe, { source: "cli" });
  if (shaped.kind !== forcedKind) {
    return fromText;
  }
  // FORK 2026-10-05 — the probe lends the KIND's recoverability; the CLI's own text names the
  // window. "You've hit your weekly limit" is a rate_limit no retry can outlast
  // (src/shared/usage-window.ts), so it must not re-arm the client ladder.
  const recoverable =
    shaped.recoverable && !(forcedKind === "rate_limit" && isLongUsageWindow(rawText));
  let retryAfter = recoverable ? fromText.retryAfter : undefined;
  if (recoverable && retryAfter === undefined && rawText.trim()) {
    try {
      retryAfter = resolveRetryAfterSeconds(rawText, Date.now());
    } catch {
      retryAfter = undefined;
    }
  }
  return {
    kind: forcedKind,
    recoverable,
    headline: shaped.headline,
    ...(fromText.detail !== undefined ? { detail: fromText.detail } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
    source: "cli",
  };
}

type ClaudeCliFailureFields = {
  stopReason: "error";
  errorMessage: string;
  outcome: TurnOutcome;
};

function resolveClaudeCliFailure(
  entry: ClaudeCliProjectEntry,
  content: string | unknown[],
): ClaudeCliFailureFields | undefined {
  const message = entry.message;
  if (!message) {
    return undefined;
  }
  const apiError = entry.isApiErrorMessage === true;
  const refusal = isClaudeCliRefusal(message);
  if (!apiError && !refusal) {
    return undefined;
  }
  const text = extractClaudeCliText(content);
  const explanation = refusal ? claudeCliRefusalExplanation(message) : undefined;
  // On an `isApiErrorMessage` row the text IS the error. On a plain refusal the
  // text is the partial answer that streamed first, so the block's own
  // explanation becomes the error message and the answer stays in `content`.
  const raw = apiError ? text || explanation || "" : explanation || text;
  const code = normalizeOptionalString(entry.error);
  const forcedKind: TurnOutcomeKind | undefined = refusal
    ? "refusal"
    : code
      ? CLAUDE_CLI_ERROR_KIND[code]
      : undefined;
  const outcome = claudeCliOutcome(raw, forcedKind);
  return { stopReason: "error", errorMessage: raw || outcome.headline, outcome };
}

function parseClaudeCliHistoryEntry(
  entry: ClaudeCliProjectEntry,
  cliSessionId: string,
  toolNameRegistry: ToolNameRegistry,
): TranscriptLikeMessage | null {
  // Claude Code records tool-injected reference material (for example the
  // workflow-authoring skill body) as a `user` entry with `isMeta: true`.
  // It is model context, not text authored by the human, and must never be
  // projected into WebChat as a user bubble.
  if (
    entry.isSidechain === true ||
    entry.isMeta === true ||
    !entry.message ||
    typeof entry.message !== "object"
  ) {
    return null;
  }
  const type = typeof entry.type === "string" ? entry.type : undefined;
  const role = typeof entry.message.role === "string" ? entry.message.role : undefined;
  if ((type !== "user" && type !== "assistant") || role !== type) {
    return null;
  }

  const timestamp = resolveTimestampMs(entry.timestamp);
  const baseMeta = {
    importedFrom: CLAUDE_CLI_PROVIDER,
    cliSessionId,
    ...(normalizeOptionalString(entry.uuid) ? { externalId: entry.uuid } : {}),
  };

  const content =
    typeof entry.message.content === "string" || Array.isArray(entry.message.content)
      ? normalizeClaudeCliContent(entry.message.content, toolNameRegistry)
      : undefined;
  if (content === undefined) {
    return null;
  }

  if (type === "user") {
    return attachOpenClawTranscriptMeta(
      {
        role: "user",
        content,
        ...(timestamp !== undefined ? { timestamp } : {}),
      },
      baseMeta,
    ) as TranscriptLikeMessage;
  }

  // FORK 2026-09-29 — a CLI failure row replaces the raw stop reason with the
  // typed triple; every other assistant row keeps exactly the shape it had.
  const failure = resolveClaudeCliFailure(entry, content);
  const statusFields: Record<string, unknown> = failure
    ? {
        stopReason: failure.stopReason,
        errorMessage: failure.errorMessage,
        outcome: failure.outcome,
      }
    : normalizeOptionalString(entry.message.stop_reason)
      ? { stopReason: entry.message.stop_reason }
      : {};

  return attachOpenClawTranscriptMeta(
    {
      role: "assistant",
      content,
      api: "anthropic-messages",
      provider: CLAUDE_CLI_PROVIDER,
      ...(normalizeOptionalString(entry.message.model) ? { model: entry.message.model } : {}),
      ...statusFields,
      ...(resolveClaudeCliUsage(entry.message.usage)
        ? { usage: resolveClaudeCliUsage(entry.message.usage) }
        : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
    },
    baseMeta,
  ) as TranscriptLikeMessage;
}

/**
 * FORK 2026-11-29 (secret keeper turn 20): the scrubber rewrote this Claude Code transcript in place. Its cached
 * parse may hold the old text of a middle line (an append in the same window takes the tail-only path), so the
 * next serve must read the file whole.
 */
export function forgetClaudeCliTranscript(filePath: string): boolean {
  return claudeCliTranscriptCache.delete(filePath);
}

export function resolveClaudeCliSessionFilePath(params: {
  cliSessionId: string;
  homeDir?: string;
}): string | undefined {
  const projectsDir = resolveClaudeProjectsDir(params.homeDir);
  let projectEntries: fs.Dirent[];
  try {
    projectEntries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  for (const entry of projectEntries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const candidate = path.join(projectsDir, entry.name, `${params.cliSessionId}.jsonl`);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

// ── FORK 2026-09-14: incremental, stat-keyed transcript cache ─────────────────────────────────
//
// WHY. Every `chat.history` poll re-read the bound claude-cli transcript in full and re-parsed
// it line by line ON THE MAIN THREAD. Measured on 2026-09-14 with seven open tabs: ~20 polls a
// minute, 3–7 MB per transcript, ≈60 MB/min of readFileSync + JSON.parse, 0.8–1.0 s per poll
// (0.19–0.29 s in calm windows), and the garbage it produced fed the multi-second GC stalls that
// made every chat look frozen. Idle tabs paid the same price as the active one: a transcript
// whose last line was written on 2026-09-07 was re-parsed 7 MB at a time all day.
//
// WHAT. Claude Code transcripts are append-only JSONL. The cache keeps, per transcript file, the
// messages parsed so far plus the byte offset they end at (always a '\n' boundary) and the
// (ino, size, mtimeMs) triple it last saw:
//   - unchanged triple           → serve from memory, zero I/O;
//   - grown, same inode, and the byte before the old offset is still '\n' → read ONLY the tail,
//                                  parse only the new complete lines, keep the old ones;
//   - anything else (shrunk, replaced inode, rewritten, older mtime, or the periodic re-verify)
//                                  → full re-read, exactly the old behaviour.
// A trailing line with no '\n' yet is parsed for THIS serve but not committed (offset stays
// before it), so a half-written line is never mistaken for a complete one and is re-read whole
// once its newline lands. Callers receive a fresh structural copy (objects/arrays cloned, strings
// shared) so nothing downstream can mutate the cached tree. Bounded: the least recently used
// transcript is evicted beyond CLAUDE_CLI_TRANSCRIPT_CACHE_MAX_FILES.
//
// WHAT IT DOES NOT CHANGE. The parse (`parseClaudeCliHistoryEntry`) and the tool-call/result
// coalescing (`coalesceClaudeCliToolMessages`) are untouched; coalescing still runs over the
// whole list whenever it changed, so a call/result pair split across two appends is merged the
// same way a single full parse merges it. What is served is byte-for-byte what a full read would
// serve — `cli-session-history.cache.test.ts` asserts that equivalence directly.

type CachedClaudeCliTranscript = {
  ino: number;
  size: number;
  mtimeMs: number;
  /** Bytes parsed and committed so far. Always ends on a '\n' boundary (or is 0). */
  offset: number;
  messages: TranscriptLikeMessage[];
  /** Messages parsed from a trailing line that had no '\n' yet — re-read on the next growth. */
  partialTail: TranscriptLikeMessage[];
  toolNameRegistry: ToolNameRegistry;
  coalesced: TranscriptLikeMessage[] | null;
  lastUsedAt: number;
  /** Last full read. Append-only is a contract we trust but re-verify on a slow clock. */
  verifiedAt: number;
  /** FORK 2026-11-28: new on every full read and every tail parse; names what a serve would hand out. */
  generation: number;
  /**
   * FORK 2026-11-29: served again at least CLAUDE_CLI_PROTECT_AFTER_MS after it entered the cache
   * (or the transcript it replaced was). Evicted after the entries that were not (see evict).
   */
  protected?: boolean;
  admittedAt?: number;
  /**
   * FORK 2026-12-09: digest of the first and the last CLAUDE_CLI_PROBE_BYTES of [0, offset), taken
   * when those bytes were parsed. The 15-minute re-verify compares it instead of re-reading the file.
   */
  probe: string;
};
const CLAUDE_CLI_PROTECT_AFTER_MS = 1000;
/** Bytes digested at each end of the committed range (claudeCliProbe). */
const CLAUDE_CLI_PROBE_BYTES = 4096;

export const CLAUDE_CLI_TRANSCRIPT_CACHE_MAX_FILES = 24;
/**
 * FORK 2026-11-29 (gateway-memory lane): the cache also caps the summed size of the transcripts it
 * holds parsed. Claude Code transcripts reach 128 MB on the Pi, and 24 of them had no byte cap at
 * all: measured with 17 tabs (531 MB of transcripts) the cache held 1.09 GB of heap, 660 MB once
 * coalescing stopped cloning the tool blocks (1.24x the file bytes). Over the cap the least recently
 * used transcript is evicted, never the one being served, which alone may exceed it. Overridable in
 * bytes by OPENCLAW_CLAUDE_CLI_CACHE_MAX_BYTES. 128 MiB: at 256 MiB the same bench retained 180 MB
 * more heap for the same hit count (transcript-index.ts, the note on its byte cap).
 */
//
// FORK 2026-12-09 (gateway RAM, transcript lane): the byte cap is a share of V8's heap limit
// (CLAUDE_CLI_CACHE_HEAP_SHARE), 128 MiB at most; a transcript nobody served for the registry's
// idleDemoteMs (transcript-index.ts) is evicted, so the parsed copies follow the chats being read,
// not the chats read since the start. The 15-minute re-verify no longer re-reads the file: it
// compares (inode, size, mtime) and a digest of both ends of the committed bytes (claudeCliProbe),
// and only a mismatch re-reads it whole. A same-size write with a new mtime is checked the same way.
export const CLAUDE_CLI_TRANSCRIPT_CACHE_MAX_BYTES = 128 * 1024 * 1024;
export const CLAUDE_CLI_CACHE_HEAP_SHARE = 0.015;
export const CLAUDE_CLI_CACHE_MAX_BYTES_ENV = "OPENCLAW_CLAUDE_CLI_CACHE_MAX_BYTES";
const CLAUDE_CLI_TRANSCRIPT_REVERIFY_MS = 15 * 60_000;
const claudeCliLog = createSubsystemLogger("gateway/claude-cli-transcripts");

/**
 * The byte cap: the environment's, in bytes, when set to a positive number; else
 * CLAUDE_CLI_CACHE_HEAP_SHARE of the heap limit, at most CLAUDE_CLI_TRANSCRIPT_CACHE_MAX_BYTES.
 */
export function resolveClaudeCliCacheMaxBytes(
  env: NodeJS.ProcessEnv = process.env,
  heapLimit: number = heapSizeLimitBytes(),
): number {
  const raw = env[CLAUDE_CLI_CACHE_MAX_BYTES_ENV]?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : deriveHeapShareBytes(
        CLAUDE_CLI_CACHE_HEAP_SHARE,
        CLAUDE_CLI_TRANSCRIPT_CACHE_MAX_BYTES,
        heapLimit,
      );
}
let claudeCliCacheMaxBytes = resolveClaudeCliCacheMaxBytes();

/** Test hook: the byte cap, or the environment's again when undefined. */
export function __setClaudeCliCacheMaxBytesForTest(maxBytes: number | undefined): void {
  claudeCliCacheMaxBytes = maxBytes ?? resolveClaudeCliCacheMaxBytes();
}
const NEWLINE_BYTE = 0x0a;
const claudeCliTranscriptCache = new Map<string, CachedClaudeCliTranscript>();
const claudeCliTranscriptCacheStats = {
  hits: 0,
  tailReads: 0,
  fullReads: 0,
  resets: 0,
  evictions: 0,
  /** FORK 2026-12-09: re-verifies answered by the probe, with no full read. */
  verifies: 0,
  /** FORK 2026-12-09: evictions of a transcript nobody served for idleDemoteMs. */
  idleEvictions: 0,
};
let claudeCliTranscriptGeneration = 0;

function readFileByteRange(filePath: string, start: number, end: number): Buffer {
  const length = Math.max(0, end - start);
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, "r");
  try {
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, start + read);
      if (n <= 0) {
        break;
      }
      read += n;
    }
    return read === length ? buf : buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/** Digest of the first and last CLAUDE_CLI_PROBE_BYTES of `committed` (the bytes [0, offset)). */
function claudeCliProbeOf(head: Buffer, tail: Buffer, offset: number): string {
  return createHash("sha1").update(String(offset)).update(head).update(tail).digest("hex");
}

function claudeCliProbeFromBytes(committed: Buffer): string {
  const n = committed.length;
  return claudeCliProbeOf(
    committed.subarray(0, Math.min(CLAUDE_CLI_PROBE_BYTES, n)),
    committed.subarray(Math.max(0, n - CLAUDE_CLI_PROBE_BYTES), n),
    n,
  );
}

/** The same digest read from the file: two small reads, never the whole file. Null if unreadable. */
function claudeCliProbeFromFile(filePath: string, offset: number): string | null {
  try {
    return claudeCliProbeOf(
      readFileByteRange(filePath, 0, Math.min(CLAUDE_CLI_PROBE_BYTES, offset)),
      readFileByteRange(filePath, Math.max(0, offset - CLAUDE_CLI_PROBE_BYTES), offset),
      offset,
    );
  } catch {
    return null;
  }
}

/**
 * FORK 2026-12-09: the cheap re-verify. True when the bytes this entry committed still look as they
 * did ((inode, size, mtime) checked by the caller, plus both ends of [0, offset)); then the entry
 * counts as verified again. False means the caller re-reads the file whole, as before.
 */
function reverifyClaudeCliTranscript(
  cached: CachedClaudeCliTranscript,
  filePath: string,
  stat: fs.Stats,
): boolean {
  if (stat.size < cached.offset || stat.mtimeMs < cached.mtimeMs) {
    return false;
  }
  const ok = claudeCliProbeFromFile(filePath, cached.offset) === cached.probe;
  if (ok) {
    claudeCliTranscriptCacheStats.verifies += 1;
  }
  return ok;
}

/**
 * FORK 2026-12-09: whether the next read must re-read the whole file although the inode is the
 * same: the 15-minute re-verify, or a write that kept the size and moved the mtime (an in-place
 * rewrite, or an append that ended exactly where the last one did). Either way the probe decides:
 * a match re-arms the 15-minute clock and the read goes on as a hit or a tail read.
 */
function claudeCliNeedsFullReread(
  cached: CachedClaudeCliTranscript,
  filePath: string,
  stat: fs.Stats,
  now: number,
): boolean {
  if (cached.ino !== stat.ino) {
    return false; // a new inode is a full read anyway
  }
  const due = now - cached.verifiedAt >= CLAUDE_CLI_TRANSCRIPT_REVERIFY_MS;
  const sameSizeNewMtime = stat.size === cached.size && stat.mtimeMs !== cached.mtimeMs;
  if (!due && !sameSizeNewMtime) {
    return false;
  }
  if (!reverifyClaudeCliTranscript(cached, filePath, stat)) {
    return true;
  }
  if (due) {
    cached.verifiedAt = now;
  }
  return false;
}

function byteBeforeIsNewline(filePath: string, position: number): boolean {
  if (position <= 0) {
    return true;
  }
  try {
    const b = readFileByteRange(filePath, position - 1, position);
    return b.length === 1 && b[0] === NEWLINE_BYTE;
  } catch {
    return false;
  }
}

/** Split a byte chunk into the complete lines (each ending in '\n') and the trailing partial. */
function splitCompleteLines(chunk: Buffer): { complete: Buffer; partial: Buffer } {
  const cut = chunk.lastIndexOf(NEWLINE_BYTE);
  if (cut < 0) {
    return { complete: chunk.subarray(0, 0), partial: chunk };
  }
  return { complete: chunk.subarray(0, cut + 1), partial: chunk.subarray(cut + 1) };
}

function parseClaudeCliTranscriptLines(
  text: string,
  cliSessionId: string,
  toolNameRegistry: ToolNameRegistry,
  into: TranscriptLikeMessage[],
): void {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as ClaudeCliProjectEntry;
      const message = parseClaudeCliHistoryEntry(parsed, cliSessionId, toolNameRegistry);
      if (message) {
        into.push(message);
      }
    } catch {
      // Ignore malformed external history entries.
    }
  }
}

/** Objects and arrays are copied, strings and other primitives shared. */
function cloneTranscriptTree<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneTranscriptTree(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = cloneTranscriptTree(item);
    }
    return out as T;
  }
  return value;
}

function serveCachedClaudeCliTranscript(
  cached: CachedClaudeCliTranscript,
  shared = false,
): TranscriptLikeMessage[] {
  cached.lastUsedAt = Date.now();
  cached.admittedAt ??= cached.lastUsedAt;
  if (!cached.protected && cached.lastUsedAt - cached.admittedAt >= CLAUDE_CLI_PROTECT_AFTER_MS) {
    cached.protected = true;
  }
  if (!cached.coalesced) {
    cached.coalesced = coalesceClaudeCliToolMessages(
      cached.partialTail.length > 0 ? [...cached.messages, ...cached.partialTail] : cached.messages,
    );
  }
  // FORK 2026-11-28: a shared serve hands out the cached messages themselves (READ-ONLY), so the
  // import merge's per-message memos (comparable text, role) hit on every poll instead of being
  // recomputed over freshly cloned copies.
  return shared
    ? cached.coalesced.slice()
    : cached.coalesced.map((message) => cloneTranscriptTree(message));
}

function claudeCliCacheBytes(): number {
  let bytes = 0;
  for (const entry of claudeCliTranscriptCache.values()) {
    bytes += entry.size;
  }
  return bytes;
}

/**
 * Least recently used first while over the file cap or the byte cap; never `keep` (the entry
 * being served). FORK 2026-11-29: what an evicted transcript served is released to the memos above
 * (transcript-index-release.ts), which would otherwise keep it alive.
 */
function evictClaudeCliTranscriptCache(keep?: string): void {
  // FORK 2026-12-09: a transcript nobody served for idleDemoteMs goes first (fork note above
  // CLAUDE_CLI_TRANSCRIPT_CACHE_MAX_BYTES).
  const now = Date.now();
  const { idleDemoteMs } = transcriptIndexRegistryLimits();
  let idle = 0;
  let idleBytes = 0;
  for (const [key, entry] of [...claudeCliTranscriptCache]) {
    if (key !== keep && now - entry.lastUsedAt >= idleDemoteMs) {
      claudeCliTranscriptCache.delete(key);
      claudeCliTranscriptCacheStats.evictions += 1;
      claudeCliTranscriptCacheStats.idleEvictions += 1;
      idle += 1;
      idleBytes += entry.size;
      if (entry.coalesced) {
        releaseTranscriptRows(entry.coalesced);
      }
    }
  }
  if (idle > 0) {
    const idleMin = Math.round(idleDemoteMs / 60_000);
    const idleMB = Math.round(idleBytes / (1024 * 1024));
    claudeCliLog.info(
      `claude-cli transcript cache: evicted ${idle} transcript(s) idle ${idleMin} min ` +
        `(~${idleMB} MB of file rows)`,
    );
  }
  let bytes = claudeCliCacheBytes();
  while (
    claudeCliTranscriptCache.size > CLAUDE_CLI_TRANSCRIPT_CACHE_MAX_FILES ||
    bytes > claudeCliCacheMaxBytes
  ) {
    // Unprotected entries first (never served again since they entered), most recently used
    // first, then protected ones, least recently used first: the read cache's rule
    // (session-utils.fs.ts enforceTranscriptReadCacheLimits), for the same reason.
    let oldestKey: string | undefined;
    let oldestRank = Number.POSITIVE_INFINITY;
    for (const [key, entry] of claudeCliTranscriptCache) {
      const rank = entry.protected ? 1e15 + entry.lastUsedAt : -entry.lastUsedAt;
      if (key !== keep && rank < oldestRank) {
        oldestRank = rank;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) {
      break;
    }
    const evicted = claudeCliTranscriptCache.get(oldestKey);
    claudeCliTranscriptCache.delete(oldestKey);
    claudeCliTranscriptCacheStats.evictions += 1;
    if (evicted) {
      bytes -= evicted.size;
      if (evicted.coalesced) {
        releaseTranscriptRows(evicted.coalesced);
      }
    }
  }
}

registerCache("gateway.claude-cli-transcripts", () => {
  let rows = 0;
  for (const entry of claudeCliTranscriptCache.values()) {
    rows += entry.messages.length + entry.partialTail.length;
  }
  return {
    entries: claudeCliTranscriptCache.size,
    bytes: claudeCliCacheBytes(),
    bytesBasis: "file",
    limitBytes: claudeCliCacheMaxBytes,
    limitEntries: CLAUDE_CLI_TRANSCRIPT_CACHE_MAX_FILES,
    hits: claudeCliTranscriptCacheStats.hits + claudeCliTranscriptCacheStats.tailReads,
    misses: claudeCliTranscriptCacheStats.fullReads,
    evictions: claudeCliTranscriptCacheStats.evictions,
    note:
      `${rows} parsed messages; ${claudeCliTranscriptCacheStats.resets} re-reads after a rewrite ` +
      `or a failed re-verify; ${claudeCliTranscriptCacheStats.verifies} re-verifies by probe; ` +
      `${claudeCliTranscriptCacheStats.idleEvictions} idle evictions`,
  };
});

function fullReadClaudeCliTranscript(
  filePath: string,
  stat: fs.Stats,
  cliSessionId: string,
): CachedClaudeCliTranscript | null {
  let bytes: Buffer;
  try {
    bytes = readFileByteRange(filePath, 0, stat.size);
  } catch {
    return null;
  }
  const { complete, partial } = splitCompleteLines(bytes);
  const toolNameRegistry: ToolNameRegistry = new Map();
  const messages: TranscriptLikeMessage[] = [];
  parseClaudeCliTranscriptLines(
    complete.toString("utf-8"),
    cliSessionId,
    toolNameRegistry,
    messages,
  );
  const partialTail: TranscriptLikeMessage[] = [];
  if (partial.length > 0) {
    parseClaudeCliTranscriptLines(
      partial.toString("utf-8"),
      cliSessionId,
      new Map(toolNameRegistry),
      partialTail,
    );
  }
  const now = Date.now();
  return {
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    offset: complete.length,
    messages,
    partialTail,
    toolNameRegistry,
    coalesced: null,
    lastUsedAt: now,
    verifiedAt: now,
    generation: ++claudeCliTranscriptGeneration,
    probe: claudeCliProbeFromBytes(complete),
  };
}

function appendClaudeCliTranscriptTail(
  cached: CachedClaudeCliTranscript,
  filePath: string,
  stat: fs.Stats,
  cliSessionId: string,
): boolean {
  let bytes: Buffer;
  try {
    bytes = readFileByteRange(filePath, cached.offset, stat.size);
  } catch {
    return false;
  }
  const { complete, partial } = splitCompleteLines(bytes);
  if (complete.length > 0) {
    parseClaudeCliTranscriptLines(
      complete.toString("utf-8"),
      cliSessionId,
      cached.toolNameRegistry,
      cached.messages,
    );
    cached.offset += complete.length;
    cached.probe = claudeCliProbeFromFile(filePath, cached.offset) ?? "";
  }
  cached.partialTail = [];
  if (partial.length > 0) {
    parseClaudeCliTranscriptLines(
      partial.toString("utf-8"),
      cliSessionId,
      new Map(cached.toolNameRegistry),
      cached.partialTail,
    );
  }
  cached.size = stat.size;
  cached.mtimeMs = stat.mtimeMs;
  cached.coalesced = null;
  cached.generation = ++claudeCliTranscriptGeneration;
  return true;
}

export function readClaudeCliSessionMessages(params: {
  cliSessionId: string;
  homeDir?: string;
  /**
   * FORK 2026-11-28: return the cached message objects instead of private copies. Only for a
   * caller that never writes to them (chat.history's import merge, whose downstream projection is
   * copy-on-write, as it already is for the transcript cache's shared local rows).
   */
  shared?: boolean;
}): TranscriptLikeMessage[] {
  const filePath = resolveClaudeCliSessionFilePath(params);
  if (!filePath) {
    return [];
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return [];
  }

  const cached = claudeCliTranscriptCache.get(filePath);
  if (cached) {
    const now = Date.now();
    const sameInode = cached.ino === stat.ino;
    const dueForReverify = claudeCliNeedsFullReread(cached, filePath, stat, now);
    if (
      sameInode &&
      !dueForReverify &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs
    ) {
      claudeCliTranscriptCacheStats.hits += 1;
      // The sliced prewarm grows entries in place; the cap is checked where they are served.
      evictClaudeCliTranscriptCache(filePath);
      return serveCachedClaudeCliTranscript(cached, params.shared === true);
    }
    const appendOnly =
      sameInode &&
      !dueForReverify &&
      stat.size >= cached.offset &&
      stat.mtimeMs >= cached.mtimeMs &&
      byteBeforeIsNewline(filePath, cached.offset);
    if (appendOnly && appendClaudeCliTranscriptTail(cached, filePath, stat, params.cliSessionId)) {
      claudeCliTranscriptCacheStats.tailReads += 1;
      evictClaudeCliTranscriptCache(filePath);
      return serveCachedClaudeCliTranscript(cached, params.shared === true);
    }
    claudeCliTranscriptCacheStats.resets += 1;
    claudeCliTranscriptCache.delete(filePath);
  }

  const fresh = fullReadClaudeCliTranscript(filePath, stat, params.cliSessionId);
  if (!fresh) {
    return [];
  }
  if (cached) {
    fresh.admittedAt = cached.admittedAt;
    fresh.protected = cached.protected;
  }
  claudeCliTranscriptCacheStats.fullReads += 1;
  claudeCliTranscriptCache.set(filePath, fresh);
  evictClaudeCliTranscriptCache(filePath);
  return serveCachedClaudeCliTranscript(fresh, params.shared === true);
}

// ── FORK 2026-11-28: the expensive reads above, in slices ─────────────────────────────────────
//
// A full read (no cache entry, a new inode, a shrink, or the 15-minute re-verify) parsed the whole
// transcript in one synchronous block on chat.history's thread: Claude Code transcripts on the Pi
// reach 50 to 128 MB, so one read was several seconds, and every cached transcript came due for
// re-verify every 15 minutes. `prewarmClaudeCliSessionTranscript` does that same read, or a long
// tail, before the synchronous call, in ~1 MiB slices cut after a newline with a pause between
// them, and installs the result where the synchronous read finds it. The lines, their order and the
// tool-name registry they share are those of the one-piece read, so what is served is unchanged.

export const CLAUDE_CLI_PREWARM_MIN_BYTES = 2 * 1024 * 1024;
export const CLAUDE_CLI_PREWARM_SLICE_BYTES = 1024 * 1024;
const claudeCliPrewarms = new Map<string, Promise<void>>();

type PrewarmOptions = {
  minBytes?: number;
  sliceBytes?: number;
  pause?: () => Promise<void>;
  runSlice?: <T>(fn: () => T) => T;
};

/** Parse [start, end) of `filePath` into `into`, slice by slice; returns the committed offset. */
async function parseRangeInSlices(params: {
  filePath: string;
  start: number;
  end: number;
  cliSessionId: string;
  toolNameRegistry: ToolNameRegistry;
  into: TranscriptLikeMessage[];
  opts: PrewarmOptions;
}): Promise<{ offset: number; partial: Buffer }> {
  const slice = Math.max(1, params.opts.sliceBytes ?? CLAUDE_CLI_PREWARM_SLICE_BYTES);
  const pause = params.opts.pause ?? (() => new Promise<void>((r) => setImmediate(r)));
  const runSlice = params.opts.runSlice ?? (<T>(fn: () => T): T => fn());
  let offset = params.start;
  let want = slice;
  for (;;) {
    const end = Math.min(params.end, offset + want);
    const chunk = readFileByteRange(params.filePath, offset, end);
    const { complete, partial } = splitCompleteLines(chunk);
    if (end >= params.end) {
      runSlice(() =>
        parseClaudeCliTranscriptLines(
          complete.toString("utf-8"),
          params.cliSessionId,
          params.toolNameRegistry,
          params.into,
        ),
      );
      return { offset: offset + complete.length, partial };
    }
    if (complete.length === 0) {
      want *= 2; // one line longer than the slice: read it whole
      continue;
    }
    runSlice(() =>
      parseClaudeCliTranscriptLines(
        complete.toString("utf-8"),
        params.cliSessionId,
        params.toolNameRegistry,
        params.into,
      ),
    );
    offset += complete.length;
    want = slice;
    await pause();
  }
}

async function prewarmClaudeCliTranscriptFile(
  filePath: string,
  stat: fs.Stats,
  cliSessionId: string,
  opts: PrewarmOptions,
): Promise<void> {
  const cached = claudeCliTranscriptCache.get(filePath);
  const minBytes = opts.minBytes ?? CLAUDE_CLI_PREWARM_MIN_BYTES;
  let mode: "full" | "tail" | "none" = "full";
  if (cached) {
    const sameInode = cached.ino === stat.ino;
    const dueForReverify = claudeCliNeedsFullReread(cached, filePath, stat, Date.now());
    if (
      sameInode &&
      !dueForReverify &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs
    ) {
      mode = "none";
    } else if (
      sameInode &&
      !dueForReverify &&
      stat.size >= cached.offset &&
      stat.mtimeMs >= cached.mtimeMs &&
      byteBeforeIsNewline(filePath, cached.offset)
    ) {
      mode = stat.size - cached.offset >= minBytes ? "tail" : "none";
    }
  }
  if (mode === "none" || (mode === "full" && stat.size < minBytes)) {
    return;
  }
  const snapshot = cached
    ? {
        offset: cached.offset,
        size: cached.size,
        mtimeMs: cached.mtimeMs,
        generation: cached.generation,
      }
    : undefined;
  const sameAsSnapshot = (entry: CachedClaudeCliTranscript | undefined): boolean =>
    snapshot === undefined
      ? entry === undefined
      : entry !== undefined &&
        entry === cached &&
        entry.offset === snapshot.offset &&
        entry.size === snapshot.size &&
        entry.mtimeMs === snapshot.mtimeMs &&
        entry.generation === snapshot.generation;
  try {
    if (mode === "full") {
      const toolNameRegistry: ToolNameRegistry = new Map();
      const messages: TranscriptLikeMessage[] = [];
      const { offset, partial } = await parseRangeInSlices({
        filePath,
        start: 0,
        end: stat.size,
        cliSessionId,
        toolNameRegistry,
        into: messages,
        opts,
      });
      const partialTail: TranscriptLikeMessage[] = [];
      if (partial.length > 0) {
        parseClaudeCliTranscriptLines(
          partial.toString("utf-8"),
          cliSessionId,
          new Map(toolNameRegistry),
          partialTail,
        );
      }
      if (!sameAsSnapshot(claudeCliTranscriptCache.get(filePath))) {
        return; // a synchronous read got there first; its entry stands
      }
      const now = Date.now();
      claudeCliTranscriptCacheStats.fullReads += 1;
      if (cached) {
        claudeCliTranscriptCacheStats.resets += 1;
      }
      claudeCliTranscriptCache.set(filePath, {
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        offset,
        messages,
        partialTail,
        toolNameRegistry,
        coalesced: null,
        lastUsedAt: now,
        verifiedAt: now,
        generation: ++claudeCliTranscriptGeneration,
        probe: claudeCliProbeFromFile(filePath, offset) ?? "",
      });
      evictClaudeCliTranscriptCache(filePath);
      return;
    }
    if (!cached) {
      return;
    }
    // A long tail: parse it onto copies, then swap them in if nothing moved meanwhile.
    const messages = cached.messages.slice();
    const toolNameRegistry: ToolNameRegistry = new Map(cached.toolNameRegistry);
    const { offset, partial } = await parseRangeInSlices({
      filePath,
      start: cached.offset,
      end: stat.size,
      cliSessionId,
      toolNameRegistry,
      into: messages,
      opts,
    });
    const partialTail: TranscriptLikeMessage[] = [];
    if (partial.length > 0) {
      parseClaudeCliTranscriptLines(
        partial.toString("utf-8"),
        cliSessionId,
        new Map(toolNameRegistry),
        partialTail,
      );
    }
    if (!sameAsSnapshot(claudeCliTranscriptCache.get(filePath))) {
      return;
    }
    claudeCliTranscriptCacheStats.tailReads += 1;
    cached.messages = messages;
    cached.toolNameRegistry = toolNameRegistry;
    cached.partialTail = partialTail;
    cached.offset = offset;
    cached.probe = claudeCliProbeFromFile(filePath, offset) ?? "";
    cached.size = stat.size;
    cached.mtimeMs = stat.mtimeMs;
    cached.coalesced = null;
    cached.generation = ++claudeCliTranscriptGeneration;
  } catch {
    // Unreadable mid-way: the synchronous read meets the same error and answers as before.
  }
}

/**
 * Before a synchronous `readClaudeCliSessionMessages` of the same session: do its full read or long
 * tail now, in slices (see above). Small files, cache hits and short tails are left to it. One
 * prewarm per file at a time; never throws.
 */
export async function prewarmClaudeCliSessionTranscript(
  params: { cliSessionId: string; homeDir?: string },
  opts: PrewarmOptions = {},
): Promise<void> {
  const filePath = resolveClaudeCliSessionFilePath(params);
  if (!filePath) {
    return;
  }
  const running = claudeCliPrewarms.get(filePath);
  if (running) {
    return await running;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return;
  }
  const work = prewarmClaudeCliTranscriptFile(filePath, stat, params.cliSessionId, opts);
  claudeCliPrewarms.set(filePath, work);
  try {
    await work;
  } finally {
    claudeCliPrewarms.delete(filePath);
  }
}

/**
 * FORK 2026-11-28 — what `readClaudeCliSessionMessages` would serve right now, as a token, when it
 * would serve it from the cache unchanged (a hit); undefined when that call would read the file.
 * Equal tokens mean the same messages: the generation changes on every read that changes them.
 */
export function peekClaudeCliTranscriptVersion(params: {
  cliSessionId: string;
  homeDir?: string;
}): string | undefined {
  const filePath = resolveClaudeCliSessionFilePath(params);
  if (!filePath) {
    return "none";
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return "none";
  }
  const cached = claudeCliTranscriptCache.get(filePath);
  if (
    !cached ||
    cached.ino !== stat.ino ||
    cached.size !== stat.size ||
    cached.mtimeMs !== stat.mtimeMs ||
    Date.now() - cached.verifiedAt >= CLAUDE_CLI_TRANSCRIPT_REVERIFY_MS
  ) {
    return undefined;
  }
  return `${filePath}#${cached.generation}`;
}

// ── FORK 2026-10-21: one byte range of a transcript (the ask-session card) ───────────────────
//
// The ask-session skill wakes a past Claude Code session IN PLACE, so the wake's whole exchange is
// the bytes it appended to that session's transcript. `sessions.py ask` prints the range
// (`[ask-session] {"transcript":{"fromByte","toByte"}}`), and the Tinker UI's purple ask card
// lazy-loads it through `askSession.slice` to show the woken session's thinking and tool calls.
// The parse is the one chat.history uses (same entry filter, same tool-call/result coalescing), so
// the card shows the blocks the main feed would. Only the session id is taken from the client: the
// file is found under ~/.claude/projects by `resolveClaudeCliSessionFilePath`, never by a path.

/** The most a slice reads. A wake is one question; a range larger than this is cut, not refused. */
export const CLAUDE_CLI_SLICE_MAX_BYTES = 4 * 1024 * 1024;

/** A Claude Code session id as it appears in a transcript file name (no path separators, no dots). */
export function isClaudeCliSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
}

export type ClaudeCliTranscriptSlice = {
  messages: TranscriptLikeMessage[];
  fromByte: number;
  toByte: number;
  /** The range ran past CLAUDE_CLI_SLICE_MAX_BYTES and was cut at the last whole line before it. */
  truncated: boolean;
  /** The file's size when read; a range past it is clamped. */
  size: number;
};

export function readClaudeCliTranscriptSlice(params: {
  cliSessionId: string;
  fromByte: number;
  toByte?: number;
  homeDir?: string;
  maxBytes?: number;
}): ClaudeCliTranscriptSlice | null {
  if (!isClaudeCliSessionId(params.cliSessionId)) {
    return null;
  }
  const filePath = resolveClaudeCliSessionFilePath(params);
  if (!filePath) {
    return null;
  }
  let size: number;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    return null;
  }
  const maxBytes = params.maxBytes ?? CLAUDE_CLI_SLICE_MAX_BYTES;
  let start = Math.min(Math.max(0, Math.floor(params.fromByte) || 0), size);
  const wanted =
    typeof params.toByte === "number" && Number.isFinite(params.toByte)
      ? Math.min(Math.max(start, Math.floor(params.toByte)), size)
      : size;
  const end = Math.min(wanted, start + maxBytes);
  const truncated = end < wanted;
  let chunk: Buffer;
  try {
    chunk = readFileByteRange(filePath, start, end);
  } catch {
    return null;
  }
  // A start inside a line (the file was rewritten, or the range is wrong) skips that line's rest.
  if (start > 0 && !byteBeforeIsNewline(filePath, start)) {
    const nl = chunk.indexOf(NEWLINE_BYTE);
    start += nl < 0 ? chunk.length : nl + 1;
    chunk = nl < 0 ? chunk.subarray(chunk.length) : chunk.subarray(nl + 1);
  }
  // A cut range ends on the last whole line; an uncut one may end on a line still being written.
  const text = (truncated ? splitCompleteLines(chunk).complete : chunk).toString("utf8");
  const messages: TranscriptLikeMessage[] = [];
  parseClaudeCliTranscriptLines(text, params.cliSessionId, new Map(), messages);
  return {
    messages: coalesceClaudeCliToolMessages(messages),
    fromByte: start,
    toByte: end,
    truncated,
    size,
  };
}

/** Test seam for the transcript cache (never used by production code paths). */
export const __claudeCliTranscriptCacheTesting = {
  reset(): void {
    claudeCliTranscriptCache.clear();
    claudeCliPrewarms.clear();
    claudeCliTranscriptCacheStats.hits = 0;
    claudeCliTranscriptCacheStats.tailReads = 0;
    claudeCliTranscriptCacheStats.fullReads = 0;
    claudeCliTranscriptCacheStats.resets = 0;
    claudeCliTranscriptCacheStats.verifies = 0;
    claudeCliTranscriptCacheStats.idleEvictions = 0;
  },
  stats(): {
    hits: number;
    tailReads: number;
    fullReads: number;
    resets: number;
    verifies: number;
    idleEvictions: number;
  } {
    return { ...claudeCliTranscriptCacheStats };
  },
  size(): number {
    return claudeCliTranscriptCache.size;
  },
  /** Force the periodic re-verify on the next read of `filePath` (simulates the 15-minute clock). */
  expireVerification(filePath: string): boolean {
    const cached = claudeCliTranscriptCache.get(filePath);
    if (!cached) {
      return false;
    }
    cached.verifiedAt = 0;
    return true;
  },
};

type ClaudeCliCompactBoundaryEntry = {
  type: "system";
  subtype?: unknown;
  content?: unknown;
  timestamp?: unknown;
  compactMetadata?: {
    trigger?: unknown;
    preTokens?: unknown;
  };
};

type ClaudeCliSummaryEntry = {
  type: "summary";
  summary?: unknown;
  leafUuid?: unknown;
  timestamp?: unknown;
};

export type ClaudeCliFallbackSeed = {
  summaryText?: string;
  recentTurns: TranscriptLikeMessage[];
};

function isCompactBoundary(entry: ClaudeCliProjectEntry): boolean {
  if (entry.type !== "system") {
    return false;
  }
  const subtype = (entry as ClaudeCliCompactBoundaryEntry).subtype;
  return typeof subtype === "string" && subtype === "compact_boundary";
}

function extractCompactBoundaryFallbackText(entry: ClaudeCliProjectEntry): string | undefined {
  const content = (entry as ClaudeCliCompactBoundaryEntry).content;
  return typeof content === "string" && content.trim() ? content.trim() : undefined;
}

function extractSummaryText(entry: ClaudeCliProjectEntry): string | undefined {
  if (entry.type !== "summary") {
    return undefined;
  }
  const summary = (entry as ClaudeCliSummaryEntry).summary;
  return typeof summary === "string" && summary.trim() ? summary.trim() : undefined;
}

export function readClaudeCliFallbackSeed(params: {
  cliSessionId: string;
  homeDir?: string;
}): ClaudeCliFallbackSeed | undefined {
  const filePath = resolveClaudeCliSessionFilePath(params);
  if (!filePath) {
    return undefined;
  }

  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf-8");
  } catch {
    return undefined;
  }

  let pendingSummary: string | undefined;
  let lastSummary: string | undefined;
  let lastBoundaryFallback: string | undefined;
  let windowedTurns: TranscriptLikeMessage[] = [];
  const toolNameRegistry: ToolNameRegistry = new Map();

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    let parsed: ClaudeCliProjectEntry;
    try {
      parsed = JSON.parse(line) as ClaudeCliProjectEntry;
    } catch {
      continue;
    }

    const explicitSummary = extractSummaryText(parsed);
    if (explicitSummary) {
      pendingSummary = explicitSummary;
      continue;
    }

    if (isCompactBoundary(parsed)) {
      lastSummary = pendingSummary;
      pendingSummary = undefined;
      lastBoundaryFallback = extractCompactBoundaryFallbackText(parsed) ?? lastBoundaryFallback;
      windowedTurns = [];
      toolNameRegistry.clear();
      continue;
    }

    const message = parseClaudeCliHistoryEntry(parsed, params.cliSessionId, toolNameRegistry);
    if (message) {
      windowedTurns.push(message);
    }
  }

  const recentTurns = coalesceClaudeCliToolMessages(windowedTurns);
  const resolvedSummaryText = lastSummary ?? pendingSummary ?? lastBoundaryFallback;
  if (!resolvedSummaryText && recentTurns.length === 0) {
    return undefined;
  }
  return {
    ...(resolvedSummaryText ? { summaryText: resolvedSummaryText } : {}),
    recentTurns,
  };
}
