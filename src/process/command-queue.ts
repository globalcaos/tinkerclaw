import {
  diagnosticLogger as diag,
  logLaneDequeue,
  logLaneEnqueue,
} from "../logging/diagnostic-runtime.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { LanePriority } from "./lane-priority.js";
import { CommandLane } from "./lanes.js";
/**
 * Dedicated error type thrown when a queued command is rejected because
 * its lane was cleared.  Callers that fire-and-forget enqueued tasks can
 * catch (or ignore) this specific type to avoid unhandled-rejection noise.
 */
export class CommandLaneClearedError extends Error {
  constructor(lane?: string) {
    super(lane ? `Command lane "${lane}" cleared` : "Command lane cleared");
    this.name = "CommandLaneClearedError";
  }
}

/**
 * Dedicated error type thrown when a new command is rejected because the
 * gateway is currently draining for restart.
 */
export class GatewayDrainingError extends Error {
  constructor() {
    super("Gateway is draining for restart; new tasks are not accepted");
    this.name = "GatewayDrainingError";
  }
}

// Minimal in-process queue to serialize command executions.
// Default lane ("main") preserves the existing behavior. Additional lanes allow
// low-risk parallelism (e.g. cron jobs) without interleaving stdin / logs for
// the main auto-reply workflow.

// FORK 2026-12-11: the classes live in lane-priority.ts (why there, and the numbers behind them); re-exported here
// so callers of the queue need one import.
export { LanePriority };

/** A queued task gains one class per this much waiting, so background work is late, never starved. */
const PRIORITY_AGE_MS = 5 * 60_000;

type QueueEntry = {
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  enqueuedAt: number;
  warnAfterMs: number;
  onWait?: (waitMs: number, queuedAhead: number) => void;
  priority: number;
  /** FORK 2026-12-22: who the task is for (a run's session key), so a wait can be named. */
  label?: string;
  /** When the waiting line last named this entry (watchLane). */
  reportedAt?: number;
};

type LaneState = {
  lane: string;
  queue: QueueEntry[];
  activeTaskIds: Set<number>;
  maxConcurrent: number;
  draining: boolean;
  generation: number;
  /** Slots only an Owner task may take (clamped below maxConcurrent). */
  reserve: number;
  /** Priority of each active task, for the reserve check. */
  activePriority: Map<number, number>;
  /** FORK 2026-12-22: label and start of each active task, for the waiting line. */
  activeInfo: Map<number, { label?: string; since: number }>;
  /** Pumps the lane when a waiting task ages into a reserved slot (time alone never pumps). */
  wakeTimer?: ReturnType<typeof setTimeout>;
  /** Names long waits while the queue is not empty. */
  watchTimer?: ReturnType<typeof setInterval>;
};

type ActiveTaskWaiter = {
  activeTaskIds: Set<number>;
  resolve: (value: { drained: boolean }) => void;
  timeout?: ReturnType<typeof setTimeout>;
};

function isExpectedNonErrorLaneFailure(err: unknown): boolean {
  return err instanceof Error && err.name === "LiveSessionModelSwitchError";
}

/**
 * Keep queue runtime state on globalThis so every bundled entry/chunk shares
 * the same lanes, counters, and draining flag in production builds.
 */
const COMMAND_QUEUE_STATE_KEY = Symbol.for("openclaw.commandQueueState");

function getQueueState() {
  const state = resolveGlobalSingleton(COMMAND_QUEUE_STATE_KEY, () => ({
    gatewayDraining: false,
    lanes: new Map<string, LaneState>(),
    activeTaskWaiters: new Set<ActiveTaskWaiter>(),
    nextTaskId: 1,
  }));
  // Schema migration: the singleton may have been created by an older code
  // version (e.g. v2026.4.2) that did not include `activeTaskWaiters`.  After
  // a SIGUSR1 in-process restart the new code inherits the stale object via
  // `resolveGlobalSingleton` because the Symbol key already exists on
  // globalThis.  Patch the missing field so all downstream consumers see a
  // valid Set instead of `undefined`.
  if (!state.activeTaskWaiters) {
    state.activeTaskWaiters = new Set<ActiveTaskWaiter>();
  }
  return state;
}

function normalizeLane(lane: string): string {
  return lane.trim() || CommandLane.Main;
}

function getLaneDepth(state: LaneState): number {
  return state.queue.length + state.activeTaskIds.size;
}

