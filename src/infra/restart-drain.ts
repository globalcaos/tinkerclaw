/**
 * FORK 2026-09-29 (TINKER_UI_DESIGN_BIBLE/lifecycles.md L4b) — the restart drain: before the gateway
 * stops, every runner brings its live turns to a model-call boundary, so no paid output is cut.
 *
 * Participants register here (the embedded runner in core; the cc-bridge through the same global
 * key, since a bundled extension may not import core modules; since 2026-10-01 chat.send's
 * `preparing` tracker, see createPreparingPromptTracker below). `drainForRestart` runs them all in
 * parallel within one budget. While a drain is active, runs that START are held at their first model
 * call too (`isRestartDrainActive`), so nothing slips in between the drain and the stop.
 *
 * The contract the key carries, for a participant outside core:
 *   globalThis[Symbol.for("openclaw.restartDrain")] = { participants: Map<id, participant>, active }
 *   participant = {
 *     drain(budgetMs, othersSettled?): Promise<RestartDrainReport>,
 *     release(): void | Promise<void>,
 *     outlives?(sessionId): boolean,
 *   }
 * `othersSettled` (since 2026-12-11) resolves once every OTHER participant's drain has settled. A
 * participant may ignore it (the embedded runner and the cc-bridge do); `preparing` uses it to stop
 * waiting a short grace after the runners are done (createPreparingPromptTracker below).
 * `outlives` (since 2026-12-22): this session's turn is in a process of its own, which goes on
 * after this one has gone. A restart leaves its run alone (`outlivesRestart`). The state
 * object may also carry `releaseListeners` (core's own bookkeeping for setRestartAwareTimeout); a
 * participant outside core neither reads nor writes it, and may create the object without it.
 */
export type RestartDrainReport = {
  /** Turns held at a model-call boundary. Nothing further is spent on them. */
  held: string[];
  /**
   * Turns that finished on their own inside the budget. From `preparing`: prompts that left
   * preparation inside the budget. Their run started (where the runner's own hold takes over), the
   * reply pipeline steered, backlogged or refused them, or they were aborted or settled.
   */
  ended: string[];
  /**
   * Turns still mid-call when the budget ran out; a stop cuts them (still resumed at boot). From
   * `preparing`: prompts acked and still preparing when it settled. Their run never started; the
   * prompt ledger keeps each one on disk and dispatches it again after the restart. Each one is
   * logged with its session.
   */
  unfinished: string[];
};

export type RestartDrainParticipant = {
  /** `othersSettled` resolves once every other participant's drain has settled (optional to use). */
  drain(budgetMs: number, othersSettled?: Promise<void>): Promise<RestartDrainReport>;
  release(): void | Promise<void>;
  /** This session's turn is in a process that goes on without this one. */
  outlives?(sessionId: string): boolean;
};

type DrainState = {
  participants: Map<string, RestartDrainParticipant>;
  active: boolean;
  /** Called at every releaseRestartDrain. Optional: a copy outside core creates the state without it. */
  releaseListeners?: Set<() => void>;
};

const KEY = Symbol.for("openclaw.restartDrain");

function state(): DrainState {
  const g = globalThis as Record<symbol, DrainState | undefined>;
  let s = g[KEY];
  if (!s) {
    s = { participants: new Map(), active: false };
    g[KEY] = s;
  }
  return s;
}

export function registerRestartDrainParticipant(
  id: string,
  participant: RestartDrainParticipant,
): () => void {
  state().participants.set(id, participant);
  return () => {
    if (state().participants.get(id) === participant) {
      state().participants.delete(id);
    }
  };
}

export function isRestartDrainActive(): boolean {
  return state().active;
}

/** Does a participant have this session's turn in a process of its own, for the next gateway to go on with? */
export function outlivesRestart(sessionId: string): boolean {
  return [...state().participants.values()].some((p) => p.outlives?.(sessionId) === true);
}

export type RestartDrainResult = {
  ms: number;
  byParticipant: Record<string, RestartDrainReport>;
  held: number;
  ended: number;
  unfinished: number;
};

