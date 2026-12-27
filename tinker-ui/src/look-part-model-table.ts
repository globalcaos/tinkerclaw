// Look part modelTable (2026-12-22, from Zen's page (Mia), INVENTORY row 25): the MODELS list as a table. Each row of
// "Smart models" and "More models" gets four columns, under a header: price, quota left, tokens of the last 7 days
// and status. Only the first five rows show until "Show N more"; the choice is kept in this browser.
//
// Every value comes from what the page already drew or holds: the price from the row's cost column, the quota from
// its bars, the status from its badges, classes and `data-look-spent` (the page's own `usage.exhausted`, so a bar at
// 100 % that paid extra usage still covers is not red), the tokens from the page's sessions.usage week (modelPanel
// slot, `tokens7d`, summed per canonical id and read by the row's `data-look-model`). A value with no data shows a
// dash, never a 0.
//
// The panel is drawn again from scratch on each paint and when the part goes on or off (look-integrations.ts paint
// slot), so this only adds to a fresh panel and has nothing to undo. Styles: styles/look-part-c.css.
import { type Dispose, lookApp, lookSlots } from "./look-integrations.js";
import { lookChoicesNow } from "./look-parts.js";
import { blendedListPrice, type PriceTier, priceTiers } from "./model-price-colors.js";
import { type UiLang, uiLangInfo } from "./ui-lang-packs.js";

/** How many rows of "Smart models" show before "Show N more". */
export const FIRST_ROWS = 5;
const ALL_KEY = "tinker-look-model-table-all";
const DASH = "—";

const say = (english: string): string => lookApp()?.text(english) ?? english;

/** A model id with one provider name per route: the page treats codex and openai-codex as one (model-usage.ts). */
export function canonModelId(id: string): string {
  return id.startsWith("codex/") ? `openai-codex/${id.slice("codex/".length)}` : id;
}

/** The week of tokens summed per canonical model id, so a model reported under two provider names counts whole. */
export function weekByModel(
  tokens7d: Readonly<Record<string, number>> | undefined,
): Record<string, number> {
  const week: Record<string, number> = {};
  for (const [id, n] of Object.entries(tokens7d ?? {})) {
    const key = canonModelId(id);
    week[key] = (week[key] ?? 0) + n;
  }
  return week;
}

/** The languages that write 1,5 rather than 1.5. */
const DECIMAL_COMMA: ReadonlySet<UiLang> = new Set(["es", "pt-BR", "fr", "de"]);

/** Compact token count for the model table. Empty counts use a dash. */
export function formatTokens(n: number | null | undefined, lang: UiLang = "en"): string {
  if (!n || !Number.isFinite(n) || n <= 0) {
    return DASH;
  }
  const one = (x: number) => x.toFixed(1).replace(".", DECIMAL_COMMA.has(lang) ? "," : ".");
  if (n >= 1e9) {
    return `${one(n / 1e9)} B`;
  }
  if (n >= 1e7) {
    return `${Math.round(n / 1e6)} M`;
  }
  if (n >= 1e5) {
    return `${one(n / 1e6)} M`;
  }
  return `${Math.max(1, Math.round(n / 1e3))} k`;
}

/** The blended list price of a row in $ per Mtok, from its cost column; null when the page knows none. */
export function rowListPrice(row: Element): number | null {
  const col = row.querySelector<HTMLElement>(".usage-cost-col");
  if (!col) {
    return null;
  }
  const listed = col.dataset.listPrice;
  if (listed != null && listed !== "" && Number.isFinite(Number(listed))) {
    return Number(listed);
  }
  const hint = col.dataset.hint ?? "";
  const out = /out \$([\d.]+)/.exec(hint);
  if (!out) {
    return null;
  }
  const inp = /in \$([\d.]+)/.exec(hint);
  return blendedListPrice([inp ? Number(inp[1]) : null, Number(out[1])]);
}

