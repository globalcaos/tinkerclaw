import MarkdownIt from "markdown-it";
import { describe, expect, it } from "vitest";
import { openExternalLinksInNewTab } from "./md-links.js";

const md = new MarkdownIt();
openExternalLinksInNewTab(md);

describe("openExternalLinksInNewTab", () => {
  it("marks an image link to a site path (the chat's diagram links)", () => {
    const html = md.render("[![sheet](/tinker/diagrams/a-chat.jpg)](/tinker/diagrams/a.jpg)");
    expect(html).toContain(
      'href="/tinker/diagrams/a.jpg" target="_blank" rel="noopener noreferrer"',
    );
  });
  it("still marks http(s) links", () => {
    expect(md.render("[x](https://example.com/)")).toContain('target="_blank"');
  });
  it("leaves in-page anchors in the page", () => {
    expect(md.render("[x](#part)")).not.toContain("target=");
  });
});
