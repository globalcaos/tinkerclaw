import crypto from "node:crypto";
/**
 * Post-restart recovery for main sessions interrupted while holding a transcript lock.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSessionContext,
  migrateSessionEntries,
  parseSessionEntries,
  type SessionEntry as TranscriptEntry,
} from "@mariozechner/pi-coding-agent";
import { resolveStateDir } from "../config/paths.js";
import {
  type SessionEntry,
  loadSessionStore,
  loadSessionStoreEntry,
  updateSessionStore,
} from "../config/sessions.js";
import { classifyAssistantOutcome, isGatewayNotice, isSentCopy } from "../fork/turn-outcome.js";
import { callGateway } from "../gateway/call.js";
import { type RestartNoticeHow, takeRestartContext } from "../gateway/restart-notice.js";
import { readSessionMessages } from "../gateway/session-utils.fs.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-events.js";
import {
  awaitBridgeReattachScan,
  bridgeReattachFor,
  wasRunStopped,
} from "../infra/bridge-reattach.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getQueueSize } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import {
  isAcpSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { deliveryContextKey } from "../utils/delivery-context.shared.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import { isDeliverableMessageChannel } from "../utils/message-channel.js";
import { planContinuation } from "./embedded-agent-runner/continuation.js";
import { resolveEmbeddedSessionLane } from "./embedded-agent-runner/lanes.js";
import { appendInterruptedRun } from "./interrupted-run-ledger.js";
import { findDanglingToolCall } from "./interrupted-run-probe.js";
import { resolveAgentSessionDirs } from "./session-dirs.js";
import type { SessionLockInspection } from "./session-write-lock.js";

const log = createSubsystemLogger("main-session-restart-recovery");

const DEFAULT_RECOVERY_DELAY_MS = 5_000;
/** How long recovery waits for the cc-bridge's adoption scan; past it, bridge chats get a prompt. */
const BRIDGE_SCAN_WAIT_MS = 20_000;
const MAX_RECOVERY_RETRIES = 3;
const RETRY_BACKOFF_MULTIPLIER = 2;

/**
 * FORK 2026-09-08 — the boot-storm window: at most ONE restart-recovery resume
 * per session per this many ms, measured from the moment a resume was
 * dispatched (`SessionEntry.lastResumeAt`).
 *
 * Measured (verified 2026-09-08): journal "resumed interrupted main session:
 * agent:main:tinker:mthk0fck" at 09-01 10:16:41 AND 10:19:25 — 2m44s apart —
 * two "[System] The gateway restarted…" rows each answered in full: ONE
 * interruption, TWO different answers. The ClawHub tab got resume rows 41 s
 * apart on 09-07; systemd logged "Scheduled restart" every 10 s on 09-03 14:12.
 * Every dispatch carried a fresh `crypto.randomUUID()` idempotencyKey, so
 * nothing downstream collapsed them, and every boot sweep re-armed the RESUMED
 * run as if it were a fresh interruption.
 *
 * Ten minutes covers a restart storm with room to spare and is longer than any
 * observed duplicate gap, while a genuine interruption after a quiet gateway is
 * a NEW incident and still resumes on the next boot. Exported so the tests
 * retune with it rather than around it.
 */
export const RESUME_COOLDOWN_MS = 10 * 60_000;

/**
 * How long ago restart recovery last dispatched a resume to this entry, or
 * undefined when it never has (entries written before `lastResumeAt` existed
 * behave exactly as before). Absolute distance on purpose: a wall-clock step
 * backwards after a resume must read as "recent", not turn the window into a
 * permanent mute — the same "permanent evidence" failure class the 2026-07-31
 * recency gate in `recoverStore` was written to close.
 */
function resumeAgeMs(entry: SessionEntry, now: number): number | undefined {
  const at = entry.lastResumeAt;
  if (typeof at !== "number" || !Number.isFinite(at)) {
    return undefined;
  }
  return Math.abs(now - at);
}

function isWithinResumeCooldown(ageMs: number | undefined): boolean {
  return ageMs !== undefined && ageMs < RESUME_COOLDOWN_MS;
}

/**
 * FORK 2026-12-11 (lifecycles.md "Prompts owed a reply (the ledger)"): what this boot's recovery
 * decided per session, read by the prompt ledger's boot replay (gateway/prompt-ledger-replay.ts) so
 * it never pays a prompt into a session recovery is still resuming. Read-only exposure: nothing in
 * recovery reads these back.
 */
export type MainRecoveryVerdict = "resumed" | "dispatched" | "failed" | "idle" | "cooldown";
const recoveryVerdicts = new Map<string, MainRecoveryVerdict>();
let recoveryRetryArmed = false;
let resolveRecoveryPassEnded: (() => void) | undefined;
const recoveryPassEnded = new Promise<void>((resolve) => {
  resolveRecoveryPassEnded = resolve;
});

/** Resolves once this process's first main-session recovery pass has ended (any result). */
export function whenMainSessionRecoveryPassEnded(): Promise<void> {
  return recoveryPassEnded;
}

export function getMainSessionRecoveryVerdict(sessionKey: string): MainRecoveryVerdict | undefined {
  return recoveryVerdicts.get(sessionKey);
}

// FORK 2026-12-11 (bug-log `ledger-replayed-ahead-of-recovery`): recovery resumes the interrupted
// sessions one at a time. On 2026-12-11 17:50 six sessions took 140 s; the ledger's boot replay stops
// waiting for the pass at 120 s, found the last session in the queue idle with no verdict, and sent
// its prompt again 11 s before recovery resumed that same turn. So while the first pass is scheduled
// and has not ended, a session with no verdict yet is pending: recovery may still reach it.
let recoveryPassScheduled = false;
let recoveryFirstPassEnded = false;

/** A start takes minutes when a channel or a service of a plugin is slow. One that fails in between never schedules the pass. */
const SLOW_START_MS = 5 * 60_000;
let recoveryExpectedUntil = 0;

/**
 * A gateway starts, in a new process or in the same one (no supervisor): what the pass before it decided is over. FORK 2026-12-23
 * (bug-log `answer-to-somebody-else`): the start notes the cut runs first and schedules the pass last. In between the channels
 * already bring what was written while the gateway was down, so the pass counts as one to come from the noting on.
 */
function expectRecoveryPass(): void {
  recoveryExpectedUntil = Date.now() + SLOW_START_MS;
  recoveryPassScheduled = false;
  recoveryFirstPassEnded = false;
  recoveryRetryArmed = false;
  recoveryVerdicts.clear();
}

/**
 * True while recovery may still send a resume into this session: its first pass is to come or has not ended, and has
 * not decided this session yet, or a failed resume will be tried again by recovery's own retry.
 */
export function isMainSessionRecoveryPending(sessionKey: string): boolean {
  const verdict = recoveryVerdicts.get(sessionKey);
  if (recoveryPassScheduled ? !recoveryFirstPassEnded : Date.now() < recoveryExpectedUntil) {
    return verdict === undefined || verdict === "failed";
  }
  return recoveryRetryArmed && verdict === "failed";
}

/** After its ack a resumed run needs some seconds until it stands in its chat's lane, more on a cold start; never this long. */
const RESUME_START_MS = 60_000;

/**
 * FORK 2026-12-22 (bug-log `heartbeat-ahead-of-recovery`): true while the turn that a restart cut in this chat goes before a
 * heartbeat: recovery has not gone on with it yet, or its run is still on the way to the chat's lane. A Stop ends that turn.
 */
export function doesCutTurnGoFirst(storePath: string, sessionKey: string): boolean {
  const entry = loadSessionStoreEntry(storePath, sessionKey);
  return (
    entry?.status === "running" &&
    (isMainSessionRecoveryPending(sessionKey) ||
      Date.now() - (entry.lastResumeAt ?? 0) < RESUME_START_MS)
  );
}

