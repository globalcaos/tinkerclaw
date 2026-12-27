import { describe, expect, it } from "vitest";
import {
  calibrationRows,
  confidenceLevel,
  dictationField,
  markHolds,
  overlayHtml,
  placeWords,
  reanchorMarks,
  withBrowserReading,
  type AsrWord,
} from "./dictation-confidence.js";

const w = (word: string, p: number, alts: string[] = [], dis = alts.length > 0): AsrWord => ({
  w: word,
  p,
  dis,
  alts,
});

describe("confidenceLevel", () => {
  it("reads red, orange and sure from the word probability", () => {
    expect(confidenceLevel({ p: 0.2, dis: false }, "en-US")).toBe("low");
    expect(confidenceLevel({ p: 0.6, dis: false }, "ca-ES")).toBe("doubt");
    expect(confidenceLevel({ p: 0.97, dis: false }, "es")).toBe("sure");
  });
  it("keeps a near-certain word white even when a competing beam read it differently", () => {
    expect(confidenceLevel({ p: 0.85, dis: true }, "en")).toBe("doubt");
    expect(confidenceLevel({ p: 0.97, dis: true }, "en")).toBe("sure");
  });
});

describe("placeWords", () => {
  it("finds each word in the formatted take, after its offset, whole words only", () => {
    const text = "Send a pallet to Robin, please.";
    const marks = placeWords(
      text,
      10,
      [
        w("send", 0.99),
        w("a", 0.99),
        w("pallet", 0.7, ["palette"]),
        w("to", 0.98),
        w("Robin,", 0.3, ["Sacha"]),
        w("please.", 0.99),
      ],
      "en",
    );
    expect(marks.map((m) => [m.word, m.start, m.level])).toEqual([
      ["Send", 10, "sure"],
      ["a", 15, "sure"],
      ["pallet", 17, "doubt"],
      ["to", 24, "sure"],
      ["Robin", 27, "low"],
      ["please", 34, "sure"],
    ]);
  });
  it("skips a word the formatting turned into punctuation", () => {
    const marks = placeWords(
      "Hola, què tal",
      0,
      [w("Hola", 0.9), w("coma", 0.9), w("què", 0.3), w("tal", 0.9)],
      "ca",
    );
    expect(marks.map((m) => m.word)).toEqual(["Hola", "què", "tal"]);
  });
});

describe("reanchorMarks", () => {
  const before = "call Robin about the palet";
  const marks = placeWords(
    before,
    0,
    [w("call", 0.99), w("Robin", 0.3), w("about", 0.99), w("the", 0.99), w("palet", 0.4)],
    "en",
  );
  it("moves marks after an edit and keeps marks before it", () => {
    const after = "please call Robin about the palet";
    const out = reanchorMarks(marks, before, after);
    expect(out.find((m) => m.word === "Robin")?.start).toBe(12);
    expect(out.every((m) => markHolds(m, after))).toBe(true);
  });
  it("drops the mark of a word he corrected: it is his now", () => {
    const after = "call Robin about the pallet";
    const out = reanchorMarks(marks, before, after);
    expect(out.map((m) => m.word)).not.toContain("palet");
    expect(out.map((m) => m.word)).toContain("Robin");
  });
  it("drops a mark glued to a typed letter", () => {
    const after = "call Sashas about the palet";
    expect(reanchorMarks(marks, before, after).map((m) => m.word)).not.toContain("Robin");
  });
});

describe("overlayHtml", () => {
  it("colours only unsure words and escapes the rest", () => {
    const text = "a <b> Robin";
    const marks = placeWords(text, 0, [w("a", 0.99), w("Robin", 0.3)], "en");
    expect(overlayHtml(text, marks)).toBe('a &lt;b&gt; <span class="dict-low">Robin</span>');
  });
  it("keeps the last empty line's height", () => {
    expect(overlayHtml("hi\n", [])).toBe("hi\n ");
  });
});

describe("withBrowserReading", () => {
  it("adds Chrome's differing word as the first other reading", () => {
    const out = withBrowserReading(
      [w("call", 0.9), w("Sara", 0.7, ["Sarah"]), w("now", 0.9)],
      "call Robin now",
    );
    expect(out[1]!.alts).toEqual(["Robin", "Sarah"]);
    expect(out[1]!.dis).toBe(true);
    expect(out[0]!.dis).toBe(false);
  });
  it("adds nothing when both heard the same words", () => {
    const out = withBrowserReading([w("Hello", 0.9), w("there.", 0.9)], "hello there");
    expect(out.every((x) => x.alts.length === 0 && !x.dis)).toBe(true);
  });
});

describe("dictationField", () => {
  it("sends only the unsure words, each in its passage", () => {
    const text = "Typed first.\nSend the pallet to Robin tomorrow";
    const marks = placeWords(
      text.slice(13),
      13,
      [
        w("Send", 0.99),
        w("the", 0.99),
        w("pallet", 0.6, ["palette"]),
        w("to", 0.99),
        w("Robin", 0.31, ["Sacha", "Sasa"]),
        w("tomorrow", 0.99),
      ],
      "en",
    );
    const field = dictationField(text, marks, "en-US", "whisper large-v3");
    expect(field?.heard).toBe(6);
    expect(field?.unsure).toEqual([
      {
        w: "pallet",
        c: 60,
        l: "doubt",
        a: ["palette"],
        ctx: "Typed first. Send the ⟦pallet⟧ to Robin tomorrow",
      },
      {
        w: "Robin",
        c: 31,
        l: "low",
        a: ["Sacha", "Sasa"],
        ctx: "Typed first. Send the pallet to ⟦Robin⟧ tomorrow",
      },
    ]);
  });
  it("is null when every word was sure or the box changed under the marks", () => {
    const marks = placeWords("all good", 0, [w("all", 0.99), w("good", 0.99)], "en");
    expect(dictationField("all good", marks, "en", "x")).toBeNull();
    const unsure = placeWords("all good", 0, [w("all", 0.99), w("good", 0.2)], "en");
    expect(dictationField("all fine", unsure, "en", "x")).toBeNull();
  });
});

describe("calibrationRows", () => {
  it("counts a word he corrected before Send as misheard, the others as kept", () => {
    const before = "call Robin about the palet";
    const placed = placeWords(
      before,
      0,
      [
        w("call", 0.99),
        w("Robin", 0.3, ["Sacha"]),
        w("about", 0.99),
        w("the", 0.99),
        w("palet", 0.4),
      ],
      "en",
      7,
    );
    const after = "call Robin about the pallet";
    const rows = calibrationRows(placed, reanchorMarks(placed, before, after), after);
    expect(rows.map((r) => r.kept)).toEqual([true, true, true, true, false]);
    expect(rows[1]).toEqual({ p: 0.3, dis: true, kept: true });
    expect(placed[4]!.id).toBe("7:4");
  });
});
