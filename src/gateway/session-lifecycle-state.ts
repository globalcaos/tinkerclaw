import { updateSessionStoreEntry, type SessionEntry } from "../config/sessions.js";
import { type AgentEventPayload, getAgentRunContext } from "../infra/agent-events.js";
import { wasRunStopped } from "../infra/bridge-reattach.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import { isGatewayShuttingDown } from "./gateway-shutdown-state.js";
import { loadSessionEntry } from "./session-utils.js";
import type { GatewaySessionRow, SessionRunStatus } from "./session-utils.types.js";

type LifecyclePhase = "start" | "end" | "error";

type LifecycleEventLike = Pick<AgentEventPayload, "ts"> & {
  data?: {
    phase?: unknown;
    startedAt?: unknown;
    endedAt?: unknown;
    aborted?: unknown;
    stopReason?: unknown;
    answered?: unknown;
    model?: unknown;
    modelProvider?: unknown;
  };
};

type LifecycleSessionShape = Pick<
  GatewaySessionRow,
  "updatedAt" | "status" | "startedAt" | "endedAt" | "runtimeMs" | "abortedLastRun"
>;

type PersistedLifecycleSessionShape = Pick<
  SessionEntry,
  | "updatedAt"
  | "status"
  | "startedAt"
  | "endedAt"
  | "runtimeMs"
  | "abortedLastRun"
  | "runAnswerTo"
  | "runModel"
>;

export type GatewaySessionLifecycleSnapshot = Partial<LifecycleSessionShape>;

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function resolveLifecyclePhase(event: LifecycleEventLike): LifecyclePhase | null {
  const phase = typeof event.data?.phase === "string" ? event.data.phase : "";
  return phase === "start" || phase === "end" || phase === "error" ? phase : null;
}

/**
 * FORK 2026-12-25 (bug-log `resume-on-another-model`): the model a run starts on, as its runner names it in its own `start` (the
 * embedded runner, the tinker bridge, the Codex app server). Only the raw event counts: server-chat.ts fills a missing model from the
 * session's pin for its clients, and a pin is not what an Auto turn runs on.
 */
function resolveRunModel(event: LifecycleEventLike): SessionEntry["runModel"] {
  const provider =
    typeof event.data?.modelProvider === "string" ? event.data.modelProvider.trim() : "";
  let model = typeof event.data?.model === "string" ? event.data.model.trim() : "";
  if (provider && model.startsWith(`${provider}/`)) {
    model = model.slice(provider.length + 1);
  }
  return provider && model ? { provider, model } : undefined;
}

function resolveTerminalStatus(event: LifecycleEventLike): SessionRunStatus {
  const phase = resolveLifecyclePhase(event);
  if (phase === "error") {
    return "failed";
  }

  const stopReason = typeof event.data?.stopReason === "string" ? event.data.stopReason : "";
  if (stopReason === "aborted") {
    return "killed";
  }

  return event.data?.aborted === true ? "timeout" : "done";
}

function resolveLifecycleStartedAt(
  existingStartedAt: number | undefined,
  event: LifecycleEventLike,
): number | undefined {
  if (isFiniteTimestamp(event.data?.startedAt)) {
    return event.data.startedAt;
  }
  if (isFiniteTimestamp(existingStartedAt)) {
    return existingStartedAt;
  }
  return isFiniteTimestamp(event.ts) ? event.ts : undefined;
}

function resolveLifecycleEndedAt(event: LifecycleEventLike): number | undefined {
  if (isFiniteTimestamp(event.data?.endedAt)) {
    return event.data.endedAt;
  }
  return isFiniteTimestamp(event.ts) ? event.ts : undefined;
}

function resolveRuntimeMs(params: {
  startedAt?: number;
  endedAt?: number;
  existingRuntimeMs?: number;
}): number | undefined {
  const { startedAt, endedAt, existingRuntimeMs } = params;
  if (isFiniteTimestamp(startedAt) && isFiniteTimestamp(endedAt)) {
    return Math.max(0, endedAt - startedAt);
  }
  if (
    typeof existingRuntimeMs === "number" &&
    Number.isFinite(existingRuntimeMs) &&
    existingRuntimeMs >= 0
  ) {
    return existingRuntimeMs;
  }
  return undefined;
}

export function deriveGatewaySessionLifecycleSnapshot(params: {
  session?: Partial<LifecycleSessionShape> | null;
  event: LifecycleEventLike;
}): GatewaySessionLifecycleSnapshot {
  const phase = resolveLifecyclePhase(params.event);
  if (!phase) {
    return {};
  }

  const existing = params.session ?? undefined;
  if (phase === "start") {
    const startedAt = resolveLifecycleStartedAt(existing?.startedAt, params.event);
    const updatedAt = startedAt ?? existing?.updatedAt;
    return {
      updatedAt,
      status: "running",
      startedAt,
      endedAt: undefined,
      runtimeMs: undefined,
      abortedLastRun: false,
    };
  }

  const startedAt = resolveLifecycleStartedAt(existing?.startedAt, params.event);
  const endedAt = resolveLifecycleEndedAt(params.event);
  const updatedAt = endedAt ?? existing?.updatedAt;
  return {
    updatedAt,
    status: resolveTerminalStatus(params.event),
    startedAt,
    endedAt,
    runtimeMs: resolveRuntimeMs({
      startedAt,
      endedAt,
      existingRuntimeMs: existing?.runtimeMs,
    }),
    abortedLastRun: resolveTerminalStatus(params.event) === "killed",
  };
}

