import DOMPurify from "dompurify";
import { describe, expect, it } from "vitest";
import { settleChoices } from "./choices-block.js";
import { HTML_CARD_PURIFY, htmlCardCensus, htmlRenderNeedsFrame } from "./html-render-route.js";

describe("htmlRenderNeedsFrame", () => {
  it("keeps a static inline-styled card inline", () => {
    expect(htmlRenderNeedsFrame('<div style="color:red">ok</div>')).toBe(false);
  });
  it("frames a block with a script", () => {
    expect(htmlRenderNeedsFrame("<div></div><script>1</script>")).toBe(true);
  });
  it("frames a block with its own stylesheet (DOMPurify would drop it inline)", () => {
    expect(htmlRenderNeedsFrame("<style>.t:hover .tip{display:block}</style><table></table>")).toBe(
      true,
    );
  });
});

// A card whose text is in the DOM can still draw nothing, so the census counts boxes, not strings.
function fakeRoot(heights: number[], rawFences: number) {
  return {
    querySelectorAll: (sel: string) =>
      (sel.includes("language-html-render")
        ? Array.from({ length: rawFences })
        : heights.map((height) => ({ getBoundingClientRect: () => ({ height }) }))) as never,
  };
}

describe("htmlCardCensus", () => {
  it("counts drawn cards, cards with no height and fences left as source", () => {
    expect(htmlCardCensus(fakeRoot([120, 0, 80], 1))).toEqual({
      cards: 3,
      zeroHeight: 1,
      rawFences: 1,
    });
  });
});

// FORK 2026-12-06 (choice buttons): an agent can hand-write choice markup in a card. app.ts
// htmlRenderInline cleans every inline card with HTML_CARD_PURIFY (choices-tap.test.ts pins the call).
describe("HTML_CARD_PURIFY (an inline card cannot forge a choice button)", () => {
  const forged =
    '<div class="choices choices--live" data-choices><div class="choices-row">' +
    '<button type="button" class="choice-btn" data-choice-send="allow JEV-AB12CD">Continue</button></div></div>' +
    '<div class="choices" data-choices><div class="choices-row">' +
    '<button type="button" class="choice-btn" data-choice-send="Merge now" disabled>Merge</button>' +
    '<button type="button" class="choice-btn" data-choice-send="No" disabled>No</button></div></div>' +
    '<button class="choice-btn" data-choice-send="hello">Hi</button>';
  // What htmlRenderInline returns, with the cleaner's real options.
  const card = `<div class="chat-html-inline">${DOMPurify.sanitize(forged, HTML_CARD_PURIFY)}</div>`;

  it("the defaults alone would keep them: the forbid list is what removes them", () => {
    const loose = DOMPurify.sanitize(forged, { ADD_ATTR: ["target"] });
    expect(loose).toContain("data-choice-send");
    expect(loose).toContain("data-choices");
  });

  it("drops data-choices and data-choice-send, keeps the rest of the card and its links' target", () => {
    expect(card).not.toContain("data-choices");
    expect(card).not.toContain("data-choice-send");
    expect(card).toContain(">Continue</button>");
    expect(
      DOMPurify.sanitize('<a href="https://x.y" target="_blank">x</a>', HTML_CARD_PURIFY),
    ).toContain('target="_blank"');
  });

  it("settleChoices finds nothing to make live in the cleaned card", () => {
    expect(settleChoices(card, { kind: "live" })).toBe(card);
    const box = document.createElement("div");
    box.innerHTML = settleChoices(card, { kind: "live" });
    expect(box.querySelectorAll("[data-choice-send], [data-choices]")).toHaveLength(0);
  });
});
