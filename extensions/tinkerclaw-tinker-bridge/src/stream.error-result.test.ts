import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-22 (bug id error-without-text). The CLI ends a turn that ran out of steps, or broke inside, with a result
// line that has no `result` text; the reasons are in `errors`. Such a turn was stored as a normal answer: half a
// sentence, or nothing. Driven through the real stream fn against a fake worker that plays the CLI's lines.
const harness = vi.hoisted(() => {
  type Listener = (evt: { type: string; line: unknown }) => void;
  const state = {
    lines: [] as unknown[],
    onSend: () => {},
    dies: null as Error | null,
    noWorker: null as Error | null,
  };
  const makeWorker = () => {
    const listeners = new Set<Listener>();
    return {
      sessionId: "s",
      on: (_event: string, listener: Listener) => listeners.add(listener),
      off: (_event: string, listener: Listener) => listeners.delete(listener),
      kill: () => undefined,
      send: async ({ onOpen }: { onOpen: () => void }) => {
        onOpen();
        state.onSend();
        for (const line of state.lines) {
          for (const listener of listeners) {
            listener({ type: "stream_line", line });
          }
        }
        if (state.dies) {
          throw state.dies;
        }
        return state.lines.at(-1);
      },
    };
  };
  return { state, makeWorker };
});

vi.mock("./worker-pool.js", () => ({
  getPool: () => ({
    getOrCreate: () => {
      if (harness.state.noWorker) {
        throw harness.state.noWorker;
      }
      return harness.makeWorker();
    },
    takeThinkLevelPending: () => undefined,
  }),
}));

import { createClaudeCodeStreamFn } from "./stream.js";

const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5-5" };
const says = (text: string) => ({
  type: "assistant",
  message: {
    id: "m1",
    role: "assistant",
    content: [
      { type: "thinking", thinking: "The log first." },
      { type: "text", text },
    ],
  },
});
const failsWith = (subtype: string, over: Record<string, unknown> = {}) => ({
  type: "result",
  subtype,
  session_id: "s",
  is_error: true,
  num_turns: 40,
  duration_ms: 10,
  usage: { input_tokens: 3, output_tokens: 7 },
  ...over,
});

async function run(
  lines: unknown[],
  prompt = "Why did the build fail?",
  signal?: AbortSignal,
  chat: { channel?: string; key?: string } = {},
) {
  harness.state.lines = lines;
  const stream = await createClaudeCodeStreamFn()(
    MODEL as never,
    { systemPrompt: "errors", messages: [{ role: "user", content: prompt }] } as never,
    {
      __openclawRunId: "run-error",
      __openclawSessionKey: chat.key ?? "agent:main:tinker:e",
      __openclawMessageChannel: chat.channel ?? "webchat",
      signal,
    } as never,
  );
  /** All that went out on the way: a channel with block streaming sends this. */
  const streamed: string[] = [];
  for await (const evt of stream) {
    const { delta, content } = evt as { delta?: string; content?: string };
    streamed.push(delta ?? content ?? "");
  }
  const message = (await stream.result()) as {
    content: Array<{ type: string; text?: string; thinking?: string }>;
    usage: { output: number };
  };
  const text = message.content.map((block) => block.text ?? "").join("");
  const at = text.indexOf("__ERR_ENV__:");
  return {
    message,
    text,
    streamed: streamed.join("|"),
    shown: at < 0 ? text : text.slice(0, at),
    card: at < 0 ? null : (JSON.parse(text.slice(at + 12)) as { raw?: string; headline: string }),
  };
}

beforeEach(() => {
  harness.state.lines = [];
  harness.state.onSend = () => {};
  harness.state.dies = null;
  harness.state.noWorker = null;
});

