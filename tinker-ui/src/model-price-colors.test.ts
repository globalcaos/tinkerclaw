import { describe, expect, it } from "vitest";
import { readLookSetting } from "./look-settings.js";
import {
  blendedListPrice,
  modelMaker,
  modelPriceAttrs,
  paintModelPrices,
  PRICE_TIER_COLOR,
  priceTiers,
} from "./model-price-colors.js";

describe("blendedListPrice", () => {
  it("blends input and output 3:1", () => {
    expect(blendedListPrice([2, 10])).toBe(4);
  });

  it("counts 0.4 × output when only the output price is published", () => {
    expect(blendedListPrice([null, 10])).toBe(4);
  });

  it("has no price without a list price", () => {
    expect(blendedListPrice(null)).toBeNull();
  });
});

describe("priceTiers", () => {
  it("cuts the priced models in thirds and leaves the unpriced gray", () => {
    expect(priceTiers([9, null, 1, 5, 2, 8, 4])).toEqual([
      "expensive",
      "none",
      "cheap",
      "mid",
      "cheap",
      "expensive",
      "mid",
    ]);
  });

  it("is relative: a price change upstream moves models, it cannot empty a tier", () => {
    const tiers = priceTiers([100, 200, 300]);
    expect(tiers).toEqual(["cheap", "mid", "expensive"]);
    expect(priceTiers([0.1, 0.2, 0.3])).toEqual(tiers);
  });

  it("gives equal prices the same tier", () => {
    expect(priceTiers([1, 1, 1, 5, 5, 5, 9])).toEqual([
      "cheap",
      "cheap",
      "cheap",
      "mid",
      "mid",
      "mid",
      "expensive",
    ]);
  });

  it("calls a lone priced model cheap, and nothing priced is all gray", () => {
    expect(priceTiers([null, 3])).toEqual(["none", "cheap"]);
    expect(priceTiers([null, null])).toEqual(["none", "none"]);
  });
});

describe("modelMaker", () => {
  it("names the maker by a provider that serves one maker only", () => {
    expect(modelMaker("claude-code/claude-opus-5-5", "claude-code")).toBe("Anthropic");
    expect(modelMaker("openai-codex/gpt-6.2-sol", "openai-codex")).toBe("OpenAI");
    expect(modelMaker("google/gemini-4-neon", "google")).toBe("Google");
    expect(modelMaker("xai/grok-4.7")).toBe("xAI");
  });

  it("names the maker by the model's id behind a reseller", () => {
    expect(modelMaker("openrouter/moonshotai/kimi-k3", "openrouter")).toBe("Moonshot");
    expect(modelMaker("openrouter/z-ai/glm-5.4", "openrouter")).toBe("Zhipu");
    expect(modelMaker("openrouter/qwen/qwen3.7-max", "openrouter")).toBe("Alibaba");
    expect(modelMaker("openrouter/deepseek/deepseek-v4-pro", "openrouter")).toBe("DeepSeek");
    expect(modelMaker("github-copilot/gpt-5.4", "github-copilot")).toBe("OpenAI");
    expect(modelMaker("github-copilot/claude-sonnet-4.6", "github-copilot")).toBe("Anthropic");
    expect(modelMaker("openai/o3", "openai")).toBe("OpenAI");
    expect(modelMaker("openrouter/thinkingmachines/inkling", "openrouter")).toBe(
      "Thinking Machines",
    );
    expect(modelMaker("openrouter/inclusionai/ling-3.2-flash", "openrouter")).toBe("inclusionAI");
  });

  it("names no maker it does not know", () => {
    expect(modelMaker("openrouter/nex-agi/nex-n2-pro", "openrouter")).toBeNull();
  });
});

