/**
 * FORK 2026-12-11 (lifecycles.md "Prompts owed a reply (the ledger)"): the boot pays what is still
 * owed, and a refused or failed prompt is tried again.
 *
 * Boot (DESIGN "Boot"): after the main-session recovery pass ends (or 120 s after scheduling), per
 * session, in `seq` order:
 *   - the transcript is the proof (invariant 3): a key whose user row a completed assistant turn
 *     follows is settled, never dispatched;
 *   - the session must be idle, with no recovery resume pending (decision 7: poll 5 s, up to 30
 *     minutes, then the entries are left `waiting` for the retry timer). 2026-12-24 s17: an overdue ticket or
 *     long-job wake that never reached the worker waits only for recovery and is sent again as itself, a turn of its
 *     own behind the running one (handsOverAsItself); on the boot pass so is the owner's own never-started prompt,
 *     first, and a ticket's, both with their params (carriedHandsOverAsItself, round 3); the rest keeps this idle wait;
 *   - started or steered and unanswered: ONE catch-up message for the session quoting each prompt;
 *     background wakes, prompts with attachments, or never started (no user row with its key): dispatched again as itself,
 *     same key, same params.
 * Retry: a `waiting` entry is tried again when due (prompt-ledger.ts takeDueRetries); first the
 * transcript check, then decision 5's duplicate check (the owner sent the same text again by hand
 * and it was answered: settled `duplicate`).
 *
 * Every step is safe twice (decision 8): settles are no-ops on a missing entry, a boot re-dispatch
 * is recorded on disk before it is sent and refused a second time in the same boot, and the
 * transcript decides what was answered.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isSessionsYieldToolResult } from "../agents/subagent-yield-output.js";
import { armLedgerHandover } from "../auto-reply/reply/ledger-handover.js";
import type { ReplyOperation } from "../auto-reply/reply/reply-run-registry.js";
import { isSilentReplyPayloadText } from "../auto-reply/tokens.js";
import { resolveStateDir } from "../config/paths.js";
import { classifyAssistantOutcome, isGatewayNotice, isSentCopy } from "../fork/turn-outcome.js";
import { type AgentEventPayload, getAgentRunContext, onAgentEvent } from "../infra/agent-events.js";
import { bridgeCameIn, type CameIn } from "../infra/bridge-reattach.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isAgentWakeKey } from "../process/lane-priority.js";
import { promptHead } from "../shared/prompt-envelope.js";
import {
  allowLedgerRedispatch,
  disarmLedgerRedispatch,
  fractalParentOfSessionKey,
  getPromptLedger,
  hasBackgroundNoReply,
  LEDGER_CATCHUP_KEY_PREFIX,
  loadPromptLedgerRuntime,
  NOT_HANDED_OVER,
  promptSourceOf,
  type PromptLedger,
  type PromptLedgerEntry,
  type PromptLedgerParams,
  type PromptSource,
} from "./prompt-ledger.js";

export const LEDGER_REPLAY_RECOVERY_WAIT_MS = 120_000;
export const LEDGER_IDLE_POLL_MS = 5_000;
export const LEDGER_IDLE_WAIT_MAX_MS = 30 * 60_000;
export const LEDGER_TICK_MS = 5_000;
/** The reason an idle wait that ran out writes on its entries (deferToRetry). */
const IDLE_WAIT_RAN_OUT = "session-busy";

export type LedgerDispatchRequest = {
  sessionKey: string;
  key: string;
  params: PromptLedgerParams;
  kind: "self" | "catch-up";
  source: "boot" | "retry";
};

export type LedgerReplayDeps = {
  ledger: PromptLedger;
  /** Hand the prompt to chat.send. Throws when it was not accepted. */
  dispatch: (req: LedgerDispatchRequest) => Promise<void>;
  /** Wakes use the active branch including hidden turn boundaries, other prompts use served rows. */
  readTranscript: (sessionKey: string, background?: boolean) => unknown[] | null;
  isIdle: (sessionKey: string) => boolean;
  recoveryPending: (sessionKey: string) => boolean;
  /** True when this boot's recovery sent a resume into the session (verdict resumed / dispatched). */
  recoveryResumed?: (sessionKey: string) => boolean;
  /** What came to the claude of this chat since then? Undefined when nobody can tell. */
  cameIn?: (sessionKey: string, since: number) => CameIn[] | undefined;
  recoveryEnded: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
  /**
   * 2026-12-23 (Defect A, ticket mxxo8hld): the whole transcript tree, for a prompt steered into a turn
   * whose row was written on a side branch. Absent or null: no tree proof.
   */
  readTree?: (sessionKey: string) => TranscriptTree | null;
  /**
   * 2026-12-23 (Defect B): `<stateDir>/data/megachat-reminder.json` ({ areas: { <job>: { on } }, fired:
   * { <job>: ms } }) plus `recall-switch.json` as `autoRemind`. Absent or null: reminders are paid like
   * any other entry.
   */
  readReminderState?: () => ReminderState | null;
  /** Wall clock, for the catch-up's displayed times only. */
  now: () => number;
  /** 2026-12-13: writes the `resent` row of a Fractal sent again (infra/fractal/prompt-state.ts). Absent: none. */
  noteFractal?: (row: {
    decision: "resent";
    sessionKey: string;
    parentRunId: string;
    why?: string;
  }) => Promise<void>;
};

// ---- transcript reading (invariant 3) ----

function role(row: unknown): string | undefined {
  const r = (row as { role?: unknown } | null)?.role;
  return typeof r === "string" ? r : undefined;
}

function rowKind(row: unknown): unknown {
  return (row as { __openclaw?: { kind?: unknown } } | null)?.__openclaw?.kind;
}

function isPromptRow(row: unknown): boolean {
  if (role(row) !== "user") {
    return false;
  }
  const kind = rowKind(row);
  return kind !== "tinker-bridge-tool" && kind !== "cc-bridge-tool" && kind !== "compaction";
}

function rowText(row: unknown): string {
  const content = (row as { content?: unknown } | null)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string"
          ? (b as { text: string }).text
          : "",
      )
      .join("\n");
  }
  const text = (row as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text : "";
}

/** When the row was written, in ms since the epoch. NaN when it does not say so. */
function timeOf(row: unknown): number {
  return Number((row as { timestamp?: unknown } | null)?.timestamp);
}

function hasPendingToolUse(row: unknown): boolean {
  const content = (row as { content?: unknown } | null)?.content;
  return (
    Array.isArray(content) &&
    content.some((b) => {
      const type = (b as { type?: unknown } | null)?.type;
      return type === "tool_use" || type === "toolCall";
    })
  );
}

/**
 * A completed assistant turn: an answer with no tool call pending that classifies as no failure (no
 * error or restart envelope, no abort, not empty). The same reading recovery's isIdleCompletedTail
 * makes, so the two never disagree about whether a turn finished. FORK 2026-12-23 (bug-log `notice-taken-for-answer`): a line
 * of the gateway's own is a normal stop row too, though no model ran: that a prompt is kept, or "Model set to …" in mid-turn.
 * One difference: the copy of a sent message counts here, because a background wake can have no other answer to show.
 */
export function isCompletedAssistantRow(row: unknown): boolean {
  return (
    role(row) === "assistant" &&
    !isGatewayNotice(row) &&
    rowKind(row) !== "prompt-error" &&
    !hasPendingToolUse(row) &&
    classifyAssistantOutcome(row) === null
  );
}

// FORK 2026-12-13: a turn that hands its work to subagents and ends with sessions_yield answered in
// that tool's result; its assistant rows are all tool calls. Without this, a later tool-failure
// warning made the ledger replay an answered prompt and the replay spawned the workers a second time.
function completedAfter(rows: readonly unknown[], index: number, background = false): boolean {
  for (let i = index + 1; i < rows.length; i += 1) {
    // A later cron can yield or finish without ever having received this wake.
    if (background && isPromptRow(rows[i])) {
      return false;
    }
    if (isCompletedAssistantRow(rows[i])) {
      // Only a bridge receipt can prove a silent background result.
      return !background || !isSilentReplyPayloadText(rowText(rows[i]));
    }
    if (isSessionsYieldToolResult(rows[i], false)) {
      const result = rows[i] as { isError?: boolean; details?: { status?: unknown } };
      return !background || (!result.isError && result.details?.status === "yielded");
    }
  }
  return false;
}