function noteRecoveryPassEnded(retryArmed: boolean): void {
  recoveryRetryArmed = retryArmed;
  recoveryFirstPassEnded = true;
  resolveRecoveryPassEnded?.();
}

/** Test seam: the pending test's inputs, set the way a boot sets them. */
export function __setMainSessionRecoveryStateForTest(state: {
  scheduled: boolean;
  firstPassEnded: boolean;
  retryArmed?: boolean;
  verdicts?: Record<string, MainRecoveryVerdict>;
}): void {
  recoveryExpectedUntil = 0;
  recoveryPassScheduled = state.scheduled;
  recoveryFirstPassEnded = state.firstPassEnded;
  recoveryRetryArmed = state.retryArmed ?? false;
  recoveryVerdicts.clear();
  for (const [key, verdict] of Object.entries(state.verdicts ?? {})) {
    recoveryVerdicts.set(key, verdict);
  }
}

function shouldSkipMainRecovery(entry: SessionEntry, sessionKey: string): boolean {
  if (typeof entry.spawnDepth === "number" && entry.spawnDepth > 0) {
    return true;
  }
  if (entry.subagentRole != null) {
    return true;
  }
  // FORK 2026-10-07: `temp:*` sessions are internal one-shots (tab namer, slug generator, Jev's
  // WOULD HAVE explainer). Nobody reads them, and the next event re-runs them. The 09:57 restart
  // sent the full resume prompt to `temp:jev-explain` because an explain run was in flight.
  if (parseAgentSessionKey(sessionKey)?.rest.startsWith("temp:")) {
    return true;
  }
  return (
    isSubagentSessionKey(sessionKey) || isCronSessionKey(sessionKey) || isAcpSessionKey(sessionKey)
  );
}

/**
 * FORK 2026-12-13 — a Fractal reflection session (`agent:<id>:fractal:<P>`). Its prompt is the reflection's whole
 * brief, and the generic resume text is not it: on 12-12 and 12-13, 13 Fractals cut by a restart got only "Resume
 * it", answered "nothing to resume", and their cards showed "Open to load the reflection." with nothing in it.
 * Recovery now sends such a session nothing. The prompt ledger holds the Fractal's own prompt and re-sends it with
 * its own key (gateway/prompt-ledger-replay.ts); when the ledger does not hold it, a `lost` row tells the page to fire
 * it again once (infra/fractal/prompt-state.ts). A held cc-bridge worker is still reattached as before: that turn goes
 * on by itself, with nothing sent.
 * After a full restart there is none to reattach: `freeze_thaw.py sweep-workers` stops every Fractal worker (rule
 * of 2026-10-19), so the ledger runs the whole reflection again, even one that had already answered (2026-12-17
 * 21:16; bug-log `fractal-rerun-after-restart`).
 */
export type FractalRecoveryDeps = {
  /** Whether the prompt ledger holds this key (it then re-sends it after the recovery pass). */
  ledgerHolds: (key: string) => boolean;
  /** Write a Fractal decision row (`lost`). */
  note: (row: { decision: "lost"; sessionKey: string; parentRunId: string }) => Promise<void>;
};

export function fractalParentOfSessionKey(sessionKey: string): string | null {
  const rest = parseAgentSessionKey(sessionKey)?.rest ?? "";
  if (!rest.startsWith("fractal:")) {
    return null;
  }
  const parent = rest.slice("fractal:".length);
  return parent && !parent.includes(":") ? parent : null;
}

async function settleCutFractal(params: {
  storePath: string;
  sessionKey: string;
  parentRunId: string;
  fractal?: FractalRecoveryDeps;
}): Promise<void> {
  const key = `fractal-${params.parentRunId}`;
  let held = false;
  try {
    held = params.fractal?.ledgerHolds(key) ?? false;
  } catch (err) {
    log.warn(`prompt ledger lookup failed for ${key}: ${String(err)}`);
  }
  await markSessionFailed({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    reason: held
      ? "Fractal cut by the restart; the prompt ledger sends its own prompt again"
      : "Fractal cut by the restart; its prompt is not in the ledger, the page fires it again",
    abortedLastRun: false,
  });
  if (!held) {
    await params.fractal?.note({
      decision: "lost",
      sessionKey: params.sessionKey,
      parentRunId: params.parentRunId,
    });
  }
}

function sessionIdFromLockPath(lockPath: string): string | undefined {
  const fileName = path.basename(lockPath);
  if (!fileName.endsWith(".jsonl.lock")) {
    return undefined;
  }
  const sessionId = fileName.slice(0, -".jsonl.lock".length).trim();
  return sessionId || undefined;
}

/**
 * FORK 2026-07-31 — resolve the on-disk transcript file for an entry so the
 * dangling-tool probe can read the RAW jsonl.
 *
 * Deliberately mirrors the two candidates that
 * `readSessionMessages(entry.sessionId, params.storePath, entry.sessionFile)`
 * already tries, in the same order. The probe MUST look at the same file the
 * recovery loop just parsed — probing a different transcript would be worse
 * than not probing at all, because it would silently disagree with the idle
 * check it is supposed to override.
 */
function resolveTranscriptPath(entry: SessionEntry, storePath: string): string | undefined {
  const sessionFile = typeof entry.sessionFile === "string" ? entry.sessionFile.trim() : "";
  if (sessionFile && fs.existsSync(sessionFile)) {
    return sessionFile;
  }
  const bySessionId = path.join(path.dirname(storePath), `${entry.sessionId}.jsonl`);
  return fs.existsSync(bySessionId) ? bySessionId : undefined;
}

type DanglingToolCall = NonNullable<ReturnType<typeof findDanglingToolCall>>;

/**
 * FORK 2026-07-31 — one shape for every ledger line so `detected` and
 * `resumed`/`resume-failed` describe the SAME incident and can be joined on
 * `toolCallId` when reading the ledger back.
 */
function buildInterruptedRunRecord(params: {
  sessionKey: string;
  entry: SessionEntry;
  dangling: DanglingToolCall;
  action: "detected" | "resumed" | "resume-failed";
}): Parameters<typeof appendInterruptedRun>[0] {
  const { dangling, entry } = params;
  return {
    ts: Date.now(),
    sessionKey: params.sessionKey,
    action: params.action,
    detector: "dangling-tinker-bridge-tool",
    sessionId: entry.sessionId,
    toolCallId: dangling.toolCallId,
    ...(dangling.runId ? { runId: dangling.runId } : {}),
    ...(dangling.name ? { toolName: dangling.name } : {}),
    ...(typeof dangling.startedAt === "number" ? { toolStartedAt: dangling.startedAt } : {}),
    ...(typeof entry.providerOverride === "string" && entry.providerOverride
      ? { provider: entry.providerOverride }
      : {}),
    ...(typeof entry.modelOverride === "string" && entry.modelOverride
      ? { model: entry.modelOverride }
      : {}),
  };
}

function getMessageRole(message: unknown): string | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const role = (message as { role?: unknown }).role;
  return typeof role === "string" ? role : undefined;
}

function isMeaningfulTailMessage(message: unknown): boolean {
  const role = getMessageRole(message);
  if (!role || role === "system") {
    return false;
  }
  // FORK 2026-09-29 (tinker-ui.md §5.8AB): readSessionMessages serves an `openclaw:prompt-error`
  // that ended its run as a display-only assistant row (session-utils.fs.ts). It is evidence the
  // run FAILED, not that it answered, so it must never count as a completed assistant tail.
  const kind = (message as { __openclaw?: { kind?: unknown } } | null)?.__openclaw?.kind;
  if (kind === "prompt-error") {
    return false;
  }
  return true;
}

