// Look part modelList (2026-12-22, from Zen's page (Mia), INVENTORY rows 26 and 27): the model choice as a list. Auto,
// the recommended choice, on top; then every model the picker offers, strongest first (appearance-detail.ts
// strongestFirst, by the intelligence score its row in the panel shows). Above the effort row, quick buttons: Auto and
// the four models used most in the last 7 days (the four strongest while no use is known). Each swatch is grey but
// the chosen one's (row 27).
//
// The page's own chip buttons stay in the panel, hidden (styles/look-part-c.css). A press here presses the real chip,
// through the page's own click handler, so pins, the two-tap warning on a spent model and Thalamus's rules stay
// exactly as they are. That handler draws the panel again, and this list with it. The panel is drawn from scratch on
// each paint and when the part goes on or off (look-integrations.ts paint slot): nothing here needs undoing.
import { strongestFirst } from "./appearance-detail.js";
import { type Dispose, lookApp, lookSlots } from "./look-integrations.js";
import { canonModelId, formatTokens, weekByModel } from "./look-part-model-table.js";
import { lookChoicesNow } from "./look-parts.js";

/** How many quick buttons follow Auto. */
export const QUICK = 4;

const say = (english: string): string => lookApp()?.text(english) ?? english;

export type ModelPick = {
  /** The real chip's data-model-idx: what the page's click handler reads. */
  idx: string;
  /** Its model id; null for Auto. */
  id: string | null;
  name: string;
  note: string;
  chosen: boolean;
  /** Crossed out on the page: spent, not connected or out of credit. */
  off: boolean;
  back: string;
  score: number | undefined;
  tokens: number | null;
  swatch: SVGElement | null;
};

/** The chips the page's picker offers, read from the panel: only those its click handler can select. */
export function readPicks(
  panel: ParentNode,
  tokens7d: Readonly<Record<string, number>> | undefined,
): ModelPick[] {
  const week = weekByModel(tokens7d);
  const scores = new Map<string, number>();
  for (const row of panel.querySelectorAll<HTMLElement>(".model-row[data-look-model]")) {
    const n = Number.parseFloat(row.querySelector(".model-index-col")?.textContent ?? "");
    const id = row.dataset.lookModel!;
    if (Number.isFinite(n) && !scores.has(id)) {
      scores.set(id, n);
    }
  }
  return [
    ...panel.querySelectorAll<HTMLButtonElement>(".model-selector-row .model-btn[data-model-idx]"),
  ].map((btn) => {
    const id = btn.dataset.lookModel || null;
    const tokens = id ? (week[canonModelId(id)] ?? 0) : 0;
    return {
      idx: btn.dataset.modelIdx!,
      id,
      name:
        btn.dataset.hoverName ||
        btn.querySelector(".model-btn-text")?.textContent?.trim() ||
        btn.textContent?.trim() ||
        "",
      note: btn.dataset.hoverNote ?? "",
      chosen: btn.getAttribute("aria-checked") === "true",
      off: btn.classList.contains("model-btn-exhausted"),
      back: btn.querySelector(".model-btn-back")?.textContent?.trim() ?? "",
      score: id ? scores.get(id) : undefined,
      tokens: tokens > 0 ? tokens : null,
      swatch: btn.querySelector<SVGElement>("svg.eeg-model-chip"),
    };
  });
}

/** Auto first, then the strongest; equal or unknown scores keep the picker's own order. */
export function orderPicks(picks: readonly ModelPick[]): ModelPick[] {
  return strongestFirst(
    picks,
    (p) => p.id === null,
    (p) => p.score,
  );
}

/** Auto and the most used models of the week that can be used now; the strongest while no use is known. */
export function quickPicks(ordered: readonly ModelPick[]): { used: boolean; picks: ModelPick[] } {
  const auto = ordered.filter((p) => p.id === null);
  const usable = ordered.filter((p) => p.id !== null && !p.off);
  const used = usable
    .filter((p) => p.tokens)
    .toSorted((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0))
    .slice(0, QUICK);
  return used.length
    ? { used: true, picks: [...auto, ...used] }
    : { used: false, picks: [...auto, ...usable.slice(0, QUICK)] };
}

