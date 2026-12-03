// sdcard-rows.mjs — rows of a fast-search.mjs dataset → memory cards with their €/GB, cheapest first.
//
// sdcard-stock.mjs and sdcard-chart.mjs both start here, so they mean the same card by the same number.
// Everything is computed again from the title and the price: a figure prepared elsewhere is not used.

import { parseSdCard } from "./sdcard-spec.mjs";

const MIN_GB = Number(process.env.SDCARD_MIN_GB || 128);

export function cardRows(dataset) {
  const cards = [];
  for (const r of dataset) {
    const spec = parseSdCard(r.title);
    if (!spec.capacity_gb || spec.capacity_gb < MIN_GB) continue;
    if (!(r.current_price_eur > 0) || !/^[A-Z0-9]{10}$/.test(r.asin)) continue;
    const unit = r.current_price_eur / spec.pack_count;
    cards.push({
      asin: r.asin,
      title: String(r.title).replace(/^[–-]\s*/, ""),
      url: "https://www.amazon.es/dp/" + r.asin,
      unit_price: Number(unit.toFixed(2)),
      gb: spec.capacity_gb,
      pack: spec.pack_count,
      eur_gb: Number((unit / spec.capacity_gb).toFixed(4)),
      marks: spec.marks_label,
      tierName: spec.name,
      rating: r.rating,
      reviews: r.review_count,
      delivery: r.delivery_free || r.delivery_fastest || null,
      delivery_tomorrow: r.delivery_tomorrow === true,
      stock: stockOf(r),
      stock_checked_at: r.stock_checked_at,
    });
  }
  return cards.sort((a, b) => a.eur_gb - b.eur_gb);
}

// "Checked" needs the answer of the product page and the time it was read. The stock of a row with only one
// of the two is not known.
function stockOf(r) {
  if (!Number.isFinite(Date.parse(r.stock_checked_at))) return "unknown";
  if (r.in_stock === 1) return "available";
  return r.in_stock === 0 ? "unavailable" : "unknown";
}
