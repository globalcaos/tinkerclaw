import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REVEAL_AFTER_MS,
  REVEAL_STILL_MS,
  revealAreaTab,
  revealAreaTabWhenSettled,
} from "./area-tabs.js";

// Lane A of the look's parts (2026-12-22, from Zen's page): its stylesheet changes nothing with every part off, the
// lane is loaded, and the row 5 guard that brings a new tab into view (only while newTabNoName is on, review finding 2).

const src = [
  process.cwd(),
  join(process.cwd(), "tinker-ui", "src"),
  import.meta.dirname ?? "",
].find((p) => p && existsSync(join(p, "look-part-a.ts")))!;

describe("lane A's stylesheet", () => {
  it("hangs every rule from a part's body class, or from the button a part adds", () => {
    const css = readFileSync(join(src, "styles", "look-part-a.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].flatMap((m) =>
      m[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    expect(selectors.length).toBeGreaterThan(10);
    for (const selector of selectors) {
      expect(selector, selector).toMatch(/^body\.look-part-[a-z-]+\b|^body\.phone #look-top-side$/);
    }
  });

  it("noAreaBar zeroes the head height inside a ticket view too (review finding 4)", () => {
    const css = readFileSync(join(src, "styles", "look-part-a.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const body = /body\.look-part-no-area-bar \.chat-area\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(body).toMatch(/--chat-head-h:\s*0px;/);
    expect(body).toMatch(/--th-sub-h:\s*0px;/);
    // mega-view.css sets 46px on .chat-area.tv: the part's selector must outrank it.
    expect(readFileSync(join(src, "styles", "mega-view.css"), "utf8")).toMatch(
      /\.chat-area\.tv\s*\{[^}]*--chat-head-h:\s*46px/,
    );
  });

  it("is loaded with the other lanes, with its stylesheet", () => {
    expect(readFileSync(join(src, "look-part-modules.ts"), "utf8")).toContain(
      'import "./look-part-a.js";',
    );
    expect(readFileSync(join(src, "look-part-a.ts"), "utf8")).toContain(
      'import "./styles/look-part-a.css";',
    );
  });
});

describe("revealAreaTab (row 5)", () => {
  afterEach(() => vi.restoreAllMocks());

  /** A row 400 px wide, and tab b at `left` px of the window. */
  function row(left: number) {
    document.body.innerHTML = `<div id="tab-bar-scroll"><div data-area-id="a"></div><div data-area-id="b"></div></div>`;
    const scroll = document.getElementById("tab-bar-scroll")!;
    const tab = scroll.querySelector<HTMLElement>('[data-area-id="b"]')!;
    const box = (x: number, w: number) =>
      ({ x, y: 0, left: x, right: x + w, top: 0, bottom: 30, width: w, height: 30 }) as DOMRect;
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(box(100, 400));
    vi.spyOn(tab, "getBoundingClientRect").mockReturnValue(box(left, 120));
    const scrolled = vi.fn();
    tab.scrollIntoView = scrolled;
    return { scroll, scrolled };
  }

  it("leaves a tab that is wholly in view alone", () => {
    const { scroll, scrolled } = row(300);
    expect(revealAreaTab(scroll, "b")).toBe(false);
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("brings a tab hidden past the end of the row into view, and says it had to", () => {
    const { scroll, scrolled } = row(450);
    expect(revealAreaTab(scroll, "b")).toBe(true);
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  });

  it("does nothing for a tab that is gone", () => {
    const { scroll, scrolled } = row(450);
    expect(revealAreaTab(scroll, "gone")).toBe(false);
    expect(scrolled).not.toHaveBeenCalled();
  });
});

describe("revealAreaTabWhenSettled (row 5, review finding 2)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Tab b hidden past the end of a 400 px row; `left` is the row's scrollLeft, moved by the test. */
  function hiddenTab() {
    vi.useFakeTimers();
    document.body.innerHTML = `<div id="tab-bar-scroll"><div data-area-id="b"></div></div>`;
    const scroll = document.getElementById("tab-bar-scroll")!;
    // jsdom does no layout: a plain value stands in for the row's scroll position.
    Object.defineProperty(scroll, "scrollLeft", { value: 0, writable: true, configurable: true });
    const tab = scroll.querySelector<HTMLElement>('[data-area-id="b"]')!;
    const box = (x: number, w: number) =>
      ({ x, y: 0, left: x, right: x + w, top: 0, bottom: 30, width: w, height: 30 }) as DOMRect;
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(box(100, 400));
    vi.spyOn(tab, "getBoundingClientRect").mockReturnValue(box(450, 120));
    const scrolled = vi.fn();
    tab.scrollIntoView = scrolled;
    return { scroll, scrolled, get: () => document.getElementById("tab-bar-scroll") };
  }

  it("with the part off (every part off = develop) does nothing at all: no timer, no scroll", () => {
    const { scrolled, get } = hiddenTab();
    const wanted = vi.fn(() => false);
    revealAreaTabWhenSettled(get, "b", wanted);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(REVEAL_AFTER_MS + REVEAL_STILL_MS);
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("brings the tab into view once the row has stayed still for 100 ms", () => {
    const { scrolled, get } = hiddenTab();
    revealAreaTabWhenSettled(get, "b", () => true);
    vi.advanceTimersByTime(REVEAL_AFTER_MS);
    expect(scrolled).not.toHaveBeenCalled();
    vi.advanceTimersByTime(REVEAL_STILL_MS);
    expect(scrolled).toHaveBeenCalledTimes(1);
  });

  it("never cuts into the bar's own smooth scroll: a row still moving is left alone", () => {
    const { scroll, scrolled, get } = hiddenTab();
    revealAreaTabWhenSettled(get, "b", () => true);
    vi.advanceTimersByTime(REVEAL_AFTER_MS);
    scroll.scrollLeft = 40; // develop's smooth scroll is still running
    vi.advanceTimersByTime(REVEAL_STILL_MS);
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("stops when the part goes off, or the tab is no longer the active one, during the wait", () => {
    const { scrolled, get } = hiddenTab();
    let on = true;
    revealAreaTabWhenSettled(get, "b", () => on);
    vi.advanceTimersByTime(REVEAL_AFTER_MS);
    on = false;
    vi.advanceTimersByTime(REVEAL_STILL_MS);
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("logs nothing", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const { get } = hiddenTab();
    revealAreaTabWhenSettled(get, "b", () => true);
    vi.advanceTimersByTime(REVEAL_AFTER_MS + REVEAL_STILL_MS);
    expect(info).not.toHaveBeenCalled();
  });
});