function getMessageTimestampMs(message: unknown): number | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const timestamp = (message as { timestamp?: unknown }).timestamp;
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
    return timestamp;
  }
  if (typeof timestamp === "string") {
    const parsed = Date.parse(timestamp);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function isResumableTailMessage(message: unknown): boolean {
  const role = getMessageRole(message);
  return role === "user" || role === "tool" || role === "toolResult";
}

function isApprovalPendingToolResult(message: unknown): boolean {
  if (!message || typeof message !== "object" || getMessageRole(message) !== "toolResult") {
    return false;
  }
  const details = (message as { details?: unknown }).details;
  if (!details || typeof details !== "object") {
    return false;
  }
  return (details as { status?: unknown }).status === "approval-pending";
}

function resolveMainSessionResumeBlockReason(messages: unknown[]): string | null {
  const lastMeaningful = messages.toReversed().find(isMeaningfulTailMessage);
  if (!lastMeaningful || !isResumableTailMessage(lastMeaningful)) {
    return "transcript tail is not resumable";
  }
  if (isApprovalPendingToolResult(lastMeaningful)) {
    return "transcript tail is a stale approval-pending tool result";
  }
  return null;
}

/**
 * A trailing `tool_use` block with no following `tool_result` means the turn
 * was interrupted while waiting for tool execution — genuinely resumable. If
 * the assistant message were followed by its tool_result, that result (a
 * user/tool message) would be the last meaningful message instead, not this
 * assistant message — so any tool_use in the LAST assistant message is dangling.
 */
function assistantTurnHasPendingToolUse(message: unknown): boolean {
  if (getMessageRole(message) !== "assistant") {
    return false;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return false;
  }
  // Accept both the raw Anthropic name (`tool_use`) and OpenClaw's normalized
  // name (`toolCall`): recognizing more tool-block shapes only ever errs toward
  // resuming, never toward wrongly skipping a genuine mid-tool interruption.
  return content.some((block) => {
    if (block == null || typeof block !== "object") {
      return false;
    }
    const type = (block as { type?: unknown }).type;
    return type === "tool_use" || type === "toolCall";
  });
}

/**
 * FORK 2026-05-31 (the owner directive): is the session idle — i.e. did its last
 * turn already COMPLETE, so there is nothing to resume? Distinguishes the three
 * tail shapes the 2026-05-10 change collapsed into one "not resumable" verdict:
 *   - no meaningful message (empty transcript) → tinker-bridge mid-flight → NOT idle (resume)
 *   - last message is `assistant` with a trailing tool_use → interrupted → NOT idle (resume)
 *   - last message is `assistant`, text only → turn finished → IDLE (skip resume)
 *   - last message is user/tool/toolResult → genuine interruption → NOT idle (resume)
 * Returning true here is what breaks the phantom-resume loop on idle sessions.
 */
function isIdleCompletedTail(messages: unknown[], activeRunStartedAt?: number): boolean {
  // FORK 2026-12-23 (bug-log `notice-taken-for-answer`): a line that the gateway writes does not end the turn at work: "Model set
  // to …" for each prompt from a page with a chosen model, the copy of a message to a channel. One about a failure still counts.
  const besideTheTurn = (m: unknown) =>
    (isGatewayNotice(m) || isSentCopy(m)) && !classifyAssistantOutcome(m);
  const lastMeaningful = messages
    .toReversed()
    .find((m) => isMeaningfulTailMessage(m) && !besideTheTurn(m));
  if (!lastMeaningful || getMessageRole(lastMeaningful) !== "assistant") {
    return false;
  }
  if (assistantTurnHasPendingToolUse(lastMeaningful)) {
    return false;
  }
  // FORK 2026-09-29 (lifecycles.md L4b, tinker-ui.md §5.8AB): an assistant row that classifies as a
  // failure (an error or restart envelope, an abort, an empty answer) is not a completed turn. The
  // restart itself can leave one behind, the draining reply's "gateway restarting" envelope, and it
  // used to settle the interrupted chat as idle.
  if (classifyAssistantOutcome(lastMeaningful)) {
    return false;
  }
  const tailTimestamp = getMessageTimestampMs(lastMeaningful);
  if (
    typeof activeRunStartedAt === "number" &&
    Number.isFinite(activeRunStartedAt) &&
    typeof tailTimestamp === "number" &&
    tailTimestamp < activeRunStartedAt
  ) {
    return false;
  }
  return true;
}

/**
 * FORK 2026-09-04 (reported: "an automated system message appears without any
 * need, that wakes up opus to finally say that there was nothing to do"). The prompt
 * used to open with "The gateway restarted" unconditionally — including on the
 * mid-tool path, where no restart need have happened at all. Three consecutive
 * Opus turns were spent theorizing about a restart the gateway PID proved never
 * occurred. State the actual cause, and say up front that finding the work
 * already done is a valid, cheap outcome — it is the outcome we EXPECT whenever
 * a duplicate slips through.
 */
/** When this host booted, in ms since the epoch (from the kernel's uptime). */
export function hostBootedAtMs(now: number = Date.now(), uptimeS: number = os.uptime()): number {
  return now - uptimeS * 1000;
}

/**
 * FORK 2026-10-01 — a reboot is not a gateway restart. The plain resume said "The gateway
 * restarted" after a freeze and power-off as well (a work worker, interrupted 06:35, back
 * 07:13): the agent wrote that cause into a status file, and its earlier probes and /tmp files
 * were gone without it knowing why. When the interrupted turn's newest transcript entry is older
 * than this boot, the machine went down: returns the boot time, else null.
 */
export function rebootedAtMs(
  lastActivityMs: number | undefined,
  bootedAtMs: number,
): number | null {
  return lastActivityMs !== undefined && lastActivityMs < bootedAtMs ? bootedAtMs : null;
}

function newestTimestampMs(messages: unknown[]): number | undefined {
  let newest: number | undefined;
  for (const message of messages) {
    const t = getMessageTimestampMs(message);
    if (t !== undefined && (newest === undefined || t > newest)) {
      newest = t;
    }
  }
  return newest;
}

/** Local HH:MM, the way the chat shows times. */
function clockTime(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 5);
}

/**
 * The reboot wording keeps the clause "the gateway restarted and interrupted your previous turn"
 * verbatim: the Tinker UI recognises the resume notice by it (tinker-ui/src/fractal-prompt-strip.ts,
 * tinker-ui/src/system-notice.ts).
 */
export function buildResumeMessage(
  dangling?: DanglingToolCall | null,
  rebootedAt?: number | null,
): string {
  // FORK 2026-05-30 (the owner directive): the resume must be LEGIBLE. The user
  // wants a brief "here's where I'm picking up" note — which plan step, what's
  // already on disk vs. half-written — so they can see whether the restart
  // cost much work and that resume actually worked, THEN seamless continuation.
  const lost =
    rebootedAt == null
      ? ""
      : " Every process the turn started is gone; check /tmp before trusting files there.";
  const cause = dangling
    ? `[System] Your previous turn stopped while the tool \`${dangling.name ?? "unknown"}\` (${dangling.toolCallId}) was still running, so its result never arrived.` +
      (rebootedAt == null
        ? ""
        : ` The machine was shut down or rebooted meanwhile (it was back at ${clockTime(rebootedAt)}).${lost}`)
    : rebootedAt == null
      ? "[System] The gateway restarted and interrupted your previous turn."
      : `[System] The machine was shut down or rebooted (it was back at ${clockTime(rebootedAt)}), so the gateway restarted and interrupted your previous turn.${lost}`;
  return (
    `${cause} Resume it, and make the resume legible to the user:\n` +
    '1. ORIENT FIRST — post one short message (1-3 sentences) stating where you are picking up. If you have an active prefrontal plan, call prefrontal.plan.get and name the step you were on plus which artifacts are already complete on disk vs. half-finished; if there is no plan, summarize from the transcript tail what was in flight. Example shape: "Plan was already written; I was interrupted on step 3 — 3 files complete on disk, 1 half-written. Reading them and resuming."\n' +
    "2. RECOVER CONTEXT — read any half-written artifacts (and run `git status`) so you continue from the real on-disk state, not from memory.\n" +
    "3. CHECK BEFORE REDOING — this message is an instruction to CONTINUE work, so acting on it twice would do the work twice. Verify each artifact the turn owed actually on disk first. If they are all already complete, say so in one line and STOP; never re-run a deploy, a send or a delete on the strength of this message alone.\n" +
    "4. CONTINUE as if nothing happened — finish whatever is genuinely unfinished; do NOT redo steps already marked done.\n" +
    "Keep the orientation brief; its only job is to show the user where you resumed and roughly what the interruption cost."
  );
}

