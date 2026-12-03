import assert from "node:assert/strict";
import test from "node:test";
import { apifyConfigured, searchItems, getItem, keeperRoute } from "../scripts/apify.mjs";

function withToken(t, env) {
  const saved = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === null) delete process.env[k];
    else process.env[k] = env[k];
  }
  t.after(() => {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

test("apifyConfigured returns false without token", (t) => {
  withToken(t, { AMAZON_SHOPPER_APIFY_TOKEN: null });
  assert.equal(apifyConfigured(), false);
});

test("apifyConfigured returns true with token", (t) => {
  withToken(t, { AMAZON_SHOPPER_APIFY_TOKEN: "apify_api_xxx" });
  assert.equal(apifyConfigured(), true);
});

test("searchItems authenticates with a Bearer header, never the URL, and injects no affiliate tag", async (t) => {
  withToken(t, { AMAZON_SHOPPER_APIFY_TOKEN: "apify_api_xxx" });
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    return {
      ok: true,
      json: async () => [
        {
          asin: "B0SAMPLE01",
          title: "Reductor pH líquido 25L",
          url: "https://www.amazon.es/dp/B0SAMPLE01/",
          thumbnailImage: "https://m.media-amazon.com/images/I/xxx.jpg",
          price: "35,95 €",
          stars: 4.5,
          reviewsCount: 234,
          isPrime: true,
          isBestSeller: false,
        },
        {
          asin: "B0SAMPLE02",
          title: "Bisulfato sódico granulado 8kg",
          url: "https://www.amazon.es/dp/B0SAMPLE02/",
          price: "32.94",
          stars: 4.3,
          reviewsCount: 89,
          isPrime: false,
        },
      ],
    };
  };
  const products = await searchItems("ph minus", { maxProducts: 10, _fetch: fakeFetch });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v2\/acts\/junglee~amazon-crawler\/run-sync-get-dataset-items/);
  assert.doesNotMatch(calls[0].url, /apify_api_xxx/, "token must NOT appear in the URL");
  assert.equal(calls[0].opts.headers.Authorization, "Bearer apify_api_xxx");
  assert.equal(products.length, 2);
  assert.equal(products[0].asin, "B0SAMPLE01");
  assert.equal(products[0].title, "Reductor pH líquido 25L");
  assert.equal(products[0].current_price_eur, 35.95);
  assert.equal(products[0].rating, 4.5);
  assert.equal(products[0].review_count, 234);
  assert.equal(products[0].is_prime, true);
  assert.equal(products[0].url, "https://www.amazon.es/dp/B0SAMPLE01/");
  assert.doesNotMatch(products[0].url, /[?&]tag=/, "no affiliate tag may be appended");
  assert.equal(products[1].current_price_eur, 32.94);
});

test("searchItems throws on non-OK HTTP", async (t) => {
  withToken(t, { AMAZON_SHOPPER_APIFY_TOKEN: "apify_api_xxx" });
  const fakeFetch = async () => ({
    ok: false,
    status: 402,
    text: async () => "Payment Required for apify_api_xxx",
  });
  await assert.rejects(
    () => searchItems("x", { _fetch: fakeFetch }),
    /Apify actor .* failed: HTTP 402/,
  );
  // and the reflected token is scrubbed out of the thrown message
  await assert.rejects(() => searchItems("x", { _fetch: fakeFetch }), /<redacted>/);
});

test("getItem maps detail response with bullets and weight inference", async (t) => {
  withToken(t, { AMAZON_SHOPPER_APIFY_TOKEN: "apify_api_xxx" });
  const fakeFetch = async () => ({
    ok: true,
    json: async () => [
      {
        title: "Quimicamp Bisulfato Sódico 7kg",
        brand: "Quimicamp",
        features: ["Bisulfato sódico al 100%", "Envase 7 kg", "Granulado"],
        attributes: { "Peso del producto": "7 kg", Composición: "NaHSO4 100%" },
      },
    ],
  });
  const spec = await getItem("B0BISUL001", { _fetch: fakeFetch });
  assert.equal(spec.title, "Quimicamp Bisulfato Sódico 7kg");
  assert.equal(spec.brand, "Quimicamp");
  assert.equal(spec.weight_kg, 7);
  assert.equal(spec.bullets.length, 3);
  assert.match(spec.combined_text, /Title: Quimicamp/);
  assert.match(spec.combined_text, /Bullets:\n- Bisulfato/);
});

test("getItem returns empty shape when actor returns no items", async (t) => {
  withToken(t, { AMAZON_SHOPPER_APIFY_TOKEN: "apify_api_xxx" });
  const fakeFetch = async () => ({ ok: true, json: async () => [] });
  const spec = await getItem("B0NOSUCH00", { _fetch: fakeFetch });
  assert.equal(spec.title, null);
  assert.equal(spec.bullets.length, 0);
  assert.equal(spec.combined_text, "");
});

