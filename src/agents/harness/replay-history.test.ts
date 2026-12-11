// FORK 2026-12-08 (offload v2 review): which transcript rows a harness with its own thread replays.
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { describe, expect, it } from "vitest";
import { HEARTBEAT_TRANSCRIPT_PROMPT } from "../../auto-reply/heartbeat.js";
import { OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE } from "../internal-runtime-context.js";
import { HARNESS_REPLAY_RESERVE_TOKENS, selectHarnessReplayHistory } from "./replay-history.js";

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function assistant(text: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "claude-code",
    model: "claude-opus-5-5",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 2,
  } as AgentMessage;
}

function textOf(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content)
    ? content.map((part) => (part as { text?: string }).text ?? "").join("")
    : String(content ?? "");
}

describe("selectHarnessReplayHistory", () => {
  it("leaves out heartbeat pairs and runtime-context messages, as the embedded runner does", () => {
    const messages = [
      user("real question"),
      assistant("real answer"),
      user(HEARTBEAT_TRANSCRIPT_PROMPT),
      assistant("HEARTBEAT_OK"),
      {
        role: "custom",
        customType: OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
        content: "runtime noise",
        display: false,
        timestamp: 3,
      } as unknown as AgentMessage,
      user("second question"),
    ];

    const selected = selectHarnessReplayHistory({ messages });

    expect(selected.messages.map(textOf)).toEqual([
      "real question",
      "real answer",
      "second question",
    ]);
    expect(selected.droppedForBudget).toBe(0);
  });

  it("keeps everything that fits the context window less the compaction reserve", () => {
    const messages = [user("a"), assistant("b"), user("c"), assistant("d")];
    expect(selectHarnessReplayHistory({ messages }).messages).toEqual(messages);
  });

  it("keeps the newest whole user turns that fit, and opens on a user message", () => {
    const messages: AgentMessage[] = [];
    for (let i = 0; i < 5; i += 1) {
      messages.push(user(`question ${i} ${"x".repeat(4_000)}`), assistant(`answer ${i}`));
    }

    const selected = selectHarnessReplayHistory({
      messages,
      contextTokenBudget: HARNESS_REPLAY_RESERVE_TOKENS + 4_000,
      fixedTokens: 1_000,
    });

    expect(selected.messages[0]?.role).toBe("user");
    expect(selected.messages.map(textOf).at(-1)).toBe("answer 4");
    expect(selected.messages.length).toBeLessThan(messages.length);
    expect(selected.droppedForBudget).toBe(messages.length - selected.messages.length);
  });

  it("replays nothing when the fixed part of the turn already fills the window", () => {
    const selected = selectHarnessReplayHistory({
      messages: [user("a"), assistant("b")],
      contextTokenBudget: HARNESS_REPLAY_RESERVE_TOKENS + 100,
      fixedTokens: 200,
    });
    expect(selected).toEqual({ messages: [], droppedForBudget: 2 });
  });
});
