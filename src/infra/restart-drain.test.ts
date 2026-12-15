import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __testing,
  createPreparingPromptTracker,
  drainForRestart,
  isRestartDrainActive,
  PREPARING_PARTICIPANT_ID,
  registerRestartDrainParticipant,
  releaseRestartDrain,
  setRestartAwareTimeout,
  type RestartDrainReport,
  type RestartDrainResult,
} from "./restart-drain.js";

// Before each test as well as after: vitest runs a worker's files against one global
// (isolate: false), and chat.ts registers the `preparing` participant there when it loads.
beforeEach(() => __testing.reset());
afterEach(() => {
  vi.useRealTimers();
  __testing.reset();
});

describe("restart drain", () => {
  it("runs every participant within one budget and sums their reports", async () => {
    registerRestartDrainParticipant("embedded", {
      drain: async () => ({ held: ["a"], ended: ["b"], unfinished: [] }),
      release: () => {},
    });
    registerRestartDrainParticipant("cc-bridge", {
      drain: async () => ({ held: ["c"], ended: [], unfinished: ["d"] }),
      release: () => {},
    });
    const r = await drainForRestart(1_000);
    expect(r).toMatchObject({ held: 2, ended: 1, unfinished: 1 });
    expect(Object.keys(r.byParticipant).toSorted()).toEqual(["cc-bridge", "embedded"]);
    expect(isRestartDrainActive()).toBe(true);
  });

  it("a participant that throws counts as empty and never blocks the others", async () => {
    registerRestartDrainParticipant("bad", {
      drain: async () => {
        throw new Error("boom");
      },
      release: () => {},
    });
    registerRestartDrainParticipant("good", {
      drain: async () => ({ held: ["x"], ended: [], unfinished: [] }),
      release: () => {},
    });
    expect((await drainForRestart(10)).held).toBe(1);
  });

  it("release clears the active flag and releases every participant", async () => {
    const a = vi.fn();
    const b = vi.fn(() => {
      throw new Error("cannot");
    });
    registerRestartDrainParticipant("a", {
      drain: async () => ({ held: [], ended: [], unfinished: [] }),
      release: a,
    });
    registerRestartDrainParticipant("b", {
      drain: async () => ({ held: [], ended: [], unfinished: [] }),
      release: b,
    });
    await drainForRestart(10);
    await releaseRestartDrain();
    expect(isRestartDrainActive()).toBe(false);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("unregister removes only the participant it registered", async () => {
    const off = registerRestartDrainParticipant("p", {
      drain: async () => ({ held: ["1"], ended: [], unfinished: [] }),
      release: () => {},
    });
    off();
    expect((await drainForRestart(10)).held).toBe(0);
  });
});

// FORK 2026-10-01 (lifecycles.md L4b; bug-log.md [chat-divergence] cause 6): a prompt acked and still
// preparing is a turn no runner participant knows about yet. CONTROL: on the parent tree there is
// no tracker, so the drain reports nothing for a prompt that is still preparing.
describe("restart drain: prompts still preparing", () => {
  const capture = () => {
    const warned: string[] = [];
    return {
      warned,
      log: {
        warn: (line: string) => {
          warned.push(line);
        },
      },
    };
  };

  it("a prompt still preparing when the budget runs out is reported unfinished, and logged once with its session", async () => {
    vi.useFakeTimers();
    const { warned, log } = capture();
    const tracker = createPreparingPromptTracker();
    registerRestartDrainParticipant(PREPARING_PARTICIPANT_ID, tracker.participant);
    // The 2026-09-30 shape: acked, then 30 s in a memory-flush compaction before its first call.
    const release = tracker.track({
      promptKey: "a247f622",
      sessionKey: "agent:main:tinker:mt79j0oy",
      since: Date.now(),
      log,
    });
    setTimeout(release, 30_000);

    const drained = drainForRestart(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await drained;

    expect(result.byParticipant[PREPARING_PARTICIPANT_ID]).toEqual({
      held: [],
      ended: [],
      unfinished: ["a247f622"],
    });
    expect(result.unfinished).toBe(1);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(
      /^restart drain \(preparing\): UNFINISHED key=a247f622 sessionKey=agent:main:tinker:mt79j0oy preparingMs=5000 /,
    );

    // When it does leave preparation, the tracker lets go of it.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(tracker.list()).toEqual([]);
  });

  it("a prompt whose run starts inside the budget is reported ended, and the drain returns then", async () => {
    vi.useFakeTimers();
    const { warned, log } = capture();
    const tracker = createPreparingPromptTracker();
    registerRestartDrainParticipant(PREPARING_PARTICIPANT_ID, tracker.participant);
    const release = tracker.track({ promptKey: "k-starts", sessionKey: "agent:main:main", log });
    // chat.send's onAgentRunStart: the run reaches its first model call, where the runner holds it.
    setTimeout(release, 1_000);

    let result: RestartDrainResult | undefined;
    void drainForRestart(5_000).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(result?.byParticipant[PREPARING_PARTICIPANT_ID]).toEqual({
      held: [],
      ended: ["k-starts"],
      unfinished: [],
    });
    expect(result?.ms).toBeLessThan(5_000);
    expect(warned).toEqual([]);
  });

  it("a prompt acked while the drain waits is waited for too", async () => {
    vi.useFakeTimers();
    const { log } = capture();
    const tracker = createPreparingPromptTracker();
    const releaseFirst = tracker.track({ promptKey: "k-before", sessionKey: "s", log });
    let report: RestartDrainReport | undefined;
    void tracker.drain(10_000).then((r) => {
      report = r;
    });
    let releaseSecond: () => void = () => {};
    setTimeout(() => {
      releaseSecond = tracker.track({ promptKey: "k-during", sessionKey: "s", log });
    }, 500);
    setTimeout(() => releaseFirst(), 1_000);
    setTimeout(() => releaseSecond(), 2_000);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(report).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(report).toEqual({ held: [], ended: ["k-before", "k-during"], unfinished: [] });
  });

  it("each release drops only its own entry, any number of times; a prompt with no key is not tracked", () => {
    const { log } = capture();
    const tracker = createPreparingPromptTracker();
    const first = tracker.track({ promptKey: "same", sessionKey: "s", since: 1, log });
    const second = tracker.track({ promptKey: "same", sessionKey: "s", since: 2, log });
    const keyless = tracker.track({ promptKey: "  ", sessionKey: "s", log });
    first();
    first();
    keyless();
    expect(tracker.list()).toEqual([{ promptKey: "same", sessionKey: "s", since: 2 }]);
    second();
    expect(tracker.list()).toEqual([]);
  });

  it("with nothing preparing it answers at once, and has nothing to release", async () => {
    vi.useFakeTimers();
    const { log } = capture();
    const tracker = createPreparingPromptTracker();
    tracker.track({ promptKey: "gone", sessionKey: "s", log })();
    let report: RestartDrainReport | undefined;
    void tracker.drain(60_000).then((r) => {
      report = r;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toEqual({ held: [], ended: [], unfinished: [] });
    expect(() => tracker.participant.release()).not.toThrow();
  });

  it("a `preparing` participant left by an earlier test file is dropped when this module is evaluated again", async () => {
    // What chat.dedup.test.ts leaves behind: a tracker whose sends never settle. Without the drop,
    // every later drain in the same worker waits out its budget (forever, under fake timers).
    registerRestartDrainParticipant(PREPARING_PARTICIPANT_ID, {
      drain: () => new Promise<RestartDrainReport>(() => {}),
      release: () => {},
    });
    vi.resetModules();
    const fresh = await import("./restart-drain.js");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      fresh.drainForRestart(10),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the drain waited on a stale `preparing` tracker")),
          1_000,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    expect(result.byParticipant[PREPARING_PARTICIPANT_ID]).toBeUndefined();
  });

  it("a log sink that throws breaks neither the drain nor the send that ended it", async () => {
    vi.useFakeTimers();
    const broken = {
      warn: () => {
        throw new Error("sink down");
      },
    };
    const tracker = createPreparingPromptTracker();
    const release = tracker.track({ promptKey: "k", sessionKey: "s", log: broken });
    let report: RestartDrainReport | undefined;
    void tracker.drain(1_000).then((r) => {
      report = r;
    });
    expect(() => release()).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toEqual({ held: [], ended: ["k"], unfinished: [] });

    tracker.track({ promptKey: "stuck", sessionKey: "s", log: broken });
    let late: RestartDrainReport | undefined;
    void tracker.drain(1_000).then((r) => {
      late = r;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(late).toEqual({ held: [], ended: [], unfinished: ["stuck"] });
  });
});

// FORK 2026-12-11 (lifecycles.md L4b; bug-log `drain-waits-then-kills`): three restarts on 12-11
// each drained 600 s, the whole budget, for prompts acked behind a turn the same drain had frozen.
// The prompt ledger keeps every accepted prompt on disk, so `preparing` no longer waits for one:
// it settles a short grace after every other participant has settled.
describe("restart drain: `preparing` settles a grace after the others", () => {
  const capture = () => {
    const warned: string[] = [];
    return { warned, log: { warn: (line: string) => void warned.push(line) } };
  };
  const otherSettlingAfter = (ms: number) => ({
    drain: () =>
      new Promise<RestartDrainReport>((resolve) => {
        setTimeout(() => resolve({ held: ["turn"], ended: [], unfinished: [] }), ms);
      }),
    release: () => {},
  });

  afterEach(() => {
    delete process.env.OPENCLAW_RESTART_DRAIN_PREPARING_MS;
  });

  it("a prompt that never leaves preparation ends the drain 5 s after the others, reported and logged once", async () => {
    vi.useFakeTimers();
    const { warned, log } = capture();
    const tracker = createPreparingPromptTracker();
    registerRestartDrainParticipant(PREPARING_PARTICIPANT_ID, tracker.participant);
    registerRestartDrainParticipant("cc-bridge", otherSettlingAfter(20_000));
    // Acked behind the turn the drain froze: it never leaves preparation.
    tracker.track({ promptKey: "k-behind", sessionKey: "agent:main:tinker:t1", log });

    let result: RestartDrainResult | undefined;
    void drainForRestart(600_000).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(24_999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);

    expect(result?.ms).toBe(25_000);
    expect(result?.byParticipant[PREPARING_PARTICIPANT_ID]).toEqual({
      held: [],
      ended: [],
      unfinished: ["k-behind"],
    });
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(
      /^restart drain \(preparing\): UNFINISHED key=k-behind sessionKey=agent:main:tinker:t1 preparingMs=25000 /,
    );
    expect(warned[0]).toMatch(
      / — acked, its run never started; the prompt ledger dispatches it again after the restart$/,
    );
    await vi.advanceTimersByTimeAsync(600_000);
    expect(warned).toHaveLength(1);
  });

  it("with nothing preparing the drain ends when the others end, and every participant is told when the others settled", async () => {
    vi.useFakeTimers();
    const tracker = createPreparingPromptTracker();
    const drainArgs: unknown[][] = [];
    registerRestartDrainParticipant(PREPARING_PARTICIPANT_ID, {
      drain: (...args: Parameters<typeof tracker.drain>) => {
        drainArgs.push(args);
        return tracker.drain(...args);
      },
      release: () => {},
    });
    registerRestartDrainParticipant("cc-bridge", otherSettlingAfter(20_000));

    let result: RestartDrainResult | undefined;
    void drainForRestart(600_000).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(result?.ms).toBe(20_000);
    expect(result?.unfinished).toBe(0);
    expect(drainArgs).toHaveLength(1);
    expect(drainArgs[0]?.[1]).toBeInstanceOf(Promise);
  });

  it("a prompt that leaves preparation inside the grace is reported ended", async () => {
    vi.useFakeTimers();
    const { warned, log } = capture();
    const tracker = createPreparingPromptTracker();
    registerRestartDrainParticipant(PREPARING_PARTICIPANT_ID, tracker.participant);
    registerRestartDrainParticipant("embedded", otherSettlingAfter(1_000));
    const release = tracker.track({ promptKey: "k-late", sessionKey: "s", log });
    setTimeout(release, 3_000);

    let result: RestartDrainResult | undefined;
    void drainForRestart(600_000).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(result?.byParticipant[PREPARING_PARTICIPANT_ID]).toEqual({
      held: [],
      ended: ["k-late"],
      unfinished: [],
    });
    expect(warned).toEqual([]);
  });

  it("OPENCLAW_RESTART_DRAIN_PREPARING_MS sets the grace", async () => {
    vi.useFakeTimers();
    process.env.OPENCLAW_RESTART_DRAIN_PREPARING_MS = "1500";
    const { log } = capture();
    const tracker = createPreparingPromptTracker();
    tracker.track({ promptKey: "k", sessionKey: "s", log });
    let report: RestartDrainReport | undefined;
    void tracker.drain(600_000, Promise.resolve()).then((r) => {
      report = r;
    });
    await vi.advanceTimersByTimeAsync(1_499);
    expect(report).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(report?.unfinished).toEqual(["k"]);
  });

  it("the budget still bounds the grace", async () => {
    vi.useFakeTimers();
    const { log } = capture();
    const tracker = createPreparingPromptTracker();
    tracker.track({ promptKey: "k", sessionKey: "s", log });
    let report: RestartDrainReport | undefined;
    void tracker.drain(2_000, Promise.resolve()).then((r) => {
      report = r;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(report?.unfinished).toEqual(["k"]);
  });

  it("with no second argument (an old caller) it waits the whole budget, as before", async () => {
    vi.useFakeTimers();
    const { warned, log } = capture();
    const tracker = createPreparingPromptTracker();
    tracker.track({ promptKey: "k-old", sessionKey: "s", log });
    let report: RestartDrainReport | undefined;
    void tracker.drain(600_000).then((r) => {
      report = r;
    });
    await vi.advanceTimersByTimeAsync(599_999);
    expect(report).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(report).toEqual({ held: [], ended: [], unfinished: ["k-old"] });
    expect(warned).toHaveLength(1);
  });
});

// FORK 2026-12-11 (bug-log `drain-waits-then-kills`): a timer that expires a run must not expire one
// the drain holds; the release gives it a full new window.
describe("restart drain: setRestartAwareTimeout", () => {
  it("does not expire while a drain is active, and gives a full window after the release", async () => {
    vi.useFakeTimers();
    const expired = vi.fn();
    await drainForRestart(0);
    setRestartAwareTimeout(expired, 600_000);
    await vi.advanceTimersByTimeAsync(700_000);
    expect(expired).not.toHaveBeenCalled();
    await releaseRestartDrain();
    await vi.advanceTimersByTimeAsync(599_999);
    expect(expired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it("a window that spanned a drain restarts at the release, even if it had not run out", async () => {
    vi.useFakeTimers();
    const expired = vi.fn();
    setRestartAwareTimeout(expired, 600_000);
    await vi.advanceTimersByTimeAsync(500_000);
    await drainForRestart(0);
    await vi.advanceTimersByTimeAsync(50_000);
    await releaseRestartDrain();
    await vi.advanceTimersByTimeAsync(599_999);
    expect(expired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it("outside a drain it fires as a plain timeout; a cleared one never fires", async () => {
    vi.useFakeTimers();
    const expired = vi.fn();
    const cleared = vi.fn();
    setRestartAwareTimeout(expired, 1_000);
    setRestartAwareTimeout(cleared, 1_000).clear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(cleared).not.toHaveBeenCalled();
    // A cleared timer is not re-armed by a later release.
    await drainForRestart(0);
    await releaseRestartDrain();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(cleared).not.toHaveBeenCalled();
  });
});
