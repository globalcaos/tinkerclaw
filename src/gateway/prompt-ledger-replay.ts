/**
 * FORK 2026-12-11 (lifecycles.md "Prompts owed a reply (the ledger)"): the boot pays what is still
 * owed, and a refused or failed prompt is tried again.
 *
 * Boot (DESIGN "Boot"): after the main-session recovery pass ends (or 120 s after scheduling), per
 * session, in `seq` order:
 *   - the transcript is the proof (invariant 3): a key whose user row a completed assistant turn
 *     follows is settled, never dispatched;
 *   - the session must be idle, with no recovery resume pending (decision 7: poll 5 s, up to 30
 *     minutes, then the entries are left `waiting` for the retry timer);
 *   - started or steered and unanswered: ONE catch-up message for the session quoting each prompt;
 *     with attachments, or never started (no user row with its key): dispatched again as itself,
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
import { isSessionsYieldToolResult } from "../agents/subagent-yield-output.js";
import { classifyAssistantOutcome } from "../fork/turn-outcome.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  allowLedgerRedispatch,
  disarmLedgerRedispatch,
  fractalParentOfSessionKey,
  getPromptLedger,
  LEDGER_CATCHUP_KEY_PREFIX,
  loadPromptLedgerRuntime,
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
  /** The served rows of the session's transcript (user rows carry their prompt key), or null. */
  readTranscript: (sessionKey: string) => unknown[] | null;
  isIdle: (sessionKey: string) => boolean;
  recoveryPending: (sessionKey: string) => boolean;
  /** True when this boot's recovery sent a resume into the session (verdict resumed / dispatched). */
  recoveryResumed?: (sessionKey: string) => boolean;
  recoveryEnded: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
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
 * makes, so the two never disagree about whether a turn finished.
 */
export function isCompletedAssistantRow(row: unknown): boolean {
  return (
    role(row) === "assistant" &&
    rowKind(row) !== "prompt-error" &&
    !hasPendingToolUse(row) &&
    classifyAssistantOutcome(row) === null
  );
}

// FORK 2026-12-13: a turn that hands its work to subagents and ends with sessions_yield answered in
// that tool's result; its assistant rows are all tool calls. Without this, a later tool-failure
// warning made the ledger replay an answered prompt and the replay spawned the workers a second time.
function completedAfter(rows: readonly unknown[], index: number): boolean {
  for (let i = index + 1; i < rows.length; i += 1) {
    if (isCompletedAssistantRow(rows[i]) || isSessionsYieldToolResult(rows[i], false)) {
      return true;
    }
  }
  return false;
}

/** Index of the user row carrying `key`, or -1 (the prompt never started). */
export function findKeyedPromptRow(rows: readonly unknown[], key: string): number {
  return rows.findIndex(
    (row) => isPromptRow(row) && (row as { idempotencyKey?: unknown }).idempotencyKey === key,
  );
}