function getLaneState(lane: string): LaneState {
  const queueState = getQueueState();
  const existing = queueState.lanes.get(lane);
  if (existing) {
    // A lane made by an older build (SIGUSR1 in-process restart keeps the singleton) lacks the priority fields.
    existing.reserve ??= 0;
    existing.activePriority ??= new Map();
    existing.activeInfo ??= new Map();
    return existing;
  }
  const created: LaneState = {
    lane,
    queue: [],
    activeTaskIds: new Set(),
    maxConcurrent: 1,
    draining: false,
    generation: 0,
    reserve: 0,
    activePriority: new Map(),
    activeInfo: new Map(),
  };
  queueState.lanes.set(lane, created);
  return created;
}

function completeTask(state: LaneState, taskId: number, taskGeneration: number): boolean {
  if (taskGeneration !== state.generation) {
    return false;
  }
  state.activeTaskIds.delete(taskId);
  state.activePriority.delete(taskId);
  state.activeInfo.delete(taskId);
  return true;
}

/**
 * Index of the queued task that should take the next free slot, or -1 when none may start now. Lowest class first;
 * a task's class drops by one per PRIORITY_AGE_MS waited (never below Owner). The queue is in enqueue order, so the
 * first entry with the lowest class is the oldest. With every task at Normal and no reserve this is FIFO.
 *
 * FORK 2026-12-22 (bug-log `sessions-lane-reserve-starves-aged-tickets`): a task that has aged to the Owner class may
 * take ONE reserved slot; the last reserved slot stays for a true Owner task. Before, aging changed only the order:
 * on 2026-12-22 08:50 six tickets filled the non-owner share, one reserved slot sat idle, and eleven tickets waited
 * up to 22 minutes (43 of 193 turns waited over 3 min that day). A borrowed slot is held until its run ends, so a
 * second owner prompt can wait behind a long ticket; the first owner prompt never does.
 */
function pickNext(state: LaneState, now: number): number {
  if (state.activeTaskIds.size >= state.maxConcurrent || state.queue.length === 0) {
    return -1;
  }
  const reserve = Math.max(0, Math.min(state.reserve, state.maxConcurrent - 1));
  let othersActive = 0;
  for (const p of state.activePriority.values()) {
    if (p !== LanePriority.Owner) {
      othersActive += 1;
    }
  }
  const othersMayStart = othersActive < state.maxConcurrent - reserve;
  const agedMayStart = othersActive < state.maxConcurrent - Math.min(reserve, 1);
  let best = -1;
  let bestRank = Number.POSITIVE_INFINITY;
  for (let i = 0; i < state.queue.length; i += 1) {
    const entry = state.queue[i];
    const aged = Math.floor(Math.max(0, now - entry.enqueuedAt) / PRIORITY_AGE_MS);
    const rank = Math.max(LanePriority.Owner, entry.priority - aged);
    if (entry.priority !== LanePriority.Owner && !othersMayStart) {
      if (rank !== LanePriority.Owner || !agedMayStart) {
        continue;
      }
    }
    if (rank < bestRank) {
      best = i;
      bestRank = rank;
    }
    // FORK 2026-12-22 (bug-log `aged-ticket-beats-owner-prompt`): a true Owner task wins a tie with a task that only
    // aged into the Owner class. Before, the first rank-0 entry in queue order won, which on a full lane is almost
    // always a ticket older than ten minutes: the owner's typed prompts waited 8–27 min in the shared lane (16:48–22:30).
    if (entry.priority === LanePriority.Owner) {
      return i;
    }
  }
  return best;
}

function hasPendingActiveTasks(taskIds: Set<number>): boolean {
  const queueState = getQueueState();
  for (const state of queueState.lanes.values()) {
    for (const taskId of state.activeTaskIds) {
      if (taskIds.has(taskId)) {
        return true;
      }
    }
  }
  return false;
}

function resolveActiveTaskWaiter(waiter: ActiveTaskWaiter, result: { drained: boolean }): void {
  const queueState = getQueueState();
  if (!queueState.activeTaskWaiters.delete(waiter)) {
    return;
  }
  if (waiter.timeout) {
    clearTimeout(waiter.timeout);
  }
  waiter.resolve(result);
}

function notifyActiveTaskWaiters(): void {
  const queueState = getQueueState();
  for (const waiter of Array.from(queueState.activeTaskWaiters)) {
    if (waiter.activeTaskIds.size === 0 || !hasPendingActiveTasks(waiter.activeTaskIds)) {
      resolveActiveTaskWaiter(waiter, { drained: true });
    }
  }
}

