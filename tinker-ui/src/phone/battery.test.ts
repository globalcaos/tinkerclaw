// 2026-11-29 — the battery rules of the Tinker page inside the Jarvis app (phone/battery.ts).
import { describe, expect, it } from "vitest";
import {
  appPollTickDue,
  APP_IDLE_POLL_EVERY,
  bottomStripHidden,
  deltaRenderDelay,
  isJarvisApp,
  rightDrawerHidden,
  skipBottomStripRead,
  skipDrawerPanelPaint,
  STREAM_RENDER_MS,
  tabsToPrefetch,
  takeBottomStripStale,
  takeDrawerPanelsStale,
  uiSnapshotAllowed,
} from "./battery";

describe("isJarvisApp", () => {
  it("is true only when the bridge exposes an isApp function", () => {
    expect(isJarvisApp({ JarvisNative: { isApp: () => true } })).toBe(true);
    expect(isJarvisApp({ JarvisNative: { isApp: true } })).toBe(false);
    expect(isJarvisApp({ JarvisNative: {} })).toBe(false);
    expect(isJarvisApp({})).toBe(false);
    expect(isJarvisApp(null)).toBe(false);
    expect(isJarvisApp(undefined)).toBe(false);
  });
});

describe("uiSnapshotAllowed", () => {
  it("always uploads in a browser", () => {
    expect(uiSnapshotAllowed(false, null)).toBe(true);
    expect(uiSnapshotAllowed(false, "0")).toBe(true);
  });
  it("uploads in the app only with the debug flag set to 1", () => {
    expect(uiSnapshotAllowed(true, null)).toBe(false);
    expect(uiSnapshotAllowed(true, "0")).toBe(false);
    expect(uiSnapshotAllowed(true, "true")).toBe(false);
    expect(uiSnapshotAllowed(true, "1")).toBe(true);
  });
});

const classes = (...names: string[]) => ({ contains: (n: string) => names.includes(n) });

describe("rightDrawerHidden", () => {
  it("is hidden in the app in phone mode with the right drawer closed", () => {
    expect(rightDrawerHidden(true, classes("phone"))).toBe(true);
    expect(rightDrawerHidden(true, classes("phone", "phone-left-open"))).toBe(true);
  });
  it("is shown while the right drawer is open or dragged", () => {
    expect(rightDrawerHidden(true, classes("phone", "phone-right-open"))).toBe(false);
    expect(rightDrawerHidden(true, classes("phone", "phone-right-drag"))).toBe(false);
  });
  it("is never hidden in a browser or outside phone mode", () => {
    expect(rightDrawerHidden(false, classes("phone"))).toBe(false);
    expect(rightDrawerHidden(true, classes())).toBe(false);
  });
});

describe("skipDrawerPanelPaint", () => {
  it("remembers a skipped paint until it is taken", () => {
    takeDrawerPanelsStale();
    expect(skipDrawerPanelPaint(true, classes("phone", "phone-right-open"))).toBe(false);
    expect(takeDrawerPanelsStale()).toBe(false);
    expect(skipDrawerPanelPaint(true, classes("phone"))).toBe(true);
    expect(takeDrawerPanelsStale()).toBe(true);
    expect(takeDrawerPanelsStale()).toBe(false);
  });
  it("never skips in a browser", () => {
    expect(skipDrawerPanelPaint(false, classes("phone"))).toBe(false);
    expect(takeDrawerPanelsStale()).toBe(false);
  });
});

describe("bottomStripHidden", () => {
  it("is hidden in the app whenever phone mode is on, whichever drawer is open", () => {
    expect(bottomStripHidden(true, classes("phone"))).toBe(true);
    expect(bottomStripHidden(true, classes("phone", "phone-right-open"))).toBe(true);
    expect(bottomStripHidden(true, classes("phone", "phone-right-drag"))).toBe(true);
    expect(bottomStripHidden(true, classes("phone", "phone-left-open"))).toBe(true);
  });
  it("is never hidden in a browser or outside phone mode", () => {
    expect(bottomStripHidden(false, classes("phone"))).toBe(false);
    expect(bottomStripHidden(false, classes())).toBe(false);
    expect(bottomStripHidden(true, classes())).toBe(false);
  });
});