/** Presses the page's own chip with this index (a whole number app.ts writes), as a reader's click would. */
function press(panel: HTMLElement, idx: string): void {
  if (!/^\d+$/.test(idx)) {
    return;
  }
  panel
    .querySelector<HTMLElement>(`.model-selector-row .model-btn[data-model-idx="${idx}"]`)
    ?.click();
}

function pickButton(doc: Document, p: ModelPick, cls: string): HTMLButtonElement {
  const b = doc.createElement("button");
  b.type = "button";
  b.className = cls;
  b.dataset.lookPick = p.idx;
  b.setAttribute("role", "radio");
  b.setAttribute("aria-checked", String(p.chosen));
  b.classList.toggle("on", p.chosen);
  b.classList.toggle("off", p.off);
  return b;
}

/** Draws the list and the quick buttons on a freshly painted models panel. */
export function paintModelList(
  panel: HTMLElement,
  tokens7d: Readonly<Record<string, number>> | undefined,
): void {
  const selector = panel.querySelector<HTMLElement>(".model-selector-row");
  if (!selector?.parentElement) {
    return;
  }
  panel.querySelectorAll(".look-ml, .look-ml-quick").forEach((el) => el.remove());
  const ordered = orderPicks(readPicks(panel, tokens7d));
  if (!ordered.length) {
    return;
  }
  const doc = panel.ownerDocument;
  const lang = lookChoicesNow()?.lang ?? "en";

  const list = doc.createElement("div");
  list.className = "look-ml";
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", say("Model"));
  for (const p of ordered) {
    const row = pickButton(doc, p, "look-ml-row");
    row.classList.toggle("rec", p.id === null);
    const swatch = doc.createElement("span");
    swatch.className = "look-ml-swatch";
    if (p.swatch) {
      swatch.append(p.swatch.cloneNode(true));
    }
    const name = doc.createElement("span");
    name.className = "look-ml-name";
    name.textContent = p.id === null ? say("Auto") : p.name;
    const sub = doc.createElement("small");
    sub.textContent = p.off
      ? `${say("Cannot be used now")}${p.back ? ` · ${p.back}` : ""}`
      : p.id === null
        ? `${say("Recommended")} · ${say(p.note || "Thalamus picks the model for each turn.")}`
        : p.tokens
          ? say("{n} tokens in the last 7 days").replace("{n}", formatTokens(p.tokens, lang))
          : "";
    if (sub.textContent) {
      name.append(sub);
    }
    const iq = doc.createElement("span");
    iq.className = "look-ml-iq";
    iq.textContent = p.score === undefined ? "" : String(p.score);
    row.append(swatch, name, iq);
    row.title = p.name;
    row.addEventListener("click", (ev) => {
      ev.stopPropagation();
      press(panel, p.idx);
    });
    list.append(row);
  }

  const quick = doc.createElement("div");
  quick.className = "look-ml-quick";
  const { used, picks } = quickPicks(ordered);
  const heading = doc.createElement("div");
  heading.className = "look-ml-quick-h";
  heading.textContent = say(used ? "Most used, last 7 days" : "Quick picks");
  quick.append(heading);
  for (const p of picks) {
    const b = pickButton(doc, p, "look-ml-q");
    b.textContent = p.id === null ? say("Auto") : p.name;
    b.title = p.name;
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      press(panel, p.idx);
    });
    quick.append(b);
  }

  // Quick buttons, then the effort, then the list, all where the page's own picker stood.
  const effort = selector.parentElement.querySelector<HTMLElement>(".model-think-slider-row");
  if (effort?.parentElement) {
    effort.before(quick);
    effort.after(list);
  } else {
    selector.before(quick, list);
  }
}

export function registerModelList(): Dispose {
  return lookSlots.modelPanel.register("modelList", ({ panel, tokens7d }) =>
    paintModelList(panel, tokens7d),
  );
}

registerModelList();
