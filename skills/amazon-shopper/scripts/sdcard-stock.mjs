#!/usr/bin/env node
// sdcard-stock.mjs — read the stock of the cheapest memory cards of each size.
//
// A search page does not say whether a product can be bought. This opens the product page of the cheapest
// cards per GB, a few of each size, and writes in_stock (1, 0 or null = the page did not say) and the time
// into a copy of the dataset. sdcard-chart.mjs recommends only from cards checked this way. Pages are read
// one every two seconds (fetch.mjs), so 5 cards of 4 sizes take about 40 seconds.
//
// Usage: node sdcard-stock.mjs <dataset.json> <checked.json> [--per-size 5]

import fs from "node:fs";
import { extractDetailSpec } from "./extract-detail.mjs";
import { loadFetcher } from "./load-fetcher.mjs";
import { cardRows } from "./sdcard-rows.mjs";

const [, , inPath, outPath] = process.argv;
if (!inPath || !outPath) {
  console.error("usage: sdcard-stock.mjs <dataset.json> <checked.json> [--per-size 5]");
  process.exit(3);
}
const at = process.argv.indexOf("--per-size");
const perSize = Math.min(20, Math.max(1, Number(at > 0 ? process.argv[at + 1] : 5) || 5));

const dataset = JSON.parse(fs.readFileSync(inPath, "utf8"));
const taken = {};
const chosen = cardRows(dataset).filter((c) => {
  taken[c.gb] = (taken[c.gb] ?? 0) + 1;
  return taken[c.gb] <= perSize;
});

const fetcher = loadFetcher();
const summary = {
  ok: true,
  out: outPath,
  checked: 0,
  available: 0,
  unavailable: 0,
  not_stated: 0,
  blocked: 0,
};
for (const card of chosen) {
  const page = await fetcher.get(card.url);
  if (page.outcome !== "OK") {
    summary.blocked += 1;
    console.error("  not read: " + card.asin + " (" + page.reason + ")");
    continue;
  }
  const { in_stock } = extractDetailSpec(page.body);
  const row = dataset.find((r) => r.asin === card.asin);
  row.in_stock = in_stock;
  row.stock_checked_at = new Date().toISOString();
  summary.checked += 1;
  summary[in_stock === 1 ? "available" : in_stock === 0 ? "unavailable" : "not_stated"] += 1;
}

fs.writeFileSync(outPath, JSON.stringify(dataset, null, 1));
console.log(JSON.stringify(summary));
if (chosen.length > 0 && summary.checked === 0) process.exit(1);
