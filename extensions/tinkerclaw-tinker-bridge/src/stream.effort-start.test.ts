import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-23 (owner, worker cards): a Claude turn names its effort when it STARTS. Until now the bridge sent
// the effort event only on visible thinking and at the result line, so a turn busy in tools showed a blank card
// while it ran (my09ko4s 16:05). Same fake-worker harness as stream.channel-reply.test.ts; the worker's send()
// takes a snapshot of the effort events already on the bus before it streams a single line.
const harness = vi.hoisted(() => {
  type StreamLineListener = (evt: { type: string; line: unknown }) => void;
  const state: { lines: unknown[]; onSend: () => void } = { lines: [], onSend: () => undefined };
  const makeWorker = () => {
    const listeners = new Set<StreamLineListener>();
    return {
      thinkLevel: undefined as string | undefined,
      on: (_event: string, listener: StreamLineListener) => {
        listeners.add(listener);
      },
      off: (_event: string, listener: StreamLineListener) => {
        listeners.delete(listener);
      },
      kill: () => undefined,
      send: async () => {
        state.onSend();
        for (const line of state.lines) {
          for (const listener of [...listeners]) {
            listener({ type: "stream_line", line });
          }
        }
        return state.lines.find((line) => (line as { type?: unknown }).type === "result");
      },
    };
  };
  return { state, makeWorker };
});

vi.mock("./worker-pool.js", () => ({
  getPool: () => ({
    getOrCreate: () => harness.makeWorker(),
    takeThinkLevelPending: () => undefined,
  }),
}));

import { createClaudeCodeStreamFn } from "./stream.js";

const SESSION = "00000000-0000-4000-8000-0000000000e5";
const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5-5" };

// A turn that goes straight to a tool, with no thinking block: the case that stayed blank.
const TOOL_TURN = [
  { type: "system", subtype: "init", session_id: SESSION, model: MODEL.id },
  {
    type: "assistant",
    session_id: SESSION,
    message: {
      id: "msg_0",
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_0", name: "Bash", input: { command: "true" } }],
    },
  },
  {
    type: "user",
    session_id: SESSION,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_0", content: "ok" }],
    },
  },
  {
    type: "assistant",
    session_id: SESSION,
    message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "done" }] },
  },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "done",
    num_turns: 2,
    duration_ms: 1000,
    session_id: SESSION,
    usage: { input_tokens: 10, output_tokens: 20 },
  },
];

type EffortData = { phase?: string; effort?: string; model?: string };

describe("effort event at turn start (Claude bridge)", () => {
  let seen: Array<{ runId: string; sessionKey?: string; data: EffortData }>;
  let off: () => void;
  beforeEach(() => {
    seen = [];
    off = onAgentEvent((evt) => {
      if (evt.stream === "effort" && evt.runId.startsWith("run-effort-start")) {
        seen.push({ runId: evt.runId, sessionKey: evt.sessionKey, data: evt.data as EffortData });
      }
    });
  });
  afterEach(() => off());

  it("names the turn's effort before the worker streams anything", async () => {
    let atSend: EffortData[] = [];
    harness.state.lines = TOOL_TURN;
    harness.state.onSend = () => {
      atSend = seen.map((e) => e.data);
    };
    const streamFn = createClaudeCodeStreamFn();
    const stream = await streamFn(
      MODEL as never,
      { systemPrompt: "effort-start test", messages: [{ role: "user", content: "hi" }] } as never,
      {
        __openclawRunId: "run-effort-start-1",
        __openclawSessionKey: "agent:main:tinker:effort-start",
        __openclawThinkLevel: "medium",
        __openclawThinkSource: "thalamus",
      } as never,
    );
    await stream.result();

    expect(atSend).toHaveLength(1);
    expect(atSend[0]).toMatchObject({ phase: "live", effort: "medium", model: "claude-opus-5-5" });
    expect(seen[0]?.sessionKey).toBe("agent:main:tinker:effort-start");
    // The final event still follows, so a changed level corrects the label.
    expect(seen.at(-1)?.data).toMatchObject({ phase: "final", effort: "medium" });
  });

  it("names no level when the turn asked for none", async () => {
    let atSend: EffortData[] = [];
    harness.state.lines = TOOL_TURN;
    harness.state.onSend = () => {
      atSend = seen.map((e) => e.data);
    };
    const streamFn = createClaudeCodeStreamFn();
    const stream = await streamFn(
      MODEL as never,
      { systemPrompt: "effort-start test", messages: [{ role: "user", content: "hi" }] } as never,
      {
        __openclawRunId: "run-effort-start-2",
        __openclawSessionKey: "agent:main:tinker:effort-start-none",
      } as never,
    );
    await stream.result();
    expect(atSend).toHaveLength(1);
    expect(atSend[0]?.effort).toBe("");
  });
});
