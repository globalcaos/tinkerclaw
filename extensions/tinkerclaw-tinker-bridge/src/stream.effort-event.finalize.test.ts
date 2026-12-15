// FORK 2026-12-13 (Thalamus role re-review N1): the chat finalizer (src/gateway/server-chat.ts) holds a turn's
// lifecycle error for a 15 s grace and cancels it on ANY other event under the same bus run id, reading that as "a
// fallback reused this run id". A late effort record lands 5-120 s after its request, so it must not ride on the
// turn's own run id, or it cancels the chat's error final, the run-registry shift and clearAgentRunContext. Real bus,
// real bridge sink, real chat handler.
import { emitAgentEvent, onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EffortRecord } from "./effort-handshake.js";
import { effortEventSink } from "./stream.js";

vi.mock("../../../src/gateway/server-chat.persist-session-lifecycle.runtime.js", () => ({
  persistGatewaySessionLifecycleEvent: vi.fn(async () => undefined),
}));
vi.mock("../../../src/config/io.js", () => ({
  getRuntimeConfig: vi.fn(() => ({})),
}));
vi.mock("../../../src/infra/heartbeat-visibility.js", () => ({
  resolveHeartbeatVisibility: vi.fn(() => ({
    showOk: false,
    showAlerts: true,
    useIndicator: true,
  })),
}));
vi.mock("../../../src/gateway/server-chat.load-gateway-session-row.runtime.js", () => ({
  loadGatewaySessionRow: vi.fn(() => null),
}));

import {
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "../../../src/gateway/server-chat.js";
import { loadGatewaySessionRow } from "../../../src/gateway/server-chat.load-gateway-session-row.runtime.js";
import { resetAgentRunContextForTest } from "../../../src/infra/agent-events.js";

const RUN = "run-effort-n1";
const SESSION = "agent:main:tinker:n1";
const LATE: EffortRecord = {
  phase: "effort",
  turnRunId: RUN,
  requestId: "tc-n1-1",
  selected: { level: "high", ultracode: false, source: "thalamus" },
  sent: true,
  applied: { effort: "high", ultracode: false },
  outcome: "late",
  latencyMs: 5_300,
};

describe("a late effort record and the chat's error finalize", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetAgentRunContextForTest();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetAgentRunContextForTest();
  });

  it("N1: an effort record for the same turn inside the 15 s grace does not cancel the error finalize", () => {
    const broadcast = vi.fn();
    const clearAgentRunContext = vi.fn();
    const chatRunState = createChatRunState();
    chatRunState.registry.add(RUN, { sessionKey: SESSION, clientRunId: "client-n1" });
    const handler = createAgentEventHandler({
      broadcast,
      broadcastToConnIds: vi.fn(),
      nodeSendToSession: vi.fn(),
      agentRunSeq: new Map(),
      chatRunState,
      resolveSessionKeyForRun: () => undefined,
      clearAgentRunContext,
      toolEventRecipients: createToolEventRecipientRegistry(),
      sessionEventSubscribers: createSessionEventSubscriberRegistry(),
      loadGatewaySessionRowForSnapshot: loadGatewaySessionRow,
      lifecycleErrorRetryGraceMs: 15_000,
      persistErrorPartial: vi.fn(),
    });
    const seen: Array<{ runId: string; data: Record<string, unknown> }> = [];
    const offSeen = onAgentEvent((evt) => {
      if (evt.data?.phase === "effort") seen.push({ runId: evt.runId, data: evt.data });
    });
    const off = onAgentEvent(handler);
    try {
      emitAgentEvent({
        runId: RUN,
        sessionKey: SESSION,
        stream: "lifecycle",
        data: { phase: "error", error: "gateway-side failure" },
      });
      vi.advanceTimersByTime(5_300);
      effortEventSink(RUN, SESSION)(LATE);
      vi.advanceTimersByTime(10_000);
    } finally {
      off();
      offSeen();
    }

    const errorFinals = broadcast.mock.calls.filter(
      ([event, payload]) => event === "chat" && (payload as { state?: string }).state === "error",
    );
    expect(errorFinals).toHaveLength(1);
    expect(errorFinals[0]?.[1]).toMatchObject({ runId: "client-n1", sessionKey: SESSION });
    expect(clearAgentRunContext).toHaveBeenCalledWith(RUN);
    expect(chatRunState.registry.peek(RUN)).toBeUndefined();
    // The ledger still joins the record to its turn by data.turnRunId, whatever bus run id carries it.
    expect(seen).toHaveLength(1);
    expect(seen[0]?.runId).not.toBe(RUN);
    expect(seen[0]?.data).toEqual(LATE);
  });
});
