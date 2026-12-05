import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drainForRestart } from "./restart-drain.js";
import {
  __testing,
  acquireSideRun,
  isOwnerTurn,
  judgePressure,
  noteOwnerTurnPreparing,
  noteOwnerTurnReady,
  sideRunKindOfRunId,
  sideRunSettingsFromEnv,
  sideRunSnapshot,
  withSideRunSlot,
  type PressureFiles,
} from "./side-run-governor.js";

const CALM: PressureFiles = {
  cpu: "some avg10=3.00 avg60=2.00 avg300=1.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
  memory:
    "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
  meminfo: "MemTotal:       16000000 kB\nMemFree:  100 kB\nMemAvailable:    8000000 kB\n",
};
const SHORT_MEM: PressureFiles = {
  ...CALM,
  meminfo: "MemTotal: 16000000 kB\nMemAvailable: 1400000 kB\n",
};

let files: PressureFiles = CALM;
let reads = 0;

beforeEach(() => {
  vi.useFakeTimers();
  files = CALM;
  reads = 0;
  __testing.reset({
    now: () => Date.now(),
    readFiles: () => {
      reads++;
      return files;
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
});

const settle = async () => {
  // Node runs a 0 ms timer after 1 ms; the fake clock does the same.
  await vi.advanceTimersByTimeAsync(2);
};

describe("side-run governor", () => {
  it("grants one slot at a time and the next on release", async () => {
    const a = await acquireSideRun({ kind: "fractal", id: "a" });
    expect(a).not.toBeNull();
    let b: Awaited<ReturnType<typeof acquireSideRun>> | undefined;
    void acquireSideRun({ kind: "fractal", id: "b" }).then((l) => (b = l));
    await settle();
    expect(b).toBeUndefined();
    expect(sideRunSnapshot().waiting.map((w) => w.id)).toEqual(["b"]);
    a!.release();
    await settle();
    expect(b).not.toBeNull();
    const k = sideRunSnapshot().kinds.fractal;
    expect(k.granted).toBe(1);
    expect(k.grantedAfterHold).toBe(1);
    expect(k.held).toBe(1);
  });

  it("serves the higher-priority kind first", async () => {
    const first = await acquireSideRun({ kind: "thalamus-tutor" });
    const order: string[] = [];
    void acquireSideRun({ kind: "thalamus-tutor", id: "tutor" }).then((l) => {
      order.push("tutor");
      l?.release();
    });
    void acquireSideRun({ kind: "announce", id: "announce" }).then((l) => {
      order.push("announce");
      l?.release();
    });
    await settle();
    first!.release();
    for (let i = 0; i < 5; i++) {
      await settle();
    }
    expect(order).toEqual(["announce", "tutor"]);
  });

  it("holds while an owner turn is being prepared and grants when it reaches its model", async () => {
    noteOwnerTurnPreparing("agent:main:main", "test");
    let lease: unknown;
    void acquireSideRun({ kind: "amygdala" }).then((l) => (lease = l));
    await settle();
    expect(lease).toBeUndefined();
    expect(sideRunSnapshot().lastHold?.reason).toBe("owner-turn");
    noteOwnerTurnReady("agent:main:main");
    await settle();
    expect(lease).not.toBeNull();
  });

  it("holds for ownerReadMs after an owner turn ends, and a new owner turn's model call does not end that", async () => {
    const { noteOwnerTurnEnded } = await import("./side-run-governor.js");
    noteOwnerTurnEnded("agent:main:main");
    let lease: unknown;
    void acquireSideRun({ kind: "fractal" }).then((l) => (lease = l));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lease).toBeUndefined();
    expect(sideRunSnapshot().lastHold?.reason).toBe("owner-reading");
    await vi.advanceTimersByTimeAsync(33_000);
    expect(lease).not.toBeNull();
    expect(lease).toBeDefined();
  });

  it("a new prompt in the session replaces the reading window by its preparation, which ends at its model call", async () => {
    const { noteOwnerTurnEnded } = await import("./side-run-governor.js");
    noteOwnerTurnEnded("agent:main:main");
    await vi.advanceTimersByTimeAsync(10_000);
    noteOwnerTurnPreparing("agent:main:main", "test");
    let lease: unknown;
    void acquireSideRun({ kind: "fractal" }).then((l) => (lease = l));
    await settle();
    expect(sideRunSnapshot().lastHold?.reason).toBe("owner-turn");
    noteOwnerTurnReady("agent:main:main");
    await settle();
    expect(lease).not.toBeNull();
    expect(lease).toBeDefined();
  });

  it("ignores an owner-turn mark older than ownerTurnMaxMs", async () => {
    __testing.reset({
      now: () => Date.now(),
      readFiles: () => CALM,
      settings: { ownerTurnMaxMs: 10_000 },
    });
    noteOwnerTurnPreparing("agent:main:main", "test");
    let lease: unknown;
    void acquireSideRun({ kind: "fractal" }).then((l) => (lease = l));
    await settle();
    expect(lease).toBeUndefined();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(lease).not.toBeNull();
  });

  it("holds while memory is short, re-reads at most every interval, grants when it clears", async () => {
    files = SHORT_MEM;
    let lease: unknown;
    void acquireSideRun({ kind: "fractal" }).then((l) => (lease = l));
    await settle();
    expect(lease).toBeUndefined();
    expect(sideRunSnapshot().lastHold).toMatchObject({ reason: "pressure" });
    const readsAfterFirst = reads;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads).toBe(readsAfterFirst);
    files = CALM;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(lease).not.toBeNull();
    expect(reads).toBeLessThanOrEqual(readsAfterFirst + 2);
  });

  it("always grants on a system without the pressure files", async () => {
    __testing.reset({ now: () => Date.now(), readFiles: () => ({}) });
    expect(await acquireSideRun({ kind: "thalamus-tutor" })).not.toBeNull();
  });

  it("drops a droppable kind after its wait and keeps a kept kind waiting", async () => {
    files = SHORT_MEM;
    let title: unknown = "pending";
    let fractal: unknown = "pending";
    void acquireSideRun({ kind: "title-suggest" }).then((l) => (title = l));
    void acquireSideRun({ kind: "fractal" }).then((l) => (fractal = l));
    await vi.advanceTimersByTimeAsync(61_000);
    expect(title).toBeNull();
    expect(fractal).toBe("pending");
    const s = sideRunSnapshot();
    expect(s.kinds["title-suggest"].dropped).toBe(1);
    expect(s.kinds.fractal.dropped).toBe(0);
  });

  it("a kept request is no longer held by pressure after its kind's maxWaitMs", async () => {
    __testing.reset({ now: () => Date.now(), readFiles: () => SHORT_MEM });
    let lease: unknown = "pending";
    void acquireSideRun({ kind: "announce" }).then((l) => (lease = l));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lease).toBe("pending");
    await vi.advanceTimersByTimeAsync(35_000);
    expect(lease).not.toBe("pending");
    expect(lease).not.toBeNull();
  });

  it("the caller's signal withdraws a held request", async () => {
    files = SHORT_MEM;
    const ac = new AbortController();
    const p = acquireSideRun({ kind: "amygdala", signal: ac.signal });
    await settle();
    ac.abort();
    expect(await p).toBeNull();
    expect(sideRunSnapshot().kinds.amygdala.withdrawn).toBe(1);
    expect(sideRunSnapshot().waiting).toEqual([]);
  });

  it("withSideRunSlot releases the slot when the run throws", async () => {
    await expect(
      withSideRunSlot(
        { kind: "fractal" },
        async () => {
          throw new Error("boom");
        },
        () => "skipped",
      ),
    ).rejects.toThrow("boom");
    expect(sideRunSnapshot().running).toEqual([]);
    expect(
      await withSideRunSlot(
        { kind: "fractal" },
        async () => "ran",
        () => "skipped",
      ),
    ).toBe("ran");
  });

  it("releases a lease that is never released, after leaseMaxMs", async () => {
    __testing.reset({
      now: () => Date.now(),
      readFiles: () => CALM,
      settings: { leaseMaxMs: 5_000 },
    });
    await acquireSideRun({ kind: "fractal" });
    let second: unknown;
    void acquireSideRun({ kind: "fractal" }).then((l) => (second = l));
    await vi.advanceTimersByTimeAsync(5_100);
    expect(second).not.toBeNull();
    expect(sideRunSnapshot().kinds.fractal.leaseExpired).toBe(1);
  });

  it("a restart drain grants kept requests and drops droppable ones, so it never waits on them", async () => {
    files = SHORT_MEM;
    let fractal: unknown = "pending";
    let title: unknown = "pending";
    void acquireSideRun({ kind: "fractal", id: "f" }).then((l) => (fractal = l));
    void acquireSideRun({ kind: "title-suggest", id: "t" }).then((l) => (title = l));
    await settle();
    const result = await drainForRestart(100);
    expect(result.byParticipant["side-run-governor"]?.ended.toSorted()).toEqual([
      "fractal:f",
      "title-suggest:t",
    ]);
    expect(fractal).not.toBeNull();
    expect(fractal).not.toBe("pending");
    expect(title).toBeNull();
  });

  it("counts an owner turn that began while a side run was running", async () => {
    const lease = await acquireSideRun({ kind: "fractal" });
    noteOwnerTurnPreparing("agent:main:main", "test");
    noteOwnerTurnReady("agent:main:main");
    lease!.release();
    noteOwnerTurnPreparing("agent:main:main", "test");
    const s = sideRunSnapshot();
    expect(s.ownerTurnsSeen).toBe(2);
    expect(s.ownerTurnsOverlapped).toBe(1);
  });

  it("disabled: grants everything at once", async () => {
    __testing.reset({
      now: () => Date.now(),
      readFiles: () => SHORT_MEM,
      settings: { enabled: false },
    });
    noteOwnerTurnPreparing("agent:main:main", "test");
    const [a, b] = await Promise.all([
      acquireSideRun({ kind: "fractal" }),
      acquireSideRun({ kind: "fractal" }),
    ]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
  });
});

describe("pure helpers", () => {
  const s = sideRunSettingsFromEnv({});
  it("judges pressure from the three files", () => {
    expect(judgePressure(CALM, s).short).toBe(false);
    expect(judgePressure(SHORT_MEM, s)).toMatchObject({ short: true, memAvailableMb: 1367 });
    expect(
      judgePressure({ ...CALM, memory: "some avg10=7.5 avg60=1 avg300=1 total=1\n" }, s).short,
    ).toBe(true);
    expect(
      judgePressure({ ...CALM, cpu: "some avg10=80.00 avg60=1 avg300=1 total=1\n" }, s).short,
    ).toBe(true);
    expect(judgePressure({}, s).short).toBe(false);
  });
  it("reads settings from the environment with defaults", () => {
    expect(s).toMatchObject({
      enabled: true,
      maxConcurrent: 1,
      pressureIntervalMs: 3000,
      ownerReadMs: 90_000,
    });
    expect(sideRunSettingsFromEnv({ OPENCLAW_SIDE_RUNS: "off" }).enabled).toBe(false);
    expect(sideRunSettingsFromEnv({ OPENCLAW_SIDE_RUN_MAX_CONCURRENT: "2" }).maxConcurrent).toBe(2);
    expect(sideRunSettingsFromEnv({ OPENCLAW_SIDE_RUN_MAX_CONCURRENT: "x" }).maxConcurrent).toBe(1);
  });
  it("classifies run ids and owner turns", () => {
    expect(sideRunKindOfRunId("fractal-1234")).toBe("fractal");
    expect(sideRunKindOfRunId("fractal:triage:abc")).toBe("fractal-triage");
    expect(sideRunKindOfRunId("jev-explain-1-abc")).toBe("amygdala");
    expect(sideRunKindOfRunId("thalamus-tutor-1-abc")).toBe("thalamus-tutor");
    expect(sideRunKindOfRunId("announce:v1:agent:main:subagent:x:y")).toBe("announce");
    expect(sideRunKindOfRunId("title-suggest-1")).toBe("title-suggest");
    expect(sideRunKindOfRunId("3f2a")).toBeUndefined();
    expect(isOwnerTurn({ sessionKey: "agent:main:main", runId: "3f2a", trigger: "user" })).toBe(
      true,
    );
    expect(isOwnerTurn({ sessionKey: "agent:main:tinker:abc" })).toBe(true);
    expect(isOwnerTurn({ sessionKey: "agent:main:fractal:3f2a" })).toBe(false);
    expect(isOwnerTurn({ sessionKey: "temp:jev-explain:x" })).toBe(false);
    expect(isOwnerTurn({ sessionKey: "agent:main:subagent:x" })).toBe(false);
    expect(isOwnerTurn({ sessionKey: "agent:main:main", trigger: "heartbeat" })).toBe(false);
    expect(isOwnerTurn({ sessionKey: "agent:main:main", runId: "fractal-1" })).toBe(false);
  });
});

describe("dispatchWhenSideRunGranted", () => {
  it("dispatches an owner prompt at once and holds a Fractal or announce key for the slot", async () => {
    const { dispatchWhenSideRunGranted } = await import("./side-run-governor.js");
    const busy = await acquireSideRun({ kind: "thalamus-tutor" });
    const ran: string[] = [];
    const run = (k: string) =>
      dispatchWhenSideRunGranted(k, undefined, async () => void ran.push(k));
    await run("3f2a-owner");
    void run("fractal-3f2a");
    void run("announce:v1:agent:main:subagent:x:y");
    await settle();
    expect(ran).toEqual(["3f2a-owner"]);
    busy!.release();
    for (let i = 0; i < 5; i++) {
      await settle();
    }
    expect(ran).toEqual(["3f2a-owner", "announce:v1:agent:main:subagent:x:y", "fractal-3f2a"]);
    expect(sideRunSnapshot().running).toEqual([]);
  });

  it("an owner prompt gets the dispatch's own promise, not a wrapped one (no extra microtask)", async () => {
    const { dispatchWhenSideRunGranted } = await import("./side-run-governor.js");
    const p = Promise.resolve("done");
    expect(dispatchWhenSideRunGranted("3f2a", undefined, () => p)).toBe(p);
  });

  it("an abort while held still dispatches, so the run ends the way an abort always ended it", async () => {
    const { dispatchWhenSideRunGranted } = await import("./side-run-governor.js");
    files = SHORT_MEM;
    const ac = new AbortController();
    const p = dispatchWhenSideRunGranted("fractal-9", ac.signal, async () => ac.signal.aborted);
    await settle();
    ac.abort();
    expect(await p).toBe(true);
  });
});
