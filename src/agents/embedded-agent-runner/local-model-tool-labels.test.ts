import { agentLoop } from "@mariozechner/pi-agent-core";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import { describe, expect, it } from "vitest";
import { extractAssistantVisibleText } from "../embedded-agent-utils.js";
import {
  labelForToolCall,
  labelToolCalls,
  toolCallPurposes,
  wrapStreamFnLocalToolLabels,
} from "./local-model-tool-labels.js";

const CLI = "/home/me/src/tinkerclaw/dist/extensions/tinkerclaw-megachat/cli/openclaw-ticket.mjs";

describe("labelForToolCall", () => {
  it.each([
    ["exec", { command: `node ${CLI} read mxu2tj5j 2` }, "Reading the latest from ticket mxu2tj5j"],
    ["exec", { command: `cd /home/me/src && node ${CLI} list` }, "Listing the open tickets"],
    [
      "exec",
      { command: "node '/home/me/My files/openclaw-ticket.mjs' read mxu2tj5j 2" },
      "Reading the latest from ticket mxu2tj5j",
    ],
    [
      "exec",
      { command: "node '/home/me/My Tools/openclaw-ticket.mjs' read mxu2tj5j 2" },
      "Reading the latest from ticket mxu2tj5j",
    ],
    [
      "exec",
      { command: "cat > /tmp/brief-go.md <<'EOF'\nsecret body\nEOF" },
      "Writing tmp/brief-go.md",
    ],
    [
      "exec",
      { command: `node ${CLI} send mx1 /tmp/b.md --ask "Is it done? Continue."` },
      "Sending ticket mx1 its next order: Is it done?",
    ],
    ["exec", { command: `node ${CLI} need list` }, "Checking the panel of pending decisions"],
    ["exec", { command: `node ${CLI} card step t-1 s1 --going` }, "Updating task card t-1"],
    ["exec", { command: "tail -25 /a/s7-plc/SKILL.md; echo" }, "Reading s7-plc/SKILL.md"],
    ["exec", { command: "node /a/b/pace.mjs --all" }, "Running pace.mjs --all"],
    ["exec", { command: 'jarvis "Good evening, sir."' }, "Saying the spoken line aloud"],
    ["exec", { command: "grep -n foo /a/b/c/d.ts" }, "Running grep -n foo c/d.ts"],
    ["read", { path: "/x/skills/orca/SKILL.md", limit: 4 }, "Reading orca/SKILL.md"],
    ["web_search", { query: "snap7 S7-1500" }, 'Searching the web for "snap7 S7-1500"'],
    ["process", { action: "poll", sessionId: "fast-canyon" }, "Background job: poll fast-canyon"],
    ["sessions_list", {}, "Using sessions list"],
    ["exec", undefined, "Running a command"],
  ])("%s %j", (name, args, label) => {
    expect(labelForToolCall(name, args)).toBe(label);
  });

  it("stays short", () => {
    expect(labelForToolCall("exec", { command: "x".repeat(500) }).length).toBeLessThanOrEqual(110);
  });
});

describe("labelToolCalls", () => {
  it("keeps the model's own sentence for the next call and labels the others", () => {
    const message = {
      content: [
        { type: "text", text: "Is the panel empty?" },
        { type: "toolCall", id: "1", name: "exec", arguments: { command: "ls" } },
        { type: "toolCall", id: "2", name: "read", arguments: { path: "/a/b.md" } },
      ],
    };
    labelToolCalls(message);
    labelToolCalls(message);
    expect(toolCallPurposes(message)).toEqual([
      ["1", "Is the panel empty?"],
      ["2", "Reading a/b.md"],
    ]);
  });
});

describe("in the real agent loop", () => {
  it("titles the call before its tool starts, adds no text, whoever reads result() first", async () => {
    const base = { role: "assistant", api: "ollama", provider: "o", model: "q", usage: {} };
    const replies = [
      {
        ...base,
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "1", name: "read", arguments: { path: "/x/y.md" } }],
      },
      { ...base, stopReason: "stop", content: [{ type: "text", text: "Answer." }] },
    ];
    const labelled = wrapStreamFnLocalToolLabels((() => {
      const stream = createAssistantMessageEventStream();
      const message = replies.shift()!;
      stream.push({ type: "done", reason: message.stopReason, message } as never);
      return stream;
    }) as never);
    const tool = {
      name: "read",
      label: "read",
      description: "",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
    };
    const loop = agentLoop(
      [{ role: "user", content: "hi", timestamp: 0 }] as never,
      { systemPrompt: "", messages: [], tools: [tool] } as never,
      { model: { api: "ollama" }, convertToLlm: (m: unknown) => m } as never,
      undefined,
      // The forensic ledger asks for the result before the loop reads the events.
      (async (...args: Parameters<typeof labelled>) => {
        const stream = await labelled(...args);
        await stream.result();
        return stream;
      }) as never,
    );
    const seen: string[] = [];
    for await (const e of loop) {
      if (e.type === "message_end" && e.message.role === "assistant") {
        seen.push(...toolCallPurposes(e.message).map(([, title]) => title));
        seen.push(`text:${extractAssistantVisibleText(e.message as never)}`);
      }
      if (e.type === "tool_execution_start") {
        seen.push(`tool:${e.toolName}`);
      }
    }
    expect(seen).toEqual(["Reading x/y.md", "text:", "tool:read", "text:Answer."]);
  });
});
