import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountAssistants } from "./assistants.js";
import { type LookApp, lookSlots, resetLookSlotsForTest } from "./look-integrations.js";
import { registerHourGreeting, HOUR_GREETINGS, hourGreeting } from "./look-part-hour-greeting.js";
import {
  FALLBACK_ICON,
  iconOfEmoji,
  LINE_ICON_NAMES,
  lineIconFor,
  paintTabIcons,
  readIconMap,
  registerLineIcons,
  resetLineIconsForTest,
} from "./look-part-line-icons.js";
import { PAPERCLIP_HINT, registerPaperclip } from "./look-part-paperclip.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";

// Lane E of the look's parts (2026-12-22, from Zen's page): the paperclip, the greeting by the hour and the line icons.
// Each part is off unless chosen, leaves the page as it ships while off, and answers once per press after OFF → ON.

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setParts(on: Partial<Record<LookPartId, boolean>>): void {
  now = { ...now, parts: { ...now.parts, ...on } };
  publishLook(now);
}
function setLang(lang: "en" | "es"): void {
  now = { ...now, lang };
  publishLook(now);
}
const app = { text: (s: string) => s } as unknown as LookApp;
const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;
type Configured = Window & { __TINKER_CONFIG?: unknown };

beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  resetLineIconsForTest();
  now = { ...base, parts: partsOff() };
  publishLook(now, true);
});
afterEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  resetLineIconsForTest();
  delete (window as Configured).__TINKER_CONFIG;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("the paperclip (row 31)", () => {
  const BOX = `<div class="chat-input"><textarea id="chat-textarea"></textarea><button type="button" id="rec-btn" class="rec-btn"></button><button type="button" id="send-btn"></button></div>`;
  function ready() {
    document.body.innerHTML = BOX;
    registerPaperclip();
    const host = $(".chat-input");
    lookSlots.composerTools.ready({ app, host });
    return host;
  }

  it("is off by default and leaves the box exactly as it was", () => {
    expect(partsOff().paperclip).toBe(false);
    expect(readLookSetting(undefined)!.defaults.parts.paperclip).toBe(false);
    ready();
    expect(document.getElementById("look-paperclip")).toBeNull();
    expect(document.body.innerHTML).toBe(BOX);
  });

  it("on → off → on: stands after the microphone, one picker per press, its files go to the box like a drop", () => {
    const host = ready();
    const drops: File[][] = [];
    host.addEventListener("drop", (ev) =>
      drops.push(Array.from((ev as DragEvent).dataTransfer!.files)),
    );
    const file = new File(["x"], "brief.pdf", { type: "application/pdf" });
    const pressAndPick = () => {
      const clip = $("#look-paperclip");
      expect(clip.previousElementSibling?.id).toBe("rec-btn");
      const input = $("#look-paperclip-input") as HTMLInputElement;
      const picker = vi.spyOn(input, "click").mockImplementation(() => {});
      clip.click();
      expect(picker).toHaveBeenCalledTimes(1);
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      input.dispatchEvent(new Event("change"));
    };

    setParts({ paperclip: true });
    pressAndPick();
    expect(drops).toEqual([[file]]);

    setParts({ paperclip: false });
    expect(document.body.innerHTML).toBe(BOX);

    setParts({ paperclip: true });
    expect(document.querySelectorAll("#look-paperclip")).toHaveLength(1);
    pressAndPick();
    expect(drops).toEqual([[file], [file]]);
  });

  it("says what it does in the reader's language, and changes with it", () => {
    ready();
    setParts({ paperclip: true });
    expect($("#look-paperclip").title).toBe(PAPERCLIP_HINT);
    setLang("es");
    expect($("#look-paperclip").title).toBe(lookText("es", PAPERCLIP_HINT));
    expect($("#look-paperclip").title).not.toBe(PAPERCLIP_HINT);
    expect($("#look-paperclip").getAttribute("aria-label")).toBe($("#look-paperclip").title);
  });
});

