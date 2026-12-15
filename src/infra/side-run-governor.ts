// FORK 2026-11-29: one governor for the gateway's side runs.
//
// WHAT THIS IS FOR. Around each turn, plugins and a few core paths start small agent runs of their own: the Fractal
// reflection, the thalamus tutor, the amygdala explainers and reviews, the subagent announce, the tab-title suggestion.
// Each is a full agent run with its own set-up stages on the gateway's one main thread. Measured on the Pi
// (2026-11-28, 22:00-24:00) they were as frequent as the owner's own turns, and the slowest set-up stages of the whole
// evidence were theirs (two Fractal `pre:session-init` of 268 s and 254 s, when the machine had no memory left). So they
// took the thread and the memory at the worst moment, in front of the owner's prompt.
//
// THE RULES. A side run asks for a slot before it starts and releases it when it ends.
//   - At most `maxConcurrent` (default 1) side runs at a time.
//   - None starts while an owner turn is being prepared (from the earliest hook that sees it to its first model call),
//     nor in the first `ownerReadMs` after an owner turn ended: the owner is reading the reply and usually types the
//     next prompt soon, so a side run started then sets up on top of that prompt's preparation. Measured on the replay
//     (scripts/side-run-replay.ts, 5 seeds, owner typing 5-60 s after a reply): with no window the governor RAISED the
//     set-ups overlapping an owner preparation from 13 to 20 (side runs started back to back at random moments); a
//     45 s window made it 27 (queued runs started as it closed, inside the typing time); 90 s made it 0. Side runs then
//     start mostly while an owner turn waits on its model.
//   - None starts while the machine is short of CPU or memory (/proc/pressure/cpu, /proc/pressure/memory, MemAvailable,
//     read at most every `pressureIntervalMs`). A system without those files always counts as not short.
//   - A request that waited longer than its kind's `maxWaitMs` is dropped if its kind allows it; a kind that must run
//     later keeps waiting, and from then on pressure no longer holds it (a slot and owner turns still do).
//   - A caller's AbortSignal withdraws its request (the caller's own clock, as before).
// What a side run does is unchanged: this decides only WHEN it starts.
//
// The state lives on `globalThis` under a Symbol.for key, like the Thalamus seams, so core and every plugin bundle share
// one governor whatever copy of this module each holds.

import fs from "node:fs";
import { registerRestartDrainParticipant, type RestartDrainReport } from "./restart-drain.js";

export type SideRunKind =
  | "announce"
  | "title-suggest"
  | "fractal"
  | "fractal-triage"
  | "amygdala"
  | "thalamus-tutor"
  | "prewarm";

export type SideRunPolicy = {
  /** Lower runs first. */
  priority: number;
  /**
   * What happens to a request that waited `maxWaitMs`: dropped, or kept, in which case machine pressure no longer
   * holds it (a free slot and owner turns still do).
   */
  onExpire: "drop" | "keep";
  maxWaitMs: number;
};

/**
 * Per kind. Why each:
 *   announce        a subagent's result for the owner's chat: never dropped, first in line, past pressure after 60 s.
 *   title-suggest   a tab name: the page keeps the old name when there is none. Dropped after 60 s.
 *   fractal         the page's Fractal reflection turn: must run later, never dropped; past pressure after 10 min.
 *   fractal-triage  the reflection plugin's triage lane: as `fractal`.
 *   amygdala        explainers, reviews, effects and fact checks share one runner (`jev-explain-*`). Not dropped here;
 *                   each caller's own clock (180 s by default) ends a held request the way a timeout ends it today.
 *   thalamus-tutor  the tutors' labelling run: must run later, never dropped; past pressure after 20 min.
 *   prewarm         not an agent run: a plugin loading a large store before the first prompt needs it (total-recall's
 *                   146 MB experience log after a restart). Dropped after 10 min: the first prompt then loads it,
 *                   as before.
 */
