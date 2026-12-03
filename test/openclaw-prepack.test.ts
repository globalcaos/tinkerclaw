import { describe, expect, it } from "vitest";
import { collectPreparedPrepackErrors } from "../scripts/openclaw-prepack.ts";

describe("collectPreparedPrepackErrors", () => {
  it("accepts prepared release artifacts", () => {
    expect(collectPreparedPrepackErrors(["dist/index.mjs", "tinker-ui/dist/index.html"])).toEqual(
      [],
    );
  });

  it("reports missing gateway and Tinker UI artifacts", () => {
    expect(collectPreparedPrepackErrors([])).toEqual([
      "missing required prepared artifact: dist/index.js or dist/index.mjs",
      "missing required prepared artifact: tinker-ui/dist/index.html",
    ]);
  });
});