describe("the greeting by the hour (row 33)", () => {
  it("turns at 6, 13 and 21, in English and in Spanish", () => {
    expect(hourGreeting(0, "en")).toBe(HOUR_GREETINGS.night);
    expect(hourGreeting(5, "en")).toBe(HOUR_GREETINGS.night);
    expect(hourGreeting(6, "en")).toBe(HOUR_GREETINGS.morning);
    expect(hourGreeting(12, "en")).toBe(HOUR_GREETINGS.morning);
    expect(hourGreeting(13, "en")).toBe(HOUR_GREETINGS.afternoon);
    expect(hourGreeting(20, "en")).toBe(HOUR_GREETINGS.afternoon);
    expect(hourGreeting(21, "en")).toBe(HOUR_GREETINGS.evening);
    expect(hourGreeting(23, "en")).toBe(HOUR_GREETINGS.evening);
    expect(hourGreeting(9, "es")).toBe("Buenos días. ¿Por dónde empezamos?");
    for (const english of Object.values(HOUR_GREETINGS)) {
      expect(lookText("es", english)).not.toBe(english);
    }
  });

  it("on → off → on: gives the greeting only while on, and the page draws it again at each flip", () => {
    registerHourGreeting(() => new Date(2026, 11, 22, 9, 30));
    const repaint = vi.fn();
    lookSlots.welcome.ready(repaint);
    expect(lookSlots.welcome.decide({ greeting: "Hi" })).toBeUndefined();
    setParts({ hourGreeting: true });
    expect(repaint).toHaveBeenCalledTimes(1);
    expect(lookSlots.welcome.decide({ greeting: "Hi" })).toBe(HOUR_GREETINGS.morning);
    setParts({ hourGreeting: false });
    expect(repaint).toHaveBeenCalledTimes(2);
    expect(lookSlots.welcome.decide({ greeting: "Hi" })).toBeUndefined();
    setParts({ hourGreeting: true });
    expect(repaint).toHaveBeenCalledTimes(3);
    setLang("es");
    expect(lookSlots.welcome.decide({ greeting: "Hi" })).toBe("Buenos días. ¿Por dónde empezamos?");
  });
});

describe("line icons (rows 39, 40)", () => {
  it("picks the install's icon, then the item's own, then a bubble; never a folder", () => {
    const map = readIconMap({ "Regalo Navidad": "tree" });
    expect(lineIconFor("Regalo Navidad", "📖", map)).toBe("tree");
    expect(lineIconFor("Libro", "book", map)).toBe("book");
    expect(lineIconFor("Libro", "📖", map)).toBe("book");
    expect(lineIconFor("Notas", "✏️", map)).toBe("pen");
    expect(lineIconFor("Carpeta", "folder", map)).toBe(FALLBACK_ICON);
    expect(lineIconFor("Carpeta", "📁", map)).toBe(FALLBACK_ICON);
    expect(lineIconFor("Nada", "", map)).toBe("chat");
    expect(iconOfEmoji("📁")).toBeNull();
    expect(LINE_ICON_NAMES).not.toContain("folder");
  });

  it("reads only the install's entries that name a drawing", () => {
    const map = readIconMap({ A: " Book ", B: "nope", " ": "book", C: 3, D: "folder" });
    expect([...map]).toEqual([["A", "book"]]);
    expect(readIconMap(["x"]).size).toBe(0);
    expect(readIconMap(undefined).size).toBe(0);
  });

  it("asks nothing of the slot while off; a project, a tab or an assistant gets a drawing while on, a ⚙ row none", () => {
    registerLineIcons();
    const ask = { kind: "project" as const, name: "Libro", icon: "book" };
    expect(lookSlots.iconFor.decide(ask)).toBeUndefined();
    setParts({ lineIcons: true });
    expect(lookSlots.iconFor.decide(ask)).toBe(
      '<span class="look-line-icon" data-line-icon="book" aria-hidden="true"></span>',
    );
    expect(lookSlots.iconFor.decide({ kind: "card", name: "Voice" })).toBeUndefined();
  });

  it("on → off → on: the tab strip shows drawings while on and is the page's own strip while off", () => {
    (window as Configured).__TINKER_CONFIG = { look: { icons: { "Regalo Navidad": "tree" } } };
    registerLineIcons();
    document.body.innerHTML = `<div id="tab-bar"><div id="tab-bar-scroll"></div></div>`;
    const scroll = $("#tab-bar-scroll");
    const TABS =
      `<div class="tab tab-active"><span class="tab-icon"><span class="tab-icon-glyph" data-project-icon="book">📖</span></span><span class="tab-title">Libro</span></div>` +
      `<div class="tab"><span class="tab-icon"><span class="tab-icon-glyph">🎄</span></span><span class="tab-title">Regalo Navidad</span></div>` +
      `<div class="tab"><span class="tab-icon"><span class="tab-icon-glyph">📁</span></span><span class="tab-title">Cosas</span></div>`;
    // The page's renderer: from scratch, then the slot (app.ts renderTabs).
    const draw = vi.fn(() => {
      scroll.innerHTML = TABS;
      lookSlots.tabStrip.paint({ bar: $("#tab-bar"), scroll, areaMode: true });
    });
    lookSlots.tabStrip.ready(draw);
    draw();
    const original = document.body.innerHTML;
    const icons = () =>
      [...scroll.querySelectorAll<HTMLElement>(".tab-icon-glyph")].map((g) => g.dataset.lineIcon);

    expect(icons()).toEqual([undefined, undefined, undefined]);
    setParts({ lineIcons: true });
    expect(icons()).toEqual(["book", "tree", "chat"]);
    setParts({ lineIcons: false });
    expect(document.body.innerHTML).toBe(original);
    setParts({ lineIcons: true });
    expect(icons()).toEqual(["book", "tree", "chat"]);
    // A paint of its own (a tab added) gives the same answer, never a second one on top.
    paintTabIcons(scroll);
    expect(scroll.querySelectorAll("[data-line-icon]")).toHaveLength(3);
  });

  it("on → off → on: the assistants list gets one drawing per name, and a name still fills the box once", () => {
    registerLineIcons();
    document.body.innerHTML = `<div id="alt-view"></div>`;
    const groups = [
      {
        group: "Books",
        items: [
          { name: "Luna", job: "stories" },
          { name: "Paz", job: "" },
        ],
      },
    ];
    const picks: string[] = [];
    const show = () =>
      mountAssistants($("#alt-view"), groups, "My assistants", (n) => picks.push(n));
    show();
    const original = document.body.innerHTML;
    const icons = () => document.querySelectorAll("#look-assistants .look-line-icon").length;

    expect(icons()).toBe(0);
    setParts({ lineIcons: true });
    expect(icons()).toBe(2);
    setParts({ lineIcons: false });
    expect(icons()).toBe(0);
    expect(document.body.innerHTML).toBe(original);
    setParts({ lineIcons: true });
    expect(icons()).toBe(2);
    show(); // drawn again with the part on: still one each
    expect(icons()).toBe(2);
    ($("#look-assistants > button") as HTMLButtonElement).click();
    expect(picks).toEqual(["Luna"]);
  });

  it("finds the install's icon for the Main area in Spanish too, where its tab reads Principal", () => {
    (window as Configured).__TINKER_CONFIG = { look: { icons: { Main: "tree" } } };
    document.body.innerHTML = `<div class="tabs-scroll">
      <div class="tab area-tab"><span class="tab-icon"><span class="tab-icon-glyph">🏠</span></span><span class="tab-title">Principal</span></div>
      <div class="tab"><span class="tab-icon"><span class="tab-icon-glyph">💬</span></span><span class="tab-title">Principal</span></div>
    </div>`;
    const scroll = $(".tabs-scroll");
    const icons = () =>
      [...scroll.querySelectorAll<HTMLElement>(".tab-icon-glyph")].map((g) => g.dataset.lineIcon);
    setLang("es");
    paintTabIcons(scroll);
    // The area tab is Main; a plain chat tab of that title is only a title.
    expect(icons()[0]).toBe("tree");
    expect(icons()[1]).not.toBe("tree");
    setLang("en");
    scroll.querySelector(".area-tab .tab-title")!.textContent = "Main";
    paintTabIcons(scroll);
    expect(icons()[0]).toBe("tree");
  });
});

