// @vitest-environment jsdom
import MarkdownIt from "markdown-it";
import { describe, expect, it } from "vitest";
import { quoteText } from "./quote-text.js";

// The chat renderer's options (app.ts mdParser) and the Copy button it appends to every quote.
const md = MarkdownIt({ html: false, linkify: true, breaks: true });

function renderQuote(markdown: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = md
    .render(markdown)
    .replace(/<\/blockquote>/g, '<button type="button" class="bq-copy">Copy</button></blockquote>');
  return host.querySelector("blockquote") as HTMLElement;
}

describe("quoteText", () => {
  it("copies one block per paragraph, without the Copy button", () => {
    expect(quoteText(renderQuote("> First\n>\n> Second"))).toBe("First\n\nSecond");
  });

  it("keeps a line break inside a paragraph as one line break", () => {
    expect(quoteText(renderQuote("> Main Street 1\n> Springfield"))).toBe(
      "Main Street 1\nSpringfield",
    );
  });

  it("keeps a bullet on every item of a list", () => {
    expect(quoteText(renderQuote("> Intro:\n>\n> - one\n> - two\n>\n> End"))).toBe(
      "Intro:\n\n• one\n• two\n\nEnd",
    );
  });

  it("keeps the numbers of an ordered list, from where it starts", () => {
    expect(quoteText(renderQuote("> 3. three\n> 4. four"))).toBe("3. three\n4. four");
  });

  it("puts each item of a loose list on its own line", () => {
    expect(quoteText(renderQuote("> - one\n>\n> - two"))).toBe("• one\n• two");
  });

  it("indents a nested list under its item", () => {
    expect(quoteText(renderQuote("> - one\n>   - sub\n> - two"))).toBe("• one\n  • sub\n• two");
  });
});
