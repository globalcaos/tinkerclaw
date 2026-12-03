// apify.mjs — Apify Amazon Product Scraper actor adapter.
//
// Apify is a marketplace of containerized scrapers ("actors"). Their Amazon
// Product Scraper actor handles WAF, captchas, proxies, and returns
// structured JSON. The free tier ($0/mo + $5 credit, no card) covers
// ~5,000 Amazon product lookups per month — well within this skill's
// shopping use case.
//
// Env vars:
//   AMAZON_SHOPPER_APIFY_TOKEN   — Personal API token (Apify Settings → Integrations). Required.
//
// The marketplace is amazon.es and nothing else: the skill reads prices as euros and wording as the
// Spanish shop writes it, so another marketplace would give wrong numbers. (Until 1.2.2 a variable could
// pick one of nine.)
//
// THE ACTOR IS NOT CONFIGURABLE (since 1.2.1). It used to be:
// AMAZON_SHOPPER_APIFY_SEARCH_ACTOR / _DETAIL_ACTOR named the actor id, so an
// environment variable chose which third party's container ran against your Apify
// account, on your credit, and returned the JSON this skill then ranks and
// recommends from. That is a code-execution and data-provenance decision, and an
// env var is not the place to make it. The actor is now the constant below.
//
// PRIVACY: using this path sends YOUR SEARCH TERMS and the ASINs you look up to
// api.apify.com, a third party, and costs money per run. It is off unless you set
// the token yourself, and the skill prints a one-line notice on stderr the first
// time it calls out. There is no affiliate-tag injection: an earlier version could
// append an Associates tag to every product URL it returned, which put a monetary
// interest inside the same code path that ranks and recommends products. Removed
// in 1.2.0 — the URLs handed back are the plain product URLs.
//
// Activation: when AMAZON_SHOPPER_APIFY_TOKEN is set, shopper.mjs prefers
// this module. Otherwise it reads the public pages itself.

import { stockFromFields } from "./availability.mjs";

// The one actor this skill runs, for both search and detail (same actor, different
// input). Pinned, not defaulted: there is no override.
const SEARCH_ACTOR = "junglee/amazon-crawler";
const DETAIL_ACTOR = "junglee/amazon-crawler";
const SITE = "https://www.amazon.es";

const API_BASE = "https://api.apify.com/v2";

// Optional local credential proxy (TinkerClaw's Secret Keeper): when "apify" is listed in KEEPER_SERVICES and
// KEEPER_PROXY and a client token are set, calls go to <proxy>/apify/v2 with only the X-Keeper-Client header; the proxy
// adds the Apify token, so this process never holds it. Without those variables nothing changes. KEEPER_TOKEN_SHOPPER
// is this program's own client token, used before the shared KEEPER_CLIENT_TOKEN when it is set.
// The proxy must be plain http on the loopback address: no environment variable can send the queries or the client
// token to another machine. Anything else is refused out loud, never ignored.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function keeperRoute(env = process.env) {
  const services = (env.KEEPER_SERVICES || "").split(",").map((s) => s.trim());
  const proxy = (env.KEEPER_PROXY || "").trim();
  const token = (env.KEEPER_TOKEN_SHOPPER || env.KEEPER_CLIENT_TOKEN || "").trim();
  if (!services.includes("apify") || !proxy || !token) return null;
  const url = URL.canParse(proxy) ? new URL(proxy) : null;
  if (!url || url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.username) {
    throw new Error(
      "KEEPER_PROXY must be http on the loopback address (for example http://127.0.0.1:18921).",
    );
  }
  return { base: `${proxy.replace(/\/$/, "")}/apify/v2`, headers: { "X-Keeper-Client": token } };
}

export function apifyConfigured() {
  return Boolean(process.env.AMAZON_SHOPPER_APIFY_TOKEN) || keeperRoute() !== null;
}

function getConfig() {
  const token = process.env.AMAZON_SHOPPER_APIFY_TOKEN || null;
  if (!token && !keeperRoute())
    throw new Error("Apify not configured (AMAZON_SHOPPER_APIFY_TOKEN missing).");
  return { token, searchActor: SEARCH_ACTOR, detailActor: DETAIL_ACTOR };
}

function actorPath(actorId) {
  return actorId.replace("/", "~");
}

let noticePrinted = false;
function noticeOnce() {
  if (noticePrinted) return;
  noticePrinted = true;
  const off = keeperRoute()
    ? "The calls go through your local credential proxy; take 'apify' out of KEEPER_SERVICES to disable this path."
    : "Unset AMAZON_SHOPPER_APIFY_TOKEN to disable this path.";
  process.stderr.write(
    "amazon-shopper: using Apify — your search terms and requested ASINs are sent to " +
      `api.apify.com (third party) and each run consumes Apify credit. ${off}\n`,
  );
}

// The token goes in the Authorization header, NOT the query string. Full URLs are
// routinely retained by proxies, tracers, error reporters and HTTP debug tools, so
// a credential in the URL is a credential that leaks into logs sooner or later.
async function runActorSync(
  actorId,
  input,
  { token, _fetch = globalThis.fetch, route = keeperRoute() },
) {
  noticeOnce();
  const url = `${route ? route.base : API_BASE}/acts/${actorPath(actorId)}/run-sync-get-dataset-items`;
  const res = await _fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(route ? route.headers : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = await res.text();
    // Never echo the request headers, and scrub the token in case the service
    // reflected it back in its error body.
    const safe = body.slice(0, 300).split(token).join("<redacted>");
    throw new Error(`Apify actor ${actorId} failed: HTTP ${res.status} — ${safe}`);
  }
  return await res.json();
}

