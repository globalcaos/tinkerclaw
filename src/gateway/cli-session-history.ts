import type { SessionEntry } from "../config/sessions.js";
import { registerCache } from "../infra/cache-accounting.js";
import { logWarn } from "../logger.js";
import {
  CHAT_ROW_CONTRACT_RE,
  withoutLeadingPromptBlocks,
} from "../shared/appended-prompt-blocks.js";
import {
  type ClaudeCliFallbackSeed,
  peekClaudeCliTranscriptVersion,
  readClaudeCliFallbackSeed,
  readClaudeCliSessionMessages,
  resolveClaudeCliBindingSessionId,
  resolveClaudeCliSessionFilePath,
} from "./cli-session-history.claude.js";
import {
  hasCoveringAssistantTimestamp,
  hasValueWithin,
  isOtherModelAnswer,
  mergeImportedChatHistoryMessages,
  resolveEarliestLocalTimestamp,
} from "./cli-session-history.merge.js";
import { resolveTinkerBridgeCliSessionIdForOpenclawSession } from "./tinker-bridge-session-map.js";
import { holdsReleasedRow, onTranscriptRowsReleased } from "./transcript-index-release.js";

/**
 * FORK 2026-05-21, SUPERSEDED 2026-08-05: tinker-bridge's provider id ("claude-code")
 * is a distinct launching path that still wraps the same claude-cli engine and writes
 * to the same `~/.claude/projects/<cwd>/<sessionId>.jsonl` transcript layout. That fact
 * used to be encoded here as a PROVIDER GATE — the import ran only when the session's
 * currently-resolved provider was "claude-cli" or "claude-code".
 *
 * The gate was a defect. `provider` comes from `resolveSessionModelRef(...)`, which
 * honours the tab's MODEL-PICKER override. Switching a tab to grok/qwen flipped
 * `providerOverride`, the gate short-circuited, and hundreds of already-rendered
 * messages disappeared on the next reconcile; switching the picker back resurrected
 * them. Chat history is not allowed to be a function of the model picker — a config
 * toggle must never look like a deletion. What decides now is PROVENANCE: see
 * resolveClaudeCliProvenanceSessionIds below.
 */

export {
  mergeImportedChatHistoryMessages,
  resolveEarliestLocalTimestamp,
  readClaudeCliFallbackSeed,
  readClaudeCliSessionMessages,
  resolveClaudeCliBindingSessionId,
  resolveClaudeCliSessionFilePath,
};
export type { ClaudeCliFallbackSeed };

// FORK 2026-06-25 (Mechanism A — deterministic answer/thinking split for tinker-bridge turns):
// the tinker-bridge persists each turn as ONE coalesced assistant text blob (it cannot emit native
// tool_use blocks without triggering pi-agent-core re-execution — stream.ts:502-511), while the
// cc-bridge claude-cli transcript stores the SAME turn in NATIVE per-step form (text segment,
// tool_use, tool_result, …, answer) — exactly the multi-message shape the UI run-grouping
// (narrationIndices) needs to fold pre-tool working-notes into Reasoning and show only the
// post-last-tool text as the answer. The merge normally KEEPS the local coalesced blob and
// suppresses the import's segments, so the answer renders as one long block. The fix: BEFORE
// merging, drop the local coalesced assistant blobs that an import assistant COVERS (same ~5-min
// slot) so the import's segmented assistants win. Conservative: user prompts and any turn the import
// does NOT cover are kept from local (nothing lost); only the assistant-TEXT source changes for
// covered turns. No re-execution, no read-side slicing, no persistence change.
const IMPORT_ASSISTANT_SLOT_COVER_MS = 5 * 60 * 1000;