function drainLane(lane: string) {
  const state = getLaneState(lane);
  if (state.draining) {
    if (state.activeTaskIds.size === 0 && state.queue.length > 0) {
      diag.warn(
        `drainLane blocked: lane=${lane} draining=true active=0 queue=${state.queue.length}`,
      );
    }
    return;
  }
  state.draining = true;

  const pump = () => {
    try {
      for (;;) {
        const next = pickNext(state, Date.now());
        if (next < 0) {
          break;
        }
        const entry = state.queue.splice(next, 1)[0];
        const waitedMs = Date.now() - entry.enqueuedAt;
        if (waitedMs >= entry.warnAfterMs) {
          try {
            entry.onWait?.(waitedMs, state.queue.length);
          } catch (err) {
            diag.error(`lane onWait callback failed: lane=${lane} error="${String(err)}"`);
          }
          diag.warn(
            `lane wait exceeded: lane=${lane} waitedMs=${waitedMs} queueAhead=${state.queue.length} priority=${entry.priority}`,
          );
        }
        logLaneDequeue(lane, waitedMs, state.queue.length);
        const taskId = getQueueState().nextTaskId++;
        const taskGeneration = state.generation;
        state.activeTaskIds.add(taskId);
        state.activePriority.set(taskId, entry.priority);
        state.activeInfo.set(taskId, { label: entry.label, since: Date.now() });
        void (async () => {
          const startTime = Date.now();
          try {
            const result = await entry.task();
            const completedCurrentGeneration = completeTask(state, taskId, taskGeneration);
            if (completedCurrentGeneration) {
              notifyActiveTaskWaiters();
              diag.debug(
                `lane task done: lane=${lane} durationMs=${Date.now() - startTime} active=${state.activeTaskIds.size} queued=${state.queue.length}`,
              );
              pump();
            }
            entry.resolve(result);
          } catch (err) {
            const completedCurrentGeneration = completeTask(state, taskId, taskGeneration);
            const isProbeLane = lane.startsWith("auth-probe:") || lane.startsWith("session:probe-");
            if (!isProbeLane && !isExpectedNonErrorLaneFailure(err)) {
              diag.error(
                `lane task error: lane=${lane} durationMs=${Date.now() - startTime} error="${String(err)}"`,
              );
            } else if (!isProbeLane) {
              diag.debug(
                `lane task interrupted: lane=${lane} durationMs=${Date.now() - startTime} reason="${String(err)}"`,
              );
            }
            if (completedCurrentGeneration) {
              notifyActiveTaskWaiters();
              pump();
            }
            entry.reject(err);
          }
        })();
      }
    } finally {
      state.draining = false;
      armLaneTimers(state);
    }
  };

  pump();
}

/** A lane with no `minutes`-old entries logs nothing; one entry is named first at WAIT_NAME_AFTER_MS, then every WAIT_RENAME_MS. */
const WAIT_NAME_AFTER_MS = 3 * 60_000;
const WAIT_RENAME_MS = 5 * 60_000;
const WAIT_WATCH_EVERY_MS = 60_000;

/**
 * FORK 2026-12-22: the two timers a waiting queue needs. `wakeTimer` pumps the lane at the moment the first blocked
 * task ages into a reserved slot (pickNext runs only on an enqueue or a finished task, so time alone admitted
 * nobody). `watchTimer` names every long wait with its holders, so a prompt that sits in the queue is never silent.
 */
function armLaneTimers(state: LaneState): void {
  if (state.queue.length === 0) {
    if (state.wakeTimer) {
      clearTimeout(state.wakeTimer);
      state.wakeTimer = undefined;
    }
    if (state.watchTimer) {
      clearInterval(state.watchTimer);
      state.watchTimer = undefined;
    }
    return;
  }
  if (!state.watchTimer) {
    state.watchTimer = setInterval(() => watchLane(state.lane), WAIT_WATCH_EVERY_MS);
    state.watchTimer.unref?.();
  }
  if (state.wakeTimer || state.activeTaskIds.size >= state.maxConcurrent || state.reserve <= 0) {
    return;
  }
  const now = Date.now();
  let soonest = Number.POSITIVE_INFINITY;
  for (const entry of state.queue) {
    if (entry.priority === LanePriority.Owner) {
      continue;
    }
    const at = entry.enqueuedAt + (entry.priority - LanePriority.Owner) * PRIORITY_AGE_MS;
    if (at > now && at < soonest) {
      soonest = at;
    }
  }
  if (!Number.isFinite(soonest)) {
    return;
  }
  state.wakeTimer = setTimeout(
    () => {
      state.wakeTimer = undefined;
      drainLane(state.lane);
    },
    soonest - now + 50,
  );
  state.wakeTimer.unref?.();
}