/**
 * FORK 2026-09-04 — the `agent` RPC does not ack until the turn is actually
 * under way, and a turn takes minutes; the 10 s call timeout is a bound on the
 * ACK, not on delivery. When it fires the prompt has already been handed to the
 * gateway (measured: three forensic dumps, one per "failed" attempt). Treating
 * that as a failure is what armed the retry that sent the same prompt three
 * times per boot, so a timeout must read as DISPATCHED — the conservative
 * direction, since a duplicate resume is an instruction to redo work while a
 * missed one only costs a turn the user can re-ask for.
 */
function isGatewayDispatchTimeout(err: unknown): boolean {
  return err instanceof Error && /gateway timeout after \d+ms/.test(err.message);
}

type ResumeVerdict = "resumed" | "dispatched" | "failed" | "idle";

export async function markSessionFailed(params: {
  storePath: string;
  sessionKey: string;
  reason: string;
  /**
   * FORK 2026-07-30 — `abortedLastRun` is not just bookkeeping: `body.ts`
   * prefixes the NEXT user turn with "The previous agent run was aborted by the
   * user. Resume carefully or ask for clarification." That copy is right for a
   * kill/abort and WRONG for a provider failure — a Grok timeout would make
   * Jarvis open the following turn asking for clarification it doesn't need.
   * Callers that are recording a *failure* (not an abort) pass `false`.
   * Defaults to `true` to preserve the 2026-05-12 surface_error behaviour.
   */
  abortedLastRun?: boolean;
}): Promise<void> {
  await updateSessionStore(
    params.storePath,
    (store) => {
      const entry = store[params.sessionKey];
      if (!entry || entry.status !== "running") {
        return;
      }
      entry.status = "failed";
      entry.abortedLastRun = params.abortedLastRun ?? true;
      entry.endedAt = Date.now();
      entry.updatedAt = entry.endedAt;
      store[params.sessionKey] = entry;
    },
    { skipMaintenance: true },
  );
  log.warn(`marked interrupted main session failed: ${params.sessionKey} (${params.reason})`);
}

/**
 * FORK 2026-05-31 — an idle session that the drain flagged `running` +
 * `abortedLastRun` (because a prior phantom resume-turn was killed by the next
 * restart) keeps re-matching the recovery gate on every boot. Clear the flags
 * so the gate stops matching and the resume loop ends. Atomic read-modify-write
 * via updateSessionStore — never clobber a stale snapshot.
 */
async function settleIdleSession(params: { storePath: string; sessionKey: string }): Promise<void> {
  await updateSessionStore(
    params.storePath,
    (store) => {
      const entry = store[params.sessionKey];
      if (!entry || entry.status !== "running") {
        return;
      }
      entry.status = "done";
      entry.abortedLastRun = false;
      entry.endedAt = Date.now();
      entry.updatedAt = entry.endedAt;
      store[params.sessionKey] = entry;
    },
    { skipMaintenance: true },
  );
}

/**
 * FORK 2026-09-29 (lifecycles.md L4b) — the visible "Gateway restarted" row in each chat recovery
 * takes up: when it paused, when recovery wrote the row, why, and the way it chose. It is posted before
 * the resume is sent, so it says "recovery pending", never that the turn runs (gateway/restart-notice.ts).
 *
 * It replaces the 2026-05-10 `chat.inject` error envelope. That one was an assistant MESSAGE: it
 * became the transcript tail, so a promptless `Agent.continue()` refused it, and the next prompt's
 * model read it. The notice is a display-only custom entry. Wording stays as before: never "retry".
 *
 * Best-effort: if it fails, recovery still proceeds.
 */
async function postRestartNotice(params: {
  sessionKey: string;
  how: RestartNoticeHow;
}): Promise<void> {
  const ctx = takeRestartContext();
  try {
    await callGateway({
      method: "chat.restartNotice",
      params: {
        sessionKey: params.sessionKey,
        how: params.how,
        ...(ctx ? { stoppedAt: ctx.stoppedAt } : {}),
        ...(ctx?.reason ? { reason: ctx.reason } : {}),
      },
      timeoutMs: 5_000,
    });
    log.info(`posted restart notice (${params.how}) to ${params.sessionKey}`);
  } catch (err) {
    log.warn(`failed to post restart notice: ${String(err)}`);
  }
}

type ResumePlan = {
  how: RestartNoticeHow;
  /** Dispatch the run with no prompt (the resume message rides along only as a fallback). */
  continueFromTranscript: boolean;
  /** False when a run already took the turn (the architect's own prompt reached a held worker). */
  dispatch: boolean;
};

/**
 * FORK 2026-09-30 (lifecycles.md L4b) — how this interrupted session comes back:
 *   - an embedded turn continues from its transcript when the transcript allows it;
 *   - a cc-bridge turn whose worker the bridge adopted, frozen mid-turn, is REATTACHED: the
 *     continued run takes the live worker's turn (src/infra/bridge-reattach.ts). FORK 2026-12-22: whatever model the
 *     session names: on Auto that is the one of the turn before (agent-command.ts takes the held turn's own);
 *   - anything else gets the resume prompt, as before (a cc-bridge turn lives in its CLI session,
 *     so without a held worker only a prompt reaches it).
 */
function planResume(
  entry: SessionEntry,
  sessionKey: string,
  transcriptPath: string | undefined,
): ResumePlan {
  const held = bridgeReattachFor(sessionKey);
  if (held) {
    return {
      how: "reattached",
      continueFromTranscript: true,
      dispatch: held.state === "pending",
    };
  }
  // FORK 2026-12-25 (bug-log `resume-on-another-model`): the turn goes on on the model it ran on, so that model's provider decides.
  const provider = entry.runModel?.provider ?? entry.providerOverride ?? entry.modelProvider;
  if (provider === "claude-code") {
    return { how: "prompted", continueFromTranscript: false, dispatch: true };
  }
  return canContinueFromTranscript(transcriptPath)
    ? { how: "continued", continueFromTranscript: true, dispatch: true }
    : { how: "prompted", continueFromTranscript: false, dispatch: true };
}

/**
 * FORK 2026-09-29 (lifecycles.md L4b) — can this embedded turn go on from its transcript, with no
 * prompt? The drain left it at a model-call boundary, so the tail is normally a tool result or the
 * user's own prompt. Planned against the same context the runner loads (buildSessionContext); the
 * runner plans again and falls back to the resume message if its answer differs.
 */
function canContinueFromTranscript(transcriptPath: string | undefined): boolean {
  if (!transcriptPath) {
    return false;
  }
  try {
    // Parsed by hand, never through SessionManager.open: that TRUNCATES a file with no session
    // header, and this check must not write.
    const entries = parseSessionEntries(fs.readFileSync(transcriptPath, "utf8"));
    const header = entries[0] as { type?: unknown; id?: unknown } | undefined;
    if (header?.type !== "session" || typeof header.id !== "string") {
      return false;
    }
    migrateSessionEntries(entries);
    const body = entries.filter((e) => e.type !== "session") as TranscriptEntry[];
    return planContinuation(buildSessionContext(body).messages).ok;
  } catch (err) {
    log.warn(`continuation check failed for ${transcriptPath}: ${String(err)}`);
    return false;
  }
}

