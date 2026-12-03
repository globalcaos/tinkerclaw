import { log } from "../logger.js";

/**
 * FORK 2026-11-29 (perf/preflight): one line per turn for the time before the model starts.
 *
 * The chain between a prompt's ack and its first model call writes ~40 `[turn-span]` lines, nested
 * three deep, in two emitters (pre-reply-stage.ts for `pre:*`, turn-span.ts for the runner). Reading
 * "where did this turn's ten seconds go" out of them meant a script. This keeps, per run, the
 * spans as they close and, at the first model call, logs:
 *
 *     [turn-preflight] runId=<id> totalMs=<n> top=<stage>:<ms>,<stage>:<ms>,<stage>:<ms> unnamedMs=<n> spans=<n>
 *
 *   - totalMs: the prompt's ack (or, with none, the start of its first span) to the model call;
 *   - top: the three largest LEAF spans, i.e. spans no other span closed inside of. A parent such
 *     as `tools-build` is the sum of its children; ranking it beside them would name the same
 *     second twice;
 *   - unnamedMs: totalMs minus the top-level spans, the time no span covers (plugin prompt hooks,
 *     unspanned code, waits between stages).
 *
 * Best-effort like the spans themselves: nothing here throws into a turn. Bounded like them
 * (MAX_TRACKED_RUNS); a run that never reaches a model call (an error, a command reply) logs
 * nothing and ages out.
 */
type Frame = { hasChild: boolean };
type RunPreflight = {
  startedAt?: number;
  firstSpanStartedAt?: number;
  stack: Frame[];
  leaves: Array<{ stage: string; ms: number }>;
  topLevelMs: number;
  spans: number;
  done: boolean;
};

const MAX_TRACKED_RUNS = 256;
const runs = new Map<string, RunPreflight>();

function runFor(runId: string): RunPreflight {
  let run = runs.get(runId);
  if (!run) {
    run = { stack: [], leaves: [], topLevelMs: 0, spans: 0, done: false };
    runs.set(runId, run);
    if (runs.size > MAX_TRACKED_RUNS) {
      const oldest = runs.keys().next().value;
      if (oldest !== undefined) {
        runs.delete(oldest);
      }
    }
  }
  return run;
}

/** The prompt was acked at `at` (pre-reply-stage.ts notePreReplyAck): the start of its pre-flight. */
export function notePreflightStart(runId: string | undefined, at: number): void {
  try {
    if (runId) {
      runFor(runId).startedAt ??= at;
    }
  } catch {
    // Telemetry never fails a turn.
  }
}

/** A span opens (turnSpan / turnSpanSync): spans that close before it does are its children. */
export function notePreflightSpanOpen(runId: string | undefined): void {
  try {
    if (!runId) {
      return;
    }
    const run = runFor(runId);
    if (!run.done) {
      run.stack.push({ hasChild: false });
    }
  } catch {
    // Telemetry never fails a turn.
  }
}

/**
 * A span closed after `ms`. `opened` says whether notePreflightSpanOpen ran for it; a span whose
 * duration the caller measured (markSpan, the `pre:*` steps) never opened, and is a leaf, unless
 * `aggregate` says it is the sum of caller-measured spans already noted (markSpan's `tools-wrap`).
 */
export function notePreflightSpanClose(
  runId: string | undefined,
  stage: string,
  ms: number,
  opened: boolean,
  now = Date.now(),
  aggregate = false,
): void {
  try {
    if (!runId || !Number.isFinite(ms) || ms < 0) {
      return;
    }
    const run = runFor(runId);
    if (run.done) {
      return;
    }
    run.spans += 1;
    run.firstSpanStartedAt ??= now - ms;
    const frame = opened ? run.stack.pop() : undefined;
    const parent = run.stack.at(-1);
    if (parent) {
      parent.hasChild = true;
    } else {
      run.topLevelMs += ms;
    }
    if (!frame?.hasChild && !aggregate) {
      run.leaves.push({ stage, ms });
    }
  } catch {
    // Telemetry never fails a turn.
  }
}

/** The run's first model call starts now: write its line once. */
export function notePreflightModelStart(runId: string | undefined, now = Date.now()): void {
  try {
    const run = runId ? runs.get(runId) : undefined;
    if (!runId || !run || run.done) {
      return;
    }
    run.done = true;
    const startedAt = run.startedAt ?? run.firstSpanStartedAt;
    if (startedAt === undefined) {
      return;
    }
    const totalMs = Math.max(0, Math.round(now - startedAt));
    const top = [...run.leaves]
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 3)
      .map((leaf) => `${leaf.stage}:${Math.round(leaf.ms)}`)
      .join(",");
    const unnamedMs = Math.max(0, Math.round(totalMs - run.topLevelMs));
    log.info(
      `[turn-preflight] runId=${runId} totalMs=${totalMs} top=${top || "-"} unnamedMs=${unnamedMs} spans=${run.spans}`,
    );
    // The line is written; keep only the done mark so a retry's model call does not write a second.
    run.leaves = [];
    run.stack = [];
  } catch {
    // Telemetry never fails a turn.
  }
}

/** Test-only. */
export function resetTurnPreflightForTest(): void {
  runs.clear();
}