function isBackgroundWake(key: string): boolean {
  return key.startsWith("bg-turn-bgt-");
}

/**
 * 2026-12-22 (t-mxx0ssfqazlu s8): a background notice that never reached the worker is sent again
 * without waiting for an idle chat, as the bridge's first send did. A busy chat queues it like any
 * prompt. With the idle wait, a chat that was never idle twice in 30 minutes, and a gateway that
 * restarted within each wait, held two notices unsent for two hours. A started one keeps the wait:
 * recovery may still answer it.
 */
function sendsWithoutIdle(entry: PromptLedgerEntry): boolean {
  return isBackgroundWake(entry.key) && (entry.state === "accepted" || entry.state === "waiting");
}

/**
 * 2026-12-24 (t-mxx0ssfqazlu s17, ticket mxx0sr12): an entry that already sat through one full idle wait (its last
 * wait ran out: IDLE_WAIT_RAN_OUT, written to disk, so a restart keeps it), or was accepted at least one idle wait ago
 * (it waited that long somewhere else: a chat's lane, a stopped gateway), no longer waits for an idle chat. A
 * mega-chat that keeps receiving wakes is never idle on two polls in a row: on 12-24 the boot replay left 83 of 155
 * entries, and 66 open entries were older than an hour, the oldest 591 minutes.
 */
function isOverdue(entry: PromptLedgerEntry, now: number): boolean {
  return entry.lastError === IDLE_WAIT_RAN_OUT || now - entry.acceptedAt >= LEDGER_IDLE_WAIT_MAX_MS;
}

/**
 * 2026-12-24 (s17 review round 2, §5): the prompts an overdue chat may be handed without an idle wait, and only as
 * themselves, under their own key and params:
 *   - sources: a ticket's wake (`wake-agent:`) and a long job's wake (`longjob-`). Not a standing-job reminder: a late
 *     one is usually superseded by the next one of its job (staleReminderOutcome), so it keeps the idle wait. Not a
 *     background turn (sendsWithoutIdle covers the bridge's notices). The owner's own prompt or tap has its own rule,
 *     boot pass only (carriedHandsOverAsItself);
 *   - nothing but the text: no model, effort or channel pin, no attachment, none dropped for size, and no
 *     `[bg-turn …]` marker in the body (the bridge would take the turn as a background notice);
 *   - never reached the worker: `accepted` or `waiting`, no run id, and no transcript row claims its key. Recovery's
 *     resume can only answer a prompt that reached the worker, so it never owns one of these (§1a). An unreadable
 *     transcript proves nothing: the entry keeps the idle wait;
 *   - not in a Fractal session, which always sends its own prompt after an idle wait.
 */
function handsOverAsItself(
  entry: PromptLedgerEntry,
  fractal: boolean,
  rows: readonly unknown[] | null,
): boolean {
  return (
    (entry.key.startsWith("wake-agent:") || entry.key.startsWith("longjob-")) &&
    !fractal &&
    !entry.attachmentsDropped &&
    Object.keys(entry.params).every((k) => k === "message") &&
    !entry.params.message.includes("[bg-turn ") &&
    (entry.state === "accepted" || entry.state === "waiting") &&
    entry.runId === undefined &&
    rows !== null &&
    findClaimingRow(rows, entry.key) < 0
  );
}

/**
 * 2026-12-24 (s17 review round 3, item 3): the owner's own prompt (typed or tapped: any key that is not an agent's,
 * isAgentWakeKey) carried over a restart that never reached the worker is handed over as itself too, at once, with no
 * overdue condition. Before, it kept the idle wait while each overdue wake became a queued turn right after the
 * restart: the chat stayed busy until that queue drained, so the owner's lost prompt waited behind every handed-over
 * wake, the original starvation moved to his own words. Sent as itself it is a follow-up item that names an owner key,
 * so the drain starts it before agent-only items (queue/drain.ts promoteOwnerFollowup) and its run keeps Owner
 * (lane-priority.ts followupPriorityKey). Unlike a wake it keeps its params: model, effort, channel and attachments
 * travel with it. Still never: one that reached the worker (recovery may answer it), one stored without its
 * attachments, a `[bg-turn …]` marker in its text, or a Fractal session.
 *
 * 2026-12-27: a prompt sent to a ticket (`ticket-<uuid>`) too. It is an
 * agent's key, so this rule left it out, and it is no `wake-agent:` / `longjob-` key, so the overdue rule did as well.
 * Three of them, acked and never started, stayed `accepted` after a restart: recovery's pass held every chat for six
 * minutes, and by its end each chat had a newer prompt at work.
 */
function carriedHandsOverAsItself(
  entry: PromptLedgerEntry,
  fractal: boolean,
  rows: readonly unknown[] | null,
): boolean {
  return (
    (!isAgentWakeKey(entry.key) || isTicketPrompt(entry.key)) &&
    !fractal &&
    !entry.attachmentsDropped &&
    !entry.params.message.includes("[bg-turn ") &&
    (entry.state === "accepted" || entry.state === "waiting") &&
    entry.runId === undefined &&
    rows !== null &&
    findClaimingRow(rows, entry.key) < 0
  );
}

/** A prompt sent into a ticket's chat (openclaw-ticket.mjs). A ticket's wake has the key `wake-agent:…`. */
function isTicketPrompt(key: string): boolean {
  return key.startsWith("ticket-");
}

/**
 * 2026-12-27: a carried ticket prompt that was sent again after the restart, under a new key, while this pay waited.
 * The newer entry of this boot, same chat and same params, holds the debt from then on.
 */
function wasSentAgain(ledger: PromptLedger, entry: PromptLedgerEntry): boolean {
  if (!isTicketPrompt(entry.key)) {
    return false;
  }
  const carried = new Set(ledger.listCarriedOver().map((e) => e.key));
  return ledger
    .list()
    .some(
      (e) =>
        e.seq > entry.seq &&
        e.sessionKey === entry.sessionKey &&
        isTicketPrompt(e.key) &&
        !carried.has(e.key) &&
        !e.attachmentsDropped &&
        isDeepStrictEqual(e.params, entry.params),
    );
}

/** Owner prompts before agent wakes, each group in its own order. */
function ownerFirst(entries: readonly PromptLedgerEntry[]): PromptLedgerEntry[] {
  const rank = (e: PromptLedgerEntry) => (isAgentWakeKey(e.key) ? 1 : 0);
  return entries.toSorted((x, y) => rank(x) - rank(y) || x.seq - y.seq);
}

/** A background marker can land on the next cron when the worker never wrote its user row.
 * Require the original wake body and its own embedded ID before treating it as started. */
function matchesPrompt(row: unknown, key: string, message?: string): boolean {
  if (!isPromptRow(row) || (row as { idempotencyKey?: unknown }).idempotencyKey !== key) {
    return false;
  }
  return (
    !isBackgroundWake(key) ||
    (!(row as { __openclaw?: { stranded?: boolean } }).__openclaw?.stranded &&
      message !== undefined &&
      message.endsWith(`[bg-turn ${key.slice("bg-turn-".length)}]`) &&
      promptHead(rowText(row)).trimEnd() === message)
  );
}

export function findKeyedPromptRow(
  rows: readonly unknown[],
  key: string,
  message?: string,
): number {
  return rows.findIndex((row) => matchesPrompt(row, key, message));
}

/** A retry can write the same wake again. Check each attempt within its own turn. */
export function isAnsweredInTranscript(
  rows: readonly unknown[],
  key: string,
  message?: string,
): boolean {
  return answeredPromptRow(rows, key, message) >= 0;
}

