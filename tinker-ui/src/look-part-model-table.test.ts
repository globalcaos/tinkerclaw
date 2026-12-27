import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LookApp, lookSlots, resetLookSlotsForTest, setLookApp } from "./look-integrations.js";
import {
  canonModelId,
  formatTokens,
  paintModelTable,
  registerModelTable,
  rowListPrice,
  rowQuotaUsed,
  rowStatus,
  weekByModel,
} from "./look-part-model-table.js";
import { type LookPartId, partsOff, publishLook, resetLookPartsForTest } from "./look-parts.js";
import { type LookChoices, lookText, readLookSetting } from "./look-settings.js";

// Look part modelTable (2026-12-22, from Zen's page (Mia), INVENTORY row 25): the models as a table with price, quota,
// tokens of 7 days and status, a header, and the first five rows until "more".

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

/**
 * A row as app.ts draws it (renderModelRow), with the model id the page adds while a model part is on, and
 * `data-look-spent` where the page holds its usage as exhausted.
 */
function row(
  id: string,
  score: number,
  opts: {
    price?: string;
    bars?: [number, number] | "off";
    live?: boolean;
    recent?: boolean;
    spent?: boolean;
    badge?: boolean;
  } = {},
): string {
  const bars =
    opts.bars === "off"
      ? '<span class="usage-bars-col"><span class="usage-bars-wrap usage-disconnected" data-hint="x: disconnected"></span></span>'
      : opts.bars
        ? `<span class="usage-bars-col"><span class="usage-bars-wrap" data-hint="5h: ${opts.bars[0]}%\n7d: ${opts.bars[1]}%">` +
          `<span class="usage-bar"><span class="usage-bar-fill" style="width:${opts.bars[0]}%"></span></span>` +
          `<span class="usage-bar"><span class="usage-bar-fill" style="width:${opts.bars[1]}%"></span></span></span></span>`
        : '<span class="usage-bars-col"></span>';
  return (
    `<div class="model-row${opts.live ? " model-live" : ""}${opts.recent ? " model-recent" : ""}" data-look-model="${id}"${opts.spent ? ' data-look-spent=""' : ""}>` +
    `<span class="model-name-col"><span class="model-name">${id}</span>${opts.badge ? '<span class="model-error-badge" data-hint="limit until 9:00">limit</span>' : ""}</span>` +
    `<span class="model-index-col">${score}</span>${bars}` +
    `<span class="usage-cost-col" data-hint="${opts.price ?? "1.00× Luna · €0.53/M"}"></span></div>`
  );
}
const SMART = [
  row("a/one", 70, { price: "in $5 · out $25/Mtok", bars: [20, 34], live: true }),
  row("a/two", 68, { price: "in $3 · out $15/Mtok", bars: [100, 40], spent: true }),
  row("b/three", 66, { price: "out $6/Mtok" }),
  row("c/four", 64, { price: "in $0.1 · out $0.4/Mtok", bars: "off" }),
  row("c/five", 62, { badge: true }),
  row("d/six", 60, { price: "in $1 · out $4/Mtok" }),
  row("d/seven", 58),
].join("");
const MORE = [row("e/eight", 40), row("e/nine", 38)].join("");
const panelHtml = (more: string) => `<div class="model-list">
  <div class="model-group open" data-section="models"><div class="model-group-label">SMART MODELS</div><div class="model-group-body">${SMART}</div></div>
  <div class="model-group" data-section="more-models"><div class="model-group-label">MORE MODELS</div><div class="model-group-body">${more}</div></div>
</div>`;
const PANEL = panelHtml(MORE);

let panel: HTMLElement;
let tokens: Record<string, number> = {};
let drawn = PANEL;
function repaint(): void {
  panel.innerHTML = drawn;
  lookSlots.modelPanel.paint({ panel, tokens7d: tokens });
}
const cellOf = (id: string, cls: string) =>
  panel.querySelector<HTMLElement>(`.model-row[data-look-model="${id}"] > .${cls}`)!;