/** The highest share used of the row's quota windows (0–100), "off" when its route is not connected, null if none. */
export function rowQuotaUsed(row: Element): number | "off" | null {
  const wrap = row.querySelector<HTMLElement>(".usage-bars-wrap");
  if (!wrap) {
    return null;
  }
  if (wrap.classList.contains("usage-disconnected")) {
    return "off";
  }
  // The live account's two windows: the first two fills, whether as two bars or as one split bar.
  const widths = [...wrap.querySelectorAll<HTMLElement>(".usage-bar-fill")]
    .slice(0, 2)
    .map((f) => Number.parseFloat(f.style.width))
    .filter((w) => Number.isFinite(w));
  return widths.length ? Math.min(100, Math.max(...widths)) : null;
}

export type RowStatus = { kind: "live" | "ok" | "off"; text: string; hint: string };

/** Can the row's model be used now? Red ("off") only when it cannot; "spent" is the page's own flag, not the bar. */
export function rowStatus(row: Element, used: number | "off" | null): RowStatus {
  const badge = row.querySelector<HTMLElement>(".model-error-badge");
  if (badge) {
    return { kind: "off", text: "Limit reached", hint: badge.dataset.hint ?? "" };
  }
  if (
    row.querySelector(".model-unroutable-tag") ||
    row.classList.contains("model-row-unroutable")
  ) {
    return { kind: "off", text: "Cannot be used", hint: "No connected service runs it now" };
  }
  if (used === "off") {
    return { kind: "off", text: "Not connected", hint: "Its sign-in or its service is down" };
  }
  if (row.hasAttribute("data-look-spent")) {
    return { kind: "off", text: "Quota spent", hint: "It comes back when its quota resets" };
  }
  if (row.classList.contains("model-live")) {
    return { kind: "live", text: "In use", hint: "Agents are using it now" };
  }
  return { kind: "ok", text: "Available", hint: "It can be used now" };
}

const TIER_WORD: Record<PriceTier, string> = {
  cheap: "Cheap",
  mid: "Mid",
  expensive: "Expensive",
  none: "No price",
};
const TIER_MARK: Record<PriceTier, string> = {
  cheap: "€",
  mid: "€€",
  expensive: "€€€",
  none: DASH,
};

function cell(row: Element, cls: string): HTMLElement {
  let c = row.querySelector<HTMLElement>(`:scope > .${cls}`);
  if (!c) {
    c = row.ownerDocument.createElement("span");
    c.className = cls;
    row.append(c);
  }
  return c;
}

function readAll(): boolean {
  try {
    return localStorage.getItem(ALL_KEY) === "1";
  } catch {
    return false;
  }
}
function writeAll(all: boolean): void {
  try {
    localStorage.setItem(ALL_KEY, all ? "1" : "0");
  } catch {
    // A browser without storage keeps the choice until the next paint only.
  }
}

