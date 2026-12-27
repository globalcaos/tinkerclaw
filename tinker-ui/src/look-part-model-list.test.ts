import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest, setLookApp } from "./look-integrations.js";
import { orderPicks, quickPicks, readPicks, registerModelList } from "./look-part-model-list.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";

// Look part modelList (2026-12-22, from Zen's page (Mia), INVENTORY rows 26 and 27): the model choice as a list, Auto
// first and then strongest first, quick buttons above the effort, grey swatches but the chosen one. Every press goes
// to the page's own chip, so its click handler decides as it always did.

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

const chip = (idx: number, id: string | null, name: string, extra = "", cls = "") =>
  `<button type="button" class="model-btn${cls}" role="radio" aria-checked="${idx === chosen ? "true" : "false"}" data-model-idx="${idx}"` +
  `${id ? ` data-look-model="${id}"` : ""} data-hover-name="${name}"${extra}>` +
  `<svg class="eeg-model-chip" width="40" height="12"></svg><span class="model-btn-text">${name}</span></button>`;
let chosen = 0;
function panelHtml(): string {
  return (
    `<div class="model-group open" data-section="models"><div class="model-group-body">
      <div class="model-row" data-look-model="a/sonnet"><span class="model-name">Sonnet</span><span class="model-index-col">50</span></div>
      <div class="model-row" data-look-model="a/opus"><span class="model-name">Opus</span><span class="model-index-col">70</span></div>
      <div class="model-row" data-look-model="b/grok"><span class="model-name">Grok</span><span class="model-index-col">60</span></div>
    </div></div>
    <div class="model-group open" data-section="thinking"><div class="model-group-body">
      <div class="model-think-slider-row"><span class="model-slider-caption">EFFORT</span></div>
      <div class="model-force-slider-row model-selector-row"><span class="model-slider-caption">MODEL</span>
        <div class="model-btn-group" role="radiogroup">` +
    chip(0, null, "Auto", ' data-hover-note="Thalamus picks the model for each turn."') +
    chip(1, "a/sonnet", "Sonnet 5") +
    chip(2, "a/opus", "Opus 5.5", "", " model-btn-exhausted") +
    chip(3, "b/grok", "Grok 4.6") +
    '<button type="button" class="model-btn model-btn-unroutable model-btn-exhausted">Far</button>' +
    `</div><div class="thal-sug-line model-auto-summary">Auto runs Opus</div></div></div></div>`
  );
}

let panel: HTMLElement;
let tokens: Record<string, number> = {};
let pressed: string[] = [];
function repaint(): void {
  panel.innerHTML = panelHtml();
  lookSlots.modelPanel.paint({ panel, tokens7d: tokens });
}

let undo: () => void;
beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  now = base;
  chosen = 0;
  publishLook(now, true);
  setLookApp(app);
  tokens = { "a/sonnet": 900_000, "b/grok": 4_000_000, "a/opus": 9_000_000 };
  pressed = [];
  document.body.innerHTML = '<div id="budget-panel"></div>';
  panel = document.getElementById("budget-panel")!;
  // The page's own handler: delegated on the panel, it reads the chip's index and draws the panel again.
  panel.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>(".model-btn[data-model-idx]");
    if (!btn) return;
    pressed.push(btn.dataset.modelIdx!);
    if (!btn.classList.contains("model-btn-exhausted")) {
      chosen = Number(btn.dataset.modelIdx);
      repaint();
    }
  });
  undo = registerModelList();
  lookSlots.modelPanel.ready(repaint);
  repaint();
});
afterEach(() => {
  undo();
  resetLookPartsForTest();
  resetLookSlotsForTest();
});

const names = (sel: string) =>
  [...panel.querySelectorAll<HTMLElement>(sel)].map(
    (b) => b.firstChild?.textContent?.trim() ?? b.textContent,
  );

describe("the readers", () => {
  it("reads only the chips the page's handler can select, with the score of their row", () => {
    const picks = readPicks(panel, tokens);
    expect(picks.map((p) => p.idx)).toEqual(["0", "1", "2", "3"]);
    expect(picks.map((p) => p.score)).toEqual([undefined, 50, 70, 60]);
    expect(picks[2].off).toBe(true);
    expect(picks[0]).toMatchObject({
      id: null,
      chosen: true,
      note: "Thalamus picks the model for each turn.",
    });
  });

  it("a model reported under codex and openai-codex gets its whole week", () => {
    const box = document.createElement("div");
    box.innerHTML = `<div class="model-selector-row">${chip(5, "openai-codex/astra", "Astra 6.3")}</div>`;
    const [astra] = readPicks(box, { "openai-codex/astra": 5_916_000, "codex/astra": 630_000 });
    expect(astra).toMatchObject({ id: "openai-codex/astra", tokens: 6_546_000 });
  });

  it("orders Auto first, then the strongest", () => {
    expect(orderPicks(readPicks(panel, tokens)).map((p) => p.idx)).toEqual(["0", "2", "3", "1"]);
  });

  it("quick picks: Auto and the most used that can be used now; the strongest while no use is known", () => {
    const ordered = orderPicks(readPicks(panel, tokens));
    expect(quickPicks(ordered)).toMatchObject({ used: true });
    expect(quickPicks(ordered).picks.map((p) => p.idx)).toEqual(["0", "3", "1"]);
    const none = orderPicks(readPicks(panel, {}));
    expect(quickPicks(none)).toMatchObject({ used: false });
    expect(quickPicks(none).picks.map((p) => p.idx)).toEqual(["0", "3", "1"]);
  });
});