describe("the install's look.icons", () => {
  it("is in the schema, a name to a drawing, and its description names exactly the built-in drawings", () => {
    const root = path.join(__dirname, "..", "..", "extensions", "tinkerclaw-tinker");
    const manifest = JSON.parse(readFileSync(path.join(root, "openclaw.plugin.json"), "utf8"));
    const icons = manifest.configSchema.properties.look.properties.icons;
    expect(icons.type).toBe("object");
    expect(icons.additionalProperties.type).toBe("string");
    const listed = (icons.description as string).match(/\(([^)]*)\)\. Unknown/)![1].split(", ");
    expect(listed).toEqual([...LINE_ICON_NAMES]);
  });
});

describe("look-part-e.css", () => {
  const raw = readFileSync(path.join(__dirname, "styles/look-part-e.css"), "utf8");
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/url\("[^"]*"\)/g, "url()");
  const selectors = [...css.matchAll(/([^{}]+)\{/g)].flatMap((m) =>
    m[1].split(/,(?![^(]*\))/).map((s) => s.trim()),
  );

  it("has a drawing for every name, and no folder", () => {
    for (const name of LINE_ICON_NAMES) {
      expect(raw).toContain(`--ll-${name}: url("data:image/svg+xml,`);
      expect(raw).toContain(`[data-line-icon="${name}"] {\n  --look-line: var(--ll-${name});`);
    }
    expect(raw).not.toMatch(/folder/);
  });

  it("changes nothing with its parts off: every rule sits under a part's body class", () => {
    expect(selectors.length).toBeGreaterThan(10);
    expect(selectors.filter((s) => !/^body\.look-part-(paperclip|line-icons)\b/.test(s))).toEqual(
      [],
    );
  });

  it("reaches for classes and ids the page still has", () => {
    const page = readdirSync(__dirname, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => readFileSync(path.join(__dirname, file), "utf8"))
      .join("\n");
    const names = new Set(
      [...css.matchAll(/[.#]([a-z][a-z0-9_-]+)(?=[^{}]*\{)/gi)].map((m) => m[1]),
    );
    expect([...names].filter((name) => !page.includes(name))).toEqual([]);
  });
});
