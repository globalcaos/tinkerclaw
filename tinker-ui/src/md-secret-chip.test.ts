// FORK 2026-11-29 — the handle the Secret Keeper leaves in a transcript is drawn as a chip, and no
// link swallows it. The parser is built the way app.ts builds the chat's (`mdParser`). Every handle
// and value here is invented.
import MarkdownIt from "markdown-it";
import { describe, expect, it } from "vitest";
import { openExternalLinksInNewTab } from "./md-links.js";
import { drawSecretHandlesAsChips, secretChipHtml } from "./md-secret-chip.js";

function chatParser(withChips: boolean): MarkdownIt {
  const md = MarkdownIt({ html: false, linkify: true, breaks: true });
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });
  openExternalLinksInNewTab(md);
  if (withChips) {
    drawSecretHandlesAsChips(md);
  }
  return md;
}
const md = chatParser(true);
const chips = (html: string) => html.split('class="secret-chip"').length - 1;
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);

describe("a secret handle in a chat bubble", () => {
  it("was plain text cut by the link maker before this rule (the defect, on an untouched parser)", () => {
    const html = chatParser(false).render(
      "https://www.amazon.es/ap/maplanding?a=1&code=[[SECRET:aaaa2222]]&b=2",
    );
    expect(html).toContain("[[SECRET:aaaa2222]</a>]");
  });

  it("is drawn as one chip in plain text, and the handle text is gone", () => {
    const html = md.render("My key is [[SECRET:aaaa2222]], please keep it.");
    expect(chips(html)).toBe(1);
    expect(html).toContain(secretChipHtml("aaaa2222"));
    expect(html).not.toContain("[[SECRET:");
    expect(html).toContain("My key is ");
    expect(html).toContain(", please keep it.");
  });

  it("ends the link in front of a handle that is the whole query of an address", () => {
    const html = md.render("https://www.amazon.es/ap/maplanding?[[SECRET:aaaa2222]]");
    expect(hrefs(html)).toEqual(["https://www.amazon.es/ap/maplanding"]);
    expect(chips(html)).toBe(1);
    expect(html).not.toContain("[[SECRET:");
    expect(html).not.toContain("]");
  });

  it("ends the link in front of a handle in the middle of an address, and keeps the rest as text", () => {
    const html = md.render("https://h.example/p?a=1&code=[[SECRET:aaaa2222]]&b=2 done");
    expect(hrefs(html)).toEqual(["https://h.example/p?a=1&amp;code="]);
    expect(chips(html)).toBe(1);
    expect(html).toContain("&amp;b=2 done");
    expect(html).not.toContain("SECRET:");
  });

  it("draws two handles in a row as two chips", () => {
    const html = md.render("[[SECRET:aaaa2222]][[SECRET:bbbb3333]]");
    expect(chips(html)).toBe(2);
    expect(html).toContain('data-secret-handle="aaaa2222"');
    expect(html).toContain('data-secret-handle="bbbb3333"');
  });

  it("keeps a handle inside a code span or a fenced block as text", () => {
    const span = md.render("The label reads `[[SECRET:aaaa2222]]` in the file.");
    expect(span).toContain("<code>[[SECRET:aaaa2222]]</code>");
    expect(chips(span)).toBe(0);
    const fence = md.render("```\nkey=[[SECRET:aaaa2222]]\n```");
    expect(fence).toContain("key=[[SECRET:aaaa2222]]");
    expect(chips(fence)).toBe(0);
  });

  it("leaves a look-alike alone (capitals, a short id, one bracket)", () => {
    const html = md.render("[[SECRET:ABCDEFGH]] and [[SECRET:abc]] and [SECRET:aaaa2222]");
    expect(chips(html)).toBe(0);
    expect(html).toContain("[[SECRET:ABCDEFGH]] and [[SECRET:abc]] and [SECRET:aaaa2222]");
  });

  it("does not disturb ordinary links and addresses", () => {
    const html = md.render("[label](https://example.org/a?b=1) and https://example.org/c?d=[x]");
    expect(hrefs(html)).toEqual(["https://example.org/a?b=1", "https://example.org/c?d=%5Bx%5D"]);
    expect(html).toContain('target="_blank"');
  });
});
