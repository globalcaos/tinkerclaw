import { describe, expect, it } from "vitest";
import {
  markOtherModelTurns,
  otherModelNote,
  wrapStreamFnMarkOtherModelTurns,
} from "./local-model-history-marks.js";

// Row 1342 of the ORBIS mega-chat, 2026-12-20: an Opus turn stored by the Claude Code bridge as text only.
const opus = {
  role: "assistant",
  provider: "claude-code",
  model: "claude-opus-5-5",
  content: [
    { type: "text", text: "I'm checking whether report-08 has been written. Report-08 exists." },
  ],
};
const qwen = {
  role: "assistant",
  provider: "spark-ollama",
  model: "q",
  content: [{ type: "text", text: "51." }],
};
const opusWithTools = {
  ...opus,
  content: [{ type: "toolCall", id: "1", name: "read", arguments: {} }],
};
const user = { role: "user", content: "hi" };

describe("markOtherModelTurns", () => {
  it("marks another provider's tool-less turn and leaves the rest", () => {
    const out = markOtherModelTurns([user, opus, qwen, opusWithTools], "spark-ollama");
    expect(out[1]).toEqual({
      ...opus,
      content: [{ type: "text", text: otherModelNote("claude-opus-5-5") }, ...opus.content],
    });
    expect(out[0]).toBe(user);
    expect(out[2]).toBe(qwen);
    expect(out[3]).toBe(opusWithTools);
    expect(opus.content).toHaveLength(1); // the transcript's own object is not changed
  });
  it("returns the same array when nothing needs a mark", () => {
    const list = [user, qwen];
    expect(markOtherModelTurns(list, "spark-ollama")).toBe(list);
  });
  it("marks at send time inside the stream wrapper", () => {
    let seen: unknown[] = [];
    const base = ((_m: unknown, ctx: { messages: unknown[] }) => {
      seen = ctx.messages;
      return {} as never;
    }) as never;
    wrapStreamFnMarkOtherModelTurns(base)(
      { provider: "spark-ollama" } as never,
      { messages: [opus] } as never,
      {} as never,
    );
    expect(JSON.stringify(seen)).toContain("Earlier reply written by claude-opus-5-5");
  });
});