export function derivePersistedSessionLifecyclePatch(params: {
  entry?: Partial<PersistedLifecycleSessionShape> | null;
  event: LifecycleEventLike;
  /** The gateway is stopping (gateway-shutdown-state.ts), and the run had not answered. */
  shuttingDown?: boolean;
  /** Where the starting run sends its answer by itself, if anywhere. */
  answerTo?: DeliveryContext;
}): Partial<PersistedLifecycleSessionShape> {
  // FORK 2026-09-29 (lifecycles.md L4b): a run that ends because the gateway is stopping was CUT, not
  // finished. Leave it `running` and say so, which is exactly the state boot recovery resumes
  // (markRunningMainSessionsAsInterrupted → recoverRestartAbortedMainSessions).
  const phase = resolveLifecyclePhase(params.event);
  if (params.shuttingDown && (phase === "end" || phase === "error")) {
    const endedAt = resolveLifecycleEndedAt(params.event);
    return {
      updatedAt: endedAt ?? params.entry?.updatedAt,
      status: "running",
      abortedLastRun: true,
    };
  }
  const snapshot = deriveGatewaySessionLifecycleSnapshot({
    session: params.entry ?? undefined,
    event: params.event,
  });
  return {
    ...snapshot,
    updatedAt: typeof snapshot.updatedAt === "number" ? snapshot.updatedAt : undefined,
    // A run brings its own address or none, and takes it along at its end; a cut one (above) leaves it to recovery.
    ...(phase ? { runAnswerTo: phase === "start" ? params.answerTo : undefined } : {}),
    // Its model the same way: what it started on, or nothing (a runner that names none), and nothing after its end.
    ...(phase ? { runModel: phase === "start" ? resolveRunModel(params.event) : undefined } : {}),
  };
}

/**
 * The run that each chat's entry is about: the one that began last, while it is at work. FORK 2026-12-23 (bug-log
 * `turn-after-a-stop-lost-at-restart`): a stopped turn of the bridge ends only when its claude has gone, up to ten seconds after the
 * Stop. The chat's next run has begun by then, and that late end stored the chat as done for the whole next turn.
 */
const runsAtWork = new Map<string, string>();
/**
 * The runs that an earlier gateway of this process had at work. FORK 2026-12-23 (bug-log `cut-run-ends-after-the-next-start`): the
 * restart has cut them, and some are over only now. Such an end stored the chat as done, and recovery did not go on with it.
 */
const cutRuns = new Set<string>();
const entryId = (storePath: string, sessionKey: string) => `${storePath}\n${sessionKey}`;

/** A gateway starts: what an earlier one in this process still had at work has ended with it, some of it without a word. */
export function forgetRunsAtWork(): void {
  for (const runId of runsAtWork.values()) {
    cutRuns.add(runId);
  }
  runsAtWork.clear();
}

export function runAtWork(storePath: string, sessionKey: string): string | undefined {
  return runsAtWork.get(entryId(storePath, sessionKey));
}

export async function persistGatewaySessionLifecycleEvent(params: {
  sessionKey: string;
  event: LifecycleEventLike & { runId?: string };
  /** A Stop has ended this run by its name (chat.abort). */
  stopped?: boolean;
}): Promise<void> {
  const phase = resolveLifecyclePhase(params.event);
  if (!phase) {
    return;
  }
  const { runId } = params.event;
  const answerTo = runId ? getAgentRunContext(runId)?.answerTo : undefined;

  const sessionEntry = loadSessionEntry(params.sessionKey);
  if (!sessionEntry.entry) {
    return;
  }
  // FORK 2026-12-23 (bug-log `pipe-turn-cut-at-the-signal`): a restart waits up to twenty seconds for the runs at work, and one
  // that answers then was not cut. Recovery cannot tell that later from the last row of every chat: a quiet heartbeat takes its rows off.
  const hasAnswered = params.event.data?.answered === true;
  const cut = isGatewayShuttingDown() && !hasAnswered;
  const isStopped =
    params.stopped || wasRunStopped(sessionEntry.canonicalKey, sessionEntry.entry.startedAt);
  if (runId) {
    const id = entryId(sessionEntry.storePath, sessionEntry.canonicalKey);
    if (phase === "start") {
      runsAtWork.set(id, runId);
      cutRuns.delete(runId); // a prompt that is sent again keeps its id
    } else if ((runsAtWork.get(id) ?? runId) !== runId) {
      return; // the end of an earlier run
    } else if (cutRuns.has(runId) && !hasAnswered && !isStopped) {
      return; // recovery goes on with its chat
    } else if (!cut) {
      runsAtWork.delete(id); // a run that the restart cuts stays the one its chat's entry is about
    }
  }

  await updateSessionStoreEntry({
    storePath: sessionEntry.storePath,
    sessionKey: sessionEntry.canonicalKey,
    update: async (entry) =>
      derivePersistedSessionLifecyclePatch({
        entry,
        event: params.event,
        // FORK 2026-12-23 (bug-log `stop-lost-at-restart`): what the user has stopped was not cut. The end of the stopped run
        // was stored as cut all the same when the gateway was on its way out, and the next one went on with it.
        shuttingDown:
          cut && !params.stopped && !wasRunStopped(sessionEntry.canonicalKey, entry.startedAt),
        answerTo,
      }),
  });
}