/** The prompt row whose completed answer settles `key`, or -1 (isAnsweredInTranscript). */
function answeredPromptRow(rows: readonly unknown[], key: string, message?: string): number {
  if (isBackgroundWake(key)) {
    return rows.findIndex(
      (row, i) => matchesPrompt(row, key, message) && completedAfter(rows, i, true),
    );
  }
  const wanted = message === undefined ? "" : promptWords(message);
  if (!wanted) {
    const index = findKeyedPromptRow(rows, key);
    return index >= 0 && completedAfter(rows, index) ? index : -1;
  }
  // 2026-12-22 (bug-log `ledger-borrowed-answer`): markers are written when a prompt is accepted and
  // user rows when it runs, so prompts that queue leave [m1][m2] ... [row1][row2]. The row after the
  // last marker carries m2's key and lists m1 as superseded; row2 carries no key. A key therefore
  // only says where its prompt's row can start. Its own words must be on a row from there on, with
  // a completed answer after that row. 17 waiting prompts were closed unanswered on 12-22 16:51.
  const start = findClaimingRow(rows, key);
  if (start < 0) {
    return -1;
  }
  for (let i = start; i < rows.length; i += 1) {
    if (!isPromptRow(rows[i])) {
      continue;
    }
    const text = rowText(rows[i]);
    const leads = (w: string) => w === wanted || w.startsWith(`${wanted} `);
    // 2026-12-28 (joined wakes): the queue joins waiting wakes of different tickets into one row, "\n\n" between
    // them (queue/drain.ts drainTicketWakes); a wake itself holds no blank line. Each part proves its own wake, not
    // only the first one.
    // Only a part that opens with a wake's head: a typed prompt is still proven by the row's first words alone.
    const wakePart = (part: string) => /^\s*(?:\[[^\]\n]*\]\s*)?⟦AGENT:/u.test(part);
    if (
      leads(promptWords(text)) ||
      text.split("\n\n").some((part) => wakePart(part) && leads(promptWords(part)))
    ) {
      return completedAfter(rows, i) ? i : -1;
    }
  }
  return -1;
}

/** The words a prompt starts with once the stamp and sender block in front are off (promptHead). */
function promptWords(text: string): string {
  return promptHead(text).replace(/\s+/g, " ").trim();
}

/** The first prompt row that holds `key`, as its own key or as one a stacked marker gave up. */
function findClaimingRow(rows: readonly unknown[], key: string): number {
  return rows.findIndex((row) => namesPrompt(row, key));
}

/** One raw transcript entry (pi's tree), as much as the tree proof reads. */
export type TranscriptTreeEntry = {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  message?: unknown;
};

/** Every entry of the file, and the active branch root -> leaf. */
export type TranscriptTree = {
  entries: readonly TranscriptTreeEntry[];
  branch: readonly TranscriptTreeEntry[];
};

/** Positions built once per tree: active-branch index and file order, by entry id. */
export type TranscriptTreeIndex = {
  onBranch: ReadonlyMap<string, number>;
  inFile: ReadonlyMap<string, number>;
};

export function indexTranscriptTree(tree: TranscriptTree): TranscriptTreeIndex {
  const onBranch = new Map<string, number>();
  tree.branch.forEach((entry, i) => {
    if (typeof entry.id === "string") {
      onBranch.set(entry.id, i);
    }
  });
  const inFile = new Map<string, number>();
  tree.entries.forEach((entry, i) => {
    if (typeof entry.id === "string") {
      inFile.set(entry.id, i);
    }
  });
  return { onBranch, inFile };
}

// Transcript-only rows the gateway writes itself, never a model's answer: the same set as
// TRANSCRIPT_ONLY_OPENCLAW_MODELS in embedded-agent-runner/replay-history.ts (review R1, 2026-12-23:
// a delivery-mirror row after the parent would otherwise settle an unanswered steer).
const TRANSCRIPT_ONLY_MODELS = new Set<unknown>(["delivery-mirror", "gateway-injected"]);

function isGatewayInjectedRow(row: unknown): boolean {
  const source = row as { provider?: unknown; model?: unknown } | null;
  return source?.provider === "openclaw" && TRANSCRIPT_ONLY_MODELS.has(source.model);
}

/**
 * 2026-12-23 (Defect A, ticket mxxo8hld): a prompt steered into a running turn can be written on a side
 * branch. On 2026-12-22 the 15:04 prompt's keyed row hung off the host turn's runtime-context entry,
 * a gateway notice followed it there, and the host's real answer continued the active branch from the
 * same parent. The served rows never hold that key, so the replay sent an answered prompt again 8.5
 * hours later. The matching keyed prompt must be off the branch, its parent is on it, and
 * the HOST turn itself finished: the first completion after that parent, before any later prompt row.
 * No later turn on the active branch ever had the off-branch row in its context, so a later turn's
 * answer proves nothing (2026-12-23 review B1). Gateway-injected rows are not an answer (B1a), and a
 * completion written before the keyed row (file order) cannot be its answer.
 */
export function isSteeredAnsweredInTree(
  tree: TranscriptTree,
  key: string,
  message: string,
  index: TranscriptTreeIndex = indexTranscriptTree(tree),
): boolean {
  if (isBackgroundWake(key)) {
    return false;
  }
  const wanted = promptWords(message);
  for (const entry of tree.entries) {
    if (
      entry.type !== "message" ||
      typeof entry.id !== "string" ||
      index.onBranch.has(entry.id) ||
      typeof entry.parentId !== "string" ||
      !isPromptRow(entry.message) ||
      (entry.message as { idempotencyKey?: unknown }).idempotencyKey !== key
    ) {
      continue;
    }
    // A queued marker can name a different prompt. Apply the same proof as answeredPromptRow.
    const words = promptWords(rowText(entry.message));
    if (wanted && words !== wanted && !words.startsWith(`${wanted} `)) {
      continue;
    }
    const at = index.onBranch.get(entry.parentId);
    if (at === undefined) {
      continue;
    }
    const keyedAt = index.inFile.get(entry.id) ?? Number.POSITIVE_INFINITY;
    if (hostFinishedAfter(tree.branch, at, keyedAt, index)) {
      return true;
    }
  }
  return false;
}

function hostFinishedAfter(
  branch: readonly TranscriptTreeEntry[],
  parentAt: number,
  keyedAt: number,
  index: TranscriptTreeIndex,
): boolean {
  for (let i = parentAt + 1; i < branch.length; i += 1) {
    const e = branch[i];
    if (e.type !== "message" || isGatewayInjectedRow(e.message)) {
      continue;
    }
    if (isPromptRow(e.message)) {
      return false;
    }
    const finished =
      isCompletedAssistantRow(e.message) || isSessionsYieldToolResult(e.message, false);
    if (!finished) {
      continue;
    }
    const filePos = typeof e.id === "string" ? index.inFile.get(e.id) : undefined;
    if (filePos !== undefined && filePos > keyedAt) {
      return true;
    }
  }
  return false;
}

// ---- stale standing-job reminders (Defect B) ----

export type ReminderState = {
  areas?: Record<string, { on?: unknown } | undefined>;
  fired?: Record<string, unknown>;
  /**
   * `<dataDir>/recall-switch.json`, the one Auto-remind switch (megachat-reminder.mjs autoRemindOn):
   * `global` false = every job off; `chats[<root key>]` decides that root's job; only a root with no
   * boolean falls back to `areas.<job>.on`. Missing = global on, no chat entries.
   */
  autoRemind?: { global?: unknown; chats?: Record<string, unknown> } | null;
};

/** megachat-reminder.mjs DEFAULT_ON: a job with no `on` of its own is on only when listed here. */
const REMINDER_DEFAULT_ON = new Set(["tinkerclaw"]);

/** Mirrors megachat-reminder.mjs autoRemindOn. The ledger entry's session key is the area's root. */
function reminderJobOn(state: ReminderState, job: string, rootKey: string | undefined): boolean {
  const sw = state.autoRemind;
  if (sw?.global === false) {
    return false;
  }
  const pinned = rootKey ? sw?.chats?.[rootKey] : undefined;
  if (typeof pinned === "boolean") {
    return pinned;
  }
  const on = state.areas?.[job]?.on;
  return typeof on === "boolean" ? on : REMINDER_DEFAULT_ON.has(job);
}

const REMINDER_KEY = /^reminder-(.+)-(\d+)$/;

/** `reminder-<job>-<ms>` (megachat-reminder.mjs), or null for any other key. */
export function parseReminderKey(key: string): { job: string; at: number } | null {
  const m = REMINDER_KEY.exec(key);
  return m ? { job: m[1], at: Number(m[2]) } : null;
}

/**
 * 2026-12-23 (Defect B, ticket mxxo8hld): a reminder that waited out a busy chat is not owed hours
 * later. It is superseded when a newer reminder of the same job is in the ledger or has been sent
 * since (`fired`), and it is not owed at all when its job is switched off, read the way the reminder
 * module reads it (`reminderJobOn`). Other keys: null.
 */