describe("modelPriceAttrs", () => {
  it("carries the blended price and the maker when the panel is colored by price", () => {
    expect(modelPriceAttrs("price", "openai/gpt-6-sol", "openai", [2, 10])).toBe(
      ' data-list-price="4" data-maker="OpenAI"',
    );
    expect(modelPriceAttrs("price", "openrouter/x/unknown", "openrouter", null)).toBe("");
  });

  it("adds nothing with brand colors or no setting", () => {
    expect(modelPriceAttrs("brand", "openai/gpt-6-sol", "openai", [2, 10])).toBe("");
    expect(modelPriceAttrs(undefined, "openai/gpt-6-sol", "openai", [2, 10])).toBe("");
  });
});

function panel(rows: Array<{ name: string; attrs: string }>): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML =
    '<div class="model-list">' +
    rows
      .map(
        (r) =>
          `<div class="model-row"><span class="model-name-col"><span class="model-provider-icon"></span>` +
          `<span class="model-name">${r.name}</span></span>` +
          `<span class="usage-cost-col"${r.attrs}><svg class="cost-stroke"><line stroke="#123456"/></svg></span></div>`,
      )
      .join("") +
    "</div>";
  return el;
}

describe("paintModelPrices", () => {
  const rows = [
    { name: "cheap", attrs: modelPriceAttrs("price", "openai/gpt-6-luna", "openai", [0.1, 0.5]) },
    { name: "mid", attrs: modelPriceAttrs("price", "openai/gpt-6-sol", "openai", [2, 10]) },
    { name: "dear", attrs: modelPriceAttrs("price", "openai/gpt-6-astra", "openai", [10, 50]) },
    { name: "free", attrs: modelPriceAttrs("price", "ollama/llama", "ollama", null) },
  ];

  it("colors stripe, glow and cost stroke by tier, writes the maker above the name, and heads the list with a legend", () => {
    const el = panel(rows);
    paintModelPrices("price", el, "en");
    const painted = [...el.querySelectorAll<HTMLElement>(".model-row")];
    expect(painted.map((r) => r.dataset.priceTier)).toEqual(["cheap", "mid", "expensive", "none"]);
    expect(painted[2].style.getPropertyValue("--price-tier-color")).toBe(
      PRICE_TIER_COLOR.expensive,
    );
    expect(painted[2].style.getPropertyValue("--glow-color")).toBe(
      `${PRICE_TIER_COLOR.expensive}80`,
    );
    expect(painted[0].querySelector(".cost-stroke line")!.getAttribute("stroke")).toBe(
      PRICE_TIER_COLOR.cheap,
    );
    const wrap = painted[1].querySelector(".model-maker-name")!;
    expect(wrap.querySelector(".model-maker")!.textContent).toBe("OpenAI");
    expect(wrap.querySelector(".model-name")!.textContent).toBe("mid");
    expect(painted[3].querySelector(".model-maker")!.textContent).toBe("Meta");
    const legend = el.querySelector("#model-price-legend")!;
    expect(legend.nextElementSibling!.classList.contains("model-list")).toBe(true);
    expect(legend.textContent).toBe("CheapMidExpensiveNo price");
  });

  it("speaks Spanish in the legend", () => {
    const el = panel(rows);
    paintModelPrices("price", el, "es");
    expect(el.querySelector("#model-price-legend")!.textContent).toBe(
      "BaratoIntermedioCaroSin precio",
    );
  });

  it("paints once however often it runs", () => {
    const el = panel(rows);
    paintModelPrices("price", el, "en");
    const once = el.innerHTML;
    paintModelPrices("price", el, "en");
    expect(el.innerHTML).toBe(once);
    expect(el.querySelectorAll("#model-price-legend")).toHaveLength(1);
  });

  it("leaves the panel as it ships with brand colors or no setting", () => {
    for (const mode of [
      readLookSetting(undefined)!.modelColors,
      readLookSetting({ modelColors: "brand" })!.modelColors,
      undefined,
    ]) {
      const el = panel([
        { name: "a", attrs: modelPriceAttrs(mode, "openai/gpt-6-sol", "openai", [2, 10]) },
      ]);
      const before = el.innerHTML;
      paintModelPrices(mode, el, "en");
      expect(el.innerHTML).toBe(before);
    }
  });
});
