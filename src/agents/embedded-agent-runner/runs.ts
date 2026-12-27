import {
  drainForRestart,
  outlivesRestart,
  registerRestartDrainParticipant,
  type RestartDrainReport,
} from "../../infra/restart-drain.js";
import {
  diagnosticLogger as diag,
  logMessageQueued,
  logSessionStateChange,
} from "../../logging/diagnostic.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { normalizeOptionalString } from "../../shared/string-coerce.js";
import type { BoundaryPauseGate } from "./boundary-pause.js";
import { tryInflightSteer } from "./inflight-steer-hook.js";
import { steerPromptKey } from "./run/steer-message.js";

type EmbeddedPiQueueHandle = {
  /** `promptKeys`: every buffered caller's key, in arrival order (FORK 2026-10-05). */
  queueMessage: (text: string, opts?: { promptKeys?: readonly string[] }) => Promise<void>;
  /**
   * FORK 2026-10-05 (bug-log `steer-written-twice`): the run persists a queued message itself, keyed,
   * when it injects it (the embedded pi runner, run/steer-message.ts). The steer's delivery callback
   * then writes no row of its own: two writers made the prompt show twice.
   */
  persistsSteeredPrompt?: boolean;
  isStreaming: () => boolean;
  isCompacting: () => boolean;
  abort: () => void;
  /** FORK 2026-09-29 (lifecycles.md L4b): hold the run at its next model-call boundary. */
  boundaryPause?: Pick<BoundaryPauseGate, "state" | "requestPause" | "release">;
  /** The run's provider; the cc-bridge's runs are drained by the bridge, per API call. */
  provider?: string;
};

export type ActiveEmbeddedRunSnapshot = {
  transcriptLeafId: string | null;
  messages?: unknown[];
  inFlightPrompt?: string;
};

type EmbeddedRunWaiter = {
  resolve: (ended: boolean) => void;
  timer: NodeJS.Timeout;
};

export type EmbeddedRunModelSwitchRequest = {
  provider: string;
  model: string;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
};

/**
 * Use global singleton state so busy/streaming checks stay consistent even
 * when the bundler emits multiple copies of this module into separate chunks.
 */
const EMBEDDED_RUN_STATE_KEY = Symbol.for("openclaw.embeddedRunState");

// FORK: sessionIdsByKey maps session-key → sessionId so cross-session routing
// can resolve a live run by either handle. Upstream doesn't track this on the
// singleton, so every merge drops it; restored here and in the initializer.
const embeddedRunState = resolveGlobalSingleton(EMBEDDED_RUN_STATE_KEY, () => ({
  activeRuns: new Map<string, EmbeddedPiQueueHandle>(),
  snapshots: new Map<string, ActiveEmbeddedRunSnapshot>(),
  sessionIdsByKey: new Map<string, string>(),
  waiters: new Map<string, Set<EmbeddedRunWaiter>>(),
  modelSwitchRequests: new Map<string, EmbeddedRunModelSwitchRequest>(),
}));
const ACTIVE_EMBEDDED_RUNS =
  embeddedRunState.activeRuns ??
  (embeddedRunState.activeRuns = new Map<string, EmbeddedPiQueueHandle>());
const ACTIVE_EMBEDDED_RUN_SNAPSHOTS =
  embeddedRunState.snapshots ??
  (embeddedRunState.snapshots = new Map<string, ActiveEmbeddedRunSnapshot>());
const ACTIVE_EMBEDDED_RUN_SESSION_IDS_BY_KEY =
  embeddedRunState.sessionIdsByKey ??
  (embeddedRunState.sessionIdsByKey = new Map<string, string>());
const EMBEDDED_RUN_WAITERS =
  embeddedRunState.waiters ??
  (embeddedRunState.waiters = new Map<string, Set<EmbeddedRunWaiter>>());
const EMBEDDED_RUN_MODEL_SWITCH_REQUESTS =
  embeddedRunState.modelSwitchRequests ??
  (embeddedRunState.modelSwitchRequests = new Map<string, EmbeddedRunModelSwitchRequest>());

