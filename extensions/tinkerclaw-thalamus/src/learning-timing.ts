// THALAMUS — stage timings for one learning run (s23, 26 Dec 2026).
//
// WHAT THIS IS FOR. The nightly learning run blocked the gateway's event loop for 20.2 s on 24 and 26 Dec (19.7 s of it
// on the CPU) right after its last await, and the journal cannot say which stage did it. This records, per stage, the
// wall time and the main thread's CPU time, plus a few counts, so the next long stall can be laid next to one line.
//
// NUMBERS ONLY. Stage names are fixed strings from this code; there is no task text, card id, chat key or model reply in
// a summary, so it is safe to log. It rides on the returned report and the log line; it is not written to learning_runs.
//
// A WAIT is wall time only: while a model call is awaited, other gateway work runs on the same thread, so its CPU delta
// says nothing about this run. A wait also holds whatever the awaited call does synchronously before its first await.
//
// A RANKER's ms (wrap) include any catalogue build that runs inside the call.

export type StageTiming = {
  stage: string;
  /** Times this stage ran (the writer stages run once per group). */
  n: number;
  wallMs: number;
  /** Main-thread CPU (user + system) inside the stage; absent for a wait. */
  cpuMs?: number;
  /** The longest single run of this stage: the figure to compare with a stall. */
  maxWallMs: number;
};

export type LearningTiming = {
  v: 1;
  dry: boolean;
  /** Epoch ms when the run started and ended, to line it up with the stall watchdog's lines. */
  startedAt: number;
  endedAt: number;
  wallMs: number;
  /** Main-thread CPU over the whole run, waits included (other gateway work on the thread counts here). Absent where Node has no thread CPU. */
  cpuMs?: number;
  stages: StageTiming[];
  counts: Record<string, number>;
};

type Clock = { wall: () => number; cpu: () => number; epoch: () => number };

const toMs = (u: { user: number; system: number }) => (u.user + u.system) / 1000;

/**
 * Main-thread CPU in ms (Node 22.19+). A Node without threadCpuUsage answers NaN and the summary drops the CPU figures:
 * never the process's CPU under the thread's name (the gateway runs worker threads; same rule as events/writer-worker.ts).
 */
const threadCpuMs = (): number =>
  typeof process.threadCpuUsage === "function" ? toMs(process.threadCpuUsage()) : Number.NaN;

export const realClock: Clock = {
  wall: () => performance.now(),
  cpu: threadCpuMs,
  epoch: () => Date.now(),
};

const round = (x: number) => Math.round(x * 10) / 10;
const finiteMs = (k: "cpuMs", x: number) => (Number.isFinite(x) ? { [k]: round(x) } : {});

export function createStageTimer(o: { dry: boolean; clock?: Clock }) {
  const clock = o.clock ?? realClock;
  const startedAt = clock.epoch();
  const wall0 = clock.wall();
  const cpu0 = clock.cpu();
  const stages = new Map<string, StageTiming>();
  const counts: Record<string, number> = {};

  function add(stage: string, wallMs: number, cpuMs: number | undefined) {
    const s = stages.get(stage) ?? { stage, n: 0, wallMs: 0, maxWallMs: 0 };
    s.n += 1;
    s.wallMs += wallMs;
    s.maxWallMs = Math.max(s.maxWallMs, wallMs);
    if (cpuMs !== undefined) s.cpuMs = (s.cpuMs ?? 0) + cpuMs;
    stages.set(stage, s);
  }

  let markWall = wall0;
  let markCpu = cpu0;

  return {
    /** Starts the next stage here without recording the time since the last mark (between runs of a loop body). */
    mark() {
      markWall = clock.wall();
      markCpu = clock.cpu();
    },
    /**
     * Records the time since the last mark (or lap) as `stage`, then marks. Synchronous code: wall and main-thread CPU.
     * `wait: true` for an awaited model call: wall only.
     */
    lap(stage: string, o2: { wait?: boolean } = {}) {
      const w = clock.wall();
      const c = clock.cpu();
      add(stage, w - markWall, o2.wait ? undefined : c - markCpu);
      markWall = w;
      markCpu = c;
    },
    /** A count so far (to snapshot a shared counter at a stage boundary). */
    get(name: string): number {
      return counts[name] ?? 0;
    },
    count(name: string, n = 1) {
      counts[name] = (counts[name] ?? 0) + n;
    },
    /** Counts the calls and the wall time of a ranker (CPU per call would cost more than the call). */
    wrap<A extends unknown[], R>(name: string, fn: (...a: A) => R): (...a: A) => R {
      return (...a: A) => {
        const w = clock.wall();
        try {
          return fn(...a);
        } finally {
          counts[`${name}Calls`] = (counts[`${name}Calls`] ?? 0) + 1;
          counts[`${name}Ms`] = (counts[`${name}Ms`] ?? 0) + (clock.wall() - w);
        }
      };
    },
    summary(): LearningTiming {
      return {
        v: 1,
        dry: o.dry,
        startedAt,
        endedAt: clock.epoch(),
        wallMs: round(clock.wall() - wall0),
        ...finiteMs("cpuMs", clock.cpu() - cpu0),
        stages: [...stages.values()].map((s) => ({
          stage: s.stage,
          n: s.n,
          wallMs: round(s.wallMs),
          ...(s.cpuMs !== undefined ? finiteMs("cpuMs", s.cpuMs) : {}),
          maxWallMs: round(s.maxWallMs),
        })),
        counts: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, round(v)])),
      };
    },
  };
}

export type StageTimer = ReturnType<typeof createStageTimer>;