function watchLane(lane: string): void {
  const state = getQueueState().lanes.get(lane);
  if (!state) {
    return;
  }
  if (state.queue.length === 0) {
    armLaneTimers(state);
    return;
  }
  const now = Date.now();
  const due = state.queue.filter(
    (e) =>
      now - e.enqueuedAt >= WAIT_NAME_AFTER_MS &&
      (e.reportedAt === undefined || now - e.reportedAt >= WAIT_RENAME_MS),
  );
  if (due.length === 0) {
    return;
  }
  const holders = Array.from(state.activeInfo.values())
    .map((h) => `${h.label ?? "?"}:${Math.round((now - h.since) / 60_000)}m`)
    .join(",");
  for (const entry of due) {
    entry.reportedAt = now;
    diag.warn(
      `lane waiting: lane=${lane} for=${entry.label ?? "?"} waitedMs=${now - entry.enqueuedAt} position=${state.queue.indexOf(entry) + 1}/${state.queue.length} priority=${entry.priority} active=${state.activeTaskIds.size}/${state.maxConcurrent} reserve=${state.reserve} holders=[${holders}]`,
    );
  }
}

/**
 * FORK 2026-12-22: why a session's prompt is not running yet, when it waits in a lane: `queued:<lane>:<position>/
 * <length>:<seconds>s`, the global lane before its own session lane. The stuck-session line read `phase=running`
 * for a prompt still in the queue (2026-12-22: 30 minutes, no reason shown). Undefined when nothing of it waits.
 */
export function describeQueuedSession(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) {
    return undefined;
  }
  const now = Date.now();
  let found: string | undefined;
  for (const state of getQueueState().lanes.values()) {
    const i = state.queue.findIndex((e) => e.label === sessionKey);
    if (i < 0) {
      continue;
    }
    const text = `queued:${state.lane}:${i + 1}/${state.queue.length}:${Math.round((now - state.queue[i].enqueuedAt) / 1000)}s`;
    if (!state.lane.startsWith("session:")) {
      return text;
    }
    found ??= text;
  }
  return found;
}

/**
 * Mark gateway as draining for restart so new enqueues fail fast with
 * `GatewayDrainingError` instead of being silently killed on shutdown.
 */
export function markGatewayDraining(): void {
  getQueueState().gatewayDraining = true;
}

/** Does this process take no more tasks, because a restart waits for the ones at work? */
export function isGatewayDraining(): boolean {
  return getQueueState().gatewayDraining;
}

export function setCommandLaneConcurrency(lane: string, maxConcurrent: number) {
  const cleaned = normalizeLane(lane);
  const state = getLaneState(cleaned);
  state.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
  drainLane(cleaned);
}

/** FORK 2026-12-11: keep `reserve` of the lane's slots for Owner tasks (clamped to leave one for the rest). */
export function setCommandLaneReserve(lane: string, reserve: number) {
  const cleaned = normalizeLane(lane);
  const state = getLaneState(cleaned);
  state.reserve = Math.max(0, Math.floor(reserve));
  drainLane(cleaned);
}

export function enqueueCommandInLane<T>(
  lane: string,
  task: () => Promise<T>,
  opts?: {
    warnAfterMs?: number;
    onWait?: (waitMs: number, queuedAhead: number) => void;
    /** LanePriority; Normal when absent. */
    priority?: number;
    /** Who the task is for (a run's session key); named while it waits. */
    label?: string;
  },
): Promise<T> {
  const queueState = getQueueState();
  if (queueState.gatewayDraining) {
    return Promise.reject(new GatewayDrainingError());
  }
  const cleaned = normalizeLane(lane);
  const warnAfterMs = opts?.warnAfterMs ?? 2_000;
  const state = getLaneState(cleaned);
  return new Promise<T>((resolve, reject) => {
    state.queue.push({
      task: () => task(),
      resolve: (value) => resolve(value as T),
      reject,
      enqueuedAt: Date.now(),
      warnAfterMs,
      onWait: opts?.onWait,
      priority:
        typeof opts?.priority === "number" && Number.isFinite(opts.priority)
          ? Math.max(LanePriority.Owner, Math.min(LanePriority.Side, Math.floor(opts.priority)))
          : LanePriority.Normal,
      label: opts?.label,
    });
    logLaneEnqueue(cleaned, getLaneDepth(state));
    drainLane(cleaned);
  });
}

export function enqueueCommand<T>(
  task: () => Promise<T>,
  opts?: {
    warnAfterMs?: number;
    onWait?: (waitMs: number, queuedAhead: number) => void;
    priority?: number;
  },
): Promise<T> {
  return enqueueCommandInLane(CommandLane.Main, task, opts);
}