// FORK: Batch multiple steered messages into a single injection.
// Messages arriving within the debounce window are concatenated with
// double-newline separators and steered as one combined user message.
const STEER_DEBOUNCE_MS = 300;
// FORK (2026-08-28): The debounce timer resets on EVERY new message, so a fast
// typist could postpone injection indefinitely. Cap the total wait from the
// FIRST buffered message: 5 debounce windows (1500 ms) is long enough to batch
// a burst of quick follow-ups, short enough that the injection still lands
// within the current tool round instead of drifting behind the whole turn.
const STEER_MAX_WAIT_MS = 1_500;

// FORK (2026-08-28): A buffered user message must NEVER vanish. The caller can
// hand the buffer a fallback that re-delivers the text as a NEW follow-up turn
// (agent-runner owns the followup-queue context this registry doesn't have);
// when the run ends before the flush timer fires, the fallback — not the
// void — gets the text.
// FORK 2026-09-24 (TINKER_UI_DESIGN_BIBLE/prompt-queue.md §7 G3): `promptKeys` is EVERY buffered
// caller's prompt key, in arrival order and deduplicated, not only the last caller's. The surviving
// fallback belongs to the LAST caller and re-delivers the combined text of all of them; without the
// list, the earlier callers' prompts rode that follow-up under the last caller's key alone.
type SteerDeliveryFallback = (texts: string[], combined: string, promptKeys: string[]) => void;
// FORK 2026-09-06: the symmetric half of onDeliveryLost. A steer that SUCCEEDS
// was, until now, completely unrecorded: the text went to the live claude-cli
// stdin and no user row was ever written, so the Tinker UI outbox (which retires
// an entry only on transcript proof) re-sent it on every reconnect until one copy
// landed while idle and ran as a duplicate turn. The caller owns transcript
// persistence, so it gets told the moment delivery actually happened.
// Mutually exclusive with SteerDeliveryFallback — never both for one buffer.
type SteerDeliveredCallback = (
  combined: string,
  via: "inflight-steer" | "next-round",
  /** `persistedByRun`: the run writes the prompt's row itself, keyed (FORK 2026-10-05). */
  info?: { persistedByRun: boolean },
) => void;
type SteerBuffer = {
  texts: string[];
  /** FORK 2026-09-24: every buffered caller's prompt key (see SteerDeliveryFallback). */
  promptKeys: string[];
  timer: NodeJS.Timeout;
  // FORK (2026-08-28): timestamp of the FIRST buffered message — anchor for
  // the max-wait cap. Deliberately not refreshed on subsequent messages.
  firstBufferedAt: number;
  fallback?: SteerDeliveryFallback;
  onDelivered?: SteerDeliveredCallback;
};
const steerBuffers = new Map<string, SteerBuffer>();

// FORK 2026-09-24 (prompt-queue.md §7 G3): add one caller's prompt keys to a buffer's list —
// trimmed, empties and repeats dropped, first arrival wins — so the list stays in arrival order.
function appendSteerPromptKeys(target: string[], keys: readonly string[] | undefined): string[] {
  for (const raw of keys ?? []) {
    const key = normalizeOptionalString(raw);
    if (key && !target.includes(key)) {
      target.push(key);
    }
  }
  return target;
}

// FORK (2026-08-28): Last-resort delivery when no live handle can take the
// buffered text. With a registered fallback the text becomes a NEW follow-up
// turn (the Claude Code shape: finish the immediate work, then resume with the
// follow-up as fresh input). Without one, fail LOUDLY — a debug line is how
// this hole stayed invisible; an ERROR carrying the message head is at least
// recoverable from the logs.
function deliverSteerBufferViaFallback(
  sessionId: string,
  buf: SteerBuffer,
  combined: string,
  reason: string,
): boolean {
  if (buf.fallback) {
    try {
      buf.fallback(buf.texts, combined, [...buf.promptKeys]);
      diag.debug(
        `steer flush: delivered via followup fallback sessionId=${sessionId} reason=${reason} chars=${combined.length}`,
      );
      return true;
    } catch (err) {
      diag.error(
        `steer flush: followup fallback threw — buffered user message LOST sessionId=${sessionId} reason=${reason} err=${String(err)} head=${JSON.stringify(combined.slice(0, 200))}`,
      );
      return false;
    }
  }
  diag.error(
    `steer flush DROPPED a buffered user message: sessionId=${sessionId} reason=${reason} messages=${buf.texts.length} chars=${combined.length} head=${JSON.stringify(combined.slice(0, 200))} — no delivery fallback registered (pass onDeliveryLost to queueEmbeddedPiMessage)`,
  );
  return false;
}

