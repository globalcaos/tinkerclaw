import { describe, expect, it, vi } from "vitest";

// Drives whole turns through the real stream fn against a fake worker pool (the same harness
// as stream.compact-boundary.test.ts): every line goes out as a stream_line, then send()
// resolves with the result line.
const harness = vi.hoisted(() => {
  type StreamLineListener = (evt: { type: string; line: unknown }) => void;
  const state: { lines: unknown[] } = { lines: [] };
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
      send: async ({ onOpen }: { onOpen: () => void }) => {
        onOpen();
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

/** The info lines of the bridge, on top of its real logger. */
const logged = vi.hoisted(() => ({ info: [] as string[] }));
vi.mock("openclaw/plugin-sdk/runtime-env", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/runtime-env")>(
    "openclaw/plugin-sdk/runtime-env",
  );
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => ({
      ...actual.createSubsystemLogger(subsystem),
      info: (line: string) => logged.info.push(line),
    }),
  };
});

import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { decideChannelReply } from "./channel-reply.js";
import type { CcStreamStdoutLine } from "./protocol.js";
import { createClaudeCodeStreamFn } from "./stream.js";

// FORK 2026-10-02 (channel-reply). The 15:46 turn in a WhatsApp group
// (session agent:main:whatsapp:group:120363000000000001@g.us, runId fd6fbe22): the
// narration the model wrote before each of its 12 tool calls, then `NO_REPLY` after the
// message tool had already sent the GIF. The whole 991-char text went to the group.
const NARRATION = [
  "Reading the gifgrep skill instructions to find a mic-drop GIF the right way.",
  'Searching Tenor/Giphy for "mic drop" GIFs to pick one for the group.',
  "Tenor's demo key returned 403; trying Giphy as the source instead.",
  `No GIF API keys are set, so I'll pull candidate IDs from Giphy's public search page for "mic drop".`,
  "The page downloaded but my pattern missed; looking for any giphy media IDs in the HTML with a looser match.",
  "The Obama mic drop (id `3o7qDSOvfaCO9b3MlO`) is the classic. Checking how the WhatsApp channel ships a GIF, so it arrives animated and not as a still.",
  "Only type stubs matched; looking inside the WhatsApp extension for what it does with a `.gif` or `gifPlayback` on send.",
  "",
  "",
  "Looking at the extracted frame to confirm it really is the Obama mic drop before it goes to the group.",
  'Right clip: Obama, "Obama out", 2.9 s. Loading the message tool so I can send it as an auto-looping GIF.',
  `Sending the mic-drop clip to the "Test Group" group as an auto-looping GIF, with no caption.`,
];
const RECORDED_OFFSETS = [76, 144, 210, 309, 416, 566, 685, 685, 685, 787, 891, 983];
const SESSION = "00000000-0000-4000-8000-000000000003";
const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5-5" };

const asLine = (value: Record<string, unknown>): CcStreamStdoutLine => value as CcStreamStdoutLine;

/** One API call per step: its narration (if any) and the tool it fires, then the tool's result. */
function toolLoopTurn(steps: string[], answer: string): CcStreamStdoutLine[] {
  const lines: CcStreamStdoutLine[] = [
    asLine({ type: "system", subtype: "init", session_id: SESSION, model: MODEL.id }),
  ];
  steps.forEach((narration, i) => {
    const toolId = `toolu_${String(i).padStart(2, "0")}`;
    const content: Array<Record<string, unknown>> = [];
    if (narration) {
      content.push({ type: "text", text: narration });
    }
    content.push({ type: "tool_use", id: toolId, name: "Bash", input: { command: "true" } });
    lines.push(
      asLine({
        type: "assistant",
        session_id: SESSION,
        message: { id: `msg_${i}`, role: "assistant", content },
      }),
      asLine({
        type: "user",
        session_id: SESSION,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolId, content: "ok", is_error: false }],
        },
      }),
    );
  });
  lines.push(
    asLine({
      type: "assistant",
      session_id: SESSION,
      message: { id: "msg_answer", role: "assistant", content: [{ type: "text", text: answer }] },
    }),
    asLine({
      type: "result",
      subtype: "success",
      is_error: false,
      result: answer,
      num_turns: steps.length + 1,
      duration_ms: 73_532,
      session_id: SESSION,
      usage: { input_tokens: 10, output_tokens: 3_957 },
    }),
  );
  return lines;
}

async function runTurn(params: {
  lines: CcStreamStdoutLine[];
  channel: string | undefined;
  sessionKey: string;
}) {
  harness.state.lines = params.lines;
  const streamFn = createClaudeCodeStreamFn();
  const stream = await streamFn(
    MODEL as never,
    { systemPrompt: "channel-reply test", messages: [{ role: "user", content: "hi" }] } as never,
    {
      __openclawRunId: `run-${params.sessionKey}`,
      __openclawSessionKey: params.sessionKey,
      __openclawMessageChannel: params.channel,
    } as never,
  );
  return (await stream.result()) as unknown as {
    content: Array<{ type: string; text?: string }>;
    channelReply?: unknown;
  };
}

