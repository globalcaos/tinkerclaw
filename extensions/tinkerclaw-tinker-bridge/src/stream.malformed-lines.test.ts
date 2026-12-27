import os from "node:os";
import { describe, expect, it, vi } from "vitest";

// FORK 2026-12-22: a stdout line is read inside the pipe's `data` handler, by the worker and by the turn's stream
// listener. A throw there is an uncaught exception, which ends the gateway and every chat with it. These lines go the
// whole way, as bytes: worker.onStdoutChunk -> parseStreamJsonLine -> "stream_line" -> the real stream function.
const harness = vi.hoisted(() => ({ worker: null as unknown }));

vi.mock("./worker-pool.js", () => ({
  getPool: () => ({
    getOrCreate: () => harness.worker,
    takeThinkLevelPending: () => undefined,
  }),
}));

import { createClaudeCodeStreamFn } from "./stream.js";
import { ClaudeCodeWorker } from "./worker.js";

const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5-5" };
const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: "kept",
  num_turns: 1,
  session_id: "00000000-0000-4000-8000-000000000062",
};
const say = (id: string, content: unknown) => ({
  type: "assistant",
  message: { id, role: "assistant", content },
});

/** Runs one turn whose stdout is `lines`; answers the text of the reply and what the `data` handler threw. */
async function turn(lines: unknown[]): Promise<{ text: string; thrown: string[] }> {
  const worker = new ClaudeCodeWorker({ sessionKey: "tinker-sp-malformed", cwd: os.tmpdir() });
  const stdout = worker as unknown as { onStdoutChunk(chunk: string): void };
  const thrown: string[] = [];
  worker.send = async () => {
    for (const line of [...lines, RESULT]) {
      try {
        stdout.onStdoutChunk(`${JSON.stringify(line)}\n`);
      } catch (err) {
        thrown.push(`${JSON.stringify(line)}: ${String(err)}`);
      }
    }
    return RESULT as Awaited<ReturnType<typeof worker.send>>;
  };
  harness.worker = worker;
  const stream = await createClaudeCodeStreamFn()(
    MODEL as never,
    { systemPrompt: "malformed lines test", messages: [{ role: "user", content: "hi" }] } as never,
    {
      __openclawRunId: "run-malformed",
      __openclawSessionKey: "agent:main:tinker:malformed",
    } as never,
  );
  const reply = (await stream.result()) as { content: { type: string; text?: string }[] };
  const text = reply.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  return { text, thrown };
}

const BLOCKS: unknown[] = [
  null,
  5,
  true,
  "text",
  [],
  {},
  { type: null },
  { type: { toString: 1 } },
  { type: "text", text: null },
  { type: "thinking", thinking: 5 },
  { type: "tool_use", id: "toolu_1", name: null, input: null },
  { type: "tool_result", tool_use_id: "toolu_1", content: [null, 5] },
  { type: "tool_result", tool_use_id: "toolu_1", content: {} },
];
const CONTENTS: unknown[] = [null, 5, true, {}, { length: 2 }, [], [[null]]];
const LINES: unknown[] = [
  null,
  5,
  "text",
  [],
  {},
  { type: null },
  { type: { toString: 1 } },
  { type: "stream_event", event: 5 },
  { type: "stream_event", event: { type: "content_block_delta", delta: 5 } },
  { type: "system", subtype: null },
];

describe("a stdout line of the wrong shape", () => {
  it.each(["assistant", "user"])(
    "in the content blocks of a message with role %s, throws nowhere and loses nothing beside it",
    async (role) => {
      const line = (content: unknown) => ({ type: role, message: { role, content } });
      const { text, thrown } = await turn([
        ...BLOCKS.map((block) => line([block])),
        ...CONTENTS.map(line),
        ...[null, 5, "text", []].map((message) => ({ type: role, message })),
        say("msg_kept", [null, { type: "text", text: "kept" }, 5]),
      ]);
      expect(thrown).toEqual([]);
      expect(text).toBe("kept");
    },
  );

  it("with a plain string as the assistant's content, is that text", async () => {
    const { text, thrown } = await turn([say("msg_kept", "kept")]);
    expect(thrown).toEqual([]);
    expect(text).toBe("kept");
  });

  it("as a whole, throws nowhere", async () => {
    const { text, thrown } = await turn([
      ...LINES,
      say("msg_kept", [{ type: "text", text: "kept" }]),
    ]);
    expect(thrown).toEqual([]);
    expect(text).toBe("kept");
  });
});
