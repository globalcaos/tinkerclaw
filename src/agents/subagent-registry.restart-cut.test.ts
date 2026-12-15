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
  function restoreRun(ended?: { outcome: { status: "ok" | "timeout" } }): void {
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
        createdAt: STOP_AT - 60_000,
        startedAt: STOP_AT - 50_000,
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
});
