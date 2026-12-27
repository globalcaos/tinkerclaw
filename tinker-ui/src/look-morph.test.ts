import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { capturePlace, morph } from "./look-morph.js";

// A change of the look keeps the reader's place (2026-12-22). jsdom lays nothing out, so the pane's sizes and the
// blocks' boxes are stand-ins: what is tested is what the morph reads and writes, not how a browser wraps rows.

function pane(sizes: {
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  top?: number;
}) {
  const el = document.getElementById("messages")!;
  let top = sizes.scrollTop;
  let height = sizes.scrollHeight;
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => sizes.clientHeight });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v: number) => (top = v),
  });
  el.getBoundingClientRect = () => ({ top: sizes.top ?? 0 }) as DOMRect;
  return { el, grow: (h: number) => (height = h), top: () => top };
}

function block(id: string, box: { top: number; height: number }) {
  const el = document.createElement("div");
  el.id = id;
  el.getBoundingClientRect = () =>
    ({ top: box.top, bottom: box.top + box.height, height: box.height }) as DOMRect;
  document.getElementById("messages")!.append(el);
  return box;
}

/** The clock and the frames under the test's hand: morph's delayed restores run when the test says. */
function fakeClock() {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
  });
}

beforeEach(() => {
  document.body.innerHTML = `<div id="messages"></div><textarea id="chat-textarea"></textarea>`;
  document.body.className = "";
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the chat's place", () => {
  it("a chat that follows the end still follows it after the change", () => {
    const p = pane({ clientHeight: 100, scrollHeight: 1000, scrollTop: 900 });
    morph(() => p.grow(1600));
    expect(p.top()).toBe(1600);
  });

  it("a reader in the middle stays on the same block, at the same point of it", () => {
    const p = pane({ clientHeight: 100, scrollHeight: 2000, scrollTop: 500 });
    block("a", { top: -200, height: 150 });
    const b = block("b", { top: 10, height: 100 });
    // The pane's middle (50) falls 40 % down block b. The change makes it twice as tall and moves it down 300 px.
    const restore = capturePlace();
    b.top = 310;
    b.height = 200;
    restore();
    // 40 % of the new block is 80 px below its top (310 + 80 = 390): the pane scrolls by 340 to bring that to 50.
    expect(p.top()).toBe(500 + 340);
  });

  it("an animated change adds the sliding class only for a moment, and still runs at once without transitions", () => {
    fakeClock();
    pane({ clientHeight: 100, scrollHeight: 100, scrollTop: 0 });
    let ran = false;
    morph(() => (ran = true), { animate: true });
    expect(ran).toBe(true);
    expect(document.body.classList.contains("look-morphing")).toBe(true);
    vi.advanceTimersByTime(300);
    expect(document.body.classList.contains("look-morphing")).toBe(false);
  });

  it("the restore a frame later leaves the chat where the reader scrolled it meanwhile", () => {
    fakeClock();
    const p = pane({ clientHeight: 100, scrollHeight: 2000, scrollTop: 500 });
    const b = block("b", { top: 10, height: 100 });
    morph(() => {});
    expect(p.top()).toBe(500);
    // The new columns re-wrapped the rows: the block moved 50 px down, so an unguarded restore would write 850.
    b.top = 60;
    // The reader scrolls before the next frame.
    p.el.scrollTop = 800;
    vi.advanceTimersByTime(20);
    expect(p.top()).toBe(800);
  });

  it("the restore a frame later still brings a following chat to its end when nobody scrolled", () => {
    fakeClock();
    const p = pane({ clientHeight: 100, scrollHeight: 1000, scrollTop: 900 });
    morph(() => p.grow(1200));
    expect(p.top()).toBe(1200);
    // The new columns lay out on the next frame and make the chat longer.
    p.grow(1600);
    vi.advanceTimersByTime(20);
    expect(p.top()).toBe(1600);
  });
});

describe("the box", () => {
  const box = () => document.getElementById("chat-textarea") as HTMLTextAreaElement;

  it("never writes its text back: what the reader typed before the next frame stays, caret and all", () => {
    fakeClock();
    box().value = "draft";
    box().focus();
    box().setSelectionRange(5, 5);
    morph(() => {});
    box().value = "draft and more";
    box().setSelectionRange(14, 14);
    vi.advanceTimersByTime(20);
    expect(box().value).toBe("draft and more");
    expect([box().selectionStart, box().selectionEnd]).toEqual([14, 14]);
  });

  it("a box a send cleared during the change stays empty", () => {
    box().value = "sent text";
    const restore = capturePlace();
    box().value = "";
    restore();
    expect(box().value).toBe("");
  });

  it("gets its focus and selection back when its text did not change", () => {
    box().value = "hello world";
    box().focus();
    box().setSelectionRange(2, 5);
    const restore = capturePlace();
    // Pressing a button of the card takes the focus off the box, as in a browser.
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();
    expect(document.activeElement).toBe(button);
    restore();
    expect(document.activeElement).toBe(box());
    expect([box().selectionStart, box().selectionEnd]).toEqual([2, 5]);
  });
});
