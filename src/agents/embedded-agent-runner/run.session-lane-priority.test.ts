import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedClassifyFailoverReason,
  mockedGlobalHookRunner,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
  resetRunOverflowCompactionHarnessMocks,
} from "./run.overflow-compaction.harness.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
let withPaidModelAdmission: typeof import("../paid-model-admission.js").withPaidModelAdmission;

// FORK 2026-12-24 (card t-mxx0ssfqazlu s17, review round 2, §3): a run's priority reached only the shared `main`
// lane; the chat's own `session:` lane ran strictly in arrival order. So an overdue wake the ledger handed over as a
// follow-up, queued in the home chat while a turn ran, started before the prompt the owner typed after it. This drives
// the REAL lane queue (the harness's pass-through enqueue is pointed at the actual command-queue.ts for this test): a
// running turn holds the session lane, a wake run and then an owner run queue behind it, and the owner's must start
// first. A follow-up run's id is a fresh UUID, so the wake is
// ranked by `priorityKey`, the prompt key it answers (followup-runner.ts).
describe("runEmbeddedPiAgent ranks runs in the chat's own session lane", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
    // After the harness: it reloads the modules, and run.js reads the admission from that copy.
    ({ withPaidModelAdmission } = await import("../paid-model-admission.js"));
  });

  beforeEach(() => {
    resetRunOverflowCompactionHarnessMocks();
    mockedGlobalHookRunner.hasHooks.mockImplementation(() => false);
    mockedClassifyFailoverReason.mockReturnValue(null);
  });

  it("an owner run queued after a waiting agent wake starts first in the home chat", async () => {
    const queue = await import("../../process/command-queue.js");
    const real = await vi.importActual<typeof import("../../process/command-queue.js")>(
      "../../process/command-queue.js",
    );
    const enqueue = vi.mocked(queue.enqueueCommandInLane);
    enqueue.mockClear();
    enqueue.mockImplementation(real.enqueueCommandInLane);
    const started: string[] = [];
    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let holderStarted!: () => void;
    const holderRunning = new Promise<void>((resolve) => {
      holderStarted = resolve;
    });
    mockedRunEmbeddedAttempt.mockImplementation(async (params: unknown) => {
      const text = String((params as { prompt?: string }).prompt ?? "");
      const prompt = ["holder", "wake", "owner"].find((p) => text.includes(p)) ?? text;
      started.push(prompt);
      if (prompt === "holder") {
        holderStarted();
        await holderGate;
      }
      return makeAttemptResult({ assistantTexts: ["ok"] });
    });

    const base = { ...overflowBaseRunParams, sessionKey: "agent:main:main", sessionId: "home" };
    // The harness model is metered (paid-model-admission.ts): approve it per run, as a chat's picker does, so the
    // test does not depend on which other file ran first in the worker.
    const run = (params: Parameters<typeof runEmbeddedPiAgent>[0]) =>
      withPaidModelAdmission(params.runId, "anthropic/test-model", () =>
        runEmbeddedPiAgent(params),
      );
    const holder = run({ ...base, runId: "run-holder", prompt: "holder" });
    await holderRunning;

    const wake = run({
      ...base,
      runId: "3f1c0d2e-followup-uuid",
      priorityKey: "wake-agent:main:tinker:mxxe6ked-17980852",
      prompt: "wake",
    });
    // Let the wake reach the session lane before the owner's prompt arrives.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const owner = run({ ...base, runId: "9a8b7c6d-owner-typed", prompt: "owner" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    releaseHolder();
    await Promise.all([holder, wake, owner]);

    expect(started.filter((p) => p !== "holder")).toEqual(["owner", "wake"]);
    // The session lane got each run's class: the holder and the owner Owner (0), the follow-up wake Normal (1).
    const sessionPriorities = enqueue.mock.calls
      .filter(([lane]) => lane === "session-lane")
      .map(([, , opts]) => (opts as { priority?: number } | undefined)?.priority);
    expect(sessionPriorities).toEqual([0, 1, 0]);
  });
});
