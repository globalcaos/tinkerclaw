import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  contextEngineCompactMock,
  loadCompactHooksHarness,
  resetCompactHooksHarnessMocks,
} from "./compact.hooks.harness.js";

let compactEmbeddedPiSession: typeof import("./compact.queued.js").compactEmbeddedPiSession;

// FORK 2026-12-24 (card t-mxx0ssfqazlu s17, review round 3, §2.4): since round 2 a run enters the chat's own session
// lane with its class (run.ts), and the owner's runs are Owner (0). A compaction entered that lane with no class
// (Normal, 1), so a `/compact` the owner queued while a turn ran was overtaken by the prompt he typed after it. This
// drives the REAL lane queue (the harness's pass-through enqueue is pointed at command-queue.ts): a running turn holds
// the session lane, the owner's compaction and then his next prompt queue behind it, and the compaction must start
// first, as he asked for it first.
describe("compactEmbeddedPiSession keeps its place in the chat's own session lane", () => {
  beforeAll(async () => {
    ({ compactEmbeddedPiSession } = await loadCompactHooksHarness());
  });

  beforeEach(() => {
    resetCompactHooksHarnessMocks();
  });

  it("the owner's queued /compact starts before the prompt he typed after it", async () => {
    const queue = await import("../../process/command-queue.js");
    const real = await vi.importActual<typeof import("../../process/command-queue.js")>(
      "../../process/command-queue.js",
    );
    const enqueue = vi.mocked(queue.enqueueCommandInLane);
    enqueue.mockClear();
    enqueue.mockImplementation(real.enqueueCommandInLane);
    const LANE = "test-session-lane";
    const started: string[] = [];
    contextEngineCompactMock.mockImplementation(async () => {
      started.push("compaction");
      return {
        ok: true,
        compacted: true,
        reason: undefined,
        result: { summary: "engine-summary", tokensAfter: 50 },
      };
    });

    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let holderStarted!: () => void;
    const holderRunning = new Promise<void>((resolve) => {
      holderStarted = resolve;
    });
    // The running turn: an owner run holds the chat's lane (run.ts passes Owner = 0).
    const holder = real.enqueueCommandInLane(
      LANE,
      async () => {
        started.push("holder");
        holderStarted();
        await holderGate;
      },
      { priority: 0 },
    );
    await holderRunning;

    const compaction = compactEmbeddedPiSession({
      sessionId: "home",
      sessionKey: "agent:main:main",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      trigger: "manual",
    });
    // Let the compaction reach the session lane before the owner's next prompt arrives.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const prompt = real.enqueueCommandInLane(
      LANE,
      async () => {
        started.push("owner prompt");
      },
      { priority: 0 },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    releaseHolder();
    await Promise.all([holder, compaction, prompt]);

    expect(started).toEqual(["holder", "compaction", "owner prompt"]);
    // The compaction's session-lane enqueue carried the owner's class.
    const sessionPriorities = enqueue.mock.calls
      .filter(([lane]) => lane === LANE)
      .map(([, , opts]) => (opts as { priority?: number } | undefined)?.priority);
    expect(sessionPriorities).toEqual([0]);
  });
});
