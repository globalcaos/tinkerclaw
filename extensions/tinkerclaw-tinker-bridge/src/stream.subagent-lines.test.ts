import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { describe, expect, it, vi } from "vitest";

// FORK 2026-12-22: a subagent that the CLI runs inside a tool call prints on the same stdout, marked with
// `parent_tool_use_id`. Whole turns through the real stream fn, with the fake pool of stream.channel-reply.test.ts.
const harness = vi.hoisted(() => {
  type StreamLineListener = (evt: { type: string; line: unknown }) => void;
  const state: { lines: unknown[] } = { lines: [] };
  const makeWorker = () => {
    const listeners = new Set<StreamLineListener>();
    return {
      on: (_event: string, listener: StreamLineListener) => listeners.add(listener),
      off: (_event: string, listener: StreamLineListener) => listeners.delete(listener),
      kill: () => undefined,
      send: async ({ onOpen }: { onOpen: () => void }) => {
        onOpen();
        for (const line of state.lines) {
          for (const listener of listeners) {
            listener({ type: "stream_line", line });
          }
        }
        return state.lines.at(-1);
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

const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5-5" };
const AGENT_CALL = "toolu_agent";

const text = (value: string) => ({ type: "text", text: value });
const thinking = (value: string) => ({ type: "thinking", thinking: value, signature: "sig" });
const tool = (id: string, name: string) => ({ type: "tool_use", id, name, input: {} });
/** One frame, as the CLI prints it: a message of the turn itself, or of the subagent of `parent`. */
const says = (id: string, block: object, parent: string | null = null) => ({
  type: "assistant",
  parent_tool_use_id: parent,
  message: { id, role: "assistant", content: [block] },
});
const toolDone = (id: string, parent: string | null = null) => ({
  type: "user",
  parent_tool_use_id: parent,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
});
const event = (inner: object, parent: string | null = null) => ({
  type: "stream_event",
  parent_tool_use_id: parent,
  event: inner,
});
const delta = (value: string, parent: string | null = null) =>
  event(
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } },
    parent,
  );

/** Runs one turn on a chat channel; answers its message and its tool rows: call id and title. */
async function turn(name: string, lines: object[], answer: string) {
  harness.state.lines = [
    ...lines,
    { type: "result", subtype: "success", is_error: false, result: answer, num_turns: 2 },
  ];
  const runId = `run-subagent-${name}`;
  const rows: [string, string | undefined][] = [];
  const off = onAgentEvent((evt) => {
    const data = evt.data as { phase?: string; toolCallId: string; purpose?: string };
    if (evt.runId === runId && evt.stream === "tool" && data.phase === "start") {
      rows.push([data.toolCallId, data.purpose]);
    }
  });
  try {
    const stream = await createClaudeCodeStreamFn()(
      MODEL as never,
      { systemPrompt: "subagent test", messages: [{ role: "user", content: "hi" }] } as never,
      {
        __openclawRunId: runId,
        __openclawSessionKey: `agent:main:whatsapp:direct:${name}`,
        __openclawMessageChannel: "whatsapp",
      } as never,
    );
    const message = (await stream.result()) as unknown as {
      content: { type: string; text?: string; thinking?: string }[];
      channelReply?: { kind: string };
    };
    const of = (type: "text" | "thinking") =>
      message.content.map((block) => (block.type === type ? block[type] : "")).join("");
    return { text: of("text"), thinking: of("thinking"), reply: message.channelReply?.kind, rows };
  } finally {
    off();
  }
}

/** The turn asks a subagent, which looks at one file and reports; `streamed` adds the pieces of its text before it. */
const subagentWork = (streamed: boolean) => [
  ...(streamed
    ? [
        event({ type: "message_start", message: { id: "sub_1" } }, AGENT_CALL),
        delta("Reading the notes", AGENT_CALL),
        delta(" file.", AGENT_CALL),
      ]
    : []),
  says("sub_1", thinking("the subagent thinks"), AGENT_CALL),
  says("sub_1", text("Reading the notes file."), AGENT_CALL),
  says("sub_1", tool("toolu_read", "Read"), AGENT_CALL),
  toolDone("toolu_read", AGENT_CALL),
  says("sub_2", text("The notes say nothing new."), AGENT_CALL),
];

describe("the lines of a subagent", () => {
  it.each([false, true])(
    "do not turn a silent channel reply into a message (streamed: %s)",
    async (streamed) => {
      const result = await turn(
        `silent-${streamed}`,
        [
          says("msg_1", text("Asking a helper to check the notes.")),
          says("msg_1", tool(AGENT_CALL, "Agent")),
          ...subagentWork(streamed),
          toolDone(AGENT_CALL),
          says("msg_2", text("NO_REPLY")),
        ],
        "NO_REPLY",
      );
      expect(result.reply).toBe("silent");
      expect(result.text).toBe("Asking a helper to check the notes.\n\nNO_REPLY");
      expect(result.thinking).toBe("");
    },
  );

  it("show its tool calls, each titled with its own words", async () => {
    const { rows } = await turn(
      "rows",
      [
        says("msg_1", text("Asking a helper to check the notes.")),
        says("msg_1", tool(AGENT_CALL, "Agent")),
        ...subagentWork(false),
        says("sub_1", tool("toolu_read", "Read"), AGENT_CALL), // the frame comes again
        toolDone(AGENT_CALL),
        says("msg_2", text("Nothing new in the notes.")),
      ],
      "Nothing new in the notes.",
    );
    expect(rows).toEqual([
      [AGENT_CALL, "Asking a helper to check the notes."],
      ["toolu_read", "Reading the notes file."],
    ]);
  });

  it("leave the turn's own text whole when they come in between", async () => {
    const { text: answer, rows } = await turn(
      "between",
      [
        event({ type: "message_start", message: { id: "msg_1" } }),
        delta("Counting the "),
        event({ type: "message_start", message: { id: "sub_1" } }, AGENT_CALL),
        delta("Reading.", AGENT_CALL),
        says("sub_1", text("Reading."), AGENT_CALL),
        says("sub_1", tool("toolu_read", "Read"), AGENT_CALL),
        delta("open items."),
        says("msg_1", text("Counting the open items.")),
        says("msg_1", tool("toolu_count", "Bash")),
        toolDone("toolu_count"),
        says("msg_2", text("Four are open.")),
      ],
      "Four are open.",
    );
    expect(answer).toBe("Counting the open items.\n\nFour are open.");
    expect(rows).toEqual([
      ["toolu_read", "Reading."],
      ["toolu_count", "Counting the open items."],
    ]);
  });

  it("do not cut the answer when a call of theirs comes after it", async () => {
    const lines = [
      says("msg_1", text("Asking a helper in the background.")),
      says("msg_1", tool(AGENT_CALL, "Agent")),
      toolDone(AGENT_CALL),
      says("msg_2", text("It is on its way.")),
      says("sub_1", tool("toolu_late", "Read"), AGENT_CALL),
    ];
    const { reply, rows } = await turn("late", lines, "It is on its way.");
    expect(rows.map(([id]) => id)).toEqual([AGENT_CALL, "toolu_late"]);
    expect(reply).toBe("final"); // the answer alone, without the sentence before the call
  });
});
