// node --test scripts/tinker-prod-ui.census.test.mjs
//
// 2026-12-26: /api/ui-build said "2 of 2 open pages on this build" while the phone app, in the
// background, still held an older kept copy, and that old page is what he saw on opening it. The
// census must name each open page's device and build, and keep the phone app's last page after its
// stream closed. This takes the REAL pageDevice and pageCensus out of tinker-prod-ui.mjs (the script
// boots a server and is not importable).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, "tinker-prod-ui.mjs"), "utf8");

function slice(header) {
  const start = SRC.indexOf(header);
  assert.ok(start >= 0, `tinker-prod-ui.mjs lost ${header}`);
  const end = SRC.indexOf("\n}\n", start);
  return SRC.slice(start, end + 2);
}

const pageDevice = new Function(`${slice("function pageDevice(req) {")}\nreturn pageDevice;`)();
const census = (pages, served, lastAppPage) =>
  new Function(
    "uiPages",
    "servedBundle",
    "lastAppPage",
    `${slice("function pageCensus() {")}\nreturn pageCensus();`,
  )(new Set(pages), () => served, lastAppPage);

const ua = (s) => ({ headers: { "user-agent": s } });

test("each page is named by its device", () => {
  assert.equal(
    pageDevice(
      ua("Mozilla/5.0 (Linux; Android 17; wv) Chrome/159.0 Mobile Safari/537.36 JarvisApp/514820"),
    ),
    "phone app",
  );
  assert.equal(
    pageDevice(ua("Mozilla/5.0 (Linux; Android 17) Chrome/159.0 Mobile Safari/537.36")),
    "phone browser",
  );
  assert.equal(
    pageDevice(ua("Mozilla/5.0 (X11; Linux aarch64) Chrome/159.0 Safari/537.36")),
    "computer",
  );
  assert.equal(pageDevice({ headers: {} }), "computer");
});

test("the census lists every open page with its device and build, and the app's last page", () => {
  const last = { have: "assets/index-OLD.js", since: 1, closedAt: 2 };
  const c = census(
    [
      { device: "computer", have: "assets/index-NEW.js", since: 10 },
      { device: "phone browser", have: "assets/index-OLD.js", since: 20 },
    ],
    "assets/index-NEW.js",
    last,
  );
  assert.equal(c.open, 2);
  assert.equal(c.onServed, 1);
  assert.deepEqual(c.stale, ["assets/index-OLD.js"]);
  assert.deepEqual(c.list, [
    { device: "computer", have: "assets/index-NEW.js", since: 10 },
    { device: "phone browser", have: "assets/index-OLD.js", since: 20 },
  ]);
  assert.deepEqual(c.lastAppPage, last);
});

test("the stream close remembers the phone app's page", () => {
  assert.match(SRC, /if \(page\.device === "phone app"\) \{\s*lastAppPage = \{ have: page\.have/);
});

test("only the owner's own page sees the devices and the app's last page", () => {
  const censusFor = new Function(
    `${slice("function censusFor(census, own) {")}\nreturn censusFor;`,
  )();
  const full = {
    open: 1,
    onServed: 1,
    stale: [],
    list: [{ device: "phone app" }],
    lastAppPage: { have: "x" },
  };
  assert.deepEqual(censusFor(full, true), full);
  assert.deepEqual(censusFor(full, false), { open: 1, onServed: 1, stale: [] });
  assert.match(
    SRC,
    /pages: censusFor\(pageCensus\(\), isOwnPage\(req\) && !seatIdFromReq\(req\)\)/,
  );
});
