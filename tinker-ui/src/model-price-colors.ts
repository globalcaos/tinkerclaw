// The MODELS panel colored by price (plugin config `look.modelColors: "price"`). Each row's stripe, glow and cost
// stroke turn green / amber / red by its price tier, the maker's name sits in small gray text above the model name,
// the brand logo is hidden, and a legend heads the list. "brand" (the default) leaves the panel as it ships.
// The rows say their list price and maker in data attributes of their cost column (app.ts renderCostCol); one pass
// after the panel paints (paintModelPrices) cuts the tiers across every listed row. Styles: styles/model-price.css.
import { type LookLang, lookText } from "./look-settings.js";

export type ModelColors = "brand" | "price";
export type PriceTier = "cheap" | "mid" | "expensive" | "none";

export const PRICE_TIER_COLOR: Record<PriceTier, string> = {
  cheap: "#2E9E5B",
  mid: "#E0A020",
  expensive: "#D64545",
  none: "#8A8A8A",
};

const TIER_LABEL: Record<PriceTier, string> = {
  cheap: "Cheap",
  mid: "Mid",
  expensive: "Expensive",
  none: "No price",
};

/**
 * One number per model from its list price [input, output] in $ per Mtok: input and output blended 3:1. A row whose
 * input price is not published counts 0.4 × output. A subscription's cost with its quota is no list price, so it
 * never comes here: no list price → null (gray).
 */
export function blendedListPrice(
  io: readonly [number | null, number] | null | undefined,
): number | null {
  if (!io) {
    return null;
  }
  const [input, output] = io;
  return input == null ? 0.4 * output : (3 * input + output) / 4;
}

/**
 * The tier of each price, RELATIVE to the others: thirds of the listed models with a known price, by rank, so a price
 * change upstream moves models between tiers but cannot empty one. Equal prices share the tier of the first of them.
 */
export function priceTiers(prices: readonly (number | null)[]): PriceTier[] {
  const known = prices
    .filter((p): p is number => p != null && Number.isFinite(p))
    .toSorted((a, b) => a - b);
  const tiers: PriceTier[] = ["cheap", "mid", "expensive"];
  return prices.map((p) => {
    if (p == null || !Number.isFinite(p)) {
      return "none";
    }
    const rank = known.indexOf(p);
    return tiers[Math.min(2, Math.floor((3 * rank) / known.length))];
  });
}

/** Providers that only ever serve one maker's models. Resellers (openrouter, github-copilot, deepinfra, ollama…) are not here. */
const PROVIDER_MAKER: Record<string, string> = {
  anthropic: "Anthropic",
  "claude-code": "Anthropic",
  openai: "OpenAI",
  "openai-codex": "OpenAI",
  codex: "OpenAI",
  google: "Google",
  "google-gemini-cli": "Google",
  "google-vertex": "Google",
  xai: "xAI",
  moonshot: "Moonshot",
  deepseek: "DeepSeek",
  zai: "Zhipu",
  mistral: "Mistral",
  minimax: "MiniMax",
};