describe("skipBottomStripRead", () => {
  it("remembers a skipped read until it is taken", () => {
    takeBottomStripStale();
    expect(skipBottomStripRead(true, classes())).toBe(false);
    expect(takeBottomStripStale()).toBe(false);
    expect(skipBottomStripRead(true, classes("phone"))).toBe(true);
    expect(takeBottomStripStale()).toBe(true);
    expect(takeBottomStripStale()).toBe(false);
  });
  it("never skips in a browser", () => {
    expect(skipBottomStripRead(false, classes("phone"))).toBe(false);
    expect(takeBottomStripStale()).toBe(false);
  });
  it("keeps its mark apart from the drawer panels' mark", () => {
    takeDrawerPanelsStale();
    takeBottomStripStale();
    skipBottomStripRead(true, classes("phone", "phone-right-open"));
    expect(takeDrawerPanelsStale()).toBe(false);
    skipDrawerPanelPaint(true, classes("phone"));
    expect(takeBottomStripStale()).toBe(true);
    expect(takeBottomStripStale()).toBe(false);
    expect(takeDrawerPanelsStale()).toBe(true);
  });
});

describe("appPollTickDue", () => {
  it("runs every tick in a browser", () => {
    for (let tick = 1; tick <= 10; tick++) {
      expect(appPollTickDue(false, false, tick)).toBe(true);
    }
  });
  it("runs every tick in the app while something runs", () => {
    for (let tick = 1; tick <= 10; tick++) {
      expect(appPollTickDue(true, true, tick)).toBe(true);
    }
  });
  it("runs every 5th tick in the app when idle", () => {
    const due = [];
    for (let tick = 1; tick <= 15; tick++) {
      if (appPollTickDue(true, false, tick)) {
        due.push(tick);
      }
    }
    expect(due).toEqual([5, 10, 15]);
    expect(APP_IDLE_POLL_EVERY).toBe(5);
  });
});

describe("deltaRenderDelay", () => {
  it("draws at once after a quiet spell", () => {
    expect(deltaRenderDelay(10_000, 0)).toBe(0);
    expect(deltaRenderDelay(1_120, 1_000)).toBe(0);
  });
  it("waits out the rest of the interval inside it", () => {
    expect(deltaRenderDelay(1_000, 1_000)).toBe(STREAM_RENDER_MS);
    expect(deltaRenderDelay(1_050, 1_000)).toBe(70);
    expect(deltaRenderDelay(1_119, 1_000)).toBe(1);
  });
  it("draws at once if the clock went backwards", () => {
    expect(deltaRenderDelay(900, 1_000)).toBe(0);
  });
  it("is 120 ms", () => {
    expect(STREAM_RENDER_MS).toBe(120);
  });
});

describe("tabsToPrefetch", () => {
  const tabs = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("reads every tab ahead in a browser", () => {
    expect(tabsToPrefetch(false, null, tabs, [])).toEqual(tabs);
    expect(tabsToPrefetch(false, "0", tabs, ["b"])).toEqual(tabs);
  });

  it("reads only the unread tabs ahead in the app, in tab order", () => {
    expect(tabsToPrefetch(true, null, tabs, ["c", "a"])).toEqual([{ id: "a" }, { id: "c" }]);
    expect(tabsToPrefetch(true, null, tabs, [])).toEqual([]);
    expect(tabsToPrefetch(true, "0", tabs, ["b"])).toEqual([{ id: "b" }]);
  });

  it("reads every tab ahead in the app when the flag is set", () => {
    expect(tabsToPrefetch(true, "1", tabs, [])).toEqual(tabs);
  });

  it("does not hand back the caller's own array", () => {
    expect(tabsToPrefetch(false, null, tabs, [])).not.toBe(tabs);
  });
});
