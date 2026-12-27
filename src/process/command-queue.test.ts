import { importFreshModule } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLane } from "./lanes.js";

const diagnosticMocks = vi.hoisted(() => ({
  logLaneEnqueue: vi.fn(),
  logLaneDequeue: vi.fn(),
  diag: {
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../logging/diagnostic-runtime.js", () => ({
  logLaneEnqueue: diagnosticMocks.logLaneEnqueue,
  logLaneDequeue: diagnosticMocks.logLaneDequeue,
  diagnosticLogger: diagnosticMocks.diag,
}));

type CommandQueueModule = typeof import("./command-queue.js");

let clearCommandLane: CommandQueueModule["clearCommandLane"];
let describeQueuedSession: CommandQueueModule["describeQueuedSession"];
let CommandLaneClearedError: CommandQueueModule["CommandLaneClearedError"];
let enqueueCommand: CommandQueueModule["enqueueCommand"];
let enqueueCommandInLane: CommandQueueModule["enqueueCommandInLane"];
let GatewayDrainingError: CommandQueueModule["GatewayDrainingError"];
let getActiveTaskCount: CommandQueueModule["getActiveTaskCount"];
let getQueueSize: CommandQueueModule["getQueueSize"];
let LanePriority: CommandQueueModule["LanePriority"];
let markGatewayDraining: CommandQueueModule["markGatewayDraining"];
let resetAllLanes: CommandQueueModule["resetAllLanes"];
let resetCommandQueueStateForTest: CommandQueueModule["resetCommandQueueStateForTest"];
let setCommandLaneConcurrency: CommandQueueModule["setCommandLaneConcurrency"];
let setCommandLaneReserve: CommandQueueModule["setCommandLaneReserve"];
let waitForActiveTasks: CommandQueueModule["waitForActiveTasks"];

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function enqueueBlockedMainTask<T = void>(
  onRelease?: () => Promise<T> | T,
): {
  task: Promise<T>;
  release: () => void;
} {
  const deferred = createDeferred();
  const task = enqueueCommand(async () => {
    await deferred.promise;
    return (await onRelease?.()) as T;
  });
  return { task, release: deferred.resolve };
}

describe("command queue", () => {
  beforeAll(async () => {
    ({
      clearCommandLane,
      CommandLaneClearedError,
      describeQueuedSession,
      enqueueCommand,
      enqueueCommandInLane,
      GatewayDrainingError,
      getActiveTaskCount,
      getQueueSize,
      LanePriority,
      markGatewayDraining,
      resetAllLanes,
      resetCommandQueueStateForTest,
      setCommandLaneConcurrency,
      setCommandLaneReserve,
      waitForActiveTasks,
    } = await import("./command-queue.js"));
  });

  beforeEach(() => {
    vi.useRealTimers();
    resetCommandQueueStateForTest();
    // Queue state is global across module instances, so reset main lane
    // concurrency explicitly to avoid cross-file leakage.
    setCommandLaneConcurrency(CommandLane.Main, 1);
    diagnosticMocks.logLaneEnqueue.mockClear();
    diagnosticMocks.logLaneDequeue.mockClear();
    diagnosticMocks.diag.debug.mockClear();
    diagnosticMocks.diag.warn.mockClear();
    diagnosticMocks.diag.error.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resetAllLanes is safe when no lanes have been created", () => {
    expect(getActiveTaskCount()).toBe(0);
    expect(() => resetAllLanes()).not.toThrow();
    expect(getActiveTaskCount()).toBe(0);
  });

  it("runs tasks one at a time in order", async () => {
    let active = 0;
    let maxActive = 0;
    const calls: number[] = [];

    const makeTask = (id: number) => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      calls.push(id);
      await Promise.resolve();
      active -= 1;
      return id;
    };

    const results = await Promise.all([
      enqueueCommand(makeTask(1)),
      enqueueCommand(makeTask(2)),
      enqueueCommand(makeTask(3)),
    ]);

    expect(results).toEqual([1, 2, 3]);
    expect(calls).toEqual([1, 2, 3]);
    expect(maxActive).toBe(1);
    expect(getQueueSize()).toBe(0);
  });

  it("logs enqueue depth after push", async () => {
    const task = enqueueCommand(async () => {});

    expect(diagnosticMocks.logLaneEnqueue).toHaveBeenCalledTimes(1);
    expect(diagnosticMocks.logLaneEnqueue.mock.calls[0]?.[1]).toBe(1);

    await task;
  });

  it("invokes onWait callback when a task waits past the threshold", async () => {
    let waited: number | null = null;
    let queuedAhead: number | null = null;

    vi.useFakeTimers();
    try {
      let releaseFirst!: () => void;
      const blocker = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const first = enqueueCommand(async () => {
        await blocker;
      });

      const second = enqueueCommand(async () => {}, {
        warnAfterMs: 5,
        onWait: (ms, ahead) => {
          waited = ms;
          queuedAhead = ahead;
        },
      });

      await vi.advanceTimersByTimeAsync(6);
      releaseFirst();
      await Promise.all([first, second]);

      expect(waited).not.toBeNull();
      expect(waited as unknown as number).toBeGreaterThanOrEqual(5);
      expect(queuedAhead).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("demotes live model switch lane failures to debug noise", async () => {
    const error = new Error("Live session model switch requested: anthropic/claude-opus-4-6");
    error.name = "LiveSessionModelSwitchError";

    await expect(
      enqueueCommandInLane("nested", async () => {
        throw error;
      }),
    ).rejects.toBe(error);

    expect(diagnosticMocks.diag.error).not.toHaveBeenCalled();
    expect(diagnosticMocks.diag.debug).toHaveBeenCalledWith(
      expect.stringContaining("lane task interrupted: lane=nested"),
    );
  });

  it("getActiveTaskCount returns count of currently executing tasks", async () => {
    const { task, release } = enqueueBlockedMainTask();

    expect(getActiveTaskCount()).toBe(1);

    release();
    await task;
    expect(getActiveTaskCount()).toBe(0);
  });

  it("waitForActiveTasks resolves immediately when no tasks are active", async () => {
    const { drained } = await waitForActiveTasks(1000);
    expect(drained).toBe(true);
  });

  it("waitForActiveTasks waits for active tasks to finish", async () => {
    const { task, release } = enqueueBlockedMainTask();

    vi.useFakeTimers();
    try {
      const drainPromise = waitForActiveTasks(5000);

      await vi.advanceTimersByTimeAsync(50);
      release();
      await vi.advanceTimersByTimeAsync(50);

      const { drained } = await drainPromise;
      expect(drained).toBe(true);

      await task;
    } finally {
      vi.useRealTimers();
    }
  });

  it("waitForActiveTasks returns drained=false when timeout is zero and tasks are active", async () => {
    const { task, release } = enqueueBlockedMainTask();

    const { drained } = await waitForActiveTasks(0);
    expect(drained).toBe(false);

    release();
    await task;
  });

  it("waitForActiveTasks returns drained=false on timeout", async () => {
    const { task, release } = enqueueBlockedMainTask();

    vi.useFakeTimers();
    try {
      const waitPromise = waitForActiveTasks(50);
      await vi.advanceTimersByTimeAsync(100);
      const { drained } = await waitPromise;
      expect(drained).toBe(false);

      release();
      await task;
    } finally {
      vi.useRealTimers();
    }
  });

  it("resetAllLanes drains queued work immediately after reset", async () => {
    const lane = `reset-test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(lane, 1);

    let resolve1!: () => void;
    const blocker = new Promise<void>((r) => {
      resolve1 = r;
    });

    // Start a task that blocks the lane
    const task1 = enqueueCommandInLane(lane, async () => {
      await blocker;
    });

    expect(getActiveTaskCount()).toBeGreaterThanOrEqual(1);

    // Enqueue another task — it should be stuck behind the blocker
    let task2Ran = false;
    const task2 = enqueueCommandInLane(lane, async () => {
      task2Ran = true;
    });

    expect(getQueueSize(lane)).toBeGreaterThanOrEqual(2);
    expect(task2Ran).toBe(false);

    // Simulate SIGUSR1: reset all lanes. Queued work (task2) should be
    // drained immediately — no fresh enqueue needed.
    resetAllLanes();

    // Complete the stale in-flight task; generation mismatch makes its
    // completion path a no-op for queue bookkeeping.
    resolve1();
    await task1;

    // task2 should have been pumped by resetAllLanes's drain pass.
    await task2;
    expect(task2Ran).toBe(true);
  });

  it("waitForActiveTasks ignores tasks that start after the call", async () => {
    const lane = `drain-snapshot-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(lane, 2);

    let resolve1!: () => void;
    const blocker1 = new Promise<void>((r) => {
      resolve1 = r;
    });
    let resolve2!: () => void;
    const blocker2 = new Promise<void>((r) => {
      resolve2 = r;
    });
    const firstStarted = createDeferred();

    const first = enqueueCommandInLane(lane, async () => {
      firstStarted.resolve();
      await blocker1;
    });
    await firstStarted.promise;
    const drainPromise = waitForActiveTasks(2000);

    // Starts after waitForActiveTasks snapshot and should not block drain completion.
    const second = enqueueCommandInLane(lane, async () => {
      await blocker2;
    });
    expect(getActiveTaskCount()).toBeGreaterThanOrEqual(2);

    resolve1();
    const { drained } = await drainPromise;
    expect(drained).toBe(true);

    resolve2();
    await Promise.all([first, second]);
  });

  it("clearCommandLane rejects pending promises", async () => {
    // First task blocks the lane.
    const { task: first, release } = enqueueBlockedMainTask(async () => "first");

    // Second task is queued behind the first.
    const second = enqueueCommand(async () => "second");

    const removed = clearCommandLane();
    expect(removed).toBe(1); // only the queued (not active) entry

    // The queued promise should reject.
    await expect(second).rejects.toBeInstanceOf(CommandLaneClearedError);

    // Let the active task finish normally.
    release();
    await expect(first).resolves.toBe("first");
  });

  it("keeps draining functional after synchronous onWait failure", async () => {
    const lane = `drain-sync-throw-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(lane, 1);

    const deferred = createDeferred();
    const first = enqueueCommandInLane(lane, async () => {
      await deferred.promise;
      return "first";
    });
    const second = enqueueCommandInLane(lane, async () => "second", {
      warnAfterMs: 0,
      onWait: () => {
        throw new Error("onWait exploded");
      },
    });
    await Promise.resolve();
    expect(getQueueSize(lane)).toBeGreaterThanOrEqual(2);

    deferred.resolve();
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
  });

  it("rejects new enqueues with GatewayDrainingError after markGatewayDraining", async () => {
    markGatewayDraining();
    await expect(enqueueCommand(async () => "blocked")).rejects.toBeInstanceOf(
      GatewayDrainingError,
    );
  });

  it("does not affect already-active tasks after markGatewayDraining", async () => {
    const { task, release } = enqueueBlockedMainTask(async () => "ok");
    markGatewayDraining();
    release();
    await expect(task).resolves.toBe("ok");
  });

  it("resetAllLanes clears gateway draining flag and re-allows enqueue", async () => {
    markGatewayDraining();
    resetAllLanes();
    await expect(enqueueCommand(async () => "ok")).resolves.toBe("ok");
  });

  it("migrates legacy queue state missing activeTaskWaiters without crashing", async () => {
    // Simulate a SIGUSR1 in-process restart where the globalThis singleton was
    // created by an older code version (e.g. v2026.4.2) that did not include
    // the `activeTaskWaiters` field.  The schema migration in getQueueState()
    // must patch the missing field so resetAllLanes() and
    // notifyActiveTaskWaiters() do not throw.
    const key = Symbol.for("openclaw.commandQueueState");
    const globalStore = globalThis as Record<PropertyKey, unknown>;
    const original = globalStore[key];

    try {
      // Plant a legacy-shaped state object (no activeTaskWaiters).
      globalStore[key] = {
        gatewayDraining: false,
        lanes: new Map(),
        nextTaskId: 1,
      };

      // resetAllLanes calls notifyActiveTaskWaiters → Array.from(state.activeTaskWaiters).
      // Without the migration this would throw:
      //   TypeError: undefined is not iterable
      expect(() => resetAllLanes()).not.toThrow();

      // waitForActiveTasks also accesses activeTaskWaiters.
      await expect(waitForActiveTasks(0)).resolves.toEqual({ drained: true });
    } finally {
      // Restore original state so subsequent tests are not affected.
      if (original !== undefined) {
        globalStore[key] = original;
      } else {
        delete globalStore[key];
      }
      resetCommandQueueStateForTest();
    }
  });

  it("shares lane state across distinct module instances", async () => {
    const commandQueueA = await importFreshModule<typeof import("./command-queue.js")>(
      import.meta.url,
      "./command-queue.js?scope=shared-a",
    );
    const commandQueueB = await importFreshModule<typeof import("./command-queue.js")>(
      import.meta.url,
      "./command-queue.js?scope=shared-b",
    );
    const lane = `shared-state-${Date.now()}-${Math.random().toString(16).slice(2)}`;

    let release!: () => void;
    const blocker = new Promise<void>((resolve) => {
      release = resolve;
    });

    commandQueueA.resetAllLanes();

    try {
      const task = commandQueueA.enqueueCommandInLane(lane, async () => {
        await blocker;
        return "done";
      });

      expect(commandQueueB.getQueueSize(lane)).toBe(1);
      expect(commandQueueB.getActiveTaskCount()).toBe(1);

      release();
      await expect(task).resolves.toBe("done");
      expect(commandQueueB.getQueueSize(lane)).toBe(0);
    } finally {
      release();
      commandQueueA.resetAllLanes();
    }
  });

  // FORK 2026-12-11: owner-first priority and the owner reserve (command-queue.ts LanePriority).
  it("hands a freed slot to the owner's task before older background tasks", async () => {
    const lane = "prio-order";
    setCommandLaneConcurrency(lane, 1);
    const gate = createDeferred();
    const order: string[] = [];
    const first = enqueueCommandInLane(lane, async () => {
      await gate.promise;
      order.push("first");
    });
    const bg1 = enqueueCommandInLane(lane, async () => void order.push("bg1"), {
      priority: LanePriority.Background,
    });
    const bg2 = enqueueCommandInLane(lane, async () => void order.push("bg2"), {
      priority: LanePriority.Background,
    });
    const owner = enqueueCommandInLane(lane, async () => void order.push("owner"), {
      priority: LanePriority.Owner,
    });
    gate.resolve();
    await Promise.all([first, bg1, bg2, owner]);
    expect(order).toEqual(["first", "owner", "bg1", "bg2"]);
  });

  it("keeps reserved slots free for owner tasks", async () => {
    const lane = "prio-reserve";
    setCommandLaneConcurrency(lane, 3);
    setCommandLaneReserve(lane, 1);
    const gate = createDeferred();
    const started: string[] = [];
    const hold = (id: string) => async () => {
      started.push(id);
      await gate.promise;
    };
    const tasks = [
      enqueueCommandInLane(lane, hold("bg1"), { priority: LanePriority.Background }),
      enqueueCommandInLane(lane, hold("bg2"), { priority: LanePriority.Background }),
      enqueueCommandInLane(lane, hold("bg3"), { priority: LanePriority.Background }),
    ];
    expect(started).toEqual(["bg1", "bg2"]);
    tasks.push(enqueueCommandInLane(lane, hold("owner"), { priority: LanePriority.Owner }));
    expect(started).toEqual(["bg1", "bg2", "owner"]);
    gate.resolve();
    await Promise.all(tasks);
    expect(started).toEqual(["bg1", "bg2", "owner", "bg3"]);
  });

  it("never reserves the last slot of a lane", async () => {
    const lane = "prio-reserve-clamp";
    setCommandLaneConcurrency(lane, 1);
    setCommandLaneReserve(lane, 5);
    await expect(
      enqueueCommandInLane(lane, async () => "ran", { priority: LanePriority.Side }),
    ).resolves.toBe("ran");
  });

  it("moves a long-waiting task ahead of newer work of its aged class", async () => {
    const lane = "prio-aging";
    setCommandLaneConcurrency(lane, 1);
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const gate = createDeferred();
      const order: string[] = [];
      const first = enqueueCommandInLane(lane, async () => {
        await gate.promise;
      });
      const side = enqueueCommandInLane(lane, async () => void order.push("side"), {
        priority: LanePriority.Side,
      });
      // Two classes gained in eleven minutes: Side now ranks with a fresh Normal task and, older, goes first.
      now += 11 * 60_000;
      const normal = enqueueCommandInLane(lane, async () => void order.push("normal"));
      gate.resolve();
      await Promise.all([first, side, normal]);
      expect(order).toEqual(["side", "normal"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  // FORK 2026-12-22: bug-log sessions-lane-reserve-starves-aged-tickets.
  it("lets an aged ticket take one reserved slot by itself, and keeps the last one for the owner", async () => {
    vi.useFakeTimers();
    const lane = "prio-aged-reserve";
    setCommandLaneConcurrency(lane, 4);
    setCommandLaneReserve(lane, 2);
    const gate = createDeferred();
    const started: string[] = [];
    const hold = (id: string) => async () => {
      started.push(id);
      await gate.promise;
    };
    const bg = { priority: LanePriority.Background };
    const tasks = [
      enqueueCommandInLane(lane, hold("bg1"), bg),
      enqueueCommandInLane(lane, hold("bg2"), bg),
      enqueueCommandInLane(lane, hold("bg3"), bg),
      enqueueCommandInLane(lane, hold("bg4"), bg),
    ];
    expect(started).toEqual(["bg1", "bg2"]);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(started).toEqual(["bg1", "bg2"]);
    // Ten minutes: Background has aged to the owner class. No enqueue and no finished task: the wake timer pumps.
    await vi.advanceTimersByTimeAsync(61_000);
    expect(started).toEqual(["bg1", "bg2", "bg3"]);
    tasks.push(enqueueCommandInLane(lane, hold("owner"), { priority: LanePriority.Owner }));
    expect(started).toEqual(["bg1", "bg2", "bg3", "owner"]);
    gate.resolve();
    await Promise.all(tasks);
    expect(started).toEqual(["bg1", "bg2", "bg3", "owner", "bg4"]);
  });

  // FORK 2026-12-22: bug-log aged-ticket-beats-owner-prompt.
  it("hands a freed slot to the owner's prompt before a ticket that only aged into the owner class", async () => {
    vi.useFakeTimers();
    const lane = "prio-owner-tie";
    setCommandLaneConcurrency(lane, 1);
    const gate = createDeferred();
    const order: string[] = [];
    const first = enqueueCommandInLane(lane, () => gate.promise);
    const ticket = enqueueCommandInLane(lane, async () => void order.push("ticket"), {
      priority: LanePriority.Background,
    });
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    const owner = enqueueCommandInLane(lane, async () => void order.push("owner"), {
      priority: LanePriority.Owner,
    });
    gate.resolve();
    await Promise.all([first, ticket, owner]);
    expect(order).toEqual(["owner", "ticket"]);
  });

  it("names a long wait with its holders, once, then again after five minutes", async () => {
    vi.useFakeTimers();
    const lane = "wait-named";
    setCommandLaneConcurrency(lane, 1);
    const gate = createDeferred();
    const holder = enqueueCommandInLane(lane, () => gate.promise, {
      label: "agent:main:tinker:holder",
    });
    const waiter = enqueueCommandInLane(lane, async () => {}, {
      label: "agent:main:tinker:waiter",
    });
    const waitingLines = () =>
      diagnosticMocks.diag.warn.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.startsWith("lane waiting:"));
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(waitingLines()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(waitingLines()).toHaveLength(1);
    expect(waitingLines()[0]).toContain(`lane=${lane} for=agent:main:tinker:waiter`);
    expect(waitingLines()[0]).toContain("holders=[agent:main:tinker:holder:3m]");
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(waitingLines()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(waitingLines()).toHaveLength(2);
    gate.resolve();
    await Promise.all([holder, waiter]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(waitingLines()).toHaveLength(2);
  });

  it("describes where a session's prompt waits, the global lane first", async () => {
    vi.useFakeTimers();
    const key = "agent:main:tinker:abc";
    expect(describeQueuedSession(key)).toBeUndefined();
    setCommandLaneConcurrency("desc-global", 1);
    setCommandLaneConcurrency("session:desc", 1);
    const g1 = createDeferred();
    const g2 = createDeferred();
    const tasks = [
      enqueueCommandInLane("desc-global", () => g1.promise),
      enqueueCommandInLane("session:desc", () => g2.promise),
      enqueueCommandInLane("session:desc", async () => {}, { label: key }),
    ];
    await vi.advanceTimersByTimeAsync(12_000);
    expect(describeQueuedSession(key)).toBe("queued:session:desc:1/1:12s");
    tasks.push(enqueueCommandInLane("desc-global", async () => {}, { label: key }));
    expect(describeQueuedSession(key)).toBe("queued:desc-global:1/1:0s");
    g1.resolve();
    g2.resolve();
    await Promise.all(tasks);
    expect(describeQueuedSession(key)).toBeUndefined();
  });

  it("keeps first-come order when no task names a priority, under a reserve too", async () => {
    const lane = "prio-fifo";
    setCommandLaneConcurrency(lane, 2);
    setCommandLaneReserve(lane, 1);
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3, 4].map((id) => enqueueCommandInLane(lane, async () => void order.push(id))),
    );
    expect(order).toEqual([1, 2, 3, 4]);
  });
});
