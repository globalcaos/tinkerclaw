import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { describe, expect, it, vi } from "vitest";
import type { EffortRecord } from "./effort-handshake.js";

/** What the CLI prints in a turn; the last line is its result. */
const cli = vi.hoisted(() => ({ lines: [] as unknown[] }));

vi.mock("./worker-pool.js", () => ({
  getPool: () => ({
    getOrCreate: () => {
      const listeners = new Set<(evt: { type: string; line: unknown }) => void>();
      return {
        on: (_event: string, listener: never) => listeners.add(listener),
        off: (_event: string, listener: never) => listeners.delete(listener),
        kill: () => undefined,
        send: async ({ onOpen }: { onOpen: () => void }) => {
          onOpen();
          for (const line of cli.lines) {
            for (const listener of listeners) {
              listener({ type: "stream_line", line });
            }
          }
          return cli.lines.at(-1);
        },
      };
    },
    takeThinkLevelPending: () => undefined,
  }),
}));

import { createClaudeCodeStreamFn, effortEventSink } from "./stream.js";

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

// FORK 2026-12-22 (bug id redacted-counted-as-thinking): a block the provider redacts shows as a placeholder in the
// reasoning bubble. The effort event says whether the turn had readable thinking, and a placeholder is none.
describe("the effort event of a turn", () => {
  const step = (id: string, thinking: object, text: string) => ({
    type: "assistant",
    message: { id, role: "assistant", content: [thinking, { type: "text", text }] },
  });
  const REDACTED = { type: "redacted_thinking", data: "opaque" };
  const RESULT = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Done.",
    usage: {},
  };

  async function finalEffort(lines: unknown[]): Promise<unknown> {
    cli.lines = lines;
    const seen: unknown[] = [];
    const off = onAgentEvent((evt) => {
      if (evt.runId === "run-thinks" && evt.stream === "effort" && evt.data.phase === "final") {
        seen.push(evt.data);
      }
    });
    try {
      const stream = await createClaudeCodeStreamFn()(
        { api: "anthropic-messages", provider: "claude-code", id: "claude-haiku-4-5" } as never,
        { systemPrompt: "effort", messages: [{ role: "user", content: "Go on." }] } as never,
        { __openclawRunId: "run-thinks", __openclawSessionKey: "agent:main:tinker:t" } as never,
      );
      await stream.result();
    } finally {
      off();
    }
    expect(seen).toHaveLength(1);
    return seen[0];
  }

  it("has no real thinking when all of it was redacted", async () => {
    expect(await finalEffort([step("m1", REDACTED, "Done."), RESULT])).toMatchObject({
      hadRealThinking: false,
      redacted: true,
    });
  });

  it("has none either when a second step was redacted, too", async () => {
    const lines = [step("m1", REDACTED, "First."), step("m2", REDACTED, "Done."), RESULT];
    expect(await finalEffort(lines)).toMatchObject({ hadRealThinking: false, redacted: true });
  });

  it("CONTROL: has some when one step can be read", async () => {
    const readable = { type: "thinking", thinking: "Look." };
    const lines = [step("m1", REDACTED, "First."), step("m2", readable, "Done."), RESULT];
    expect(await finalEffort(lines)).toMatchObject({ hadRealThinking: true, redacted: true });
  });
});