let undo: () => void;
beforeEach(() => {
  resetLookPartsForTest();
  resetLookSlotsForTest();
  localStorage.clear();
  now = base;
  publishLook(now, true);
  setLookApp(app);
  tokens = { "a/one": 3_400_000, "b/three": 52_000 };
  drawn = PANEL;
  document.body.innerHTML = '<div id="budget-panel"></div>';
  panel = document.getElementById("budget-panel")!;
  undo = registerModelTable();
  lookSlots.modelPanel.ready(repaint);
  repaint();
});
afterEach(() => {
  undo();
  resetLookPartsForTest();
  resetLookSlotsForTest();
});

describe("the readers", () => {
  it("formatTokens: a dash for nothing, never a 0", () => {
    expect(formatTokens(null)).toBe("—");
    expect(formatTokens(0)).toBe("—");
    expect(formatTokens(undefined)).toBe("—");
    expect(formatTokens(52_000)).toBe("52 k");
    expect(formatTokens(400)).toBe("1 k");
    expect(formatTokens(3_400_000)).toBe("3.4 M");
    expect(formatTokens(3_400_000, "es")).toBe("3,4 M");
    expect(formatTokens(12_000_000)).toBe("12 M");
    expect(formatTokens(1_200_000_000)).toBe("1.2 B");
  });

  it("weekByModel: a model reported as codex and as openai-codex counts once, whole", () => {
    expect(canonModelId("codex/gpt-x")).toBe("openai-codex/gpt-x");
    expect(canonModelId("openai-codex/gpt-x")).toBe("openai-codex/gpt-x");
    expect(canonModelId("openai/gpt-x")).toBe("openai/gpt-x");
    expect(canonModelId("claude-code/codex/x")).toBe("claude-code/codex/x");
    expect(weekByModel({ "openai-codex/gpt-x": 5_916, "codex/gpt-x": 630, "a/one": 7 })).toEqual({
      "openai-codex/gpt-x": 6_546,
      "a/one": 7,
    });
    expect(weekByModel(undefined)).toEqual({});
  });

  it("rowListPrice: the listed price first, else in/out blended 3:1, else 0.4 × out, else none", () => {
    const el = (html: string) => {
      const d = document.createElement("div");
      d.innerHTML = html;
      return d.firstElementChild!;
    };
    expect(rowListPrice(el(row("x/a", 1, { price: "in $3 · out $15/Mtok" })))).toBe(6);
    expect(rowListPrice(el(row("x/a", 1, { price: "out $6/Mtok" })))).toBeCloseTo(2.4);
    expect(rowListPrice(el(row("x/a", 1)))).toBeNull();
    expect(
      rowListPrice(
        el(
          '<div class="model-row"><span class="usage-cost-col" data-list-price="9.5" data-hint="out $1/Mtok"></span></div>',
        ),
      ),
    ).toBe(9.5);
  });

  it("rowQuotaUsed and rowStatus: red only for what cannot be used", () => {
    const rows = [
      ...(() => {
        const d = document.createElement("div");
        d.innerHTML = SMART;
        return d.children;
      })(),
    ];
    expect(rowQuotaUsed(rows[0])).toBe(34);
    expect(rowQuotaUsed(rows[1])).toBe(100);
    expect(rowQuotaUsed(rows[2])).toBeNull();
    expect(rowQuotaUsed(rows[3])).toBe("off");
    expect(rowStatus(rows[0], 34).kind).toBe("live");
    expect(rowStatus(rows[1], 100)).toMatchObject({ kind: "off", text: "Quota spent" });
    // A full bar the page still uses (paid extra usage, a yielded pin): not red, since the page has no exhausted flag.
    const full = document.createElement("div");
    full.innerHTML = row("x/full", 1, { bars: [100, 40] });
    expect(rowQuotaUsed(full.firstElementChild!)).toBe(100);
    expect(rowStatus(full.firstElementChild!, 100)).toMatchObject({
      kind: "ok",
      text: "Available",
    });
    expect(rowStatus(rows[2], null)).toMatchObject({ kind: "ok", text: "Available" });
    expect(rowStatus(rows[3], "off")).toMatchObject({ kind: "off", text: "Not connected" });
    expect(rowStatus(rows[4], null)).toMatchObject({
      kind: "off",
      text: "Limit reached",
      hint: "limit until 9:00",
    });
  });
});