export function getQueueSize(lane: string = CommandLane.Main) {
  const resolved = normalizeLane(lane);
  const state = getQueueState().lanes.get(resolved);
  if (!state) {
    return 0;
  }
  return getLaneDepth(state);
}

export function getTotalQueueSize() {
  let total = 0;
  for (const s of getQueueState().lanes.values()) {
    total += getLaneDepth(s);
  }
  return total;
}

export function clearCommandLane(lane: string = CommandLane.Main) {
  const cleaned = normalizeLane(lane);
  const state = getQueueState().lanes.get(cleaned);
  if (!state) {
    return 0;
  }
  const removed = state.queue.length;
  const pending = state.queue.splice(0);
  for (const entry of pending) {
    entry.reject(new CommandLaneClearedError(cleaned));
  }
  return removed;
}

/**
 * Test-only hard reset that discards all queue state, including preserved
 * queued work from previous generations. Use this when a suite needs an
 * isolated baseline across shared-worker runs.
 */
export function resetCommandQueueStateForTest(): void {
  const queueState = getQueueState();
  queueState.gatewayDraining = false;
  for (const state of queueState.lanes.values()) {
    clearTimeout(state.wakeTimer);
    clearInterval(state.watchTimer);
  }
  queueState.lanes.clear();
  for (const waiter of Array.from(queueState.activeTaskWaiters)) {
    resolveActiveTaskWaiter(waiter, { drained: true });
  }
  queueState.nextTaskId = 1;
}

/**
 * Reset all lane runtime state to idle. Used after SIGUSR1 in-process
 * restarts where interrupted tasks' finally blocks may not run, leaving
 * stale active task IDs that permanently block new work from draining.
 *
 * Bumps lane generation and clears execution counters so stale completions
 * from old in-flight tasks are ignored. Queued entries are intentionally
 * preserved — they represent pending user work that should still execute
 * after restart.
 *
 * After resetting, drains any lanes that still have queued entries so
 * preserved work is pumped immediately rather than waiting for a future
 * `enqueueCommandInLane()` call (which may never come).
 */
export function resetAllLanes(): void {
  const queueState = getQueueState();
  queueState.gatewayDraining = false;
  const lanesToDrain: string[] = [];
  for (const state of queueState.lanes.values()) {
    state.generation += 1;
    state.activeTaskIds.clear();
    // Older singleton lanes may lack it; getLaneState patches them on next use.
    state.activePriority?.clear();
    state.activeInfo?.clear();
    state.draining = false;
    if (state.queue.length > 0) {
      lanesToDrain.push(state.lane);
    }
  }
  // Drain after the full reset pass so all lanes are in a clean state first.
  for (const lane of lanesToDrain) {
    drainLane(lane);
  }
  notifyActiveTaskWaiters();
}

/**
 * Returns the total number of actively executing tasks across all lanes
 * (excludes queued-but-not-started entries).
 */
export function getActiveTaskCount(): number {
  const queueState = getQueueState();
  let total = 0;
  for (const s of queueState.lanes.values()) {
    total += s.activeTaskIds.size;
  }
  return total;
}

/**
 * Wait for all currently active tasks across all lanes to finish.
 * Polls at a short interval; resolves when no tasks are active or
 * when `timeoutMs` elapses (whichever comes first). If no timeout is passed,
 * waits indefinitely for the active set captured at call time.
 *
 * New tasks enqueued after this call are ignored — only tasks that are
 * already executing are waited on.
 */
export function waitForActiveTasks(timeoutMs?: number): Promise<{ drained: boolean }> {
  const queueState = getQueueState();
  const activeAtStart = new Set<number>();
  for (const state of queueState.lanes.values()) {
    for (const taskId of state.activeTaskIds) {
      activeAtStart.add(taskId);
    }
  }

  if (activeAtStart.size === 0) {
    return Promise.resolve({ drained: true });
  }
  if (timeoutMs !== undefined && timeoutMs <= 0) {
    return Promise.resolve({ drained: false });
  }

  return new Promise((resolve) => {
    const waiter: ActiveTaskWaiter = {
      activeTaskIds: activeAtStart,
      resolve,
    };
    if (timeoutMs !== undefined) {
      waiter.timeout = setTimeout(() => {
        resolveActiveTaskWaiter(waiter, { drained: false });
      }, timeoutMs);
    }
    queueState.activeTaskWaiters.add(waiter);
    notifyActiveTaskWaiters();
  });
}
