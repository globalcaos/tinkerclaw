import { usualStrength } from "./brand-concentrations.mjs";

// rank.mjs — pick a normalization metric and rank products.
//
// NO DYNAMIC EVALUATION. Until 1.2.1 a metric carried a `formula_js` STRING that
// was compiled with `new Function(...)` and run over each product row. The three
// formulas it ever compiled were the three constants below — the LLM metric
// chooser that could have supplied a fourth had already been replaced by the
// deterministic ladder in `rankProducts` — so the evaluator was an unreachable
// arbitrary-code-execution primitive sitting in the ranking path, kept alive by a
// prompt nothing called. Metrics are now plain functions, chosen by id.

// Amazon refund-protection tier — every Amazon purchase is A-to-z covered for
// "not as described" (which warranties the concentration spec ranking trusts),
// but friction differs by seller:
//   2 = sold by Amazon + in stock  (instant refund, free return)
//   1 = third-party + in stock      (A-to-z covered, may need 48h + escalation)
//   0 = stock not verified, or unknown seller
// Exported so AmazonAdapter can reuse the exact same tiering as rankMode.
export function refundTier(p) {
  if (p.in_stock !== 1) return 0;
  if (p.seller_is_amazon === 1) return 2;
  if (p.seller_name) return 1;
  return 0;
}

// Only a form answer (form, form_preference, form_and_size) filters the list. Any other answer, such as the
// direction or the amount, is a preference: `rank` hands it back and the filter does not look at it.
// "No preference" filters nothing.
function matchesCategory(product, category_filter) {
  for (const [axis, value] of Object.entries(category_filter || {})) {
    if (!value || !isFormAxis(axis)) continue;
    const v = String(value).toLowerCase();
    const t = (product.title || "").toLowerCase();
    // "granul" covers granular, granulated and granulado.
    const wantSolid = /powder|granul|solid|polvo|s[oó]lido/.test(v);
    const wantLiquid = /liquid|l[ií]quido/.test(v);
    if (wantSolid === wantLiquid) continue;
    if (product.form === "liquid" || product.form === "granular") {
      if (product.form !== (wantSolid ? "granular" : "liquid")) return false;
      continue;
    }
    // The form was not read: look for its words in the title, in Spanish and in English.
    const solid = /polvo|sólido|granulado|granular|bisulfato|tabletas|comprimido|powder|solid/;
    const liquid =
      /líquid|liquido|liquid|hcl|clorhídrico|hydrochloric|sulfúrico|sulfuric|garrafa|botella|bottle|litro|liter/;
    if (!(wantSolid ? solid : liquid).test(t)) return false;
  }
  return true;
}

const FORM_WORDS = new Set(["form", "forma", "format", "formato"]);

/** Is this the id of a question about the form? "form_and_size" is, "performance" is not. */
export function isFormAxis(id) {
  const words = id
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z]+/);
  return words.some((w) => FORM_WORDS.has(w));
}

// metric_id → (product) => number. Lower is better. A row the metric cannot be
// computed for scores +Infinity, so it sorts last instead of sorting first.
const METRIC_FNS = Object.freeze({
  eur_per_kg_active: (p) =>
    p.active_kg ? p.current_price_eur / p.active_kg : Number.POSITIVE_INFINITY,
  eur_per_unit: (p) => {
    const size = p.package_size_l || p.package_size_kg;
    return size ? p.current_price_eur / size : Number.POSITIVE_INFINITY;
  },
  price_eur: (p) => p.current_price_eur,
});

export function applyMetric(metricId, p) {
  // Without a price there is nothing to compare, and null / 5 would be 0: the cheapest of all.
  if (!Object.hasOwn(METRIC_FNS, metricId) || !(p.current_price_eur > 0))
    return Number.POSITIVE_INFINITY;
  const v = METRIC_FNS[metricId](p);
  return typeof v === "number" && Number.isFinite(v) ? v : Number.POSITIVE_INFINITY;
}

const TIER_LABEL = {
  2: "sold by Amazon (instant refund)",
  1: "3rd-party (A-to-z covered)",
  0: "unverified seller",
};
const METRIC_UNIT = { eur_per_kg_active: () => "€/kg-active", price_eur: () => "€" };
METRIC_UNIT.eur_per_unit = (p) => (p.package_size_l ? "€/L" : "€/kg");
const SHORTLIST = 3;

// Products whose package was read come first. When there are none, everything with a price takes part, so a
// search we know little about is still ranked by price.
function eligibleOf(products, category_filter) {
  const matching = products.filter((p) => matchesCategory(p, category_filter));
  const read = matching.filter(packageRead);
  return read.length > 0 ? read : matching.filter((p) => p.current_price_eur);
}

// "ok": size and strength were read. "no_strength": the listing states no strength. Such a product can be
// compared by package, and it has no active_kg, so it gets no place in a ranking by active ingredient.
const packageRead = (p) => p.spec_status === "ok" || p.spec_status === "no_strength";

