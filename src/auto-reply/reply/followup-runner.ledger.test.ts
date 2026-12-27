/**
 * 2026-12-24 (card t-mxx0ssfqazlu s17, review round 2, §1b §3 §4): a prompt chat.send queued as a follow-up
 * (`backlogged` in the prompt ledger) must end exactly once in the ledger, whatever its run does: answered, failed
 * and retried once, evicted and given back to the retry timer, or kept by the drain for its own retry. Before, the
 * ledger only learnt a follow-up's end from the 5 s tick, so a run that came and went between two ticks left its key
 * backlogged until the next boot; a run that returned an error settled it `answered`.
 *
 * Real pieces: the follow-up queue, its drain, the follow-up runner, the reply-run registry, the prompt ledger on
 * disk, and the watcher the gateway installs at start (prompt-ledger-replay.ts watchFollowupQueue). Only the model
 * run (runEmbeddedPiAgent) and the runner's side modules are stubbed. No fake tick: nothing here calls ledger.tick().
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LEDGER_IDLE_WAIT_MAX_MS,
  LEDGER_REPLAY_RECOVERY_WAIT_MS,
  runBootReplay,
  watchFollowupQueue,
  type LedgerReplayDeps,
} from "../../gateway/prompt-ledger-replay.js";
import { PromptLedger } from "../../gateway/prompt-ledger.js";
import { resetAgentRunContextForTest } from "../../infra/agent-events.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import {
  clearFollowupQueue,
  enqueueFollowupRun,
  enqueueFollowupRunWithResult,
  isPromptKeyQueued,
  onFollowupItemsDropped,
  resetRecentQueuedMessageIdDedupe,
  scheduleFollowupDrain,
} from "./queue.js";
import { clearFollowupDrainCallback } from "./queue/drain.js";
import { resolveFollowupRunPromptKeys } from "./queue/types.js";
import { onReplyOperationSettled, replyRunRegistry } from "./reply-run-registry.js";
import { persistRunSessionUsage } from "./session-run-accounting.js";
import { createMockFollowupRun, createMockTypingController } from "./test-helpers.js";

const runEmbeddedPiAgentMock = vi.fn();

vi.mock("../../agents/embedded-agent.js", () => ({
  abortEmbeddedPiRun: vi.fn(async () => false),
  compactEmbeddedPiSession: vi.fn(async () => undefined),
  isEmbeddedPiRunActive: vi.fn(() => false),
  isEmbeddedPiRunStreaming: vi.fn(() => false),
  queueEmbeddedPiMessage: vi.fn(async () => undefined),
  resolveEmbeddedSessionLane: (key: string) => `session:${key.trim() || "main"}`,
  runEmbeddedPiAgent: (params: unknown) => runEmbeddedPiAgentMock(params),
  waitForEmbeddedPiRunEnd: vi.fn(async () => undefined),
}));

vi.mock(
  "../../agents/model-fallback.js",
  async () => await import("../../test-utils/model-fallback.mock.js"),
);

vi.mock("./agent-runner-memory.js", () => ({
  runMemoryFlushIfNeeded: async (params: { sessionEntry?: unknown }) => params.sessionEntry,
  runPreflightCompactionIfNeeded: async (params: { sessionEntry?: unknown }) => params.sessionEntry,
}));

vi.mock("./session-run-accounting.js", () => ({
  incrementRunCompactionCount: vi.fn(async () => undefined),
  persistRunSessionUsage: vi.fn(async () => undefined),
}));

vi.mock("./agent-runner-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-utils.js")>()),
  resolveQueuedReplyExecutionConfig: async (config: unknown) => config,
}));

let createFollowupRunner: typeof import("./followup-runner.js").createFollowupRunner;

const SESSION = "agent:main:tinker:mxaz7y75";
const W1 = "wake-agent:main:tinker:mxxe6ked-17980852";
const W2 = "wake-agent:main:tinker:mxey41hh-17980864";
const OWNER = "5b0c9d1e-owner-typed";

let dir: string;
let lines: string[];
let ledger: PromptLedger;
let unwatch: (() => void) | undefined;

function newLedger(): PromptLedger {
  return new PromptLedger({
    dir,
    bootId: "boot-a",
    log: { info: (l: string) => lines.push(l), warn: (l: string) => lines.push(l) },
    getOperation: (sessionKey) => replyRunRegistry.get(sessionKey),
    // Inside the boot window: a failed follow-up is retried, not settled `failed` at once.
    uptimeMs: () => 1_000,
    restartInProgress: () => false,
    isQueued: (key) => isPromptKeyQueued(key),
  });
}

/** What chat.send does for a prompt that finds the chat busy: accept it, then mark it queued. */
function backlog(key: string, message: string): void {
  expect(ledger.accept({ key, sessionKey: SESSION, agentId: "main", params: { message } })).toBe(
    true,
  );
  ledger.markBacklogged(key);
  expect(ledger.get(key)?.state).toBe("backlogged");
}

