import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { researchProduct } from "../scripts/research.mjs";

function withMock(t, payload) {
  const dir = mkdtempSync(join(tmpdir(), "res-"));
  const p = join(dir, "m.json");
  writeFileSync(p, JSON.stringify(payload));
  process.env.MOCK_LLM_RESPONSE_FILE = p;
  t.after(() => {
    delete process.env.MOCK_LLM_RESPONSE_FILE;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("title-parse step 0 → returns spec from title, no LLM/fetch", async (t) => {
  // No mock LLM: proves the title parser short-circuits.
  const r = await researchProduct({
    product: {
      asin: "B0000001",
      title: "Quimicamp Bisulfato Sódico 98% 5kg Granulado Reductor pH",
    },
    detailSpec: { combined_text: "" },
  });
  assert.equal(r.spec_status, "ok");
  assert.equal(r.spec_source, "title");
  assert.equal(r.concentration_pct, 98);
  assert.equal(r.active_ingredient, "sodium bisulfate");
  assert.equal(r.package_size_kg, 5);
  assert.equal(r.form, "granular");
});

test("unparseable title → amazon-detail LLM path returns spec", async (t) => {
  withMock(t, {
    extract_spec: {
      active_ingredient: "sodium bisulfate",
      concentration_pct: 100,
      package_size_kg: 5,
      confidence: 0.95,
    },
  });
  const r = await researchProduct({
    product: { asin: "B0000001", title: "Pool pH control product" },
    detailSpec: { combined_text: "Title: Pool pH product\nBullets:\n- active sodium bisulfate" },
  });
  assert.equal(r.spec_status, "ok");
  assert.equal(r.spec_source, "page");
  assert.equal(r.active_ingredient, "sodium bisulfate");
  assert.equal(r.active_kg, 5, "the strength from the page counts in the ranking");
});

test("AMAZON_SHOPPER_LLM_CMD=none: no client is started and the spec stays unknown", async (t) => {
  process.env.AMAZON_SHOPPER_LLM_CMD = "none";
  t.after(() => delete process.env.AMAZON_SHOPPER_LLM_CMD);
  const r = await researchProduct({
    product: {
      asin: "B0000004",
      title: "Pool pH control product",
      image_url: "https://m.media-amazon.com/images/I/x.jpg",
    },
    detailSpec: { combined_text: "Title: Pool pH product" },
  });
  assert.equal(r.spec_status, "spec_unknown");
});

test("ladder fully exhausted → spec_unknown", async (t) => {
  withMock(t, {
    extract_spec: { confidence: 0.2 },
  });
  const r = await researchProduct({
    product: { asin: "B0000003", title: "Generic ph minus" },
    detailSpec: { combined_text: "Title: Generic ph minus" },
  });
  assert.equal(r.spec_status, "spec_unknown");
});
