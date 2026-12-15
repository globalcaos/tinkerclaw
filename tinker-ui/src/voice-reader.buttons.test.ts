// 2026-12-01: the select-to-read buttons, pressed in a simulated page (the voice itself is a stand-in).
import { beforeEach, describe, expect, it, vi } from "vitest";

const spoken: string[] = [];
let release: (() => void) | null = null;
const stops = { n: 0 };
const rate = { v: 1 };
const holds: string[] = [];
const voiceless = { on: false };
vi.mock("./voice-in-browser.js", () => ({
  lastVoicePath: () => null,
  prepareInBrowser: () => undefined,
  speakableText: (t: string) => t.replace(/\s+/g, " ").trim(),
  speakText: (t: string) => {
    spoken.push(t);
    if (voiceless.on) return Promise.resolve(false);
    return new Promise<void>((r) => (release = r));
  },
  getVoiceRate: () => rate.v,
  pauseVoiceNow: () => {
    holds.push("pause");
    return true;
  },
  resumeVoiceNow: () => {
    holds.push("resume");
    return true;
  },
  setVoiceRate: (r: number) => (rate.v = Math.round(Math.min(2, Math.max(0.5, r)) * 10) / 10),
  stopVoiceNow: () => {
    stops.n++;
    release?.();
  },
}));

import { initVoiceReader } from "./voice-reader.js";

const focused: string[] = [];
const released = { n: 0 };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const $ = (id: string) => document.getElementById(id)!;

