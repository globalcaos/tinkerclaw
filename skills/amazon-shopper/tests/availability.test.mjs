// availability.test.mjs — the rule the page promises: only a product whose page (or API) says it can be
// bought may be recommended. "Out of stock" is never ranked, "not known" is listed apart.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { searchItems as apifySearch, getItem as apifyItem } from "../scripts/apify.mjs";
import { classifyAvailabilityText, stockFromDetailHtml } from "../scripts/availability.mjs";
import { extractDetailSpec } from "../scripts/extract-detail.mjs";
import { rankProducts, refundTier } from "../scripts/rank.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function withEnv(t, env) {
  const prev = {};
  for (const k of Object.keys(env)) {
    prev[k] = process.env[k];
    process.env[k] = env[k];
  }
  t.after(() => {
    for (const k of Object.keys(env)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
}

const row = (asin, price, in_stock, extra = {}) => ({
  asin,
  title: `Liquid 20L ${asin}`,
  current_price_eur: price,
  package_size_l: 20,
  spec_status: "ok",
  in_stock,
  ...extra,
});

// ── ranking ────────────────────────────────────────────────────────────────

test("an out-of-stock product is never recommended, however cheap it is", async () => {
  const r = await rankProducts({
    products: [row("OOS", 1, 0, { seller_is_amazon: 1 }), row("OK", 20, 1)],
    category_filter: {},
  });
  assert.deepEqual(
    r.top_3.map((p) => p.asin),
    ["OK"],
  );
  assert.deepEqual(
    r.unavailable.map((p) => p.asin),
    ["OOS"],
  );
  assert.equal(r.top_3[0].availability, "available");
});

test("a product whose stock is not known is listed apart, marked unknown, and not ranked", async () => {
  const r = await rankProducts({
    products: [row("MAYBE", 1, null), row("OK", 20, 1)],
    category_filter: {},
  });
  assert.deepEqual(
    r.top_3.map((p) => p.asin),
    ["OK"],
  );
  assert.equal(r.availability_unknown.length, 1);
  assert.equal(r.availability_unknown[0].asin, "MAYBE");
  assert.equal(r.availability_unknown[0].availability, "unknown");
  assert.equal(r.availability_unknown[0].rank_position, undefined);
  assert.match(r.availability_unknown[0].reasoning_sentence, /stock not verified/i);
});

test("with nothing verified there is no recommendation, only the unverified shortlist and the reason", async () => {
  const r = await rankProducts({
    products: [row("A", 10, null), row("B", 8, undefined), row("C", 1, 0)],
    category_filter: {},
  });
  assert.deepEqual(r.top_3, []);
  assert.deepEqual(
    r.availability_unknown.map((p) => p.asin),
    ["B", "A"],
  );
  assert.match(r.reason, /no product with verified stock/);
});

test("an available product without a parsed spec is not hidden by unverified ones that have one", async () => {
  const r = await rankProducts({
    products: [row("MAYBE", 1, null), row("OK", 20, 1, { spec_status: "spec_unknown" })],
    category_filter: {},
  });
  assert.deepEqual(
    r.top_3.map((p) => p.asin),
    ["OK"],
  );
});

test("the refund tier needs verified stock, not only a seller name", () => {
  assert.equal(refundTier({ seller_is_amazon: 1 }), 0);
  assert.equal(refundTier({ seller_is_amazon: 1, in_stock: null }), 0);
  assert.equal(refundTier({ seller_name: "Third Co", in_stock: 0 }), 0);
  assert.equal(refundTier({ seller_is_amazon: 1, in_stock: 1 }), 2);
  assert.equal(refundTier({ seller_name: "Third Co", in_stock: 1 }), 1);
});

// ── reading the amazon.es page ─────────────────────────────────────────────

test("availability wording: yes, no, and everything else is unknown", () => {
  for (const t of [
    "En stock",
    "Sólo queda(n) 3 en stock.",
    "Solo queda 1 en stock",
    "Disponible",
    "In stock",
    "Only 2 left in stock.",
  ])
    assert.equal(classifyAvailabilityText(t), 1, t);
  for (const t of [
    "No disponible.",
    "Actualmente no disponible.",
    "Currently unavailable.",
    "Temporarily out of stock.",
    "Temporalmente sin stock.",
    "Agotado",
  ])
    assert.equal(classifyAvailabilityText(t), 0, t);
  for (const t of [
    "",
    null,
    "Disponible a través de estos vendedores.",
    "Available from these sellers.",
    "En stock el 5 de enero de 2027.",
    "In stock on January 5, 2027.",
    "Disponible a partir del 5 de enero.",
    "Reserva ahora",
    "lo que sea",
  ])
    assert.equal(classifyAvailabilityText(t), null, String(t));
});

test("the availability block decides: text, empty block, and no block are three different answers", () => {
  const page = (inner) =>
    `<div id="centerCol"><span class="a-offscreen">34,99 €</span>${inner}</div>`;
  assert.equal(stockFromDetailHtml(page('<div id="availability"><span>En stock</span></div>')), 1);
  assert.equal(
    stockFromDetailHtml(
      page('<div id="availability" class="a"><div><span> No disponible </span></div></div>'),
    ),
    0,
  );
  // Measured on live pages: a delisted product keeps its price and has the block, empty.
  assert.equal(
    stockFromDetailHtml(page('<div id="availability"> <div></div> </div><p>En stock</p>')),
    0,
  );
  // Live pages carry one block per buying option, and the last one is often empty.
  const block = (inner) => `<div id="availability" class="a-section">${inner}</div>`;
  assert.equal(stockFromDetailHtml(page(block("<div>En stock</div>") + block(""))), 1);
  assert.equal(stockFromDetailHtml(page(block("") + block("<span>No disponible.</span>"))), 0);
  // A script inside the block is not text.
  assert.equal(
    stockFromDetailHtml(page('<div id="availability"><script>var s="En stock"</script></div>')),
    0,
  );
  // No block at all: not known. A price on the page proves nothing.
  assert.equal(stockFromDetailHtml(page("")), null);
  assert.equal(stockFromDetailHtml(page('<script>{"outOfStock":true}</script>')), null);
});

test("the detail extractor hands the stock state on", async () => {
  const html = await readFile(join(HERE, "fixtures", "detail-bisulfato.html"), "utf8");
  assert.equal(extractDetailSpec(html).in_stock, null, "the saved page has no availability block");
  const withBlock = `${html}<div id="availability"><span>En stock</span></div>`;
  assert.equal(extractDetailSpec(withBlock).in_stock, 1);
  assert.equal(extractDetailSpec("<html></html>").in_stock, null);
});

// ── the optional Apify source ───────────────────────────────────────────

test("Apify: a missing or unreadable stock field is unknown, not in stock", async (t) => {
  withEnv(t, { AMAZON_SHOPPER_APIFY_TOKEN: "apify_api_xxx" });
  const items = [
    { asin: "B0SAMPLE01", title: "a", inStock: true },
    { asin: "B0SAMPLE02", title: "b", inStock: false },
    { asin: "B0SAMPLE03", title: "c" },
    { asin: "B0SAMPLE04", title: "d", inStock: "maybe" },
    { asin: "B0SAMPLE05", title: "e", inStockText: "Sólo queda(n) 2 en stock" },
    { asin: "B0SAMPLE06", title: "f", inStockText: "No disponible" },
  ];
  const _fetch = async () => ({ ok: true, json: async () => items });
  const products = await apifySearch("x", { _fetch });
  assert.deepEqual(
    products.map((p) => p.in_stock),
    [1, 0, null, null, 1, 0],
  );
  const one = (item) =>
    apifyItem("B0SAMPLE01", { _fetch: async () => ({ ok: true, json: async () => [item] }) });
  assert.equal((await one({ title: "a", inStock: false })).in_stock, 0);
  assert.equal((await one({ title: "a" })).in_stock, null);
  const none = await apifyItem("B0SAMPLE01", {
    _fetch: async () => ({ ok: true, json: async () => [] }),
  });
  assert.equal(none.in_stock, null);
});
