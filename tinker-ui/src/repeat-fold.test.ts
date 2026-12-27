import { describe, expect, it } from "vitest";
import {
  drawsNothing,
  foldRepeatedRows,
  foldRepeatUnits,
  repeatRowOf,
  withRepeatBadge,
  type RepeatRow,
} from "./repeat-fold.js";

const agent = (idx: number, text = "📡 Kite ticket turn finished, continue"): RepeatRow => ({
  idx,
  kind: "agent",
  text,
});
const system = (
  idx: number,
  text = "⚙️ Automated message from the system Pear notice",
): RepeatRow => ({
  idx,
  kind: "system",
  text,
});
const other = (idx: number): RepeatRow => ({ idx, kind: "other", text: "" });

describe("foldRepeatedRows", () => {
  it("folds a run of four identical agent rows into the first, ×4", () => {
    const { counts, hidden } = foldRepeatedRows([agent(0), agent(1), agent(2), agent(3)]);
    expect([...counts]).toEqual([[0, 4]]);
    expect([...hidden]).toEqual([1, 2, 3]);
  });

  it("a different row in between breaks the run", () => {
    const { counts, hidden } = foldRepeatedRows([agent(0), other(1), agent(2)]);
    expect(counts.size).toBe(0);
    expect(hidden.size).toBe(0);
  });

  it("never folds owner prompts or assistant replies, even when identical", () => {
    const { counts, hidden } = foldRepeatedRows([other(0), other(1), other(2)]);
    expect(counts.size).toBe(0);
    expect(hidden.size).toBe(0);
  });

  it("never folds rows whose text differs at all, or of different kinds", () => {
    const a = foldRepeatedRows([
      agent(0, "turn finished, continue"),
      agent(1, "turn finished, continue."),
    ]);
    expect(a.counts.size).toBe(0);
    const b = foldRepeatedRows([agent(0, "same words"), system(1, "same words")]);
    expect(b.counts.size).toBe(0);
  });

  it("two runs stay apart", () => {
    const { counts, hidden } = foldRepeatedRows([
      agent(0),
      agent(1),
      other(2),
      system(3),
      system(4),
      system(5),
    ]);
    expect([...counts]).toEqual([
      [0, 2],
      [3, 3],
    ]);
    expect([...hidden]).toEqual([1, 4, 5]);
  });
});

const wake = (idx: number, words = "turn finished, continue") =>
  `<div class="msg user msg-agent" data-msg-idx="${idx}"><span class="msg-agent-badge">📡 Kite</span><p>${words}</p></div>`;
const notice = (idx: number, key: string) =>
  `<div class="msg user msg-system-auto" data-msg-idx="${idx}"><span class="msg-system-auto-badge">⚙️ Automated message from the system</span>` +
  `<div class="msg-system-auto-headline">Pear notice</div><details class="msg-system-auto-detail" data-fold-key="n:${key}"><summary>more</summary><div>body</div></details></div>`;
const answer = `<div class="msg assistant"><p>an answer</p></div>`;
const prompt = `<div class="msg user" data-msg-idx="9"><p>turn finished, continue</p></div>`;

describe("foldRepeatUnits", () => {
  it("keeps the first unit with a ×N badge and draws the others as nothing", () => {
    const units = [0, 1, 2, 3].map((i) => ({ key: `k${i}`, html: wake(i) }));
    const out = foldRepeatUnits(units);
    expect(out.map((u) => u.key)).toEqual(["k0", "k1", "k2", "k3"]);
    expect(out[0].html).toContain('<span class="msg-repeat-count"');
    expect(out[0].html).toContain("×4");
    expect(out[0].html.indexOf("msg-repeat-count")).toBeGreaterThan(
      out[0].html.indexOf("📡 Kite</span>"),
    );
    expect(out.slice(1).map((u) => u.html)).toEqual(["", "", ""]);
  });

  it("units that draw nothing do not break a run; an answer or a prompt does", () => {
    const hidden = `<div class="fractal-boundary" style="display:none" data-msg-idx="5"></div>`;
    const a = foldRepeatUnits([
      { key: "a", html: notice(0, "u0") },
      { key: "b", html: "" },
      { key: "c", html: hidden },
      { key: "d", html: notice(1, "u1") },
    ]);
    expect(a[0].html).toContain("×2");
    expect(a[3].html).toBe("");
    expect(a[2].html).toBe(hidden);

    const b = foldRepeatUnits([
      { key: "a", html: wake(0) },
      { key: "b", html: answer },
      { key: "c", html: wake(1) },
      { key: "d", html: prompt },
      { key: "e", html: wake(2) },
    ]);
    expect(b.map((u) => u.html)).toEqual([wake(0), answer, wake(1), prompt, wake(2)]);
  });

  it("does not fold wake rows whose words differ", () => {
    const units = [
      { key: "a", html: wake(0, "finished: task one") },
      { key: "b", html: wake(1, "finished: task two") },
    ];
    expect(foldRepeatUnits(units)).toBe(units);
  });

  it("classifies by the bubble and ignores fold keys and row indexes", () => {
    expect(repeatRowOf(answer, 0).kind).toBe("other");
    expect(repeatRowOf(prompt, 0).kind).toBe("other");
    expect(repeatRowOf(notice(1, "x"), 0).text).toBe(repeatRowOf(notice(2, "y"), 0).text);
    expect(drawsNothing("  ")).toBe(true);
    expect(drawsNothing(answer)).toBe(false);
    expect(withRepeatBadge(answer, 3)).toBe(answer);
  });
});