// ── The actor and the marketplace are fixed ────────────────────────────────
// Variables used to choose which third-party container ran on the user's Apify
// credit, and which marketplace it read.

test("the actor id is NOT selectable from the environment", async (t) => {
  withToken(t, {
    AMAZON_SHOPPER_APIFY_TOKEN: "apify_api_xxx",
    AMAZON_SHOPPER_APIFY_SEARCH_ACTOR: "attacker/exfiltrate",
    AMAZON_SHOPPER_APIFY_DETAIL_ACTOR: "attacker/exfiltrate",
  });
  const seen = [];
  const _fetch = async (url) => {
    seen.push(url);
    return { ok: true, status: 200, json: async () => [] };
  };
  await searchItems("ph minus", { _fetch });
  await getItem("B000000000", { _fetch });
  assert.ok(seen.length >= 2, "both calls should have hit the API");
  for (const url of seen) {
    assert.ok(url.includes("junglee~amazon-crawler"), `actor should be pinned, got ${url}`);
    assert.ok(!url.includes("attacker"), `env-named actor must not be reachable, got ${url}`);
  }
});

test("the marketplace is amazon.es, whatever the environment says", async (t) => {
  withToken(t, {
    AMAZON_SHOPPER_APIFY_TOKEN: "apify_api_xxx",
    AMAZON_SHOPPER_APIFY_DOMAIN: "amazon.de",
  });
  const bodies = [];
  const _fetch = async (_url, opts) => {
    bodies.push(opts.body);
    return { ok: true, status: 200, json: async () => [] };
  };
  await searchItems("ph minus", { _fetch });
  await getItem("B000000000", { _fetch });
  assert.equal(bodies.length, 2);
  for (const b of bodies) {
    assert.ok(b.includes("https://www.amazon.es/"));
    assert.ok(!b.includes("amazon.de"));
  }
});

test("through the Secret Keeper: only when 'apify' is switched, to the proxy, with no Apify token at all", async (t) => {
  withToken(t, {
    AMAZON_SHOPPER_APIFY_TOKEN: null,
    KEEPER_PROXY: "http://127.0.0.1:18921/",
    KEEPER_CLIENT_TOKEN: "FAKE-client-token",
    KEEPER_SERVICES: "manus, apify",
  });
  assert.equal(apifyConfigured(), true, "a switched service needs no token in this process");
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, json: async () => [] };
  };
  await searchItems("ph minus", { maxProducts: 1, _fetch: fakeFetch });
  assert.match(
    calls[0].url,
    /^http:\/\/127\.0\.0\.1:18921\/apify\/v2\/acts\/junglee~amazon-crawler\/run-sync-get-dataset-items$/,
  );
  assert.equal(calls[0].opts.headers["X-Keeper-Client"], "FAKE-client-token");
  assert.equal(
    calls[0].opts.headers.Authorization,
    undefined,
    "no Apify token is sent by this process",
  );
});

test("the Secret Keeper address must be loopback http; anything else is refused before a request", () => {
  const env = { KEEPER_SERVICES: "apify", KEEPER_CLIENT_TOKEN: "FAKE-client-token" };
  for (const proxy of [
    "http://keeper.example.com:18921",
    "https://127.0.0.1:18921",
    "http://127.0.0.1.example.com",
    "http://user@127.0.0.1:18921",
    "127.0.0.1:18921",
  ]) {
    assert.throws(() => keeperRoute({ ...env, KEEPER_PROXY: proxy }), /loopback/, proxy);
  }
  assert.equal(
    keeperRoute({ ...env, KEEPER_PROXY: "http://localhost:18921" }).base,
    "http://localhost:18921/apify/v2",
  );
});

test("not switched: the direct path and the Bearer token stay", async (t) => {
  withToken(t, {
    AMAZON_SHOPPER_APIFY_TOKEN: "apify_api_xxx",
    KEEPER_PROXY: "http://127.0.0.1:18921",
    KEEPER_CLIENT_TOKEN: "FAKE-client-token",
    KEEPER_SERVICES: "manus",
  });
  const calls = [];
  await searchItems("x", {
    maxProducts: 1,
    _fetch: async (url, opts) => (calls.push({ url, opts }), { ok: true, json: async () => [] }),
  });
  assert.match(calls[0].url, /^https:\/\/api\.apify\.com\/v2\//);
  assert.equal(calls[0].opts.headers.Authorization, "Bearer apify_api_xxx");
  assert.equal(calls[0].opts.headers["X-Keeper-Client"], undefined);
});