/** A question older than this is not answered on a channel any more, only in the session (the WhatsApp plugin's own limit for late messages). */
const LATE_ANSWER_MS = 12 * 60 * 60_000;

/**
 * The runs that were under way when this gateway started, per store and session (markRunningMainSessionsAsInterrupted). A prompt
 * that comes before recovery reaches its chat writes its own address and start into the session.
 */
const cutRuns = new Map<string, Map<string, CutRun>>();
type CutRun = Pick<SessionEntry, "runAnswerTo" | "startedAt">;

/** One wait per session for all the prompts that wait for recovery's run, so that they go on in the order in which they came. */
const waitsForCutTurn = new Map<string, Promise<void>>();

/**
 * FORK 2026-12-22 (lifecycles.md L4b, bug-log `answer-to-somebody-else`): a prompt that is answered at another address than the run
 * a restart cut in this chat waits here until recovery's run is in the chat's lane; from there on it is a prompt that came while a
 * run is at work. A prompt that was first took the cut turn, and its answer with it: a question of the web page was answered on
 * somebody's phone. One with the same address does not wait: it may take the turn.
 */
export async function letCutTurnGoFirst(params: {
  storePath: string;
  sessionKey: string;
  answerTo?: DeliveryContext;
}): Promise<void> {
  const { storePath, sessionKey } = params;
  const cut = cutRuns.get(path.resolve(storePath))?.get(sessionKey);
  if (!cut || deliveryContextKey(cut.runAnswerTo) === deliveryContextKey(params.answerTo)) {
    return;
  }
  let wait = waitsForCutTurn.get(sessionKey);
  if (!wait) {
    const lane = resolveEmbeddedSessionLane(sessionKey);
    wait = (async () => {
      let until = Number.POSITIVE_INFINITY; // its minute begins when the pass is scheduled: a slow start comes to that later
      while (
        Date.now() < until &&
        getQueueSize(lane) === 0 &&
        doesCutTurnGoFirst(storePath, sessionKey)
      ) {
        if (recoveryPassScheduled && until === Number.POSITIVE_INFINITY) {
          until = Date.now() + RESUME_START_MS;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    })().finally(() => waitsForCutTurn.delete(sessionKey));
    waitsForCutTurn.set(sessionKey, wait);
  }
  await wait;
}

/**
 * FORK 2026-12-22 (lifecycles.md L4b, bug-log `phone-answer-lost-at-restart`) — the chat on a channel that the cut run would have
 * answered by itself (`SessionEntry.runAnswerTo`), as fields of an `agent` call. Nothing for any other run: the session's last
 * channel can belong to another message, and the answer to a prompt of the web page must not go to somebody's phone.
 */
function readAnswerAddress(storePath: string, sessionKey: string) {
  const atStart = cutRuns.get(path.resolve(storePath));
  const run = atStart ? atStart.get(sessionKey) : loadSessionStoreEntry(storePath, sessionKey);
  const { channel, to, accountId, threadId } = run?.runAnswerTo ?? {};
  if (!channel || !to || !isDeliverableMessageChannel(channel)) {
    return undefined;
  }
  if (Date.now() - (run?.startedAt ?? 0) > LATE_ANSWER_MS) {
    log.info(`too late to answer on ${channel}; the answer stays in the session: ${sessionKey}`);
    return undefined;
  }
  return {
    channel,
    to,
    ...(accountId ? { accountId } : {}),
    ...(threadId != null ? { threadId: String(threadId) } : {}),
  };
}

/** False once the user has stopped the chat, or another run of it has ended. */
function isStillCut(storePath: string, sessionKey: string): boolean {
  const cut = cutRuns.get(path.resolve(storePath))?.get(sessionKey);
  return (
    loadSessionStoreEntry(storePath, sessionKey)?.status === "running" &&
    !wasRunStopped(sessionKey, cut?.startedAt)
  );
}

async function resumeMainSession(params: {
  storePath: string;
  sessionKey: string;
  dangling?: DanglingToolCall | null;
  plan?: ResumePlan;
  /** Boot time when the machine went down during the turn (rebootedAtMs), else null. */
  rebootedAt?: number | null;
}): Promise<ResumeVerdict> {
  let dispatched = false;
  const plan = params.plan ?? { how: "prompted", continueFromTranscript: false, dispatch: true };
  const runId = crypto.randomUUID();
  try {
    await postRestartNotice({ sessionKey: params.sessionKey, how: plan.how });
    // FORK 2026-12-22 (bug-log `stop-lost-at-restart`): the notice can take five seconds. Meanwhile the user can stop the chat, and
    // somebody's prompt can take the turn that the bridge holds.
    const held = bridgeReattachFor(params.sessionKey);
    if (!held && !isStillCut(params.storePath, params.sessionKey)) {
      log.info(`not resuming; the session was stopped meanwhile: ${params.sessionKey}`);
      return "idle";
    }
    const dispatch = plan.dispatch && held?.state !== "claimed";
    const answerTo = readAnswerAddress(params.storePath, params.sessionKey);
    if (answerTo && dispatch) {
      // The run that goes on has the address too (session-lifecycle-state.ts stores it at its start), should a restart cut it again.
      registerAgentRunContext(runId, { sessionKey: params.sessionKey, answerTo });
    }
    const baseParams = {
      message: buildResumeMessage(params.dangling, params.rebootedAt),
      sessionKey: params.sessionKey,
      idempotencyKey: runId,
      ...(answerTo ? { ...answerTo, deliver: true, bestEffortDeliver: true } : { deliver: false }),
      lane: CommandLane.Main,
      // FORK 2026-12-22 (bug-log `daily-reset-counts-as-new`): it goes on with a turn, so it begins no new session (agent.ts).
      inputProvenance: { kind: "internal_system", sourceTool: "restart-recovery" },
      ...(plan.continueFromTranscript ? { continueFromTranscript: true } : {}),
      // FORK 2026-12-25 (bug-log `resume-on-another-model`, owner order 12-21): the cut turn goes on on the model it ran on, which
      // the gateway reads from its own store (SessionEntry.runModel). The session's pin was sent before: a caller without
      // allowModelOverride is refused it (8 of 8 resumes 12-23..12-25), and a pin is not what an Auto turn ran on: a GPT turn
      // came back on Opus.
      resumeOnRunModel: true,
    };
    try {
      if (dispatch) {
        await callGateway<{ runId: string }>({
          method: "agent",
          params: baseParams,
          timeoutMs: 10_000,
        });
      } else {
        // The architect's own prompt reached the held worker first and took its turn. Nothing is
        // sent; the bookkeeping below still settles the session.
        log.info(
          `not dispatching a resume to ${params.sessionKey}: a run already took its held turn`,
        );
      }
    } catch (err) {
      // FORK 2026-09-04 — a missed ACK is not a failed delivery; see
      // `isGatewayDispatchTimeout`. Fall through to the bookkeeping below so the
      // session is settled exactly as if the ack had arrived, and no retry
      // re-sends this prompt.
      if (isGatewayDispatchTimeout(err)) {
        dispatched = true;
        log.info(
          `resume dispatched to ${params.sessionKey} but the gateway did not ack in time; treating as dispatched, not retrying`,
        );
      } else {
        throw err;
      }
    }
    await updateSessionStore(
      params.storePath,
      (store) => {
        const entry = store[params.sessionKey];
        if (!entry) {
          return;
        }
        const now = Date.now();
        entry.abortedLastRun = false;
        entry.updatedAt = now;
        // FORK 2026-09-08 — write-once at the source: the resume prompt is out
        // the door, stamp WHEN. Reached on the acked path AND on the ack-timeout
        // path (both deliver); a hard dispatch error throws past this block, so
        // its legitimate retry is not suppressed. Read against
        // RESUME_COOLDOWN_MS by `markRunningMainSessionsAsInterrupted` and
        // `recoverStore` so the next boot can tell "this `running` entry is the
        // resume we just sent" from "this is a fresh interruption".
        entry.lastResumeAt = now;
        // FORK 2026-09-04 — remember WHICH stuck tool call we already fired a
        // resume for. A dangling `phase:'start'` record is permanent evidence
        // (nothing ever pairs it retroactively), so without this the same call
        // forces a fresh resume on every boot for the rest of the session's
        // life. Measured: one Bash call stuck at 10:25 produced six Opus turns
        // across two boots. Keyed on the toolCallId, so a genuinely NEW
        // mid-tool interruption still resumes.
        if (params.dangling) {
          entry.restartResumeToolCallId = params.dangling.toolCallId;
        }
        store[params.sessionKey] = entry;
      },
      { skipMaintenance: true },
    );
    log.info(
      dispatched
        ? `dispatched resume to interrupted main session: ${params.sessionKey}`
        : `resumed interrupted main session: ${params.sessionKey}`,
    );
    return dispatched ? "dispatched" : "resumed";
  } catch (err) {
    clearAgentRunContext(runId);
    log.warn(`failed to resume interrupted main session ${params.sessionKey}: ${String(err)}`);
    return "failed";
  }
}

/**
 * FORK 2026-05-09 — mark every status:"running" main session as interrupted
 * at gateway boot, regardless of stale-lock state. The original
 * `markRestartAbortedMainSessionsFromLocks` only fires when stale lock files
 * are detected — i.e. unclean shutdowns. But the COMMON case (graceful
 * `openclaw-restart`) releases locks cleanly during the drain window, leaving
 * sessions with `status:"running"` but no stale locks. Without marking them,
 * `recoverRestartAbortedMainSessions` skips them and the user never sees the
 * "[System] Your previous turn was interrupted ... continue" injection — the
 * interrupted prompt just dies silently.
 *
 * A session that's `status:"running"` AT BOOT is, by definition, interrupted:
 * normal session lifecycle flips status to `done` or `failed` before the
 * gateway exits cleanly. Anything still `running` was caught mid-turn.
 *
 * FORK 2026-09-08 — with ONE exception: a run that recovery itself resumed
 * less than RESUME_COOLDOWN_MS ago. That entry is `running` because OUR resume
 * is (or was) under way, not because a new turn was caught; see the guard in
 * the loop.
 */
export async function markRunningMainSessionsAsInterrupted(params: {
  sessionsDir: string;
}): Promise<{ marked: number; skipped: number }> {
  const result = { marked: 0, skipped: 0 };
  const storePath = path.join(path.resolve(params.sessionsDir), "sessions.json");
  expectRecoveryPass();
  await updateSessionStore(
    storePath,
    (store) => {
      const now = Date.now();
      const cut = new Map<string, CutRun>();
      cutRuns.set(storePath, cut);
      for (const [sessionKey, entry] of Object.entries(store)) {
        if (!entry || entry.status !== "running") {
          continue;
        }
        if (shouldSkipMainRecovery(entry, sessionKey)) {
          result.skipped++;
          continue;
        }
        cut.set(sessionKey, { runAnswerTo: entry.runAnswerTo, startedAt: entry.startedAt });
        if (entry.abortedLastRun) {
          // Already marked — recovery will pick it up.
          continue;
        }
        // FORK 2026-09-08 (measured: ONE interruption, TWO different answers —
        // see RESUME_COOLDOWN_MS). A `running` entry whose resume we dispatched
        // inside the window is not a fresh interruption: it is OUR resume's run,
        // killed by the next boot of a systemd restart storm. Marking it hands
        // `recoverStore` a second turn to resume, which is exactly how the
        // duplicate was produced. Leave it alone inside the window; past the
        // window it is an ordinary interrupted run again and is marked exactly
        // as before. The stale-lock sweep can still mark it on an unclean boot —
        // `recoverStore` applies the same window, so that path is held too.
        const ageMs = resumeAgeMs(entry, now);
        if (isWithinResumeCooldown(ageMs)) {
          log.info(
            `not re-marking ${sessionKey}: its resume was dispatched ${ageMs}ms ago (boot-storm window ${RESUME_COOLDOWN_MS}ms)`,
          );
          result.skipped++;
          continue;
        }
        entry.abortedLastRun = true;
        store[sessionKey] = entry;
        result.marked++;
      }
    },
    { skipMaintenance: true },
  );
  if (result.marked > 0) {
    log.info(
      `marked ${result.marked} interrupted main session(s) from running-at-boot state (skipped=${result.skipped})`,
    );
  }
  return result;
}

export async function markRestartAbortedMainSessionsFromLocks(params: {
  sessionsDir: string;
  cleanedLocks: SessionLockInspection[];
}): Promise<{ marked: number; skipped: number }> {
  const result = { marked: 0, skipped: 0 };
  const interruptedSessionIds = new Set(
    params.cleanedLocks
      .map((lock) => sessionIdFromLockPath(lock.lockPath))
      .filter((sessionId): sessionId is string => Boolean(sessionId)),
  );
  if (interruptedSessionIds.size === 0) {
    return result;
  }

  const storePath = path.join(path.resolve(params.sessionsDir), "sessions.json");
  await updateSessionStore(
    storePath,
    (store) => {
      for (const [sessionKey, entry] of Object.entries(store)) {
        if (!entry || entry.status !== "running") {
          continue;
        }
        if (shouldSkipMainRecovery(entry, sessionKey)) {
          result.skipped++;
          continue;
        }
        if (!interruptedSessionIds.has(entry.sessionId)) {
          continue;
        }
        entry.abortedLastRun = true;
        store[sessionKey] = entry;
        result.marked++;
      }
    },
    { skipMaintenance: true },
  );

  if (result.marked > 0) {
    log.warn(`marked ${result.marked} interrupted main session(s) from stale transcript locks`);
  }
  return result;
}

async function recoverStore(params: {
  storePath: string;
  resumedSessionKeys: Set<string>;
  fractal?: FractalRecoveryDeps;
}): Promise<{ recovered: number; failed: number; skipped: number }> {
  const result = { recovered: 0, failed: 0, skipped: 0 };
  let store: Record<string, SessionEntry>;
  try {
    store = loadSessionStore(params.storePath);
  } catch (err) {
    log.warn(`failed to load session store ${params.storePath}: ${String(err)}`);
    result.failed++;
    return result;
  }

  for (const [sessionKey, entry] of Object.entries(store).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    // FORK 2026-12-22 (bug id held-turn-left-in-window): a turn the bridge holds goes on where it was cut, without a prompt,
    // and only its run thaws the worker. So the boot-storm window does not hold it back: not here, where the sweep left
    // the session unmarked inside the window, and not below.
    const heldTurn = bridgeReattachFor(sessionKey)?.state === "pending";
    if (!entry || entry.status !== "running" || (entry.abortedLastRun !== true && !heldTurn)) {
      continue;
    }
    if (shouldSkipMainRecovery(entry, sessionKey)) {
      result.skipped++;
      continue;
    }
    if (params.resumedSessionKeys.has(sessionKey)) {
      result.skipped++;
      continue;
    }
    // FORK 2026-12-13 — never the generic resume into a Fractal session (FractalRecoveryDeps says why).
    const fractalParent = fractalParentOfSessionKey(sessionKey);
    if (fractalParent && !bridgeReattachFor(sessionKey)) {
      await settleCutFractal({
        storePath: params.storePath,
        sessionKey,
        parentRunId: fractalParent,
        fractal: params.fractal,
      });
      recoveryVerdicts.set(sessionKey, "idle");
      result.skipped++;
      continue;
    }

    let messages: unknown[];
    try {
      messages = readSessionMessages(entry.sessionId, params.storePath, entry.sessionFile);
    } catch (err) {
      log.warn(`failed to read transcript for ${sessionKey}: ${String(err)}`);
      result.failed++;
      continue;
    }

    // FORK 2026-05-10 (user directive): we no longer block resume on the tail
    // check. The original `resumeBlockReason` heuristic was designed for
    // native sessions where the agent owns the transcript; for tinker-bridge
    // sessions the agent transcript is empty mid-flight (tinker-bridge runs in
    // a subprocess), so the heuristic always returned "transcript tail is
    // not resumable" and dropped recovery on the floor. Now:
    //   - tinker-bridge sessions: the [System] continue dispatch hits tinker-bridge
    //     which spawns claude-cli with `--resume <sessionId>` from its
    //     session-map. claude-cli loads the prior conversation including
    //     the user's prompt, sees the [System] continue, and finishes.
    //   - native sessions with resumable tail: same as before — works.
    //   - native sessions with assistant tail: a complete-looking turn IS
    //     resumed via [System] continue. Edge case: completed turns get a
    //     follow-up "continue" that the model may interpret as "anything
    //     else?". Acceptable trade-off versus dropping recovery for the
    //     common tinker-bridge case.
    // The chip wording deliberately omits any "please retry" hint; we
    // promise the user we are picking up where we stopped.
    // FORK 2026-05-31 (the owner directive): do NOT resume an IDLE session whose
    // last turn already completed. The 2026-05-10 change disabled the tail
    // check entirely to keep tinker-bridge mid-flight recovery working, but that
    // also resurrected every completed session on each restart — firing a
    // phantom [System] continue at a turn with nothing to resume (the "talked
    // with no prompt" loop). isIdleCompletedTail still resumes the empty
    // transcript (tinker-bridge mid-flight) and the dangling-tool_use cases.
    // FORK 2026-07-31 (measured incident: gateway restart SIGTERMed a
    // tinker-bridge agent mid-tool; the thinking indicator vanished and no answer
    // ever arrived). The idle check below has a BLIND SPOT that no amount of
    // staring at `messages` can close, so do NOT "simplify" this probe away:
    //
    //   1. tinker-bridge does not write `tool_use` blocks into the OpenClaw
    //      transcript at all. It persists tool events as custom entries —
    //      `{type:'custom', customType:'tinker-bridge-tool',
    //        data:{runId, phase:'start'|'result', toolCallId, name, startedAt}}`
    //      (see fork/attempt-hooks.ts, appendCustomEntry).
    //   2. Production transcripts are the pi-coding-agent TREE format, and the
    //      tree branch of `readSessionMessages` emits ONLY `message` and
    //      `compaction` entries — every `custom` record is dropped. So `messages`
    //      physically cannot contain the tool call.
    //   3. At SIGTERM the assistant's already-streamed TEXT was persisted but its
    //      tool block was not, so the transcript tail is a text-only assistant
    //      message.
    //   4. `assistantTurnHasPendingToolUse` therefore finds nothing,
    //      `isIdleCompletedTail` says "idle", `settleIdleSession` flips the entry
    //      to status:'done' / abortedLastRun:false, and the recovery gate at the
    //      top of this loop stops matching FOREVER. The turn is never resumed.
    //
    // The fix reads the raw jsonl for a `phase:'start'` tinker-bridge tool record
    // with no matching `phase:'result'`. A dangling call is positive proof the
    // turn died MID-TOOL, and that outranks any tail-shape heuristic — so when it
    // is found we skip the idle branch entirely and fall through to resume.
    // `isIdleCompletedTail` itself is deliberately left untouched: it only ever
    // sees parsed `message` records, i.e. exactly the information that is missing.
    let dangling: DanglingToolCall | null = null;
    const transcriptPath = resolveTranscriptPath(entry, params.storePath);
    if (transcriptPath) {
      try {
        dangling = findDanglingToolCall(transcriptPath);
      } catch (err) {
        // A probe failure must never be worse than no probe: fall back to the
        // pre-2026-07-31 behaviour rather than dropping the session.
        log.warn(`dangling-tool probe failed for ${sessionKey}: ${String(err)}`);
      }
    }
    // FORK 2026-07-31 (adversarial review) — a dangling start is PERMANENT evidence: nothing
    // pairs it retroactively (emitToolResult needs a claude-cli tool_result echo; onTurnComplete
    // drains the buffer on EVERY exit, including aborted/timedOut/promptError). Without a recency
    // bound, ONE stale start makes settleIdleSession unreachable forever for this session key and
    // restores the 2026-05-31 phantom-resume loop. Measured: 27/295 live transcripts already carry
    // one, some 36 days old; replaying three days of real "idle" boots gave 4 false forced resumes
    // for every 2 correct ones. Only evidence from the CURRENT run may force a resume.
    //
    // POLICY: when EITHER timestamp is missing or non-finite we DROP the dangling call and fall
    // back to the pre-existing idle heuristic. That is the conservative direction — it can only
    // ever MISS a resume, never MANUFACTURE a phantom one, and it restores exactly the old
    // behaviour in the unknown case. Never invert this.
    if (
      dangling &&
      !(
        typeof dangling.startedAt === "number" &&
        Number.isFinite(dangling.startedAt) &&
        typeof entry.startedAt === "number" &&
        Number.isFinite(entry.startedAt) &&
        dangling.startedAt >= entry.startedAt
      )
    ) {
      log.info(
        `ignoring stale dangling tool call (${dangling.name ?? "unknown"} ${dangling.toolCallId}, startedAt=${dangling.startedAt ?? "unknown"}) older than the interrupted run (startedAt=${entry.startedAt ?? "unknown"}): ${sessionKey}`,
      );
      dangling = null;
    }

    // FORK 2026-09-04 (measured incident: one chat tab looped six Opus
    // turns on ONE stuck Bash call). The 2026-07-31 recency gate above bounds a
    // dangling call against `entry.startedAt` — but `startedAt` only advances
    // when a resumed run actually starts, and a resume whose ack timed out left
    // it untouched. So the gate held open and the same call forced a resume on
    // every pass, forever. This is the second, absolute bound: we fire AT MOST
    // ONE resume per toolCallId, ever. It is keyed on the call rather than on
    // elapsed time so a genuine mid-tool interruption after a long shutdown is
    // still recovered, and a genuinely new stuck call still is too — outside
    // the boot-storm window below (FORK 2026-09-08): inside RESUME_COOLDOWN_MS
    // of a dispatched resume even a NEW dangling call is that resume's own run
    // dying in the storm, and it waits for the window like everything else.
    if (dangling && entry.restartResumeToolCallId === dangling.toolCallId) {
      log.info(
        `already fired one resume for dangling tool call ${dangling.toolCallId}; not re-firing: ${sessionKey}`,
      );
      dangling = null;
    }

    // FORK 2026-09-08 — the idle branch now runs BEFORE the mid-tool ledger
    // write. The two are mutually exclusive (`dangling` vs `!dangling`, and
    // neither reassigns it), so the order is behaviourally identical — it just
    // lets the boot-storm window sit between them, where it can hold back a
    // duplicate resume WITHOUT stranding an idle session and WITHOUT opening a
    // `detected` ledger row that no `resumed`/`resume-failed` row ever closes.
    //
    // FORK 2026-12-16 (bug-log `restart-held-turn-settled-idle`) — a cc-bridge worker the boot scan
    // adopted FROZEN MID-TURN and no run has taken yet is positive proof the turn did not finish,
    // like a dangling tool call, and it outranks the tail shape. Measured: the drain froze a worker
    // while its Stop hook ran, so the answer was written but not yet saved; the tail was a
    // gateway-injected "Model reset to default" row written during the run; the idle branch settled
    // the chat, nothing thawed the worker, and the answer reached the transcript 171 s after it was
    // written, only when the next prompt took the turn. A claimed turn keeps the old path: a run
    // already holds it.
    if (!dangling && !heldTurn && isIdleCompletedTail(messages, entry.startedAt)) {
      log.info(`skipping resume; last turn already completed (idle): ${sessionKey}`);
      await settleIdleSession({ storePath: params.storePath, sessionKey });
      recoveryVerdicts.set(sessionKey, "idle");
      result.skipped++;
      continue;
    }

    // FORK 2026-09-08 (measured: ONE interruption, TWO different answers — see
    // RESUME_COOLDOWN_MS for the journal evidence). `resumeMainSession` clears
    // `abortedLastRun` but leaves `status:"running"` (the resumed run really is
    // in flight), so a restart storm's next boot found the session it had just
    // resumed, re-armed it, and this loop matched it again. The toolCallId
    // guard above remembers only the dangling-tool path; the plain "gateway
    // restarted" path had no memory of ever having resumed, and the stale-lock
    // sweep re-arms `abortedLastRun` on every unclean boot regardless. This is
    // the write-once-at-the-source bound: ONE resume per window, recorded
    // where the dispatch happens (`lastResumeAt`), not a dedup of the prompt
    // downstream.
    //
    // It sits AFTER the idle check on purpose: a resumed turn that finished
    // before the next boot has nothing to resume and still settles to done;
    // only a genuinely unfinished turn is held back. `abortedLastRun` is
    // deliberately left armed — the window DEFERS, it does not settle: the
    // interruption is real, the first boot after the window resumes it, and if
    // the user types first `body.ts` consumes the flag as before. Clearing it
    // here would discard a genuine interruption that outlives the window.
    const ageMs = resumeAgeMs(entry, Date.now());
    if (!heldTurn && isWithinResumeCooldown(ageMs)) {
      log.info(
        `skipping resume; a resume was already dispatched ${ageMs}ms ago (boot-storm window ${RESUME_COOLDOWN_MS}ms): ${sessionKey}`,
      );
      recoveryVerdicts.set(sessionKey, "cooldown");
      result.skipped++;
      continue;
    }

    // FORK 2026-12-22 (bug-log `stop-lost-at-restart`): the sessions before this one take up to ten seconds each, and the user can
    // stop this one meanwhile. A turn the bridge still holds was not stopped: another run of its chat has ended.
    if (!heldTurn && !isStillCut(params.storePath, sessionKey)) {
      log.info(`skipping resume; the session was stopped meanwhile: ${sessionKey}`);
      recoveryVerdicts.set(sessionKey, "idle");
      result.skipped++;
      continue;
    }

    if (dangling) {
      log.info(
        `interrupted mid-tool (${dangling.name ?? "unknown"} ${dangling.toolCallId}); forcing resume: ${sessionKey}`,
      );
      // appendInterruptedRun swallows its own errors, so awaiting it can never
      // break recovery. Ledger only for dangling that SURVIVED the recency gate.
      await appendInterruptedRun(
        buildInterruptedRunRecord({ sessionKey, entry, dangling, action: "detected" }),
      );
    }

    const resumeBlockReason = resolveMainSessionResumeBlockReason(messages);
    if (resumeBlockReason) {
      log.info(
        `attempting resume despite tail-check warning: ${sessionKey} (${resumeBlockReason})`,
      );
    }

    const verdict = await resumeMainSession({
      storePath: params.storePath,
      sessionKey,
      dangling,
      plan: planResume(entry, sessionKey, transcriptPath),
      rebootedAt: rebootedAtMs(newestTimestampMs(messages), hostBootedAtMs()),
    });
    const resumed = verdict === "resumed" || verdict === "dispatched";
    recoveryVerdicts.set(sessionKey, verdict);
    if (dangling) {
      // FORK 2026-07-31 — close the ledger entry opened at detection time so the
      // forced mid-tool resume is auditable end-to-end (detected → resumed /
      // resume-failed), joinable on toolCallId.
      await appendInterruptedRun(
        buildInterruptedRunRecord({
          sessionKey,
          entry,
          dangling,
          action: resumed ? "resumed" : "resume-failed",
        }),
      );
    }
    if (resumed) {
      params.resumedSessionKeys.add(sessionKey);
      result.recovered++;
    } else if (verdict === "idle") {
      result.skipped++;
    } else {
      result.failed++;
    }
  }

  return result;
}

export async function recoverRestartAbortedMainSessions(
  params: {
    stateDir?: string;
    resumedSessionKeys?: Set<string>;
    fractal?: FractalRecoveryDeps;
  } = {},
): Promise<{ recovered: number; failed: number; skipped: number }> {
  const result = { recovered: 0, failed: 0, skipped: 0 };
  const resumedSessionKeys = params.resumedSessionKeys ?? new Set<string>();
  const stateDir = params.stateDir ?? resolveStateDir(process.env);
  const sessionDirs = await resolveAgentSessionDirs(stateDir);
  // FORK 2026-09-30 (lifecycles.md L4b): a cc-bridge worker the last gateway froze mid-turn is
  // adopted by the bridge's gateway_start scan; read its list only once it is complete.
  await awaitBridgeReattachScan(BRIDGE_SCAN_WAIT_MS);

  for (const sessionsDir of sessionDirs) {
    const storeResult = await recoverStore({
      storePath: path.join(sessionsDir, "sessions.json"),
      resumedSessionKeys,
      fractal: params.fractal,
    });
    result.recovered += storeResult.recovered;
    result.failed += storeResult.failed;
    result.skipped += storeResult.skipped;
  }

  if (result.recovered > 0 || result.failed > 0) {
    log.info(
      `main-session restart recovery complete: recovered=${result.recovered} failed=${result.failed} skipped=${result.skipped}`,
    );
  }
  return result;
}

/** The gateway's own ledger and decision record; undefined when they cannot load (a cut Fractal then counts as lost). */
async function defaultFractalRecoveryDeps(): Promise<FractalRecoveryDeps | undefined> {
  try {
    const [{ getPromptLedger }, { noteFractalDecision }] = await Promise.all([
      import("../gateway/prompt-ledger.js"),
      import("../infra/fractal/prompt-state.js"),
    ]);
    return {
      ledgerHolds: (key) => getPromptLedger().get(key) !== undefined,
      note: (row) => noteFractalDecision(row),
    };
  } catch (err) {
    log.warn(`Fractal recovery deps unavailable: ${String(err)}`);
    return undefined;
  }
}

export function scheduleRestartAbortedMainSessionRecovery(
  params: {
    delayMs?: number;
    maxRetries?: number;
    stateDir?: string;
  } = {},
): void {
  const initialDelay = params.delayMs ?? DEFAULT_RECOVERY_DELAY_MS;
  const maxRetries = params.maxRetries ?? MAX_RECOVERY_RETRIES;
  const resumedSessionKeys = new Set<string>();
  expectRecoveryPass();
  recoveryPassScheduled = true;

  const attemptRecovery = (attempt: number, delay: number) => {
    setTimeout(() => {
      void defaultFractalRecoveryDeps()
        .then((fractal) =>
          recoverRestartAbortedMainSessions({
            stateDir: params.stateDir,
            resumedSessionKeys,
            fractal,
          }),
        )
        .then((result) => {
          const retry = result.failed > 0 && attempt < maxRetries;
          noteRecoveryPassEnded(retry);
          if (retry) {
            attemptRecovery(attempt + 1, delay * RETRY_BACKOFF_MULTIPLIER);
          }
        })
        .catch((err) => {
          noteRecoveryPassEnded(attempt < maxRetries);
          if (attempt < maxRetries) {
            log.warn(`main-session restart recovery failed: ${String(err)}`);
            attemptRecovery(attempt + 1, delay * RETRY_BACKOFF_MULTIPLIER);
          } else {
            log.warn(`main-session restart recovery gave up: ${String(err)}`);
          }
        });
    }, delay).unref?.();
  };

  attemptRecovery(1, initialDelay);
}
