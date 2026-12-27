import { beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-21 (bug-log.md `login-renewal-kills-running-turns`) — the real stream fn against a fake worker that
// plays CLI 2.1.353's own lines (captured with a stand-in server). Before the change every case here ended as one
// `__ERR_ENV__` message after the first send.

const harness = vi.hoisted(() => {
  type Listener = (evt: { type: string; line: unknown }) => void;
  const state = {
    turns: [] as unknown[][],
    frozen: null as unknown[] | null,
    sent: [] as Array<{ userText: string; missedTurns?: unknown }>,
    kills: [] as unknown[],
    login: "acct-1" as string | undefined,
    keys: [] as Array<string | null>,
    onWait: undefined as undefined | (() => void),
    held: 0,
    session: "s",
    alive: true,
    emit: (_line: unknown) => {},
  };
  const worker = () => {
    const listeners = new Set<Listener>();
    const play = (lines: unknown[]) => {
      for (const line of lines) {
        for (const l of listeners) {
          l({ type: "stream_line", line });
        }
      }
      return lines.at(-1);
    };
    state.emit = (line) => {
      play([line]);
    };
    return {
      sessionKey: "tinker-sp-login",
      hasPendingTurn: () => state.frozen !== null,
      resumeTurn: async () => play(state.frozen ?? []),
      get sessionId() {
        return state.session;
      },
      isAlive: () => state.alive,
      holdForLogin: () => {
        state.held += 1;
        return () => {
          state.held -= 1;
        };
      },
      on: (_e: string, l: Listener) => listeners.add(l),
      off: (_e: string, l: Listener) => listeners.delete(l),
      kill: (_s: string, cause: unknown) => state.kills.push(cause),
      steer: () => false,
      unpromptedTurn: () => null,
      send: async (params: { userText: string; onOpen: () => void }) => {
        params.onOpen();
        state.sent.push(params);
        return play(state.turns.shift() ?? []);
      },
    };
  };
  return { state, worker };
});

vi.mock("./worker-pool.js", () => ({
  getPool: () => ({
    getOrCreate: () => harness.worker(),
    takeThinkLevelPending: () => undefined,
    loginOf: () => harness.state.login,
  }),
}));
vi.mock("./login-renewal.js", async (original) => ({
  ...(await original<typeof import("./login-renewal.js")>()),
  waitForRenewedLogin: async () => {
    harness.state.onWait?.();
    return harness.state.keys.shift() ?? null;
  },
}));

import { LOGIN_RENEWED_MESSAGE } from "./login-renewal.js";
import { createClaudeCodeStreamFn } from "./stream.js";

const REVOKED = "Failed to authenticate: OAuth token revoked. Log in again.";
const says = (id: string, text: string, extra = {}) => ({
  type: "assistant",
  message: { id, role: "assistant", content: [{ type: "text", text }] },
  parent_tool_use_id: null,
  ...extra,
});
const refused = [
  says("m1", "I read the file."),
  says("m2", REVOKED, { error: "authentication_failed", api_error: "token_revoked" }),
  {
    type: "result",
    subtype: "success",
    session_id: "s",
    is_error: true,
    num_turns: 119,
    duration_ms: 1000,
    result: REVOKED,
    usage: { output_tokens: 7 },
  },
];
const finished = [
  says("m3", "And the count is four."),
  {
    type: "result",
    subtype: "success",
    session_id: "s",
    is_error: false,
    num_turns: 2,
    duration_ms: 10,
    result: "And the count is four.",
    usage: { output_tokens: 5 },
  },
];

async function run(prompt = "count", signal?: AbortSignal) {
  const stream = await createClaudeCodeStreamFn()(
    { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5-5" } as never,
    { systemPrompt: "t", messages: [{ role: "user", content: prompt }] } as never,
    { __openclawRunId: "run-login", __openclawSessionKey: "agent:main:tinker:x", signal } as never,
  );
  const message = (await stream.result()) as {
    content: Array<{ text?: string }>;
    usage: { output: number };
  };
  return { text: message.content.map((b) => b.text ?? "").join(""), output: message.usage.output };
}

beforeEach(() => {
  Object.assign(harness.state, {
    turns: [],
    frozen: null,
    sent: [],
    kills: [],
    login: "acct-1",
    keys: [],
    onWait: undefined,
    held: 0,
    session: "s",
    alive: true,
  });
});

describe("a login renewal under a running turn", () => {
  it("goes on in the same session and ends as one answer", async () => {
    harness.state.turns = [refused, finished];
    harness.state.keys = ["key-2"];
    const { text, output } = await run();
    expect(harness.state.sent.map((s) => s.userText).at(1)).toBe(LOGIN_RENEWED_MESSAGE);
    expect(harness.state.sent).toHaveLength(2);
    expect(harness.state.sent[1].missedTurns).toBeUndefined();
    expect(text).toContain("I read the file.");
    expect(text).toContain("And the count is four.");
    expect(text).not.toMatch(/__ERR_ENV__|revoked/);
    expect(output).toBe(12);
  });

  it("ends as an honest error when no new key comes, or when the new one is refused too", async () => {
    harness.state.turns = [refused];
    expect((await run()).text).toMatch(
      /^__ERR_ENV__:.*"code":"auth_token_revoked"|^__ERR_ENV__:.*Turn cut/,
    );
    harness.state.turns = [refused, refused];
    harness.state.keys = ["key-2"];
    expect((await run()).text).toMatch(/^__ERR_ENV__:/);
    expect(harness.state.sent).toHaveLength(3);
  });

  it("holds the worker while it waits, and leaves what the CLI says on its own to that turn", async () => {
    harness.state.turns = [refused, finished];
    harness.state.keys = ["key-2"];
    let heldInWait = 0;
    harness.state.onWait = () => {
      heldInWait = harness.state.held;
      harness.state.emit(says("bg", "A background task ended."));
    };
    const { text } = await run();
    expect(heldInWait).toBe(1);
    expect(harness.state.held).toBe(0);
    expect(text).not.toContain("A background task ended.");
    expect(text).toContain("And the count is four.");
  });

  it("does not go on when the CLI died while it waited", async () => {
    harness.state.turns = [refused, finished];
    harness.state.keys = ["key-2"];
    harness.state.onWait = () => {
      harness.state.alive = false;
    };
    expect((await run()).text).toMatch(/^__ERR_ENV__:/);
    expect(harness.state.sent).toHaveLength(1);
  });

  it("does not go on in another session, and stops after three renewals", async () => {
    harness.state.turns = [refused, finished];
    harness.state.keys = ["key-2"];
    harness.state.onWait = () => {
      harness.state.session = "other";
    };
    expect((await run()).text).toMatch(/^__ERR_ENV__:/);
    expect(harness.state.sent).toHaveLength(1);
    Object.assign(harness.state, { sent: [], onWait: undefined });
    harness.state.turns = [refused, refused, refused, refused, refused];
    harness.state.keys = ["a", "b", "c", "d", "e"];
    expect((await run()).text).toMatch(/^__ERR_ENV__:/);
    expect(harness.state.sent).toHaveLength(4);
  });

  it("leaves a worker on a seat's own key alone", async () => {
    harness.state.turns = [refused, finished];
    harness.state.keys = ["key-2"];
    harness.state.login = undefined;
    expect((await run()).text).toMatch(/^__ERR_ENV__:/);
    expect(harness.state.sent).toHaveLength(1);
  });

  it("sends a cut CLI command again, not a prompt", async () => {
    harness.state.turns = [refused, finished];
    harness.state.keys = ["key-2"];
    await run("/compact keep the plan");
    expect(harness.state.sent.map((s) => s.userText)).toEqual([
      "/compact keep the plan",
      "/compact keep the plan",
    ]);
  });

  // FORK 2026-12-22 (bug id prompt-lost-after-replay)
  it("covers a resumed turn and the CLI command that waits behind it, each with its own message", async () => {
    harness.state.frozen = refused;
    harness.state.turns = [finished, refused, finished];
    harness.state.keys = ["key-2", "key-3"];
    const { output } = await run("/compact");
    expect(harness.state.sent.map((s) => s.userText)).toEqual([
      LOGIN_RENEWED_MESSAGE,
      "/compact",
      "/compact",
    ]);
    expect(output).toBe(24);
  });

  it("a Stop during the wait ends the turn as a Stop", async () => {
    const stop = new AbortController();
    harness.state.turns = [refused, finished];
    harness.state.keys = ["key-2"];
    harness.state.onWait = () => stop.abort(new Error("stopped by the user"));
    const { text } = await run("count", stop.signal);
    expect(harness.state.sent).toHaveLength(1);
    expect(harness.state.kills).toHaveLength(1);
    expect(text).toContain("__ERR_ENV__");
    expect(text).not.toContain("auth_token_revoked");
  });
});