function flushSteerBuffer(sessionId: string, opts?: { runEnding?: boolean }) {
  const buf = steerBuffers.get(sessionId);
  if (!buf || buf.texts.length === 0) {
    return;
  }
  steerBuffers.delete(sessionId);
  clearTimeout(buf.timer);
  const combined = buf.texts.join("\n\n");
  // FORK (2026-08-28): The run is tearing down NOW (clearActiveEmbeddedRun).
  // Steering into a finishing worker or queueMessage()-ing a "next round" that
  // will never come are both dead letters — with a registered fallback, skip
  // the handle entirely and deliver as a NEW follow-up turn. Mutually
  // exclusive with the paths below — never both, or the message would be
  // delivered twice.
  if (opts?.runEnding && buf.fallback) {
    deliverSteerBufferViaFallback(sessionId, buf, combined, "run_ending");
    return;
  }
  // FORK P4 (in-flight steer): try to fold the message INTO the live provider
  // turn first — tinker-bridge writes it to the running claude-cli stdin, which
  // picks it up between tool rounds (like Claude Code), so it changes the
  // current answer instead of waiting for the whole turn + a separate next turn.
  // Only fall back to the pi-agent-core steeringQueue (next-round delivery) when
  // no live provider worker accepts it. Mutually exclusive — never both, or the
  // message would be delivered twice.
  if (tryInflightSteer(sessionId, combined)) {
    diag.debug(
      `steer flush: folded into live turn sessionId=${sessionId} chars=${combined.length}`,
    );
    buf.onDelivered?.(combined, "inflight-steer");
    return;
  }
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  if (!handle) {
    // FORK (2026-08-28): The run ended during the debounce window. This used
    // to be a silent drop behind a debug line — the ONE way a buffered user
    // message could vanish. Deliver as a new follow-up turn instead, or fail
    // loudly when no fallback was registered.
    deliverSteerBufferViaFallback(sessionId, buf, combined, "no_active_run");
    return;
  }
  diag.debug(
    `steer flush: sessionId=${sessionId} messages=${buf.texts.length} chars=${combined.length}`,
  );
  const promptKeys = [...buf.promptKeys];
  void handle.queueMessage(combined, { promptKeys });
  buf.onDelivered?.(combined, "next-round", {
    persistedByRun:
      handle.persistsSteeredPrompt === true && steerPromptKey(combined, promptKeys) !== undefined,
  });
}