describe("the list", () => {
  it("off, the picker is exactly as the page drew it", () => {
    expect(panel.innerHTML).toBe(panelHtml());
    expect(panel.querySelector(".look-ml, .look-ml-quick")).toBeNull();
  });

  it("on: quick buttons, then the effort, then the list; the page's chips stay in place", () => {
    setLook({}, { modelList: true });
    const body = panel.querySelector('[data-section="thinking"] > .model-group-body')!;
    expect([...body.children].map((c) => c.className)).toEqual([
      "look-ml-quick",
      "model-think-slider-row",
      "look-ml",
      "model-force-slider-row model-selector-row",
    ]);
    expect(panel.querySelectorAll(".model-btn-group .model-btn")).toHaveLength(5);
    expect(names(".look-ml-row .look-ml-name")).toEqual([
      "Auto",
      "Opus 5.5",
      "Grok 4.6",
      "Sonnet 5",
    ]);
    const auto = panel.querySelector<HTMLElement>(".look-ml-row")!;
    expect(auto.classList.contains("rec")).toBe(true);
    expect(auto.classList.contains("on")).toBe(true);
    expect(auto.querySelector("small")!.textContent).toBe(
      "Recommended · Thalamus picks the model for each turn.",
    );
    const opus = panel.querySelectorAll<HTMLElement>(".look-ml-row")[1];
    expect(opus.classList.contains("off")).toBe(true);
    expect(opus.querySelector(".look-ml-iq")!.textContent).toBe("70");
    expect(panel.querySelector(".look-ml-quick-h")!.textContent).toBe("Most used, last 7 days");
    expect(names(".look-ml-q")).toEqual(["Auto", "Grok 4.6", "Sonnet 5"]);
  });

  it("a press reaches the page's own chip once, and the list follows the choice", () => {
    setLook({}, { modelList: true });
    panel.querySelectorAll<HTMLElement>(".look-ml-row")[2].click(); // Grok
    expect(pressed).toEqual(["3"]);
    const on = panel.querySelector<HTMLElement>(".look-ml-row.on")!;
    expect(on.dataset.lookPick).toBe("3");
    expect(on.getAttribute("aria-checked")).toBe("true");
    panel.querySelector<HTMLElement>('.look-ml-q[data-look-pick="1"]')!.click(); // Sonnet, a quick button
    expect(pressed).toEqual(["3", "1"]);
    expect(panel.querySelector<HTMLElement>(".look-ml-row.on")!.dataset.lookPick).toBe("1");
  });

  it("a spent model is pressed like on the page: the page's own handler decides (here it refuses)", () => {
    setLook({}, { modelList: true });
    panel.querySelectorAll<HTMLElement>(".look-ml-row")[1].click(); // Opus, crossed out
    expect(pressed).toEqual(["2"]);
    expect(panel.querySelector<HTMLElement>(".look-ml-row.on")!.dataset.lookPick).toBe("0");
  });

  it("each swatch is the chip's own drawing; the chosen row alone carries `on` (grey for the rest is CSS)", () => {
    setLook({}, { modelList: true });
    expect(panel.querySelectorAll(".look-ml-row .look-ml-swatch svg.eeg-model-chip")).toHaveLength(
      4,
    );
    expect(panel.querySelectorAll(".look-ml-row.on")).toHaveLength(1);
  });

  it("in Spanish", () => {
    setLook({ lang: "es" }, { modelList: true });
    expect(names(".look-ml-row .look-ml-name")[0]).toBe("Automático");
    expect(panel.querySelector(".look-ml-row small")!.textContent).toBe(
      "Recomendado · Thalamus elige el modelo en cada turno.",
    );
    expect(panel.querySelector(".look-ml-quick-h")!.textContent).toBe(
      "Los más usados, últimos 7 días",
    );
  });

  it("on → off → on: off is the page's own picker, and each press answers once", () => {
    setLook({}, { modelList: true });
    setLook({}, { modelList: false });
    expect(panel.innerHTML).toBe(panelHtml());
    setLook({}, { modelList: true });
    panel.querySelectorAll<HTMLElement>(".look-ml-row")[2].click();
    expect(pressed).toEqual(["3"]);
    panel.querySelectorAll<HTMLElement>(".look-ml-row")[0].click();
    expect(pressed).toEqual(["3", "0"]);
    expect(panel.querySelectorAll(".look-ml, .look-ml-quick")).toHaveLength(2);
  });
});