// Deterministic metric ladder — no LLM round-trip.
// Prefer the most meaningful normalization the data supports:
//   €/kg-active  (best — true cost of pH-lowering power)
//   €/L or €/kg  (package-normalized)
//   €            (raw price fallback)
function chooseMetric(eligible) {
  const withActive = eligible.filter((p) => p.active_kg && p.current_price_eur).length;
  const withSize = eligible.filter(
    (p) => (p.package_size_l || p.package_size_kg) && p.current_price_eur,
  ).length;
  const half = Math.ceil(eligible.length / 2);
  if (withActive >= half)
    return {
      metric_id: "eur_per_kg_active",
      formula_human: "price ÷ kg of active compound (concentration-adjusted)",
    };
  if (withSize >= half) {
    const litres = eligible.filter((p) => p.package_size_l).length;
    return {
      metric_id: "eur_per_unit",
      formula_human: "price ÷ package size (L for liquids, kg for solids)",
      ...(litres > 0 && litres < withSize
        ? {
            note: "litres and kilos are in one list: compare a row only with rows of the same unit",
          }
        : {}),
    };
  }
  return { metric_id: "price_eur", formula_human: "raw price (insufficient spec data)" };
}

// Primary sort: normalized metric (cheapest pH-lowering power).
// Tie-break: when two products are within 10% on the metric, prefer the
// higher refund tier — protected value beats a marginally-cheaper risk.
function scoreAndSort(products, metric) {
  return products
    .map((p) => ({
      ...p,
      normalized_metric: applyMetric(metric.metric_id, p),
      refund_tier: refundTier(p),
    }))
    .filter((p) => Number.isFinite(p.normalized_metric))
    .sort((a, b) => {
      const am = a.normalized_metric,
        bm = b.normalized_metric;
      const within10 = Math.abs(am - bm) <= 0.1 * Math.min(am, bm);
      if (within10 && a.refund_tier !== b.refund_tier) return b.refund_tier - a.refund_tier;
      return am === bm ? 0 : am - bm;
    });
}

function toRow(p, metric, availability) {
  const size = p.package_size_l
    ? `${p.package_size_l}L`
    : p.package_size_kg
      ? `${p.package_size_kg}kg`
      : "?";
  const conc = p.concentration_pct ? ` @ ${p.concentration_pct}%` : "";
  const value = p.normalized_metric;
  const note = availability === "available" ? TIER_LABEL[p.refund_tier] : "stock not verified";
  return {
    asin: p.asin,
    title: p.title,
    url: p.url,
    current_price_eur: p.current_price_eur,
    availability,
    package_size_kg: p.package_size_kg,
    package_size_l: p.package_size_l,
    active_ingredient: p.active_ingredient,
    concentration_pct: p.concentration_pct,
    spec_source: p.spec_source,
    form: p.form,
    seller_name: p.seller_name,
    refund_tier: p.refund_tier,
    refund_protection: note,
    normalized_metric_value: Number(value.toFixed(3)),
    reasoning_sentence: `${p.title?.slice(0, 60)}: €${p.current_price_eur} for ${size}${conc} → ${value.toFixed(2)} ${METRIC_UNIT[metric.metric_id](p)} · ${note}`,
  };
}

// Only a product whose page (or scraper field) says it can be bought is ranked, however cheap the others
// are. One whose stock is not known goes to `availability_unknown`, sorted the same way and not numbered.
// One that is not for sale goes to `unavailable`.
export async function rankProducts({ products, category_filter }) {
  // Skipped = products we couldn't extract specs for. Products that just didn't
  // match the category aren't "skipped", they're not relevant.
  const skipped = products
    .filter((p) => !packageRead(p))
    .map((p) => ({ asin: p.asin, title: p.title, reason: p.spec_status || "filtered" }));
  const unavailable = products
    .filter((p) => p.in_stock === 0 && matchesCategory(p, category_filter))
    .map((p) => ({ asin: p.asin, title: p.title, url: p.url, availability: "unavailable" }));

  const eligible = eligibleOf(
    products.filter((p) => p.in_stock === 1),
    category_filter,
  );
  const unverified = eligibleOf(
    products.filter((p) => p.in_stock !== 1 && p.in_stock !== 0),
    category_filter,
  );
  if (eligible.length === 0 && unverified.length === 0) {
    return {
      metric: null,
      top_3: [],
      availability_unknown: [],
      unavailable,
      skipped,
      needs_concentration_research: [],
      reason: "no eligible products",
    };
  }

  const metric = chooseMetric(eligible.length > 0 ? eligible : unverified);
  const best = scoreAndSort(eligible, metric).slice(0, SHORTLIST);
  const top_3 = best.map((p, i) => ({ ...toRow(p, metric, "available"), rank_position: i + 1 }));
  const unknownBest = scoreAndSort(unverified, metric).slice(0, SHORTLIST);
  const availability_unknown = unknownBest.map((p) => toRow(p, metric, "unknown"));

  // For sale and in the right form, but the listing states no strength. Confirm it with
  // `amazon-shopper set-spec` when it could change the winner, then rank again. The usual number of the
  // brand is a hint for that decision and nothing else.
  const needs_concentration_research = eligible
    .filter((p) => p.spec_status === "no_strength")
    .map((p) => ({
      asin: p.asin,
      title: p.title,
      url: p.url,
      form: p.form,
      usual_concentration_pct: usualStrength(p),
      reason: "the listing states no strength",
    }));

  return {
    metric,
    top_3,
    availability_unknown,
    unavailable,
    skipped,
    needs_concentration_research,
    ...(top_3.length === 0 ? { reason: "no product with verified stock" } : {}),
  };
}