// FORK (2026-08-28): `true` means ACCEPTED FOR DELIVERY, not yet delivered —
// the flush delivers via in-flight steer or the run's next round, and when the
// run ends first, via `opts.onDeliveryLost` as a NEW follow-up turn. Callers
// that treat `true` as "handled" and skip their own fallback should pass
// onDeliveryLost; without it a run that ends mid-debounce surfaces as a diag
// ERROR — never a silent drop. Return type stays boolean so the existing call
// sites (agent-runner steer path, subagent announce delivery, dozens of test
// mocks) keep compiling unchanged.
export function queueEmbeddedPiMessage(
  sessionId: string,
  text: string,
  opts?: {
    /**
     * FORK 2026-09-24 (prompt-queue.md §7 G3): the prompt key(s) this caller's text answers — for
     * webchat, its chat.send idempotencyKey. Kept for EVERY caller of one debounce window and
     * handed to `onDeliveryLost`, so the follow-up it enqueues can name them all.
     */
    promptKeys?: readonly string[];
    onDeliveryLost?: SteerDeliveryFallback;
    onDelivered?: SteerDeliveredCallback;
  },
): boolean {
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  if (!handle) {
    diag.debug(`queue message failed: sessionId=${sessionId} reason=no_active_run`);
    return false;
  }
  // FORK 2026-09-06 — STEER WHILE THINKING, not only while streaming.
  //
  // This used to reject the message unless the run was emitting text right now
  // (`reason=not_streaming`). That equated "can accept steering" with "is
  // mid-sentence", which is strictly narrower than the transport allows: the
  // bridge holds a long-lived `claude --input-format stream-json` child whose
  // stdin drains BETWEEN TOOL ROUNDS (worker.ts steer(); inflight-worker-registry
  // header). So a prompt typed while the agent is thinking or running tools —
  // the overwhelmingly common case — never reached flushSteerBuffer at all. It
  // returned false, agent-runner fell through to enqueue-followup, and the user
  // got the answer as a SEPARATE turn after the current one finished.
  //
  // 2026-09-06: a prompt injected while the agent is thinking behaves as in
  // Claude Code: wait for the current LLM call to finish, then add the request
  // to the ongoing context, instead of waiting for the whole answer and
  // replying out of the blue.
  //
  // Presence in ACTIVE_EMBEDDED_RUNS is the liveness signal that actually
  // matters, and it is already checked above. Dropping the streaming test cannot
  // lose a message: flushSteerBuffer still routes a tearing-down run to
  // `onDeliveryLost` (run_ending) and a refusing provider to the pi steeringQueue,
  // both of which deliver — and both mutually exclusive with a successful steer.
  // The compaction guard below stays: injecting mid-compaction is genuinely unsafe.
  if (handle.isCompacting()) {
    diag.debug(`queue message failed: sessionId=${sessionId} reason=compacting`);
    return false;
  }
  logMessageQueued({ sessionId, source: "embedded-agent-runner" });
  // FORK: Buffer the message — flush after debounce window so rapid
  // follow-up messages are combined into a single steer injection.
  const now = Date.now();
  const existing = steerBuffers.get(sessionId);
  if (existing) {
    clearTimeout(existing.timer);
    existing.texts.push(text);
    // FORK 2026-09-24 (prompt-queue.md §7 G3): unlike the callbacks below, the prompt keys are NOT
    // last-wins. Every caller's key is kept, because the surviving fallback re-delivers every
    // caller's text.
    appendSteerPromptKeys(existing.promptKeys, opts?.promptKeys);
    if (opts?.onDelivered) {
      existing.onDelivered = opts.onDelivered;
    }
    if (opts?.onDeliveryLost) {
      // FORK (2026-08-28): latest caller-supplied fallback wins — in practice
      // one session has one delivery path, so this is a refresh, not a race.
      existing.fallback = opts.onDeliveryLost;
    }
    // FORK (2026-08-28): keep debouncing for batching, but never schedule the
    // flush past the max-wait cap measured from the FIRST buffered message —
    // a steady stream of keystroke-fast messages must not postpone injection
    // indefinitely.
    const elapsedMs = now - existing.firstBufferedAt;
    const delayMs = Math.min(STEER_DEBOUNCE_MS, Math.max(0, STEER_MAX_WAIT_MS - elapsedMs));
    existing.timer = setTimeout(() => flushSteerBuffer(sessionId), delayMs);
  } else {
    steerBuffers.set(sessionId, {
      texts: [text],
      promptKeys: appendSteerPromptKeys([], opts?.promptKeys),
      timer: setTimeout(() => flushSteerBuffer(sessionId), STEER_DEBOUNCE_MS),
      firstBufferedAt: now,
      fallback: opts?.onDeliveryLost,
      onDelivered: opts?.onDelivered,
    });
  }
  return true;
}

/**
 * Abort embedded PI runs.
 *
 * - With a sessionId, aborts that single run.
 * - With no sessionId, supports targeted abort modes (for example, compacting runs only).
 */
