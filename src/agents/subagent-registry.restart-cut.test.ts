import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearGatewayShutdownState,
  markGatewayShuttingDown,
} from "../gateway/gateway-shutdown-state.js";
import { __testing as bridgeReattachTesting } from "../infra/bridge-reattach.js";

const noop = () => {};
const waitForFast = <T>(callback: () => T | Promise<T>) =>
  vi.waitFor(callback, { timeout: 1_000, interval: 1 });

const mocks = vi.hoisted(() => ({
  callGateway: vi.fn(),
  onAgentEvent: vi.fn(() => noop),
  getAgentRunContext: vi.fn(() => undefined),
  getRuntimeConfig: vi.fn(() => ({
    agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } },
    session: { mainKey: "main", scope: "per-sender" as const },
  })),
  loadSessionStore: vi.fn(() => ({})),
  resolveAgentIdFromSessionKey: vi.fn((sessionKey: string) => {
    return sessionKey.match(/^agent:([^:]+)/)?.[1] ?? "main";
  }),
  resolveStorePath: vi.fn(() => "/tmp/test-session-store.json"),
  updateSessionStore: vi.fn(),
  emitSessionLifecycleEvent: vi.fn(),
  persistSubagentRunsToDisk: vi.fn(),
  restoreSubagentRunsFromDisk: vi.fn(() => 0),
  getSubagentRunsSnapshotForRead: vi.fn(
    (runs: Map<string, import("./subagent-registry.types.js").SubagentRunRecord>) => new Map(runs),
  ),
  resetAnnounceQueuesForTests: vi.fn(),
  captureSubagentCompletionReply: vi.fn(async () => "final completion reply"),
  runSubagentAnnounceFlow: vi.fn(async () => true),
  getGlobalHookRunner: vi.fn(() => null),
  ensureRuntimePluginsLoaded: vi.fn(),
  ensureContextEnginesInitialized: vi.fn(),
  resolveContextEngine: vi.fn(),
  onSubagentEnded: vi.fn(async () => {}),
  runSubagentEnded: vi.fn(async () => {}),
  resolveAgentTimeoutMs: vi.fn(() => 1_000),
  scheduleOrphanRecovery: vi.fn(),
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: mocks.callGateway,
}));

vi.mock("../infra/agent-events.js", () => ({
  getAgentRunContext: mocks.getAgentRunContext,
  onAgentEvent: mocks.onAgentEvent,
}));

vi.mock("../config/config.js", () => {
  return {
    getRuntimeConfig: mocks.getRuntimeConfig,
  };
});

vi.mock("../config/sessions.js", () => ({
  loadSessionStore: mocks.loadSessionStore,
  resolveAgentIdFromSessionKey: mocks.resolveAgentIdFromSessionKey,
  resolveStorePath: mocks.resolveStorePath,
  updateSessionStore: mocks.updateSessionStore,
}));

vi.mock("../sessions/session-lifecycle-events.js", () => ({
  emitSessionLifecycleEvent: mocks.emitSessionLifecycleEvent,
}));

vi.mock("./subagent-registry-state.js", () => ({
  getSubagentRunsSnapshotForRead: mocks.getSubagentRunsSnapshotForRead,
  persistSubagentRunsToDisk: mocks.persistSubagentRunsToDisk,
  restoreSubagentRunsFromDisk: mocks.restoreSubagentRunsFromDisk,
}));

vi.mock("./subagent-announce-queue.js", () => ({
  resetAnnounceQueuesForTests: mocks.resetAnnounceQueuesForTests,
}));

vi.mock("./subagent-announce.js", () => ({
  captureSubagentCompletionReply: mocks.captureSubagentCompletionReply,
  runSubagentAnnounceFlow: mocks.runSubagentAnnounceFlow,
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: mocks.getGlobalHookRunner,
}));

vi.mock("./runtime-plugins.js", () => ({
  ensureRuntimePluginsLoaded: mocks.ensureRuntimePluginsLoaded,
}));

vi.mock("../context-engine/init.js", () => ({
  ensureContextEnginesInitialized: mocks.ensureContextEnginesInitialized,
}));

