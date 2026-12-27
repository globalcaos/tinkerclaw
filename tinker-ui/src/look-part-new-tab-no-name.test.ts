import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest, setLookApp } from "./look-integrations.js";
import {
  NEW_TAB_NAME,
  isNewTabName,
  isUnnamedNewTab,
  registerNewTabNoName,
} from "./look-part-new-tab-no-name.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";

// Look part newTabNoName (row 3, from Zen's page): "+" opens a tab named "New tab" at once, no name asked.

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now, false);
}

let lang: "en" | "es" = "en";
const addArea = vi.fn((_label: { name: string; icon?: string }) => "new-tab");
const app = { text: (s: string) => lookText(lang, s), addArea } as unknown as LookApp;
/** What app.ts does on a press of "+": the part's answer, else its own name box. */
const plus = () => lookSlots.newTab.decide({ anchor: document.body }) ?? "name box";

beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  now = base;
  lang = "en";
  publishLook(now, true);
  addArea.mockClear();
  setLookApp(app);
  registerNewTabNoName();
});
afterEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
});

describe("look part newTabNoName", () => {
  it("leaves the name box to the page while off", () => {
    expect(plus()).toBe("name box");
    expect(addArea).not.toHaveBeenCalled();
  });

  it("ON -> OFF -> ON: one new tab per press while on, the name box while off", () => {
    setParts({ newTabNoName: true });
    expect(plus()).toBe(true);
    expect(addArea.mock.calls).toEqual([[{ name: "New tab" }]]);
    setParts({});
    expect(plus()).toBe("name box");
    setParts({ newTabNoName: true });
    expect(plus()).toBe(true);
    expect(addArea).toHaveBeenCalledTimes(2);
  });

  it("names the tab in the reader's language", () => {
    lang = "es";
    setParts({ newTabNoName: true });
    plus();
    expect(addArea).toHaveBeenLastCalledWith({ name: "Nueva" });
  });

  it("knows its own name in either language, whatever the reader's language is now (review finding 7)", () => {
    expect(isNewTabName(NEW_TAB_NAME)).toBe(true);
    expect(isNewTabName("Nueva")).toBe(true);
    expect(isNewTabName("Work")).toBe(false);
  });

  it("knows the tabs it made by their id, even with the part off and after a language switch", () => {
    lang = "es";
    setParts({ newTabNoName: true });
    plus(); // the page gives the tab the id "new-tab"
    lang = "en";
    setParts({});
    expect(isUnnamedNewTab({ id: "new-tab", name: "Nueva" })).toBe(true);
    // Renamed by the reader: no longer a new tab.
    expect(isUnnamedNewTab({ id: "new-tab", name: "Work" })).toBe(false);
  });

  it("takes a tab it did not make for a new tab by its name only while the part is on", () => {
    expect(isUnnamedNewTab({ id: "readers-own", name: "New tab" })).toBe(false);
    setParts({ newTabNoName: true });
    expect(isUnnamedNewTab({ id: "readers-own", name: "New tab" })).toBe(true);
    expect(isUnnamedNewTab({ id: "readers-own", name: "Nueva" })).toBe(true);
  });

  it("does nothing before the page has lent its functions", () => {
    resetLookSlotsForTest(); // also forgets the page's functions
    registerNewTabNoName();
    setParts({ newTabNoName: true });
    expect(plus()).toBe("name box");
  });
});