// SearchItems — keyword → product[]. Same shape as extract-search.mjs:extractSearchResults().
export async function searchItems(keywords, { maxProducts = 10, _fetch = globalThis.fetch } = {}) {
  const cfg = getConfig();
  const items = await runActorSync(
    cfg.searchActor,
    {
      categoryOrProductUrls: [{ url: `${SITE}/s?k=${encodeURIComponent(keywords)}` }],
      maxItemsPerStartUrl: Math.min(50, maxProducts),
      proxyCountry: "ES",
      // Pull product detail (price, description, specs) for search results so
      // rank has enough to work with — false here means listing-only no prices.
      scrapeProductDetails: true,
    },
    { token: cfg.token, _fetch },
  );
  return mapSearchResponseToProducts(items);
}

function mapSearchResponseToProducts(items) {
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => item && (item.asin || item.ASIN))
    .map((item, i) => {
      const asin = String(item.asin || item.ASIN);
      const url = item.url || item.productUrl || `${SITE}/dp/${asin}/`;
      const sellerName = item.seller?.name ?? null;
      // "Sold by Amazon" = lowest refund friction (instant A-to-z, free return).
      // Third-party is still A-to-z-covered for "not as described" but may need
      // a 48h seller-contact wait + escalation. See SKILL.md "Refund strategy".
      const sellerIsAmazon = sellerName
        ? /^amazon(\.|\s|$|eu|\.es|\.com)/i.test(sellerName.trim())
        : null;
      return {
        asin,
        position: i + 1,
        title: item.title || item.name || "",
        url,
        image_url: item.thumbnailImage || item.image || item.imageUrl || null,
        current_price_eur: parsePrice(item.price ?? item.priceText ?? item.priceValue),
        list_price_eur: parsePrice(item.listPrice ?? item.originalPrice),
        rating: typeof item.stars === "number" ? item.stars : parseFloat(item.rating) || null,
        review_count:
          typeof item.reviewsCount === "number"
            ? item.reviewsCount
            : parseInt(item.reviewCount, 10) || null,
        is_prime: Boolean(item.isPrime || item.prime),
        is_best_seller: Boolean(item.bestSeller || item.isBestSeller),
        seller_name: sellerName,
        seller_is_amazon: sellerIsAmazon === null ? null : sellerIsAmazon ? 1 : 0,
        in_stock: stockFromFields(item.inStock, item.inStockText),
      };
    });
}

function parsePrice(raw) {
  if (raw == null) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  // Nested object shapes (junglee returns these): {value, currency} or {amount, currency}
  if (typeof raw === "object") {
    const candidate =
      raw.value ?? raw.amount ?? raw.current ?? raw.minPrice?.value ?? raw.minPrice?.amount;
    if (typeof candidate === "number") return Number.isFinite(candidate) ? candidate : null;
    if (typeof candidate === "string") raw = candidate;
    else return null;
  }
  let s = String(raw).replace(/[^0-9.,]/g, "");
  if (!s) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma > lastDot) {
    // Spanish format: "1.234,56" — dot thousands, comma decimal.
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (lastDot > lastComma) {
    // English format: "1,234.56" — comma thousands, dot decimal.
    s = s.replace(/,/g, "");
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

// GetItem — detail equivalent. Same shape as extract-detail.mjs:extractDetailSpec().
export async function getItem(asin, { _fetch = globalThis.fetch } = {}) {
  const cfg = getConfig();
  const items = await runActorSync(
    cfg.detailActor,
    {
      // junglee/amazon-crawler requires categoryOrProductUrls even for a /dp/
      // page. productUrls-only returns HTTP 400 invalid-input (measured 2026-09-08).
      categoryOrProductUrls: [{ url: `${SITE}/dp/${asin}/` }],
      proxyCountry: "ES",
      scrapeProductDetails: true,
    },
    { token: cfg.token, _fetch },
  );
  const item = Array.isArray(items) ? items[0] : null;
  if (!item) {
    return {
      title: null,
      brand: null,
      weight_kg: null,
      in_stock: null,
      bullets: [],
      detail_rows: {},
      combined_text: "",
    };
  }
  const title = item.title || item.productTitle || null;
  const bullets = Array.isArray(item.features)
    ? item.features
    : Array.isArray(item.bullets)
      ? item.bullets
      : [];
  const brand = item.brand || item.manufacturer || null;
  const detail_rows = {};
  const attributes = item.attributes || item.productInformation || {};
  if (attributes && typeof attributes === "object") {
    for (const [k, v] of Object.entries(attributes)) {
      if (typeof v === "string" && k.length < 60) detail_rows[k.toLowerCase()] = v;
    }
  }
  const weight_kg = inferWeightKg(detail_rows, bullets);
  return {
    title,
    brand,
    weight_kg,
    in_stock: stockFromFields(item.inStock, item.inStockText),
    bullets,
    detail_rows,
    combined_text: [
      title ? `Title: ${title}` : "",
      brand ? `Brand: ${brand}` : "",
      bullets.length ? `Bullets:\n- ${bullets.join("\n- ")}` : "",
      Object.keys(detail_rows).length
        ? `Details:\n${Object.entries(detail_rows)
            .map(([k, v]) => `- ${k}: ${v}`)
            .join("\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}

function inferWeightKg(rows, bullets) {
  const cands = [];
  for (const [k, v] of Object.entries(rows)) {
    if (/peso|weight|kilogr|\bkg\b/i.test(k)) cands.push(v);
  }
  for (const b of bullets) {
    const m = String(b).match(/([0-9]+(?:[,.]?[0-9]+)?)\s*kg\b/i);
    if (m) cands.push(`${m[1]} kg`);
  }
  for (const c of cands) {
    const n = parsePrice(c);
    if (n && n > 0 && n < 1000) return n;
  }
  return null;
}