/** The maker by the model's own id, for a reseller's row. First match wins, so the longer names come first. */
const MAKER_BY_NAME: [RegExp, string][] = [
  [/claude|fable|opus|sonnet|haiku/i, "Anthropic"],
  [/gpt|codex|(^|\/)o\d(-|$)/i, "OpenAI"],
  [/gemini|gemma/i, "Google"],
  [/grok/i, "xAI"],
  [/kimi|moonshot/i, "Moonshot"],
  [/deepseek/i, "DeepSeek"],
  [/qwen|qwq/i, "Alibaba"],
  [/glm|z-ai\//i, "Zhipu"],
  [/copilot|(^|\/)phi-/i, "Microsoft"],
  [/mistral|mixtral|devstral|pixtral|codestral/i, "Mistral"],
  [/(^|\/)hy\d|hunyuan|tencent\//i, "Tencent"],
  [/mimo|xiaomi\//i, "Xiaomi"],
  [/minimax/i, "MiniMax"],
  [/muse|llama/i, "Meta"],
  [/nemotron/i, "NVIDIA"],
  [/granite/i, "IBM"],
  [/(^|\/)(ergo|nova)\b|amazon\//i, "Amazon"],
  [/inkling|thinkingmachines\//i, "Thinking Machines"],
  [/(^|\/)(ling|ring)-|inclusionai\//i, "inclusionAI"],
  [/(^|\/)step-?\d|stepfun/i, "StepFun"],
  [/motif/i, "Motif"],
  [/(^|\/)beam-|reflection\//i, "Reflection"],
  [/ernie|baidu\//i, "Baidu"],
  [/solar|upstage\//i, "Upstage"],
  [/(^|\/)command/i, "Cohere"],
  [/jamba/i, "AI21"],
  [/exaone/i, "LG"],
  [/sonar|r1-1776/i, "Perplexity"],
  [/olmo|molmo/i, "Ai2"],
  [/doubao|seed/i, "ByteDance"],
  [/longcat|meituan\//i, "Meituan"],
  [/lfm|liquid\//i, "Liquid"],
];

/** Who made the model: by its provider when that provider serves one maker only, else by the model's id. */
export function modelMaker(modelId: string, provider?: string): string | null {
  const slash = modelId.indexOf("/");
  const owner = provider || (slash > 0 ? modelId.slice(0, slash) : "");
  const byProvider = PROVIDER_MAKER[owner.toLowerCase()];
  if (byProvider) {
    return byProvider;
  }
  const name = slash > 0 ? modelId.slice(slash + 1) : modelId;
  return MAKER_BY_NAME.find(([re]) => re.test(name))?.[1] ?? null;
}

function attr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/**
 * The cost column's attributes for paintModelPrices: the blended list price (absent when unknown) and the maker.
 * Nothing unless the panel is colored by price, so the "brand" panel's HTML stays as it ships.
 */
export function modelPriceAttrs(
  mode: ModelColors | undefined,
  modelId: string,
  provider: string,
  io: readonly [number | null, number] | null,
): string {
  if (mode !== "price") {
    return "";
  }
  const price = blendedListPrice(io);
  const maker = modelMaker(modelId, provider);
  return (
    (price == null ? "" : ` data-list-price="${Number(price.toFixed(4))}"`) +
    (maker ? ` data-maker="${attr(maker)}"` : "")
  );
}

export const PRICE_LEGEND_ID = "model-price-legend";

/**
 * Colors the painted panel's rows by price tier, writes each maker above its model, and puts the legend above the
 * list. Does nothing unless the panel is colored by price.
 */
export function paintModelPrices(
  mode: ModelColors | undefined,
  root: ParentNode,
  lang: LookLang,
): void {
  if (mode !== "price") {
    return;
  }
  const rows = [...root.querySelectorAll<HTMLElement>(".model-row")];
  const cols = rows.map((r) => r.querySelector<HTMLElement>(".usage-cost-col"));
  const prices = cols.map((c) => {
    const raw = c?.dataset.listPrice;
    return raw == null || raw === "" ? null : Number(raw);
  });
  const tiers = priceTiers(prices);
  rows.forEach((row, i) => {
    const color = PRICE_TIER_COLOR[tiers[i]];
    row.classList.add("model-price-tier");
    row.dataset.priceTier = tiers[i];
    row.style.setProperty("--price-tier-color", color);
    for (const [prop, alpha] of [
      ["--glow-color", "80"],
      ["--glow-bg", "18"],
      ["--glow-bg2", "30"],
      ["--glow-border", "50"],
    ]) {
      row.style.setProperty(prop, color + alpha);
    }
    row.querySelector(".cost-stroke line")?.setAttribute("stroke", color);
    const maker = cols[i]?.dataset.maker;
    const name = row.querySelector<HTMLElement>(".model-name");
    if (maker && name && !name.parentElement?.classList.contains("model-maker-name")) {
      const wrap = row.ownerDocument.createElement("span");
      wrap.className = "model-maker-name";
      const label = row.ownerDocument.createElement("span");
      label.className = "model-maker";
      label.textContent = maker;
      name.before(wrap);
      wrap.append(label, name);
    }
  });
  root.querySelector(`#${PRICE_LEGEND_ID}`)?.remove();
  const list = root.querySelector(".model-list");
  if (!list) {
    return;
  }
  const doc = list.ownerDocument;
  const legend = doc.createElement("div");
  legend.id = PRICE_LEGEND_ID;
  for (const tier of ["cheap", "mid", "expensive", "none"] as const) {
    const item = doc.createElement("span");
    const dot = doc.createElement("i");
    dot.style.background = PRICE_TIER_COLOR[tier];
    item.append(dot, lookText(lang, TIER_LABEL[tier]));
    legend.append(item);
  }
  list.before(legend);
}