export const SIDE_RUN_POLICIES: Record<SideRunKind, SideRunPolicy> = {
  announce: { priority: 0, onExpire: "keep", maxWaitMs: 60_000 },
  "title-suggest": { priority: 1, onExpire: "drop", maxWaitMs: 60_000 },
  fractal: { priority: 2, onExpire: "keep", maxWaitMs: 10 * 60_000 },
  "fractal-triage": { priority: 2, onExpire: "keep", maxWaitMs: 10 * 60_000 },
  amygdala: { priority: 3, onExpire: "keep", maxWaitMs: 5 * 60_000 },
  "thalamus-tutor": { priority: 4, onExpire: "keep", maxWaitMs: 20 * 60_000 },
  prewarm: { priority: 5, onExpire: "drop", maxWaitMs: 10 * 60_000 },
};

/** Run-id prefixes of each kind, as the turn spans name them. */
export const SIDE_RUN_PREFIXES: ReadonlyArray<readonly [string, SideRunKind]> = [
  ["announce:", "announce"],
  ["title-suggest-", "title-suggest"],
  ["fractal:triage:", "fractal-triage"],
  ["fractal-", "fractal"],
  ["jev-explain-", "amygdala"],
  ["thalamus-tutor-", "thalamus-tutor"],
];

export function sideRunKindOfRunId(runId: string | undefined): SideRunKind | undefined {
  if (!runId) {
    return undefined;
  }
  for (const [prefix, kind] of SIDE_RUN_PREFIXES) {
    if (runId.startsWith(prefix)) {
      return kind;
    }
  }
  return undefined;
}

export type SideRunSettings = {
  /** false: every request is granted at once (the governor only counts). */
  enabled: boolean;
  maxConcurrent: number;
  /** /proc/pressure/cpu `some avg10` (percent) at or above which the machine is short. */
  cpuSomeAvg10: number;
  /** /proc/pressure/memory `some avg10` (percent) at or above which the machine is short. */
  memSomeAvg10: number;
  /** MemAvailable below this percent of MemTotal is short. */
  memAvailablePct: number;
  /** The pressure files are read at most this often. */
  pressureIntervalMs: number;
  /** An owner-turn mark older than this is ignored (a turn that never reached its model). */
  ownerTurnMaxMs: number;
  /** After an owner turn ends, no side run starts for this long (the owner is reading). 0 = no window. */
  ownerReadMs: number;
  /** A lease not released after this long is released by the governor, with a warning. */
  leaseMaxMs: number;
};

const num = (v: string | undefined, d: number): number => {
  const n = v === undefined || v.trim() === "" ? Number.NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
};

export function sideRunSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): SideRunSettings {
  return {
    enabled: !/^(0|off|false|no)$/i.test(env.OPENCLAW_SIDE_RUNS ?? ""),
    maxConcurrent: Math.max(1, Math.floor(num(env.OPENCLAW_SIDE_RUN_MAX_CONCURRENT, 1))),
    cpuSomeAvg10: num(env.OPENCLAW_SIDE_RUN_CPU_SOME_AVG10, 75),
    memSomeAvg10: num(env.OPENCLAW_SIDE_RUN_MEM_SOME_AVG10, 5),
    memAvailablePct: num(env.OPENCLAW_SIDE_RUN_MEM_AVAILABLE_PCT, 12),
    pressureIntervalMs: num(env.OPENCLAW_SIDE_RUN_PRESSURE_INTERVAL_MS, 3_000),
    ownerTurnMaxMs: num(env.OPENCLAW_SIDE_RUN_OWNER_TURN_MAX_MS, 120_000),
    ownerReadMs: num(env.OPENCLAW_SIDE_RUN_OWNER_READ_MS, 90_000),
    leaseMaxMs: num(env.OPENCLAW_SIDE_RUN_LEASE_MAX_MS, 15 * 60_000),
  };
}

// ─── pressure ───────────────────────────────────────────────────────────────────────────────────────────────

export type PressureReading = {
  short: boolean;
  /** Which limit made it short. */
  why?: string;
  cpuSomeAvg10?: number;
  memSomeAvg10?: number;
  memAvailableMb?: number;
  memTotalMb?: number;
};

