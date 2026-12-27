import { describe, expect, it } from "vitest";
import { splitAtSpokenLine } from "./spoken-split.js";

describe("splitAtSpokenLine", () => {
  it("folds narration joined before the spoken line (several tool calls)", () => {
    const t =
      "Reading the widget log.\n\nChecking the oven.\n\nQueueing the spoken line.\n\n**Jarvis:** *The oven works.*\n\nBody.";
    const r = splitAtSpokenLine(t, "Jarvis");
    expect(r.lead).toBe(
      "Reading the widget log.\n\nChecking the oven.\n\nQueueing the spoken line.",
    );
    expect(r.answer.startsWith("**Jarvis:** *The oven works.*")).toBe(true);
  });
  it("one narration and the spoken line in one paragraph block of text", () => {
    const r = splitAtSpokenLine("Handing it to the oven worker.\n**Jarvis:** *Done.*", "Jarvis");
    expect(r.lead).toBe("Handing it to the oven worker.");
    expect(r.answer).toBe("**Jarvis:** *Done.*");
  });
  it("leaves an answer that already starts with the spoken line", () => {
    const t = "**Jarvis:** *Hello.*\n\nBody.";
    expect(splitAtSpokenLine(t, "Jarvis")).toEqual({ lead: "", answer: t });
  });
  it("leaves answers with no spoken line (worker chats, no tool call)", () => {
    const t = "Plain answer.\n\nMore.";
    expect(splitAtSpokenLine(t, "Jarvis")).toEqual({ lead: "", answer: t });
  });
  it("ignores a spoken line quoted mid-sentence, in a blockquote or in a code fence", () => {
    for (const t of [
      "The rule says **Jarvis:** *line* goes first.",
      "Example:\n> **Jarvis:** *quoted*",
      "Example:\n```\n**Jarvis:** *in code*\n```",
    ]) {
      expect(splitAtSpokenLine(t, "Jarvis").lead).toBe("");
    }
  });
  it("uses the agent's own name (Goku)", () => {
    expect(splitAtSpokenLine("Looking.\n\n**Goku:** *Hi.*", "Goku").lead).toBe("Looking.");
    expect(splitAtSpokenLine("Looking.\n\n**Jarvis:** *Hi.*", "Goku").lead).toBe("");
  });
  it("keeps a compaction summary above as narration, never loses words", () => {
    const t = "Summary of earlier work.\n\nNow checking.\n\n**Jarvis:** *Fine.*";
    const r = splitAtSpokenLine(t, "Jarvis");
    expect(`${r.lead}\n\n${r.answer}`).toBe(t);
  });
});