/** Invariant 3: the key's user row is followed by a completed assistant turn. */
export function isAnsweredInTranscript(rows: readonly unknown[], key: string): boolean {
  const index = findKeyedPromptRow(rows, key);
  return index >= 0 && completedAfter(rows, index);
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
  const wanted = text.trim();
  if (!wanted) {
    return false;
  }
  const start = rows.findIndex((row) => {
    if (!isPromptRow(row)) {
      return false;
    }
    const r = row as { idempotencyKey?: unknown; supersededIdempotencyKeys?: unknown };
    return (
      r.idempotencyKey === key ||
      (Array.isArray(r.supersededIdempotencyKeys) && r.supersededIdempotencyKeys.includes(key))
    );
  });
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

/** Settle what the transcript proves answered (and, for waiting entries, duplicates). */
function settleProven(
  deps: LedgerReplayDeps,
  sessionKey: string,
  entries: PromptLedgerEntry[],
  rows: readonly unknown[] | null,
): { open: PromptLedgerEntry[]; settled: number } {
  if (!rows) {
    return { open: entries, settled: 0 };
  }
  const open: PromptLedgerEntry[] = [];
  let settled = 0;
  for (const entry of entries) {
    if (isAnsweredInTranscript(rows, entry.key)) {
      if (deps.ledger.settle(entry.key, "transcript")) {
        settled += 1;
      }
      continue;
    }
    if (
      entry.state === "waiting" &&
      isDuplicateAnsweredInTranscript(rows, entry.key, entry.params.message)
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

/** The newest user or assistant row is a completed assistant turn. */
export function lastTurnCompleted(rows: readonly unknown[]): boolean {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = role(rows[i]);
    if (r === "user" || r === "assistant") {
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
 * the worker (started, or steered into that turn) is settled when this boot's recovery resumed the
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
    if (entry.state === "started" || entry.state === "steered") {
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
 * Send one request. A missed ack is a delivered prompt (the same rule recovery follows,
 * isGatewayDispatchTimeout): chat.send's own hooks then track it. Any other error: waiting.
 */
async function send(
  deps: LedgerReplayDeps,
  req: LedgerDispatchRequest,
  covered: readonly string[],
): Promise<boolean> {
  try {
    await deps.dispatch(req);
    return true;
  } catch (err) {
    if (isAckTimeout(err)) {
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

async function paySession(
  deps: LedgerReplayDeps,
  sessionKey: string,
  carried: PromptLedgerEntry[],
  source: "boot" | "retry",
  restartedAt: number,
): Promise<PayResult> {
  const out = emptyPay();
  const ledger = deps.ledger;
  const fresh = () =>
    carried.map((e) => ledger.get(e.key)).filter((e): e is PromptLedgerEntry => e !== undefined);

  const first = settleProven(deps, sessionKey, fresh(), deps.readTranscript(sessionKey));
  out.settled += first.settled;
  if (first.open.length === 0) {
    return out;
  }
  if (!(await waitForIdle(deps, sessionKey))) {
    for (const e of fresh()) {
      ledger.deferToRetry(e.key, "session-busy");
    }
    out.left += fresh().length;
    deps.log.info(
      `[prompt-ledger] session=${sessionKey} not idle after ${LEDGER_IDLE_WAIT_MAX_MS}ms; left for retry`,
    );
    return out;
  }
  // Recovery may have answered them while we waited.
  const rows = deps.readTranscript(sessionKey);
  const second = settleProven(deps, sessionKey, fresh(), rows);
  out.settled += second.settled;
  const resumed =
    source === "boot"
      ? settleResumed(deps, sessionKey, second.open, rows)
      : { open: second.open, settled: 0 };
  out.settled += resumed.settled;
  const open = resumed.open;
  if (open.length === 0) {
    return out;
  }

  const quoted: PromptLedgerEntry[] = [];
  const own: PromptLedgerEntry[] = [];
  // 2026-12-13: a Fractal is never quoted into a catch-up message. Its prompt is the reflection's whole
  // brief, and only its own key draws its card: it is always sent again as itself.
  const fractalParent = fractalParentOfSessionKey(sessionKey);
  for (const e of open) {
    const started = rows !== null && findKeyedPromptRow(rows, e.key) >= 0;
    if (started && !e.params.attachments?.length && !fractalParent) {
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
        source === "retry" ? Math.max(...allowed.map((e) => e.attempts)) : undefined,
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

  for (const e of own) {
    if (quoted.length > 0 || out.dispatched > 0) {
      if (!(await waitForIdle(deps, sessionKey))) {
        for (const rest of own.slice(own.indexOf(e))) {
          ledger.deferToRetry(rest.key, "session-busy");
          out.left += 1;
        }
        break;
      }
    }
    if (!ledger.get(e.key) || !ledger.noteRedispatch(e.key, source)) {
      continue;
    }
    const sent = await send(
      deps,
      { sessionKey, key: e.key, params: e.params, kind: "self", source },
      [e.key],
    );
    if (sent) {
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
      for (const e of entries) {
        deps.ledger.markWaiting(e.key, "session-busy");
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
    readTranscript: (sessionKey) => {
      try {
        const { entry, storePath } = sessionUtils.loadSessionEntry(sessionKey);
        if (!entry?.sessionId) {
          return null;
        }
        return sessionFs.readSessionMessages(entry.sessionId, storePath, entry.sessionFile);
      } catch (err) {
        log.warn(`[prompt-ledger] transcript read failed session=${sessionKey}: ${String(err)}`);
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
  const log = opts.log ?? createSubsystemLogger("gateway");
  void defaultDeps(log)
    .then((deps) => {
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
