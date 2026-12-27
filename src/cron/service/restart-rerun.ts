import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { CommandLane } from "../../process/lanes.js";
import { isGatewayGoingDown } from "../going-down.js";
import type { CronJob } from "../types.js";
import { computeJobNextRunAtMs, isJobEnabled } from "./jobs.js";
import { locked } from "./locked.js";
import type { CronServiceState } from "./state.js";
import { ensureLoaded } from "./store.js";

// FORK 2026-12-11: a cron run cut by a gateway stop was filed as
// "job interrupted by gateway restart" and left to the next schedule slot (24 h for a daily job).
// Boot recovery skips cron sessions on purpose, so nothing ran it again. Here the cron service
// runs such a job ONE more time after the boot, through the same path as `openclaw cron run`.
// The Pi boots with a slow clock: no decision below compares clock values across the boot except
// the "next slot is close" rule; "did a run finish since?" is value equality on lastRunAtMs.

export const RESTART_RERUN_FIRST_DELAY_MS = 90_000;
export const RESTART_RERUN_SPACING_MS = 20_000;
export const RESTART_RERUN_NEXT_SLOT_WINDOW_MS = 10 * 60_000;
/** Re-runs in a row that were themselves cut before the job is left to its schedule. */
export const RESTART_RERUN_MAX_STREAK = 2;

/**
 * pending: decided at a boot, not started yet; it may wait for its place in the cron lane.
 * started: has its place and begins; if the next boot finds the job cut again with
 * lastRunAtMs still equal to runAtMs, that cut run was this re-run.
 */
type RestartRerunMarker = {
  /** Start of the interrupted run (the cut run's runningAtMs). Key of this interruption. */
  runAtMs: number;
  /** Re-runs after an interruption in a row without a finished run, including this one. */
  streak: number;
  status: "pending" | "started";
};

type RestartRerunFile = {
  version: 1;
  jobs: Record<string, RestartRerunMarker>;
};

export type RestartRerunDecision =
  | { jobId: string; rerun: true; runAtMs: number }
  | { jobId: string; rerun: false; reason: string };

export type RestartRerunRunner = (jobId: string) => Promise<unknown>;

export function resolveRestartRerunPath(storePath: string): string {
  if (storePath.endsWith(".json")) {
    return storePath.replace(/\.json$/, "-restart-reruns.json");
  }
  return `${storePath}-restart-reruns.json`;
}

function isMarker(value: unknown): value is RestartRerunMarker {
  if (!value || typeof value !== "object") {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v.runAtMs === "number" &&
    Number.isFinite(v.runAtMs) &&
    typeof v.streak === "number" &&
    Number.isFinite(v.streak) &&
    (v.status === "pending" || v.status === "started")
  );
}

async function readMarkers(state: CronServiceState): Promise<Record<string, RestartRerunMarker>> {
  const filePath = resolveRestartRerunPath(state.deps.storePath);
  let raw: string;
  try {
    raw = await fs.promises.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as { code?: unknown })?.code !== "ENOENT") {
      state.deps.log.warn(
        { filePath, err: String(err) },
        "cron: restart re-run markers unreadable",
      );
    }
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as Partial<RestartRerunFile>;
    const out: Record<string, RestartRerunMarker> = {};
    for (const [jobId, marker] of Object.entries(parsed.jobs ?? {})) {
      if (isMarker(marker)) {
        out[jobId] = marker;
      }
    }
    return out;
  } catch (err) {
    state.deps.log.warn({ filePath, err: String(err) }, "cron: restart re-run markers unparsable");
    return {};
  }
}

async function writeMarkers(
  state: CronServiceState,
  jobs: Record<string, RestartRerunMarker>,
): Promise<void> {
  const filePath = resolveRestartRerunPath(state.deps.storePath);
  const sorted = Object.fromEntries(
    Object.entries(jobs).toSorted(([a], [b]) => a.localeCompare(b)),
  );
  const content = JSON.stringify({ version: 1, jobs: sorted } satisfies RestartRerunFile, null, 2);
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await fs.promises.writeFile(tmp, content, { encoding: "utf-8", mode: 0o600 });
  await fs.promises.rename(tmp, filePath);
}

