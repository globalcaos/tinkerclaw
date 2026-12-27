import { describe, expect, it, vi } from "vitest";

// REGRESSION 2026-11-30 (bug-log.md `model-switch-context-lost`): the stream fn's side. OpenClaw sends the chat's whole
// history, Kimi's turns included; the bridge sends the CLI only the last prompt. The turn must hand the worker the
// turns another provider ran since this bridge's last reply, matched on the provider this bridge runs as. Before the
// fix the worker got no such builder and the resumed Claude session never saw them.
// Same fake-pool harness as stream.turn-context.test.ts; the fake worker builds the block as worker.ts does.
const harness = vi.hoisted(() => {
  type StreamLineListener = (evt: { type: string; line: unknown }) => void;
  const state = { prompts: [] as string[] };
  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    num_turns: 1,
    duration_ms: 10,
    session_id: "00000000-0000-4000-8000-00000000000b",
    usage: { input_tokens: 1, output_tokens: 1 },
  };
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
      send: async (params: {
        userText: string;
        onOpen: () => void;
        missedTurns?: () => string | null;
      }) => {
        params.onOpen();
        const block = params.missedTurns?.() ?? null;
        state.prompts.push(block ? `${block}\n\n${params.userText}` : params.userText);
        for (const listener of [...listeners]) {
          listener({ type: "stream_line", line: result });
        }
        return result;
      },
    };
  };
  return { state, makeWorker };
});

vi.mock("./worker-pool.js", () => ({
  getPool: () => ({
    getOrCreate: () => harness.makeWorker(),
    get: () => undefined,
    takeThinkLevelPending: () => undefined,
  }),
}));

import { createClaudeCodeStreamFn } from "./stream.js";

const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5-5" };
const text = (t: string) => [{ type: "text", text: t }];
const user = (t: string) => ({ role: "user", content: text(t) });
const reply = (provider: string, model: string, t: string) => ({
  role: "assistant",
  provider,
  model,
  api: provider === "claude-code" ? "anthropic-messages" : "openai-completions",
  content: text(t),
});

async function turn(messages: unknown[]): Promise<string> {
  const streamFn = createClaudeCodeStreamFn();
  const stream = await streamFn(
    MODEL as never,
    { systemPrompt: "# Persona: Jarvis", messages } as never,
    {
      __openclawRunId: `run-${harness.state.prompts.length}`,
      __openclawSessionKey: "agent:main:tinker:model-switch",
      __openclawSessionId: "sid-model-switch",
    } as never,
  );
  await stream.result();
  return harness.state.prompts[harness.state.prompts.length - 1];
}

describe("a Claude turn after turns on another model", () => {
  it("reaches the CLI with the other model's turns in front of the prompt", async () => {
    const prompt = await turn([
      user("[Mon 2026-11-30 13:39 GMT+1] Try the first belt"),
      reply("claude-code", "claude-opus-5-5", "Trying a different way in."),
      user("[Mon 2026-11-30 13:50 GMT+1] Flip the bits until it moves"),
      reply("deepinfra", "moonshotai/Kimi-K3", "The first belt moved; committed as dd37fb9."),
      user("[Mon 2026-11-30 14:00 GMT+1] Now the second belt"),
    ]);
    expect(prompt).toContain("Flip the bits until it moves");
    expect(prompt).toContain("REPLY (deepinfra/moonshotai/Kimi-K3):");
    expect(prompt).toContain("committed as dd37fb9");
    expect(prompt).not.toContain("Trying a different way in.");
    expect(prompt.indexOf("dd37fb9")).toBeLessThan(prompt.lastIndexOf("Now the second belt"));
  });

  it("CONTROL: a chat that only ran here sends its prompt alone", async () => {
    const prompt = await turn([
      user("[Mon 2026-11-30 13:39 GMT+1] Try the first belt"),
      reply("claude-code", "claude-opus-5-5", "Trying a different way in."),
      user("[Mon 2026-11-30 14:00 GMT+1] Now the second belt"),
    ]);
    expect(prompt).not.toContain("earlier_conversation");
    expect(prompt).toContain("Now the second belt");
    expect(prompt).not.toContain("Trying a different way in.");
  });
});