describe("a turn the CLI ends in error, with no text in its result", () => {
  it("keeps what it wrote and says why it ended", async () => {
    const errors = ["Reached maximum number of turns (40)"];
    const { shown, card, message } = await run([
      says("I look at the log."),
      failsWith("error_max_turns", { errors }),
    ]);
    expect(shown).toBe("I look at the log.");
    expect(card?.raw).toBe("Reached maximum number of turns (40)");
    expect(message.content[0]).toMatchObject({ type: "thinking", thinking: "The log first." });
    expect(message.usage.output).toBe(7);
  });

  it("is no empty answer when it wrote nothing and gave no reason", async () => {
    const { shown, card } = await run([failsWith("error_during_execution")]);
    expect(shown).toBe("");
    expect(card?.raw).toBe("error_during_execution");
  });

  it("is a Stop when a Stop ended it, whatever the CLI calls it", async () => {
    const stop = new AbortController();
    harness.state.onSend = () => stop.abort(new Error("Reply operation aborted by user"));
    const lines = [says("I look at the"), failsWith("error_during_execution", { errors: ["x"] })];
    const { shown, card } = await run(lines, undefined, stop.signal);
    expect(shown).toBe("I look at the");
    expect(card?.headline).toBe("Stopped.");
  });

  it("CONTROL: an error with a text is the card alone, in the place of the same words as prose", async () => {
    const refusedByApi = "API Error: 400 The request was not valid.";
    const { shown, card } = await run([
      says(refusedByApi),
      failsWith("success", { result: refusedByApi }),
    ]);
    expect(shown).toBe("");
    expect(card?.raw).toBe(refusedByApi);
  });

  it("CONTROL: /compact keeps its own line", async () => {
    const { shown, card } = await run([failsWith("error_during_execution")], "/compact");
    expect(shown).toBe("⚙️ /compact failed in the Claude CLI, which returned no detail.");
    expect(card).toBeNull();
  });
});

// FORK 2026-12-22 (bug id error-card-on-a-channel): WhatsApp, Telegram and the like draw no card, so its JSON was the message.
describe("a failed turn of a chat on a channel", () => {
  const PHONE = { channel: "whatsapp", key: "agent:main:whatsapp:direct:+15550001111" };
  const PART = "Two of the three invoices are sent.";
  const API = "API Error: 500 Internal server error";
  const WAYS: Array<[string, string, () => unknown[]]> = [
    ["an error without a text", `${PART}\n\n`, () => [says(PART), failsWith("error_max_turns")]],
    ["an error with a text", "", () => [says(API), failsWith("success", { result: API })]],
    [
      "a process that dies",
      `${PART}\n\n`,
      () => {
        harness.state.dies = new Error("claude exited with code 1");
        return [says(PART)];
      },
    ],
    [
      "no worker at all",
      "",
      () => {
        harness.state.noWorker = new Error("spawn EAGAIN");
        return [];
      },
    ],
  ];

  it.each(WAYS)("says in words what happened: %s", async (_what, before, fails) => {
    const { message, text, streamed } = await run(fails(), undefined, undefined, PHONE);
    const { outcome } = message as { outcome?: { source: string; headline: string } };
    expect(outcome?.source).toBe("envelope"); // by it recovery and the page know that it failed (src/fork/turn-outcome.ts)
    expect(text.startsWith(`${before}⚠️ ${outcome?.headline}\n`)).toBe(true);
    expect(text).not.toMatch(/__ERR_ENV__|countdown|"kind"/);
    expect(streamed).not.toContain("__ERR_ENV__");
  });

  /** The chats whose run the bridge itself says is over. */
  async function endsOf(turns: () => Promise<unknown>): Promise<string[]> {
    const ends: string[] = [];
    const off = onAgentEvent((evt) => {
      if (evt.stream === "lifecycle" && evt.data.phase === "end") {
        ends.push(String(evt.sessionKey));
      }
    });
    try {
      await turns();
    } finally {
      off();
    }
    return ends;
  }

  // The first end closes the live chat (src/gateway/server-chat.ts). The bridge's own comes before the runner has read the last
  // message: on the open page a turn that went on after a restart ended with neither the words nor their outcome.
  it.each(WAYS.slice(0, 3))(
    "leaves the end of its run to the runner, which has read the words: %s",
    async (_what, _before, fails) => {
      expect(await endsOf(() => run(fails(), undefined, undefined, PHONE))).toEqual([]);
      const web = await endsOf(() => run(fails())); // CONTROL: the web page
      expect(web).toEqual(["agent:main:tinker:e"]);
    },
  );

  // The runner does not wait for the process of a turn that was stopped or ran out of time: it has left, and sends no end. With
  // none from here the open page showed the chat at work for half an hour, and prompts that waited for its turn were not sent.
  it.each([WAYS[0], WAYS[2]])(
    "ends its run itself when it was stopped: %s",
    async (_what, _before, fails) => {
      const stop = new AbortController();
      harness.state.onSend = () => stop.abort(new Error("Reply operation aborted by user"));
      expect(await endsOf(() => run(fails(), undefined, stop.signal, PHONE))).toEqual([PHONE.key]);
    },
  );

  it.each(WAYS)(
    "CONTROL: the web page and a sub-agent keep the card: %s",
    async (_what, _before, fails) => {
      for (const chat of [{}, { ...PHONE, key: "agent:main:subagent:1" }]) {
        const { card } = await run(fails(), undefined, undefined, chat);
        expect(card?.headline).toBeTruthy();
      }
    },
  );
});

