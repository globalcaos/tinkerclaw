import { describe, expect, it } from "vitest";
import { gwRedialDelayMs } from "./gw-redial";

/** Dials in the first `hours` of an outage, walking the delays the way the close handler does. */
function dialsIn(hours: number, inApp: boolean): number {
  let t = 0;
  let n = 0;
  while (t < hours * 3_600_000) {
    t += gwRedialDelayMs(t, inApp);
    n++;
  }
  return n;
}

describe("gwRedialDelayMs", () => {
  it("keeps the desktop timing: 0.5 s for a minute, then 2 s", () => {
    expect(gwRedialDelayMs(0, false)).toBe(500);
    expect(gwRedialDelayMs(59_999, false)).toBe(500);
    expect(gwRedialDelayMs(60_000, false)).toBe(2_000);
    expect(gwRedialDelayMs(5 * 3_600_000, false)).toBe(2_000);
  });

  it("in the phone app stays fast for 15 s, then grows with the outage up to 60 s", () => {
    expect(gwRedialDelayMs(0, true)).toBe(500);
    expect(gwRedialDelayMs(14_999, true)).toBe(500);
    expect(gwRedialDelayMs(15_000, true)).toBe(3_750);
    expect(gwRedialDelayMs(60_000, true)).toBe(15_000);
    expect(gwRedialDelayMs(240_000, true)).toBe(60_000);
    expect(gwRedialDelayMs(10 * 3_600_000, true)).toBe(60_000);
  });

  it("dials about 1,900 times in the first hour on the desktop rule and under 120 in the app", () => {
    expect(dialsIn(1, false)).toBe(1_890);
    expect(dialsIn(1, true)).toBeLessThan(120);
    // A long night: one dial a minute once settled.
    expect(dialsIn(8, true) - dialsIn(7, true)).toBe(60);
  });
});