describe("the table", () => {
  it("off, the panel is exactly as the page drew it", () => {
    expect(panel.innerHTML).toBe(PANEL);
  });

  it("on: four cells a row, a header first, a dash where there is no data", () => {
    setLook({}, { modelTable: true });
    const head = panel.querySelector('[data-section="models"] > .model-group-body > :first-child')!;
    expect(head.className).toBe("look-mt-head");
    expect([...head.children].map((c) => c.textContent)).toEqual([
      "IQ",
      "Model",
      "Price",
      "Quota",
      "7 days",
      "",
    ]);
    expect(cellOf("a/one", "look-mt-tok").textContent).toBe("3.4 M");
    expect(cellOf("b/three", "look-mt-tok").textContent).toBe("52 k");
    expect(cellOf("a/two", "look-mt-tok").textContent).toBe("—");
    expect(cellOf("a/two", "look-mt-tok").dataset.hint).toBe("No use in the last 7 days");
    expect(cellOf("a/one", "look-mt-quota").textContent).toBe("66% free");
    expect(cellOf("a/two", "look-mt-quota").className).toBe("look-mt-quota empty");
    expect(cellOf("b/three", "look-mt-quota").textContent).toBe("—");
    expect(cellOf("a/one", "look-mt-price").textContent).toBe("€€€");
    expect(cellOf("c/four", "look-mt-price").textContent).toBe("€");
    expect(cellOf("d/seven", "look-mt-price").textContent).toBe("—");
    expect(cellOf("a/one", "look-mt-st").className).toBe("look-mt-st live");
    expect(cellOf("a/two", "look-mt-st").className).toBe("look-mt-st off");
    expect(cellOf("b/three", "look-mt-st").className).toBe("look-mt-st ok");
    // A measured zero is different from a missing quota.
    expect(cellOf("a/two", "look-mt-quota").textContent).toBe("0% free");
    expect(cellOf("c/four", "look-mt-quota").textContent).toBe("—");
    for (const cell of panel.querySelectorAll(".look-mt-tok, .look-mt-price")) {
      expect(cell.textContent).not.toMatch(/^0\b/);
    }
  });

  it("a full bar the page still uses is not red; only the page's exhausted flag is", () => {
    drawn = panelHtml(
      row("e/full", 40, { bars: [100, 100] }) +
        row("e/gone", 38, { bars: [100, 100], spent: true }),
    );
    setLook({}, { modelTable: true });
    expect(cellOf("e/full", "look-mt-quota").textContent).toBe("0% free");
    expect(cellOf("e/full", "look-mt-quota").className).toBe("look-mt-quota low");
    expect(cellOf("e/full", "look-mt-st").className).toBe("look-mt-st ok");
    expect(
      panel.querySelector('[data-look-model="e/full"]')!.classList.contains("look-mt-off"),
    ).toBe(false);
    expect(cellOf("e/gone", "look-mt-quota").className).toBe("look-mt-quota empty");
    expect(cellOf("e/gone", "look-mt-st").className).toBe("look-mt-st off");
    expect(
      panel.querySelector('[data-look-model="e/gone"]')!.classList.contains("look-mt-off"),
    ).toBe(true);
  });

  it("a model reported under codex and openai-codex shows its whole week", () => {
    drawn = panelHtml(row("openai-codex/astra", 40));
    tokens = { "openai-codex/astra": 5_916_000, "codex/astra": 630_000 };
    setLook({}, { modelTable: true });
    expect(cellOf("openai-codex/astra", "look-mt-tok").textContent).toBe("6.5 M");
    expect(cellOf("openai-codex/astra", "look-mt-tok").dataset.hint).toBe(
      "6,546,000 tokens in the last 7 days",
    );
  });

  it("before sessions.usage answers, the tokens say so with a dash", () => {
    tokens = {};
    setLook({}, { modelTable: true });
    expect(cellOf("a/one", "look-mt-tok").textContent).toBe("—");
    expect(cellOf("a/one", "look-mt-tok").dataset.hint).toBe("Token counts not loaded yet");
  });

  it("shows the first five until More, and More shows the rest and More models", () => {
    setLook({}, { modelTable: true });
    const smart = panel.querySelector<HTMLElement>('[data-section="models"]')!;
    const more = panel.querySelector<HTMLElement>('[data-section="more-models"]')!;
    const extra = [...smart.querySelectorAll(".model-row.look-mt-extra")].map(
      (r) => (r as HTMLElement).dataset.lookModel,
    );
    expect(extra).toEqual(["d/six", "d/seven"]);
    expect(smart.classList.contains("look-mt-few")).toBe(true);
    expect(more.classList.contains("look-mt-hidden")).toBe(true);
    const button = smart.querySelector<HTMLButtonElement>(".look-mt-more")!;
    expect(button.previousElementSibling!.getAttribute("data-look-model")).toBe("c/five");
    expect(button.textContent).toBe("Show 4 more");
    button.click();
    expect(localStorage.getItem("tinker-look-model-table-all")).toBe("1");
    expect(smart.classList.contains("look-mt-few")).toBe(false);
    expect(more.classList.contains("look-mt-hidden")).toBe(false);
    expect(smart.querySelector(".look-mt-more")!.textContent).toBe("Show only the first 5");
    expect(smart.querySelectorAll(".look-mt-more, .look-mt-head")).toHaveLength(2);
  });

  it("a model in use under More models keeps its row while the rest of More hides", () => {
    drawn = panelHtml(
      [
        row("e/eight", 40),
        row("e/live", 39, { live: true }),
        row("e/recent", 38, { recent: true }),
      ].join(""),
    );
    setLook({}, { modelTable: true });
    const more = panel.querySelector<HTMLElement>('[data-section="more-models"]')!;
    expect(more.classList.contains("look-mt-hidden")).toBe(true);
    const live = more.querySelector<HTMLElement>('[data-look-model="e/live"]')!;
    expect(live.classList.contains("model-live")).toBe(true);
    expect(live.querySelector(".look-mt-st")!.className).toBe("look-mt-st live");
    // The stylesheet hides More's idle rows, and the group only while none of its rows is live or recent.
    const css = readFileSync(path.join(__dirname, "styles", "look-part-c.css"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\s+/g, " ");
    expect(css).toContain(
      "#models-panel .model-group.look-mt-hidden > .model-group-body > .model-row:not(.model-live):not(.model-recent)",
    );
    expect(css).toContain(
      "#models-panel .model-group.look-mt-hidden:not(:has(.model-row.model-live, .model-row.model-recent)) {",
    );
    expect(css).not.toMatch(/\.model-group\.look-mt-hidden\s*[,{]/);
    expect(css).toContain(".model-row.look-mt-extra:not(.model-live):not(.model-recent)");
  });

  it("drawing twice on the same panel adds nothing twice", () => {
    setLook({}, { modelTable: true });
    const once = panel.innerHTML;
    paintModelTable(panel, tokens);
    expect(panel.innerHTML).toBe(once);
  });

  it("in Spanish", () => {
    setLook({ lang: "es" }, { modelTable: true });
    expect(cellOf("a/one", "look-mt-quota").textContent).toBe("66% libre");
    expect(cellOf("a/one", "look-mt-tok").textContent).toBe("3,4 M");
    expect(panel.querySelector(".look-mt-more")!.textContent).toBe("Ver 4 más");
    expect(panel.querySelector(".look-mt-h-iq")!.textContent).toBe("CI");
  });

  it("on → off → on: off is the page's own panel, and each press of More answers once", () => {
    setLook({}, { modelTable: true });
    setLook({}, { modelTable: false });
    expect(panel.innerHTML).toBe(PANEL);
    setLook({}, { modelTable: true });
    const press = () => panel.querySelector<HTMLButtonElement>(".look-mt-more")!.click();
    press();
    expect(localStorage.getItem("tinker-look-model-table-all")).toBe("1");
    press();
    expect(localStorage.getItem("tinker-look-model-table-all")).toBe("0");
    expect(panel.querySelector('[data-section="models"]')!.classList.contains("look-mt-few")).toBe(
      true,
    );
  });
});
