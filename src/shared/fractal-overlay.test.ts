import { describe, expect, it } from "vitest";
// The tinker-bridge keeps its own copy (an extension does not import src/); the two must give the same text.
import { applyFractalOverlays as bridgeApply } from "../../extensions/tinkerclaw-tinker-bridge/src/fractal-overlay.js";
import { applyFractalOverlays } from "./fractal-overlay.js";

const doc = [
  "## Before",
  "",
  "<!-- fractal-overlay:lab-wiki · an install's own text: <workspace>/fractal-overlays/lab-wiki.md -->",
  "## Neutral heading",
  "",
  "Neutral body.",
  "<!-- /fractal-overlay:lab-wiki -->",
  "",
  "## After",
].join("\n");

describe("applyFractalOverlays (2026-12-26)", () => {
  it("puts the install's text, trimmed, where the marked block was", () => {
    expect(applyFractalOverlays(doc, { "lab-wiki": "## Own heading\n\nOwn body.\n" })).toBe(
      "## Before\n\n## Own heading\n\nOwn body.\n\n## After",
    );
  });
  it("keeps the neutral text, without the markers, when there is no overlay or it is empty", () => {
    const neutral = "## Before\n\n## Neutral heading\n\nNeutral body.\n\n## After";
    expect(applyFractalOverlays(doc, {})).toBe(neutral);
    expect(applyFractalOverlays(doc, undefined)).toBe(neutral);
    expect(applyFractalOverlays(doc, { "lab-wiki": "  \n" })).toBe(neutral);
    expect(applyFractalOverlays(doc, { other: "x" })).toBe(neutral);
  });
  it("reads the block the markdown formatter writes, with blank lines inside the markers", () => {
    const formatted = doc
      .replace("lab-wiki.md -->\n", "lab-wiki.md -->\n\n")
      .replace("\n<!-- /fractal-overlay", "\n\n<!-- /fractal-overlay");
    expect(applyFractalOverlays(formatted, { "lab-wiki": "## Own\n" })).toBe(
      "## Before\n\n## Own\n\n## After",
    );
    expect(applyFractalOverlays(formatted, {})).toBe(applyFractalOverlays(doc, {}));
    expect(bridgeApply(formatted, { "lab-wiki": "## Own\n" })).toBe(
      applyFractalOverlays(formatted, { "lab-wiki": "## Own\n" }),
    );
  });
  it("copies `$` signs literally and ignores inherited names", () => {
    expect(applyFractalOverlays(doc, { "lab-wiki": "cost $1 and $& stay" })).toContain(
      "cost $1 and $& stay",
    );
    expect(applyFractalOverlays(doc, Object.create({ "lab-wiki": "inherited" }))).not.toContain(
      "inherited",
    );
  });
  it("leaves text without markers, or with a closing marker of another name, as it is", () => {
    expect(applyFractalOverlays("plain text", { "lab-wiki": "x" })).toBe("plain text");
    const odd = doc.replace(
      "<!-- /fractal-overlay:lab-wiki -->",
      "<!-- /fractal-overlay:other -->",
    );
    expect(applyFractalOverlays(odd, { "lab-wiki": "x" })).toBe(odd);
  });
  it("gives the same text as the tinker-bridge copy, for every case above", () => {
    const odd = doc.replace(
      "<!-- /fractal-overlay:lab-wiki -->",
      "<!-- /fractal-overlay:other -->",
    );
    for (const [text, overlays] of [
      [doc, { "lab-wiki": "## Own\n\nOwn body.\n" }],
      [doc, {}],
      [doc, { "lab-wiki": "cost $1 and $& stay" }],
      [odd, { "lab-wiki": "x" }],
      ["plain", undefined],
    ] as const) {
      expect(bridgeApply(text, overlays)).toBe(applyFractalOverlays(text, overlays));
    }
  });
});
