import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { describe, expect, it } from "vitest";
import type { EffortRecord } from "./effort-handshake.js";
import { effortEventSink } from "./stream.js";

// FORK 2026-12-13 (Thalamus role review L2): a turn's effort record reaches the bus as lifecycle phase "effort", the
// path the final-text event takes, with exactly the contract fields L1 stores (PLAN.md, contract L2 -> L1). Watched on
// the REAL agent-event bus (onAgentEvent), as stream.call-telemetry.test.ts does.

const REC: EffortRecord = {
  phase: "effort",
  turnRunId: "run-effort-1",
  requestId: "tc-abc-1",
  selected: { level: "high", ultracode: false, source: "thalamus" },
  sent: true,
  applied: { effort: "high", ultracode: false },
  outcome: "applied",
  latencyMs: 812,
};

describe("effortEventSink", () => {
  it("emits the record as lifecycle phase effort under the turn's effort run id, contract fields only", () => {
    const seen: Array<{ runId: string; stream: string; sessionKey?: string; data: unknown }> = [];
    const off = onAgentEvent((evt) => {
      if (evt.runId.startsWith("run-effort-1")) {
        seen.push(evt);
      }
    });
    try {
      effortEventSink("run-effort-1", "agent:main:effort-test")(REC);
    } finally {
      off();
    }
    expect(seen).toHaveLength(1);
    // Re-review N1: never the turn's own bus run id, which the chat finalizer owns (stream.effort-event.finalize.test.ts).
    expect(seen[0]).toMatchObject({
      runId: "run-effort-1:effort",
      stream: "lifecycle",
      sessionKey: "agent:main:effort-test",
    });
    expect(seen[0].data).toEqual(REC);
    expect(Object.keys(seen[0].data as object).toSorted()).toEqual([
      "applied",
      "latencyMs",
      "outcome",
      "phase",
      "requestId",
      "selected",
      "sent",
      "turnRunId",
    ]);
  });

  it("books a late record on the run that asked, whatever run is live now", () => {
    const seen: string[] = [];
    const off = onAgentEvent((evt) => {
      const data = evt.data as { phase?: string; outcome?: string; turnRunId?: string } | undefined;
      if (data?.phase === "effort") {
        seen.push(`${data.turnRunId}:${data.outcome}`);
      }
    });
    try {
      const sinkA = effortEventSink("run-A", undefined);
      const sinkB = effortEventSink("run-B", undefined);
      sinkA({ ...REC, turnRunId: "run-A", outcome: "timeout", applied: null, latencyMs: null });
      sinkB({ ...REC, turnRunId: "run-B", outcome: "applied" });
      sinkA({ ...REC, turnRunId: "run-A", outcome: "late" });
    } finally {
      off();
    }
    expect(seen).toEqual(["run-A:timeout", "run-B:applied", "run-A:late"]);
  });
});
