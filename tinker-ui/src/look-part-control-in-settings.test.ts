import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest, setLookApp } from "./look-integrations.js";
import { registerControlInSettings } from "./look-part-control-in-settings.js";
import {
  LOOK_PARTS,
  type LookPartId,
  partsOff,
  publishLook,
  resetLookPartsForTest,
} from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";

// Look part controlInSettings (2026-12-22, from Zen's page, INVENTORY row 22): no handle on the control panel's rim, a
// "Control panel" row in the ⚙ card. And the left column's stylesheet (rows 12, 20-22) and the row 13 fix.

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...partsOff(), ...on } };
  publishLook(now);
}
let lang: "en" | "es" = "en";
let open: boolean;
let presses: number;
let views: string[];
const app = {
  text: (s: string) => lookText(lang, s),
  showView: (v: string) => views.push(v),
  panel: (name: string) => {
    expect(name).toBe("exec");
    return {
      isOpen: () => open,
      setOpen: (want: boolean) => {
        if (want !== open) {
          presses++;
          open = want;
        }
      },
    };
  },
} as unknown as LookApp;

let undo: () => void;
beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  now = base;
  lang = "en";
  open = false;
  presses = 0;
  views = [];
  publishLook(now, true);
  setLookApp(app);
  undo = registerControlInSettings();
});
afterEach(() => {
  undo();
  resetLookPartsForTest();
  resetLookSlotsForTest();
});

describe("Control panel in the ⚙ card", () => {
  it("ON → OFF → ON: one row while on, none while off; each press opens or closes the panel once", () => {
    expect(lookSlots.card.items({})).toEqual([]);
    setParts({ controlInSettings: true });
    const [row, ...rest] = lookSlots.card.items({});
    expect(rest).toEqual([]);
    expect(row.label).toBe("Control panel");
    expect(row.title).toBe("Tasks, today and activity");
    row.run();
    expect([open, presses]).toEqual([true, 1]);
    expect(views).toEqual(["chat"]);
    row.run();
    expect([open, presses]).toEqual([false, 2]);
    // Closing does not move the reader.
    expect(views).toEqual(["chat"]);
    setParts({});
    expect(lookSlots.card.items({})).toEqual([]);
    setParts({ controlInSettings: true });
    expect(lookSlots.card.items({})).toHaveLength(1);
    lookSlots.card.items({})[0].run();
    expect([open, presses]).toEqual([true, 3]);
  });

  it("in Spanish", () => {
    lang = "es";
    setParts({ controlInSettings: true });
    expect(lookSlots.card.items({})[0]).toMatchObject({
      label: "Panel de control",
      title: "Tareas, hoy y actividad",
    });
  });
});

describe("the left column's stylesheet", () => {
  const css = (file: string) =>
    readFileSync(path.join(__dirname, "styles", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const selectors = (text: string) =>
    text
      .split("}")
      .map((rule) => rule.split("{")[0].trim())
      .filter(Boolean)
      // One line each: the formatter wraps a long selector over several.
      .flatMap((list) => list.split(/,(?![^(]*\))/).map((s) => s.replace(/\s+/g, " ").trim()));

  it("every rule hangs from one of lane B's part classes: with them off it changes nothing", () => {
    const mine = LOOK_PARTS.filter((p) =>
      ["barPages", "projectEdit", "assistantsPop", "controlInSettings"].includes(p.id),
    ).map((p) => p.cls);
    expect(mine).toHaveLength(4);
    const all = selectors(css("look-part-b.css"));
    expect(all.length).toBeGreaterThan(10);
    for (const selector of all) {
      expect(
        mine.some((cls) => selector.startsWith(`body.${cls}`)),
        selector,
      ).toBe(true);
    }
  });

  // Presence checks, as for row 13: jsdom cannot paint, so these say where the rules hang, not what they show.
  it("barPages keeps My assistants in the simple layout's bar, lifted over look.css by an id", () => {
    expect(selectors(css("look-part-b.css"))).toContain(
      'body.look-part-bar-pages.look-simple:not(.phone) .sidebar > :is(#nav-more, .nav-more) > [data-tab="agents"]',
    );
  });

  it("assistantsPop spans the phone's screen instead of standing beside the drawer", () => {
    expect(selectors(css("look-part-b.css"))).toContain(
      "body.look-part-assistants-pop.phone #look-assistants-pop",
    );
  });

  it("is loaded by the lane's module, and the lane's module by the list app.ts reads", () => {
    const src = (file: string) => readFileSync(path.join(__dirname, file), "utf8");
    expect(src("look-part-b.ts")).toContain('import "./styles/look-part-b.css";');
    for (const part of ["project-edit", "assistants-pop", "control-in-settings"]) {
      expect(src("look-part-b.ts")).toContain(`import "./look-part-${part}.js";`);
    }
    expect(src("look-part-modules.ts")).toContain('import "./look-part-b.js";');
  });

  // A presence check: jsdom has no layout, so it cannot prove what the rules paint, only where they hang.
  it("row 13: the mark moves to Projects only behind barPages; projects.css keeps develop's look", () => {
    const gated = selectors(css("look-part-b.css"));
    expect(gated).toContain(
      'body.look-part-bar-pages:not(.phone) #projects-btn[aria-expanded="true"]',
    );
    expect(gated).toContain(
      'body.look-part-bar-pages:not(.phone) .sidebar:has(#projects-btn[aria-expanded="true"]) .nav-btn.nav-active',
    );
    const open = selectors(css("projects.css")).filter((s) =>
      s.includes('#projects-btn[aria-expanded="true"]'),
    );
    expect(open).toEqual(['#projects-btn[aria-expanded="true"]']);
    expect(css("projects.css")).not.toContain(".nav-btn.nav-active");
  });
});