export function staleReminderOutcome(
  key: string,
  ledgerKeys: readonly string[],
  state: ReminderState | null,
  rootKey?: string,
): "superseded" | "reminder-off" | null {
  const own = parseReminderKey(key);
  if (!own) {
    return null;
  }
  const newer = ledgerKeys.some((k) => {
    const other = parseReminderKey(k);
    return other !== null && other.job === own.job && other.at > own.at;
  });
  const fired = state?.fired?.[own.job];
  if (newer || (typeof fired === "number" && fired > own.at)) {
    return "superseded";
  }
  if (state && !reminderJobOn(state, own.job, rootKey)) {
    return "reminder-off";
  }
  return null;
}

/** The row's own key, or one that was handed on to it because it had claimed no row (see below). */
function namesPrompt(row: unknown, key: string): boolean {
  if (!isPromptRow(row)) {
    return false;
  }
  const r = row as { idempotencyKey?: unknown; supersededIdempotencyKeys?: unknown };
  return (
    r.idempotencyKey === key ||
    (Array.isArray(r.supersededIdempotencyKeys) && r.supersededIdempotencyKeys.includes(key))
  );
}

/**
 * Decision 5: a LATER user row with the same text got an answer. "Later" is by position, never by
 * clock: from the first row at or after the key's marker. A marker that claimed no row hands its key
 * to the next prompt row as `supersededIdempotencyKeys` (prompt-key-marker.ts
 * attachPromptKeysToUserRows), which is exactly that position.
 */
export function isDuplicateAnsweredInTranscript(
  rows: readonly unknown[],
  key: string,
  text: string,
): boolean {
  // A copied wake has no authority to settle the original notification.
  if (isBackgroundWake(key)) {
    return false;
  }
  const wanted = text.trim();
  if (!wanted) {
    return false;
  }
  const start = rows.findIndex((row) => namesPrompt(row, key));
  if (start < 0) {
    return false;
  }
  for (let i = start; i < rows.length; i += 1) {
    const row = rows[i];
    if (!isPromptRow(row) || (row as { idempotencyKey?: unknown }).idempotencyKey === key) {
      continue;
    }
    const body = rowText(row).trim();
    if ((body === wanted || body.endsWith(wanted)) && completedAfter(rows, i)) {
      return true;
    }
  }
  return false;
}

// ---- the catch-up message (decision 6) ----

const SOURCE_LABEL: Record<PromptSource, string> = {
  owner: "from the owner",
  "ticket-wake": "from a ticket wake",
  "long-job": "from a long job",
  "decisions-panel": "from the decisions panel",
  background: "from a background turn",
};

/** Local HH:MM, the way the chat shows times (recovery's clockTime). */
export function clockTime(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 5);
}

/** Per ledger: a retry catch-up's serial, so two catch-ups of one session never share a key (review round 2, §1c). */
const catchupSerials = new WeakMap<PromptLedger, number>();

function nextCatchupSerial(ledger: PromptLedger): number {
  const next = (catchupSerials.get(ledger) ?? 0) + 1;
  catchupSerials.set(ledger, next);
  return next;
}

export function buildCatchupKey(bootId: string, sessionKey: string, retry?: number): string {
  const hash = crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 10);
  return `${LEDGER_CATCHUP_KEY_PREFIX}${bootId}-${hash}${retry ? `-r${retry}` : ""}`;
}

/**
 * Starts with `[System]`: the Tinker page draws it as an automated message, not as the owner's own
 * prompt (bug-log `injected-prompt-shown-as-his`, tinker-ui/src/system-notice.ts), and Thalamus
 * gives it no short list. The prompts are quoted word for word.
 */
export function buildCatchupMessage(params: {
  restartedAt: number;
  entries: readonly PromptLedgerEntry[];
  /** A retry is not a restart: its message does not claim one. */
  source?: "boot" | "retry";
}): string {
  const lines = params.entries.map(
    (e, i) =>
      `${i + 1}. (${clockTime(e.acceptedAt)}, ${SOURCE_LABEL[promptSourceOf(e.key)]})\n${e.params.message}`,
  );
  const head =
    params.source === "retry"
      ? `[System] These prompts were accepted and got no answer: the earlier try failed or was refused. Answer each one now, in order, and continue the work they ask for.`
      : `[System] The gateway restarted at ${clockTime(params.restartedAt)}. These prompts were accepted before it and got no answer. Answer each one now, in order, and continue the work they ask for.`;
  return `${head}\n\n${lines.join("\n\n")}`;
}

// ---- paying one session ----

type PayResult = { dispatched: number; catchups: number; settled: number; left: number };

function emptyPay(): PayResult {
  return { dispatched: 0, catchups: 0, settled: 0, left: 0 };
}

/**
 * FORK 2026-12-23 (bug-log `typed-in-prompt-lost-at-restart`): typed into a turn at work. A restart can cut that turn before its
 * model has read the prompt. The answer of the run that goes on with it is then no answer to this one.
 */
function wasTypedIn(entry: PromptLedgerEntry): boolean {
  return !isBackgroundWake(entry.key) && (entry.state === "steered" || entry.hostKey !== undefined);
}

/** Since then it can have come to a model: a first try that failed does not count. */
function lastSentAt({ acceptedAt, replayedAt }: PromptLedgerEntry): number {
  return replayedAt ?? acceptedAt;
}

/** The prompt stands in this text, alone or with others: as its turn was given it, or as it came, when a catch-up quotes it. */
function holdsPrompt(text: string, { steeredAs, params }: PromptLedgerEntry): boolean {
  const words = steeredAs ?? params.message.trim(); // an older gateway did not note the first
  const inFile = redactSensitiveText(words); // the chat's file hides a password
  return words !== "" && (text.includes(words) || text.includes(inFile));
}

/**
 * The model that gave the chat's last answer had read this prompt. A claude tells it itself. Of another model the rows tell: two
 * prompts that were typed at once are one row there, which may name only the later.
 */
function wasRead(
  deps: LedgerReplayDeps,
  entry: PromptLedgerEntry,
  rows: readonly unknown[],
): boolean {
  const since = lastSentAt(entry);
  const answer = rows.findLast((r) => isCompletedAssistantRow(r) && !isSentCopy(r));
  const isClaude = (answer as { provider?: unknown } | undefined)?.provider === "claude-code";
  const cameIn = isClaude ? deps.cameIn?.(entry.sessionKey, since) : undefined;
  if (cameIn) {
    return cameIn.some((c) => c.read && holdsPrompt(c.text, entry));
  }
  const isLater = (r: unknown) => isPromptRow(r) && timeOf(r) >= since;
  return rows.some(
    (r) => (namesPrompt(r, entry.key) || isLater(r)) && holdsPrompt(rowText(r), entry),
  );
}

/** A prompt that was sent again has its answer since then. What the chat said before was for the turn that it had been typed into. */
function sinceLastTry(rows: readonly unknown[] | null, { replayedAt = 0 }: PromptLedgerEntry) {
  return rows?.filter((r) => isPromptRow(r) || !(timeOf(r) < replayedAt));
}

/** Settle what the transcript proves answered (and, for waiting entries, duplicates). */
function settleProven(
  deps: LedgerReplayDeps,
  sessionKey: string,
  entries: PromptLedgerEntry[],
  served: readonly unknown[] | null,
): { open: PromptLedgerEntry[]; settled: number } {
  const branch = entries.some((e) => isBackgroundWake(e.key))
    ? deps.readTranscript(sessionKey, true)
    : null;
  const open: PromptLedgerEntry[] = [];
  let settled = 0;
  // Read once, only when an entry is still open after the served rows.
  let tree: { tree: TranscriptTree; index: TranscriptTreeIndex } | null | undefined;
  const steeredAnswered = (key: string, message: string): boolean => {
    if (tree === undefined) {
      const read = deps.readTree?.(sessionKey) ?? null;
      tree = read ? { tree: read, index: indexTranscriptTree(read) } : null;
    }
    return tree !== null && isSteeredAnsweredInTree(tree.tree, key, message, tree.index);
  };
  for (const entry of entries) {
    const rows = isBackgroundWake(entry.key) ? branch : sinceLastTry(served, entry);
    if (!rows) {
      open.push(entry);
      continue;
    }
    const answered = answeredPromptRow(rows, entry.key, entry.params.message);
    if (answered >= 0 && (!wasTypedIn(entry) || wasRead(deps, entry, rows))) {
      // A waiting prompt never ran, so a row that carries another key is the owner's own resend of
      // the same words (decision 5), not this prompt's run. It still settles: never send it again.
      const rowKey = (rows[answered] as { idempotencyKey?: unknown }).idempotencyKey;
      const resent =
        entry.state === "waiting" &&
        !isBackgroundWake(entry.key) &&
        typeof rowKey === "string" &&
        rowKey !== entry.key;
      if (deps.ledger.settle(entry.key, resent ? "duplicate" : "transcript")) {
        settled += 1;
      }
      continue;
    }
    if (!isBackgroundWake(entry.key) && steeredAnswered(entry.key, entry.params.message)) {
      if (deps.ledger.settle(entry.key, "transcript")) {
        settled += 1;
      }
      continue;
    }
    if (
      entry.state === "waiting" &&
      isDuplicateAnsweredInTranscript(served ?? [], entry.key, entry.params.message)
    ) {
      if (deps.ledger.settle(entry.key, "duplicate")) {
        settled += 1;
      }
      continue;
    }
    open.push(entry);
  }
  if (settled > 0) {
    deps.log.info(`[prompt-ledger] transcript settled ${settled} entries session=${sessionKey}`);
  }
  return { open, settled };
}