/** Draws the table on a freshly painted models panel. */
export function paintModelTable(
  panel: HTMLElement,
  tokens7d: Readonly<Record<string, number>> | undefined,
  repaint: () => void = () => paintModelTable(panel, tokens7d, repaint),
): void {
  const lang = lookChoicesNow()?.lang ?? "en";
  const smart = panel.querySelector<HTMLElement>('.model-group[data-section="models"]');
  const more = panel.querySelector<HTMLElement>('.model-group[data-section="more-models"]');
  const bodies = [smart, more]
    .map((g) => g?.querySelector<HTMLElement>(":scope > .model-group-body"))
    .filter((b): b is HTMLElement => !!b);
  const rows = bodies.flatMap((b) => [...b.querySelectorAll<HTMLElement>(":scope > .model-row")]);
  const tiers = priceTiers(rows.map(rowListPrice));
  const loaded = !!tokens7d && Object.keys(tokens7d).length > 0;
  const week = weekByModel(tokens7d);

  rows.forEach((row, i) => {
    const tier = tiers[i];
    const price = cell(row, "look-mt-price");
    price.textContent = TIER_MARK[tier];
    const costHint = row.querySelector<HTMLElement>(".usage-cost-col")?.dataset.hint ?? "";
    const out = /out \$([\d.]+)\/Mtok/.exec(costHint);
    price.dataset.hint =
      tier === "none"
        ? say("No known price")
        : `${say(TIER_WORD[tier])}${out ? ` · ${say("List price")}: out $${out[1]}/Mtok` : ""}`;

    const used = rowQuotaUsed(row);
    const quota = cell(row, "look-mt-quota");
    const barsHint = row.querySelector<HTMLElement>(".usage-bars-wrap")?.dataset.hint ?? "";
    if (typeof used === "number") {
      const free = Math.round(100 - used);
      const level = row.hasAttribute("data-look-spent") ? " empty" : used >= 65 ? " low" : "";
      quota.className = `look-mt-quota${level}`;
      quota.innerHTML = `<s><i style="width:${free}%"></i></s>`;
      quota.append(say("{n}% free").replace("{n}", String(free)));
      quota.dataset.hint = barsHint;
    } else {
      quota.className = "look-mt-quota";
      quota.textContent = DASH;
      quota.dataset.hint = used === "off" ? barsHint : say("No quota reported");
    }

    const id = row.dataset.lookModel ?? "";
    const n = id ? week[canonModelId(id)] : undefined;
    const tok = cell(row, "look-mt-tok");
    tok.textContent = formatTokens(n, lang);
    tok.dataset.hint =
      n && n > 0
        ? say("{n} tokens in the last 7 days").replace(
            "{n}",
            n.toLocaleString(uiLangInfo(lang).locale),
          )
        : loaded
          ? say("No use in the last 7 days")
          : say("Token counts not loaded yet");

    const status = rowStatus(row, used);
    const st = cell(row, "look-mt-st");
    st.className = `look-mt-st ${status.kind}`;
    st.innerHTML = "<i></i>";
    st.dataset.hint = `${say(status.text)}${status.hint ? `: ${say(status.hint)}` : ""}`;
    row.classList.toggle("look-mt-off", status.kind === "off");
  });

  const first = smart?.querySelector<HTMLElement>(":scope > .model-group-body");
  if (!first || !smart) {
    return;
  }
  first.querySelector(":scope > .look-mt-head")?.remove();
  const head = panel.ownerDocument.createElement("div");
  head.className = "look-mt-head";
  for (const [cls, label] of [
    ["iq", "IQ"],
    ["name", "Model"],
    ["price", "Price"],
    ["quota", "Quota"],
    ["tok", "7 days"],
    ["st", ""],
  ]) {
    const s = panel.ownerDocument.createElement("span");
    s.className = `look-mt-h-${cls}`;
    s.textContent = label ? say(label) : "";
    head.append(s);
  }
  first.prepend(head);

  const smartRows = [...first.querySelectorAll<HTMLElement>(":scope > .model-row")];
  smartRows.forEach((r, i) => r.classList.toggle("look-mt-extra", i >= FIRST_ROWS));
  const moreRows = more ? more.querySelectorAll(".model-row").length : 0;
  const rest = Math.max(0, smartRows.length - FIRST_ROWS) + moreRows;
  first.querySelector(":scope > .look-mt-more")?.remove();
  const few = rest > 0 && !readAll();
  smart.classList.toggle("look-mt-few", few);
  more?.classList.toggle("look-mt-hidden", few);
  if (!rest) {
    return;
  }
  const button = panel.ownerDocument.createElement("button");
  button.type = "button";
  button.className = "look-mt-more";
  button.textContent = few
    ? say("Show {n} more").replace("{n}", String(rest))
    : say("Show only the first {n}").replace("{n}", String(FIRST_ROWS));
  button.addEventListener("click", (ev) => {
    ev.stopPropagation();
    writeAll(few);
    repaint();
  });
  (smartRows[Math.min(FIRST_ROWS, smartRows.length) - 1] ?? head).after(button);
}

export function registerModelTable(): Dispose {
  return lookSlots.modelPanel.register("modelTable", ({ panel, tokens7d }) =>
    paintModelTable(panel, tokens7d),
  );
}

registerModelTable();
