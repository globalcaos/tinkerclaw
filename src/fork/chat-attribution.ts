/**
 * FORK 2026-11-25 — a chat shows everything it set running underneath it.
 *
 * Requirement: a chat shows everything it set running, with no call by the agent. Before this,
 * a subagent spawned from a chat (headless on purpose since 2026-08-04, so its result is not announced
 * into a human tab) drew nothing in that chat unless the agent remembered to start a longjob watch row.
 * On 2026-11-25 one was not started and a 16-minute builder ran with no row.
 *
 * Two pieces, both pure so they are testable without a gateway:
 * - `resolveChatSessionKey` walks a session key up the subagent -> requester chain to the human chat at
 *   the top. A spawn stores that root on the run (`SubagentRunRecord.chatSessionKey`, display only);
 *   longjob asks for it so a job a subagent starts shows in the human chat too.
 * - `childJobsFromRuns` turns the registry's runs into rows in the longjob row shape (kind "child"),
 *   each naming its chat in `session`, for the Tinker page's job census.
 */
import { HEADLESS_REQUESTER_SUFFIX } from "../agents/headless-requester-session-key.js";
import { isSubagentSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";

/** What the walk needs to know of a run, found by its child session key. */
export type ChatAttributionRun = {
  requesterSessionKey: string;
  chatSessionKey?: string;
};

/** Deeper than any real nesting (maxSpawnDepth is single digits); stops a cycle in a corrupt store. */
const MAX_CHAIN_DEPTH = 10;

/** The tab-less sink headless spawns report to (`agent:<id>:orchestrator`): no human reads it. */
function isHeadlessSink(key: string): boolean {
  return parseAgentSessionKey(key)?.rest === HEADLESS_REQUESTER_SUFFIX;
}

/**
 * The human chat at the top of `sessionKey`'s chain, or undefined when there is none (the headless
 * sink, a subagent whose run the registry no longer holds, a cycle). A key that is not a subagent's
 * is its own chat. A run that already stored its chat answers at once, so the walk is one step for
 * any run spawned after this change.
 */
export function resolveChatSessionKey(
  sessionKey: string | undefined | null,
  lookupRun: (childSessionKey: string) => ChatAttributionRun | null | undefined,
): string | undefined {
  let key = sessionKey?.trim();
  for (let depth = 0; key && depth < MAX_CHAIN_DEPTH; depth++) {
    if (!isSubagentSessionKey(key)) {
      return isHeadlessSink(key) ? undefined : key;
    }
    const run = lookupRun(key);
    if (!run) {
      return undefined;
    }
    const stored = run.chatSessionKey?.trim();
    if (stored) {
      return stored;
    }
    key = run.requesterSessionKey?.trim();
  }
  return undefined;
}

/** The registry fields a row is made of. */
export type ChildRunLike = ChatAttributionRun & {
  runId: string;
  childSessionKey: string;
  label?: string;
  task?: string;
  model?: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  outcome?: { status?: string };
};

/** One child row, in the longjob row shape the page already draws (tinker-ui/src/longjob-rows.ts). */
export type ChildJob = {
  id: string;
  kind: "child";
  label: string;
  /** The human chat the row shows under. */
  session: string;
  childSessionKey: string;
  status: "running" | "done" | "failed";
  model?: string;
  startedAt: number;
  endedAt?: number;
};

/** A finished child stays on screen this long, as done or failed, then goes. */
export const CHILD_ENDED_VISIBLE_MS = 90_000;
/** A run with no end after this long is a ghost the registry kept (a crash before it recorded the end). */
export const CHILD_MAX_RUNNING_MS = 12 * 3600_000;

function rowLabel(run: ChildRunLike): string {
  const label = run.label?.trim();
  if (label) {
    return label.slice(0, 80);
  }
  const firstLine = (run.task ?? "").trim().split("\n")[0] ?? "";
  return firstLine ? firstLine.slice(0, 60) : "subagent";
}

/**
 * Every run attributed to a human chat that is running, or ended less than CHILD_ENDED_VISIBLE_MS ago.
 * Oldest first. A run with no chat (headless and never attributed) is left out.
 */
export function childJobsFromRuns(
  runs: Iterable<ChildRunLike>,
  now: number,
  lookupRun: (childSessionKey: string) => ChatAttributionRun | null | undefined,
): ChildJob[] {
  const jobs: ChildJob[] = [];
  for (const run of runs) {
    const startedAt = run.startedAt ?? run.createdAt;
    const ended = typeof run.endedAt === "number";
    if (
      ended ? now - run.endedAt! > CHILD_ENDED_VISIBLE_MS : now - startedAt > CHILD_MAX_RUNNING_MS
    ) {
      continue;
    }
    const session =
      run.chatSessionKey?.trim() || resolveChatSessionKey(run.requesterSessionKey, lookupRun);
    if (!session) {
      continue;
    }
    jobs.push({
      id: `sa-${run.runId}`,
      kind: "child",
      label: rowLabel(run),
      session,
      childSessionKey: run.childSessionKey,
      status: !ended ? "running" : run.outcome?.status === "ok" ? "done" : "failed",
      ...(run.model ? { model: run.model } : {}),
      startedAt,
      ...(ended ? { endedAt: run.endedAt } : {}),
    });
  }
  return jobs.toSorted((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}
