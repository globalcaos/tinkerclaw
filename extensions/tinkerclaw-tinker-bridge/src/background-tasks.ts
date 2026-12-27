/**
 * FORK 2026-10-25: while a job runs there is always a thinking indicator below it — each chat's live Claude Code background tasks, for the Tinker page.
 *
 * A worker tracks the background tasks its CLI reports (worker.ts noteBackgroundLine: Bash in the
 * background, Workflow, Task, Monitor). They outlive the turn that started them, and the end of one
 * wakes the chat (unprompted-turn.ts), so the task is not over when the turn is. The page polls
 * `ccBridge.backgroundTasks` (a core method, see BRIDGE_BACKGROUND_TASKS_SLOT) for the chat it shows, beside the long-job list, and gets them in the
 * long-job row shape (tinker-ui longjob-rows.ts LongjobJob) with kind "background": a row for each
 * while no turn runs, and the Fractal reflection waits for them (tinker-ui fractal-defer.ts).
 *
 * Read-only: it lists what the pool's workers already hold and changes nothing.
 */
import { loadSessionStore, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";

export const BACKGROUND_TASKS_METHOD = "ccBridge.backgroundTasks";

/** A background task a worker's CLI reported live. */
export type LiveBackgroundTask = { id: string; description: string; startedAt: number };

/** One task in the long-job list's shape, so the page draws and counts it with the long jobs. */
export type BackgroundJob = {
  id: string;
  label: string;
  kind: "background";
  session: string;
  status: "running";
  startedAt: number;
};

/** What the list needs of a pooled worker (ClaudeCodeWorker; a test fake). */
export type BackgroundTaskHolder = {
  readonly openclawSessionKey?: string;
  /** The conversation it holds; `/new` gives the tab another one under the same key. */
  readonly openclawSessionId?: string;
  /** The one the gateway itself put in its place; its jobs are still the chat's (worker-pool.ts conversationGoesOn). */
  readonly nextConversation?: string;
  isAlive(): boolean;
  backgroundTasks?(): LiveBackgroundTask[];
};

/**
 * The page's key can lack the `agent:<id>:` in front. FORK 2026-12-22 (bug id jobs-of-another-agent): it is then a chat of the
 * default agent, as everywhere in the gateway, and not of every agent that has a chat of that name.
 */
export function sessionKeysMatch(
  workerSession: string | undefined,
  asked: string,
  defaultAgent = "main",
): boolean {
  const full = (key: string) => (key.startsWith("agent:") ? key : `agent:${defaultAgent}:${key}`);
  return !!workerSession && !!asked && full(workerSession) === full(asked);
}

/** The conversation a tab is in, as the gateway's session store has it; undefined when it does not say. */
export function conversationInStore(sessionKey: string, store?: string): string | undefined {
  try {
    const path = resolveStorePath(store, { agentId: sessionKey.split(":")[1] });
    return loadSessionStore(path, { clone: false })[sessionKey]?.sessionId;
  } catch {
    return undefined;
  }
}

/**
 * The live background tasks of every worker serving this chat, oldest first. FORK 2026-12-22 (bug id
 * old-jobs-after-new): not those of a conversation the tab has left with `/new`; its worker stays while they run.
 */
export function backgroundJobsFor(
  workers: Iterable<BackgroundTaskHolder>,
  sessionKey: string,
  defaultAgent?: string,
  conversationOf: (session: string) => string | undefined = () => undefined,
): BackgroundJob[] {
  const jobs: BackgroundJob[] = [];
  for (const w of workers) {
    const session = w.openclawSessionKey;
    if (!session || !sessionKeysMatch(session, sessionKey, defaultAgent) || !w.isAlive()) {
      continue;
    }
    const tasks = w.backgroundTasks?.() ?? [];
    const tabIsIn = tasks.length > 0 && w.openclawSessionId ? conversationOf(session) : undefined;
    if (tabIsIn && tabIsIn !== w.openclawSessionId && tabIsIn !== w.nextConversation) {
      continue;
    }
    for (const t of tasks) {
      jobs.push({
        id: t.id,
        label: t.description,
        kind: "background",
        session,
        status: "running",
        startedAt: t.startedAt,
      });
    }
  }
  return jobs.toSorted((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}

/** The journal line a worker writes whenever its set of live tasks changes. */
export function bgTasksLogLine(session: string, live: number, workerKey: string): string {
  return `[bg-tasks] ${session} live=${live} [${workerKey}]`;
}

/**
 * Must equal `BRIDGE_BACKGROUND_TASKS_SLOT` in src/gateway/server-methods/fractal.ts; a test compares them.
 *
 * 2026-10-25: the list is served by core (`ccBridge.backgroundTasks` in fractal.ts), not by this plugin. This plugin
 * activates on the claude-code provider, after the gateway has built its method table, so a method it registers is
 * never served (live: "unknown method", while `openclaw plugins inspect` listed it). It publishes the lookup on this
 * slot instead, the way the Rewind seam does, and core answers an empty list when no bridge has published it.
 */
export const BRIDGE_BACKGROUND_TASKS_SLOT = "openclaw.bridgeBackgroundTasks";

export type BridgeBackgroundTasksSeam = (sessionKey: string) => BackgroundJob[];

/** The list has the jobs of the conversation the tab is in; Stop also reaches those of one it has left. */
export function publishBackgroundTasksSeam(
  getPool: () => { all(): BackgroundTaskStopper[] },
  defaultAgent: () => string | undefined = () => undefined,
  conversationOf?: (session: string) => string | undefined,
): void {
  const seam: BridgeBackgroundTasksSeam = (sessionKey) =>
    backgroundJobsFor(getPool().all(), sessionKey, defaultAgent(), conversationOf);
  (globalThis as Record<symbol, unknown>)[Symbol.for(BRIDGE_BACKGROUND_TASKS_SLOT)] = seam;
  const stop: BridgeStopBackgroundTasksSeam = (sessionKey) =>
    stopBackgroundTasksFor(getPool().all(), sessionKey, defaultAgent());
  (globalThis as Record<symbol, unknown>)[Symbol.for(BRIDGE_STOP_BACKGROUND_TASKS_SLOT)] = stop;
}

/**
 * FORK 2026-12-08 (ticket Stop): stop the live background tasks of every worker serving this chat.
 * Must equal `BRIDGE_STOP_BACKGROUND_TASKS_SLOT` in src/fork/subagents-rpc.ts, which calls it from
 * `fork.subagents.stopChat`.
 */
export const BRIDGE_STOP_BACKGROUND_TASKS_SLOT = "openclaw.bridgeStopBackgroundTasks";

export type BridgeStopBackgroundTasksSeam = (
  sessionKey: string,
) => Promise<{ asked: number; stopped: number }>;

/** What the stop needs of a pooled worker. */
export type BackgroundTaskStopper = BackgroundTaskHolder & {
  stopBackgroundTasks?(): Promise<{ asked: number; stopped: number }>;
};

export async function stopBackgroundTasksFor(
  workers: Iterable<BackgroundTaskStopper>,
  sessionKey: string,
  defaultAgent?: string,
): Promise<{ asked: number; stopped: number }> {
  let asked = 0;
  let stopped = 0;
  for (const w of workers) {
    if (!sessionKeysMatch(w.openclawSessionKey, sessionKey, defaultAgent) || !w.isAlive()) {
      continue;
    }
    const r = (await w.stopBackgroundTasks?.()) ?? { asked: 0, stopped: 0 };
    asked += r.asked;
    stopped += r.stopped;
  }
  return { asked, stopped };
}