const EMPTY: RestartDrainReport = { held: [], ended: [], unfinished: [] };

export async function drainForRestart(budgetMs: number): Promise<RestartDrainResult> {
  const s = state();
  s.active = true;
  const startedAt = Date.now();
  const entries = [...s.participants.entries()];
  // One "settled" signal per participant; each participant is handed the others' signals joined.
  const settledSignals = entries.map(() => {
    let done: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      done = resolve;
    });
    return { promise, done };
  });
  const othersSettled = (index: number): Promise<void> =>
    Promise.all(settledSignals.filter((_, i) => i !== index).map((x) => x.promise)).then(() => {});
  const reports = await Promise.all(
    entries.map(async ([id, p], index) => {
      try {
        return [id, await p.drain(Math.max(0, budgetMs), othersSettled(index))] as const;
      } catch {
        return [id, EMPTY] as const;
      } finally {
        settledSignals[index]?.done();
      }
    }),
  );
  const byParticipant = Object.fromEntries(reports);
  const sum = (k: keyof RestartDrainReport) =>
    reports.reduce((n, [, r]) => n + (r[k]?.length ?? 0), 0);
  return {
    ms: Date.now() - startedAt,
    byParticipant,
    held: sum("held"),
    ended: sum("ended"),
    unfinished: sum("unfinished"),
  };
}

/** The restart was called off: every held turn goes on as if nothing happened. */
export async function releaseRestartDrain(): Promise<void> {
  const s = state();
  s.active = false;
  // Every restart-aware timer alive now starts a full new window (setRestartAwareTimeout).
  for (const listener of s.releaseListeners ?? []) {
    try {
      listener();
    } catch {
      // one timer's bookkeeping must not keep the others, or the participants, held
    }
  }
  await Promise.all(
    [...s.participants.values()].map(async (p) => {
      try {
        await p.release();
      } catch {
        // a participant that cannot release must not keep the others held
      }
    }),
  );
}

// ── timers that expire a run ─────────────────────────────────────────────────────────────────────

/**
 * FORK 2026-12-11 (lifecycles.md L4b; bug-log `drain-waits-then-kills`, same class as
 * `fast-fail-kills-held-turn`). A timer that fails a run for silence or for time must not fail one
 * the drain holds on purpose. On 12-11 each 600 s drain ended with the turns it held dying as
 * `FailoverError: LLM request timed out.`: the embedded runner's LLM idle watchdog
 * (llm-idle-timeout.ts) ran its 600 s window over a cc-bridge worker the bridge had frozen.
 *
 * A plain setTimeout, except: when it comes due while a drain is active it does not fire, and every
 * releaseRestartDrain (the restart was called off, or the process goes on after an in-process
 * restart) re-arms it for a full `ms` from the release, whether it had come due or not. A stop that
 * follows the drain ends the process with the run still held, which boot recovery resumes.
 */
export type RestartAwareTimer = { clear(): void };

export function setRestartAwareTimeout(onExpire: () => void, ms: number): RestartAwareTimer {
  const s = state();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const listeners = (s.releaseListeners ??= new Set());
  const finish = (): void => {
    done = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    listeners.delete(onRelease);
  };
  const fire = (): void => {
    timer = undefined;
    if (done || state().active) {
      // Held: wait for the release (onRelease), or for the stop.
      return;
    }
    finish();
    onExpire();
  };
  const arm = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(fire, Math.min(Math.max(0, ms), MAX_TIMER_MS));
  };
  function onRelease(): void {
    if (!done) {
      arm();
    }
  }
  listeners.add(onRelease);
  arm();
  return { clear: finish };
}

// ── `preparing`: prompts acked whose run has not started yet ─────────────────────────────────────

