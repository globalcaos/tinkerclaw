// node --test scripts/tinker-prod-ui.live.test.mjs
//
// 2026-12-28: the live voice talk page (apps/live-voice, loopback :18832) is reached through the phone door
// at /live/, where the microphone is allowed. This takes the REAL routeLiveVoice out of tinker-prod-ui.mjs
// (the script boots a server and is not importable) and runs it against a stand-in live-voice service.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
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

const routeFor = (port) =>
  new Function(
    "http",
    "net",
    "LIVE_VOICE_PORT",
    `${slice("function isOwnPage(req) {")}\n${slice("function routeLiveVoice(req, res, url) {")}\nreturn routeLiveVoice;`,
  )(http, net, port);

/** A raw request with chosen headers (fetch will not set Host); resolves {status, body}. */
function raw(port, pathName, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathName, method, headers },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function serve(handler) {
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

test("the router sends /live and /live/* to routeLiveVoice, right after the PDF reader", () => {
  assert.match(SRC, /const LIVE_VOICE_PORT = Number\(process\.env\.LIVE_VOICE_PORT \|\| 18832\);/);
  assert.match(
    SRC,
    /proxyToPdfReview\(req, res, url\);\n {4}return;\n {2}\}\n {2}if \(routeLiveVoice\(req, res, url\)\) return;\n/,
  );
});

test("/live redirects to /live/ and keeps the query; other paths are not taken", async (t) => {
  const route = routeFor(1);
  const front = await serve((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!route(req, res, url)) {
      res.writeHead(418);
      res.end("not live");
    }
  });
  t.after(() => front.close());
  const base = `http://127.0.0.1:${front.address().port}`;
  const r = await fetch(`${base}/live?chat=agent%3Amain%3Atinker%3Ax`, { redirect: "manual" });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/live/?chat=agent%3Amain%3Atinker%3Ax");
  assert.equal((await fetch(`${base}/lively`)).status, 418);
  assert.equal((await fetch(`${base}/tinker/live/`)).status, 418);
});

test("/live/* reaches the service with the prefix stripped, the query kept and no credentials", async (t) => {
  const seen = [];
  const upstream = await serve((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url, method: req.method, headers: req.headers, body });
      res.writeHead(201, { "content-type": "application/json", "x-from": "live-voice" });
      res.end('{"ok":true}');
    });
  });
  t.after(() => upstream.close());
  const route = routeFor(upstream.address().port);
  const front = await serve((req, res) => route(req, res, new URL(req.url, "http://127.0.0.1")));
  t.after(() => front.close());
  const base = `http://127.0.0.1:${front.address().port}`;

  const page = await fetch(`${base}/live/`, {
    headers: { authorization: "Bearer secret", cookie: "door=1" },
  });
  assert.equal(page.status, 201);
  assert.equal(page.headers.get("x-from"), "live-voice");
  assert.equal(seen[0].url, "/");
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].headers.cookie, undefined);
  assert.equal(seen[0].headers.host, `127.0.0.1:${upstream.address().port}`);

  const turn = await fetch(`${base}/live/api/turn?sid=abc&lang=es`, {
    method: "POST",
    headers: { "content-type": "audio/webm" },
    body: "audio-bytes",
  });
  assert.equal(turn.status, 201);
  assert.deepEqual(
    {
      url: seen[1].url,
      method: seen[1].method,
      type: seen[1].headers["content-type"],
      body: seen[1].body,
    },
    { url: "/api/turn?sid=abc&lang=es", method: "POST", type: "audio/webm", body: "audio-bytes" },
  );
});

test("a stopped live-voice service gives a 502 that names it", async (t) => {
  const free = await serve(() => {});
  const port = free.address().port;
  await new Promise((r) => free.close(r));
  const route = routeFor(port);
  const front = await serve((req, res) => route(req, res, new URL(req.url, "http://127.0.0.1")));
  t.after(() => front.close());
  const r = await fetch(`http://127.0.0.1:${front.address().port}/live/app.js`);
  assert.equal(r.status, 502);
  assert.match(
    await r.text(),
    new RegExp(`live-voice is not answering on 127\\.0\\.0\\.1:${port}`),
  );
});

test("a page of another site gets a 403 and never reaches the service (DNS rebinding, foreign Origin)", async (t) => {
  const seen = [];
  const upstream = await serve((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  t.after(() => upstream.close());
  const up = upstream.address().port;
  const route = routeFor(up);
  const front = await serve((req, res) => route(req, res, new URL(req.url, "http://127.0.0.1")));
  t.after(() => front.close());
  const fp = front.address().port;

  for (const headers of [
    { host: `evil.example:${fp}` },
    { host: "evil.example" },
    { host: `127.0.0.1:${fp}`, origin: "http://evil.example" },
    { host: `127.0.0.1:${fp}`, origin: "null" },
  ]) {
    const r = await raw(fp, "/live/api/areas", headers, "POST");
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  assert.equal(seen.length, 0, "nothing reached the service");

  const own = await raw(
    fp,
    "/live/api/session",
    {
      host: `127.0.0.1:${fp}`,
      origin: `http://127.0.0.1:${fp}`,
    },
    "POST",
  );
  assert.equal(own.status, 200, "his own page passes");
  assert.equal(seen[0].host, `127.0.0.1:${up}`);
  assert.equal(
    seen[0].origin,
    `http://127.0.0.1:${up}`,
    "Origin rewritten to the service's own form",
  );
  assert.equal((await raw(fp, "/live/", { host: `localhost:${fp}` })).status, 200);
  assert.equal(seen[1].origin, undefined, "no Origin is added when none came");
});

test("when the page goes away mid-turn the upstream request is dropped too", async (t) => {
  let upstreamClosed;
  const closed = new Promise((r) => (upstreamClosed = r));
  const upstream = await serve((req, res) => {
    res.on("close", () => upstreamClosed(res.writableFinished));
  });
  t.after(() => upstream.close());
  const route = routeFor(upstream.address().port);
  const front = await serve((req, res) => route(req, res, new URL(req.url, "http://127.0.0.1")));
  t.after(() => front.close());
  const req = http.request({
    host: "127.0.0.1",
    port: front.address().port,
    path: "/live/api/turn?sid=a&text=x",
    method: "POST",
  });
  req.on("error", () => {});
  req.end();
  setTimeout(() => req.destroy(), 50);
  const finished = await Promise.race([
    closed,
    new Promise((r) => setTimeout(() => r("still open"), 2_000)),
  ]);
  assert.equal(finished, false, "the upstream turn was cut, not answered");
});