function logDecision(state: CronServiceState, decision: RestartRerunDecision): void {
  const head = `[cron] ${decision.jobId} was interrupted by the gateway restart`;
  if (decision.rerun) {
    state.deps.log.info(
      { jobId: decision.jobId, interruptedRunAtMs: decision.runAtMs },
      `${head}: running it once more`,
    );
    return;
  }
  state.deps.log.warn(
    { jobId: decision.jobId, reason: decision.reason },
    `${head}: not run again (${decision.reason})`,
  );
}

function nextSlotIsClose(job: CronJob, nowMs: number): boolean {
  let next: number | undefined;
  try {
    next = computeJobNextRunAtMs(job, nowMs);
  } catch {
    return false;
  }
  return (
    typeof next === "number" &&
    Number.isFinite(next) &&
    next - nowMs <= RESTART_RERUN_NEXT_SLOT_WINDOW_MS
  );
}

/** One cut run seen by `start()`, captured before the interruption mark rewrote the state. */
export type InterruptedAtBoot = {
  job: CronJob;
  /** runningAtMs of the cut run. */
  runAtMs: number;
  /** job.state.lastRunAtMs before the mark. */
  lastRunAtMsBefore: number | undefined;
};

/**
 * Decides, at gateway start and under the cron lock, which cut runs are run once more.
 * Call after the interruption mark (job disabled for one-shots, runningAtMs cleared).
 * Persists the markers, logs every decision, and returns the re-runs ordered by interrupted run start.
 */
export async function planRestartReruns(
  state: CronServiceState,
  interrupted: InterruptedAtBoot[],
): Promise<Array<Extract<RestartRerunDecision, { rerun: true }>>> {
  const markers = await readMarkers(state);
  const before = JSON.stringify(markers);
  const jobs = state.store?.jobs ?? [];
  const nowMs = state.deps.nowMs();
  const decisions: RestartRerunDecision[] = [];
  const interruptedIds = new Set(interrupted.map((entry) => entry.job.id));

  const consider = (job: CronJob, runAtMs: number, streak: number): RestartRerunDecision => {
    if (!isJobEnabled(job)) {
      return { jobId: job.id, rerun: false, reason: "the job is disabled" };
    }
    if (streak > RESTART_RERUN_MAX_STREAK) {
      return {
        jobId: job.id,
        rerun: false,
        reason: `it was run again after an interruption ${RESTART_RERUN_MAX_STREAK} times in a row without finishing; left to the schedule`,
      };
    }
    if (nextSlotIsClose(job, nowMs)) {
      return {
        jobId: job.id,
        rerun: false,
        reason: "its next scheduled run is 10 minutes away or less",
      };
    }
    return { jobId: job.id, rerun: true, runAtMs };
  };

  for (const entry of interrupted) {
    const { job, runAtMs } = entry;
    const marker = markers[job.id];
    let decision: RestartRerunDecision;
    if (marker && marker.runAtMs === runAtMs && marker.status === "started") {
      decision = { jobId: job.id, rerun: false, reason: "this interruption was already run again" };
      delete markers[job.id];
    } else if (marker && marker.runAtMs === runAtMs) {
      // Planned at a boot that stopped before its store write landed: still owed, same streak.
      decision = consider(job, runAtMs, marker.streak);
      if (!decision.rerun) {
        delete markers[job.id];
      }
    } else {
      // The cut run was our own re-run when it was handed out and no run finished since.
      const cutWasRerun =
        marker?.status === "started" && entry.lastRunAtMsBefore === marker.runAtMs;
      const streak = (cutWasRerun ? marker.streak : 0) + 1;
      decision = consider(job, runAtMs, streak);
      if (decision.rerun) {
        markers[job.id] = { runAtMs, streak, status: "pending" };
      } else {
        delete markers[job.id];
      }
    }
    decisions.push(decision);
  }

  // A re-run decided at an earlier boot that never started (the gateway stopped again inside the
  // delay) is still owed: nothing ran since (lastRunAtMs unchanged), so it is not a second run.
  for (const job of jobs) {
    const marker = markers[job.id];
    if (!marker || interruptedIds.has(job.id) || marker.status !== "pending") {
      continue;
    }
    if (job.state.lastRunAtMs !== marker.runAtMs) {
      delete markers[job.id];
      continue;
    }
    const decision = consider(job, marker.runAtMs, marker.streak);
    if (!decision.rerun) {
      delete markers[job.id];
    }
    decisions.push(decision);
  }

  const known = new Set(jobs.map((job) => job.id));
  for (const jobId of Object.keys(markers)) {
    if (!known.has(jobId)) {
      delete markers[jobId];
    }
  }

  if (JSON.stringify(markers) !== before) {
    await writeMarkers(state, markers);
  }
  for (const decision of decisions) {
    logDecision(state, decision);
  }
  return decisions
    .filter((d): d is Extract<RestartRerunDecision, { rerun: true }> => d.rerun)
    .toSorted((a, b) => a.runAtMs - b.runAtMs || a.jobId.localeCompare(b.jobId));
}

