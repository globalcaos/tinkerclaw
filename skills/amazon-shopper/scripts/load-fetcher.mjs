// load-fetcher.mjs — the page reader every command uses, and the tests' stand-in for it.

import { readFileSync } from "node:fs";
import { createFetcher } from "./fetch.mjs";

// AMAZON_SHOPPER_TEST_FIXTURES names a JSON file that maps a part of a URL to a canned page. It is parsed as
// data and never run. It replaces a variable that import()ed whatever path it held, removed in 1.2.0.
function createFixtureFetcher(map) {
  const entries = Object.entries(map);
  return {
    get: async (url) => {
      const hit = entries.find(([pattern]) => url.includes(pattern));
      if (!hit) return { outcome: "BLOCKED", reason: "no-fixture", body: "", finalUrl: url };
      return { outcome: "OK", body: hit[1], finalUrl: url };
    },
  };
}

export function loadFetcher() {
  const fixtures = process.env.AMAZON_SHOPPER_TEST_FIXTURES;
  if (fixtures) return createFixtureFetcher(JSON.parse(readFileSync(fixtures, "utf8")));
  return createFetcher();
}