vi.mock("../context-engine/registry.js", () => ({
  resolveContextEngine: mocks.resolveContextEngine,
}));

vi.mock("./timeout.js", () => ({
  resolveAgentTimeoutMs: mocks.resolveAgentTimeoutMs,
}));

vi.mock("./subagent-orphan-recovery.js", () => ({
  scheduleOrphanRecovery: mocks.scheduleOrphanRecovery,
}));

/**
 * Bug-log `subagent-run-killed-by-restart-stays-running` (2026-10-09): a sub-agent run the gateway's
 * stop cut read `status: running` in the session store hours later, `agent.wait` on it never
 * resolved, and a parent was told a cut run had finished. One test per stop path: the run's
 * registry record as each path leaves it on disk, restored by the next gateway boot.
 */
const CHILD = "agent:main:subagent:child";
const PARENT = "agent:main:main";
const STOP_AT = Date.parse("2026-03-24T11:59:50Z");
const BOOT_AT = Date.parse("2026-03-24T12:00:00Z");

type Row = Record<string, unknown>;

describe("a sub-agent run cut by a gateway stop", () => {
  let mod: typeof import("./subagent-registry.js");
  let store: Record<string, Row>;
  let agentEventHandler: ((evt: unknown) => void) | undefined;

  beforeAll(async () => {
    mod = await import("./subagent-registry.js");
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(BOOT_AT));
    agentEventHandler = undefined;
    mocks.onAgentEvent.mockImplementation(((handler: (evt: unknown) => void) => {
      agentEventHandler = handler;
      return noop;
    }) as never);
    mocks.getAgentRunContext.mockReturnValue(undefined);
    mocks.getRuntimeConfig.mockReturnValue({
      agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } },
      session: { mainKey: "main", scope: "per-sender" as const },
    });
    mocks.resolveAgentIdFromSessionKey.mockImplementation((sessionKey: string) => {
      return sessionKey.match(/^agent:([^:]+)/)?.[1] ?? "main";
    });
    mocks.resolveStorePath.mockReturnValue("/tmp/test-session-store.json");
    store = {};
    mocks.loadSessionStore.mockImplementation((() => store) as never);
    mocks.updateSessionStore.mockImplementation((async (
      _storePath: string,
      mutate: (s: Record<string, Row>) => unknown,
    ) => mutate(store)) as never);
    mocks.resolveContextEngine.mockResolvedValue({ onSubagentEnded: mocks.onSubagentEnded });
    mocks.runSubagentAnnounceFlow.mockResolvedValue(true);
    // the new gateway never had the run: a wait on it would only time out
    mocks.callGateway.mockImplementation(async (request: { method?: string }) => {
      if (request.method === "agent.wait") {
        return { status: "timeout" };
      }
      return {};
    });
    mod.__testing.setDepsForTest({
      callGateway: mocks.callGateway,
      captureSubagentCompletionReply: mocks.captureSubagentCompletionReply,
      cleanupBrowserSessionsForLifecycleEnd: async () => {},
      onAgentEvent: mocks.onAgentEvent,
      persistSubagentRunsToDisk: mocks.persistSubagentRunsToDisk,
      resolveAgentTimeoutMs: mocks.resolveAgentTimeoutMs,
      restoreSubagentRunsFromDisk: mocks.restoreSubagentRunsFromDisk,
      runSubagentAnnounceFlow: mocks.runSubagentAnnounceFlow,
      ensureContextEnginesInitialized: mocks.ensureContextEnginesInitialized,
      ensureRuntimePluginsLoaded: mocks.ensureRuntimePluginsLoaded,
      resolveContextEngine: mocks.resolveContextEngine,
    });
    mod.resetSubagentRegistryForTests({ persist: false });
  });

  afterEach(() => {
    clearGatewayShutdownState();
    mod.__testing.setDepsForTest();
    mod.resetSubagentRegistryForTests({ persist: false });
    bridgeReattachTesting.reset();
    vi.useRealTimers();
  });

  /** The run record the stopping gateway left on disk; `ended` when it recorded an end. */
  function restoreRun(
    ended?: { outcome: { status: "ok" | "timeout" } },
    startedAt = STOP_AT - 50_000,
  ): void {
    mocks.restoreSubagentRunsFromDisk.mockImplementation(((params: {
      runs: Map<string, unknown>;
    }) => {
      params.runs.set("run-cut", {
        runId: "run-cut",
        childSessionKey: CHILD,
        requesterSessionKey: PARENT,
        requesterDisplayKey: "main",
        task: "write the chapter notes",
        cleanup: "keep",
        createdAt: startedAt - 10_000,
        startedAt,
        expectsCompletionMessage: true,
        ...(ended
          ? { endedAt: STOP_AT, outcome: ended.outcome, endedReason: "subagent-complete" }
          : {}),
      });
      return 1;
    }) as never);
  }

  function runRecord() {
    return mod.listSubagentRunsForRequester(PARENT).find((entry) => entry.runId === "run-cut");
  }

  async function bootAndRelease(): Promise<void> {
    mod.initSubagentRegistry({ holdRestoredAnnounces: true });
    await vi.advanceTimersByTimeAsync(30_000); // the boot, before the startup gate lifts
    await mod.releaseRestoredSubagentAnnounces("gateway-ready");
    await waitForFast(() => {
      expect(mocks.runSubagentAnnounceFlow).toHaveBeenCalledTimes(1);
    });
  }

  function expectEndedByRestart(): void {
    expect(runRecord()).toMatchObject({
      endedAt: expect.any(Number),
      endedReason: "subagent-error",
      outcome: { status: "error", error: mod.SUBAGENT_RESTART_CUT_ERROR },
    });
    expect(store[CHILD]?.status).toBe("failed");
  }

  describe("1a: the store after the boot", () => {
    it("cc-bridge: the drain froze the worker, the adoption scan ended its turn", async () => {
      // the drained stop wrote the row as cut (session-lifecycle-state.ts, shuttingDown)
      store[CHILD] = {
        sessionId: "sess-child",
        updatedAt: STOP_AT,
        status: "running",
        abortedLastRun: true,
      };
      restoreRun();
      bridgeReattachTesting.endSubagentTurn(CHILD);

      await bootAndRelease();

      expectEndedByRestart();
    });

    it("cc-bridge, record left by a pre-fix gateway: ended `ok` at the stop, the scan ended the turn", async () => {
      store[CHILD] = {
        sessionId: "sess-child",
        updatedAt: STOP_AT,
        status: "running",
        abortedLastRun: false,
      };
      restoreRun({ outcome: { status: "ok" } });
      bridgeReattachTesting.endSubagentTurn(CHILD);

      await bootAndRelease();

      expectEndedByRestart();
    });

    it("embedded: the stop aborted the run (row `running`, `abortedLastRun`)", async () => {
      store[CHILD] = {
        sessionId: "sess-child",
        updatedAt: STOP_AT,
        status: "running",
        abortedLastRun: true,
      };
      restoreRun();

      await bootAndRelease();

      expectEndedByRestart();
    });

    it("no drain (crash, machine reboot): no end event at all, row `running`", async () => {
      store[CHILD] = { sessionId: "sess-child", updatedAt: STOP_AT - 50_000, status: "running" };
      restoreRun();

      await bootAndRelease();

      expectEndedByRestart();
    });

    it("an end the stopping gateway sees is not recorded as `finished`", async () => {
      store[CHILD] = { sessionId: "sess-child", updatedAt: STOP_AT - 50_000, status: "running" };
      // the run's own wait answers from the same lifecycle `end` (agent-job.ts), during the stop
      let answerWait: (value: unknown) => void = noop;
      mocks.callGateway.mockImplementation(async (request: { method?: string }) => {
        if (request.method === "agent.wait") {
          return await new Promise((resolve) => {
            answerWait = resolve;
          });
        }
        return {};
      });
      mod.registerSubagentRun({
        runId: "run-live",
        childSessionKey: CHILD,
        requesterSessionKey: PARENT,
        requesterDisplayKey: "main",
        task: "write the chapter notes",
        cleanup: "keep",
        expectsCompletionMessage: true,
      });
      expect(agentEventHandler).toBeTypeOf("function");

      markGatewayShuttingDown();
      // the close handler disposes the harnesses: every run it cuts emits a plain lifecycle `end`
      agentEventHandler?.({
        runId: "run-live",
        stream: "lifecycle",
        data: { phase: "end", endedAt: STOP_AT },
      });
      answerWait({ status: "ok", startedAt: STOP_AT - 50_000, endedAt: STOP_AT });
      await vi.advanceTimersByTimeAsync(20_000);

      const run = mod.listSubagentRunsForRequester(PARENT).find((e) => e.runId === "run-live");
      expect(run?.endedAt).toBeUndefined();
      expect(run?.outcome).toBeUndefined();
      expect(mocks.runSubagentAnnounceFlow).not.toHaveBeenCalled();
      expect(store[CHILD]?.status).toBe("running");
    });
  });

  // FORK 2026-12-23 (bug-log `pipe-turn-cut-at-the-signal`): a restart waits up to twenty seconds for the runs at work. The stopping
  // gateway records no end here, but the row of a run that answers in that time says `done`.
  describe("a run that had answered before the stop could cut it", () => {
    const done = (startedAt: number, endedAt: number) => ({
      sessionId: "sess-child",
      updatedAt: endedAt,
      status: "done",
      startedAt,
      endedAt,
    });

    it("is told to its parent once, as finished, with its answer, also after hours of work", async () => {
      const startedAt = STOP_AT - 3 * 60 * 60_000;
      store[CHILD] = done(startedAt - 1_000, STOP_AT); // it began a moment before the registry had its record
      restoreRun(undefined, startedAt);

      await bootAndRelease();

      expect(runRecord()).toMatchObject({
        endedAt: STOP_AT,
        endedReason: "subagent-complete",
        outcome: { status: "ok" },
      });
      expect(store[CHILD]?.status).toBe("done");
      await vi.advanceTimersByTimeAsync(mod.RESTORED_ANNOUNCE_MAX_HOLD_MS + 120_000);
      expect(mocks.runSubagentAnnounceFlow.mock.calls).toEqual([
        [
          expect.objectContaining({
            childRunId: "run-cut",
            outcome: expect.objectContaining({ status: "ok" }),
            roundOneReply: "final completion reply",
          }),
        ],
      ]);
    });

    // The parent has steered the sub-agent, and the new run waits for its place. The claude of the stopped run goes later than that.
    it.each([
      ["an earlier run, however late it came", STOP_AT - 90_000, STOP_AT - 40_000],
      ["a run that came in between", STOP_AT - 46_000, STOP_AT - 44_000],
    ])("was cut when the end is that of %s", async (_which, startedAt, endedAt) => {
      store[CHILD] = done(startedAt, endedAt);
      restoreRun(undefined, STOP_AT - 50_000);

      await bootAndRelease();

      expectEndedByRestart();
    });
  });

  describe("1c: the parent", () => {
    it("is told once, as cut by the restart, and only after the gateway can take it", async () => {
      store[CHILD] = {
        sessionId: "sess-child",
        updatedAt: STOP_AT,
        status: "running",
        abortedLastRun: true,
      };
      restoreRun();

      mod.initSubagentRegistry({ holdRestoredAnnounces: true });
      await vi.advanceTimersByTimeAsync(120_000); // sweeper and wait timers would have fired by now
      expect(mocks.runSubagentAnnounceFlow).not.toHaveBeenCalled();

      await mod.releaseRestoredSubagentAnnounces("gateway-ready");
      await waitForFast(() => {
        expect(mocks.runSubagentAnnounceFlow).toHaveBeenCalledTimes(1);
      });
      expect(mocks.runSubagentAnnounceFlow).toHaveBeenCalledWith(
        expect.objectContaining({
          childRunId: "run-cut",
          requesterSessionKey: PARENT,
          outcome: expect.objectContaining({
            status: "error",
            error: mod.SUBAGENT_RESTART_CUT_ERROR,
          }),
        }),
      );
      expect(mod.SUBAGENT_RESTART_CUT_ERROR).toMatch(/restart ended .* before it finished/);
      expect(mod.SUBAGENT_RESTART_CUT_ERROR).toMatch(/dispatch it again/);

      await mod.releaseRestoredSubagentAnnounces("gateway-ready");
      await vi.advanceTimersByTimeAsync(mod.RESTORED_ANNOUNCE_MAX_HOLD_MS + 120_000);
      expect(mocks.runSubagentAnnounceFlow).toHaveBeenCalledTimes(1);
    });
  });
  // FORK 2026-12-25 (bug-log `subagent-cut-by-restart-parent-not-told`): the 13:41 restart cut seven headless
  // children. Their announces went to the synthetic requester `agent:main:orchestrator`; two whose rows had been
  // evicted were pruned with no announce at all. The chat that waited for their reports heard nothing.
  describe("a restart in the middle of sub-agent turns: who is told, what runs again", () => {
    const HEADLESS = "agent:main:orchestrator";
    const CHAT = "agent:main:tinker:mxxo8hld";
    const KEPT = "agent:main:subagent:kept-row";
    const EVICTED = "agent:main:subagent:evicted-row";
    const FINISHED = "agent:main:subagent:finished";
    const STOPPED = "agent:main:subagent:stopped";
    const UNDER_CHAT = "agent:main:subagent:under-chat";
    const startedAt = STOP_AT - 50_000;

    function restoreFiveRuns(): void {
      const base = {
        requesterDisplayKey: "orchestrator",
        cleanup: "keep" as const,
        createdAt: startedAt - 1_000,
        startedAt,
        expectsCompletionMessage: true,
      };
      const records = [
        {
          ...base,
          runId: "run-kept",
          childSessionKey: KEPT,
          requesterSessionKey: HEADLESS,
          chatSessionKey: CHAT,
          label: "s19",
          task: "rebase s19 and run its tests",
        },
        {
          ...base,
          runId: "run-evicted",
          childSessionKey: EVICTED,
          requesterSessionKey: HEADLESS,
          chatSessionKey: CHAT,
          label: "s5",
          task: "write the s5 report",
        },
        {
          ...base,
          runId: "run-finished",
          childSessionKey: FINISHED,
          requesterSessionKey: HEADLESS,
          chatSessionKey: CHAT,
          label: "done-one",
          task: "already done",
          endedAt: STOP_AT - 5_000,
          outcome: { status: "ok" },
          endedReason: "subagent-complete",
          cleanupHandled: true,
          cleanupCompletedAt: STOP_AT - 4_000,
        },
        {
          ...base,
          runId: "run-stopped",
          childSessionKey: STOPPED,
          requesterSessionKey: HEADLESS,
          chatSessionKey: CHAT,
          label: "killed-one",
          task: "stopped by chat.abort",
          endedAt: STOP_AT - 8_000,
          outcome: { status: "error", error: "killed" },
          endedReason: "subagent-killed",
          suppressAnnounceReason: "killed",
          cleanupHandled: true,
          cleanupCompletedAt: STOP_AT - 7_000,
        },
        {
          ...base,
          runId: "run-under-chat",
          childSessionKey: UNDER_CHAT,
          requesterSessionKey: PARENT,
          requesterDisplayKey: "main",
          label: "chat-child",
          task: "spawned by the chat itself",
        },
      ];
      mocks.restoreSubagentRunsFromDisk.mockImplementation(((params: {
        runs: Map<string, unknown>;
      }) => {
        for (const record of records) {
          params.runs.set(record.runId, record);
        }
        return records.length;
      }) as never);
      store[KEPT] = {
        sessionId: "s-kept",
        updatedAt: STOP_AT,
        status: "running",
        abortedLastRun: true,
      };
      // EVICTED has no row: entry maintenance dropped it while the run worked
      store[FINISHED] = {
        sessionId: "s-fin",
        updatedAt: STOP_AT - 5_000,
        status: "done",
        startedAt,
        endedAt: STOP_AT - 5_000,
      };
      store[STOPPED] = {
        sessionId: "s-stop",
        updatedAt: STOP_AT - 8_000,
        status: "killed",
        startedAt,
        endedAt: STOP_AT - 8_000,
      };
      store[UNDER_CHAT] = {
        sessionId: "s-chat",
        updatedAt: STOP_AT,
        status: "running",
        abortedLastRun: true,
      };
      bridgeReattachTesting.endSubagentTurn(KEPT);
    }

    type Call = {
      method?: string;
      params?: { sessionKey?: string; message?: string; idempotencyKey?: string };
    };
    const calls = (method: string) =>
      (mocks.callGateway.mock.calls as unknown as Array<[Call]>)
        .map(([c]) => c)
        .filter((c) => c.method === method);

    function tally() {
      const announced = mocks.runSubagentAnnounceFlow.mock.calls as unknown as Array<
        [{ childSessionKey?: string; childRunId?: string; requesterSessionKey?: string }]
      >;
      const notices = calls("chat.send");
      const reruns = calls("agent");
      const toldAbout = (child: string, requester: string) =>
        (requester !== HEADLESS &&
          announced.some(
            ([a]) =>
              a.childRunId && a.requesterSessionKey === requester && a.childSessionKey === child,
          )) ||
        notices.some((c) => c.params?.sessionKey === CHAT && c.params?.message?.includes(child));
      const ranAgain = (child: string) => reruns.some((c) => c.params?.sessionKey === child);
      const mentioned = (child: string) =>
        announced.some(([a]) => a.childSessionKey === child) ||
        notices.some((c) => c.params?.message?.includes(child));
      const cut = [
        [KEPT, HEADLESS],
        [EVICTED, HEADLESS],
        [UNDER_CHAT, PARENT],
      ] as const;
      return {
        cut: cut.length,
        cutAndResumed: cut.filter(([child]) => ranAgain(child)).length,
        cutAndParentTold: cut.filter(([child, requester]) => toldAbout(child, requester)).length,
        finishedNotRerun: !ranAgain(FINISHED) && !mentioned(FINISHED) ? 1 : 0,
        stoppedNotRerun: !ranAgain(STOPPED) && !mentioned(STOPPED) ? 1 : 0,
      };
    }

    it("tells the chat of every cut child once, and runs nothing again", async () => {
      restoreFiveRuns();

      mod.initSubagentRegistry({ holdRestoredAnnounces: true });
      await vi.advanceTimersByTimeAsync(30_000);
      await mod.releaseRestoredSubagentAnnounces("gateway-ready");
      await waitForFast(() => {
        expect(mocks.runSubagentAnnounceFlow).toHaveBeenCalledTimes(2);
      });
      await vi.advanceTimersByTimeAsync(0);
      const counts = tally();
      // the before/after numbers the bug-log entry cites
      console.log(`[restart-cut tally] ${JSON.stringify(counts)}`);

      expect(counts).toEqual({
        cut: 3,
        cutAndResumed: 0,
        cutAndParentTold: 3,
        finishedNotRerun: 1,
        stoppedNotRerun: 1,
      });
      const notices = calls("chat.send");
      expect(notices).toHaveLength(1);
      expect(notices[0]?.params?.message).toMatch(
        /^⟦AGENT:⚠ Restart cut⟧ The gateway restart cut 2 sub-agents/,
      );
      expect(notices[0]?.params?.message).toContain("s19");
      expect(notices[0]?.params?.message).toContain("s5");
      expect(notices[0]?.params?.message).toContain("write the s5 report");

      // a second release (the max-hold timer) sends nothing new
      await mod.releaseRestoredSubagentAnnounces("max-hold");
      await vi.advanceTimersByTimeAsync(mod.RESTORED_ANNOUNCE_MAX_HOLD_MS + 120_000);
      expect(calls("chat.send")).toHaveLength(1);
      expect(mocks.runSubagentAnnounceFlow).toHaveBeenCalledTimes(2);
    });

    it("tells the chat when every restored run was pruned (no announce held)", async () => {
      mocks.restoreSubagentRunsFromDisk.mockImplementation(((params: {
        runs: Map<string, unknown>;
      }) => {
        params.runs.set("run-evicted", {
          runId: "run-evicted",
          childSessionKey: EVICTED,
          requesterSessionKey: HEADLESS,
          requesterDisplayKey: "orchestrator",
          chatSessionKey: CHAT,
          label: "s5",
          task: "write the s5 report",
          cleanup: "keep",
          createdAt: startedAt - 1_000,
          startedAt,
          expectsCompletionMessage: true,
        });
        return 1;
      }) as never);

      mod.initSubagentRegistry({ holdRestoredAnnounces: true });
      await vi.advanceTimersByTimeAsync(30_000);
      await mod.releaseRestoredSubagentAnnounces("gateway-ready");
      await vi.advanceTimersByTimeAsync(0);

      const notices = calls("chat.send");
      expect(notices).toHaveLength(1);
      expect(notices[0]?.params).toMatchObject({ sessionKey: CHAT });
      expect(notices[0]?.params?.message).toContain(EVICTED);
      expect(calls("agent")).toHaveLength(0);
    });

    it("a pruned depth-2 child with no chat key starts no run in its parent sub-agent", async () => {
      const PARENT_SUBAGENT = "agent:main:subagent:parent-worker";
      mocks.restoreSubagentRunsFromDisk.mockImplementation(((params: {
        runs: Map<string, unknown>;
      }) => {
        params.runs.set("run-depth2", {
          runId: "run-depth2",
          childSessionKey: EVICTED,
          requesterSessionKey: PARENT_SUBAGENT,
          requesterDisplayKey: "parent-worker",
          task: "a grandchild's job",
          cleanup: "keep",
          createdAt: startedAt - 1_000,
          startedAt,
        });
        return 1;
      }) as never);

      mod.initSubagentRegistry({ holdRestoredAnnounces: true });
      await vi.advanceTimersByTimeAsync(30_000);
      await mod.releaseRestoredSubagentAnnounces("gateway-ready");
      await vi.advanceTimersByTimeAsync(0);

      expect(calls("chat.send")).toHaveLength(0);
      expect(calls("agent")).toHaveLength(0);
    });

    it("a worker with no timeout of its own, cut three hours into its turn, is reported", async () => {
      const threeHoursIn = STOP_AT - 3 * 60 * 60_000;
      mocks.restoreSubagentRunsFromDisk.mockImplementation(((params: {
        runs: Map<string, unknown>;
      }) => {
        params.runs.set("run-long", {
          runId: "run-long",
          childSessionKey: EVICTED,
          requesterSessionKey: HEADLESS,
          requesterDisplayKey: "orchestrator",
          chatSessionKey: CHAT,
          label: "long-one",
          task: "a long build",
          cleanup: "keep",
          createdAt: threeHoursIn - 1_000,
          startedAt: threeHoursIn,
        });
        return 1;
      }) as never);

      mod.initSubagentRegistry({ holdRestoredAnnounces: true });
      await vi.advanceTimersByTimeAsync(30_000);
      await mod.releaseRestoredSubagentAnnounces("gateway-ready");
      await vi.advanceTimersByTimeAsync(0);

      const notices = calls("chat.send");
      expect(notices).toHaveLength(1);
      expect(notices[0]?.params?.message).toContain("long-one");
    });

    it("an old leftover the boot prunes as past its time is not reported", async () => {
      mocks.restoreSubagentRunsFromDisk.mockImplementation(((params: {
        runs: Map<string, unknown>;
      }) => {
        params.runs.set("run-old", {
          runId: "run-old",
          childSessionKey: EVICTED,
          requesterSessionKey: HEADLESS,
          requesterDisplayKey: "orchestrator",
          chatSessionKey: CHAT,
          task: "days ago",
          cleanup: "keep",
          createdAt: STOP_AT - 3 * 24 * 60 * 60_000,
          startedAt: STOP_AT - 3 * 24 * 60 * 60_000,
        });
        return 1;
      }) as never);

      mod.initSubagentRegistry({ holdRestoredAnnounces: true });
      await vi.advanceTimersByTimeAsync(30_000);
      await mod.releaseRestoredSubagentAnnounces("gateway-ready");
      await vi.advanceTimersByTimeAsync(0);

      expect(calls("chat.send")).toHaveLength(0);
    });
  });
});