const textOf = (message: { content: Array<{ type: string; text?: string }> }) =>
  message.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");

describe("channel reply: the 15:46 mic-drop turn", () => {
  it("stamps a WhatsApp run whose text after the last tool is NO_REPLY as silent, text intact", async () => {
    const message = await runTurn({
      lines: toolLoopTurn(NARRATION, "NO_REPLY"),
      channel: "whatsapp",
      sessionKey: "agent:main:whatsapp:group:120363000000000001@g.us",
    });
    // The transcript keeps what the stream produced, each block in its own paragraph.
    expect(textOf(message)).toBe(`${NARRATION.filter(Boolean).join("\n\n")}\n\nNO_REPLY`);
    expect(textOf(message)).toHaveLength(1011);
    expect(message.channelReply).toStrictEqual({ kind: "silent", textLength: 1011 });
  });

  it("records the same offsets the live turn persisted", () => {
    const text = `${NARRATION.join("")}NO_REPLY`;
    expect(decideChannelReply({ text, toolTextOffsets: RECORDED_OFFSETS })).toStrictEqual({
      verdict: "silent",
      source: "silent-final-segment",
      stamp: { kind: "silent", textLength: 991 },
      narrationChars: 983,
      finalChars: 8,
    });
  });

  it("stamps the final segment when the turn ends in a real answer", async () => {
    // The 16:36 reply in the same group: one narration sentence, one tool, then the joke.
    const narration =
      "Running the draft reply to Alex through the `human-voice` checker and noting what this group is like in its chat-profile notes file.";
    const answer = "Imposible, güey, no tengo boca, lo mío es soltar micrófonos 🎤";
    const message = await runTurn({
      lines: toolLoopTurn([narration], answer),
      channel: "whatsapp",
      sessionKey: "agent:main:whatsapp:group:120363000000000001@g.us",
    });
    expect(textOf(message)).toBe(`${narration}\n\n${answer}`);
    expect(message.channelReply).toStrictEqual({
      kind: "final",
      from: narration.length + 2,
      textLength: narration.length + 2 + answer.length,
    });
  });

  it("gives the channel an answer that opens with an indented line as it was written", async () => {
    const answer = "    const port = 8080;\n    listen(port);\n\nThat is the whole server.";
    const message = await runTurn({
      lines: toolLoopTurn(["Looking at the server file."], answer),
      channel: "whatsapp",
      sessionKey: "agent:main:whatsapp:group:120363000000000001@g.us",
    });
    const stamp = message.channelReply as { kind: string; from: number };
    expect(stamp.kind).toBe("final");
    expect(textOf(message).slice(stamp.from)).toBe(answer);
  });

  it("leaves a webchat (Tinker) run unstamped", async () => {
    const message = await runTurn({
      lines: toolLoopTurn(NARRATION, "NO_REPLY"),
      channel: "webchat",
      sessionKey: "agent:main:tinker:channel-reply",
    });
    expect(textOf(message)).toHaveLength(1011);
    expect(message).not.toHaveProperty("channelReply");
  });

  it("leaves a run with no channel unstamped", async () => {
    const message = await runTurn({
      lines: toolLoopTurn(NARRATION, "NO_REPLY"),
      channel: undefined,
      sessionKey: "agent:main:main",
    });
    expect(message).not.toHaveProperty("channelReply");
  });
});

