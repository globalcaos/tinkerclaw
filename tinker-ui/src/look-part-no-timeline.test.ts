import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest, setLookApp } from "./look-integrations.js";
import { registerNewTabNoName } from "./look-part-new-tab-no-name.js";
import { registerProjectTabs } from "./look-part-project-tabs.js";
import { registerTopRight } from "./look-part-top-right.js";
import {
  type LookPartId,
  applyPartClasses,
  partsOff,
  publishLook,
  resetLookPartsForTest,
} from "./look-parts.js";
import { type LookChoices, readLookSetting } from "./look-settings.js";
import { FLAGS_KEY, getFlag, setFlag } from "./panels/ui-state.js";

// Look part noTimeline (row 9, from Zen's page): stylesheet only since the 2026-12-23 review (finding 1). The bottom row
// closes under body.look-part-no-timeline; the page's durable flag "topbar:timeline" is never written, so OFF needs no
// memory and a cold start that forgets the part (the architect's Chrome clears site data on exit) shows develop's page again.

const src = [
  process.cwd(),
  join(process.cwd(), "tinker-ui", "src"),
  import.meta.dirname ?? "",
].find((p) => p && existsSync(join(p, "look-part-a.ts")))!;
const css = () =>
  readFileSync(join(src, "styles", "look-part-a.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The rule body for this exact selector list, whitespace squeezed. */
function rule(selector: string): string {
  const all = [...css().matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const hit = all.find((m) => m[1].split(",").some((s) => s.trim() === selector));
  return (hit?.[2] ?? "").replace(/\s+/g, " ").trim();
}

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now, false);
  applyPartClasses(now.parts); // look.ts does this on the page
}

beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  localStorage.clear();
  now = base;
  publishLook(now, true);
});
afterEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("look part noTimeline", () => {
  it("has no module: nothing of lane A mounts for it", () => {
    expect(existsSync(join(src, "look-part-no-timeline.ts"))).toBe(false);
    expect(readFileSync(join(src, "look-part-a.ts"), "utf8")).not.toContain("no-timeline");
  });

  it("closes the bottom row as #app.bottom-collapsed does, on the desktop, with and without area tabs", () => {
    expect(rule("body.look-part-no-timeline #rim-timeline")).toContain("display: none !important");
    expect(
      rule("body.look-part-no-timeline:not(.phone):not(.areas-on):not(.look-projects) #app"),
    ).toBe("grid-template-rows: 82px 3fr minmax(0, 0fr);");
    expect(rule("body.look-part-no-timeline.areas-on:not(.phone) #app")).toBe(
      "grid-template-rows: 98px 3fr minmax(0, 0fr);",
    );
    expect(rule("body.look-part-no-timeline #app .context-timeline")).toContain(
      "visibility: hidden;",
    );
    expect(rule("body.look-part-no-timeline #app .bottom-right-panel")).toContain(
      "pointer-events: none;",
    );
    expect(rule("body.look-part-no-timeline:not(.phone) #app .exec-panel")).toBe("bottom: 0;");
  });

  it("ON -> OFF with localStorage cleared between: topbar:timeline and its handle are untouched", () => {
    document.body.innerHTML = `<div id="app"><div class="topbar"><div class="topbar-controls"><div class="toolbox"></div></div></div><button id="rim-timeline"></button></div>`;
    const grid = document.getElementById("app")!;
    // The page's handle, as app.ts mounts it: a press closes the row and writes the durable flag.
    const pressed = vi.fn(() => {
      grid.classList.toggle("bottom-collapsed");
      setFlag("topbar:timeline", !grid.classList.contains("bottom-collapsed"), true);
    });
    document.getElementById("rim-timeline")!.addEventListener("click", pressed);
    const setOpen = vi.fn();
    const app = {
      text: (s: string) => s,
      panel: () => ({ isOpen: () => !grid.classList.contains("bottom-collapsed"), setOpen }),
    } as unknown as LookApp;
    setLookApp(app);
    registerNewTabNoName();
    registerProjectTabs();
    registerTopRight();
    lookSlots.topRight.ready({ app, host: document.querySelector<HTMLElement>(".topbar")! });
    const writes = vi.spyOn(Storage.prototype, "setItem");

    setParts({ noTimeline: true });
    expect(document.body.classList.contains("look-part-no-timeline")).toBe(true);
    localStorage.clear(); // the architect's Chrome, closed and opened again
    setParts({});

    expect(document.body.classList.contains("look-part-no-timeline")).toBe(false);
    expect(pressed).not.toHaveBeenCalled();
    expect(setOpen).not.toHaveBeenCalled();
    expect(grid.className).toBe("");
    expect(writes.mock.calls.filter(([key]) => key === FLAGS_KEY)).toEqual([]);
    expect(getFlag("topbar:timeline", true)).toBe(true);
    expect(lookSlots.topRight.mounted()).toEqual([]);
  });
});
