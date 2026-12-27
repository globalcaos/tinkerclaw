// The strength that €/kg of active ingredient rests on must be read from the listing or confirmed by the
// user. What a brand or a form "usually" has may be shown as a hint, and never takes part in the ranking.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { rankProducts } from "../scripts/rank.mjs";
import { researchProduct } from "../scripts/research.mjs";
import { parseSpecFromTitle } from "../scripts/title-spec.mjs";

function noLlm(t) {
  process.env.AMAZON_SHOPPER_LLM_CMD = "none";
  t.after(() => delete process.env.AMAZON_SHOPPER_LLM_CMD);
}

function mockLlm(t, payload) {
  const dir = mkdtempSync(join(tmpdir(), "strength-"));
  const file = join(dir, "mock.json");
  writeFileSync(file, JSON.stringify(payload));
  process.env.MOCK_LLM_RESPONSE_FILE = file;
  t.after(() => {
    delete process.env.MOCK_LLM_RESPONSE_FILE;
    rmSync(dir, { recursive: true, force: true });
  });
}

const research = (title, page = "") =>
  researchProduct({ product: { title, image_url: null }, detailSpec: { combined_text: page } });

test("a title that names the ingredient and no percentage has no strength", () => {
  for (const title of [
    "Bisulfato sódico 5 kg",
    "Ácido clorhídrico líquido 25 L",
    "Ácido sulfúrico 20 L",
  ]) {
    const s = parseSpecFromTitle(title);
    assert.ok(s.active_ingredient, title);
    assert.equal(s.concentration_pct, null, title);
  }
});

test("a percentage that is about the price is not a strength", () => {
  assert.equal(parseSpecFromTitle("pH minus granulado 5 kg 20% descuento").concentration_pct, null);
  assert.equal(parseSpecFromTitle("pH minus líquido 5 L, 10% más").concentration_pct, null);
  assert.equal(parseSpecFromTitle("pH minus líquido 5 L al 15 %").concentration_pct, 15);
});

test("neither a known brand nor the form fills in a strength", async (t) => {
  noLlm(t);
  for (const title of [
    "CTX pH minus granulado 10 kg",
    "Reductor de pH granulado 10 kg",
    "pH minus líquido 20 L",
  ]) {
    const r = await research(title);
    assert.equal(r.concentration_pct, null, title);
    assert.equal(r.active_kg, null, title);
    assert.equal(r.spec_status, "no_strength", title);
  }
});

test("the product page's own sentence gives the strength, without an LLM", async (t) => {
  noLlm(t);
  const r = await research("pH minus líquido 20 L", "Bullets:\n- Contiene ácido sulfúrico al 15 %");
  assert.equal(r.concentration_pct, 15);
  assert.equal(r.active_ingredient, "sulfuric acid");
  assert.equal(r.spec_status, "ok");
  assert.equal(r.spec_source, "page");
  const range = await research("pH minus líquido 20 L", "Ácido sulfúrico 5-15%");
  assert.equal(range.concentration_pct, null, "a range is not one strength");
});

test("the page's own sentence also counts when the title says too little", async (t) => {
  // Neither the photo nor the LLM's reading of the page gives a strength here.
  mockLlm(t, { extract_spec: { concentration_pct: null, package_size_kg: 25, confidence: 0.9 } });
  const product = { title: "Producto para piscina", image_url: null };
  const detailSpec = { combined_text: "Bullets:\n- Contiene ácido sulfúrico al 15 %" };
  const readings = {
    text: await researchProduct({ product, detailSpec }),
    photo: await researchProduct({
      product: { ...product, image_url: "https://m.media-amazon.com/images/I/x.jpg" },
      detailSpec,
      _readPhoto: async () => ({ package_size_kg: 25, form: "liquid", confidence: 0.9 }),
    }),
  };
  for (const [how, r] of Object.entries(readings)) {
    assert.equal(r.package_size_kg, 25, how);
    assert.equal(r.concentration_pct, 15, how);
    assert.equal(r.active_ingredient, "sulfuric acid", how);
    assert.equal(r.spec_status, "ok", how);
    assert.equal(r.spec_source, "page", how);
  }
});

test("the page's own sentence counts with a poor title when the LLM is off or unsure", async (t) => {
  const product = { title: "Producto para piscina", image_url: null };
  const detailSpec = { combined_text: "Bullets:\n- Contiene ácido sulfúrico al 15 %" };
  const readings = {};
  {
    process.env.AMAZON_SHOPPER_LLM_CMD = "none";
    try {
      readings.off = await researchProduct({ product, detailSpec });
    } finally {
      delete process.env.AMAZON_SHOPPER_LLM_CMD;
    }
  }
  mockLlm(t, { extract_spec: { concentration_pct: null, confidence: 0.2 } });
  readings.unsure = await researchProduct({ product, detailSpec });
  for (const [how, r] of Object.entries(readings)) {
    assert.equal(r.concentration_pct, 15, how);
    assert.equal(r.active_ingredient, "sulfuric acid", how);
    assert.equal(r.spec_status, "ok", how);
    assert.equal(r.spec_source, "page", how);
  }
});

test("an LLM answer outside the possible range is dropped", async (t) => {
  mockLlm(t, {
    extract_spec: { active_ingredient: "x", concentration_pct: 4000, confidence: 0.9 },
  });
  const r = await research("Reductor de pH granulado 10 kg", "page");
  assert.equal(r.concentration_pct, null);
  assert.equal(r.spec_status, "no_strength");
});

const row = (asin, more) => ({
  asin,
  title: `${asin} granulado 5 kg`,
  form: "granular",
  in_stock: 1,
  current_price_eur: 20,
  package_size_kg: 5,
  spec_status: "ok",
  ...more,
});

test("a product with no stated strength gets no place in a ranking by active ingredient", async () => {
  const r = await rankProducts({
    products: [
      row("STATED1", { concentration_pct: 100, active_kg: 5 }),
      row("STATED2", { concentration_pct: 90, active_kg: 4.5 }),
      row("SILENT", {
        title: "CTX pH minus granulado 5 kg",
        current_price_eur: 1,
        spec_status: "no_strength",
        spec_source: "title",
      }),
    ],
    category_filter: {},
  });
  assert.equal(r.metric.metric_id, "eur_per_kg_active");
  assert.deepEqual(
    r.top_3.map((p) => p.asin),
    ["STATED1", "STATED2"],
  );
  const [need] = r.needs_concentration_research;
  assert.equal(need.asin, "SILENT");
  assert.equal(need.concentration_pct, undefined);
  assert.equal(need.usual_concentration_pct, 100, "the brand's usual number is a hint");
});

test("the hint is for pH products of that brand only, matched as a word", async () => {
  const r = await rankProducts({
    products: [
      row("A", { title: "Desengrasante granulado 5 kg", spec_status: "no_strength" }),
      row("B", { title: "CTX cloro granulado 5 kg", spec_status: "no_strength" }),
    ],
    category_filter: {},
  });
  assert.equal(r.metric.metric_id, "eur_per_unit");
  assert.ok(r.needs_concentration_research.every((p) => p.usual_concentration_pct === null));
});

test("a product without a price never ranks as free", async () => {
  const r = await rankProducts({
    products: [
      row("PRICED", { concentration_pct: 100, active_kg: 5 }),
      row("NOPRICE", { concentration_pct: 100, active_kg: 5, current_price_eur: null }),
    ],
    category_filter: {},
  });
  assert.deepEqual(
    r.top_3.map((p) => p.asin),
    ["PRICED"],
  );
});
