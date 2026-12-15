import { afterEach, describe, expect, it, vi } from "vitest";
import { SUBAGENT_RESTART_CUT_ERROR } from "../../agents/subagent-lifecycle-events.js";
import { subagentRuns } from "../../agents/subagent-registry-memory.js";
import type { SubagentRunRecord } from "../../agents/subagent-registry.types.js";
import { agentHandlers } from "./agent.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * Bug-log `subagent-run-killed-by-restart-stays-running` (2026-10-09): four `agent.wait` calls on
 * sub-agent runs a restart had cut never resolved (2.5 h of held slots). After the boot the new
 * gateway never runs them, so no lifecycle event can answer a wait on one.
 */
const STOP_AT = Date.parse("2026-03-24T11:59:50Z");
const BOOT_AT = Date.parse("2026-03-24T12:00:00Z");

function restoredRun(overrides: Partial<SubagentRunRecord>): SubagentRunRecord {
  return {
    runId: "run-cut",
    childSessionKey: "agent:main:subagent:child",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: "write the chapter notes",
    cleanup: "keep",
    createdAt: STOP_AT - 60_000,
    startedAt: STOP_AT - 50_000,
    ...overrides,
  };
}

/** The record as the boot leaves a run the stop cut (subagent-registry.ts restoreSubagentRunsOnce). */
const CUT_AT_BOOT = {
  endedAt: BOOT_AT,
  endedReason: "subagent-error",
  outcome: { status: "error", error: SUBAGENT_RESTART_CUT_ERROR },
} as const;

async function callAgentWait(runId: string, timeoutMs: number) {
  const respond = vi.fn();
  const startedAt = Date.now();
  await agentHandlers["agent.wait"]({
    params: { runId, timeoutMs },
    respond,
    context: {
      chatAbortControllers: new Map(),
      dedupe: new Map(),
    } as unknown as GatewayRequestContext,
    req: { type: "req", id: "1", method: "agent.wait" },
    client: null,
    isWebchatConnect: () => false,
  } as never);
  expect(respond).toHaveBeenCalledTimes(1);
  const [ok, payload] = respond.mock.calls[0] as [boolean, Record<string, unknown>];
  return { ok, payload, tookMs: Date.now() - startedAt };
}

describe("agent.wait on a sub-agent run a gateway restart ended", () => {
  afterEach(() => {
    subagentRuns.clear();
  });

  it("1b: the first wait after the boot answers at once with an error that names the restart", async () => {
    subagentRuns.set("run-cut", restoredRun(CUT_AT_BOOT));

    const { ok, payload, tookMs } = await callAgentWait("run-cut", 2_000);

    expect(ok).toBe(true);
    expect(payload).toMatchObject({
      runId: "run-cut",
      status: "error",
      endedAt: BOOT_AT,
      error: SUBAGENT_RESTART_CUT_ERROR,
    });
    expect(String(payload.error)).toMatch(/gateway restart/);
    expect(tookMs).toBeLessThan(1_000);
  });

  it("1b: a parent whose first wait died with the gateway waits again and gets the same answer", async () => {
    subagentRuns.set("run-cut", restoredRun(CUT_AT_BOOT));

    const first = await callAgentWait("run-cut", 2_000);
    const again = await callAgentWait("run-cut", 2_000);

    expect(again.payload).toEqual(first.payload);
    expect(again.payload.status).toBe("error");
    expect(again.tookMs).toBeLessThan(1_000);
  });

  it("a run still in flight in this gateway is not answered early", async () => {
    subagentRuns.set("run-live", restoredRun({ runId: "run-live" }));

    const { payload } = await callAgentWait("run-live", 50);

    expect(payload).toEqual({ runId: "run-live", status: "timeout" });
  });

  it("a run that failed for another reason keeps the ordinary wait", async () => {
    subagentRuns.set(
      "run-failed",
      restoredRun({
        runId: "run-failed",
        endedAt: STOP_AT,
        endedReason: "subagent-error",
        outcome: { status: "error", error: "model refused" },
      }),
    );

    const { payload } = await callAgentWait("run-failed", 50);

    expect(payload).toEqual({ runId: "run-failed", status: "timeout" });
  });
});
