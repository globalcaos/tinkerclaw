import { describe, expect, it } from "vitest";
import { dropLocalModelThinking } from "./local-model-thinking.ts";

describe("dropLocalModelThinking", () => {
  it("drops a Qwen4 thought and keeps its tool call (ORBIS mega-chat, 2026-12-19 08:04)", () => {
    const rec: Record<string, unknown> = {
      role: "assistant",
      api: "ollama",
      provider: "spark-ollama",
      model: "qwen4-abl-dfs:35b-a3b",
      content: [
        {
          type: "thinking",
          thinking:
            "He asked about the PLC tool (card t-mxu4msxghumu? Wait, that's the card ID… Do a short read, then read the ticket.",
        },
        { type: "tool_use", id: "c1", name: "exec", input: { command: "ls" } },
      ],
    };
    expect(dropLocalModelThinking(rec)).toBe(1);
    expect(rec.content).toEqual([
      { type: "tool_use", id: "c1", name: "exec", input: { command: "ls" } },
    ]);
  });

  it("keeps the text of a local final reply", () => {
    const rec: Record<string, unknown> = {
      role: "assistant",
      api: "ollama",
      content: [
        { type: "thinking", thinking: "Let me answer." },
        { type: "text", text: "**Jarvis:** *Yes, sir.*" },
      ],
    };
    dropLocalModelThinking(rec);
    expect(rec.content).toEqual([{ type: "text", text: "**Jarvis:** *Yes, sir.*" }]);
  });

  it("leaves other models alone (Sol's reasoning summaries)", () => {
    const content = [
      { type: "thinking", thinking: "**Checking the ledger**" },
      { type: "tool_use", id: "c2", name: "read", input: {} },
    ];
    const rec: Record<string, unknown> = {
      role: "assistant",
      api: "openai-codex-responses",
      content,
    };
    expect(dropLocalModelThinking(rec)).toBe(0);
    expect(rec.content).toBe(content);
  });
});
