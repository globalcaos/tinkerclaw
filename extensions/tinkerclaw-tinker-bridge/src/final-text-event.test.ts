import { describe, expect, it } from "vitest";
import { FINAL_TEXT_TAIL, finalTextData } from "./final-text-event.js";

describe("finalTextData", () => {
  it("reports the reply length and its tail as the final-text lifecycle phase", () => {
    expect(finalTextData("Done, it is live.")).toEqual({
      phase: "final-text",
      textLen: 17,
      tail: "Done, it is live.",
    });
  });
  it("keeps only the last part of a long reply", () => {
    const long = "a".repeat(5000) + "END";
    const d = finalTextData(long);
    expect(d.textLen).toBe(5003);
    expect(d.tail).toHaveLength(FINAL_TEXT_TAIL);
    expect(d.tail.endsWith("END")).toBe(true);
  });
});
