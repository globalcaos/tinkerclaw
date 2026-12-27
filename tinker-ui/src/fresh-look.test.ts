import { describe, expect, it } from "vitest";
import { FRESH_LOOK_MS, isFreshLook, mayFreshSwap, trackLook } from "./fresh-look.js";

// A window and a document that only carry events: enough for the look tracker.
function fakePage() {
  const win = new EventTarget() as unknown as Window;
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  }) as unknown as Document & {
    visibilityState: string;
  };
  return { win, doc };
}

describe("fresh look (phone kept copy, 26 Dec 07:49)", () => {
  it("an untouched page shown 3 s ago may swap to the new build at once", () => {
    let t = 1_000_000;
    const { win, doc } = fakePage();
    const look = trackLook(win, doc, () => t);
    t += 3_000;
    expect(isFreshLook(look, t)).toBe(true);
  });

  it("waits once he touched, typed or scrolled in this look", () => {
    for (const type of [
      "pointerdown",
      "keydown",
      "wheel",
      "touchmove",
      "input",
      "blur",
      "paste",
      "drop",
    ]) {
      let t = 1_000_000;
      const { win, doc } = fakePage();
      const look = trackLook(win, doc, () => t);
      t += 1_000;
      win.dispatchEvent(new Event(type));
      expect(isFreshLook(look, t), type).toBe(false);
    }
  });

  it("waits after the first seconds even untouched", () => {
    let t = 1_000_000;
    const { win, doc } = fakePage();
    const look = trackLook(win, doc, () => t);
    t += FRESH_LOOK_MS;
    expect(isFreshLook(look, t)).toBe(false);
  });

  it("coming back into view starts a new look", () => {
    let t = 1_000_000;
    const { win, doc } = fakePage();
    const look = trackLook(win, doc, () => t);
    win.dispatchEvent(new Event("pointerdown"));
    t += 3_600_000; // an hour in the pocket
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(isFreshLook(look, t)).toBe(false);
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    t += 500;
    expect(isFreshLook(look, t)).toBe(true);
  });
});

describe("fresh swap once per build (slow door, kept copy again)", () => {
  function memStore() {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
    };
  }
  it("a second fresh swap away from the same build within a minute is refused", () => {
    const store = memStore();
    expect(mayFreshSwap(store, "assets/index-OLD.js", 0)).toBe(true);
    expect(mayFreshSwap(store, "assets/index-OLD.js", 5_000)).toBe(false);
  });
  it("another build, or a minute later, may swap again", () => {
    const store = memStore();
    expect(mayFreshSwap(store, "assets/index-OLD.js", 0)).toBe(true);
    expect(mayFreshSwap(store, "assets/index-NEW.js", 1_000)).toBe(true);
    expect(mayFreshSwap(store, "assets/index-NEW.js", 62_000)).toBe(true);
  });
  it("blocked storage means no fresh swap", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {},
    };
    expect(mayFreshSwap(broken, "assets/index-OLD.js", 0)).toBe(false);
  });
});
