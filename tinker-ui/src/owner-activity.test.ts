// FORK 2026-12-13 (response receipts): the glimpse rule's thresholds, with the clock passed in.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  feedScreensPerSecond,
  GLIMPSE,
  GlimpseTracker,
  headVisibleFraction,
  installFeedSpeed,
  noteFeedScroll,
  resetOwnerActivity,
  type GlimpseContext,
} from "./owner-activity.js";

afterEach(() => {
  resetOwnerActivity();
  vi.useRealTimers();
});

const OK: GlimpseContext = { visible: true, focused: true, active: true, screensPerSec: 0 };
const IN = [{ key: "rp:a", fraction: 1 }];

/** Ticks every 250 ms from `from` to `to` (inclusive) with the same context and samples. */
function run(t: GlimpseTracker, from: number, to: number, ctx = OK, samples = IN): void {
  for (let now = from; now <= to; now += 250) {
    t.tick(now, ctx, samples);
  }
}

describe("installFeedSpeed", () => {
  it("listens only to the feed's scroll; presence is the voice tracker's, not a second input listener", () => {
    const win = new EventTarget();
    const doc = new EventTarget();
    Object.assign(win, { document: doc });
    const feed = Object.assign(new EventTarget(), { scrollTop: 0, clientHeight: 800 });
    const add = vi.spyOn(win, "addEventListener");
    const undo = installFeedSpeed(win as unknown as Window, () => feed as unknown as HTMLElement);
    expect(add).not.toHaveBeenCalled();
    const scroll = (top: number) => {
      feed.scrollTop = top;
      doc.dispatchEvent(Object.defineProperty(new Event("scroll"), "target", { value: feed }));
    };
    scroll(0);
    scroll(4_000);
    expect(feedScreensPerSecond()).toBeGreaterThan(GLIMPSE.maxScreensPerSec);
    undo();
    resetOwnerActivity();
    scroll(0);
    scroll(4_000);
    expect(feedScreensPerSecond()).toBe(0);
  });
});

describe("the feed's scroll speed", () => {
  it("is screens per second over the last half second", () => {
    noteFeedScroll(0, 800, 1_000);
    expect(feedScreensPerSecond(1_000)).toBe(0);
    noteFeedScroll(400, 800, 1_250); // half a screen in a quarter second
    expect(feedScreensPerSecond(1_250)).toBe(1); // 0.5 screens / 0.5 s
    noteFeedScroll(1_200, 800, 1_400); // another screen
    expect(feedScreensPerSecond(1_400)).toBe(3);
    expect(feedScreensPerSecond(2_000)).toBe(0); // it stopped
  });
});

describe("headVisibleFraction", () => {
  const view = { top: 0, bottom: 800 };
  it("is the share of the head (at most 240 px) inside the view", () => {
    expect(headVisibleFraction({ top: 100, bottom: 200 }, view)).toBe(1);
    expect(headVisibleFraction({ top: 750, bottom: 850 }, view)).toBe(0.5);
    expect(headVisibleFraction({ top: 900, bottom: 1_000 }, view)).toBe(0);
    // a tall first row: only its top 240 px count, so it can be 100 % in view
    expect(headVisibleFraction({ top: 100, bottom: 3_000 }, view)).toBe(1);
    expect(headVisibleFraction({ top: -120, bottom: 3_000 }, view)).toBe(0.5);
    expect(headVisibleFraction({ top: 10, bottom: 10 }, view)).toBe(0);
  });
});

describe("GlimpseTracker", () => {
  it("fires once after 2.5 s of an unbroken hold, never again for that key", () => {
    const fired: string[] = [];
    const t = new GlimpseTracker((k) => fired.push(k));
    run(t, 0, GLIMPSE.dwellMs - 250);
    expect(fired).toEqual([]);
    t.tick(GLIMPSE.dwellMs, OK, IN);
    expect(fired).toEqual(["rp:a"]);
    run(t, GLIMPSE.dwellMs + 250, 20_000);
    expect(fired).toEqual(["rp:a"]);
    expect(t.has("rp:a")).toBe(true);
  });

  it("below 60 % in view, no glimpse; at 60 % it counts", () => {
    const fired: string[] = [];
    const t = new GlimpseTracker((k) => fired.push(k));
    run(t, 0, 5_000, OK, [{ key: "rp:a", fraction: 0.59 }]);
    expect(fired).toEqual([]);
    run(t, 5_250, 8_000, OK, [{ key: "rp:a", fraction: 0.6 }]);
    expect(fired).toEqual(["rp:a"]);
  });

  it("a fast scroll, a hidden tab, no focus or nobody present: no glimpse", () => {
    for (const ctx of [
      { ...OK, screensPerSec: GLIMPSE.maxScreensPerSec + 0.1 },
      { ...OK, visible: false },
      { ...OK, focused: false },
      { ...OK, active: false },
    ]) {
      const fired: string[] = [];
      const t = new GlimpseTracker((k) => fired.push(k));
      run(t, 0, 10_000, ctx);
      expect(fired, JSON.stringify(ctx)).toEqual([]);
    }
  });

  it("a break in the hold starts the clock again", () => {
    const fired: string[] = [];
    const t = new GlimpseTracker((k) => fired.push(k));
    run(t, 0, 2_000);
    t.tick(2_250, { ...OK, screensPerSec: 5 }, IN); // a flick of the feed
    run(t, 2_500, 4_750);
    expect(fired).toEqual([]);
    t.tick(5_000, OK, IN);
    expect(fired).toEqual(["rp:a"]);
  });

  it("the report leaving the samples breaks the hold; a stall in the ticks breaks it too", () => {
    const fired: string[] = [];
    const t = new GlimpseTracker((k) => fired.push(k));
    run(t, 0, 2_000);
    t.tick(2_250, OK, []);
    run(t, 2_500, 4_750);
    expect(fired).toEqual([]);
    const u = new GlimpseTracker((k) => fired.push(k));
    u.tick(0, OK, IN);
    u.tick(3_000, OK, IN); // 3 s with no tick: a frozen tab is not a look
    expect(fired).toEqual([]);
    run(u, 3_250, 5_750);
    expect(fired).toEqual(["rp:a"]);
  });

  it("two reports in view each fire once", () => {
    const fired: string[] = [];
    const t = new GlimpseTracker((k) => fired.push(k));
    run(t, 0, 3_000, OK, [
      { key: "rp:a", fraction: 1 },
      { key: "rp:b", fraction: 0.8 },
    ]);
    expect(fired.toSorted()).toEqual(["rp:a", "rp:b"]);
  });
});