// FORK 2026-08-26 — IMPORT FLOOD SAFETY VALVE (mirrors the layer-1 safety valve in
// cli-session-history.merge.ts). This file already argues twice that a config toggle must never
// look like a deletion; the same principle says a tool loop must never look like a corruption.
// A cc-bridge tool loop appends one JSONL entry per step, so a single long run can mint hundreds
// of importable messages in minutes (observed live: 457 imports against 46 local messages), and
// merging them all is what drove chat.history serves to 18.5-41.5 s — past the client timeout,
// which renders as "my chat is gone". When the import payload exceeds this many times the local
// message count, the payload is TRUNCATED to that many records and the merge proceeds normally.
//
// FORK 2026-08-27 — the valve now BOUNDS the flood instead of deleting it. The first cut returned
// `params.localMessages` outright, and that was the wrong action for a file whose whole argument is
// that a size problem must never be answered with a deletion:
//   * the newest imports are the ones a turn IN FLIGHT is currently emitting, and a turn that a
//     gateway restart interrupted may have its only surviving text there — the coalesced local
//     record for an interrupted turn is never written. Dropping the whole payload hides exactly
//     the tail the user is waiting on. (2026-08-27 07:31 restart interrupted several live turns.)
//   * returning early also skipped dropImportCoveredLocalAssistants and the merge, so every
//     tripping tab silently lost per-step thinking/toolcall segmentation on reload.
// Truncating to the newest `ratio * localCount` records keeps the cost bound that motivated the
// valve (the debris is ancient, the value is recent) while leaving the tail — and the merge —
// intact. Measured on the live store, this drops ~70% of the work tab's payload (632 -> 189).
//
// FORK 2026-10-03: some tabs still showed erased history — OFF unless
// OPENCLAW_IMPORT_FLOOD_MAX_RATIO sets a ratio. Its unit was wrong for the tabs it guarded: a
// Claude-backed tab's local store holds little more than its prompts, so "3x the local rows" kept
// each tab's newest steps and hid the answers of every older turn — 9 open tabs tripped it between
// 2026-10-02 19:00 and 2026-10-03 07:00 (592 rows cut to 99, 577 to 63, 288 to 33). And the cost
// it bounded is gone: since the 2026-09-23 rehaul a reply is a `limit` window, and replayed offline
// on those tabs' live stores the whole merge took 24-341 ms, LESS than the truncating one (45-623
// ms). The 18.5-41.5 s serves were never the merge of 457 rows.

