import { describe, expect, it } from "vitest";
import { strongestFirst } from "./appearance-detail.js";
import { LOOK_PALETTES, LOOK_THEMES } from "./look-colors.js";

type Chip = { id: string | null; score?: number };
const order = (chips: Chip[]) =>
  strongestFirst(
    chips,
    (c) => c.id === null,
    (c) => c.score,
  ).map((c) => c.id ?? "Auto");

describe("the model choice in Projects first", () => {
  it("keeps Auto first, then the strongest, and puts unknown scores last in their order", () => {
    expect(
      order([
        { id: null },
        { id: "weak", score: 40 },
        { id: "mystery-1" },
        { id: "strong", score: 70 },
        { id: "mid", score: 55 },
        { id: "mystery-2", score: Number.NaN },
      ]),
    ).toEqual(["Auto", "strong", "mid", "weak", "mystery-1", "mystery-2"]);
  });

  it("keeps equal scores in the order they came in", () => {
    expect(
      order([
        { id: "b", score: 50 },
        { id: "a", score: 50 },
      ]),
    ).toEqual(["b", "a"]);
  });

  it("does not drop or add a chip", () => {
    const chips: Chip[] = [{ id: null }, { id: "x", score: 1 }, { id: "y" }];
    expect(order(chips).length).toBe(chips.length);
  });
});

describe("the colours", () => {
  it("still offers every earlier colour, and a purple", () => {
    for (const name of ["original", "linen", "sage", "mist", "night", "ink", "violet"]) {
      expect(LOOK_THEMES).toContain(name);
    }
    expect(LOOK_PALETTES.violet.accent).toMatch(/^#[0-9a-f]{6}$/);
  });
});
