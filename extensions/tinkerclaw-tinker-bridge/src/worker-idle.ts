/**
 * FORK 2026-11-29: how long a chat worker may sit with no turn before the pool stops it.
 *
 * A stopped worker gives its memory back (claude 230 to 300 MB on the reference host); the next
 * prompt starts a new one with `--resume` on the same conversation (session-map.json), so nothing is
 * lost but the start. The pool never stops a worker that is busy: a turn in flight or queued,
 * background tasks it started, a turn it started on its own (ClaudeCodeWorker.isBusy).
 *
 * The value was a constant, 15 min (worker-pool.ts DEFAULT_IDLE_TTL_MS). Now it is the plugin
 * setting `idleMs`, or the env `TINKERCLAW_WORKER_IDLE_MS`, which wins. 0 turns the idle stop off:
 * a chat worker then lives until the gateway restarts or memory pressure sheds it. One-shot
 * sessions (Jev explanations, Fractal reflections) keep their own 60 s limit either way.
 */

export const WORKER_IDLE_ENV = "TINKERCLAW_WORKER_IDLE_MS";
/** The default: the constant this setting replaces. See the lane report for the measurement. */
export const DEFAULT_WORKER_IDLE_MS = 15 * 60_000;
/** A worker turn can run for minutes; below this the setting is a mistake, so it is raised to it. */
export const MIN_WORKER_IDLE_MS = 60_000;

let idleMs = DEFAULT_WORKER_IDLE_MS;

/** ms, or 0 for off. A value that is not a whole number of ms keeps the default. */
export function resolveWorkerIdleMs(
  configured: unknown,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[WORKER_IDLE_ENV]?.trim();
  const value = raw ? Number(raw) : configured;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return DEFAULT_WORKER_IDLE_MS;
  }
  if (value === 0) {
    return 0;
  }
  return Math.max(value, MIN_WORKER_IDLE_MS);
}

export function setWorkerIdleMs(ms: number): void {
  idleMs = ms;
}

/** The idle limit now: ms, or 0 when the idle stop is off. */
export function workerIdleMs(): number {
  return idleMs;
}