/** Claims a pending re-run under the lock; returns why not when it is no longer owed. */
async function claimRestartRerun(
  state: CronServiceState,
  jobId: string,
  runAtMs: number,
): Promise<string | null> {
  return await locked(state, async () => {
    await ensureLoaded(state, { forceReload: true, skipRecompute: true });
    const markers = await readMarkers(state);
    const marker = markers[jobId];
    const job = state.store?.jobs.find((entry) => entry.id === jobId);
    let reason: string | null = null;
    if (!job) {
      reason = "the job was removed";
    } else if (!isJobEnabled(job)) {
      reason = "the job is disabled";
    } else if (!marker || marker.runAtMs !== runAtMs || marker.status !== "pending") {
      reason = "this interruption was already run again";
    } else if (typeof job.state.runningAtMs === "number") {
      reason = "the job is already running";
    } else if (job.state.lastRunAtMs !== runAtMs) {
      reason = "a run finished since the restart";
    }
    if (reason !== null) {
      if (marker) {
        delete markers[jobId];
        await writeMarkers(state, markers);
      }
      return reason;
    }
    // Written before the run starts: a boot that finds this run cut counts it in the streak.
    markers[jobId] = { ...marker, status: "started" };
    await writeMarkers(state, markers);
    return null;
  });
}

export function scheduleRestartReruns(
  state: CronServiceState,
  reruns: Array<Extract<RestartRerunDecision, { rerun: true }>>,
  runNow: RestartRerunRunner,
): void {
  reruns.forEach((rerun, index) => {
    const delayMs = RESTART_RERUN_FIRST_DELAY_MS + index * RESTART_RERUN_SPACING_MS;
    const timer = setTimeout(() => {
      state.restartRerunTimers.delete(timer);
      if (isGatewayGoingDown()) {
        return; // it would be refused; still owed, and the next gateway plans it again
      }
      // FORK 2026-12-23: claimed when its turn in the lane has come, not when it begins to wait behind another job there. A stop
      // of the gateway in between left it marked as started, and nobody ran it any more.
      void enqueueCommandInLane(CommandLane.Cron, async () => {
        if (isGatewayGoingDown()) {
          return;
        }
        const reason = await claimRestartRerun(state, rerun.jobId, rerun.runAtMs);
        if (reason !== null) {
          logDecision(state, { jobId: rerun.jobId, rerun: false, reason });
          return;
        }
        state.deps.log.info(
          { jobId: rerun.jobId, interruptedRunAtMs: rerun.runAtMs },
          `[cron] ${rerun.jobId}: starting the run owed by the gateway restart`,
        );
        await runNow(rerun.jobId);
      }).catch((err: unknown) => {
        state.deps.log.error(
          { jobId: rerun.jobId, err: String(err) },
          "cron: restart re-run failed to start",
        );
      });
    }, delayMs);
    timer.unref?.();
    state.restartRerunTimers.add(timer);
  });
}

export function cancelRestartReruns(state: CronServiceState): void {
  for (const timer of state.restartRerunTimers) {
    clearTimeout(timer);
  }
  state.restartRerunTimers.clear();
}