describe("select-to-read buttons (2026-12-01)", () => {
  let queueStops = 0;
  let queueDrops = 0;
  let chat = "tinker:a";
  let reader: ReturnType<typeof initVoiceReader>;
  beforeEach(async () => {
    release = null; // a reader left by the case before must not be woken by this one
    voiceless.on = false;
    spoken.length = 0;
    stops.n = 0;
    queueStops = 0;
    queueDrops = 0;
    chat = "tinker:a";
    document.body.innerHTML = `
      <span id="tb-voice-ctl" hidden><span id="vc-prev" hidden></span><span id="vc-play" hidden></span><span id="vc-next" hidden></span><span id="vc-stop"></span></span>
      <div id="messages"><div data-key="u:1"><div class="msg assistant"><p>One alpha.</p><p>Two beta.</p><p>Three gamma.</p></div></div></div>`;
    Element.prototype.scrollIntoView = () => undefined;
    Range.prototype.getBoundingClientRect = () =>
      ({ bottom: 10, left: 10, width: 20, top: 0, right: 30, height: 10 }) as DOMRect;
    focused.length = 0;
    released.n = 0;
    reader = initVoiceReader({
      messages: () => $("messages"),
      stopQueue: () => queueStops++,
      dropQueue: () => queueDrops++,
      session: () => chat,
      focus: (el, mode) => focused.push(`${mode}:${(el.textContent ?? "").slice(0, 5)}`),
      released: () => released.n++,
      rowKey: (n) => n.closest("[data-key]")?.getAttribute("data-key") ?? null,
      rowByKey: (k) => document.querySelector(`[data-key="${k}"]`),
    });
    // select "beta" in the second paragraph, then press the floating play button
    const text = document.querySelectorAll("p")[1].firstChild!;
    const r = document.createRange();
    r.setStart(text, 4);
    r.setEnd(text, 8);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    // The reader decides 200 ms after the LAST selection event, and the simulated page sends its own one later,
    // so wait for the decision: a fixed 260 ms was too short on a busy machine (2026-12-04).
    await vi.waitFor(() => expect(reader.selState()).not.toBeNull(), { timeout: 5000 });
  });

  it("shows play under a selection; pressing it reads from the selected word with all four controls", async () => {
    expect($("sel-read").hidden).toBe(false);
    $("sel-read").click();
    await tick();
    expect(spoken).toEqual(["beta."]);
    expect(queueStops).toBe(1);
    expect(reader.active()).toBe(true);
    expect($("tb-voice-ctl").hidden).toBe(false);
    expect([$("vc-prev").hidden, $("vc-play").hidden, $("vc-next").hidden]).toEqual([
      false,
      false,
      false,
    ]);
    expect($("vc-play").textContent).toBe("⏸");
    expect(document.querySelectorAll("p")[1].classList.contains("voice-reading-para")).toBe(true);
  });

  it("pause keeps the place and turns into play; play goes on; next and previous jump paragraphs", async () => {
    $("sel-read").click();
    await tick();
    $("vc-play").click(); // pause
    await tick();
    expect($("vc-play").textContent).toBe("▶");
    expect(document.querySelectorAll("p")[1].classList.contains("voice-reading-para")).toBe(true);
    expect($("tb-voice-ctl").hidden).toBe(false);
    $("vc-play").click(); // play again
    await tick();
    expect($("vc-play").textContent).toBe("⏸");
    expect(spoken[spoken.length - 1]).toBe("beta.");
    $("vc-next").click();
    await tick();
    expect(spoken[spoken.length - 1]).toBe("Three gamma.");
    expect(document.querySelectorAll("p")[2].classList.contains("voice-reading-para")).toBe(true);
    $("vc-prev").click();
    await tick();
    $("vc-prev").click();
    await tick();
    expect(spoken[spoken.length - 1]).toBe("One alpha.");
    expect(document.querySelectorAll("p")[0].classList.contains("voice-reading-para")).toBe(true);
  });

  it("a paragraph with no voice stops the reading on it with ▶ shown, instead of running on in silence (2026-12-07)", async () => {
    voiceless.on = true;
    $("sel-read").click();
    await tick();
    await tick();
    expect(spoken).toEqual(["beta."]); // the next paragraphs were not run through
    expect(reader.active()).toBe(true);
    expect($("tb-voice-ctl").hidden).toBe(false);
    expect($("vc-play").textContent).toBe("▶");
    expect(document.querySelectorAll("p")[1].classList.contains("voice-reading-para")).toBe(true);
    expect(reader.pressState()).toMatchObject({ button: "selection", effect: "reading starts" });
  });

  it("records the last ⏸/⏹ press and what it reached, for the page snapshot (2026-12-07)", async () => {
    $("sel-read").click();
    await tick();
    $("vc-play").click();
    expect(reader.pressState()).toMatchObject({ button: "play", effect: "reading held" });
    $("vc-stop").click();
    expect(reader.pressState()).toMatchObject({ button: "stop", effect: "reading" });
  });

  it("stop silences, clears the highlight and the selection, and hides the controls", async () => {
    $("sel-read").click();
    await tick();
    $("vc-stop").click();
    await tick();
    expect(stops.n).toBeGreaterThan(0);
    expect(document.querySelector(".voice-reading-para")).toBeNull();
    expect($("tb-voice-ctl").hidden).toBe(true);
    expect(reader.active()).toBe(false);
    expect(getSelection()!.isCollapsed).toBe(true);
  });

  it("while purple lines are read, stop alone shows and cancels the queue", async () => {
    reader.queueLine(true);
    expect($("tb-voice-ctl").hidden).toBe(false);
    expect($("vc-play").hidden).toBe(false); // a purple line can be paused (2026-12-01)
    expect($("vc-prev").hidden).toBe(true);
    $("vc-stop").click();
    expect(queueDrops).toBe(1);
    expect($("tb-voice-ctl").hidden).toBe(true);
  });

  it("space holds a reading in place and goes on from there, without making the paragraph again (2026-12-01)", async () => {
    holds.length = 0;
    $("sel-read").click();
    await tick();
    const key = (k: string) =>
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }),
      );
    key(" ");
    expect(holds).toEqual(["pause"]);
    expect($("vc-play").textContent).toBe("▶");
    key(" ");
    await tick();
    expect(holds).toEqual(["pause", "resume"]);
    expect(spoken).toEqual(["beta."]); // the same sound went on; nothing was spoken anew
    expect($("vc-play").textContent).toBe("⏸");
  });

  it("on a purple line space pauses and goes on, and the arrows leave its speed alone (2026-12-01)", async () => {
    holds.length = 0;
    rate.v = 1;
    reader.queueLine(true);
    const key = (k: string) =>
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }),
      );
    key(" ");
    expect(holds).toEqual(["pause"]);
    expect($("vc-play").textContent).toBe("▶");
    key(" ");
    expect(holds).toEqual(["pause", "resume"]);
    expect($("vc-play").textContent).toBe("⏸");
    key("ArrowRight");
    expect(rate.v).toBe(1);
    reader.queueLine(false);
  });

  it("leaving the chat stops the voice and hides its buttons; coming back reads that paragraph again (2026-12-01)", async () => {
    $("sel-read").click();
    await tick();
    expect(spoken).toEqual(["beta."]);
    chat = "tinker:b";
    reader.tabChanged();
    await tick();
    expect(stops.n).toBeGreaterThan(0);
    expect($("tb-voice-ctl").hidden).toBe(true);
    expect(reader.active()).toBe(false); // the other chat's spoken lines may play
    expect(document.querySelector(".voice-reading-para")).toBeNull();
    // the other chat's spoken line takes ⏹; pressing it drops that chat's lines, not the paused reading
    reader.queueLine(true);
    expect($("tb-voice-ctl").hidden).toBe(false);
    expect($("vc-play").hidden).toBe(false); // its own line can be paused
    expect($("vc-next").hidden).toBe(true);
    $("vc-stop").click();
    expect(queueDrops).toBe(1);
    chat = "tinker:a";
    reader.tabChanged();
    await tick();
    expect(spoken).toEqual(["beta.", "beta."]); // from the start of the paragraph he left
    expect($("tb-voice-ctl").hidden).toBe(false);
    expect($("vc-play").textContent).toBe("⏸");
    expect(document.querySelectorAll("p")[1].classList.contains("voice-reading-para")).toBe(true);
  });

  it("a reading paused by hand stays paused when he leaves and comes back", async () => {
    $("sel-read").click();
    await tick();
    $("vc-play").click(); // pause
    chat = "tinker:b";
    reader.tabChanged();
    chat = "tinker:a";
    reader.tabChanged();
    await tick();
    expect(spoken).toEqual(["beta."]);
    expect($("vc-play").textContent).toBe("▶");
    expect($("tb-voice-ctl").hidden).toBe(false);
  });

  it("asks the page to bring a paragraph into view, and never scrolls by itself (2026-12-01)", async () => {
    let scrolled = 0;
    Element.prototype.scrollIntoView = () => {
      scrolled++;
    };
    $("sel-read").click();
    await tick();
    expect(focused).toEqual(["start:Two b"]);
    $("vc-next").click();
    await tick();
    expect(focused.at(-1)).toBe("jump:Three");
    $("vc-stop").click();
    await tick();
    expect(released.n).toBeGreaterThan(0);
    expect(scrolled).toBe(0);
  });

  it("finds its paragraph again when a redraw replaces the row, by the row's key", async () => {
    $("sel-read").click();
    await tick();
    document.querySelector('[data-key="u:1"]')!.innerHTML =
      '<div class="msg assistant"><p>One alpha.</p><p>Two beta.</p><p>Three gamma.</p><p>Four delta.</p></div>';
    expect(reader.current()).toBeNull();
    reader.repainted();
    expect(reader.current()?.textContent).toBe("Two beta.");
    expect(document.querySelectorAll("p")[1].classList.contains("voice-reading-para")).toBe(true);
  });

  it("finds it by its words when the row came back under another key (a turn ended)", async () => {
    $("sel-read").click();
    await tick();
    $("messages").innerHTML =
      '<div data-key="oc:9"><div class="msg assistant"><p>A new first line of enough words.</p><p>One alpha, a paragraph of enough words.</p></div></div>' +
      '<div data-key="oc:10"><div class="msg assistant"><p>One alpha.</p><p>Two beta.</p><p>Three gamma.</p></div></div>';
    reader.repainted();
    expect(reader.current()).toBeNull(); // "beta." alone is too short to name a paragraph
  });

  it("records why the last selection got no ▶, for the page snapshot (2026-12-01)", async () => {
    expect(reader.selState()).toMatchObject({ shown: true, reason: "shown" });
    $("messages").insertAdjacentHTML(
      "afterbegin",
      `<div class="msg user"><p>my own prompt</p></div>`,
    );
    const t = document.querySelector(".msg.user p")!.firstChild!;
    const r = document.createRange();
    r.setStart(t, 0);
    r.setEnd(t, 6);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
    await vi.waitFor(() => expect(reader.selState()?.shown).toBe(false), { timeout: 5000 });
    expect($("sel-read").hidden).toBe(true);
    expect(reader.selState()).toMatchObject({
      shown: false,
      reason: "not an answer",
      where: "div.msg.user",
    });
  });

  it("keys: space pauses and plays, down/up jump paragraphs, right/left change the speed (2026-12-01)", async () => {
    const key = (k: string, target: EventTarget = document.body) => {
      const ev = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
      target.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    $("sel-read").click();
    await tick();
    expect(key(" ")).toBe(true);
    expect($("vc-play").textContent).toBe("▶");
    key(" ");
    await tick();
    expect($("vc-play").textContent).toBe("⏸");
    key("ArrowDown");
    await tick();
    expect(spoken[spoken.length - 1]).toBe("Three gamma.");
    key("ArrowUp");
    await tick();
    expect(spoken[spoken.length - 1]).toBe("beta.");
    rate.v = 1;
    key("ArrowRight");
    key("ArrowRight");
    expect(rate.v).toBe(1.2);
    key("ArrowLeft");
    expect(rate.v).toBe(1.1);
    expect($("vc-rate").textContent).toBe("1.1×");
    const box = document.createElement("textarea");
    document.body.appendChild(box);
    expect(key(" ", box)).toBe(false); // typing a space in a box is never a pause
    expect($("vc-play").textContent).toBe("⏸");
  });
});
