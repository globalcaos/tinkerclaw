import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest, setLookApp } from "./look-integrations.js";
import { registerNewTabNoName } from "./look-part-new-tab-no-name.js";
import { registerProjectTabs } from "./look-part-project-tabs.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, readLookSetting } from "./look-settings.js";

// Look part projectTabs (row 4, from Zen's page): a project goes to its tab, takes over a "New tab", or opens a tab of
// its own; then the page opens the project's chat in it as usual.

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now, false);
}

type Area = { id: string; name: string; icon: string };
let areas: Area[] = [];
let active = "main";
let areaMode = true;
/** The page is leaving a ticket: a new tab comes on screen only after the slide (app.ts showAreaRoot). */
let sliding = false;
let pendingActive: string | null = null;
const openArea = vi.fn((id: string) => {
  active = id;
});
const addArea = vi.fn(({ name, icon }: { name: string; icon?: string }) => {
  const id = `a${areas.length}`;
  areas = [...areas, { id, name, icon: icon ?? "📁" }];
  if (sliding) {
    pendingActive = id;
  } else {
    active = id;
  }
  return id;
});
const renameArea = vi.fn((id: string, change: { name?: string; icon?: string }) => {
  areas = areas.map((a) => (a.id === id ? { ...a, ...change } : a));
});
const app = {
  text: (s: string) => s,
  areaMode: () => areaMode,
  areas: () => areas,
  activeArea: () => active,
  openArea,
  addArea,
  renameArea,
} as unknown as LookApp;

/** What the projects list does on a press (projects.ts): the part's answer, else the page opens the project's chat. */
const opened: Array<{ project: string; area: string }> = [];
const book = { name: "Book", icon: "book" };
function press(project = book): true | "page" {
  const answer = lookSlots.projectOpen.decide({ project });
  if (answer) {
    return answer;
  }
  opened.push({ project: project.name, area: active });
  return "page";
}

beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  now = base;
  publishLook(now, true);
  areas = [{ id: "main", name: "Main", icon: "🏠" }];
  active = "main";
  areaMode = true;
  sliding = false;
  pendingActive = null;
  opened.length = 0;
  vi.clearAllMocks();
  setLookApp(app);
  registerProjectTabs();
  document.body.innerHTML = `<div id="projects-list" hidden><div class="project-row"><button class="project-open" title="Book"></button></div></div>`;
  document.querySelector<HTMLElement>(".project-open")!.addEventListener("click", () => press());
});
afterEach(() => {
  vi.useRealTimers();
  resetLookPartsForTest();
  resetLookSlotsForTest();
});