export type PressureFiles = { cpu?: string; memory?: string; meminfo?: string };

const avg10 = (text: string | undefined, line: "some" | "full"): number | undefined => {
  const m = text ? new RegExp(`^${line} avg10=([0-9.]+)`, "m").exec(text) : null;
  return m ? Number(m[1]) : undefined;
};
const kb = (text: string | undefined, key: string): number | undefined => {
  const m = text ? new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(text) : null;
  return m ? Number(m[1]) : undefined;
};

/** Pure: the reading for these file contents. A missing file contributes nothing. */
export function judgePressure(files: PressureFiles, s: SideRunSettings): PressureReading {
  const cpu = avg10(files.cpu, "some");
  const mem = avg10(files.memory, "some");
  const avail = kb(files.meminfo, "MemAvailable");
  const total = kb(files.meminfo, "MemTotal");
  const r: PressureReading = { short: false };
  if (cpu !== undefined) {
    r.cpuSomeAvg10 = cpu;
  }
  if (mem !== undefined) {
    r.memSomeAvg10 = mem;
  }
  if (avail !== undefined) {
    r.memAvailableMb = Math.round(avail / 1024);
  }
  if (total !== undefined) {
    r.memTotalMb = Math.round(total / 1024);
  }
  if (mem !== undefined && mem >= s.memSomeAvg10) {
    return { ...r, short: true, why: `memory some avg10 ${mem}` };
  }
  if (avail !== undefined && total && (avail / total) * 100 < s.memAvailablePct) {
    return { ...r, short: true, why: `MemAvailable ${r.memAvailableMb} MB` };
  }
  if (cpu !== undefined && cpu >= s.cpuSomeAvg10) {
    return { ...r, short: true, why: `cpu some avg10 ${cpu}` };
  }
  return r;
}

const readOrUndefined = (p: string): string | undefined => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
};

export function readPressureFiles(): PressureFiles {
  return {
    cpu: readOrUndefined("/proc/pressure/cpu"),
    memory: readOrUndefined("/proc/pressure/memory"),
    meminfo: readOrUndefined("/proc/meminfo"),
  };
}

// ─── state ──────────────────────────────────────────────────────────────────────────────────────────────────

export type SideRunCounts = {
  requested: number;
  /** Granted at once, without waiting. */
  granted: number;
  /** Granted after waiting at least once. */
  grantedAfterHold: number;
  /** Requests that had to wait (held at least once). */
  held: number;
  dropped: number;
  /** The caller's own signal ended the wait. */
  withdrawn: number;
  /** Released by a restart drain while waiting. */
  drainReleased: number;
  /** Leases the governor had to release itself. */
  leaseExpired: number;
  /** Total time requests waited, ms. */
  waitedMs: number;
  maxWaitedMs: number;
};

type Waiter = {
  kind: SideRunKind;
  id: string;
  since: number;
  resolve: (lease: SideRunLease | null) => void;
  heldOnce: boolean;
  dropTimer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
};

type Running = {
  kind: SideRunKind;
  id: string;
  since: number;
  leaseTimer?: ReturnType<typeof setTimeout>;
};

export type HoldReason = "slot" | "owner-turn" | "owner-reading" | "pressure";

type State = {
  settings: SideRunSettings;
  waiters: Waiter[];
  running: Map<number, Running>;
  nextLease: number;
  owner: Map<string, { since: number; source: string }>;
  /** Sessions whose owner turn ended, and when. */
  reading: Map<string, number>;
  counts: Map<SideRunKind, SideRunCounts>;
  pressure?: { at: number; reading: PressureReading };
  lastHold?: { at: number; reason: HoldReason; why?: string };
  /** Owner turns that began preparing while a side run was running. */
  ownerTurnsOverlapped: number;
  ownerTurnsSeen: number;
  timer?: ReturnType<typeof setTimeout>;
  now: () => number;
  readFiles: () => PressureFiles;
  warn: (msg: string) => void;
};

const KEY = Symbol.for("openclaw.sideRunGovernor");
type Slot = { [KEY]?: State };

