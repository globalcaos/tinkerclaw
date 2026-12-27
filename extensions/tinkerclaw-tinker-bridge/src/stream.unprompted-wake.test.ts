import { beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-10-01 — bug-log [monitor-notify-idle-session-lost]. The run a worker's wake starts
// (unprompted-turn.ts) must TAKE the turn the CLI started on its own and send the CLI nothing: the
// CLI has already answered, and the wake text written to it would make it answer a second time.
// Driven end to end through the real stream fn against a fake worker pool, like
// stream.compact-boundary.test.ts.
//
// CONTROL. Before this change the stream fn sent every prompt, the wake's included: the first and
// third tests fail on `sendCalls`.
//
// FORK 2026-12-22 (bug id quoted-wake-marker). And the other way round: the marker counted wherever it
// stood, so a prompt that only QUOTED one was taken for a wake. It got the "no background answer" line
// and never reached the CLI. Now only the wake row itself counts, alone, in the wrappers the gateway
// puts around a queued prompt.

const harness = vi.hoisted(() => {
  type StreamLineListener = (evt: { type: string; line: unknown }) => void;
  const state = {
    heldId: null as string | null,
    lines: [] as unknown[],
    sendCalls: [] as string[],
    takeCalls: [] as string[],
    steerCalls: [] as string[],
    /** The worker still holds the turn a restart froze (hasPendingTurn). */
    frozen: false,
  };
  const makeWorker = () => {
    const listeners = new Set<StreamLineListener>();
    const play = () => {
      for (const line of state.lines) {
        for (const listener of listeners) {
          listener({ type: "stream_line", line });
        }
      }
      return state.lines.find((line) => (line as { type?: unknown }).type === "result");
    };
    return {
      sessionKey: "tinker-sp-wake",
      sessionId: "s",
      thinkLevel: undefined as string | undefined,
      on: (_event: string, listener: StreamLineListener) => {
        listeners.add(listener);
      },
      off: (_event: string, listener: StreamLineListener) => {
        listeners.delete(listener);
      },
      kill: () => undefined,
      steer: (text: string) => {
        state.steerCalls.push(text);
        return false;
      },
      hasPendingTurn: () => state.frozen,
      resumeTurn: async () => play(),
      unpromptedTurn: () =>
        state.heldId ? { id: state.heldId, finished: true, startedAt: 0 } : null,
      takeUnpromptedTurn: async ({ id }: { id: string }) => {
        state.takeCalls.push(id);
        return play();
      },
      send: async ({ userText, onOpen }: { userText: string; onOpen: () => void }) => {
        onOpen();
        state.sendCalls.push(userText);
        return play();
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
import {
  buildUnpromptedWakeMessage,
  noteUnpromptedTurnAnswered,
  UNPROMPTED_TURN_GONE_TEXT,
} from "./unprompted-turn.js";

const SESSION = "00000000-0000-4000-8000-000000000003";
const INIT = { type: "system", subtype: "init", session_id: SESSION, model: "claude-opus-5-5" };
const ASSISTANT = {
  type: "assistant",
  session_id: SESSION,
  message: { role: "assistant", content: [{ type: "text", text: "WOKE" }] },
};
const RESULT = {
  type: "result",
  subtype: "success",
  session_id: SESSION,
  is_error: false,
  num_turns: 1,
  duration_ms: 1400,
  result: "WOKE",
};
const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5-5" };

async function runTurn(prompt: string, runId = "run-wake"): Promise<string> {
  harness.state.lines = [INIT, ASSISTANT, RESULT];
  const streamFn = createClaudeCodeStreamFn();
  const stream = await streamFn(
    MODEL as never,
    {
      systemPrompt: "unprompted wake test",
      messages: [{ role: "user", content: prompt }],
    } as never,
    { __openclawRunId: runId, __openclawSessionKey: "agent:main:tinker:wake" } as never,
  );
  const message = (await stream.result()) as { content?: Array<{ type: string; text?: string }> };
  return (message.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
}

beforeEach(() => {
  harness.state.heldId = null;
  harness.state.sendCalls = [];
  harness.state.takeCalls = [];
  harness.state.steerCalls = [];
  harness.state.frozen = false;
});

const wakeRow = (id: string, description = "pnpm build") =>
  buildUnpromptedWakeMessage({
    id,
    notices: [{ taskId: "t1", status: "completed", description }],
    liveTasks: [],
  });
const STAMP = "[Tue 2026-12-22 15:00 GMT+1]";
const SENDER = 'Sender (untrusted metadata):\n```json\n{\n  "label": "gateway-client"\n}\n```';

describe("the run a worker's wake starts", () => {
  it("takes the turn the CLI started on its own and sends the CLI nothing", async () => {
    harness.state.heldId = "bgt-k-1";
    const text = await runTurn(
      "⟦AGENT:⏱ Background⟧ Background task: “x” completed. [bg-turn bgt-k-1]",
    );
    expect(harness.state.sendCalls).toEqual([]);
    expect(harness.state.takeCalls).toEqual(["bgt-k-1"]);
    expect(text).toContain("WOKE");
  });

  it("leaves an ordinary prompt alone: it is sent as before", async () => {
    harness.state.heldId = "bgt-k-2";
    await runTurn("hello");
    expect(harness.state.sendCalls).toHaveLength(1);
    expect(harness.state.sendCalls[0]).toContain("hello");
    expect(harness.state.takeCalls).toEqual([]);
  });

  it("says the answer is above only for a turn a prompt joined or a run took", async () => {
    noteUnpromptedTurnAnswered("bgt-gone-3");
    const text = await runTurn("⟦AGENT:⏱ Background⟧ x [bg-turn bgt-gone-3]");
    expect(harness.state.sendCalls).toEqual([]);
    expect(harness.state.takeCalls).toEqual([]);
    expect(text).toContain(UNPROMPTED_TURN_GONE_TEXT);
  });

  // 2026-12-22 (bug-log `bg-wake-lost-as-answered`): after a gateway restart the worker that kept
  // the turn is gone. The old code answered "it is already in the turn above, or the worker that
  // held it stopped", the prompt ledger settled that as answered, and the result was lost unseen.
  // CONTROL: with develop's stream.ts this test fails (the reply is the "turn above" line).
  it("tells the chat in plain words that a result whose worker stopped is lost", async () => {
    const text = await runTurn(
      "⟦AGENT:⏱ Background⟧ Background task: “sea models pass 3” completed. The answer below is the one the worker gave on its own. [bg-turn bgt-mxykdqtf-2bdjby]",
    );
    expect(harness.state.sendCalls).toEqual([]);
    expect(harness.state.takeCalls).toEqual([]);
    expect(text).not.toContain(UNPROMPTED_TURN_GONE_TEXT);
    expect(text).not.toContain("turn above");
    expect(text).toContain("The background result was lost");
    expect(text).toContain("sea models pass 3");
    expect(text).toContain("Ask for it again.");
  });
});

describe("a prompt that only quotes a wake", () => {
  it.each([
    ["a question about a marker", "What does [bg-turn bgt-old-1] mean?"],
    ["a marker at its end", "Explain the syntax [bg-turn bgt-old-1]"],
    ["the pasted row with a question behind it", `${wakeRow("bgt-old-1")} What was that?`],
    ["the pasted row with a question below it", `${wakeRow("bgt-old-1")}\n\nWhat was that?`],
    ["the pasted row with a question above it", `What was that?\n\n${wakeRow("bgt-old-1")}`],
  ])("reaches the CLI: %s", async (_name, prompt) => {
    const text = await runTurn(`${STAMP} ${prompt}`);
    expect(harness.state.sendCalls).toHaveLength(1);
    expect(harness.state.sendCalls[0]).toContain(prompt);
    expect(text).toBe("WOKE");
  });

  it("reaches the CLI also while the quoted turn is still kept, which stays for its own run", async () => {
    harness.state.heldId = "bgt-k-4";
    await runTurn(`${STAMP} What will [bg-turn bgt-k-4] add?`);
    expect(harness.state.sendCalls).toHaveLength(1);
    expect(harness.state.takeCalls).toEqual([]);
  });

  it("reaches the CLI as a later round of the wake's own run", async () => {
    harness.state.heldId = "bgt-k-5";
    await runTurn(wakeRow("bgt-k-5"), "bg-turn-bgt-k-5");
    expect(harness.state.takeCalls).toEqual(["bgt-k-5"]);
    harness.state.heldId = null;
    await runTurn("Thanks. And what does [bg-turn bgt-k-5] mean?", "bg-turn-bgt-k-5");
    expect(harness.state.sendCalls).toHaveLength(1);
  });
});

describe("a wake in the wrappers of the gateway", () => {
  it.each([
    ["with the delivery stamp", (row: string) => `${STAMP} ${row}`],
    [
      "queued behind a running turn, with system events and the sender block in front",
      (row: string) =>
        `System: [2026-12-22 14:59:58] Node connected.\n\n${SENDER}\n\n${STAMP} ${row}`,
    ],
    [
      "alone in a collected batch",
      (row: string) =>
        `[Queued messages while agent was busy]\n\n---\nQueued #1 (from gateway-client)\n${SENDER}\n\n${STAMP} ${row}`,
    ],
    [
      "alone in a collected batch of a chat whose plugin adds a contract in front and behind",
      (row: string) =>
        `<butler_contract area="x">\nRoute the asks.\n</butler_contract>\n\n[Queued messages while agent was busy]\n\n---\nQueued #1\n${STAMP} ${row}\n\n<megachat_front_desk>Hand over first.</megachat_front_desk>`,
    ],
  ])("still takes its turn: %s", async (_name, wrap) => {
    harness.state.heldId = "bgt-k-6";
    const text = await runTurn(wrap(wakeRow("bgt-k-6")), "6f0c1f4e-random");
    expect(harness.state.takeCalls).toEqual(["bgt-k-6"]);
    expect(harness.state.sendCalls).toEqual([]);
    expect(text).toBe("WOKE");
  });

  it("takes its own turn when the name of the task holds another marker", async () => {
    harness.state.heldId = "bgt-k-7";
    const text = await runTurn(wakeRow("bgt-k-7", "echo [bg-turn bgt-dead-1]"));
    expect(harness.state.takeCalls).toEqual(["bgt-k-7"]);
    expect(text).toBe("WOKE");
  });

  it("takes its turn by the run id when an unknown text stands around the row", async () => {
    harness.state.heldId = "bgt-k-8";
    await runTurn(
      `Some new header.\n\n${wakeRow("bgt-k-8")}\n\nSome new footer.`,
      "bg-turn-bgt-k-8",
    );
    expect(harness.state.takeCalls).toEqual(["bgt-k-8"]);
    expect(harness.state.sendCalls).toEqual([]);
  });

  it("is written to no worker that still holds a frozen turn: the run shows that turn", async () => {
    harness.state.frozen = true;
    const text = await runTurn(`${STAMP} ${wakeRow("bgt-gone-9")}`, "bg-turn-bgt-gone-9");
    expect(harness.state.steerCalls).toEqual([]);
    expect(harness.state.sendCalls).toEqual([]);
    expect(text).toBe("WOKE");
  });
});

// FORK 2026-12-22 (bug id queued-wake-behind-a-block). A job that ends in the last seconds of a turn wakes the chat while
// the gateway still closes that run: the wake waits, and then runs with an id of its own and with the plugins' blocks in
// front, as every prompt. It was sent to the CLI, which answered its own answer; the first one stayed with the worker.
describe("a wake that waited, behind a block that a plugin puts in front of every prompt", () => {
  const BLOCK = '<pace level="low">\nKeep the answer short.\n</pace>';
  const TITLE = "[Queued messages while agent was busy]";
  const UNANSWERED =
    "[Queued user message that arrived while the previous turn was still active]\nMove the second belt.";

  it.each([
    ["alone", (row: string) => `${SENDER}\n\n${STAMP} ${row}`],
    [
      "alone in a collected batch",
      (row: string) => `${TITLE}\n\n---\nQueued #1 (from cli)\n${SENDER}\n\n${STAMP} ${row}`,
    ],
  ])("still takes its turn: %s", async (_name, wrap) => {
    harness.state.heldId = "bgt-k-10";
    const text = await runTurn(`${BLOCK}\n\n${wrap(wakeRow("bgt-k-10"))}`, "a-queued-run");
    expect(harness.state.takeCalls).toEqual(["bgt-k-10"]);
    expect(harness.state.sendCalls).toEqual([]);
    expect(text).toBe("WOKE");
  });

  it("goes to the CLI as before when no worker keeps that turn", async () => {
    harness.state.heldId = "bgt-k-12";
    await runTurn(`${BLOCK}\n\n${SENDER}\n\n${STAMP} ${wakeRow("bgt-k-11")}`, "a-queued-run");
    expect(harness.state.sendCalls).toHaveLength(1);
    expect(harness.state.takeCalls).toEqual([]);
  });

  it.each([
    [
      "another prompt of the batch",
      (row: string) =>
        `${TITLE}\n\n---\nQueued #1\n${STAMP} Move the second belt.\n\n---\nQueued #2 (from cli)\n${SENDER}\n\n${STAMP} ${row}`,
    ],
    [
      "the summary of the prompts that found no room in the batch",
      (row: string) =>
        `${TITLE}\n\n[Queue overflow] Dropped 1 message due to cap.\nSummary:\n- Move the second belt.\n\n---\nQueued #1\n${SENDER}\n\n${STAMP} ${row}`,
    ],
    [
      "a prompt that got no answer",
      (row: string) => `${UNANSWERED}\n\n${SENDER}\n\n${STAMP} ${row}`,
    ],
  ])("never swallows %s", async (_name, wrap) => {
    harness.state.heldId = "bgt-k-13";
    await runTurn(`${BLOCK}\n\n${wrap(wakeRow("bgt-k-13"))}`, "a-queued-run");
    expect(harness.state.takeCalls).toEqual([]);
    expect(harness.state.sendCalls).toHaveLength(1);
    expect(harness.state.sendCalls[0]).toContain("Move the second belt.");
  });
});