// The ratio when one is configured; null = no valve. Read per call — the gateway is long-lived and
// this must be changeable with a restart, not a rebuild. Invalid / non-positive values = no valve.
function resolveImportFloodMaxRatio(): number | null {
  const raw = process.env.OPENCLAW_IMPORT_FLOOD_MAX_RATIO;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

/**
 * Keep the newest `budget` imported records across every candidate transcript, preserving each
 * transcript's own ordering. Selection is by TIMESTAMP across the combined set (not per-list
 * proportion) because the lists are different claude-cli spawns of the same tab and only a real
 * clock orders them against each other. Records carrying no usable timestamp sort oldest, so a
 * malformed record is dropped before a good one — but they are still kept when the budget allows.
 */
function truncateImportsToNewest(allImports: unknown[][], budget: number): unknown[][] {
  if (budget <= 0) {
    return allImports.map(() => []);
  }
  const flat: { list: number; index: number; ts: number }[] = [];
  for (let list = 0; list < allImports.length; list++) {
    const messages = allImports[list];
    for (let index = 0; index < messages.length; index++) {
      flat.push({
        list,
        index,
        ts: cliMsgTimestamp(messages[index]) ?? Number.NEGATIVE_INFINITY,
      });
    }
  }
  if (flat.length <= budget) {
    return allImports;
  }
  // Newest first, ties broken by original position so the order is total and stable.
  flat.sort((a, b) => b.ts - a.ts || b.list - a.list || b.index - a.index);
  const keep = new Set<string>();
  for (let i = 0; i < budget; i++) {
    keep.add(`${flat[i].list}:${flat[i].index}`);
  }
  return allImports.map((messages, list) =>
    messages.filter((_message, index) => keep.has(`${list}:${index}`)),
  );
}

function cliMsgRole(m: unknown): string | undefined {
  const r = (m as { role?: unknown } | null)?.role;
  return typeof r === "string" ? r : undefined;
}
function cliMsgTimestamp(m: unknown): number | undefined {
  const t = (m as { timestamp?: unknown } | null)?.timestamp;
  if (typeof t === "number" && Number.isFinite(t)) return t;
  if (typeof t === "string") {
    const p = Date.parse(t);
    return Number.isFinite(p) ? p : undefined;
  }
  return undefined;
}
function cliMsgHasText(m: unknown): boolean {
  const c = (m as { content?: unknown } | null)?.content;
  if (typeof c === "string") return c.trim().length > 0;
  if (Array.isArray(c)) {
    return c.some(
      (b) =>
        b != null &&
        typeof b === "object" &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string" &&
        (b as { text: string }).text.trim().length > 0,
    );
  }
  return false;
}

type ImportAnswer = { t: number; message: unknown };

/** A joined copy is stored at the end of its turn; its segments were written up to this much earlier. */
const IMPORT_PIECE_LOOKBACK_MS = 30 * 60 * 1000;
/** Shorter texts ("Done.") occur inside unrelated answers and prove nothing. */
const IMPORT_PIECE_MIN_CHARS = 40;

function cliMsgPlainText(m: unknown): string {
  const content = (m as { content?: unknown } | null)?.content;
  const raw =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((b: { type?: unknown; text?: unknown } | null) =>
              b?.type === "text" && typeof b.text === "string" ? b.text : "",
            )
            .join("\n")
        : "";
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * Does the import hold a piece of this local answer, written shortly before it was stored?
 * FORK 2026-12-23 (bug-log `short-answer-twice`): short pieces prove it, too, when they are the whole answer one after the other.
 */
function importHoldsPieceOf(
  local: unknown,
  t: number,
  importAnswers: readonly ImportAnswer[],
): boolean {
  const whole = cliMsgPlainText(local);
  const near = importAnswers
    .filter(
      (answer) =>
        answer.t >= t - IMPORT_PIECE_LOOKBACK_MS && answer.t <= t + IMPORT_ASSISTANT_SLOT_COVER_MS,
    )
    .map((answer) => cliMsgPlainText(answer.message));
  return near.some((piece, at) => {
    if (piece.length >= IMPORT_PIECE_MIN_CHARS) {
      return whole.includes(piece);
    }
    let said = piece;
    for (let next = at + 1; next < near.length && whole.startsWith(`${said} `); next += 1) {
      said += ` ${near[next]}`;
    }
    return said !== piece && said === whole;
  });
}

/**
 * Drop local coalesced assistant-TEXT blobs that an imported assistant message covers (within
 * IMPORT_ASSISTANT_SLOT_COVER_MS) so the import's native per-step segments win the subsequent merge.
 * Conservative: keeps user/tool/empty messages, keeps assistants with no resolvable timestamp, keeps
 * another model's answers (isOtherModelAnswer: no import re-provides a GPT or Grok turn), and keeps
 * any local assistant the import does NOT cover (never loses a turn the import lacks).
 *
 * FORK 2026-12-04: coverage is one TURN, not one five-minute clock. A later user prompt starts a new
 * turn, so an import on the other side of that prompt is not a re-providing of the earlier answer.
 * The joined copy can be stored minutes after its last segment, next to the following turn, so across
 * a prompt the proof is the text: it goes only when the import holds a piece of it.
 */
export function dropImportCoveredLocalAssistants(
  localMessages: unknown[],
  importAssistantTimestamps: number[],
  /**
   * FORK 2026-08-27 — oldest timestamp still present in the import payload we will actually merge.
   * A local assistant OLDER than this is never dropped.
   *
   * Coverage is a symmetric ±5-minute window, so once the flood valve truncates the payload to its
   * newest records a survivor belonging to a LATER turn can still "cover" a local answer whose own
   * re-providing segments were truncated away — deleting an answer that then appears in neither
   * store's output. The rule that closes it: a local answer at t >= floor always has its own newest
   * segment among the survivors, and one older than the floor never does. Optional so the two
   * non-truncating callers keep the historical behaviour unchanged.
   *
   * Reproduced before fixing (A/B, same fixture): with truncation effectively disabled
   * (OPENCLAW_IMPORT_FLOOD_MAX_RATIO=100) the answer is served; at the shipped ratio of 3 it is not.
   */
  coveredFloorTs?: number,
  /** FORK 2026-12-04 — the import's answers, the proof needed to cover across a user prompt. */
  importAnswers: readonly ImportAnswer[] = [],
): unknown[] {
  if (importAssistantTimestamps.length === 0) {
    return localMessages;
  }
  // FORK 2026-11-28: a binary search over the sorted timestamps (same answer as the scan).
  const sortedImportTs = importAssistantTimestamps.toSorted((a, b) => a - b);
  const sortedUserTs = localMessages
    .flatMap((m) => {
      const userTs = cliMsgRole(m) === "user" ? cliMsgTimestamp(m) : undefined;
      return userTs === undefined ? [] : [userTs];
    })
    .toSorted((a, b) => a - b);
  return localMessages.filter((m) => {
    if (cliMsgRole(m) !== "assistant" || !cliMsgHasText(m) || isOtherModelAnswer(m)) {
      return true;
    }
    const t = cliMsgTimestamp(m);
    if (t === undefined) {
      return true;
    }
    if (coveredFloorTs !== undefined && t < coveredFloorTs) {
      return true;
    }
    if (!hasValueWithin(sortedImportTs, t, IMPORT_ASSISTANT_SLOT_COVER_MS)) {
      return true;
    }
    return (
      !hasCoveringAssistantTimestamp(
        sortedImportTs,
        sortedUserTs,
        t,
        IMPORT_ASSISTANT_SLOT_COVER_MS,
      ) && !importHoldsPieceOf(m, t, importAnswers)
    );
  });
}

/**
 * PROVENANCE — the honest answer to "does this OpenClaw session actually have a
 * claude-cli transcript behind it?". Two recorded sources, both written by whatever
 * really SERVED the session, neither of them derived from the model picker:
 *
 *  1. `entry.cliSessionBindings["claude-cli"].sessionId` (plus the legacy
 *     `cliSessionIds["claude-cli"]` / `claudeCliSessionId` fields) — persisted into
 *     sessions.json by the claude-cli launch path.
 *  2. `~/.openclaw/tinker-bridge/session-map.json`, keyed by this OpenClaw sessionId —
 *     tinker-bridge does not feed back into session-store, so for bridge-served tabs
 *     that map is the only record there is.
 *
 * FORK 2026-05-21a: chain BOTH. A sessionKey can be served across multiple claude-cli
 * sessions over time (every tinker-bridge respawn mints a new sessionId), and any one
 * of them may carry context the user expects to keep seeing. Returning the first match
 * alone made hard-refresh show either the current spawn OR the prior spawn, but never
 * both. We collect every distinct candidate and let the merge sort them into one
 * timeline.
 *
 * Only the NEWEST map id is imported, on purpose (measured 2026-12-04: one open tab had 152 spawns,
 * 1.35 GB of transcripts). An older spawn's answer lives in the local store; the turn boundary in
 * coversAssistantSlot is what keeps the newest spawn from hiding it.
 *
 * What REVOKES provenance is a reset, not a model switch: session-reset-service nulls
 * cliSessionBindings / cliSessionIds / claudeCliSessionId and mints a fresh OpenClaw
 * sessionId (so the session-map lookup misses too). That is why "/clear means cleared"
 * still holds now that the provider gate is gone.
 */
export function resolveClaudeCliProvenanceSessionIds(params: {
  entry: SessionEntry | undefined;
  homeDir?: string;
}): string[] {
  const cliSessionIds: string[] = [];
  const seen = new Set<string>();
  const bindingSessionId = resolveClaudeCliBindingSessionId(params.entry);
  if (bindingSessionId) {
    cliSessionIds.push(bindingSessionId);
    seen.add(bindingSessionId);
  }
  const mapSessionId = resolveTinkerBridgeCliSessionIdForOpenclawSession({
    openclawSessionId: params.entry?.sessionId,
    homeDir: params.homeDir,
  });
  if (mapSessionId && !seen.has(mapSessionId)) {
    cliSessionIds.push(mapSessionId);
    seen.add(mapSessionId);
  }
  return cliSessionIds;
}

/**
 * FORK 2026-10-05 — the claude-cli copy of a prompt, without the chat-row contract the bridge
 * appended before forwarding it (src/shared/appended-prompt-blocks.ts). The owner never typed it,
 * yet an imported prompt showed it under his words (45 served import prompts on 2026-10-05). Cut
 * on the history path only: the parser also seeds the fallback model, which keeps the text whole.
 * Copy-on-write; rows that carry no contract come back as the same objects.
 *
 * FORK 2026-12-23 (bug-log `chat-history-costs-whole-chat`): and a row that carries one comes back as
 * the same cut row at every read. A new copy per merge lost what the merge and the projection
 * remember about a row, so every read worked those out again for every imported prompt.
 */
export function withoutChatRowContract(rows: unknown[]): unknown[] {
  let changed = false;
  const out = rows.map((row) => {
    if (!row || typeof row !== "object" || (row as { role?: unknown }).role !== "user") {
      return row;
    }
    let cut = rowsWithoutContract.get(row);
    if (cut === undefined) {
      cut = rowWithoutChatRowContract(row as Record<string, unknown>);
      rowsWithoutContract.set(row, cut);
    }
    changed ||= cut !== row;
    return cut;
  });
  return changed ? out : rows;
}

/** Each imported user row → itself without the contract (the row itself when it carries none). */
const rowsWithoutContract = new WeakMap<object, object>();

function rowWithoutChatRowContract(rec: Record<string, unknown>): Record<string, unknown> {
  // FORK 2026-10-10 — and without the blocks the bridge puts in FRONT (`<turn_context>`, the
  // reverted Fractal result): appended-prompt-blocks.ts LEADING_PROMPT_BLOCKS.
  const cut = (text: string): string => {
    const m = CHAT_ROW_CONTRACT_RE.exec(text);
    return withoutLeadingPromptBlocks(m ? text.slice(0, m.index) : text);
  };
  if (typeof rec.content === "string") {
    const next = cut(rec.content);
    return next === rec.content ? rec : { ...rec, content: next };
  }
  if (!Array.isArray(rec.content)) {
    return rec;
  }
  let blockChanged = false;
  const content = rec.content.map((b) => {
    const block = b && typeof b === "object" ? (b as Record<string, unknown>) : null;
    if (!block || block.type !== "text" || typeof block.text !== "string") {
      return b;
    }
    const next = cut(block.text);
    if (next === block.text) {
      return b;
    }
    blockChanged = true;
    return { ...block, text: next };
  });
  return blockChanged ? { ...rec, content } : rec;
}

// FORK 2026-11-28 — the last merges, reused while nothing they were computed from has changed.
// Every open tab polls chat.history, and each poll re-ran the import merge (quadratic in the rows,
// 1.1 s of every 30 s of the Pi's main thread on 2026-11-28) over the same local rows and the same
// claude-cli messages. A merge is a pure function of: the local rows (compared by identity, so an
// unchanged transcript's cached rows match and any re-read does not), what each claude-cli
// transcript would serve (peekClaudeCliTranscriptVersion: a token that changes with every read
// that changes it, undefined when the next read would touch the file), the two whole-store
// numbers, and the flood-valve ratio. A hit hands back a copy of the same rows the miss returned;
// the rows themselves are shared, as the local rows already are (chat.history's projection is
// copy-on-write). Bounded: 20 sessions (about the open tabs), and per session only the variants of
// the current versions.
type AugmentMemoEntry = {
  local: readonly unknown[];
  versions: readonly string[];
  floodValveLocalCount: number | undefined;
  wholeStoreEarliestLocalTs: number | undefined;
  floodRatio: number | null;
  /** null = the merge returned the caller's own local array unchanged. */
  result: readonly unknown[] | null;
};
const AUGMENT_MEMO_MAX_KEYS = 20;
const AUGMENT_MEMO_MAX_VARIANTS = 3;
const augmentMemo = new Map<string, AugmentMemoEntry[]>();

// FORK 2026-11-29: a variant holding rows a transcript cache let go of can never hit again (the
// next read hands out new objects) and would keep that transcript alive (transcript-index-release).
onTranscriptRowsReleased((released) => {
  for (const [key, variants] of augmentMemo) {
    const kept = variants.filter(
      (entry) =>
        !holdsReleasedRow(entry.local, released) &&
        !(entry.result !== null && holdsReleasedRow(entry.result, released)),
    );
    if (kept.length === 0) {
      augmentMemo.delete(key);
    } else if (kept.length !== variants.length) {
      augmentMemo.set(key, kept);
    }
  }
});

registerCache("gateway.chat-history-merge-memo", () => {
  let variants = 0;
  let rows = 0;
  for (const list of augmentMemo.values()) {
    variants += list.length;
    for (const entry of list) {
      rows += entry.local.length + (entry.result?.length ?? 0);
    }
  }
  return {
    entries: augmentMemo.size,
    bytes: rows * 8,
    bytesBasis: "estimate",
    limitBytes: null,
    limitEntries: AUGMENT_MEMO_MAX_KEYS,
    note: `${variants} variants, ${rows} row references (the rows belong to the transcript caches)`,
  };
});

/** Test seam: drop the memo (never used by production code paths). */
export function __resetCliHistoryMergeMemoForTest(): void {
  augmentMemo.clear();
}

function sameRows(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Whether memoised local rows come from the same read as `current` (the rows of this call): one of
 * their ends is one of its rows. An empty side pins no transcript rows, so it always matches. A
 * slice of the same read that does not overlap this call's rows is dropped too: a lost hit, never
 * a wrong answer (a hit still needs every row identical).
 */
function sharesLocalRead(memoised: readonly unknown[], current: ReadonlySet<unknown>): boolean {
  if (memoised.length === 0 || current.size === 0) {
    return true;
  }
  return current.has(memoised[0]) || current.has(memoised[memoised.length - 1]);
}

function peekVersions(cliSessionIds: readonly string[], homeDir?: string): string[] | undefined {
  const versions: string[] = [];
  for (const cliSessionId of cliSessionIds) {
    const version = peekClaudeCliTranscriptVersion({ cliSessionId, homeDir });
    if (version === undefined) {
      return undefined;
    }
    versions.push(version);
  }
  return versions;
}

export function augmentChatHistoryWithCliSessionImports(params: {
  entry: SessionEntry | undefined;
  /**
   * FORK 2026-10-02 — the claude-cli sessions to import, overriding the entry's provenance (its
   * binding plus the newest bridge-map id). A reset archive passes every session bound to it.
   */
  cliSessionIds?: string[];
  /**
   * Optional caller-side session key, used ONLY to attribute the flood-valve warn log.
   * Falls back to entry.sessionId when absent; never affects what is served.
   */
  sessionKey?: string;
  /**
   * IGNORED since FORK 2026-08-05; kept only so existing call sites keep compiling.
   * Reading it is exactly what made chat history a function of the model picker. Do
   * not reintroduce a read — gate on provenance, never on the selected model.
   */
  provider?: string;
  localMessages: unknown[];
  /**
   * FORK 2026-09-23 (chat.history rehaul, plan task 5) — the local-store size the IMPORT FLOOD
   * SAFETY VALVE below measures against; defaults to `localMessages.length`. chat.history's seq
   * cursors pass only a SLICE of the local rows, and a valve sized by the slice would truncate
   * imports the whole-store call keeps, so they pass the whole store's row count here.
   */
  floodValveLocalCount?: number;
  /**
   * FORK 2026-09-23 (plan task 5, review fix round 1) — the whole local store's earliest
   * timestamp (resolveEarliestLocalTimestamp), handed to the merge's prehistory floor for the same
   * reason as floodValveLocalCount: a floor measured from a slice drops imports the whole-store
   * call keeps. Absent = measured from `localMessages`, as before.
   */
  wholeStoreEarliestLocalTs?: number;
  homeDir?: string;
}): unknown[] {
  // GATE 1 of 2 — is there a recorded claude-cli session id for THIS session at all?
  const cliSessionIds =
    params.cliSessionIds ??
    resolveClaudeCliProvenanceSessionIds({
      entry: params.entry,
      homeDir: params.homeDir,
    });
  if (cliSessionIds.length === 0) {
    return params.localMessages;
  }

  const memoKey = `${params.homeDir ?? ""}\0${cliSessionIds.join("\0")}`;
  const floodRatioNow = resolveImportFloodMaxRatio();
  const matches = (entry: AugmentMemoEntry, versions: readonly string[]): boolean =>
    entry.floodValveLocalCount === params.floodValveLocalCount &&
    entry.wholeStoreEarliestLocalTs === params.wholeStoreEarliestLocalTs &&
    entry.floodRatio === floodRatioNow &&
    sameRows(entry.versions, versions) &&
    sameRows(entry.local, params.localMessages);
  const versionsBefore = peekVersions(cliSessionIds, params.homeDir);
  if (versionsBefore) {
    const variants = augmentMemo.get(memoKey);
    const hit = variants?.find((entry) => matches(entry, versionsBefore));
    if (variants && hit) {
      augmentMemo.delete(memoKey);
      augmentMemo.set(memoKey, variants);
      return hit.result === null ? params.localMessages : hit.result.slice();
    }
  }
  const merged = mergeCliSessionImports(params, cliSessionIds);
  const versionsAfter = peekVersions(cliSessionIds, params.homeDir);
  if (versionsAfter) {
    // FORK 2026-11-29: a variant whose local rows are of an older read of the transcript (no row
    // object in common with this call's) can never hit again, and it held that whole read alive:
    // one more parsed copy of the transcript per re-read, up to three per session.
    const current = new Set<unknown>(params.localMessages);
    const kept = (augmentMemo.get(memoKey) ?? []).filter(
      (entry) => sameRows(entry.versions, versionsAfter) && sharesLocalRead(entry.local, current),
    );
    kept.unshift({
      local: params.localMessages.slice(),
      versions: versionsAfter,
      floodValveLocalCount: params.floodValveLocalCount,
      wholeStoreEarliestLocalTs: params.wholeStoreEarliestLocalTs,
      floodRatio: floodRatioNow,
      result: merged === params.localMessages ? null : merged.slice(),
    });
    kept.length = Math.min(kept.length, AUGMENT_MEMO_MAX_VARIANTS);
    augmentMemo.delete(memoKey);
    augmentMemo.set(memoKey, kept);
    while (augmentMemo.size > AUGMENT_MEMO_MAX_KEYS) {
      const oldest = augmentMemo.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      augmentMemo.delete(oldest);
    }
  }
  return merged;
}

function mergeCliSessionImports(
  params: Parameters<typeof augmentChatHistoryWithCliSessionImports>[0],
  cliSessionIds: readonly string[],
): unknown[] {
  // Read all candidate imports up front so the local coalesced assistant blobs an import covers can
  // be dropped BEFORE merging (Mechanism A — see dropImportCoveredLocalAssistants above).
  const allImports: unknown[][] = [];
  for (const id of cliSessionIds) {
    const importedMessages = readClaudeCliSessionMessages({
      cliSessionId: id,
      homeDir: params.homeDir,
      shared: true,
    });
    if (importedMessages.length === 0) {
      continue;
    }
    allImports.push(withoutChatRowContract(importedMessages));
  }
  // GATE 2 of 2 — does a recorded id actually resolve to a real transcript with content?
  // Together with GATE 1 that is the whole PROVENANCE condition: presence-of-transcript
  // (the flood valve below can additionally refuse an OUTSIZED payload, but that is a size
  // judgment about an already-proven transcript, not a provenance question). Note what is
  // deliberately NOT part of it — `params.localMessages.length`. "This session has a
  // claude-cli transcript" and "this session's local store happens to be empty right now"
  // are different questions, and the old gate conflated them in BOTH directions: a tab on a
  // non-claude model kept its imported history only while its local store was EMPTY, so a
  // fresh sessionFile / a reset / the 4am wipe got the entire stale JSONL injected, while a
  // tab that had genuinely accumulated local messages had its imported history deleted.
  if (allImports.length === 0) {
    return params.localMessages;
  }

  // IMPORT FLOOD SAFETY VALVE (FORK 2026-08-26; opt-in since 2026-10-03, see above). Fires only
  // when the LOCAL store is non-empty: after a reset / fresh sessionFile / the 4am wipe the local
  // store is empty and the import IS the history, so suppressing it then would be exactly the
  // "config deleted my history" deletion this file exists to prevent — the merge layer's own
  // valve applies the same guard via `params.localMessages.length > 0`. A valve may bound a
  // flood; it must never delete the only record.
  const importCount = allImports.reduce((count, list) => count + list.length, 0);
  const localCount = params.floodValveLocalCount ?? params.localMessages.length;
  const floodRatio = resolveImportFloodMaxRatio();
  let effectiveImports = allImports;
  let truncated = false;
  if (floodRatio !== null && localCount > 0 && importCount > localCount * floodRatio) {
    truncated = true;
    const budget = Math.max(1, Math.floor(localCount * floodRatio));
    effectiveImports = truncateImportsToNewest(allImports, budget);
    const kept = effectiveImports.reduce((count, list) => count + list.length, 0);
    const sessionLabel = params.sessionKey ?? params.entry?.sessionId ?? "<unknown>";
    logWarn(
      `cli-history: import flood valve tripped (sessionKey=${sessionLabel}, ` +
        `cliSessionId=${cliSessionIds.join(",")}): ${localCount} local messages, ` +
        `truncating ${importCount} imported messages to the newest ${kept} ` +
        `(cap ${floodRatio}x local); ${importCount - kept} dropped`,
    );
  }

  // Only a tinker-bridge / claude-cli session's local store holds the coalesced blob the import
  // re-provides natively; for those, let the import's segments win the covered turns. Reaching
  // this line already PROVES that: allImports is non-empty, so a real claude-cli transcript
  // backs this session, and the turns an import assistant covers were produced by that bridge.
  // This used to be gated on the resolved provider as well — the same model-picker dependency,
  // which made a covered answer render as one coalesced block or as native per-step segments
  // purely according to which model the tab happened to have selected at read time.
  // COVERAGE MUST BE COMPUTED FROM WHAT WE ACTUALLY SERVE (FORK 2026-08-27). These timestamps are
  // what dropImportCoveredLocalAssistants uses to DELETE local coalesced answers, on the promise
  // that an import re-provides them in segmented form. Derived from the full pre-truncation set,
  // a record the valve just discarded would still "cover" — and therefore delete — a local answer
  // that nothing then re-provides, silently destroying the only copy. Deriving them from
  // `effectiveImports` keeps the promise honest: only an import that survives to the merge may
  // displace a local answer.
  //
  // FORK 2026-08-26 — SYMMETRY HARDENING (merge.ts B043, other direction): only a TEXT-BEARING
  // import assistant may cover a local coalesced answer. A text-less import (a tool_use-only step,
  // or a turn that died before emitting text) provides nothing to render, so letting it cover would
  // delete the only copy of the answer. cliMsgHasText is already the local side's rule
  // (dropImportCoveredLocalAssistants keeps no-text locals); the two sides of "covers" must agree.
  const importAssistantTimestamps: number[] = [];
  const importAnswers: ImportAnswer[] = [];
  for (const importedMessages of effectiveImports) {
    for (const m of importedMessages) {
      if (cliMsgRole(m) === "assistant" && cliMsgHasText(m)) {
        const t = cliMsgTimestamp(m);
        if (t !== undefined) {
          importAssistantTimestamps.push(t);
          importAnswers.push({ t, message: m });
        }
      }
    }
  }

  // ...and coverage must ALSO not reach BELOW the surviving payload (FORK 2026-08-27, second half
  // of the same defect). Deriving the timestamps from `effectiveImports` stops a DISCARDED import
  // from covering, but a SURVIVING import can still cover a turn it cannot re-provide: the cover
  // window is symmetric ±5 min while truncation keeps only the newest records, so a local answer
  // sitting just below the boundary is deleted by a survivor belonging to a LATER turn while its
  // own segments were truncated away — an answer present in both stores and served by neither.
  // The floor is only meaningful when we actually truncated; an untruncated payload keeps the
  // historical behaviour exactly.
  const coveredFloorTs = truncated
    ? effectiveImports.reduce((floor: number | undefined, list) => {
        for (const m of list) {
          const t = cliMsgTimestamp(m);
          if (t !== undefined && (floor === undefined || t < floor)) {
            floor = t;
          }
        }
        return floor;
      }, undefined)
    : undefined;

  let merged = dropImportCoveredLocalAssistants(
    params.localMessages,
    importAssistantTimestamps,
    coveredFloorTs,
    importAnswers,
  );
  for (const importedMessages of effectiveImports) {
    merged = mergeImportedChatHistoryMessages({
      localMessages: merged,
      importedMessages,
      earliestLocalTs: params.wholeStoreEarliestLocalTs,
    });
  }
  return merged;
}