/** The newest user or assistant row is a completed assistant turn. A line that the gateway wrote behind it ("Model set to …") is none. */
export function lastTurnCompleted(rows: readonly unknown[]): boolean {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = role(rows[i]);
    const isNotice = isGatewayNotice(rows[i]) && classifyAssistantOutcome(rows[i]) === null;
    if ((r === "user" || r === "assistant") && !isNotice) {
      return isCompletedAssistantRow(rows[i]);
    }
  }
  return false;
}

/**
 * 2026-12-11 (restart proof, probe-A-1211): a turn frozen by the stop is re-attached by recovery under
 * a NEW run id, and its prompt's key marker is written only when a turn ends. So a first prompt whose
 * turn was frozen has no keyed row, the transcript check above cannot see its answer, and the replay
 * sent it a second time, 8 s after the resumed turn had answered it. A carried entry that had reached
 * the worker (started, or steered into that turn and read) is settled when this boot's recovery resumed the
 * session and the session's newest turn is a completed answer. A resume that failed leaves no
 * completed answer, so the entry is still paid.
 */
function settleResumed(
  deps: LedgerReplayDeps,
  sessionKey: string,
  entries: PromptLedgerEntry[],
  rows: readonly unknown[] | null,
): { open: PromptLedgerEntry[]; settled: number } {
  if (!rows || !deps.recoveryResumed?.(sessionKey) || !lastTurnCompleted(rows)) {
    return { open: entries, settled: 0 };
  }
  const open: PromptLedgerEntry[] = [];
  let settled = 0;
  for (const entry of entries) {
    // Session-wide recovery is not proof for a wake. Run-bound recovery still
    // settles through noteResumed/runEnded, and exact rows through settleProven.
    const reached = wasTypedIn(entry)
      ? wasRead(deps, entry, rows)
      : entry.state === "started" || entry.state === "steered";
    if (!isBackgroundWake(entry.key) && reached) {
      if (deps.ledger.settle(entry.key, "transcript")) {
        settled += 1;
      }
      continue;
    }
    open.push(entry);
  }
  if (settled > 0) {
    deps.log.info(
      `[prompt-ledger] resumed turn answered ${settled} entries session=${sessionKey} (recovery resume completed)`,
    );
  }
  return { open, settled };
}

/** Decision 7: idle on two polls in a row, no recovery resume pending. False when the wait ran out. */
async function waitForIdle(deps: LedgerReplayDeps, sessionKey: string): Promise<boolean> {
  let idleSeen = 0;
  for (let waited = 0; waited <= LEDGER_IDLE_WAIT_MAX_MS; waited += LEDGER_IDLE_POLL_MS) {
    const idle = deps.isIdle(sessionKey) && !deps.recoveryPending(sessionKey);
    idleSeen = idle ? idleSeen + 1 : 0;
    if (idleSeen >= 2) {
      return true;
    }
    await deps.sleep(LEDGER_IDLE_POLL_MS);
  }
  return false;
}

function isAckTimeout(err: unknown): boolean {
  return err instanceof Error && /gateway timeout after \d+ms/.test(err.message);
}

/**
 * Send one request. A missed ack counts as delivered only when chat.send took the prompt: any catch-up, or a prompt
 * sent as itself whose key chat.send accepted again during this send (acceptMark moved). chat.send's own hooks then
 * track it. A missed ack chat.send never accepted, and any other error: back to `waiting` (s17 review round 2, §4).
 */
async function send(
  deps: LedgerReplayDeps,
  req: LedgerDispatchRequest,
  covered: readonly string[],
): Promise<boolean> {
  const acceptedBefore = deps.ledger.acceptMark(req.key);
  try {
    await deps.dispatch(req);
    return true;
  } catch (err) {
    // 2026-12-24 (s17 review round 2, §4): a missed ack after chat.send accepted the key leaves it to chat.send's
    // hooks. One that chat.send never accepted has no holder and no clock: it goes back to `waiting`.
    if (
      isAckTimeout(err) &&
      (req.kind !== "self" || deps.ledger.acceptMark(req.key) !== acceptedBefore)
    ) {
      return true;
    }
    deps.ledger.runEnded(req.key, { ok: false, error: String(err) });
    for (const key of covered) {
      deps.ledger.markWaiting(key, "dispatch-failed", { error: String(err) });
    }
    deps.log.warn(`[prompt-ledger] dispatch failed key=${req.key}: ${String(err)}`);
    return false;
  }
}

/**
 * 2026-12-24 (s17 review round 2, §1a): waits only for recovery's pass on this session, which may still dispatch a
 * resume. The handed-over wakes never reached the worker (handsOverAsItself), so no resume can answer them; this keeps
 * the order recovery already had. False when the wait ran out.
 */
async function waitForRecovery(deps: LedgerReplayDeps, sessionKey: string): Promise<boolean> {
  for (let waited = 0; waited <= LEDGER_IDLE_WAIT_MAX_MS; waited += LEDGER_IDLE_POLL_MS) {
    if (!deps.recoveryPending(sessionKey)) {
      return true;
    }
    await deps.sleep(LEDGER_IDLE_POLL_MS);
  }
  return false;
}

