import { describe, expect, it } from "vitest";
import { foldOvertakenLongjobs, longjobStatusTitle, longjobTaskKey } from "./longjob-fold.js";

const fail = (idx: number, job = "Bake widgets") => ({
  idx,
  headline: `❌ ${job} — exit 75 after 1s`,
});
const ok = (idx: number, job = "Bake widgets") => ({
  idx,
  headline: `✅ ${job} — finished in 59s`,
});

describe("longjob fold: overtaken failed tries (2026-12-25)", () => {
  it("reads the status and the job title up to the dash", () => {
    expect(longjobStatusTitle("❌ Bake widgets — exit 75 after 1s")).toEqual({
      status: "fail",
      title: "Bake widgets",
    });
    expect(longjobStatusTitle("✅ Bake widgets — finished in 59s")).toEqual({
      status: "ok",
      title: "Bake widgets",
    });
    expect(longjobStatusTitle("⚠ Bake widgets — no progress for 31 min")).toBeNull();
    expect(longjobStatusTitle("")).toBeNull();
  });

  it("folds earlier failures of the same job into the later success", () => {
    const rows = [fail(1), fail(3), fail(4), fail(6), fail(7), ok(12)];
    const r = foldOvertakenLongjobs(rows);
    expect([...r.overtaken].toSorted((a, b) => a - b)).toEqual([1, 3, 4, 6, 7]);
    expect(r.foldedInto.get(12)).toEqual([
      "❌ Bake widgets — exit 75 after 1s",
      "❌ Bake widgets — exit 75 after 1s",
      "❌ Bake widgets — exit 75 after 1s",
      "❌ Bake widgets — exit 75 after 1s",
      "❌ Bake widgets — exit 75 after 1s",
    ]);
  });

  it("keeps a failure that no later success of the same job follows", () => {
    const r = foldOvertakenLongjobs([fail(1), ok(2, "Sort marbles"), fail(3, "Sort marbles")]);
    expect(r.overtaken.size).toBe(0);
    expect(r.foldedInto.size).toBe(0);
  });

  it("never lets an earlier success overtake a later failure", () => {
    const r = foldOvertakenLongjobs([fail(1), ok(2), fail(5)]);
    expect([...r.overtaken]).toEqual([1]);
    expect(r.foldedInto.get(2)).toEqual(["❌ Bake widgets — exit 75 after 1s"]);
    expect(r.overtaken.has(5)).toBe(false);
  });

  it("gives each success only the failures since the previous success", () => {
    const r = foldOvertakenLongjobs([fail(1), ok(2), fail(3), fail(4), ok(5)]);
    expect(r.foldedInto.get(2)).toHaveLength(1);
    expect(r.foldedInto.get(5)).toHaveLength(2);
    expect([...r.overtaken].toSorted((a, b) => a - b)).toEqual([1, 3, 4]);
  });

  it("keeps jobs with different titles apart, and ignores warnings", () => {
    const r = foldOvertakenLongjobs([
      fail(1, "Sort marbles"),
      { idx: 2, headline: "⚠ Bake widgets — no progress for 31 min" },
      fail(3),
      ok(4),
    ]);
    expect([...r.overtaken]).toEqual([3]);
    expect(r.foldedInto.get(4)).toEqual(["❌ Bake widgets — exit 75 after 1s"]);
  });
});

describe("longjob fold key (what the job worked on)", () => {
  const k1 = longjobTaskKey(
    "job log: x\n[widget-press] Bake pressed on alpha.pdf at 22:34. More text.",
  );
  const k1later = longjobTaskKey(
    "[widget-press] Bake pressed on alpha.pdf at 16:16:05. More text.",
  );
  const k2 = longjobTaskKey("[widget-press] Bake pressed on beta.pdf at 22:40. More text.");
  const row = (idx: number, ok: boolean, key: string | null) => ({
    idx,
    headline: ok ? "✅ Bake widgets — finished in 59s" : "❌ Bake widgets — exit 75 after 1s",
    key,
  });

  it("drops clock times so two presses on the same file share a key", () => {
    expect(k1).toBe(k1later);
    expect(k1).toBe("[widget-press] Bake pressed on alpha.pdf at");
  });

  it("never folds a failure on one file under a success on another", () => {
    const r = foldOvertakenLongjobs([row(0, false, k1), row(1, true, k2)]);
    expect(r.overtaken.size).toBe(0);
  });

  it("folds a failure under a later success on the same file", () => {
    const r = foldOvertakenLongjobs([row(0, false, k1), row(1, true, k1later)]);
    expect([...r.overtaken]).toEqual([0]);
  });

  it("never folds a row whose body has no task line", () => {
    expect(longjobTaskKey("no tag here")).toBeNull();
    const r = foldOvertakenLongjobs([row(0, false, null), row(1, true, null)]);
    expect(r.overtaken.size).toBe(0);
  });
});
