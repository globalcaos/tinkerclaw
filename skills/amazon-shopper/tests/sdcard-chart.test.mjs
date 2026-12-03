// The memory-card chart recommends. So it draws only cards whose product page said "in stock" when it was
// read, for raw and for prepared datasets alike, and lists the rest apart.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts");
const AT = "2026-11-30T10:00:00.000Z";

const card = (asin, price, more) => ({
  asin,
  title: `Marca ${asin} microSD 128GB A2 U3 V30`,
  url: `https://www.amazon.es/dp/${asin}`,
  current_price_eur: price,
  rating: 4.5,
  review_count: 10,
  ...more,
});

function run(t, script, rows, args = [], env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ashop-chart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, "in.json");
  const out = join(dir, "out");
  writeFileSync(input, JSON.stringify(rows));
  const r = spawnSync(process.execPath, [join(SCRIPTS, script), input, out, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  let text = "";
  try {
    text = readFileSync(out, "utf8");
  } catch {}
  return { code: r.status, err: r.stderr, text };
}

const bestPicks = (html) =>
  html.slice(html.indexOf("Best pick per capacity"), html.indexOf("</table>"));

test("only cards with checked stock are drawn and picked", (t) => {
  const rows = [
    card("B000000001", 20, { in_stock: 1, stock_checked_at: AT, delivery_tomorrow: true }),
    card("B000000002", 10, { in_stock: 0, stock_checked_at: AT, delivery_tomorrow: true }),
    card("B000000003", 9, { delivery_tomorrow: true }),
    card("B000000004", 8, { in_stock: 1, delivery_tomorrow: true }),
  ];
  const { code, text, err } = run(t, "sdcard-chart.mjs", rows);
  assert.equal(code, 0, err);
  assert.match(bestPicks(text), /B000000001/);
  for (const asin of ["B000000002", "B000000003", "B000000004"])
    assert.ok(!bestPicks(text).includes(asin), `${asin} has no checked stock`);
  assert.equal(text.match(/<circle /g).length, 1, "one card is drawn");
  assert.match(text.slice(text.indexOf("Stock not checked")), /B000000003/);
  assert.match(text, /2026-11-30/, "the page says when the stock was read");
});

test("a prepared dataset goes through the same gate", (t) => {
  const rows = [{ ...card("B000000005", 9), eur_gb: 0.01, gb: 128, price: 9, unit_price: 9 }];
  const { code, err } = run(t, "sdcard-chart.mjs", rows);
  assert.notEqual(code, 0);
  assert.match(err, /no card with checked stock/);
});

test("the delivery text filters only when you ask for it", (t) => {
  const rows = [
    card("B000000006", 20, { in_stock: 1, stock_checked_at: AT }),
    card("B000000007", 21, { in_stock: 1, stock_checked_at: AT, delivery_tomorrow: true }),
  ];
  const all = run(t, "sdcard-chart.mjs", rows).text;
  assert.equal(all.match(/<circle /g).length, 2);
  assert.ok(!/next-day/i.test(all), "no delivery claim by default");
  const tomorrow = run(t, "sdcard-chart.mjs", rows, ["--only-tomorrow"]).text;
  assert.equal(tomorrow.match(/<circle /g).length, 1);
  assert.match(tomorrow, /not a promise for your address/);
});

test("sdcard-stock.mjs reads the product pages of the cheapest cards of each size", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ashop-stock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const page = (text) =>
    `<title>Amazon.es : x</title><div id="availability"><span>${text}</span></div>`;
  const pages = join(dir, "pages.json");
  writeFileSync(
    pages,
    JSON.stringify({
      B000000008: page("En stock"),
      B000000009: page("No disponible por el momento."),
    }),
  );
  const rows = [card("B000000010", 30), card("B000000008", 10), card("B000000009", 9)];
  const r = run(t, "sdcard-stock.mjs", rows, ["--per-size", "2"], {
    AMAZON_SHOPPER_TEST_FIXTURES: pages,
  });
  assert.equal(r.code, 0, r.err);
  const by = Object.fromEntries(JSON.parse(r.text).map((c) => [c.asin, c]));
  assert.equal(by.B000000008.in_stock, 1);
  assert.ok(Date.parse(by.B000000008.stock_checked_at));
  assert.equal(by.B000000009.in_stock, 0);
  assert.equal(by.B000000010.in_stock, undefined, "the third cheapest was not asked for");
});