const fresh = (): State => ({
  settings: sideRunSettingsFromEnv(),
  waiters: [],
  running: new Map(),
  nextLease: 1,
  owner: new Map(),
  reading: new Map(),
  counts: new Map(),
  ownerTurnsOverlapped: 0,
  ownerTurnsSeen: 0,
  now: () => Date.now(),
  readFiles: readPressureFiles,
  warn: (msg) => console.warn(msg),
});

const state = (): State => {
  const g = globalThis as Slot;
  return (g[KEY] ??= fresh());
};

const countsOf = (s: State, kind: SideRunKind): SideRunCounts => {
  let c = s.counts.get(kind);
  if (!c) {
    c = {
      requested: 0,
      granted: 0,
      grantedAfterHold: 0,
      held: 0,
      dropped: 0,
      withdrawn: 0,
      drainReleased: 0,
      leaseExpired: 0,
      waitedMs: 0,
      maxWaitedMs: 0,
    };
    s.counts.set(kind, c);
  }
  return c;
};

export type SideRunLease = {
  readonly kind: SideRunKind;
  readonly waitedMs: number;
  release(): void;
};

const unref = <T extends ReturnType<typeof setTimeout>>(t: T): T => {
  (t as { unref?: () => void }).unref?.();
  return t;
};

function pressureNow(s: State): PressureReading {
  const t = s.now();
  if (!s.pressure || t - s.pressure.at >= s.settings.pressureIntervalMs) {
    let reading: PressureReading = { short: false };
    try {
      reading = judgePressure(s.readFiles(), s.settings);
    } catch {
      /* unreadable: not short */
    }
    s.pressure = { at: t, reading };
  }
  return s.pressure.reading;
}

function liveOwnerTurns(s: State): number {
  const t = s.now();
  let n = 0;
  for (const [k, v] of s.owner) {
    if (t - v.since > s.settings.ownerTurnMaxMs) {
      s.owner.delete(k);
    } else {
      n++;
    }
  }
  return n;
}

function readingWindows(s: State): number {
  const t = s.now();
  let n = 0;
  for (const [k, at] of s.reading) {
    if (t - at >= s.settings.ownerReadMs) {
      s.reading.delete(k);
    } else {
      n++;
    }
  }
  return n;
}

function finishWait(s: State, w: Waiter): number {
  if (w.dropTimer) {
    clearTimeout(w.dropTimer);
  }
  if (w.onAbort) {
    w.signal?.removeEventListener("abort", w.onAbort);
  }
  const waited = s.now() - w.since;
  const c = countsOf(s, w.kind);
  c.waitedMs += waited;
  if (waited > c.maxWaitedMs) {
    c.maxWaitedMs = waited;
  }
  return waited;
}

function grant(s: State, w: Waiter): void {
  const waited = finishWait(s, w);
  const c = countsOf(s, w.kind);
  if (w.heldOnce) {
    c.grantedAfterHold++;
  } else {
    c.granted++;
  }
  const id = s.nextLease++;
  const run: Running = { kind: w.kind, id: w.id, since: s.now() };
  s.running.set(id, run);
  let released = false;
  const release = (): void => {
    if (released) {
      return;
    }
    released = true;
    if (run.leaseTimer) {
      clearTimeout(run.leaseTimer);
    }
    s.running.delete(id);
    schedule(s, 0);
  };
  if (s.settings.leaseMaxMs > 0) {
    run.leaseTimer = unref(
      setTimeout(() => {
        if (released) {
          return;
        }
        countsOf(s, w.kind).leaseExpired++;
        s.warn(
          `[side-runs] lease of ${w.kind} ${w.id} not released after ${s.settings.leaseMaxMs} ms; released by the governor`,
        );
        release();
      }, s.settings.leaseMaxMs),
    );
  }
  w.resolve({ kind: w.kind, waitedMs: waited, release });
}