// FORK 2026-12-23 (bug id pipe-turn-cut-at-the-signal): a gateway that is on its way out stores every other end as cut.
describe("the end of a run that the bridge reports", () => {
  const SAID = "The log is full.";
  const answer = failsWith("success", { is_error: false, result: SAID });

  it.each<[string, { lines: unknown[]; dies?: Error; answered?: true }]>([
    ["says so when the run has answered", { lines: [says(SAID), answer], answered: true }],
    ["does not when the turn failed", { lines: [says(SAID), failsWith("error_max_turns")] }],
    ["does not when the process died", { lines: [says(SAID)], dies: new Error("exited") }],
    [
      "does not when there is no text",
      { lines: [failsWith("success", { is_error: false, result: "" })] },
    ],
  ])("%s", async (_name, { lines, dies, answered }) => {
    harness.state.dies = dies ?? null;
    const ends: unknown[] = [];
    const off = onAgentEvent((evt) => {
      if (evt.runId === "run-error" && evt.stream === "lifecycle" && evt.data.phase === "end") {
        ends.push(evt.data.answered);
      }
    });
    try {
      await run(lines);
    } finally {
      off();
    }
    expect(ends).toEqual([answered]);
  });
});

// FORK 2026-12-22 (bug id error-card-graded-as-answer): Thalamus grades a run by the reply the bridge reports
// (final-text-event.ts). A run with a reply counts as a success of its model, so an error card is none.
describe("the reply that is reported for grading", () => {
  const HALF = "The build failed because of";
  const EXITED = new Error("claude exited with code 1");

  async function reported(lines: unknown[], signal?: AbortSignal): Promise<string[]> {
    const replies: string[] = [];
    const off = onAgentEvent((evt) => {
      if (evt.runId === "run-error" && evt.data.phase === "final-text") {
        replies.push(String(evt.data.tail));
      }
    });
    try {
      await run(lines, undefined, signal);
    } finally {
      off();
    }
    return replies;
  }

  it("is none when the process dies before Claude wrote a word", async () => {
    harness.state.dies = EXITED;
    expect(await reported([])).toEqual([]);
  });

  it("is none when the process dies in the middle of the answer", async () => {
    harness.state.dies = EXITED;
    expect(await reported([says(HALF)])).toEqual([]);
  });

  it.each([
    ["with a text", { subtype: "success", result: "API Error: 400 The request was not valid." }],
    ["without a text", { errors: ["Reached maximum number of turns (40)"] }],
  ])("is none when the turn ends in an error %s", async (_name, over) => {
    expect(await reported([says(HALF), failsWith("error_max_turns", over)])).toEqual([]);
  });

  it("is what Claude wrote until then when somebody stops the turn", async () => {
    const stop = new AbortController();
    harness.state.onSend = () => stop.abort(new Error("Reply operation aborted by user"));
    harness.state.dies = new Error("claude exited (SIGTERM)");
    expect(await reported([says(HALF)], stop.signal)).toEqual([HALF]);
  });

  it("CONTROL: is the answer of a turn that went well", async () => {
    const answer = "The build failed because of a missing file.";
    const result = { type: "result", subtype: "success", is_error: false, result: answer };
    expect(await reported([says(answer), result])).toEqual([answer]);
  });
});