export function abortEmbeddedPiRun(sessionId: string): boolean;
export function abortEmbeddedPiRun(
  sessionId: undefined,
  opts: { mode: "all" | "compacting"; except?: (sessionId: string) => boolean },
): boolean;
export function abortEmbeddedPiRun(
  sessionId?: string,
  opts?: { mode?: "all" | "compacting"; except?: (sessionId: string) => boolean },
): boolean {
  if (typeof sessionId === "string" && sessionId.length > 0) {
    const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
    if (!handle) {
      diag.debug(`abort failed: sessionId=${sessionId} reason=no_active_run`);
      return false;
    }
    diag.debug(`aborting run: sessionId=${sessionId}`);
    try {
      handle.abort();
    } catch (err) {
      diag.warn(`abort failed: sessionId=${sessionId} err=${String(err)}`);
      return false;
    }
    return true;
  }

  const mode = opts?.mode;
  if (mode === "compacting") {
    let aborted = false;
    for (const [id, handle] of ACTIVE_EMBEDDED_RUNS) {
      if (!handle.isCompacting()) {
        continue;
      }
      diag.debug(`aborting compacting run: sessionId=${id}`);
      try {
        handle.abort();
        aborted = true;
      } catch (err) {
        diag.warn(`abort failed: sessionId=${id} err=${String(err)}`);
      }
    }
    return aborted;
  }

  if (mode === "all") {
    let aborted = false;
    for (const [id, handle] of ACTIVE_EMBEDDED_RUNS) {
      if (opts?.except?.(id)) {
        continue;
      }
      diag.debug(`aborting run: sessionId=${id}`);
      try {
        handle.abort();
        aborted = true;
      } catch (err) {
        diag.warn(`abort failed: sessionId=${id} err=${String(err)}`);
      }
    }
    return aborted;
  }

  return false;
}

export function isEmbeddedPiRunActive(sessionId: string): boolean {
  const active = ACTIVE_EMBEDDED_RUNS.has(sessionId);
  if (active) {
    diag.debug(`run active check: sessionId=${sessionId} active=true`);
  }
  return active;
}

export function isEmbeddedPiRunStreaming(sessionId: string): boolean {
  const handle = ACTIVE_EMBEDDED_RUNS.get(sessionId);
  if (!handle) {
    return false;
  }
  return handle.isStreaming();
}

export function getActiveEmbeddedRunCount(): number {
  return ACTIVE_EMBEDDED_RUNS.size;
}

export function getActiveEmbeddedRunSnapshot(
  sessionId: string,
): ActiveEmbeddedRunSnapshot | undefined {
  return ACTIVE_EMBEDDED_RUN_SNAPSHOTS.get(sessionId);
}

export function requestEmbeddedRunModelSwitch(
  sessionId: string,
  request: EmbeddedRunModelSwitchRequest,
): boolean {
  const normalizedSessionId = sessionId.trim();
  const provider = request.provider.trim();
  const model = request.model.trim();
  if (!normalizedSessionId || !provider || !model) {
    return false;
  }
  EMBEDDED_RUN_MODEL_SWITCH_REQUESTS.set(normalizedSessionId, {
    provider,
    model,
    authProfileId: normalizeOptionalString(request.authProfileId),
    authProfileIdSource: normalizeOptionalString(request.authProfileId)
      ? request.authProfileIdSource
      : undefined,
  });
  diag.debug(
    `model switch requested: sessionId=${normalizedSessionId} provider=${provider} model=${model}`,
  );
  return true;
}

export function consumeEmbeddedRunModelSwitch(
  sessionId: string,
): EmbeddedRunModelSwitchRequest | undefined {
  const normalizedSessionId = sessionId.trim();
  if (!normalizedSessionId) {
    return undefined;
  }
  const request = EMBEDDED_RUN_MODEL_SWITCH_REQUESTS.get(normalizedSessionId);
  if (request) {
    EMBEDDED_RUN_MODEL_SWITCH_REQUESTS.delete(normalizedSessionId);
  }
  return request;
}

/**
 * Wait for active embedded runs to drain.
 *
 * Used during restarts so in-flight runs can release session write locks before
 * the next lifecycle starts. If no timeout is passed, waits indefinitely.
 */
