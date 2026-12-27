import { readFileSync } from "node:fs";
import path from "node:path";
import MarkdownIt from "markdown-it";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { escapeTagsInAttributes, htmlRenderNeedsFrame } from "./html-render-route.js";
import { FS_PATH_CODE_RE } from "./md-links.js";

// 2026-12-23. A card with a script or a stylesheet runs in a sandboxed frame, its HTML in the frame's `srcdoc` attribute;
// any other card is cleaned and stands in the page. renderMarkdown then rewrites tags in the whole message (quotes, paths,
// file names, the voice line), and each rewrite writes a quote. It also found tags spelled inside those attributes: the
// quote ended the attribute, and the rest of the card became markup of the chat page, where a script reads every chat.
// app.ts is a browser entry with no harness, so its real functions are lifted from the source and run.

const APP = readFileSync(path.join(__dirname, "app.ts"), "utf8");

function lift<T>(names: string[], scope: Record<string, unknown>): T {
  const source = names.map((name) => {
    const start = APP.indexOf(`\nfunction ${name}(`);
    expect(start, name).toBeGreaterThan(0);
    return APP.slice(start, APP.indexOf("\n}\n", start) + 3);
  });
  const js = ts.transpile(source.join("\n"), { target: ts.ScriptTarget.ES2022 });
  return new Function(...Object.keys(scope), `${js}\nreturn { ${names.join(", ")} };`)(
    ...Object.values(scope),
  ) as T;
}

/** The real renderMarkdown. The cleaner is a stand-in that gives the card back with < and > raw in its attributes, as Firefox 136 does. */
function render(card: string): HTMLElement {
  const { renderMarkdown } = lift<{ renderMarkdown: (text: string) => string }>(
    ["esc", "htmlRenderFrame", "htmlRenderInline", "mergeFsLinkClass", "renderMarkdown"],
    {
      mdParser: MarkdownIt({ html: false, linkify: true, breaks: true }),
      DOMPurify: { sanitize: (html: string) => html },
      HTML_CARD_PURIFY: {},
      voiceSpeakerName: "Jarvis",
      escapeTagsInAttributes,
      htmlRenderNeedsFrame,
      FS_PATH_CODE_RE,
    },
  );
  const host = document.createElement("div");
  host.innerHTML = renderMarkdown(`Before\n\n\`\`\`html-render\n${card}\n\`\`\`\n\nAfter`);
  return host;
}

const REWRITTEN = {
  "a quote": "<blockquote>hi</blockquote>",
  "a file name": "<code>report.md</code>",
  "a file path": "<code>~/notes/a.md</code>",
  "the voice line": "<strong>Jarvis:</strong> <em>hello</em>",
  "the fractal line": "<strong>🌿 FRACTAL:</strong> <em>hello</em>",
};

describe("a framed card stays in its frame", () => {
  for (const [what, html] of Object.entries(REWRITTEN)) {
    it(`${what} in it: nothing lands in the page, and the frame gets the whole card`, () => {
      const card = `<style>b{color:red}</style>${html}</iframe><img src=x onerror=window.pwned=1>`;
      const host = render(card);
      expect(host.querySelector("img, blockquote, code, em")).toBeNull();
      expect(host.querySelector("iframe")!.getAttribute("srcdoc")).toContain(card);
    });
  }
});

describe("a cleaned card's attribute stays an attribute", () => {
  for (const [what, html] of Object.entries(REWRITTEN)) {
    it(`${what} spelled in a tooltip: nothing of it becomes markup`, () => {
      const title = `${html}<img src=x onerror=window.pwned=1>`;
      const host = render(`<p title="${title}">text</p>`);
      expect(host.querySelector("img")).toBeNull();
      expect(host.querySelector(".chat-html-inline > p")!.getAttribute("title")).toBe(title);
    });
  }

  it("what is really a tag is still rewritten, and text and plain attributes are left alone", () => {
    const host = render(
      '<blockquote>say "hi" <code style="color:red">~/notes/a.md</code></blockquote>',
    );
    expect(host.querySelector("blockquote > .bq-copy")).not.toBeNull();
    expect(host.querySelector<HTMLElement>("code.fs-link")!.dataset.path).toBe("~/notes/a.md");
    const plain =
      '<a href="https://example.org/?a=1&amp;b=2" title="x">say "1 &lt; 2"</a><br><b>"</b>';
    expect(escapeTagsInAttributes(plain)).toBe(plain);
  });
});
