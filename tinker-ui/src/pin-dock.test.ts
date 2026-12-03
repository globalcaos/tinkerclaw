import { beforeEach, describe, expect, it, vi } from "vitest";
import { __resetPinDockForTest, snapshotBubble, syncPinDock, wirePinDock } from "./pin-dock.js";

function setup(): { msgs: HTMLElement; setKey: (k: string) => void } {
  document.body.innerHTML =
    `<div class="chat-area"><div class="messages" id="messages">` +
    `<div class="msg assistant" id="a1">Table of things to delete<table><tr><td>VM 19 GB</td></tr></table>` +
    `<span class="msg-elapsed">3 s</span></div>` +
    `<div class="msg assistant msg-thinking" id="t1">thinking</div>` +
    `</div></div>`;
  let key = "agent:main:tinker:a";
  const msgs = document.getElementById("messages")!;
  wirePinDock(msgs, () => key);
  return { msgs, setKey: (k) => (key = k) };
}

const hover = (el: Element) => el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));

describe("pin dock", () => {
  // 2026-12-01: a pin is posted to Zen Mail on 127.0.0.1:18804. Unstubbed, every run wrote this file's fake pin
  // ("Table of things to delete") into the real Zen Mail of the machine running the tests.
  const posted: string[] = [];
  beforeEach(() => {
    posted.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        posted.push(String(url));
        return new Response("{}");
      }),
    );
    localStorage.clear();
    __resetPinDockForTest();
  });

  it("shows a pin on assistant answers only, never on thinking rows", () => {
    setup();
    hover(document.getElementById("a1")!);
    hover(document.getElementById("t1")!);
    expect(document.querySelectorAll("#a1 > .msg-pin-btn")).toHaveLength(1);
    expect(document.querySelectorAll("#t1 .msg-pin-btn")).toHaveLength(0);
    hover(document.getElementById("a1")!);
    expect(document.querySelectorAll("#a1 > .msg-pin-btn")).toHaveLength(1);
  });

  it("hands a new pin to Zen Mail through fetch, never to a real service in a test", () => {
    setup();
    const a1 = document.getElementById("a1")!;
    hover(a1);
    (a1.querySelector(".msg-pin-btn") as HTMLElement).click();
    expect(posted).toContain("http://127.0.0.1:18804/api/pins");
  });

  it("docks a clean copy above the chat on click", () => {
    setup();
    const a1 = document.getElementById("a1")!;
    hover(a1);
    (a1.querySelector(".msg-pin-btn") as HTMLElement).click();
    const dock = document.getElementById("pin-dock")!;
    expect(dock.hidden).toBe(false);
    expect(dock.nextElementSibling?.id).toBe("messages");
    const body = dock.querySelector(".pd-body")!;
    expect(body.querySelector("td")?.textContent).toBe("VM 19 GB");
    expect(body.querySelector(".msg-pin-btn, .msg-elapsed")).toBeNull();
  });

  it("keeps one pin per tab and survives a tab switch", () => {
    const { setKey } = setup();
    const a1 = document.getElementById("a1")!;
    hover(a1);
    (a1.querySelector(".msg-pin-btn") as HTMLElement).click();
    setKey("agent:main:tinker:b");
    syncPinDock();
    expect(document.getElementById("pin-dock")!.hidden).toBe(true);
    setKey("agent:main:tinker:a");
    syncPinDock();
    expect(document.getElementById("pin-dock")!.hidden).toBe(false);
  });

  it("is just the answer, an unpin cross and a grip; the cross unpins", () => {
    setup();
    const a1 = document.getElementById("a1")!;
    hover(a1);
    (a1.querySelector(".msg-pin-btn") as HTMLElement).click();
    const dock = document.getElementById("pin-dock")!;
    expect(Array.from(dock.children).map((c) => c.className)).toEqual([
      "pd-body msg assistant",
      "pd-unpin",
      "pd-grip",
    ]);
    (dock.querySelector(".pd-unpin") as HTMLElement).click();
    expect(dock.hidden).toBe(true);
    expect(JSON.parse(localStorage.getItem("tinker-pinned-answers")!)).toEqual({});
  });

  it("dragging the grip down makes the answer taller and remembers it", () => {
    setup();
    const a1 = document.getElementById("a1")!;
    hover(a1);
    (a1.querySelector(".msg-pin-btn") as HTMLElement).click();
    const dock = document.getElementById("pin-dock")!;
    const body = dock.querySelector(".pd-body") as HTMLElement;
    body.getBoundingClientRect = () => ({ height: 260 }) as DOMRect;
    const grip = dock.querySelector(".pd-grip")!;
    grip.dispatchEvent(
      new MouseEvent("pointerdown", { bubbles: true, clientY: 100 }) as PointerEvent,
    );
    window.dispatchEvent(new MouseEvent("pointermove", { clientY: 250 }) as PointerEvent);
    window.dispatchEvent(new MouseEvent("pointerup", {}) as PointerEvent);
    expect(body.style.height).toBe("410px");
    expect(
      JSON.parse(localStorage.getItem("tinker-pinned-answers")!)["agent:main:tinker:a"].height,
    ).toBe(410);
  });

  it("snapshot drops controls but keeps html-render iframes", () => {
    const d = document.createElement("div");
    d.innerHTML = `<iframe class="chat-html-frame" srcdoc="&lt;b&gt;x&lt;/b&gt;"></iframe><button class="retry-provider-btn">↻</button>`;
    const html = snapshotBubble(d);
    expect(html).toContain("chat-html-frame");
    expect(html).not.toContain("retry-provider-btn");
  });

  it("on a touch screen every answer carries its pin after a repaint, with no hover (2026-12-01)", () => {
    const mm = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: q === "(hover: none)",
    })) as typeof window.matchMedia;
    try {
      setup();
      syncPinDock();
      expect(document.querySelectorAll("#a1 > .msg-pin-btn")).toHaveLength(1);
      expect(document.querySelectorAll("#t1 .msg-pin-btn")).toHaveLength(0);
      syncPinDock();
      expect(document.querySelectorAll("#a1 > .msg-pin-btn")).toHaveLength(1);
      expect(document.getElementById("pin-dock-style")!.textContent).toContain(
        "@media (hover:none){.msg-pin-btn{opacity:.4}",
      );
    } finally {
      window.matchMedia = mm;
    }
  });

  it("the pinned window resizes by dragging its grip, and keeps the height (2026-12-01)", () => {
    setup();
    const a1 = document.getElementById("a1")!;
    hover(a1);
    (a1.querySelector(".msg-pin-btn") as HTMLElement).click();
    const body = document.querySelector("#pin-dock .pd-body") as HTMLElement;
    body.getBoundingClientRect = () => ({ height: 260 }) as DOMRect;
    const grip = document.querySelector("#pin-dock .pd-grip") as HTMLElement;
    const ev = (type: string, y: number) =>
      Object.assign(new MouseEvent(type, { bubbles: true, clientY: y }), { pointerId: 1 });
    grip.dispatchEvent(ev("pointerdown", 300));
    window.dispatchEvent(ev("pointermove", 200));
    window.dispatchEvent(ev("pointerup", 200));
    expect(body.style.height).toBe("160px");
    const saved = JSON.parse(localStorage.getItem("tinker-pinned-answers")!);
    expect(saved["agent:main:tinker:a"].height).toBe(160);
  });
});