function holdReason(s: State, w: Waiter): { reason: HoldReason; why?: string } | undefined {
  if (s.running.size >= s.settings.maxConcurrent) {
    return { reason: "slot" };
  }
  if (liveOwnerTurns(s) > 0) {
    return { reason: "owner-turn" };
  }
  if (readingWindows(s) > 0) {
    return { reason: "owner-reading" };
  }
  const keptLongEnough = s.now() - w.since >= SIDE_RUN_POLICIES[w.kind].maxWaitMs;
  if (!keptLongEnough) {
    const p = pressureNow(s);
    if (p.short) {
      return { reason: "pressure", ...(p.why ? { why: p.why } : {}) };
    }
  }
  return undefined;
}

const byPriority = (a: Waiter, b: Waiter): number =>
  SIDE_RUN_POLICIES[a.kind].priority - SIDE_RUN_POLICIES[b.kind].priority || a.since - b.since;

function pump(s: State): void {
  s.timer = undefined;
  if (!s.settings.enabled) {
    for (const w of s.waiters.splice(0)) {
      grant(s, w);
    }
    return;
  }
  s.waiters.sort(byPriority);
  while (s.waiters.length > 0) {
    const w = s.waiters[0];
    const hold = holdReason(s, w);
    if (hold) {
      s.lastHold = { at: s.now(), ...hold };
      for (const x of s.waiters) {
        if (!x.heldOnce) {
          x.heldOnce = true;
          countsOf(s, x.kind).held++;
        }
      }
      // A slot frees on release (which pumps); an owner turn ends on its hook (which pumps). Pressure and the owner
      // mark's own expiry need a timer.
      if (hold.reason !== "slot") {
        schedule(s, s.settings.pressureIntervalMs);
      }
      return;
    }
    s.waiters.shift();
    grant(s, w);
  }
}

function schedule(s: State, ms: number): void {
  if (s.timer !== undefined) {
    if (ms > 0) {
      return;
    }
    clearTimeout(s.timer);
  }
  s.timer = unref(setTimeout(() => pump(s), ms));
}

/**
 * Ask for a slot. Resolves with a lease (call `release()` when the run ends, also on failure), or null when the request
 * was dropped, withdrawn by its signal or released by a restart drain without running. Never rejects.
 */
export function acquireSideRun(req: {
  kind: SideRunKind;
  id?: string;
  signal?: AbortSignal;
}): Promise<SideRunLease | null> {
  const s = state();
  const c = countsOf(s, req.kind);
  c.requested++;
  if (req.signal?.aborted) {
    c.withdrawn++;
    return Promise.resolve(null);
  }
  return new Promise<SideRunLease | null>((resolve) => {
    const w: Waiter = {
      kind: req.kind,
      id: req.id ?? `${req.kind}-${c.requested}`,
      since: s.now(),
      resolve,
      heldOnce: false,
    };
    const remove = (): boolean => {
      const i = s.waiters.indexOf(w);
      if (i < 0) {
        return false;
      }
      s.waiters.splice(i, 1);
      finishWait(s, w);
      return true;
    };
    const policy = SIDE_RUN_POLICIES[req.kind];
    if (policy.onExpire === "drop" && policy.maxWaitMs > 0) {
      w.dropTimer = unref(
        setTimeout(() => {
          if (remove()) {
            countsOf(s, req.kind).dropped++;
            resolve(null);
          }
        }, policy.maxWaitMs),
      );
    }
    if (req.signal) {
      w.signal = req.signal;
      w.onAbort = () => {
        if (remove()) {
          countsOf(s, req.kind).withdrawn++;
          resolve(null);
        }
      };
      req.signal.addEventListener("abort", w.onAbort, { once: true });
    }
    s.waiters.push(w);
    pump(s);
  });
}

/**
 * Run `fn` inside a slot; `onSkipped` answers instead when the request was dropped or withdrawn. The slot is released
 * when `fn` settles.
 */
export async function withSideRunSlot<T>(
  req: { kind: SideRunKind; id?: string; signal?: AbortSignal },
  fn: () => Promise<T>,
  onSkipped: () => T | Promise<T>,
): Promise<T> {
  const lease = await acquireSideRun(req);
  if (!lease) {
    return onSkipped();
  }
  try {
    return await fn();
  } finally {
    lease.release();
  }
}

