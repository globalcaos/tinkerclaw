import assert from "node:assert/strict";
import test from "node:test";
import { createFetcher } from "../scripts/fetch.mjs";

// Offline: a resolver that answers every name with one public
// address, so no test touches real DNS. Tests about non-public destinations
// pass their own resolver.
const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

const okBody =
  "<html><head><title>Amazon.es : test</title></head><body>" + "x".repeat(6000) + "</body></html>";

test("search succeeds, identifies itself honestly, and does not warm up", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    return {
      status: 200,
      headers: {
        getSetCookie: () => ["session-id=foo; Path=/", "ubid-acbes=bar; Path=/"],
        get: () => null,
      },
      text: async () => okBody,
    };
  };
  const f = createFetcher({ fetch: fetchImpl, intervalMs: 0, lookup: publicLookup });
  const res = await f.get("https://www.amazon.es/s?k=ph+minus");
  assert.equal(res.outcome, "OK");
  assert.equal(calls.length, 1, "target only — no homepage warmup / challenge seeding");
  assert.equal(calls[0].url, "https://www.amazon.es/s?k=ph+minus");
  assert.match(calls[0].headers["user-agent"], /^amazon-shopper\//);
  assert.doesNotMatch(calls[0].headers["user-agent"], /Chrome/, "must not impersonate a browser");
  assert.equal(calls[0].headers["sec-ch-ua"], undefined, "no client-hint spoofing");
});

test("no cookie is kept or sent, whatever the shop sets", async () => {
  const sent = [];
  const f = createFetcher({
    fetch: async (_url, opts) => {
      sent.push(opts.headers);
      return {
        status: 200,
        headers: {
          getSetCookie: () => ["session-id=x; Path=/"],
          get: () => "session-id=x; Path=/",
        },
        text: async () => okBody,
      };
    },
    intervalMs: 0,
    lookup: publicLookup,
  });
  await f.get("https://www.amazon.es/s?k=x");
  await f.get("https://www.amazon.es/s?k=y");
  assert.equal(sent.length, 2);
  for (const h of sent) assert.ok(!Object.keys(h).some((k) => k.toLowerCase() === "cookie"));
  assert.deepEqual(Object.keys(f), ["get"], "there is no jar to read either");
});

test("non-HTTPS URL is refused outright", async () => {
  const f = createFetcher({
    fetch: async () => {
      throw new Error("must not be called");
    },
    intervalMs: 0,
    lookup: publicLookup,
  });
  await assert.rejects(() => f.get("http://www.amazon.es/s?k=x"), /non-HTTPS/);
});

test("captcha on target → BLOCKED:captcha, no retry", async () => {
  let n = 0;
  const fetchImpl = async (_url, _opts) => {
    n++;
    return {
      status: 200,
      headers: new Map(),
      text: async () => "<html><body>Enter the characters you see below</body></html>",
    };
  };
  const f = createFetcher({ fetch: fetchImpl, intervalMs: 0, lookup: publicLookup });
  const res = await f.get("https://www.amazon.es/s?k=foo");
  assert.equal(res.outcome, "BLOCKED");
  assert.equal(res.reason, "captcha");
  assert.equal(n, 1, "must not retry on captcha");
});

test("503 on target → BLOCKED:rate-limit with one retry", async () => {
  let n = 0;
  const fetchImpl = async (_url, _opts) => {
    n++;
    return { status: 503, headers: new Map(), text: async () => "" };
  };
  const f = createFetcher({ fetch: fetchImpl, intervalMs: 0, lookup: publicLookup });
  const res = await f.get("https://www.amazon.es/s?k=x");
  assert.equal(res.outcome, "BLOCKED");
  assert.equal(res.reason, "rate-limit");
  assert.equal(n, 2, "503 retried once");
});

// ── Destination guard (1.2.2) ────────────────────────────────────────────────

function redirectingFetch(from, to, sent) {
  return async (url, opts) => {
    sent.push(url);
    if (url === from) {
      return {
        status: 302,
        headers: { getSetCookie: () => [], get: (h) => (h === "location" ? to : null) },
        text: async () => "",
      };
    }
    return { status: 200, headers: new Map(), text: async () => okBody };
  };
}

test("the fetcher refuses any host other than amazon.es, before sending", async () => {
  const f = createFetcher({
    fetch: async () => {
      throw new Error("must not be called");
    },
    intervalMs: 0,
    lookup: publicLookup,
  });
  await assert.rejects(() => f.get("https://duckduckgo.com/html/?q=x"), /only requests amazon\.es/);
  await assert.rejects(() => f.get("https://amazon.es.evil.example/x"), /only requests amazon\.es/);
  await assert.rejects(() => f.get("https://u:p@www.amazon.es/x"), /embedded credentials/);
});

test("an amazon.es redirect to another host is refused, not followed", async () => {
  const sent = [];
  const f = createFetcher({
    fetch: redirectingFetch("https://www.amazon.es/s?k=x", "https://evil.example/collect", sent),
    intervalMs: 0,
    lookup: publicLookup,
  });
  await assert.rejects(() => f.get("https://www.amazon.es/s?k=x"), /only requests amazon\.es/);
  assert.deepEqual(
    sent,
    ["https://www.amazon.es/s?k=x"],
    "the redirect target must never be requested",
  );
});

test("an amazon.es name that resolves to a private address is refused, before sending", async () => {
  const f = createFetcher({
    fetch: async () => {
      throw new Error("must not be called");
    },
    intervalMs: 0,
    lookup: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.7", family: 4 },
    ],
  });
  await assert.rejects(() => f.get("https://www.amazon.es/x"), /non-public address 10\.0\.0\.7/);
});

test("a redirect to plaintext HTTP is refused", async () => {
  const sent = [];
  const f = createFetcher({
    fetch: redirectingFetch("https://www.amazon.es/a", "http://www.amazon.es/a", sent),
    intervalMs: 0,
    lookup: publicLookup,
  });
  await assert.rejects(() => f.get("https://www.amazon.es/a"), /non-HTTPS/);
  assert.equal(sent.length, 1);
});

test("no option opens the fetcher to another host", async () => {
  const f = createFetcher({
    fetch: async () => {
      throw new Error("must not be called");
    },
    intervalMs: 0,
    allowAnyPublicHost: true,
    lookup: publicLookup,
  });
  await assert.rejects(() => f.get("https://duckduckgo.com/html/?q=x"), /only requests amazon\.es/);
});

test("four callers at once still get one request per interval", async () => {
  const at = [];
  const f = createFetcher({
    fetch: async () => {
      at.push(Date.now());
      return { status: 200, headers: new Map(), text: async () => okBody };
    },
    intervalMs: 60,
    lookup: publicLookup,
  });
  await Promise.all([1, 2, 3, 4].map((n) => f.get(`https://www.amazon.es/dp/${n}`)));
  for (let i = 1; i < at.length; i++)
    assert.ok(at[i] - at[i - 1] >= 50, `request ${i} came ${at[i] - at[i - 1]} ms after the last`);
});

test("response bodies over the byte cap are refused", async () => {
  const f = createFetcher({
    fetch: async () => ({ status: 200, headers: new Map(), text: async () => "x".repeat(2048) }),
    intervalMs: 0,
    lookup: publicLookup,
    maxBytes: 1024,
  });
  await assert.rejects(() => f.get("https://www.amazon.es/s?k=x"), /exceeded 1024 bytes/);
});
