import { afterEach, describe, expect, it, vi } from "vitest";
import { registerRestartDrainParticipant, releaseRestartDrain } from "../../infra/restart-drain.js";
import { createBoundaryPauseGate } from "./boundary-pause.js";
import {
  __testing,
  clearActiveEmbeddedRun,
  drainEmbeddedRunsToBoundary,
  endRunsBeforeRestart,
  releaseEmbeddedRunsFromBoundary,
  setActiveEmbeddedRun,
} from "./runs.js";

afterEach(() => __testing.resetActiveEmbeddedRuns());

function fakeRun(provider = "xai") {
  const gate = createBoundaryPauseGate();
  const handle = {
    queueMessage: async () => {},
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
    boundaryPause: gate,
    provider,
  };
  return { gate, handle };
}

/** Simulate pi reaching its next model call: the gate holds it. */
function reachBoundary(gate: ReturnType<typeof createBoundaryPauseGate>) {
  void gate.wrap((() => {
    throw new Error("the provider must not be called while held");
  }) as never)({ id: "m" } as never, {} as never, {});
}

describe("drainEmbeddedRunsToBoundary", () => {
  it("reports held, ended and unfinished runs, and leaves cc-bridge runs alone", async () => {
    const heldRun = fakeRun();
    const endingRun = fakeRun();
    const stuckRun = fakeRun();
    const bridgeRun = fakeRun("claude-code");
    setActiveEmbeddedRun("held", heldRun.handle);
    setActiveEmbeddedRun("ending", endingRun.handle);
    setActiveEmbeddedRun("stuck", stuckRun.handle);
    setActiveEmbeddedRun("bridge", bridgeRun.handle);

    setTimeout(() => reachBoundary(heldRun.gate), 30);
    setTimeout(() => clearActiveEmbeddedRun("ending", endingRun.handle), 30);

    const report = await drainEmbeddedRunsToBoundary(300, { pollMs: 10 });
    expect(report.held).toEqual(["held"]);
    expect(report.ended).toEqual(["ending"]);
    expect(report.unfinished).toEqual(["stuck"]);
    // the bridge run is left alone: holding its one call would keep its prompt from the CLI
    // session; the bridge drains its worker at the API calls inside it
    expect(bridgeRun.gate.state).toBe("running");
  });

  it("returns at once when nothing is running", async () => {
    const started = Date.now();
    expect(await drainEmbeddedRunsToBoundary(5_000, { pollMs: 10 })).toEqual({
      held: [],
      ended: [],
      unfinished: [],
    });
    expect(Date.now() - started).toBeLessThan(200);
  });

  // FORK 2026-12-22 (bug-log `restart-kills-held-turns`): a restart that had waited in vain ended every run, also one whose turn
  // was frozen in a process of its own for the next gateway to go on with.
  describe("the end of a restart's wait", () => {
    afterEach(releaseRestartDrain);

    /** A run whose turn is in a process of its own, and one in this process. Which of them were ended? */
    const endedOf = async (processStays: boolean, answers: Promise<void> = Promise.resolve()) => {
      const frozen = new Set<string>();
      const unregister = registerRestartDrainParticipant("test-outside", {
        drain: async () => {
          await answers;
          frozen.add("outside");
          return { held: [], ended: [], unfinished: ["agent:main:main"] }; // in the middle of a call
        },
        release: () => frozen.clear(),
        outlives: (sessionId) => frozen.has(sessionId),
      });
      const outside = fakeRun("claude-code");
      const inside = fakeRun();
      const aborts = { outside: vi.fn(), inside: vi.fn() };
      setActiveEmbeddedRun("outside", { ...outside.handle, abort: aborts.outside });
      setActiveEmbeddedRun("inside", { ...inside.handle, abort: aborts.inside });
      try {
        await endRunsBeforeRestart({ processStays });
      } finally {
        unregister();
      }
      return Object.entries(aborts).flatMap(([id, abort]) => (abort.mock.calls.length ? [id] : []));
    };

    it("leaves the run of a turn alone that outlives this process, and ends the others", async () => {
      expect(await endedOf(false)).toEqual(["inside"]);
    });

    it("ends them all when this process stays", async () => {
      expect(await endedOf(true)).toEqual(["outside", "inside"]);
    });

    it("does not wait for a turn that cannot be held", async () => {
      expect(await endedOf(false, new Promise(() => {}))).toEqual(["outside", "inside"]);
    });
  });

  it("release lets every held run go on", async () => {
    const run = fakeRun();
    setActiveEmbeddedRun("r", run.handle);
    setTimeout(() => reachBoundary(run.gate), 10);
    await drainEmbeddedRunsToBoundary(500, { pollMs: 5 });
    expect(run.gate.state).toBe("paused");
    releaseEmbeddedRunsFromBoundary();
    expect(run.gate.state).toBe("running");
  });
});
