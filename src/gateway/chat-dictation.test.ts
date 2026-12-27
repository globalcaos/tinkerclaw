import { describe, expect, it } from "vitest";
import { renderDictationForAgent, stripDictationNote } from "./chat-dictation.js";
import { stripEnvelopeFromMessage } from "./chat-sanitize.js";

describe("renderDictationForAgent", () => {
  it("is empty without dictation or without unsure words", () => {
    expect(renderDictationForAgent(undefined)).toBe("");
    expect(
      renderDictationForAgent({ lang: "en", engine: "whisper large-v3", heard: 5, unsure: [] }),
    ).toBe("");
  });

  it("lists each unsure word in its passage with its confidence and other readings", () => {
    const note = renderDictationForAgent({
      lang: "ca-ES",
      engine: "whisper large-v3",
      heard: 12,
      unsure: [
        { w: "Robin", c: 31, l: "low", a: ["Sacha", "Sasa"], ctx: "…enviar-ho a ⟦Robin⟧ demà…" },
        { w: "palet", c: 62, l: "doubt", a: [], ctx: "el ⟦palet⟧\nblau" },
      ],
    });
    expect(note).toContain(
      "[Voice dictation, Catalan, whisper large-v3: 2 of 12 dictated words are unsure.",
    );
    expect(note).toContain(
      "- «…enviar-ho a ⟦Robin⟧ demà…» 31% (very unsure); also heard: Sacha | Sasa",
    );
    expect(note).toContain("- «el ⟦palet⟧ blau» 62% (some doubt)");
    expect(note.split("\n")).toHaveLength(3);
  });
});

describe("stripDictationNote", () => {
  const note = renderDictationForAgent({
    lang: "en-US",
    engine: "whisper turbo",
    heard: 9,
    unsure: [{ w: "for", c: 21, l: "low", a: ["four"], ctx: "a table ⟦for⟧ people" }],
  });
  const typed = "Book a table for for people at eight.";
  it("gives back the message as typed", () => {
    expect(stripDictationNote(`${typed}\n\n${note}`)).toBe(typed);
    expect(stripDictationNote(typed)).toBe(typed);
  });
  it("leaves the history row of a dictated prompt as typed", () => {
    const row = { role: "user", content: [{ type: "text", text: `${typed}\n\n${note}` }] };
    expect(stripEnvelopeFromMessage(row)).toEqual({
      role: "user",
      content: [{ type: "text", text: typed }],
    });
  });
  it("keeps the same words in an assistant reply", () => {
    const row = { role: "assistant", content: `${typed}\n\n${note}` };
    expect(stripEnvelopeFromMessage(row)).toBe(row);
  });
});