async function paySession(
  deps: LedgerReplayDeps,
  sessionKey: string,
  carried: PromptLedgerEntry[],
  source: "boot" | "retry",
  restartedAt: number,
): Promise<PayResult> {
  const out = emptyPay();
  const ledger = deps.ledger;
  // A kept CLI answer can finish before the gateway starts the wake. Check its
  // receipt again after each wait, including waits between individual dispatches.
  // 2026-12-24 (s17 review round 2, §1c): a key a holder still has (re-dispatched and not given back) is not this
  // pay's: never waited on, deferred or sent again. Read again after every wait.
  const pending = (key: string) => {
    const entry = ledger.get(key);
    if (entry && hasBackgroundNoReply(entry)) {
      if (ledger.settle(key, "background-no-reply")) {
        out.settled += 1;
      }
      return undefined;
    }
    return entry && !ledger.isInFlight(key) ? entry : undefined;
  };
  const freshOf = (list: readonly PromptLedgerEntry[]) =>
    list.map((e) => pending(e.key)).filter((e): e is PromptLedgerEntry => e !== undefined);

  // Checked again after the idle wait: a newer reminder can fire while the pay waits (review N5).
  const settleStaleReminders = (entries: readonly PromptLedgerEntry[]) => {
    const reminders = entries.filter((e) => parseReminderKey(e.key) !== null);
    if (reminders.length === 0) {
      return;
    }
    const state = deps.readReminderState?.() ?? null;
    const ledgerKeys = ledger.list().map((e) => e.key);
    for (const e of reminders) {
      const outcome = staleReminderOutcome(e.key, ledgerKeys, state, e.sessionKey);
      if (outcome && ledger.settle(e.key, outcome)) {
        out.settled += 1;
      }
    }
  };
  settleStaleReminders(carried);
  const remaining = freshOf(carried);
  if (!remaining.length) {
    return out;
  }
  const servedRows = (entries: readonly PromptLedgerEntry[]) =>
    entries.some((entry) => !isBackgroundWake(entry.key)) ? deps.readTranscript(sessionKey) : null;
  const firstRows = servedRows(remaining);
  const first = settleProven(deps, sessionKey, remaining, firstRows);
  out.settled += first.settled;
  if (first.open.length === 0) {
    return out;
  }
  // 2026-12-13: a Fractal is never quoted into a catch-up message. Its prompt is the reflection's whole
  // brief, and only its own key draws its card: it is always sent again as itself.
  const fractalParent = fractalParentOfSessionKey(sessionKey);
  // Owner and ticket prompts only on the boot pass: the ones a restart carried over (round 3, item 3).
  const carriedHandsOver = (e: PromptLedgerEntry, rows: readonly unknown[] | null) =>
    source === "boot" && carriedHandsOverAsItself(e, fractalParent !== null, rows);
  const handsOver = (e: PromptLedgerEntry, rows: readonly unknown[] | null) =>
    (handsOverAsItself(e, fractalParent !== null, rows) && isOverdue(e, deps.now())) ||
    carriedHandsOver(e, rows);

  /** Returns the entries that stopped being eligible while recovery was awaited: they take the idle gate. */
  async function handOver(entries: PromptLedgerEntry[]): Promise<PromptLedgerEntry[]> {
    if (!(await waitForRecovery(deps, sessionKey))) {
      for (const e of freshOf(entries)) {
        ledger.deferToRetry(e.key, "recovery-pending");
        out.left += 1;
      }
      deps.log.info(
        `[prompt-ledger] session=${sessionKey} recovery still pending after ${LEDGER_IDLE_WAIT_MAX_MS}ms; left for retry`,
      );
      return [];
    }
    // Recovery may have settled some while we waited (review §1a): read the proof again.
    const live = freshOf(entries);
    const rows = servedRows(live);
    const proven = settleProven(deps, sessionKey, live, rows);
    out.settled += proven.settled;
    const later: PromptLedgerEntry[] = [];
    for (const e of ownerFirst(proven.open)) {
      const now = pending(e.key);
      if (!now) {
        continue;
      }
      if (!handsOver(now, rows)) {
        later.push(now);
        continue;
      }
      if (source === "boot" && wasSentAgain(ledger, now)) {
        if (ledger.settle(now.key, "duplicate")) {
          out.settled += 1;
        }
        continue;
      }
      if (!ledger.noteRedispatch(now.key, source)) {
        continue;
      }
      // Its own key, its own params, its own turn: chat.send queues it behind the running turn
      // (agent-runner.ts never steers it, get-reply-run.ts never lets it interrupt), and its own hooks end it.
      armLedgerHandover(now.key);
      deps.log.info(
        `[prompt-ledger] handover key=${now.key} session=${sessionKey} source=${source} (${carriedHandsOver(now, rows) ? "carried over a restart" : "overdue"}, sent as itself)`,
      );
      if (
        await send(deps, { sessionKey, key: now.key, params: now.params, kind: "self", source }, [
          now.key,
        ])
      ) {
        out.dispatched += 1;
      }
    }
    return later;
  }

  async function payWhenIdle(entries: PromptLedgerEntry[]): Promise<void> {
    const keys = new Set(entries.map((e) => e.key));
    const fresh = () => freshOf(entries).filter((e) => keys.has(e.key));
    if (!fresh().every(sendsWithoutIdle)) {
      if (!(await waitForIdle(deps, sessionKey))) {
        for (const e of fresh()) {
          ledger.deferToRetry(e.key, IDLE_WAIT_RAN_OUT);
          out.left += 1;
        }
        deps.log.info(
          `[prompt-ledger] session=${sessionKey} not idle after ${LEDGER_IDLE_WAIT_MAX_MS}ms; left for retry`,
        );
        return;
      }
    }
    settleStaleReminders(fresh());
    // Recovery may have answered them while we waited.
    const rows = servedRows(fresh());
    const second = settleProven(deps, sessionKey, fresh(), rows);
    out.settled += second.settled;
    const resumed =
      source === "boot"
        ? settleResumed(deps, sessionKey, second.open, rows)
        : { open: second.open, settled: 0 };
    out.settled += resumed.settled;
    const open = resumed.open;
    if (open.length === 0) {
      return;
    }

    // A [bg-turn ...] marker anywhere in a shared catch-up would make the
    // bridge take the wake instead of sending the other prompts to the model.
    // 2026-12-24 (s17 review round 2, §5): a catch-up carries the text alone, so a prompt with a pin of its own (model,
    // effort, channel, language) or attachments dropped for size is sent again as itself and keeps them.
    const quotable = (e: PromptLedgerEntry) =>
      !isBackgroundWake(e.key) &&
      !e.params.attachments?.length &&
      !e.attachmentsDropped &&
      Object.keys(e.params).every((k) => k === "message") &&
      !fractalParent;
    const quoted: PromptLedgerEntry[] = [];
    const own: PromptLedgerEntry[] = [];
    for (const e of open) {
      const started =
        !isBackgroundWake(e.key) && rows !== null && findKeyedPromptRow(rows, e.key) >= 0;
      if (started && quotable(e)) {
        quoted.push(e);
      } else {
        own.push(e);
      }
    }

    if (quoted.length > 0) {
      const allowed = quoted.filter((e) => ledger.noteRedispatch(e.key, source));
      if (allowed.length > 0) {
        const catchupKey = buildCatchupKey(
          ledger.bootId,
          sessionKey,
          source === "retry" ? nextCatchupSerial(ledger) : undefined,
        );
        ledger.noteCatchup(
          catchupKey,
          allowed.map((e) => e.key),
        );
        deps.log.info(
          `[prompt-ledger] catch-up session=${sessionKey} prompts=${allowed.length} key=${catchupKey}`,
        );
        const message = buildCatchupMessage({ restartedAt, entries: allowed, source });
        if (
          await send(
            deps,
            { sessionKey, key: catchupKey, params: { message }, kind: "catch-up", source },
            [],
          )
        ) {
          out.catchups += 1;
        }
      }
    }

    let sentHere = 0;
    for (const e of own) {
      if ((quoted.length > 0 || sentHere > 0) && !sendsWithoutIdle(e)) {
        if (!(await waitForIdle(deps, sessionKey))) {
          for (const left of freshOf(own.slice(own.indexOf(e)))) {
            ledger.deferToRetry(left.key, IDLE_WAIT_RAN_OUT);
            out.left += 1;
          }
          break;
        }
        // Read the proof again after each wait (review round 2, §5): the turn just waited for may have answered it.
        const cur = pending(e.key);
        if (!cur) {
          continue;
        }
        const proof = settleProven(deps, sessionKey, [cur], servedRows([cur]));
        out.settled += proof.settled;
        if (proof.open.length === 0) {
          continue;
        }
      }
      if (!pending(e.key) || !ledger.noteRedispatch(e.key, source)) {
        continue;
      }
      const sent = await send(
        deps,
        { sessionKey, key: e.key, params: e.params, kind: "self", source },
        [e.key],
      );
      if (sent) {
        sentHere += 1;
        out.dispatched += 1;
        if (fractalParent) {
          // The card says it: cut by a restart, its own prompt sent again at HH:MM.
          void deps.noteFractal?.({
            decision: "resent",
            sessionKey,
            parentRunId: fractalParent,
            why: source,
          });
        }
      }
    }
  }

  // 2026-12-24 (s17 review round 2): the strict split. The handed-over wakes go first, each as itself; everything
  // else keeps the idle gate (payWhenIdle), on its own, even when no wake is left to hand over (review §5).
  const handed = first.open.filter((e) => handsOver(e, firstRows));
  const handedKeys = new Set(handed.map((e) => e.key));
  let rest = first.open.filter((e) => !handedKeys.has(e.key));
  if (handed.length > 0) {
    rest = [...rest, ...(await handOver(handed))].toSorted((x, y) => x.seq - y.seq);
  }
  if (rest.length > 0) {
    await payWhenIdle(rest);
  }
  return out;
}

function groupBySession(entries: readonly PromptLedgerEntry[]): Map<string, PromptLedgerEntry[]> {
  const out = new Map<string, PromptLedgerEntry[]>();
  for (const e of entries) {
    const list = out.get(e.sessionKey) ?? [];
    list.push(e);
    out.set(e.sessionKey, list);
  }
  return out;
}

/** Sessions a pay is running in; a retry never starts a second pay there. */
const payingSessions = new WeakMap<PromptLedger, Set<string>>();

