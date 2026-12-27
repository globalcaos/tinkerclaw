import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendLookMenuItems,
  type LookApp,
  lookSlots,
  resetLookSlotsForTest,
} from "./look-integrations.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, readLookSetting } from "./look-settings.js";

// The slots the parts of the look fill (2026-12-22). A slot nobody registered on changes nothing; a module runs only
// while its part is on, and switching the part off undoes everything it did.

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>, first = false): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now, first);
}
const app = { text: (s: string) => s } as unknown as LookApp;

beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  now = base;
  publishLook(now, true);
  document.body.innerHTML = `<div class="topbar"><span id="spot"></span></div>
    <div class="nav-foot"><button id="nav-settings">⚙</button></div>`;
});
afterEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  vi.restoreAllMocks();
});

describe("a slot with no module", () => {
  it("leaves the page exactly as it was, whatever the parts", () => {
    const before = document.body.innerHTML;
    lookSlots.topRight.ready({ app, host: document.querySelector(".topbar")! });
    const repaint = vi.fn();
    lookSlots.tabStrip.ready(repaint);
    lookSlots.tabStrip.paint({ bar: document.body, scroll: document.body, areaMode: false });
    setParts({ topRight: true, quietTabs: true });
    expect(lookSlots.newTab.decide({ anchor: document.body })).toBeUndefined();
    expect(lookSlots.tabMenu.items({ kind: "area", id: "a", name: "A" })).toEqual([]);
    expect(repaint).not.toHaveBeenCalled();
    expect(document.body.innerHTML).toBe(before);
  });
});

describe("a mount slot", () => {
  /** A stand-in for lane A's topRight: moves ⚙ to the top bar and counts the clicks it hears. */
  function topRightModule(clicks: { n: number }) {
    return ({ host }: { host: HTMLElement }) => {
      const gear = document.getElementById("nav-settings")!;
      const home = gear.parentElement!;
      const next = gear.nextSibling;
      host.append(gear);
      const count = () => (clicks.n += 1);
      gear.addEventListener("click", count);
      return () => {
        gear.removeEventListener("click", count);
        home.insertBefore(gear, next);
      };
    };
  }

  it("mounts when the part goes on, disposes when it goes off, and answers one click per press each time", () => {
    const clicks = { n: 0 };
    const original = document.body.innerHTML;
    lookSlots.topRight.register("topRight", topRightModule(clicks));
    lookSlots.topRight.ready({ app, host: document.querySelector(".topbar")! });
    expect(lookSlots.topRight.mounted()).toEqual([]);
    const gear = () => document.getElementById("nav-settings")!;

    setParts({ topRight: true });
    expect(gear().parentElement!.className).toBe("topbar");
    gear().click();
    expect(clicks.n).toBe(1);

    setParts({});
    expect(document.body.innerHTML).toBe(original);
    gear().click();
    expect(clicks.n).toBe(1);

    setParts({ topRight: true });
    gear().click();
    expect(clicks.n).toBe(2);
    expect(lookSlots.topRight.mounted()).toEqual(["topRight"]);
  });

  it("waits for ready before mounting, and a change of another part does not remount it", () => {
    const mount = vi.fn(() => () => {});
    setParts({ topRight: true });
    lookSlots.topRight.register("topRight", mount);
    expect(mount).not.toHaveBeenCalled();
    lookSlots.topRight.ready({ app, host: document.body });
    expect(mount).toHaveBeenCalledTimes(1);
    setParts({ topRight: true, quietTabs: true });
    expect(mount).toHaveBeenCalledTimes(1);
  });

  it("disposes a mounted module that is taken off the slot", () => {
    const dispose = vi.fn();
    lookSlots.composerTools.ready({ app, host: document.body });
    setParts({ paperclip: true });
    const off = lookSlots.composerTools.register("paperclip", () => dispose);
    off();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(lookSlots.composerTools.mounted()).toEqual([]);
  });

  it("a module that throws is logged, and the others still mount", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const good = vi.fn();
    lookSlots.rightColumn.register("quietRight", () => {
      throw new Error("boom");
    });
    lookSlots.rightColumn.register("noTicketRail", good);
    lookSlots.rightColumn.ready({ app, host: document.body });
    setParts({ quietRight: true, noTicketRail: true });
    expect(good).toHaveBeenCalledTimes(1);
  });
});

describe("paint, decide and items slots", () => {
  it("a paint slot paints only while its part is on, and has the page redraw when it flips", () => {
    const repaint = vi.fn();
    const paint = vi.fn();
    lookSlots.tabStrip.ready(repaint);
    lookSlots.tabStrip.register("quietTabs", paint);
    const arg = { bar: document.body, scroll: document.body, areaMode: true };
    lookSlots.tabStrip.paint(arg);
    expect(paint).not.toHaveBeenCalled();
    setParts({ quietTabs: true });
    expect(repaint).toHaveBeenCalledTimes(1);
    lookSlots.tabStrip.paint(arg);
    expect(paint).toHaveBeenCalledWith(arg);
    setParts({ quietTabs: true, lineIcons: true });
    expect(repaint).toHaveBeenCalledTimes(1);
    setParts({});
    expect(repaint).toHaveBeenCalledTimes(2);
  });

  it("a decide slot answers only while its part is on; undefined lets the page do as always", () => {
    lookSlots.newTab.register("newTabNoName", () => true);
    lookSlots.iconFor.register("lineIcons", ({ name }) =>
      name === "Book" ? "<svg></svg>" : undefined,
    );
    expect(lookSlots.newTab.decide({ anchor: document.body })).toBeUndefined();
    setParts({ newTabNoName: true, lineIcons: true });
    expect(lookSlots.newTab.decide({ anchor: document.body })).toBe(true);
    expect(lookSlots.iconFor.decide({ kind: "project", name: "Book" })).toBe("<svg></svg>");
    expect(lookSlots.iconFor.decide({ kind: "project", name: "Other" })).toBeUndefined();
  });

  it("every renderer readied on a slot is drawn again when its part flips, each once", () => {
    const projects = vi.fn();
    const other = vi.fn();
    lookSlots.iconFor.ready(projects);
    lookSlots.iconFor.ready(other);
    lookSlots.iconFor.ready(projects);
    lookSlots.iconFor.register("lineIcons", () => undefined);
    setParts({ lineIcons: true });
    expect(projects).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("items are added to a menu in its style, and a press closes the menu before it runs", () => {
    const order: string[] = [];
    lookSlots.tabMenu.register("projectEdit", ({ name }) => [
      { label: `Make ${name} a project`, run: () => order.push("run") },
    ]);
    setParts({ projectEdit: true });
    const menu = document.createElement("div");
    appendLookMenuItems(
      menu,
      lookSlots.tabMenu.items({ kind: "area", id: "a1", name: "Garden" }),
      () => order.push("close"),
    );
    const row = menu.querySelector<HTMLButtonElement>("button.exec-context-item")!;
    expect(row.textContent).toBe("Make Garden a project");
    row.click();
    expect(order).toEqual(["close", "run"]);
  });
});