export async function waitForActiveEmbeddedRuns(
  timeoutMs?: number,
  opts?: { pollMs?: number },
): Promise<{ drained: boolean }> {
  const pollMsRaw = opts?.pollMs ?? 250;
  const pollMs = Math.max(10, Math.floor(pollMsRaw));
  if (timeoutMs !== undefined && timeoutMs <= 0) {
    return { drained: getActiveEmbeddedRunCount() === 0 };
  }
  const maxWaitMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
      ? Math.max(pollMs, Math.floor(timeoutMs))
      : undefined;

  const startedAt = Date.now();
  while (true) {
    if (ACTIVE_EMBEDDED_RUNS.size === 0) {
      return { drained: true };
    }
    const elapsedMs = Date.now() - startedAt;
    if (maxWaitMs !== undefined && elapsedMs >= maxWaitMs) {
      diag.warn(
        `wait for active embedded runs timed out: activeRuns=${ACTIVE_EMBEDDED_RUNS.size} timeoutMs=${maxWaitMs}`,
      );
      return { drained: false };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
}

/** The cc-bridge's provider id: its runs are one pi "call" per whole Claude Code turn. */
const CC_BRIDGE_PROVIDER = "claude-code";

/**
 * FORK 2026-09-29 (lifecycles.md L4b): bring every embedded run to its next model-call boundary.
 * A call already streaming finishes, its tools run, and the next call is held (boundary-pause.ts).
 * Resolves when every run is held or has ended, or when the budget runs out. The cc-bridge's runs
 * are left alone. A bridge run is ONE pi call for a whole Claude Code turn, so holding it keeps its
 * prompt from ever reaching the CLI session, and the resume prompt after the restart then refers to
 * a turn the CLI never saw. Their boundaries are the API calls inside `claude`, which the bridge
 * drains itself (tinker-bridge worker.ts holdAtBoundary).
 */
export async function drainEmbeddedRunsToBoundary(
  budgetMs: number,
  opts?: { pollMs?: number },
): Promise<RestartDrainReport> {
  const pollMs = Math.max(10, Math.floor(opts?.pollMs ?? 250));
  const deadline = Date.now() + Math.max(0, budgetMs);
  const tracked = new Map<string, EmbeddedPiQueueHandle>();
  for (const [id, handle] of ACTIVE_EMBEDDED_RUNS) {
    if (!handle.boundaryPause || handle.provider === CC_BRIDGE_PROVIDER) {
      continue;
    }
    handle.boundaryPause.requestPause();
    tracked.set(id, handle);
  }
  const held: string[] = [];
  const ended: string[] = [];
  while (tracked.size > 0) {
    for (const [id, handle] of tracked) {
      if (ACTIVE_EMBEDDED_RUNS.get(id) !== handle) {
        ended.push(id);
        tracked.delete(id);
      } else if (handle.boundaryPause?.state === "paused") {
        held.push(id);
        tracked.delete(id);
      }
    }
    if (tracked.size === 0 || Date.now() >= deadline) {
      break;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
  const unfinished = [...tracked.keys()];
  const line = `restart drain (embedded): held=${held.length} ended=${ended.length} unfinished=${unfinished.length}`;
  if (unfinished.length > 0) {
    diag.warn(`${line} — still mid-call when the budget ran out: ${unfinished.join(", ")}`);
  } else {
    diag.debug(line);
  }
  return { held, ended, unfinished };
}

/** End every run held at a boundary (an in-process restart keeps the process alive). */
export function abortHeldEmbeddedRuns(): number {
  let n = 0;
  for (const handle of ACTIVE_EMBEDDED_RUNS.values()) {
    if (handle.boundaryPause?.state === "paused") {
      try {
        handle.abort();
        n += 1;
      } catch (err) {
        diag.warn(`abort of a held run failed: ${String(err)}`);
      }
    }
  }
  return n;
}

/** What a restart that has run out of time still gives a turn to reach the end of its model call, and all of them to be held. */
const LATE_HOLD_BUDGET_MS = 500;
const LATE_HOLD_LIMIT_MS = 2_000;

/**
 * FORK 2026-12-22 (lifecycles.md L4b, bug-log `restart-kills-held-turns`): a restart has waited for the runs, and some still
 * work. A turn that outlives this process is held as at a plain stop, and its run is left alone: the next gateway goes on with
 * it. An abort would read as the user's Stop and end it for good. Every other run is ended here. So are all of them when this
 * process stays: the next server in it does not know them.
 */
export async function endRunsBeforeRestart(opts: { processStays: boolean }): Promise<void> {
  if (opts.processStays) {
    abortEmbeddedPiRun(undefined, { mode: "all" });
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    drainForRestart(LATE_HOLD_BUDGET_MS),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LATE_HOLD_LIMIT_MS);
    }),
  ]);
  clearTimeout(timer);
  abortEmbeddedPiRun(undefined, { mode: "all", except: outlivesRestart });
}