describe("look part projectTabs", () => {
  it("leaves the press to the page while off", () => {
    expect(press()).toBe("page");
    expect(addArea).not.toHaveBeenCalled();
    expect(opened).toEqual([{ project: "Book", area: "main" }]);
  });

  it("opens a tab of its own, with the project's icon, and the page opens the chat in it", () => {
    setParts({ projectTabs: true });
    expect(press()).toBe("page");
    expect(addArea.mock.calls).toEqual([[{ name: "Book", icon: "📖" }]]);
    expect(opened).toEqual([{ project: "Book", area: "a1" }]);
  });

  it("goes to the tab it already has, and opens nothing else", () => {
    areas.push({ id: "book", name: "Book", icon: "📖" });
    setParts({ projectTabs: true });
    expect(press()).toBe(true);
    expect(openArea).toHaveBeenCalledWith("book");
    expect(addArea).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it("takes over a New tab on screen instead of opening another", () => {
    areas.push({ id: "new", name: "New tab", icon: "📁" });
    active = "new";
    setParts({ projectTabs: true, newTabNoName: true });
    expect(press()).toBe("page");
    expect(renameArea).toHaveBeenCalledWith("new", { name: "Book", icon: "📖" });
    expect(addArea).not.toHaveBeenCalled();
    expect(opened).toEqual([{ project: "Book", area: "new" }]);
  });

  it("takes over a Nueva after the reader switched to English (review finding 7)", () => {
    areas.push({ id: "nueva", name: "Nueva", icon: "📁" });
    active = "nueva";
    setParts({ projectTabs: true, newTabNoName: true });
    press();
    expect(renameArea).toHaveBeenCalledWith("nueva", { name: "Book", icon: "📖" });
    expect(addArea).not.toHaveBeenCalled();
  });

  it("takes over a tab its New tab part made, even with that part off since", () => {
    registerNewTabNoName();
    setParts({ newTabNoName: true });
    lookSlots.newTab.decide({ anchor: document.body }); // "+": a tab named "New tab", now on screen
    expect(active).toBe("a1");
    setParts({ projectTabs: true });
    press();
    expect(renameArea).toHaveBeenCalledWith("a1", { name: "Book", icon: "📖" });
    expect(addArea).toHaveBeenCalledTimes(1);
  });

  it("leaves a tab the reader named New tab alone while the New tab part is off", () => {
    areas.push({ id: "own", name: "New tab", icon: "📁" });
    active = "own";
    setParts({ projectTabs: true });
    press();
    expect(renameArea).not.toHaveBeenCalled();
    expect(addArea).toHaveBeenCalledTimes(1);
  });

  it("leaves the page as it was with the area tabs off", () => {
    areaMode = false;
    setParts({ projectTabs: true });
    expect(press()).toBe("page");
    expect(addArea).not.toHaveBeenCalled();
  });

  it("ON -> OFF -> ON: one tab per press while on, none while off", () => {
    setParts({ projectTabs: true });
    press();
    setParts({});
    active = "main";
    press();
    setParts({ projectTabs: true });
    press(); // the tab of Book exists now: it goes there
    expect(addArea).toHaveBeenCalledTimes(1);
    expect(openArea).toHaveBeenCalledTimes(1);
    expect(opened).toEqual([
      { project: "Book", area: "a1" },
      { project: "Book", area: "main" },
    ]);
  });

  it("waits while the page slides out of a ticket, then lets the chat open in the new tab", () => {
    vi.useFakeTimers();
    sliding = true;
    setParts({ projectTabs: true });
    expect(press()).toBe(true);
    expect(opened).toEqual([]); // not in the tab being left
    vi.advanceTimersByTime(50);
    expect(opened).toEqual([]);
    active = pendingActive!; // the slide ends
    vi.advanceTimersByTime(50);
    expect(opened).toEqual([{ project: "Book", area: "a1" }]);
    expect(addArea).toHaveBeenCalledTimes(1);
  });

  it("stops waiting when the part goes off mid-slide, and the next press runs the tab logic again", () => {
    vi.useFakeTimers();
    sliding = true;
    setParts({ projectTabs: true });
    expect(press()).toBe(true);
    setParts({}); // off during the slide
    active = pendingActive!;
    vi.advanceTimersByTime(2000);
    expect(opened).toEqual([]); // no press of the row once off
    // On again, the Book tab closed meanwhile: a press makes a tab again, nothing left over from the first one.
    areas = areas.filter((a) => a.name !== "Book");
    active = "main";
    sliding = false;
    setParts({ projectTabs: true });
    expect(press()).toBe("page");
    expect(addArea).toHaveBeenCalledTimes(2);
    expect(opened).toEqual([{ project: "Book", area: "a1" }]);
  });

  it("drops its one-time pass right after its own press of the row", () => {
    vi.useFakeTimers();
    sliding = true;
    setParts({ projectTabs: true });
    press();
    active = pendingActive!;
    vi.advanceTimersByTime(50);
    expect(opened).toEqual([{ project: "Book", area: "a1" }]);
    // A later press with the tab there goes to it, as a first press would.
    active = "main";
    expect(press()).toBe(true);
    expect(openArea).toHaveBeenLastCalledWith("a1");
  });

  it("gives up quietly when the new tab never comes on screen", () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    sliding = true;
    setParts({ projectTabs: true });
    press();
    vi.advanceTimersByTime(2000);
    expect(opened).toEqual([]);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