// FORK 2026-12-24 (silent tail): a webchat turn gets no channel stamp, so nothing said that a turn which wrote a
// sentence, ran tools and then only the silent token holds no result, and the prompt ledger settled it `answered`.
describe("silent tail: the final-text event of a webchat turn", () => {
  const SENTENCE = "Reading the build log to find the step that failed.";
  const FIVE_TOOLS = [SENTENCE, "", "", "", ""];
  const TICKET = "agent:main:tinker:silent-tail";

  /** The same turn as a live CLI sends it: a block's deltas first, then the `assistant` line of that one block. */
  function asLiveDeltas(lines: CcStreamStdoutLine[]): CcStreamStdoutLine[] {
    type Message = { id: string; content: Array<{ type: string; text?: string }> };
    const live: CcStreamStdoutLine[] = [];
    const send = (event: Record<string, unknown>) =>
      live.push(
        asLine({ type: "stream_event", session_id: SESSION, parent_tool_use_id: null, event }),
      );
    for (const line of lines) {
      const { type, message } = line as { type: string; message?: Message };
      if (type !== "assistant" || !message) {
        live.push(line);
        continue;
      }
      const { id, content } = message;
      send({ type: "message_start", message: { id, role: "assistant" } });
      for (const [index, block] of content.entries()) {
        const { text = "" } = block;
        const half = Math.ceil(text.length / 2);
        send({ type: "content_block_start", index, content_block: { type: block.type } });
        for (const part of [text.slice(0, half), text.slice(half)].filter(Boolean)) {
          send({ type: "content_block_delta", index, delta: { type: "text_delta", text: part } });
        }
        live.push(
          asLine({
            type,
            session_id: SESSION,
            message: { id, role: "assistant", content: [block] },
          }),
        );
        send({ type: "content_block_stop", index });
      }
      send({ type: "message_stop" });
    }
    return live;
  }

  /** Runs one turn. -> its message, its final-text events and its `[silent-tail]` log lines */
  async function endOf(
    steps: string[],
    answer: string,
    channel: string | undefined,
    send = (lines: CcStreamStdoutLine[]) => lines,
  ) {
    logged.info.length = 0;
    const events: Array<Record<string, unknown>> = [];
    const off = onAgentEvent((evt) => {
      if (evt.runId === `run-${TICKET}` && evt.data.phase === "final-text") {
        events.push({ sessionKey: evt.sessionKey, ...evt.data });
      }
    });
    try {
      const lines = send(toolLoopTurn(steps, answer));
      const message = await runTurn({ lines, channel, sessionKey: TICKET });
      return { message, events, log: logged.info.filter((l) => l.startsWith("[silent-tail]")) };
    } finally {
      off();
    }
  }

  it.each([{ form: "whole lines" }, { form: "live deltas", send: asLiveDeltas }])(
    "marks a sentence, five tools and then only NO_REPLY, text intact ($form)",
    async ({ send }) => {
      const { message, events, log } = await endOf(FIVE_TOOLS, "NO_REPLY", "webchat", send);
      const text = `${SENTENCE}\n\nNO_REPLY`;
      expect(textOf(message)).toBe(text);
      expect(message).not.toHaveProperty("channelReply");
      expect(events).toEqual([
        {
          sessionKey: TICKET,
          phase: "final-text",
          textLen: text.length,
          tail: text,
          silentAfterTools: true,
          tools: 5,
        },
      ]);
      expect(log).toEqual([
        `[silent-tail] runId=run-${TICKET} tools=5 narration=${SENTENCE.length + 2} sessionKey=${TICKET}`,
      ]);
    },
  );

  it("does not mark a turn that answers after its tools", async () => {
    const { events, log } = await endOf(FIVE_TOOLS, "The lint step failed.", "webchat");
    const text = `${SENTENCE}\n\nThe lint step failed.`;
    expect(events).toEqual([
      { sessionKey: TICKET, phase: "final-text", textLen: text.length, tail: text },
    ]);
    expect(log).toEqual([]);
  });

  it("leaves a chat-channel turn to its own stamp, and a run with no channel alone", async () => {
    for (const channel of ["whatsapp", undefined]) {
      const { message, events, log } = await endOf(FIVE_TOOLS, "NO_REPLY", channel);
      expect(message.channelReply).toEqual(
        channel ? { kind: "silent", textLength: textOf(message).length } : undefined,
      );
      expect(events).toHaveLength(1);
      expect(events[0]).not.toHaveProperty("silentAfterTools");
      expect(log).toEqual([]);
    }
  });
});

describe("decideChannelReply", () => {
  it("keeps the whole text when no tool ran", () => {
    expect(decideChannelReply({ text: "Just an answer.", toolTextOffsets: [] })).toMatchObject({
      verdict: "whole",
      source: "no-tool-calls",
    });
  });

  it("keeps the whole text when nothing was said before the tools", () => {
    const decision = decideChannelReply({ text: "Answer after tools.", toolTextOffsets: [0, 0] });
    expect(decision).toMatchObject({ verdict: "whole", source: "no-narration" });
    expect(decision.stamp).toBeUndefined();
  });

  it("keeps the whole text, tagged, when nothing follows the last tool", () => {
    const text = "Here is the answer. Logging it in the notes file.";
    const decision = decideChannelReply({ text, toolTextOffsets: [20, text.length] });
    expect(decision).toMatchObject({
      verdict: "whole",
      source: "empty-final-segment",
      narrationChars: text.length,
      finalChars: 0,
    });
    expect(decision.stamp).toBeUndefined();
  });

  it("treats only the exact silent token as silent, never an answer that ends with it", () => {
    expect(
      decideChannelReply({ text: "Checking.  NO_REPLY \n", toolTextOffsets: [9] }).verdict,
    ).toBe("silent");
    expect(
      decideChannelReply({ text: "Checking.Done, nothing to add. NO_REPLY", toolTextOffsets: [9] }),
    ).toMatchObject({ verdict: "final", stamp: { kind: "final", from: 9 } });
  });

  it("skips the empty lines after the last tool, not the first line's indentation", () => {
    const text = "Checking.\n \t\n\r\n\tDone";
    expect(decideChannelReply({ text, toolTextOffsets: [9] }).stamp).toMatchObject({
      from: text.indexOf("\tDone"),
    });
  });

  it("ignores offsets outside the text", () => {
    expect(
      decideChannelReply({ text: "Checking.Answer.", toolTextOffsets: [9, 99, -1] }),
    ).toMatchObject({ verdict: "final", stamp: { kind: "final", from: 9, textLength: 16 } });
  });
});