export function releaseEmbeddedRunsFromBoundary(): void {
  for (const handle of ACTIVE_EMBEDDED_RUNS.values()) {
    handle.boundaryPause?.release();
  }
}

registerRestartDrainParticipant("embedded", {
  drain: (budgetMs) => drainEmbeddedRunsToBoundary(budgetMs),
  release: releaseEmbeddedRunsFromBoundary,
});

export function waitForEmbeddedPiRunEnd(sessionId: string, timeoutMs = 15_000): Promise<boolean> {
  if (!sessionId || !ACTIVE_EMBEDDED_RUNS.has(sessionId)) {
    return Promise.resolve(true);
  }
  diag.debug(`waiting for run end: sessionId=${sessionId} timeoutMs=${timeoutMs}`);
  return new Promise((resolve) => {
    const waiters = EMBEDDED_RUN_WAITERS.get(sessionId) ?? new Set();
    const waiter: EmbeddedRunWaiter = {
      resolve,
      timer: setTimeout(
        () => {
          waiters.delete(waiter);
          if (waiters.size === 0) {
            EMBEDDED_RUN_WAITERS.delete(sessionId);
          }
          diag.warn(`wait timeout: sessionId=${sessionId} timeoutMs=${timeoutMs}`);
          resolve(false);
        },
        Math.max(100, timeoutMs),
      ),
    };
    waiters.add(waiter);
    EMBEDDED_RUN_WAITERS.set(sessionId, waiters);
    if (!ACTIVE_EMBEDDED_RUNS.has(sessionId)) {
      waiters.delete(waiter);
      if (waiters.size === 0) {
        EMBEDDED_RUN_WAITERS.delete(sessionId);
      }
      clearTimeout(waiter.timer);
      resolve(true);
    }
  });
}

function notifyEmbeddedRunEnded(sessionId: string) {
  const waiters = EMBEDDED_RUN_WAITERS.get(sessionId);
  if (!waiters || waiters.size === 0) {
    return;
  }
  EMBEDDED_RUN_WAITERS.delete(sessionId);
  diag.debug(`notifying waiters: sessionId=${sessionId} waiterCount=${waiters.size}`);
  for (const waiter of waiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(true);
  }
}

/**
 * Resolves the active embedded run's sessionId for a given session key.
 * Checks exact match first, then partial (substring) match.
 */
export function resolveActiveEmbeddedRunSessionId(sessionKey: string): string | undefined {
  if (ACTIVE_EMBEDDED_RUNS.has(sessionKey)) {
    return sessionKey;
  }
  for (const sessionId of ACTIVE_EMBEDDED_RUNS.keys()) {
    if (sessionId.includes(sessionKey) || sessionKey.includes(sessionId)) {
      return sessionId;
    }
  }
  return undefined;
}

/**
 * Ambiguity-aware variant of {@link resolveActiveEmbeddedRunSessionId}.
 *
 * The substring fallback above returns the FIRST matching run, which is Map
 * insertion order. That is fine when a session key identifies exactly one run,
 * but several UI tabs share one agent session key (e.g. every Claude Code tab
 * is `agent:main:main`), so a fuzzy match silently picks a sibling tab. Callers
 * that route a message to a specific requester must not guess: delivering a
 * subagent result into the wrong tab makes an unrelated agent act on it.
 *
 * Exact match always wins. Otherwise substring matches are counted, and a
 * unique match is returned; two or more candidates report `ambiguous` with no
 * sessionId so the caller can fail closed instead of picking one.
 */