function item(key: string, overrides: Partial<Omit<FollowupRun, "run">> = {}): FollowupRun {
  return createMockFollowupRun({
    prompt: key,
    messageId: key,
    originatingChannel: undefined,
    originatingTo: undefined,
    ...overrides,
    run: { messageProvider: "webchat", sessionKey: SESSION },
  });
}

const SETTINGS: QueueSettings = { mode: "followup", debounceMs: 0, cap: 20, dropPolicy: "old" };

function runner(extra: Partial<Parameters<typeof createFollowupRunner>[0]> = {}) {
  return createFollowupRunner({
    typing: createMockTypingController(),
    typingMode: "instant",
    defaultModel: "anthropic/claude",
    ...extra,
  });
}

/** One real timer turn, as a session-store write or a channel send takes in production. */
const realTimerTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

/** Drains SESSION's queue with the real runner until `runs` model runs have ended. */
async function drainUntil(
  runs: number,
  extra: Partial<Parameters<typeof createFollowupRunner>[0]> = {},
): Promise<void> {
  const run = runner(extra);
  let ended = 0;
  scheduleFollowupDrain(SESSION, async (queued) => {
    try {
      await run(queued);
    } finally {
      ended += 1;
    }
  });
  await vi.waitFor(() => expect(ended).toBeGreaterThanOrEqual(runs), { timeout: 5_000 });
  // The watcher defers each end by one macrotask, so the drain can keep or drop the item first.
  await new Promise((resolve) => setTimeout(resolve, 10));
}

const settledAs = (key: string) =>
  lines.filter((l) => l.includes(`settled key=${key} `)).map((l) => /outcome=(\w+)/.exec(l)?.[1]);