/**
 * FORK 2026-10-01 (TINKER_UI_DESIGN_BIBLE/lifecycles.md L4b; bug-log.md [chat-divergence] cause 6).
 * The runner participants know a turn only once its run is live. Between chat.send's ack and that
 * moment a prompt can spend seconds to minutes in media and link understanding, the preflight
 * compaction or a memory flush. On 2026-09-30 a staged-build restart drained `held=1 ended=0
 * unfinished=0` (the held run was another session's bridge worker) and stopped while prompt a247f622
 * was still in a memory-flush compaction, and nothing re-ran it after boot.
 *
 * A tracker is that span's participant. Its owner tracks a prompt from the ack until the prompt's run
 * starts or until the prompt no longer needs a run of its own (steered, backlogged or refused,
 * aborted, settled). `drain(budget, othersSettled?)` waits until nothing is preparing, counting
 * prompts acked while it waits, and at most until the first of:
 *   - `graceMs` after `othersSettled` resolved (every runner is held or done), and
 *   - the budget.
 * `graceMs` is 5000, or OPENCLAW_RESTART_DRAIN_PREPARING_MS when that is a number >= 0. With no
 * `othersSettled` (an old caller, a test) only the budget bounds it, as before 2026-12-11. It reports
 * the prompts that left as `ended` and the ones still preparing as `unfinished`, and logs each of
 * those once, through the logger tracked with it (the start is machine-read; keep it exact):
 *   restart drain (preparing): UNFINISHED key=<promptKey> sessionKey=<sessionKey> preparingMs=<ms>
 *   — acked, its run never started; the prompt ledger dispatches it again after the restart
 * It holds nothing, so `release` has nothing to let go of.
 *
 * FORK 2026-12-11 (bug-log `drain-waits-then-kills`), the 2026-09-30 case itself, no longer a limit:
 * a prompt acked behind a busy turn, or behind a preparation that makes a model call of its own (the
 * memory flush is an embedded run), cannot leave preparation while the drain holds that turn or
 * call. Until 12-11 the drain waited out its whole budget for it (600 s at each of three restarts
 * that day, against about 20 s for the runners) and the stop then lost the prompt. Since the prompt
 * ledger keeps every accepted prompt on disk and dispatches it again after the restart, waiting buys
 * nothing: the grace only lets a prompt that is about to start do so.
 *
 * State lives on the tracker; only the registration goes through this file's global key. chat.ts
 * creates one tracker and registers it when it loads, so a drain run from any copy of this module
 * finds it, and no copy of this module can replace it (see the vitest note at the end of the file).
 */
export type PreparingPrompt = {
  /** The prompt's idempotency key (chat.send's runId). */
  promptKey: string;
  sessionKey: string;
  /** When the prompt was acked, in ms since the epoch. */
  since: number;
};

/** Where an unfinished prompt's line goes: the owner's own logger (chat.send: the gateway's). */
export type PreparingPromptLog = { warn(message: string): void };

export type PreparingPromptTracker = {
  /**
   * Track one prompt. The returned release drops only this entry and may be called any number of
   * times. A prompt with no key is not tracked.
   */
  track(params: {
    promptKey: string;
    sessionKey: string;
    since?: number;
    log: PreparingPromptLog;
  }): () => void;
  /** The prompts still preparing, oldest first (copies). */
  list(): PreparingPrompt[];
  /** The participant's drain (see above). */
  drain(budgetMs: number, othersSettled?: Promise<void>): Promise<RestartDrainReport>;
  participant: RestartDrainParticipant;
};

/** The id chat.send's tracker registers under: its report is `byParticipant.preparing`. */
export const PREPARING_PARTICIPANT_ID = "preparing";

/** Node fires a setTimeout delay above 2^31-1 ms after 1 ms; OPENCLAW_RESTART_DRAIN_MS is free. */
const MAX_TIMER_MS = 2_147_483_647;

const DEFAULT_PREPARING_GRACE_MS = 5_000;

/** The grace `preparing` keeps after the others settled; read at each drain. */
function resolvePreparingGraceMs(): number {
  const raw = process.env.OPENCLAW_RESTART_DRAIN_PREPARING_MS?.trim();
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) {
      return Math.floor(n);
    }
  }
  return DEFAULT_PREPARING_GRACE_MS;
}

