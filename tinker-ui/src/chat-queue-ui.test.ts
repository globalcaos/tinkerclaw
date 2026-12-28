import { describe, expect, it } from "vitest";
import { chatQueueStripHtml, itemsFromAnswer, type ChatQueueItem } from "./chat-queue-ui.js";

const item = (id: string, text: string): ChatQueueItem => ({
  id,
  text,
  createdAt: 1,
  updatedAt: 1,
});

describe("chat queue strip", () => {
  it("is empty with no waiting prompt, so the host hides", () => {
    expect(chatQueueStripHtml([], null)).toBe("");
  });

  it("numbers the prompts in sending order and escapes their text", () => {
    const html = chatQueueStripHtml([item("a", "first <b>"), item("b", "second")], null);
    expect(html).toContain("2 prompts wait");
    expect(html.indexOf('data-chatq-id="a"')).toBeLessThan(html.indexOf('data-chatq-id="b"'));
    expect(html).toContain("first &lt;b&gt;");
    expect(html).not.toContain("<b>");
    expect(html.match(/data-chatq-act="send"/g)).toHaveLength(2);
    expect(html.match(/>Send now<\/button>/g)).toHaveLength(2);
    expect(html.match(/data-chatq-act="edit"/g)).toHaveLength(2);
    expect(html.match(/data-chatq-act="remove"/g)).toHaveLength(2);
  });

  it("draws the edited prompt as a textarea with Save and Cancel", () => {
    const html = chatQueueStripHtml([item("a", "one"), item("b", "two & more")], "b");
    expect(html).toContain('<textarea class="chatq-edit"');
    expect(html).toContain("two &amp; more</textarea>");
    expect(html).toContain('data-chatq-act="save"');
    expect(html).toContain('data-chatq-act="cancel"');
    expect(html.match(/data-chatq-act="edit"/g)).toHaveLength(1);
  });

  it("reads the list from an add answer and from a list answer", () => {
    expect(itemsFromAnswer({ items: [item("a", "x")] }).map((i) => i.id)).toEqual(["a"]);
    expect(
      itemsFromAnswer({ queues: { "agent:main:m": [item("b", "y")] } }).map((i) => i.id),
    ).toEqual(["b"]);
    expect(itemsFromAnswer({ queues: {} })).toEqual([]);
    expect(itemsFromAnswer(null)).toEqual([]);
  });
});
