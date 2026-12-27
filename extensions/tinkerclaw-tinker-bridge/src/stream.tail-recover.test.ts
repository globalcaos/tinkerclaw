import { describe, expect, it, vi } from "vitest";

// FORK 2026-12-22 (bug id half-answer-taken-for-whole). What a turn showed is compared with the CLI's own final text, and
// what is missing is added. In a turn with tools that comparison looked at everything the turn wrote. Whole turns, driven
// through the real stream fn against a fake worker that plays the CLI's lines.
const harness = vi.hoisted(() => {
  type Listener = (evt: { type: string; line: unknown }) => void;
  const state = { lines: [] as unknown[] };
  const makeWorker = () => {
    const listeners = new Set<Listener>();
    return {
      on: (_event: string, listener: Listener) => listeners.add(listener),
      off: (_event: string, listener: Listener) => listeners.delete(listener),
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
const NARRATION =
  "Reading the notes of the last three meetings to see which date the group agreed on.";
const ANSWER =
  "The group agreed on Thursday the 14th, at six in the evening, in the small hall. " +
  "Two people still have to confirm: the one who brings the projector, and the one with the key.";

let step = 0;
/** One call of the CLI: its text in pieces, and the block that ends it. */
function says(pieces: string[], opts: { whole?: boolean } = {}) {
  const id = `msg_${++step}`;
  const event = (ev: Record<string, unknown>) => ({ type: "stream_event", event: ev });
  return [
    event({ type: "message_start", message: { id } }),
    event({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
    ...pieces.map((text) =>
      event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
    ),
    ...(opts.whole === false
      ? []
      : [
          {
            type: "assistant",
            message: { id, role: "assistant", content: [{ type: "text", text: pieces.join("") }] },
          },
        ]),
  ];
}
const uses = (toolId: string) => [
  {
    type: "assistant",
    message: {
      id: `msg_${step}`,
      role: "assistant",
      content: [{ type: "tool_use", id: toolId, name: "Read", input: {} }],
    },
  },
  {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolId, content: "ok", is_error: false }],
    },
  },
];
const ends = (result: string) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 2,
  duration_ms: 10,
  result,
});

async function run(lines: unknown[], channel = "whatsapp") {
  harness.state.lines = lines;
  const stream = await createClaudeCodeStreamFn()(
    MODEL as never,
    { systemPrompt: "tail", messages: [{ role: "user", content: "When do we meet?" }] } as never,
    {
      __openclawRunId: "run-tail",
      __openclawSessionKey: "agent:main:whatsapp:group:120363000000000002@g.us",
      __openclawMessageChannel: channel,
    } as never,
  );
  const message = (await stream.result()) as {
    content: Array<{ type: string; text?: string }>;
    channelReply?: { kind: string; from?: number; textLength: number };
  };
  const text = message.content.map((block) => block.text ?? "").join("");
  const reply = message.channelReply;
  // What a chat channel is sent (channel-reply.ts): the whole text unless the stamp says otherwise.
  const sent =
    reply === undefined ? text : reply.kind === "silent" ? null : text.slice(reply.from ?? 0);
  return { text, sent };
}

describe("the end of an answer that did not stream", () => {
  it("is added when the answer broke off after a tool", async () => {
    const { text, sent } = await run([
      ...says([NARRATION]),
      ...uses("toolu_1"),
      ...says([ANSWER.slice(0, 40), ANSWER.slice(40, 90)], { whole: false }),
      ends(ANSWER),
    ]);
    expect(text).toBe(`${NARRATION}\n\n${ANSWER}`);
    expect(sent).toBe(ANSWER);
  });

  it("is added to its start, not below it, also when the answer is much longer than all before it", async () => {
    const long = `${ANSWER}\n\n${"The notes name the other dates too. ".repeat(12).trim()}`;
    const { text } = await run([
      ...says(["One look at the notes."]),
      ...uses("toolu_1"),
      ...says([long.slice(0, 40)], { whole: false }),
      ends(long),
    ]);
    expect(text).toBe(`One look at the notes.\n\n${long}`);
  });

  it("is the whole answer when only the words before the tool say the same", async () => {
    const narration = `${NARRATION} If they agreed on nothing, the right reply here is NO_REPLY.`;
    const { text, sent } = await run([...says([narration]), ...uses("toolu_1"), ends("NO_REPLY")]);
    expect(text).toBe(`${narration}\n\nNO_REPLY`);
    expect(sent).toBeNull();
  });
});

describe("CONTROL: an answer that is there", () => {
  it("is left alone", async () => {
    const turn = [...says([NARRATION]), ...uses("toolu_1"), ...says([ANSWER]), ends(ANSWER)];
    const { text, sent } = await run(turn);
    expect(text).toBe(`${NARRATION}\n\n${ANSWER}`);
    expect(sent).toBe(ANSWER);
  });

  it("is left alone when the CLI names only its last paragraph", async () => {
    const turn = [
      ...says([NARRATION]),
      ...uses("toolu_1"),
      ...says([`${ANSWER}\n\nSee you there.`]),
    ];
    const { text } = await run([...turn, ends("See you there.")]);
    expect(text).toBe(`${NARRATION}\n\n${ANSWER}\n\nSee you there.`);
  });
});

// FORK 2026-12-22 (bug id repeated-text-dropped). A filter against doubled answers looked at every piece of text: one of 60
// characters or more that repeats the end of what is shown was taken for a second copy, and dropped.
describe("a text that repeats itself", () => {
  const LINE = "| the small hall, Thursday the 14th, six in the evening | free |\n";
  const TABLE = `${LINE}${LINE}| the large hall, the same evening | taken |`;

  it("keeps a line that stands in it twice", async () => {
    const pieces = [LINE, LINE, "| the large hall, the same evening | taken |"];
    const { text } = await run([...says(pieces), ends(TABLE)]);
    expect(text).toBe(TABLE);
  });

  it("keeps all of a ruler that comes in two pieces", async () => {
    const { text } = await run([...says(["=".repeat(60), "=".repeat(60)]), ends("=".repeat(120))]);
    expect(text).toBe("=".repeat(120));
  });

  it("gets its end also when that repeats what stands before it", async () => {
    const { text } = await run([...says([LINE], { whole: false }), ends(TABLE)]);
    expect(text).toBe(TABLE);
  });
});

describe("a message that broke off, and that the CLI then got in one piece", () => {
  const oneFrame = (text: string) => ({
    type: "assistant",
    message: { id: `msg_${++step}`, role: "assistant", content: [{ type: "text", text }] },
  });

  it("is shown once and whole", async () => {
    const { text } = await run([
      ...says([ANSWER.slice(0, 90)], { whole: false }),
      oneFrame(ANSWER),
      ends(ANSWER),
    ]);
    expect(text).toBe(ANSWER);
  });

  it("is shown whole when it goes on in other words the second time", async () => {
    const again = `${ANSWER.slice(0, 70)}and the key is with the neighbor. All have confirmed.`;
    const { text } = await run([
      ...says([ANSWER.slice(0, 90)], { whole: false }),
      oneFrame(again),
      ends(again),
    ]);
    expect(text).toBe(`${ANSWER.slice(0, 90)}\n\n${again}`);
  });

  it("CONTROL: a text that is there is not shown again", async () => {
    const { text } = await run([...says([ANSWER]), oneFrame(ANSWER), ends(ANSWER)]);
    expect(text).toBe(ANSWER);
  });
});

// FORK 2026-12-22 (bug id subagent-line-in-text). The CLI passes on each tool that a sub-agent starts, also while Claude still
// writes. Such a line has a message id of its own, and the text went on as if a new message had begun.
describe("a text during which a sub-agent starts a tool", () => {
  const subagentTool = {
    type: "assistant",
    parent_tool_use_id: "toolu_agent",
    message: {
      id: "msg_of_the_subagent",
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_sub", name: "Read", input: {} }],
    },
  };

  it("is shown once and in one piece, and a channel gets all of it", async () => {
    const [start, block, first, second, whole] = says([ANSWER.slice(0, 90), ANSWER.slice(90)]);
    const lines = [start, block, first, subagentTool, second, whole, ends(ANSWER)];
    const { text, sent } = await run(lines);
    expect(text).toBe(ANSWER);
    expect(sent).toBe(ANSWER);
  });

  it("is shown once also when it is short and the tool comes behind it", async () => {
    const short = "Both helpers are at work.";
    const { text } = await run([...says([short]), subagentTool, ends(short)]);
    expect(text).toBe(short);
  });
});