type PreparingEntry = PreparingPrompt & { log: PreparingPromptLog };

export function createPreparingPromptTracker(): PreparingPromptTracker {
  const prompts = new Set<PreparingEntry>();
  const listeners = new Set<() => void>();
  const notify = (): void => {
    // A listener only ever deletes itself, which a Set allows mid-iteration.
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // A drain's bookkeeping must never break the send whose change woke it.
      }
    }
  };

  const track: PreparingPromptTracker["track"] = (params) => {
    const promptKey = typeof params.promptKey === "string" ? params.promptKey.trim() : "";
    if (!promptKey) {
      return () => {};
    }
    const entry: PreparingEntry = {
      promptKey,
      sessionKey: typeof params.sessionKey === "string" ? params.sessionKey.trim() : "",
      since:
        typeof params.since === "number" && Number.isFinite(params.since)
          ? params.since
          : Date.now(),
      log: params.log,
    };
    prompts.add(entry);
    notify();
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      prompts.delete(entry);
      notify();
    };
  };

  const drain = (budgetMs: number, othersSettled?: Promise<void>): Promise<RestartDrainReport> =>
    new Promise<RestartDrainReport>((resolve) => {
      const budget = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : 0;
      const graceMs = resolvePreparingGraceMs();
      // Every prompt preparing at any moment of this drain, so one acked and placed while it waits
      // is reported too.
      const seen = new Set<PreparingEntry>();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      function settle(): void {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
        }
        listeners.delete(onChange);
        const left = [...prompts];
        // Resolve first: a log sink that throws must not leave the drain hanging.
        resolve({
          held: [],
          ended: [...seen].filter((entry) => !prompts.has(entry)).map((entry) => entry.promptKey),
          unfinished: left.map((entry) => entry.promptKey),
        });
        const now = Date.now();
        for (const entry of left) {
          try {
            entry.log.warn(
              `restart drain (preparing): UNFINISHED key=${entry.promptKey} sessionKey=${entry.sessionKey || "-"} preparingMs=${Math.max(0, now - entry.since)} — acked, its run never started; the prompt ledger dispatches it again after the restart`,
            );
          } catch {
            // logging is best-effort
          }
        }
      }
      function onChange(): void {
        for (const entry of prompts) {
          seen.add(entry);
        }
        if (prompts.size === 0) {
          settle();
        }
      }
      listeners.add(onChange);
      onChange();
      if (!settled) {
        timer = setTimeout(settle, Math.min(budget, MAX_TIMER_MS));
        // The runners are held or done: what still prepares waits behind them, and is on disk.
        void othersSettled?.then(
          () => {
            if (!settled) {
              graceTimer = setTimeout(settle, Math.min(graceMs, MAX_TIMER_MS));
            }
          },
          () => {},
        );
      }
    });

  return {
    track,
    list: () =>
      [...prompts].map(({ promptKey, sessionKey, since }) => ({ promptKey, sessionKey, since })),
    drain,
    participant: {
      drain,
      // It holds nothing: a prompt that left preparation is held, or not, by its runner's participant.
      release: () => {},
    },
  };
}

export const __testing = {
  reset() {
    const s = state();
    s.participants.clear();
    s.active = false;
    s.releaseListeners?.clear();
  },
};

// Under vitest's non-isolated runner a worker re-evaluates every module for each test file, while
// the participants map lives on globalThis and survives. chat.ts registers `preparing` when it
// loads, so a test file that left a chat.send dispatch pending forever (chat.dedup.test.ts) would
// make every later drain in that worker wait out its whole budget (server-close.test.ts drains
// under fake timers and would hang). A file that loads chat.ts registers a fresh tracker after this
// runs. Never in production: there this module is evaluated before chat.ts registers, and a second
// copy loaded later must not drop the live registration.
if (process.env.VITEST) {
  state().participants.delete(PREPARING_PARTICIPANT_ID);
}
