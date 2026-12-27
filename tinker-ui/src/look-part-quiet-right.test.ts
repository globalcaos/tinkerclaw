import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest, setLookApp } from "./look-integrations.js";
import { plainTitle, registerQuietRight } from "./look-part-quiet-right.js";
import {
  LOOK_PARTS,
  type LookPartId,
  partsOff,
  publishLook,
  resetLookPartsForTest,
} from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";
import { UI_SPANISH } from "./ui-lang.js";
import { startUiTranslator } from "./ui-translate.js";

// Look part quietRight (2026-12-22, from Zen's page (Mia), INVENTORY row 23): the right column's titles in plain
// words, no emojis, in the reader's language; everything else is CSS. And lane C's stylesheet and hooks.

const base = readLookSetting(undefined)!.defaults;
let now: LookChoices = base;
function setLook(
  change: Partial<LookChoices>,
  on: Partial<Record<LookPartId, boolean>> = {},
): void {
  now = { ...now, ...change, parts: { ...partsOff(), ...now.parts, ...on } };
  publishLook(now);
}
const app = { text: (s: string) => lookText(now.lang, s) } as unknown as LookApp;

const STATIC = `<div class="rpanel" id="models-panel">
  <div class="rpanel-header rpanel-header--toggle"><span class="rpanel-caret">▾</span> 🕸️ Models <a class="rpanel-doc-link">ⓘ</a></div>
  <div id="budget-panel" class="rpanel-body"></div>
  <div class="model-group" data-section="cache"><div class="model-group-label">💾 CONTEXT WINDOW <span class="model-group-count">3</span></div></div>
</div>
<div class="rpanel"><div class="rpanel-header"><button class="rpanel-header-btn">🌳 RECIPES</button> <span>keep me</span></div></div>`;
const PAINTED = `<div class="model-group open" data-section="models"><div class="model-group-label">SMART MODELS</div></div>
  <div class="model-group" data-section="thinking"><div class="model-group-label">THINKING</div>
  <div class="model-group-body"><div class="model-think-slider-row"><span class="model-slider-caption">EFFORT</span></div></div></div>`;

let host: HTMLElement;
let paints = 0;
function repaint(): void {
  paints++;
  const panel = document.getElementById("budget-panel")!;
  panel.innerHTML = PAINTED;
  lookSlots.modelPanel.paint({ panel });
}
const titles = () =>
  [
    ...host.querySelectorAll(
      ".rpanel-header, .rpanel-header-btn, .model-group-label, .model-slider-caption",
    ),
  ].map((el) =>
    [...el.childNodes]
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => (n as Text).data.trim())
      .filter(Boolean)
      .join("|"),
  );

let undo: () => void;
beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  now = base;
  publishLook(now, true);
  setLookApp(app);
  document.body.innerHTML = `<div class="right-panels">${STATIC}</div>`;
  host = document.querySelector(".right-panels")!;
  undo = registerQuietRight();
  lookSlots.rightColumn.ready({ app, host });
  lookSlots.modelPanel.ready(repaint);
  paints = 0;
  repaint();
});
afterEach(() => {
  undo();
  resetLookPartsForTest();
  resetLookSlotsForTest();
});

describe("plainTitle", () => {
  it("drops the emoji and turns capitals into plain words", () => {
    expect(plainTitle(" 🕸️ Models ")).toBe("Models");
    expect(plainTitle("SMART MODELS")).toBe("Smartest models");
    expect(plainTitle(" 💾 CONTEXT WINDOW ")).toBe("Chat memory");
    expect(plainTitle("THINKING")).toBe("Effort");
    expect(plainTitle(" 📈 EEG ")).toBe("Activity");
  });
  it("leaves a title it does not know, and empties an emoji alone", () => {
    expect(plainTitle(" keep me ")).toBeNull();
    expect(plainTitle(" Loading... ")).toBeNull();
    expect(plainTitle(" 📋 ")).toBe("");
  });
  it("leaves THALAMUS to the stylesheet: app.ts writes it back on every paint", () => {
    expect(plainTitle("THALAMUS ")).toBeNull();
    expect(plainTitle("THALAMUS")).toBeNull();
  });
});