export function resolveActiveEmbeddedRunSessionIdUnique(sessionKey: string): {
  sessionId?: string;
  ambiguous: boolean;
  candidateCount: number;
} {
  if (ACTIVE_EMBEDDED_RUNS.has(sessionKey)) {
    return { sessionId: sessionKey, ambiguous: false, candidateCount: 1 };
  }
  const matches: string[] = [];
  for (const sessionId of ACTIVE_EMBEDDED_RUNS.keys()) {
    if (sessionId.includes(sessionKey) || sessionKey.includes(sessionId)) {
      matches.push(sessionId);
    }
  }
  if (matches.length === 1) {
    return { sessionId: matches[0], ambiguous: false, candidateCount: 1 };
  }
  if (matches.length > 1) {
    diag.debug(
      `ambiguous active run for sessionKey=${sessionKey} candidates=${matches.length}; refusing to guess`,
    );
    return { ambiguous: true, candidateCount: matches.length };
  }
  return { ambiguous: false, candidateCount: 0 };
}

export function setActiveEmbeddedRun(
  sessionId: string,
  handle: EmbeddedPiQueueHandle,
  sessionKey?: string,
) {
  const wasActive = ACTIVE_EMBEDDED_RUNS.has(sessionId);
  ACTIVE_EMBEDDED_RUNS.set(sessionId, handle);
  logSessionStateChange({
    sessionId,
    sessionKey,
    state: "processing",
    reason: wasActive ? "run_replaced" : "run_started",
  });
  if (!sessionId.startsWith("probe-")) {
    diag.debug(`run registered: sessionId=${sessionId} totalActive=${ACTIVE_EMBEDDED_RUNS.size}`);
  }
}

export function updateActiveEmbeddedRunSnapshot(
  sessionId: string,
  snapshot: ActiveEmbeddedRunSnapshot,
) {
  if (!ACTIVE_EMBEDDED_RUNS.has(sessionId)) {
    return;
  }
  ACTIVE_EMBEDDED_RUN_SNAPSHOTS.set(sessionId, snapshot);
}

export function clearActiveEmbeddedRun(
  sessionId: string,
  handle: EmbeddedPiQueueHandle,
  sessionKey?: string,
) {
  if (ACTIVE_EMBEDDED_RUNS.get(sessionId) === handle) {
    // FORK: Flush any pending steer buffer before clearing the run
    // so buffered messages aren't silently lost.
    // FORK (2026-08-28): runEnding tells the flush this handle is a dead
    // letter — with a registered fallback the text becomes a NEW follow-up
    // turn instead of a queueMessage() the finished run will never read.
    const pending = steerBuffers.get(sessionId);
    if (pending) {
      clearTimeout(pending.timer);
      flushSteerBuffer(sessionId, { runEnding: true });
    }
    ACTIVE_EMBEDDED_RUNS.delete(sessionId);
    ACTIVE_EMBEDDED_RUN_SNAPSHOTS.delete(sessionId);
    EMBEDDED_RUN_MODEL_SWITCH_REQUESTS.delete(sessionId);
    logSessionStateChange({ sessionId, sessionKey, state: "idle", reason: "run_completed" });
    if (!sessionId.startsWith("probe-")) {
      diag.debug(`run cleared: sessionId=${sessionId} totalActive=${ACTIVE_EMBEDDED_RUNS.size}`);
    }
    notifyEmbeddedRunEnded(sessionId);
  } else {
    diag.debug(`run clear skipped: sessionId=${sessionId} reason=handle_mismatch`);
  }
}

export const __testing = {
  resetActiveEmbeddedRuns() {
    // FORK (2026-08-28): also drop pending steer buffers — a leftover flush
    // timer firing after reset would now log a loud DROPPED error into an
    // unrelated test.
    for (const buf of steerBuffers.values()) {
      clearTimeout(buf.timer);
    }
    steerBuffers.clear();
    for (const waiters of EMBEDDED_RUN_WAITERS.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(true);
      }
    }
    EMBEDDED_RUN_WAITERS.clear();
    ACTIVE_EMBEDDED_RUNS.clear();
    ACTIVE_EMBEDDED_RUN_SNAPSHOTS.clear();
    EMBEDDED_RUN_MODEL_SWITCH_REQUESTS.clear();
  },
};

export type { EmbeddedPiQueueHandle, SteerDeliveryFallback };
