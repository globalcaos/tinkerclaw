import { describe, expect, it } from "vitest";
import { answerOf, readingBlocks, readingStart } from "./voice-reader.js";

function answer(html: string): HTMLElement {
  document.body.innerHTML = `<div id="messages"><div class="msg user"><p>my prompt</p></div><div class="msg assistant">${html}</div></div>`;
  return document.querySelector<HTMLElement>(".msg.assistant")!;
}

describe("select-to-read paragraphs (2026-12-01)", () => {
  it("reads paragraphs, list items and titles, never code or tool rows", () => {
    const a = answer(
      `<h2>Title</h2><p>One.</p><ul><li>Item <b>bold</b></li><li><p>Nested para</p></li></ul><pre><code>x=1</code></pre><div class="tool-row"><p>tool</p></div><p>🤖</p><p>Two.</p>`,
    );
    expect(readingBlocks(a).map((b) => b.textContent)).toEqual([
      "Title",
      "One.",
      "Item bold",
      "Nested para",
      "Two.",
    ]);
  });

  it("starts at the selected word, from the start of that word", () => {
    const a = answer(`<p>First paragraph.</p><p>The quick brown fox.</p><p>Last.</p>`);
    const text = a.querySelectorAll("p")[1].firstChild!;
    const r = document.createRange();
    r.setStart(text, 6); // inside "quick"
    r.setEnd(text, 9);
    const at = readingStart(r)!;
    expect(at.index).toBe(1);
    expect(at.firstText).toBe("quick brown fox.");
    expect(at.blocks.map((b) => b.textContent)).toEqual([
      "First paragraph.",
      "The quick brown fox.",
      "Last.",
    ]);
  });

  it("ignores a selection in a prompt or a thinking row", () => {
    answer(`<p>Answer.</p>`);
    const prompt = document.querySelector(".msg.user p")!.firstChild!;
    const r = document.createRange();
    r.setStart(prompt, 0);
    r.setEnd(prompt, 2);
    expect(readingStart(r)).toBeNull();
    document.body.innerHTML = `<div class="msg assistant msg-thinking"><p>hmm</p></div>`;
    expect(answerOf(document.querySelector("p"))).toBeNull();
  });
});

describe("where a selection can be read (2026-12-01)", () => {
  it("reads the pinned answer and a job's report row, never his own prompt", () => {
    document.body.innerHTML =
      `<div id="pin-dock"><div class="pd-body msg assistant"><p>Pinned words here.</p></div></div>` +
      `<div id="messages"><div class="msg user"><p>my prompt</p></div>` +
      `<div class="msg user msg-agent msg-longjob-line"><p>Round report.</p></div></div>`;
    const [pin, prompt, job] = [...document.querySelectorAll("p")];
    expect(answerOf(pin.firstChild)?.classList.contains("pd-body")).toBe(true);
    expect(answerOf(job.firstChild)?.classList.contains("msg-agent")).toBe(true);
    expect(answerOf(prompt.firstChild)).toBeNull();
  });
});