describe("the quiet right column", () => {
  it("off, it changes nothing: not the titles, not the painted panel", () => {
    const before = document.body.innerHTML;
    repaint();
    expect(document.body.innerHTML).toBe(before);
    expect(titles()).toContain("🕸️ Models");
  });

  it("on → off → on: plain titles, then every original back byte for byte, then plain again", () => {
    const original = document.body.innerHTML;
    setLook({}, { quietRight: true });
    expect(paints).toBe(2); // the slot drew the models panel again for the part
    // Page order: the Models header, the painted labels and caption, the cache label, the Recipes header (its own
    // text is only a space; "keep me" sits in a child element and is never touched) and its button.
    expect(titles()).toEqual([
      "Models",
      "Smartest models",
      "Effort",
      "Effort",
      "Chat memory",
      "",
      "Recipes",
    ]);
    expect(document.body.innerHTML).toContain("<span>keep me</span>");
    setLook({}, { quietRight: false });
    expect(document.body.innerHTML).toBe(original);
    setLook({}, { quietRight: true });
    expect(titles()[0]).toBe("Models");
    expect(document.querySelector(".rpanel-caret")!.textContent).toBe("▾");
    expect(document.querySelector(".rpanel-doc-link")!.textContent).toBe("ⓘ");
  });

  it("a fresh paint of the models panel while on is retitled too", () => {
    setLook({}, { quietRight: true });
    repaint();
    expect(document.querySelector('[data-section="models"] .model-group-label')!.textContent).toBe(
      " Smartest models ",
    );
  });

  it("never rewrites the Thalamus title, so the page's own repaint of it does not undo the part", () => {
    host.insertAdjacentHTML(
      "beforeend",
      '<div class="model-group" data-section="thalamus" id="thalamus-panel"><div class="model-group-label">THALAMUS</div></div>',
    );
    const label = host.querySelector<HTMLElement>("#thalamus-panel > .model-group-label")!;
    setLook({}, { quietRight: true });
    expect(label.innerHTML).toBe("THALAMUS");
    // paintThalamusTurn while idle, then a panel paint: the label stays as app.ts wrote it.
    label.innerHTML = 'THALAMUS <span class="thal-off">off · model and effort fixed</span>';
    repaint();
    expect(label.innerHTML).toBe(
      'THALAMUS <span class="thal-off">off · model and effort fixed</span>',
    );
    setLook({ lang: "es" });
    expect(label.firstChild!.textContent).toBe("THALAMUS ");
  });

  it("restores original headings when the language and quiet column switch together", async () => {
    const translator = startUiTranslator(host, UI_SPANISH, { on: false });
    setLookApp({ ...app, sourceText: translator.sourceText });
    const original = titles();
    try {
      translator.set(true);
      setLook({ lang: "es" }, { quietRight: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(titles()).toContain("Modelos");
      translator.set(false);
      setLook({ lang: "en" }, { quietRight: false });
      expect(titles()).toEqual(original);
    } finally {
      translator.stop();
    }
  });

  it("follows the reader's language, and back", () => {
    setLook({}, { quietRight: true });
    setLook({ lang: "es" });
    expect(titles()).toContain("Modelos");
    expect(titles()).toContain("Los más listos");
    expect(titles()).toContain("Memoria de la conversación");
    setLook({ lang: "en" });
    expect(titles()).toContain("Models");
    setLook({}, { quietRight: false });
    expect(titles()).toContain("🕸️ Models");
  });
});

describe("lane C's hooks and stylesheet", () => {
  const css = (file: string) =>
    readFileSync(path.join(__dirname, "styles", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const src = (file: string) => readFileSync(path.join(__dirname, file), "utf8");
  const selectors = (text: string) =>
    text
      .split("}")
      .map((rule) => rule.split("{")[0].trim())
      .filter(Boolean)
      .flatMap((list) => {
        // Only a comma outside :is(), :not() and nested :has() starts another selector.
        const result: string[] = [];
        let depth = 0;
        let start = 0;
        for (let i = 0; i < list.length; i++) {
          if (list[i] === "(") depth++;
          if (list[i] === ")") depth--;
          if (list[i] === "," && depth === 0) {
            result.push(list.slice(start, i).trim());
            start = i + 1;
          }
        }
        result.push(list.slice(start).trim());
        return result;
      });

  it("checks a second selector even after nested functions with commas", () => {
    const nested = "body.example :is(.a, .b, :has(.c, .d))";
    expect(selectors(`${nested}, .leak { display: none; }`)).toEqual([nested, ".leak"]);
  });

  it("every rule hangs from one of lane C's part classes: with them off it changes nothing", () => {
    const mine = LOOK_PARTS.filter((p) =>
      ["quietRight", "modelTable", "modelList"].includes(p.id),
    ).map((p) => p.cls);
    expect(mine).toHaveLength(3);
    const all = selectors(css("look-part-c.css"));
    expect(all.length).toBeGreaterThan(20);
    for (const selector of all) {
      expect(
        mine.some((cls) => selector.startsWith(`body.${cls}`)),
        selector,
      ).toBe(true);
    }
  });

  it("sets the Thalamus title's case in CSS: lowercase, a capital first letter, in block flow for ::first-letter", () => {
    const text = css("look-part-c.css").replace(/\s+/g, " ");
    const label = "body.look-part-quiet-right #thalamus-panel > .model-group-label";
    expect(text).toContain(`${label} { display: block; text-transform: lowercase !important; }`);
    expect(text).toContain(`${label}::before { float: left;`);
    expect(text).toContain(`${label}::first-letter { text-transform: uppercase; }`);
  });

  it("is loaded by the lane's module, and the lane's module by the list app.ts reads", () => {
    expect(src("look-part-c.ts")).toContain('import "./styles/look-part-c.css";');
    for (const part of ["quiet-right", "model-table", "model-list"]) {
      expect(src("look-part-c.ts")).toContain(`import "./look-part-${part}.js";`);
    }
    expect(src("look-part-modules.ts")).toContain('import "./look-part-c.js";');
  });

  it("the models panel's rows and chips name their model only while a part of the slot is on", () => {
    expect(lookSlots.modelPanel.active()).toBe(false);
    setLook({}, { quietRight: true });
    expect(lookSlots.modelPanel.active()).toBe(true);
    setLook({}, { quietRight: false });
    expect(lookSlots.modelPanel.active()).toBe(false);
    // app.ts writes the attribute through one helper that asks the slot, and passes the week of tokens.
    const app = src("app.ts");
    expect(app).toContain("return id && lookSlots.modelPanel.active()");
    expect(app).toContain('? ` data-look-model="${esc(id)}"${spent ? " data-look-spent" : ""}`');
    expect(app).toContain("lookSlots.modelPanel.paint({ panel: el, tokens7d: modelTokensAll })");
    // The two model rows pass the page's own exhausted flag; the chip carries model-btn-exhausted already.
    expect(
      app.match(/\$\{lookModelAttr\((id|modelId)(, usage\?\.exhausted === true)\)\}/g),
    ).toHaveLength(2);
    expect(app.match(/\$\{lookModelAttr\(s\.id\)\}/g)).toHaveLength(1);
  });
});
