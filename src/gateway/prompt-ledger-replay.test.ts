import { describe, expect, it } from "vitest";
import { isAnsweredInTranscript } from "./prompt-ledger-replay.js";

const prompt = {
  role: "user",
  idempotencyKey: "k1",
  content: [{ type: "text", text: "Undo my tests" }],
};
const toolCall = {
  role: "assistant",
  content: [{ type: "toolCall", id: "c1", name: "sessions_yield", arguments: {} }],
};
const warning = {
  role: "assistant",
  content: [{ type: "text", text: "⚠️ 🤖 Subagents: `world-textures` failed", isError: true }],
  isError: true,
};

describe("prompt ledger transcript proof", () => {
  it("counts a turn that ended with sessions_yield as answered, even with a warning after it", () => {
    const yielded = {
      role: "toolResult",
      toolName: "sessions_yield",
      content: [{ type: "text", text: "{}" }],
      details: { status: "yielded", message: "Workers are running." },
    };
    expect(isAnsweredInTranscript([prompt, toolCall, yielded, warning], "k1")).toBe(true);
  });

  it("still sees a turn with only tool calls and a warning as unanswered", () => {
    const other = { role: "toolResult", toolName: "exec", content: [{ type: "text", text: "ok" }] };
    expect(isAnsweredInTranscript([prompt, toolCall, other, warning], "k1")).toBe(false);
  });
});