/**
 * A gateway dispatch after its ack, for a prompt whose key is a side run's: the page's Fractal turn (`fractal-<P>`,
 * chat.send) or a subagent announce (`announce:…`, the `agent` method). It waits for a slot, dispatches, and releases
 * when the dispatch settles. Any other key dispatches at once. A request withdrawn by the run's abort still
 * dispatches, so the aborted signal ends it the way it always has.
 */
export function dispatchWhenSideRunGranted<T>(
  key: string | undefined,
  signal: AbortSignal | undefined,
  dispatch: () => Promise<T>,
): Promise<T> {
  const kind = sideRunKindOfRunId(key);
  // Any other prompt: the dispatch's own promise, untouched (not one microtask later).
  if (kind !== "fractal" && kind !== "announce") {
    return dispatch();
  }
  return (async () => {
    const since = Date.now();
    const lease = await acquireSideRun({ kind, id: key, ...(signal ? { signal } : {}) });
    // FORK 2026-12-14 (stuck guard, cause 6): an accepted announce that never ran left no trace; these two lines
    // say whether it got its slot and how its dispatch ended.
    console.info(
      `[side-run] ${kind} ${lease ? "granted" : "withdrawn"} key=${key} waitedMs=${Date.now() - since}`,
    );
    try {
      const out = await dispatch();
      console.info(`[side-run] ${kind} settled key=${key} ok`);
      return out;
    } catch (err) {
      console.info(`[side-run] ${kind} settled key=${key} error=${String(err).slice(0, 200)}`);
      throw err;
    } finally {
      lease?.release();
    }
  })();
}

// ─── owner turns ────────────────────────────────────────────────────────────────────────────────────────────

/** Is this run (or inbound message) the owner's own turn, rather than a side run or an automated session? */
export function isOwnerTurn(ctx: {
  sessionKey?: string;
  runId?: string;
  trigger?: string;
}): boolean {
  const key = ctx.sessionKey ?? "";
  if (!key) {
    return false;
  }
  if (ctx.trigger && ctx.trigger !== "user") {
    return false;
  }
  if (sideRunKindOfRunId(ctx.runId)) {
    return false;
  }
  if (key.startsWith("temp:")) {
    return false;
  }
  return (
    !/:(subagent|fractal|cron|heartbeat|active-memory)(:|$)/.test(key) && !key.includes("heartbeat")
  );
}

/** An owner turn of this session is being prepared (its earliest hook). */
export function noteOwnerTurnPreparing(sessionKey: string, source: string): void {
  const s = state();
  s.reading.delete(sessionKey);
  if (!s.owner.has(sessionKey)) {
    s.ownerTurnsSeen++;
    if (s.running.size > 0) {
      s.ownerTurnsOverlapped++;
    }
  }
  s.owner.set(sessionKey, { since: s.now(), source });
}

/** The owner turn of this session reached its model, or ended. */
export function noteOwnerTurnReady(sessionKey: string): void {
  const s = state();
  if (s.owner.delete(sessionKey) && s.waiters.length > 0) {
    schedule(s, 0);
  }
}

/** The owner turn of this session ended (its reply is on screen): the owner-reading window starts. */
export function noteOwnerTurnEnded(sessionKey: string): void {
  const s = state();
  s.owner.delete(sessionKey);
  if (s.settings.ownerReadMs > 0) {
    s.reading.set(sessionKey, s.now());
  }
  if (s.waiters.length > 0) {
    schedule(s, 0);
  }
}

// ─── restart drain ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * A restart drain must not wait for a request this governor holds: a kept request is granted at once (a run that starts
 * during a drain is held by the drain at its first model call, and resumed after the restart), a droppable one is
 * dropped. Registered once on the drain's global registry; every copy of this module shares the one state.
 */