describe("a queued follow-up ends once in the prompt ledger (s17 round 2, §1b §4)", () => {
  beforeAll(async () => {
    ({ createFollowupRunner } = await import("./followup-runner.js"));
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-followup-"));
    lines = [];
    ledger = newLedger();
    unwatch = watchFollowupQueue(() => ledger, {
      onSettled: onReplyOperationSettled,
      onDropped: onFollowupItemsDropped,
      promptKeysOf: resolveFollowupRunPromptKeys,
    });
    resetAgentRunContextForTest();
    resetRecentQueuedMessageIdDedupe();
    runEmbeddedPiAgentMock.mockReset();
    runEmbeddedPiAgentMock.mockResolvedValue({ payloads: [], meta: {} });
  });

  afterEach(() => {
    unwatch?.();
    clearFollowupQueue(SESSION);
    clearFollowupDrainCallback(SESSION);
    resetAgentRunContextForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a fast success with no tick settles the key answered, once", async () => {
    backlog(OWNER, "how is the forest going?");
    enqueueFollowupRun(SESSION, item(OWNER), SETTINGS);

    await drainUntil(1);

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    expect(ledger.get(OWNER)).toBeUndefined();
    expect(settledAs(OWNER)).toEqual(["answered"]);
  });

  it("a fast failure with no tick gives the key back to the retry timer, once", async () => {
    backlog(W1, "ticket 1 finished");
    runEmbeddedPiAgentMock.mockRejectedValueOnce(new Error("model went away"));
    enqueueFollowupRun(SESSION, item(W1), SETTINGS);

    await drainUntil(1);

    expect(ledger.get(W1)?.state).toBe("waiting");
    expect(ledger.get(W1)?.lastError).toContain("model went away");
    expect(ledger.get(W1)?.failures).toBe(1);
    expect(settledAs(W1)).toEqual([]);
  });

  it("a run that RETURNS an error is a failure, not an answer", async () => {
    backlog(W1, "ticket 1 finished");
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [],
      meta: { error: { kind: "retry_limit", message: "usage limit reached" } },
    });
    enqueueFollowupRun(SESSION, item(W1), SETTINGS);

    await drainUntil(1);

    expect(settledAs(W1)).toEqual([]);
    expect(ledger.get(W1)?.state).toBe("waiting");
    expect(ledger.get(W1)?.lastError).toContain("usage limit reached");
  });

  it("a returned error whose usage write waits a real timer turn still ends waiting (round 3, §2.1)", async () => {
    // Production passes the session store (agent-runner.ts), so persistRunSessionUsage writes a file before the
    // runner returns. Failing the operation before that write let the watcher run first, see the item still at the
    // head of the queue, and keep the key backlogged; the drain then removed the item with nothing left to end it.
    vi.mocked(persistRunSessionUsage).mockImplementationOnce(realTimerTurn);
    backlog(W1, "ticket 1 finished");
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [],
      meta: { error: { kind: "context_overflow", message: "prompt too large" } },
    });
    enqueueFollowupRun(SESSION, item(W1), SETTINGS);

    await drainUntil(1, { storePath: path.join(dir, "sessions.json"), sessionKey: SESSION });

    expect(persistRunSessionUsage).toHaveBeenCalled();
    expect(ledger.get(W1)?.state).toBe("waiting");
    expect(ledger.get(W1)?.lastError).toContain("prompt too large");
    expect(settledAs(W1)).toEqual([]);
  });

  it("an error that came with reply text is answered once, as on the main path (round 3, §2.1)", async () => {
    backlog(W1, "ticket 1 finished");
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Context overflow: prompt too large for the model.", isError: true }],
      meta: { error: { kind: "context_overflow", message: "prompt too large" } },
    });
    const delivered: string[] = [];
    enqueueFollowupRun(SESSION, item(W1), SETTINGS);

    await drainUntil(1, {
      opts: {
        onBlockReply: async (payload: { text?: string }) => {
          await realTimerTurn();
          delivered.push(payload.text ?? "");
        },
      },
    });

    expect(delivered).toEqual(["Context overflow: prompt too large for the model."]);
    expect(settledAs(W1)).toEqual(["answered"]);
    expect(ledger.get(W1)).toBeUndefined();
  });

  it("an item the drop policy evicts goes back to waiting; the one that stays is answered", async () => {
    const small: QueueSettings = { ...SETTINGS, cap: 1, dropPolicy: "old" };
    backlog(W1, "ticket 1 finished");
    backlog(W2, "ticket 2 finished");
    enqueueFollowupRun(SESSION, item(W1), small);
    enqueueFollowupRun(SESSION, item(W2), small);

    expect(ledger.get(W1)?.state).toBe("waiting");
    expect(ledger.get(W1)?.lastError).toBe("followup-evicted");
    expect(ledger.get(W2)?.state).toBe("backlogged");

    await drainUntil(1);

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    expect(settledAs(W2)).toEqual(["answered"]);
    expect(ledger.get(W1)?.state).toBe("waiting");
  });

  it("a full queue (dropPolicy new) refuses with reason `full` and tells the caller", () => {
    const small: QueueSettings = { ...SETTINGS, cap: 1, dropPolicy: "new" };
    expect(enqueueFollowupRunWithResult(SESSION, item(W1), small)).toEqual({ ok: true });
    expect(enqueueFollowupRunWithResult(SESSION, item(W2), small)).toEqual({
      ok: false,
      reason: "full",
    });
    const reasons: string[] = [];
    expect(
      enqueueFollowupRun(SESSION, item(OWNER), small, "message-id", undefined, true, (r) =>
        reasons.push(r),
      ),
    ).toBe(false);
    expect(reasons).toEqual(["full"]);
    // A key already in the queue is `already-queued`, the case chat.send keeps backlogged.
    expect(enqueueFollowupRunWithResult(SESSION, item(W1), small)).toMatchObject({
      ok: false,
      reason: "already-queued",
    });
  });

  it("`already-queued` is chosen by the run's key, not by message id or prompt text (round 3)", () => {
    const first = item(W1);
    expect(enqueueFollowupRunWithResult(SESSION, first, SETTINGS)).toEqual({ ok: true });
    // The queued item now answers W1 under another message id, as a joined item does (its promptKeys).
    first.messageId = "joined-batch-1";
    first.promptKeys = [W1, W2];
    expect(enqueueFollowupRunWithResult(SESSION, item(W1), SETTINGS)).toEqual({
      ok: false,
      reason: "already-queued",
    });
    // Same prompt text, another key: nothing in the queue holds it, so it is queued as itself.
    expect(enqueueFollowupRunWithResult(SESSION, item(OWNER, { prompt: W1 }), SETTINGS)).toEqual({
      ok: true,
    });
  });

  it("an owner prompt queued behind agent wakes starts first; a wake run carries its own priority key", async () => {
    backlog(W1, "ticket 1 finished");
    backlog(W2, "ticket 2 finished");
    backlog(OWNER, "stop and answer me");
    enqueueFollowupRun(SESSION, item(W1), SETTINGS);
    enqueueFollowupRun(SESSION, item(W2), SETTINGS);
    enqueueFollowupRun(SESSION, item(OWNER), SETTINGS);

    await drainUntil(3);

    const calls = runEmbeddedPiAgentMock.mock.calls.map(
      (c) => c[0] as { prompt?: string; priorityKey?: string },
    );
    expect(calls.map((c) => c.prompt)).toEqual([OWNER, W1, W2]);
    expect(calls.map((c) => c.priorityKey)).toEqual([undefined, W1, W2]);
    expect(settledAs(OWNER)).toEqual(["answered"]);
    expect(settledAs(W1)).toEqual(["answered"]);
    expect(settledAs(W2)).toEqual(["answered"]);
  });

  it("after a restart, the owner's carried prompt runs before three overdue wakes (round 3, item 3)", async () => {
    const W3 = "longjob-forest-r8-17980871";
    let wall = Date.UTC(2026, 11, 24, 12, 0, 0);
    const clocked = (bootId: string) =>
      new PromptLedger({
        dir,
        bootId,
        log: { info: (l: string) => lines.push(l), warn: (l: string) => lines.push(l) },
        now: () => wall,
        getOperation: (sessionKey) => replyRunRegistry.get(sessionKey),
        uptimeMs: () => 1_000,
        restartInProgress: () => false,
        isQueued: (key) => isPromptKeyQueued(key),
      });
    const before = clocked("boot-a");
    for (const key of [W1, W2, W3]) {
      expect(
        before.accept({ key, sessionKey: SESSION, agentId: "main", params: { message: key } }),
      ).toBe(true);
      wall += 1_000;
    }
    wall += LEDGER_IDLE_WAIT_MAX_MS;
    // Typed just before the stop: younger than one idle wait.
    expect(
      before.accept({
        key: OWNER,
        sessionKey: SESSION,
        agentId: "main",
        params: { message: OWNER },
      }),
    ).toBe(true);
    wall += 1_000;

    ledger = clocked("boot-b");
    const deps: LedgerReplayDeps = {
      ledger,
      // What chat.send does in a busy chat: accept, queue it as a follow-up, report it backlogged.
      dispatch: async (req) => {
        ledger.accept({
          key: req.key,
          sessionKey: req.sessionKey,
          agentId: "main",
          params: req.params,
        });
        expect(enqueueFollowupRun(SESSION, item(req.key), SETTINGS)).toBe(true);
        ledger.markBacklogged(req.key);
      },
      readTranscript: () => [],
      // A turn runs the whole time: nothing may wait for an idle chat.
      isIdle: () => false,
      recoveryPending: () => false,
      recoveryEnded: () => Promise.resolve(),
      sleep: (ms) =>
        ms === LEDGER_REPLAY_RECOVERY_WAIT_MS ? new Promise<void>(() => {}) : Promise.resolve(),
      log: { info: (l: string) => lines.push(l), warn: (l: string) => lines.push(l) },
      now: () => wall,
    };
    await runBootReplay(deps);
    // Handed over at once, beside the wakes; not left for an idle chat that never comes.
    expect(ledger.get(OWNER)?.state).toBe("backlogged");

    await drainUntil(4);

    const prompts = runEmbeddedPiAgentMock.mock.calls.map(
      (c) => (c[0] as { prompt?: string }).prompt,
    );
    expect(prompts[0]).toBe(OWNER);
    expect(prompts.toSorted()).toEqual([OWNER, W1, W2, W3].toSorted());
    for (const key of [OWNER, W1, W2, W3]) {
      expect(settledAs(key)).toEqual(["answered"]);
    }
  });

  it("a joined wake batch that fails stays backlogged while the drain keeps it, then each is answered once", async () => {
    backlog(W1, "ticket 1 finished");
    backlog(W2, "ticket 2 finished");
    runEmbeddedPiAgentMock.mockRejectedValueOnce(new Error("batch failed"));
    enqueueFollowupRun(SESSION, item(W1, { ticketWakeSource: "agent:main:tinker:t1" }), SETTINGS);
    enqueueFollowupRun(SESSION, item(W2, { ticketWakeSource: "agent:main:tinker:t1" }), SETTINGS);

    await drainUntil(3);

    // One joined run, then the drain's own retry, one by one.
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(3);
    expect(settledAs(W1)).toEqual(["answered"]);
    expect(settledAs(W2)).toEqual(["answered"]);
    // Never handed to the ledger's retry timer: the drain owned the retry.
    expect(lines.some((l) => l.includes("waiting key="))).toBe(false);
  });
});
