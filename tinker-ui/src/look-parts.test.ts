import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLookSlotsForTest } from "./look-integrations.js";
import {
  applyPartClasses,
  LOOK_PART_GROUPS,
  LOOK_PART_IDS,
  LOOK_PARTS,
  lookChoicesNow,
  lookPart,
  onLookChange,
  onLookParts,
  partsOff,
  readParts,
  resetLookPartsForTest,
  sameParts,
} from "./look-parts.js";
import {
  LOOK_STORAGE_KEY,
  readLookChoices,
  readLookSetting,
  sameChoices,
  saveLookChoices,
} from "./look-settings.js";
import { startLook } from "./look.js";
import { mountSettingsButton } from "./settings-button.js";
import { closeTopbarCard } from "./topbar-card.js";

// The parts of the look (2026-12-22, from Zen's page): a list of 19, each off unless chosen, a body class each, one
// change event. Nothing here may change the page of a reader who switched nothing on.

function memory(initial: Record<string, string> = {}) {
  const kept = new Map(Object.entries(initial));
  return {
    kept,
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
  };
}

const SKELETON = `<div id="app">
  <nav class="sidebar"><button class="nav-btn" data-tab="chat" data-hint="Chat"></button>
    <button class="nav-btn" data-tab="agents" data-hint="Agents"></button><div class="nav-foot" id="nav-foot"></div></nav>
  <div class="topbar"></div>
  <div class="chat-area"><div id="messages"></div>
    <div class="chat-input"><textarea id="chat-textarea" placeholder="Message..."></textarea></div></div></div>`;

const kebab = (id: string) => id.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const partClasses = () => [...document.body.classList].filter((c) => c.startsWith("look-part-"));

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = SKELETON;
  document.body.className = "";
  resetLookPartsForTest();
  resetLookSlotsForTest();
});
afterEach(() => {
  closeTopbarCard();
  vi.restoreAllMocks();
  document.body.className = "";
  resetLookPartsForTest();
  resetLookSlotsForTest();
});

describe("the list of parts", () => {
  it("has the 19 ids of the contract, once each, in five groups of 6, 4, 6, 2 and 1", () => {
    expect(LOOK_PARTS.map((p) => p.id)).toEqual([...LOOK_PART_IDS]);
    expect(new Set(LOOK_PART_IDS).size).toBe(19);
    const count = (g: string) => LOOK_PARTS.filter((p) => p.group === g).length;
    expect(LOOK_PART_GROUPS.map((g) => [g.id, count(g.id)])).toEqual([
      ["top", 6],
      ["left", 4],
      ["right", 6],
      ["box", 2],
      ["look", 1],
    ]);
  });

  it("gives each part the body class look-part-<kebab id>, a label, a hint and its inventory rows", () => {
    for (const part of LOOK_PARTS) {
      expect(part.cls).toBe(`look-part-${kebab(part.id)}`);
      expect(part.label.trim()).not.toBe("");
      expect(part.hint.trim()).not.toBe("");
      expect(part.items.length).toBeGreaterThan(0);
    }
    // Every inventory row a part carries is a row of the inventory (1..45), and no row is carried twice.
    const rows = LOOK_PARTS.flatMap((p) => p.items);
    expect(rows.every((n) => n >= 1 && n <= 45)).toBe(true);
    expect(new Set(rows).size).toBe(rows.length);
  });
});

describe("defaults and storage", () => {
  it("leaves every part off when the install says nothing, and lets the install switch some on", () => {
    expect(readLookSetting(undefined)!.defaults.parts).toEqual(partsOff());
    const parts = readLookSetting({ parts: { topRight: true, nope: true, quietTabs: "yes" } })!
      .defaults.parts;
    expect(parts).toEqual({ ...partsOff(), topRight: true });
  });

  it("keeps only the parts that differ, per person, and reads them back", () => {
    const defaults = readLookSetting({ parts: { lineIcons: true } })!.defaults;
    const store = memory();
    const a = `${LOOK_STORAGE_KEY}@a`;
    saveLookChoices(
      { ...defaults, parts: { ...defaults.parts, topRight: true, lineIcons: false } },
      defaults,
      store,
      a,
    );
    expect(JSON.parse(store.kept.get(a)!)).toEqual({ parts: { topRight: true, lineIcons: false } });
    expect(readLookChoices(defaults, store, a).parts).toEqual({ ...partsOff(), topRight: true });
    // Another person sees the install's parts.
    expect(readLookChoices(defaults, store, `${LOOK_STORAGE_KEY}@b`).parts).toEqual(defaults.parts);
  });

  it("compares the parts one by one, never by object identity", () => {
    const defaults = readLookSetting(undefined)!.defaults;
    const copy = { ...defaults, parts: { ...defaults.parts } };
    expect(copy.parts).not.toBe(defaults.parts);
    expect(sameChoices(copy, defaults)).toBe(true);
    const store = memory();
    saveLookChoices(copy, defaults, store);
    expect(store.kept.get(LOOK_STORAGE_KEY)).toBe("{}");
    expect(sameChoices({ ...copy, parts: { ...copy.parts, paperclip: true } }, defaults)).toBe(
      false,
    );
    expect(sameParts(readParts({ paperclip: true }), readParts({ paperclip: true }))).toBe(true);
  });

  it("never shares the parts object between what was read and the defaults", () => {
    const defaults = readLookSetting(undefined)!.defaults;
    const read = readLookChoices(defaults, memory());
    read.parts.paperclip = true;
    expect(defaults.parts.paperclip).toBe(false);
  });
});