function paying(ledger: PromptLedger): Set<string> {
  let set = payingSessions.get(ledger);
  if (!set) {
    set = new Set();
    payingSessions.set(ledger, set);
  }
  return set;
}

export type BootReplayResult = PayResult & { sessions: number; entries: number };

/** The boot replay. Safe to run twice in one boot: the second run re-dispatches nothing. */
export async function runBootReplay(deps: LedgerReplayDeps): Promise<BootReplayResult> {
  const restartedAt = deps.now();
  await Promise.race([deps.recoveryEnded(), deps.sleep(LEDGER_REPLAY_RECOVERY_WAIT_MS)]);
  const carried = deps.ledger.listCarriedOver();
  deps.log.info(`[prompt-ledger] boot: ${carried.length} entries`);
  const sessions = groupBySession(carried);
  const busy = paying(deps.ledger);
  const results = await Promise.all(
    [...sessions].map(async ([sessionKey, entries]) => {
      // 2026-12-24 (s17 review round 2, §1c): one pay per chat, the boot's too. A retry pass already paying this chat
      // finishes first; paySession then skips what it handed to a holder.
      while (busy.has(sessionKey)) {
        await deps.sleep(LEDGER_IDLE_POLL_MS);
      }
      busy.add(sessionKey);
      try {
        return await paySession(deps, sessionKey, entries, "boot", restartedAt);
      } catch (err) {
        deps.log.warn(`[prompt-ledger] boot replay failed session=${sessionKey}: ${String(err)}`);
        return emptyPay();
      } finally {
        busy.delete(sessionKey);
      }
    }),
  );
  const total: BootReplayResult = {
    ...emptyPay(),
    sessions: sessions.size,
    entries: carried.length,
  };
  for (const r of results) {
    total.dispatched += r.dispatched;
    total.catchups += r.catchups;
    total.settled += r.settled;
    total.left += r.left;
  }
  deps.log.info(
    `[prompt-ledger] boot replay complete: sessions=${total.sessions} entries=${total.entries} dispatched=${total.dispatched} catchups=${total.catchups} settled=${total.settled} left=${total.left}`,
  );
  return total;
}

/**
 * One retry pass: watch steered / backlogged entries, then pay the waiting entries now due. Returns
 * once every pay it started has ended.
 */
export async function runRetryPass(deps: LedgerReplayDeps): Promise<PayResult> {
  deps.ledger.tick();
  const due = deps.ledger.takeDueRetries();
  const total = emptyPay();
  if (due.length === 0) {
    return total;
  }
  const busy = paying(deps.ledger);
  const work: Promise<void>[] = [];
  for (const [sessionKey, entries] of groupBySession(due)) {
    if (busy.has(sessionKey)) {
      // Not IDLE_WAIT_RAN_OUT: no idle wait ran out for these, a pay is still running in their chat.
      for (const e of entries) {
        deps.ledger.markWaiting(e.key, "session-paying");
      }
      continue;
    }
    busy.add(sessionKey);
    work.push(
      paySession(deps, sessionKey, entries, "retry", deps.now())
        .then((r) => {
          total.dispatched += r.dispatched;
          total.catchups += r.catchups;
          total.settled += r.settled;
          total.left += r.left;
        })
        .catch((err) => {
          deps.log.warn(`[prompt-ledger] retry failed session=${sessionKey}: ${String(err)}`);
        })
        .finally(() => {
          busy.delete(sessionKey);
        }),
    );
  }
  await Promise.all(work);
  return total;
}

// ---- process wiring (server-startup-post-attach.ts) ----

function needsAdminScope(params: PromptLedgerParams): boolean {
  return Boolean(
    params.originatingChannel ||
    params.originatingTo ||
    params.originatingAccountId ||
    params.originatingThreadId ||
    params.systemInputProvenance ||
    params.systemProvenanceReceipt,
  );
}

/**
 * The loopback `chat.send` every wake uses (chat-queue.ts, limit-resume), with the in-process pass
 * that lets the same key past chat.send's duplicate guards (prompt-ledger.ts
 * allowLedgerRedispatch). The pass is disarmed when the call returns: chat.send has read it by its
 * ack, and a pass must never outlive its own dispatch.
 */
async function loopbackDispatch(req: LedgerDispatchRequest): Promise<void> {
  const [{ callGateway }, { ADMIN_SCOPE, WRITE_SCOPE }] = await Promise.all([
    import("./call.js"),
    import("./method-scopes.js"),
  ]);
  allowLedgerRedispatch(req.key);
  try {
    await callGateway({
      method: "chat.send",
      params: { ...req.params, sessionKey: req.sessionKey, idempotencyKey: req.key },
      timeoutMs: 30_000,
      ...(needsAdminScope(req.params) ? { scopes: [ADMIN_SCOPE, WRITE_SCOPE] } : {}),
    });
  } finally {
    disarmLedgerRedispatch(req.key);
  }
}

async function defaultDeps(log: LedgerReplayDeps["log"]): Promise<LedgerReplayDeps> {
  await loadPromptLedgerRuntime();
  const [recovery, chatQueue, sessionUtils, sessionFs] = await Promise.all([
    import("../agents/main-session-restart-recovery.js"),
    import("./chat-queue.js"),
    import("./session-utils.js"),
    import("./session-utils.fs.js"),
  ]);
  return {
    ledger: getPromptLedger(),
    dispatch: loopbackDispatch,
    cameIn: (sessionKey, since) => {
      const sessionId = sessionUtils.loadSessionEntry(sessionKey).entry?.sessionId;
      return sessionId ? bridgeCameIn(sessionId, since) : undefined;
    },
    readTranscript: (sessionKey, background) => {
      try {
        const { entry, storePath } = sessionUtils.loadSessionEntry(sessionKey);
        if (!entry?.sessionId) {
          return null;
        }
        const read = background ? sessionFs.readBackgroundWakeRows : sessionFs.readSessionMessages;
        return read(entry.sessionId, storePath, entry.sessionFile);
      } catch (err) {
        log.warn(`[prompt-ledger] transcript read failed session=${sessionKey}: ${String(err)}`);
        return null;
      }
    },
    readTree: (sessionKey) => {
      try {
        const { entry, storePath } = sessionUtils.loadSessionEntry(sessionKey);
        return entry?.sessionId
          ? sessionFs.readTranscriptTree(entry.sessionId, storePath, entry.sessionFile)
          : null;
      } catch (err) {
        log.warn(`[prompt-ledger] tree read failed session=${sessionKey}: ${String(err)}`);
        return null;
      }
    },
    readReminderState: () => {
      try {
        const dataDir = path.join(resolveStateDir(process.env), "data");
        const state = JSON.parse(
          fs.readFileSync(path.join(dataDir, "megachat-reminder.json"), "utf-8"),
        ) as ReminderState;
        try {
          state.autoRemind = JSON.parse(
            fs.readFileSync(path.join(dataDir, "recall-switch.json"), "utf-8"),
          ) as ReminderState["autoRemind"];
        } catch {
          // Missing or corrupt: global on, no chat entries (megachat-reminder.mjs readAutoRemind).
          state.autoRemind = null;
        }
        return state;
      } catch {
        return null;
      }
    },
    isIdle: chatQueue.isChatIdle,
    recoveryPending: recovery.isMainSessionRecoveryPending,
    recoveryResumed: (sessionKey) => {
      const verdict = recovery.getMainSessionRecoveryVerdict(sessionKey);
      return verdict === "resumed" || verdict === "dispatched";
    },
    recoveryEnded: recovery.whenMainSessionRecoveryPassEnded,
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms).unref?.();
      }),
    log,
    now: () => Date.now(),
    noteFractal: async (row) => {
      const { noteFractalDecision } = await import("../infra/fractal/prompt-state.js");
      await noteFractalDecision(row);
    },
  };
}

let started = false;

/**
 * FORK 2026-12-23 (bug-log `resumed-prompt-sent-again`): a run has ended. When it has answered, what rode on a turn that a restart
 * had cut, and that this run went on with, is settled at once. When the gateway stops again before the run is quite over, or before
 * the boot replay has looked (settleResumed), the next one has nothing to resume and would send those prompts again.
 */
