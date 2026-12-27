import type { CronJob } from "../types.js";

/**
 * Maximum wall-clock time for a single job execution. Acts as a safety net
 * on top of per-provider/per-agent timeouts to prevent one stuck job from
 * wedging the entire cron lane.
 */
export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000; // 10 minutes

/**
 * Agent turns can legitimately run much longer than generic cron jobs.
 * Use a larger safety ceiling when no explicit timeout is set.
 */
export const AGENT_TURN_SAFETY_TIMEOUT_MS = 60 * 60_000; // 60 minutes

/**
 * Longest wait for an agent turn to start. Its chat may be busy with another turn, or every run slot
 * taken, and the job's own timeout only starts with the turn. What it waits for is usually one agent
 * turn, hence the same ceiling.
 */
export const AGENT_TURN_START_WAIT_MS = AGENT_TURN_SAFETY_TIMEOUT_MS;

export function resolveCronJobTimeoutMs(job: CronJob): number | undefined {
  // Both payload kinds may carry an explicit ceiling. A systemEvent aimed at the main
  // session wakes a real agent turn (often one that spawns and awaits a subagent), so
  // pinning it to the generic 10-minute default made such jobs fail every run even when
  // the work completed. Honour timeoutSeconds regardless of kind.
  const configuredTimeoutMs =
    typeof job.payload.timeoutSeconds === "number"
      ? Math.floor(job.payload.timeoutSeconds * 1_000)
      : undefined;
  if (configuredTimeoutMs === undefined) {
    return job.payload.kind === "agentTurn" ? AGENT_TURN_SAFETY_TIMEOUT_MS : DEFAULT_JOB_TIMEOUT_MS;
  }
  return configuredTimeoutMs <= 0 ? undefined : configuredTimeoutMs;
}