describe("on the page", () => {
  function start(raw: Record<string, unknown> = {}) {
    const look = startLook(readLookSetting(raw)!, () => {});
    look.setPerson(null);
    look.mount();
    mountSettingsButton(document.getElementById("nav-foot")!, {
      text: look.text,
      fillLook: look.fillMenu,
      openConfig: () => {},
    });
    return look;
  }
  const press = (id: string) => (document.getElementById(id) as HTMLButtonElement).click();

  it("puts no look-part class on the body while no part is on", () => {
    start({ theme: "linen", detail: "projects", emblem: "eclipse" });
    expect(partClasses()).toEqual([]);
  });

  it("a switch in the card puts its part on and off, with its class and one change event each time", () => {
    const look = start();
    const seen: Array<[boolean, boolean]> = [];
    onLookChange((prev, next) => seen.push([prev.parts.quietTabs, next.parts.quietTabs]));
    const parts: string[][] = [];
    onLookParts((changed) => parts.push(changed));
    document.getElementById("nav-settings")!.click();
    press("look-part-quietTabs");
    expect(lookPart("quietTabs")).toBe(true);
    expect(partClasses()).toEqual(["look-part-quiet-tabs"]);
    expect(look.choices().parts.quietTabs).toBe(true);
    expect(JSON.parse(localStorage.getItem(LOOK_STORAGE_KEY)!)).toEqual({
      parts: { quietTabs: true },
    });
    press("look-part-quietTabs");
    expect(partClasses()).toEqual([]);
    expect(seen).toEqual([
      [false, true],
      [true, false],
    ]);
    expect(parts).toEqual([["quietTabs"], ["quietTabs"]]);
  });

  it("starts with the install's parts on, without an event", () => {
    const fired = vi.fn();
    onLookChange(fired);
    start({ parts: { noTicketRail: true } });
    expect(partClasses()).toEqual(["look-part-no-ticket-rail"]);
    expect(lookChoicesNow()!.parts.noTicketRail).toBe(true);
    expect(fired).not.toHaveBeenCalled();
  });

  it("a listener that throws does not stop the others", () => {
    start();
    vi.spyOn(console, "error").mockImplementation(() => {});
    onLookChange(() => {
      throw new Error("boom");
    });
    const after = vi.fn();
    onLookChange(after);
    document.getElementById("nav-settings")!.click();
    press("look-part-paperclip");
    expect(after).toHaveBeenCalledTimes(1);
  });

  it("the four install settings are switches of the card too, and change at once", () => {
    const look = start({ lang: "es" });
    document.getElementById("nav-settings")!.click();
    press("look-model-colors");
    press("look-open-at-latest");
    press("look-emblem");
    expect(look.choices()).toMatchObject({
      modelColors: "price",
      openAtLatest: true,
      emblem: "eclipse",
    });
    expect(document.body.classList.contains("look-eclipse")).toBe(true);
    expect(
      document.querySelector('.settings-choice[data-value="es"]')!.getAttribute("aria-checked"),
    ).toBe("true");
    press("settings-ui-lang");
    document.querySelector<HTMLButtonElement>('.settings-choice[data-value="en"]')!.click();
    expect(
      document.querySelector('.settings-choice[data-value="en"]')!.getAttribute("aria-checked"),
    ).toBe("true");
    expect(look.choices().lang).toBe("en");
    expect(look.text("Send")).toBe("Send");
  });

  it("applyPartClasses takes off a class whose part went off", () => {
    applyPartClasses({ ...partsOff(), lineIcons: true });
    expect(partClasses()).toEqual(["look-part-line-icons"]);
    applyPartClasses(partsOff());
    expect(partClasses()).toEqual([]);
  });
});

describe("the install's schema", () => {
  const root = path.join(__dirname, "..", "..", "extensions", "tinkerclaw-tinker");

  it("lists every part, and only those, in look.parts and in a preset's choices, in both copies", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "openclaw.plugin.json"), "utf8"));
    const look = manifest.configSchema.properties.look.properties;
    expect(Object.keys(look.parts.properties)).toEqual([...LOOK_PART_IDS]);
    expect(look.parts.additionalProperties).toBe(false);
    expect(Object.keys(look.presets.items.properties.choices.properties.parts.properties)).toEqual([
      ...LOOK_PART_IDS,
    ]);
    // The code's copy (index.ts) shares one object for both; page-settings.test.ts compares the rest of it.
    const code = readFileSync(path.join(root, "index.ts"), "utf8");
    const block = code.slice(
      code.indexOf("const LOOK_PARTS_SCHEMA = {"),
      code.indexOf("};", code.indexOf("const LOOK_PARTS_SCHEMA")),
    );
    expect([...block.matchAll(/(\w+): \{ type: "boolean" as const \}/g)].map((m) => m[1])).toEqual([
      ...LOOK_PART_IDS,
    ]);
  });
});