function settleEndedResume(
  ledger: PromptLedger,
  runId: string,
  answered: boolean,
  cameIn: LedgerReplayDeps["cameIn"],
): void {
  const run = getAgentRunContext(runId);
  const goesOnWith = answered && run?.goesOn ? run.sessionKey : undefined;
  const cut = goesOnWith ? ledger.cutPrompts(goesOnWith) : [];
  for (const entry of ledger.listCarriedOver()) {
    const taken = entry.key !== runId && (entry.runId === runId || entry.hostKey === runId);
    // Told in words to go on, a run is no proof for a wake, nor for what was typed into the turn (settleResumed).
    const goesOn = cut.includes(entry.key) && !isBackgroundWake(entry.key) && !wasTypedIn(entry);
    if ((!taken && !goesOn) || ledger.isSteeredHere(entry.key)) {
      continue;
    }
    // The worker of a turn that was taken has outlived the gateway, but a kill can come before it was given what was typed in.
    const given = wasTypedIn(entry) ? cameIn?.(entry.sessionKey, lastSentAt(entry)) : undefined;
    if (given && !given.some((c) => holdsPrompt(c.text, entry))) {
      ledger.markWaiting(entry.key, NOT_HANDED_OVER);
    } else if (answered) {
      ledger.settle(entry.key, "answered");
    }
  }
}

/**
 * FORK 2026-12-20: a resumed turn names the frozen run it takes on its lifecycle start (tinker bridge,
 * `resumesRunId`). The ledger moves what rode on that run onto the new one (PromptLedger.noteResumed).
 * FORK 2026-12-23 (bug-log `stopped-prompt-sent-again`): every other start may be the turn of prompts that waited in the queue
 * (PromptLedger.noteTurn). Returns the unsubscribe.
 */
export function watchResumedTurns(
  ledger: () => PromptLedger,
  subscribe: (listener: (evt: AgentEventPayload) => void) => () => void = onAgentEvent,
  cameIn?: LedgerReplayDeps["cameIn"],
): () => void {
  return subscribe((evt) => {
    if (evt.stream !== "lifecycle") {
      return;
    }
    const data = evt.data as
      | { phase?: unknown; answered?: unknown; resumesRunId?: unknown }
      | undefined;
    if (data?.phase === "end") {
      settleEndedResume(ledger(), evt.runId, data.answered === true, cameIn);
    }
    if (data?.phase !== "start") {
      return;
    }
    ledger().noteTurn(evt.runId, getAgentRunContext(evt.runId)?.promptKeys);
    if (typeof data.resumesRunId === "string" && data.resumesRunId) {
      ledger().noteResumed(evt.runId, data.resumesRunId);
    }
  });
}

/**
 * FORK 2026-12-24 (bug-log `silent-tail-settled-answered`): a turn that ran tools and then wrote only the silent token
 * says so on its final-text event (tinker bridge, `silentAfterTools` with the tool count). The ledger settles its
 * prompts `silent` and lists the session until its next turn starts (PromptLedger.noteTurnText, noteRunStarted).
 * Returns the unsubscribe.
 */
export function watchSilentEnds(
  ledger: () => PromptLedger,
  subscribe: (listener: (evt: AgentEventPayload) => void) => () => void = onAgentEvent,
): () => void {
  return subscribe((evt) => {
    if (evt.stream !== "lifecycle") {
      return;
    }
    const data = evt.data as
      | { phase?: unknown; silentAfterTools?: unknown; tools?: unknown }
      | undefined;
    if (data?.phase === "start") {
      ledger().noteRunStarted(evt.runId, evt.sessionKey);
    } else if (data?.phase === "final-text") {
      const { silentAfterTools, tools } = data;
      const silentTools =
        silentAfterTools === true && typeof tools === "number" ? tools : undefined;
      ledger().noteTurnText(evt.runId, evt.sessionKey, silentTools);
    }
  });
}

type QueuedItemKeys = { messageId?: string; promptKeys?: string[] };

/**
 * FORK 2026-12-24 (s17 review round 2, §4): a backlogged prompt ends with the follow-up operation that names it
 * (PromptLedger.followupOperationEnded) and goes back to `waiting` when its queue evicts it
 * (PromptLedger.followupPromptsDropped), each told by the queue code itself, not found by the 5-second tick. An end is
 * handled after the current task (`defer`): the drain decides whether it keeps a failed item only after the run
 * returns. By then the drain may already have run the kept item again and ended it: only the LAST operation to end
 * for a key speaks for it, so a joined batch's late failure never overrides the answer of its own retry. Returns the
 * unsubscribe.
 */
export function watchFollowupQueue(
  ledger: () => PromptLedger,
  hooks: {
    onSettled: (listener: (op: ReplyOperation) => void) => () => void;
    onDropped: (
      listener: (queueKey: string, items: readonly QueuedItemKeys[]) => void,
    ) => () => void;
    promptKeysOf: (item: QueuedItemKeys) => readonly string[];
    defer?: (fn: () => void) => void;
  },
): () => void {
  const defer =
    hooks.defer ??
    ((fn: () => void) => {
      setTimeout(fn, 0).unref?.();
    });
  const lastEnded = new Map<string, ReplyOperation>();
  const offSettled = hooks.onSettled((op) => {
    const keys = op.promptKeys ?? [];
    if (keys.length === 0) {
      return;
    }
    for (const key of keys) {
      lastEnded.set(key, op);
    }
    defer(() => {
      const own = keys.filter((key) => lastEnded.get(key) === op);
      for (const key of own) {
        lastEnded.delete(key);
      }
      if (own.length > 0) {
        ledger().followupOperationEnded(op, own);
      }
    });
  });
  const offDropped = hooks.onDropped((_queueKey, items) => {
    ledger().followupPromptsDropped(items.flatMap((item) => hooks.promptKeysOf(item)));
  });
  return () => {
    offSettled();
    offDropped();
  };
}

/**
 * Called once at gateway start, beside the main-session recovery: the boot replay, then a retry
 * tick every 5 s. `OPENCLAW_PROMPT_LEDGER=0` turns the replay and the retries off (entries are still
 * written).
 */
export function schedulePromptLedgerReplay(
  opts: { log?: LedgerReplayDeps["log"]; env?: NodeJS.ProcessEnv } = {},
): void {
  const env = opts.env ?? process.env;
  if (started || env.OPENCLAW_PROMPT_LEDGER === "0") {
    return;
  }
  started = true;
  // Before recovery dispatches its first resume: the resumed run's start event names the frozen run.
  let loaded: LedgerReplayDeps | undefined;
  watchResumedTurns(getPromptLedger, onAgentEvent, (...asked) => loaded?.cameIn?.(...asked));
  watchSilentEnds(getPromptLedger);
  void Promise.all([
    import("../auto-reply/reply/reply-run-registry.js"),
    import("../auto-reply/reply/queue/state.js"),
    import("../auto-reply/reply/queue/types.js"),
  ])
    .then(([registry, queueState, queueTypes]) => {
      watchFollowupQueue(getPromptLedger, {
        onSettled: registry.onReplyOperationSettled,
        onDropped: queueState.onFollowupItemsDropped,
        promptKeysOf: queueTypes.resolveFollowupRunPromptKeys,
      });
    })
    .catch((err) => {
      createSubsystemLogger("gateway").warn(
        `[prompt-ledger] follow-up watch could not start: ${String(err)}`,
      );
    });
  // Same process only. Neither chat.send nor transcript text can issue a receipt.
  (globalThis as Record<symbol, unknown>)[Symbol.for("openclaw.promptLedger.backgroundNoReply")] = (
    wake: Parameters<PromptLedger["noteBackgroundNoReply"]>[0],
  ) => getPromptLedger().noteBackgroundNoReply(wake);
  const log = opts.log ?? createSubsystemLogger("gateway");
  void defaultDeps(log)
    .then((deps) => {
      loaded = deps;
      void runBootReplay(deps).catch((err) => {
        log.warn(`[prompt-ledger] boot replay failed: ${String(err)}`);
      });
      // Not awaited: a pay can wait up to 30 minutes for its session to go idle, and the steered /
      // backlogged watch must keep ticking meanwhile. A session already being paid is skipped.
      setInterval(() => {
        void runRetryPass(deps).catch((err) =>
          log.warn(`[prompt-ledger] retry pass failed: ${String(err)}`),
        );
      }, LEDGER_TICK_MS).unref?.();
    })
    .catch((err) => {
      log.warn(`[prompt-ledger] replay could not start: ${String(err)}`);
    });
}
