import { describe, expect, it } from "vitest";
import {
  lastAnswerOf,
  PEEK_EMPTY,
  PEEK_ERROR,
  PEEK_LOADING,
  peekHtml,
  type PeekView,
} from "./answer-peek.js";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function view(over: Partial<PeekView> = {}): PeekView {
  return {
    title: "Supplier <offers>",
    iconHtml: "<i>📄</i>",
    state: "ready",
    bodyHtml: "<p>Body</p>",
    ...over,
  };
}

describe("lastAnswerOf", () => {
  it("takes the last assistant row with words after the last user row, not the narration before tools", () => {
    const rows = [
      { role: "user", content: [{ type: "text", text: "Old ask" }] },
      { role: "assistant", content: [{ type: "text", text: "Old answer" }] },
      { role: "user", content: "Compare the two suppliers" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Reading both offers." },
          { type: "tool_use", id: "t1", name: "Read", input: {} },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "raw" }] },
      { role: "toolResult", content: [{ type: "text", text: "tool output" }] },
      { role: "Assistant", content: "  Supplier B is cheaper.  " },
    ];
    expect(lastAnswerOf(rows)).toBe("Supplier B is cheaper.");
  });

  it("is empty when the last row is his prompt, or there is no row", () => {
    expect(
      lastAnswerOf([
        { role: "assistant", content: "x" },
        { role: "user", content: "new ask" },
      ]),
    ).toBe("");
    expect(lastAnswerOf([])).toBe("");
    expect(
      lastAnswerOf([null, { role: "assistant", content: [{ type: "text", text: "  " }] }]),
    ).toBe("");
  });

  it("reads every row when there is no user row", () => {
    expect(lastAnswerOf([{ role: "assistant", content: "Only answer" }])).toBe("Only answer");
  });
});

describe("peekHtml", () => {
  it("shows the ready answer as is, with close and open controls", () => {
    const html = peekHtml(view(), esc);
    expect(html.startsWith('<div class="peek-back" data-peek-close></div>')).toBe(true);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="Supplier &lt;offers&gt;, whole answer"');
    expect(html).toContain("<i>📄</i>");
    expect(html).toContain('<div class="peek-body"><p>Body</p></div>');
    expect(html).toContain(
      '<button type="button" class="peek-x" data-peek-close aria-label="Close">✕</button>',
    );
    expect(html).toContain(
      '<button type="button" class="peek-open" data-peek-open>Open its chat</button>',
    );
  });

  it("shows the words of loading, empty and error, never the body", () => {
    expect(peekHtml(view({ state: "loading" }), esc)).toContain(PEEK_LOADING);
    expect(peekHtml(view({ state: "empty" }), esc)).toContain(PEEK_EMPTY);
    const err = peekHtml(view({ state: "error", error: "gateway <down>" }), esc);
    expect(err).toContain("gateway &lt;down&gt;");
    expect(err).not.toContain("<p>Body</p>");
    expect(peekHtml(view({ state: "error" }), esc)).toContain(PEEK_ERROR);
  });
});