export const sideRunDrainParticipant = {
  async drain(): Promise<RestartDrainReport> {
    const s = state();
    const ended: string[] = [];
    for (const w of s.waiters.splice(0)) {
      countsOf(s, w.kind).drainReleased++;
      ended.push(`${w.kind}:${w.id}`);
      if (SIDE_RUN_POLICIES[w.kind].onExpire === "drop") {
        finishWait(s, w);
        w.resolve(null);
      } else {
        grant(s, w);
      }
    }
    return { held: [], ended, unfinished: [] };
  },
  release(): void {},
};
registerRestartDrainParticipant("side-run-governor", sideRunDrainParticipant);

// ─── reading it ─────────────────────────────────────────────────────────────────────────────────────────────

export type SideRunSnapshot = {
  enabled: boolean;
  settings: SideRunSettings;
  policies: Record<SideRunKind, SideRunPolicy>;
  kinds: Record<string, SideRunCounts & { waiting: number; running: number }>;
  waiting: Array<{ kind: SideRunKind; id: string; waitedMs: number }>;
  running: Array<{ kind: SideRunKind; id: string; forMs: number }>;
  ownerTurnsPreparing: Array<{ sessionKey: string; forMs: number; source: string }>;
  ownerReading: Array<{ sessionKey: string; forMs: number }>;
  ownerTurnsSeen: number;
  ownerTurnsOverlapped: number;
  lastHold?: { agoMs: number; reason: HoldReason; why?: string };
  pressure?: PressureReading & { agoMs: number };
};

export function sideRunSnapshot(): SideRunSnapshot {
  const s = state();
  const t = s.now();
  liveOwnerTurns(s);
  readingWindows(s);
  const kinds: SideRunSnapshot["kinds"] = {};
  for (const kind of Object.keys(SIDE_RUN_POLICIES) as SideRunKind[]) {
    kinds[kind] = {
      ...countsOf(s, kind),
      waiting: s.waiters.filter((w) => w.kind === kind).length,
      running: [...s.running.values()].filter((r) => r.kind === kind).length,
    };
  }
  return {
    enabled: s.settings.enabled,
    settings: { ...s.settings },
    policies: SIDE_RUN_POLICIES,
    kinds,
    waiting: s.waiters.map((w) => ({ kind: w.kind, id: w.id, waitedMs: t - w.since })),
    running: [...s.running.values()].map((r) => ({ kind: r.kind, id: r.id, forMs: t - r.since })),
    ownerTurnsPreparing: [...s.owner].map(([sessionKey, v]) => ({
      sessionKey,
      forMs: t - v.since,
      source: v.source,
    })),
    ownerReading: [...s.reading].map(([sessionKey, at]) => ({ sessionKey, forMs: t - at })),
    ownerTurnsSeen: s.ownerTurnsSeen,
    ownerTurnsOverlapped: s.ownerTurnsOverlapped,
    ...(s.lastHold
      ? {
          lastHold: {
            agoMs: t - s.lastHold.at,
            reason: s.lastHold.reason,
            ...(s.lastHold.why ? { why: s.lastHold.why } : {}),
          },
        }
      : {}),
    ...(s.pressure ? { pressure: { ...s.pressure.reading, agoMs: t - s.pressure.at } } : {}),
  };
}

/** Override settings (a plugin's config, a test). Unknown keys are ignored. */
export function configureSideRunGovernor(partial: Partial<SideRunSettings>): void {
  const s = state();
  s.settings = { ...s.settings, ...partial };
  s.pressure = undefined;
  schedule(s, 0);
}

export const __testing = {
  reset(over?: {
    now?: () => number;
    readFiles?: () => PressureFiles;
    settings?: Partial<SideRunSettings>;
  }) {
    const g = globalThis as Slot;
    const old = g[KEY];
    if (old?.timer) {
      clearTimeout(old.timer);
    }
    const s = fresh();
    if (over?.now) {
      s.now = over.now;
    }
    if (over?.readFiles) {
      s.readFiles = over.readFiles;
    }
    // The shared test setup switches the governor off for every other test; its own tests switch it on.
    s.settings = { ...s.settings, enabled: true, ...over?.settings };
    s.warn = () => {};
    g[KEY] = s;
    return s;
  },
  pump: () => pump(state()),
};
