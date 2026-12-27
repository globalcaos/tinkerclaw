import { describe, expect, it } from "vitest";
import { isAnsweredInTranscript } from "./prompt-ledger-replay.js";

const prompt = {
  role: "user",
  idempotencyKey: "k1",
  content: [{ type: "text", text: "Undo my tests" }],
};
const toolCall = {
  role: "assistant",
  content: [{ type: "toolCall", id: "c1", name: "sessions_yield", arguments: {} }],
};
const warning = {
  role: "assistant",
  content: [{ type: "text", text: "⚠️ 🤖 Subagents: `world-textures` failed", isError: true }],
  isError: true,
};

describe("prompt ledger transcript proof", () => {
  it("ignores what the gateway wrote itself, never a later answer or a model quoting it", () => {
    // Stored receipts must stay recognizable after a future change to the live wording.
    const notice = {
      role: "assistant",
      provider: "openclaw",
      model: "gateway-injected",
      stopReason: "stop",
      content: [
        {
          type: "text",
          text: "The computer that runs this chat's local model does not answer. Your prompt is kept and runs by itself on the same model within about two minutes of that computer coming back. It is not sent to another model; to have it answered now, pick one.",
        },
      ],
    };
    const said = { ...notice, provider: "local", model: "example" };
    expect(isAnsweredInTranscript([prompt, notice], "k1")).toBe(false);
    // Written for the next prompt, while the turn of this one was at work.
    const modelSet = { ...notice, content: "Model set to local/example." };
    expect(isAnsweredInTranscript([prompt, modelSet], "k1")).toBe(false);
    expect(isAnsweredInTranscript([prompt, modelSet, { ...said, content: "Finished" }], "k1")).toBe(
      true,
    );
    expect(isAnsweredInTranscript([prompt, said], "k1")).toBe(true);
    const stopped = { ...notice, content: "Half of it", idempotencyKey: "run-1:assistant" };
    expect(isAnsweredInTranscript([prompt, stopped], "k1")).toBe(true);
    const copyOfSent = { ...notice, model: "delivery-mirror", content: "Sent to the channel" };
    expect(isAnsweredInTranscript([prompt, copyOfSent], "k1")).toBe(true);
  });

  it("counts a turn that ended with sessions_yield as answered, even with a warning after it", () => {
    const yielded = {
      role: "toolResult",
      toolName: "sessions_yield",
      content: [{ type: "text", text: "{}" }],
      details: { status: "yielded", message: "Workers are running." },
    };
    expect(isAnsweredInTranscript([prompt, toolCall, yielded, warning], "k1")).toBe(true);
  });

  // 2026-12-22 (bug-log `ledger-borrowed-answer`): two markers in a row, then the user row of the
  // FIRST prompt. attachPromptKeysToUserRows gives that row the second key and lists the first as
  // superseded. The second prompt never ran; on 12-22 16:51 17 such prompts were closed unanswered.
  describe("two keys, one message", () => {
    const answer = { role: "assistant", stopReason: "stop", content: "Done." };
    const firstRow = {
      role: "user",
      idempotencyKey: "k2",
      supersededIdempotencyKeys: ["k1"],
      content: [{ type: "text", text: "[Tue 2026-12-22 15:52 GMT+1] Continue the queue fix" }],
    };

    it("does not answer the second prompt with the first prompt's row", () => {
      const rows = [firstRow, answer];
      expect(isAnsweredInTranscript(rows, "k2", "Check the memory at 38 min")).toBe(false);
      expect(isAnsweredInTranscript(rows, "k1", "Continue the queue fix")).toBe(true);
    });

    it("finds the second prompt's own row further down, so it is not sent twice", () => {
      const secondRow = { role: "user", content: "Check the memory at 38 min" };
      const rows = [firstRow, answer, secondRow, { ...answer, content: "38 min: 4.6 GB." }];
      expect(isAnsweredInTranscript(rows, "k2", "Check the memory at 38 min")).toBe(true);
      expect(isAnsweredInTranscript(rows, "k1", "Continue the queue fix")).toBe(true);
    });

    it("keeps a prompt whose own row has no answer yet open", () => {
      const secondRow = { role: "user", content: "Check the memory at 38 min" };
      expect(
        isAnsweredInTranscript([firstRow, answer, secondRow], "k2", "Check the memory at 38 min"),
      ).toBe(false);
    });

    it("matches whole words, not a longer prompt that starts the same", () => {
      const row = { role: "user", idempotencyKey: "k3", content: "going on with the build" };
      expect(isAnsweredInTranscript([row, answer], "k3", "go")).toBe(false);
      expect(isAnsweredInTranscript([row, answer], "k3", "going on with the build")).toBe(true);
    });
  });

  it("still sees a turn with only tool calls and a warning as unanswered", () => {
    const other = { role: "toolResult", toolName: "exec", content: [{ type: "text", text: "ok" }] };
    expect(isAnsweredInTranscript([prompt, toolCall, other, warning], "k1")).toBe(false);
  });
});
