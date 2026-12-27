// node --test scripts/phone-door/door.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  addDevice,
  apkNameOk,
  backupRelPath,
  checkBind,
  createDoor,
  devicesFile,
  firstDataFrame,
  issuePairCode,
  loadRows,
  packNameOk,
  pairCodesFile,
  revokeDevice,
  saveRows,
  signInOf,
  upstreamHeaders,
} from "./door.mjs";
import { createTerminal, openableUrl } from "./term.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GW = "FAKE-GATEWAY-TOKEN-0123456789";

let tmp, dir, tripDir, upstream, upPort, lastUpgrade, door, doorPort, phone, liveSockets;

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(server.address().port)),
  );
}

function req(port, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    // The door's client is the phone app unless a test says otherwise (2026-11-26: non-Android
    // browsers skip the app menu after pairing).
    headers = { "User-Agent": "Mozilla/5.0 (Linux; Android 16) JarvisApp", ...headers };
    const r = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, (res) => {
      const bufs = [];
      res.on("data", (d) => bufs.push(d));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(bufs).toString("utf8"),
        }),
      );
    });
    r.on("error", reject);
    if (body) {
      r.write(body);
    }
    r.end();
  });
}
const get = (urlPath, opts) => req(doorPort, "GET", urlPath, opts);
const form = (port, urlPath, fields, headers = {}) =>
  req(port, "POST", urlPath, {
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Upgrade through the door; resolves { status, echo } (echo = what came back for "ping"). */
function upgrade(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({
      host: "127.0.0.1",
      port,
      path: "/",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        Origin: `http://127.0.0.1:${port}`,
        ...headers,
      },
    });
    r.on("upgrade", (res, socket) => {
      socket.once("data", (d) => {
        socket.destroy();
        resolve({ status: res.statusCode, echo: d.toString("utf8") });
      });
      socket.write("ping");
    });
    r.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode, headers: res.headers });
    });
    r.on("error", reject);
    r.end();
  });
}

/** One client frame: masked unless told otherwise, with a 7, 16 or (len64) 64 bit length. */
function wsFrame(opcode, payload, { fin = true, rsv1 = false, mask = true, len64 = false } = {}) {
  const body = Buffer.from(payload);
  const n = body.length;
  const ext = len64 ? Buffer.alloc(8) : Buffer.alloc(n < 126 ? 0 : 2);
  if (len64) {
    ext.writeBigUInt64BE(BigInt(n));
  } else if (n >= 126) {
    ext.writeUInt16BE(n);
  }
  const key = mask ? Buffer.from([0x37, 0xfa, 0x21, 0x3d]) : Buffer.alloc(0);
  const b0 = (fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | opcode;
  const b1 = (mask ? 0x80 : 0) | (len64 ? 127 : n < 126 ? n : 126);
  const data = mask ? body.map((b, i) => b ^ key[i & 3]) : body;
  return Buffer.concat([Buffer.from([b0, b1]), ext, key, data]);
}

/** The text of a gateway sign-in request, as the app sends it (ConnectionManager: node / ui). */
function signInText(role, { mode = role === "node" ? "node" : "ui", pad = "" } = {}) {
  return JSON.stringify({
    type: "req",
    id: "c-1",
    method: "connect",
    params: {
      minProtocol: 3,
      maxProtocol: 3,
      client: { id: "openclaw-android", mode },
      role,
      ...(pad ? { userAgent: pad } : {}),
    },
  });
}

async function waitFor(test, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (test()) {
      return true;
    }
    await sleep(10);
  }
  return Boolean(test());
}

/**
 * A WebSocket through a door: `native` (OkHttp, no Origin) or a page (WebView, own Origin). `send` goes
 * out one part at a time, 20 ms apart. Resolves { socket, port, got, isOpen(), closed }.
 */
function openWs(port, token, { native = true, send = [] } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Connection: "Upgrade", Upgrade: "websocket", "X-Jarvis-Device": token };
    if (native) {
      headers["User-Agent"] = "okhttp/4.12.0";
    } else {
      headers["User-Agent"] = "Mozilla/5.0 (Linux; Android 16; wv)";
      headers.Origin = `http://127.0.0.1:${port}`;
    }
    const r = http.request({ host: "127.0.0.1", port, path: "/", headers });
    r.on("upgrade", async (_res, socket) => {
      let open = true;
      const ws = { socket, port: socket.localPort, got: [], isOpen: () => open };
      ws.closed = new Promise((c) =>
        socket.on("close", () => {
          open = false;
          c();
        }),
      );
      socket.on("error", () => {});
      socket.on("data", (d) => ws.got.push(d)); // the upstream echoes every byte
      for (const part of send) {
        socket.write(part);
        await sleep(20);
      }
      resolve(ws);
    });
    r.on("response", (res) => {
      res.resume();
      reject(new Error(`no upgrade: ${res.statusCode}`));
    });
    r.on("error", reject);
    r.end();
  });
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phone-door-"));
  dir = path.join(tmp, "door");
  tripDir = path.join(tmp, "trip");
  upstream = http.createServer((q, s) => {
    if (q.url === "/sse" || q.url.startsWith("/api/ui-events?")) {
      s.writeHead(200, { "Content-Type": "text/event-stream" });
      s.write("data: 0\n\n");
      const t = setInterval(() => s.write("data: tick\n\n"), 50);
      s.on("close", () => clearInterval(t));
      return;
    }
    if (q.url === "/slow-body") {
      let n = 0;
      q.on("data", (d) => (n += d.length));
      q.on("end", () => s.end(JSON.stringify({ got: n })));
      return;
    }
    s.writeHead(200, { "Content-Type": "application/json", "X-Up": "yes" });
    s.end(JSON.stringify({ method: q.method, url: q.url, headers: q.headers }));
  });
  upstream.on("upgrade", (q, socket) => {
    lastUpgrade = q.headers;
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
    );
    socket.on("data", (d) => socket.write(d));
    socket.on("error", () => {});
  });
  upPort = await listen(upstream);
  ({ server: door, liveSockets } = createDoor({
    dir,
    upstream: `127.0.0.1:${upPort}`,
    tripDir,
    backupDir: path.join(tmp, "backup"),
    readGatewayToken: () => GW,
    revokeSweepMs: 100,
    // Never the default under the real home folder, whatever a test posts.
    trailFile: path.join(tmp, "trail-main", "trail.jsonl"),
  }));
  doorPort = await listen(door);
  phone = addDevice(dir, "Alex flip phone");
});

after(() => {
  door.close();
  upstream.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("phone door", () => {
  it("health is open", async () => {
    const r = await get("/door/health");
    assert.equal(r.status, 200);
    assert.equal(r.body, "ok");
  });

  it("unauthenticated: browser navigation is sent to login, everything else gets 401 JSON", async () => {
    const nav = await get("/tinker/", { headers: { Accept: "text/html,application/xhtml+xml" } });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.location, "/door/login");
    const api = await get("/tinker/api/x", { headers: { Accept: "application/json" } });
    assert.equal(api.status, 401);
    assert.deepEqual(JSON.parse(api.body), { error: "unauthorized" });
  });

  it("cookie auth proxies, rewrites Host/Origin/Referer and strips the device credential", async () => {
    const r = await get("/tinker/api/echo?q=1", {
      headers: {
        Cookie: `other=1; jarvis_device=${phone.token}; theme=dark`,
        Host: "100.64.0.10:18794",
        Origin: "http://100.64.0.10:18794",
        Referer: "http://100.64.0.10:18794/tinker/?phone=1",
        "X-Jarvis-Device": phone.token,
      },
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers["x-up"], "yes");
    const echo = JSON.parse(r.body);
    assert.equal(echo.url, "/tinker/api/echo?q=1");
    assert.equal(echo.headers.host, `127.0.0.1:${upPort}`);
    assert.equal(echo.headers.origin, `http://127.0.0.1:${upPort}`);
    assert.equal(echo.headers.referer, `http://127.0.0.1:${upPort}/tinker/?phone=1`);
    assert.equal(echo.headers.cookie, "other=1; theme=dark");
    assert.equal(echo.headers["x-jarvis-device"], undefined);
    assert.ok(!JSON.stringify(echo).includes(phone.token));
  });

  it("header auth works and the cookie header is dropped when only the device cookie was in it", async () => {
    const r = await req(doorPort, "POST", "/tinker/api/post", {
      headers: { "X-Jarvis-Device": phone.token, "Content-Type": "text/plain" },
      body: "hello",
    });
    assert.equal(r.status, 200);
    const echo = JSON.parse(r.body);
    assert.equal(echo.method, "POST");
    assert.equal(echo.headers["x-jarvis-device"], undefined);
    const c = await get("/x", { headers: { Cookie: `jarvis_device=${phone.token}` } });
    assert.equal(JSON.parse(c.body).headers.cookie, undefined);
  });

  it("updates lastSeenAt", async () => {
    await get("/x", { headers: { "X-Jarvis-Device": phone.token } });
    const row = loadRows(devicesFile(dir)).find((x) => x.id === phone.row.id);
    assert.ok(row.lastSeenAt);
  });

  it("files are 0600 and the dir 0700", () => {
    assert.equal(fs.statSync(devicesFile(dir)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  });

  it("WebSocket upgrade passes with auth, rewritten and stripped", async () => {
    const r = await upgrade(doorPort, {
      Cookie: `jarvis_device=${phone.token}`,
      "X-Jarvis-Device": phone.token,
    });
    assert.equal(r.status, 101);
    assert.equal(r.echo, "ping");
    assert.equal(lastUpgrade.host, `127.0.0.1:${upPort}`);
    assert.equal(lastUpgrade.origin, `http://127.0.0.1:${upPort}`);
    assert.equal(lastUpgrade.cookie, undefined);
    assert.equal(lastUpgrade["x-jarvis-device"], undefined);
    // The phone hung up (the helper destroys its socket): the door must not keep the pair open.
    for (let i = 0; i < 50 && liveSockets() > 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(liveSockets(), 0);
  });

  it("each WebSocket leaves an open and a close line that name its owner", async () => {
    const file = path.join(dir, "streams.jsonl");
    const lines = () =>
      fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    const before = lines().length;
    const auth = { Cookie: `jarvis_device=${phone.token}`, "X-Jarvis-Device": phone.token };
    // The app's own gateway link is OkHttp; its page is a WebView.
    assert.equal((await upgrade(doorPort, { ...auth, "User-Agent": "okhttp/4.12.0" })).status, 101);
    assert.equal(
      (await upgrade(doorPort, { ...auth, "User-Agent": "Mozilla/5.0 (Linux; Android 15; wv)" }))
        .status,
      101,
    );
    for (let i = 0; i < 50 && liveSockets() > 0; i++) {
      await sleep(20);
    }
    const rows = lines()
      .slice(before)
      .map((l) => JSON.parse(l));
    const opens = rows.filter((r) => r.ev === "open");
    const closes = rows.filter((r) => r.ev === "close");
    assert.deepEqual(
      opens.map((r) => r.kind),
      ["native", "page"],
    );
    assert.ok(
      opens.every((r) => r.device && r.device === opens[0].device && r.path === "/" && r.port > 0),
    );
    assert.deepEqual(closes.map((r) => r.id).toSorted(), opens.map((r) => r.id).toSorted());
    // "ping" went up and its echo came back: both counters moved.
    assert.ok(closes.every((r) => r.rx >= 4 && r.tx > 0 && r.ms >= 0));
    assert.ok(rows.every((r) => r.boot === rows[0].boot && !("query" in r)));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it("WebSocket upgrade without auth is refused with 401", async () => {
    lastUpgrade = null;
    const r = await upgrade(doorPort);
    assert.equal(r.status, 401);
    assert.equal(lastUpgrade, null);
  });

  it("login page posts a token and sets the cookie", async () => {
    const page = await get("/door/login");
    assert.equal(page.status, 200);
    assert.match(page.body, /type="password"/);
    const bad = await req(doorPort, "POST", "/door/login", {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "token=nope-nope-nope",
    });
    assert.equal(bad.status, 401);
    const ok = await req(doorPort, "POST", "/door/login", {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `token=${encodeURIComponent(phone.token)}`,
    });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.location, "/tinker/");
    assert.equal(
      ok.headers["set-cookie"][0],
      `jarvis_device=${phone.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`,
    );
  });

  it("whoami names the device", async () => {
    const r = await get("/door/whoami", { headers: { "X-Jarvis-Device": phone.token } });
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).id, phone.row.id);
    assert.equal(JSON.parse(r.body).publicOrigin, null);
  });

  it("pair code: works once, hands over cookie and deep link, then is gone", async () => {
    const { code } = issuePairCode(dir, phone.row.id, { token: phone.token });
    // A GET (a link-preview fetcher, or the phone before its script runs) does not spend it.
    for (let i = 0; i < 2; i++) {
      const look = await get(`/door/pair?code=${code}`);
      assert.equal(look.status, 200);
      assert.equal(look.headers["set-cookie"], undefined);
      assert.match(look.body, /method="post" action="\/door\/pair"/);
      assert.ok(!look.body.includes(phone.token));
      assert.ok(!look.body.includes(GW));
    }
    const r = await form(doorPort, "/door/pair", { code });
    assert.equal(r.status, 200);
    assert.equal(r.headers["set-cookie"][0].split(";")[0], `jarvis_device=${phone.token}`);
    const door = encodeURIComponent(`http://127.0.0.1:${doorPort}`);
    assert.ok(r.body.includes(`jarvis://pair?door=${door}&amp;device=${phone.token}&amp;gw=${GW}`));
    assert.match(r.body, /No app build/);
    assert.equal((await form(doorPort, "/door/pair", { code })).status, 404);
    assert.equal((await get(`/door/pair?code=${code}`)).status, 404);
    // Reload with the cookie the first POST set: the page comes back.
    const reload = await get("/door/pair", { headers: { Cookie: `jarvis_device=${phone.token}` } });
    assert.equal(reload.status, 200);
    assert.match(reload.body, /jarvis:\/\/pair\?/);
    assert.ok(!fs.readFileSync(path.join(dir, "pair-codes.json"), "utf8").includes(phone.token));
  });

  it("pair code from a laptop browser: signed in and sent straight to Tinker, no app menu", async () => {
    const { code } = issuePairCode(dir, phone.row.id, { token: phone.token });
    const r = await form(
      doorPort,
      "/door/pair",
      { code },
      {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; ARM64) Chrome/140.0",
      },
    );
    assert.equal(r.status, 303);
    assert.equal(r.headers.location, "/tinker/");
    assert.equal(r.headers["set-cookie"][0].split(";")[0], `jarvis_device=${phone.token}`);
    assert.ok(!r.body.includes("Download the Jarvis app"));
  });

  it("pair code: expired codes are refused", async () => {
    const { code } = issuePairCode(dir, phone.row.id, {
      token: phone.token,
      now: Date.now() - 16 * 60 * 1000,
    });
    assert.equal((await get(`/door/pair?code=${code}`)).status, 404);
    assert.equal((await form(doorPort, "/door/pair", { code })).status, 404);
  });

  it("pair code without a token rotates the device token on use", async () => {
    const d = addDevice(dir, "Spare");
    const { code } = issuePairCode(dir, d.row.id);
    const r = await form(doorPort, "/door/pair", { code });
    assert.equal(r.status, 200);
    const fresh = decodeURIComponent(r.headers["set-cookie"][0].split(";")[0].split("=")[1]);
    assert.notEqual(fresh, d.token);
    assert.equal((await get("/x", { headers: { "X-Jarvis-Device": fresh } })).status, 200);
    assert.equal((await get("/x", { headers: { "X-Jarvis-Device": d.token } })).status, 401);
  });

  it("app: latest.json and the apk are served; bad names and traversal are refused", async () => {
    const app = path.join(dir, "app");
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, "jarvis-1.apk"), "APKBYTES");
    fs.writeFileSync(
      path.join(app, "latest.json"),
      JSON.stringify({
        versionCode: 1,
        versionName: "1.0",
        file: "jarvis-1.apk",
        sha256: "x",
        notes: "",
      }),
    );
    const h = { "X-Jarvis-Device": phone.token };
    const latest = await get("/door/app/latest.json", { headers: h });
    assert.equal(JSON.parse(latest.body).file, "jarvis-1.apk");
    const apk = await get("/door/app/jarvis-1.apk", { headers: h });
    assert.equal(apk.status, 200);
    assert.equal(apk.headers["content-type"], "application/vnd.android.package-archive");
    assert.equal(apk.headers["content-length"], "8");
    assert.equal(apk.body, "APKBYTES");
    for (const p of [
      "/door/app/..%2Fdevices.json",
      "/door/app/%2e%2e%2fx.apk",
      "/door/app/latest.apk/../x",
    ]) {
      assert.equal((await get(p, { headers: h })).status, 404, p);
    }
    assert.equal(apkNameOk("../x.apk"), false);
    assert.equal(apkNameOk("jarvis-1.2.apk"), true);
    const unauth = await get("/door/app/jarvis-1.apk");
    assert.equal(unauth.status, 401);
  });

  it("pack: pack.json and the zip are served, bad names refused, outcomes audited", async () => {
    const app = path.join(dir, "app");
    fs.mkdirSync(app, { recursive: true });
    const h = { "X-Jarvis-Device": phone.token };
    assert.equal((await get("/door/app/pack.json", { headers: h })).status, 404);
    fs.writeFileSync(path.join(app, "pack-7.zip"), "PK-ZIP");
    fs.writeFileSync(
      path.join(app, "pack.json"),
      JSON.stringify({ version: 7, file: "pack-7.zip", sha256: "x", size: 6, sig: "s" }),
    );
    const pointer = await get("/door/app/pack.json", { headers: h });
    assert.equal(pointer.status, 200);
    assert.equal(JSON.parse(pointer.body).version, 7);
    const zip = await get("/door/app/pack-7.zip", { headers: h });
    assert.equal(zip.status, 200);
    assert.equal(zip.headers["content-type"], "application/zip");
    assert.equal(zip.body, "PK-ZIP");
    for (const p of [
      "/door/app/pack-8.zip",
      "/door/app/pack-7.zip.part",
      "/door/app/pack-..%2Fdevices.json",
    ]) {
      assert.equal((await get(p, { headers: h })).status, 404, p);
    }
    assert.equal(packNameOk("pack-1.zip"), true);
    assert.equal(packNameOk("pack-x.zip"), false);
    assert.equal((await get("/door/app/pack-7.zip")).status, 401);
    const r = await get(
      "/door/app/pack-installed?version=7&status=rolled-back&engine=javascriptengine&app=425600&detail=boom",
      { headers: h },
    );
    assert.equal(r.status, 200);
    const last = fs.readFileSync(path.join(dir, "audit.jsonl"), "utf8").trim().split("\n").pop();
    assert.deepEqual(
      { ...JSON.parse(last), at: undefined },
      {
        at: undefined,
        event: "pack-installed",
        device: phone.row.id,
        version: 7,
        status: "rolled-back",
        engine: "javascriptengine",
        app: "425600",
        detail: "boom",
      },
    );
    assert.equal((await get("/door/app/pack-installed?version=x", { headers: h })).status, 400);
    const report =
      "kind: java-crash\nat: 1793000000000\napp: 428530\nthread: main\n" +
      "headline: java.lang.IllegalStateException: boom\n\nat ai.openclaw.app.X.y(X.kt:1)\n";
    assert.equal((await req(doorPort, "POST", "/door/app/crash", { body: report })).status, 401);
    const c = await req(doorPort, "POST", "/door/app/crash", { headers: h, body: report });
    assert.equal(c.status, 200);
    const crash = JSON.parse(
      fs.readFileSync(path.join(dir, "audit.jsonl"), "utf8").trim().split("\n").pop(),
    );
    assert.equal(crash.event, "app-crash");
    assert.equal(crash.kind, "java-crash");
    assert.equal(crash.app, "428530");
    assert.equal(crash.headline, "java.lang.IllegalStateException: boom");
    assert.equal(fs.readFileSync(path.join(dir, "crashes", crash.file), "utf8"), report);
  });

  it("ledger: lines get device and receive time, the file rotates at the cap", async () => {
    const h = { "X-Jarvis-Device": phone.token };
    const file = path.join(dir, "ledger.jsonl");
    const lines =
      '{"kind":"wake","reason":"push","startAt":1793000000000}\n' +
      "not json\n[1,2]\n\n" +
      '{"kind":"fg","startAt":1793000100000}\n';
    assert.equal((await req(doorPort, "POST", "/api/ledger", { body: lines })).status, 401);
    assert.equal(fs.existsSync(file), false);
    const r = await req(doorPort, "POST", "/api/ledger", { headers: h, body: lines });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { ok: true, stored: 2, skipped: 2 });
    const got = fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      got.map((g) => [g.kind, g.device]),
      [
        ["wake", "Alex flip phone"],
        ["fg", "Alex flip phone"],
      ],
    );
    assert.equal(got[0].reason, "push");
    assert.ok(Date.parse(got[0].receivedAt) > 0);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // GET is not the ledger's: it goes upstream like any other path.
    assert.equal(JSON.parse((await get("/api/ledger", { headers: h })).body).url, "/api/ledger");
    const big = `${JSON.stringify({ kind: "fg", pad: "x".repeat(1000) })}\n`.repeat(300);
    assert.equal(
      (await req(doorPort, "POST", "/api/ledger", { headers: h, body: big })).status,
      413,
    );

    // Rotation, on a door with a 400-byte cap: two lines fit, the third rotates.
    const d2 = path.join(tmp, "door-ledger");
    const { server } = createDoor({
      dir: d2,
      upstream: `127.0.0.1:${upPort}`,
      tripDir,
      readGatewayToken: () => GW,
      ledgerMaxBytes: 400,
    });
    const port = await listen(server);
    try {
      const dev = addDevice(d2, "Flip");
      const one = `${JSON.stringify({ kind: "fg", pad: "y".repeat(150) })}\n`;
      const hd = { "X-Jarvis-Device": dev.token };
      for (let i = 0; i < 3; i++) {
        assert.equal(
          (await req(port, "POST", "/api/ledger", { headers: hd, body: one })).status,
          200,
        );
      }
      const f2 = path.join(d2, "ledger.jsonl");
      assert.equal(fs.readFileSync(f2, "utf8").trim().split("\n").length, 1);
      assert.equal(fs.readFileSync(`${f2}.1`, "utf8").trim().split("\n").length, 2);
    } finally {
      server.close();
    }
  });

  it("trip: served from TRIP_DIR with no-cache, 404 page when missing", async () => {
    const h = { "X-Jarvis-Device": phone.token };
    assert.equal((await get("/trip/", { headers: h })).status, 404);
    fs.mkdirSync(tripDir, { recursive: true });
    fs.writeFileSync(path.join(tripDir, "trip.html"), "<html>trip</html>");
    fs.writeFileSync(path.join(tripDir, "trip.json"), '{"version":1}');
    const t = await get("/trip/", { headers: h });
    assert.equal(t.status, 200);
    assert.equal(t.headers["cache-control"], "no-cache");
    assert.equal(t.body, "<html>trip</html>");
    const j = await get("/trip/trip.json", { headers: h });
    assert.equal(JSON.parse(j.body).version, 1);
    assert.equal((await get("/trip/other.json", { headers: h })).status, 404);
    for (const p of ["/trip/constructor", "/trip/__proto__", "/trip/toString"]) {
      assert.equal((await get(p, { headers: h })).status, 404, p);
    }
  });

  it("revoke stops the token at the next request", async () => {
    const d = addDevice(dir, "Lost phone");
    assert.equal((await get("/x", { headers: { "X-Jarvis-Device": d.token } })).status, 200);
    revokeDevice(dir, d.row.id);
    assert.equal((await get("/x", { headers: { "X-Jarvis-Device": d.token } })).status, 401);
  });

  it("the audit log never holds a token", () => {
    const log = fs.readFileSync(path.join(dir, "audit.jsonl"), "utf8");
    assert.match(log, /login_ok/);
    assert.match(log, /pair_used/);
    assert.ok(!log.includes(phone.token));
    assert.ok(!log.includes(GW));
  });

  it("upstream down -> 502", async () => {
    const dead = http.createServer();
    const deadPort = await listen(dead);
    await new Promise((r) => dead.close(r));
    const { server } = createDoor({ dir, upstream: `127.0.0.1:${deadPort}`, tripDir });
    const port = await listen(server);
    const r = await req(port, "GET", "/x", { headers: { "X-Jarvis-Device": phone.token } });
    server.close();
    assert.equal(r.status, 502);
  });

  it("8 distinct bad credentials in 10 minutes -> 429 with Retry-After; a valid token still passes", async () => {
    const { server } = createDoor({ dir, upstream: `127.0.0.1:${upPort}`, tripDir });
    const port = await listen(server);
    const codes = [];
    for (let i = 0; i < 8; i++) {
      codes.push(
        (await req(port, "GET", "/x", { headers: { "X-Jarvis-Device": `wrong-token-${i}` } }))
          .status,
      );
    }
    assert.deepEqual(codes, [401, 401, 401, 401, 401, 401, 401, 429]);
    const bad = await req(port, "GET", "/x", { headers: { "X-Jarvis-Device": "wrong-token-x" } });
    assert.equal(bad.status, 429);
    assert.ok(Number(bad.headers["retry-after"]) > 0);
    assert.equal((await upgrade(port, { "X-Jarvis-Device": "wrong-token-y" })).status, 429);
    // The owner's own token is never locked out by somebody else's (or its own stale) failures.
    const ok = await req(port, "GET", "/x", { headers: { "X-Jarvis-Device": phone.token } });
    assert.equal(ok.status, 200);
    assert.equal((await upgrade(port, { "X-Jarvis-Device": phone.token })).status, 101);
    const login = await form(port, "/door/login", { token: phone.token });
    assert.equal(login.status, 303);
    assert.equal((await req(port, "GET", "/door/health")).status, 200);
    server.close();
    const limited = fs
      .readFileSync(path.join(dir, "audit.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.includes('"rate_limited"'));
    assert.equal(limited.length, 1, "one rate_limited line per address per window");
  });

  it("one stale token replayed many times counts once, and never hides a valid header", async () => {
    const { server } = createDoor({ dir, upstream: `127.0.0.1:${upPort}`, tripDir });
    const port = await listen(server);
    const stale = "jd_stale-token-from-before-the-re-pair";
    for (let i = 0; i < 20; i++) {
      assert.equal((await upgrade(port, { "X-Jarvis-Device": stale })).status, 401);
    }
    const both = await req(port, "GET", "/x", {
      headers: { Cookie: `jarvis_device=${stale}`, "X-Jarvis-Device": phone.token },
    });
    assert.equal(both.status, 200);
    assert.equal(JSON.parse(both.body).headers.cookie, undefined);
    assert.equal(
      (await req(port, "GET", "/x", { headers: { "X-Jarvis-Device": "another-wrong-one" } }))
        .status,
      401,
    );
    server.close();
  });

  it("a page on another origin (another port of the same IP) is refused, HTTP and upgrade", async () => {
    const host = "100.64.0.20:18794";
    const evil = "http://100.64.0.20:8740";
    const auth = { Cookie: `jarvis_device=${phone.token}`, Host: host };
    const post = await req(doorPort, "POST", "/api/ui-state", {
      headers: { ...auth, Origin: evil, "Content-Type": "text/plain" },
      body: "{}",
    });
    assert.equal(post.status, 403);
    assert.equal((await get("/x", { headers: { ...auth, Origin: evil } })).status, 403);
    const viaReferer = await req(doorPort, "POST", "/x", {
      headers: { ...auth, Referer: `${evil}/evil` },
      body: "{}",
    });
    assert.equal(viaReferer.status, 403);
    const nullPost = await req(doorPort, "POST", "/x", {
      headers: { ...auth, Origin: "null" },
      body: "{}",
    });
    assert.equal(nullPost.status, 403);
    const loginCsrf = await form(doorPort, "/door/login", { token: phone.token }, { Origin: evil });
    assert.equal(loginCsrf.status, 403);
    lastUpgrade = null;
    assert.equal((await upgrade(doorPort, { ...auth, Origin: evil })).status, 403);
    assert.equal(lastUpgrade, null);
    // The door's own page, and clients that send no Origin, pass.
    const own = await req(doorPort, "POST", "/x", {
      headers: { ...auth, Origin: `http://${host}`, Referer: `http://${host}/tinker/` },
      body: "{}",
    });
    assert.equal(own.status, 200);
    assert.equal(JSON.parse(own.body).headers.origin, `http://127.0.0.1:${upPort}`);
    assert.equal((await upgrade(doorPort, { ...auth, Origin: `http://${host}` })).status, 101);
  });

  it("a card's policy report is refused with no audit line; any other refused address keeps its line", async () => {
    const lines = () =>
      fs.readFileSync(path.join(dir, "audit.jsonl"), "utf8").trim().split("\n").length;
    const post = async (url) =>
      (await req(doorPort, "POST", url, { headers: { Origin: "null" }, body: "{}" })).status;
    const before = lines();
    assert.equal(await post("/tinker/api/csp-report"), 403);
    assert.equal(lines(), before);
    assert.equal(await post("/x"), 403);
    assert.equal(lines(), before + 1);
  });

  it("a slow upload is not cut by the first-byte timer", async () => {
    const { server } = createDoor({
      dir,
      upstream: `127.0.0.1:${upPort}`,
      tripDir,
      firstByteTimeoutMs: 300,
    });
    const port = await listen(server);
    const r = await new Promise((resolve, reject) => {
      const q = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/slow-body",
          headers: { "X-Jarvis-Device": phone.token, "Content-Type": "application/octet-stream" },
        },
        (res) => {
          const bufs = [];
          res.on("data", (d) => bufs.push(d));
          res.on("end", () =>
            resolve({ status: res.statusCode, body: Buffer.concat(bufs).toString() }),
          );
        },
      );
      q.on("error", reject);
      let i = 0;
      const t = setInterval(() => {
        q.write(Buffer.alloc(1024));
        if (++i === 8) {
          clearInterval(t);
          q.end();
        }
      }, 100);
    });
    server.close();
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).got, 8192);
  });

  it("revoke cuts an open event stream too", async () => {
    const d = addDevice(dir, "Stolen phone");
    const res = await new Promise((resolve, reject) => {
      const q = http.request({
        host: "127.0.0.1",
        port: doorPort,
        path: "/sse",
        headers: { "X-Jarvis-Device": d.token },
      });
      q.on("response", resolve);
      q.on("error", reject);
      q.end();
    });
    assert.equal(res.statusCode, 200);
    let chunks = 0;
    res.on("data", () => chunks++);
    const closed = new Promise((r) => res.on("close", r));
    await sleep(150);
    assert.ok(chunks > 0);
    revokeDevice(dir, d.row.id);
    const winner = await Promise.race([
      closed.then(() => "closed"),
      sleep(2000).then(() => "open"),
    ]);
    assert.equal(winner, "closed");
    for (let i = 0; i < 50 && liveSockets() > 0; i++) {
      await sleep(20);
    }
    assert.equal(liveSockets(), 0);
  });

  it("expired pair codes (each holds a raw token) are purged when the door starts", async () => {
    const d = addDevice(dir, "Purge me");
    issuePairCode(dir, d.row.id, { token: d.token, now: Date.now() - 16 * 60 * 1000 });
    assert.ok(fs.readFileSync(pairCodesFile(dir), "utf8").includes(d.token));
    const { server } = createDoor({ dir, upstream: `127.0.0.1:${upPort}`, tripDir });
    server.close();
    assert.ok(!fs.readFileSync(pairCodesFile(dir), "utf8").includes(d.token));
  });

  it("a corrupt devices.json is never read as empty (a write would wipe every device)", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "phone-door-corrupt-"));
    fs.writeFileSync(devicesFile(d), '[{"id":"a"');
    assert.throws(() => loadRows(devicesFile(d)));
    assert.throws(() => addDevice(d, "x"));
    assert.equal(fs.readFileSync(devicesFile(d), "utf8"), '[{"id":"a"');
    saveRows(devicesFile(d), []);
    assert.deepEqual(loadRows(devicesFile(d)), []);
    fs.rmSync(d, { recursive: true, force: true });
  });

  it("backup: a PUT lands under the device folder with its mtime, and the manifest lists it", async () => {
    const dev = addDevice(dir, "Backup phone");
    const h = { "X-Jarvis-Device": dev.token };
    const body = Buffer.from("jpeg bytes here");
    const put = await req(
      doorPort,
      "PUT",
      "/door/backup/file?path=DCIM%2FCamera%2Fa.jpg&mtime=1700000000000",
      {
        headers: { ...h, "Content-Length": String(body.length) },
        body,
      },
    );
    assert.equal(put.status, 200, put.body);
    const f = path.join(tmp, "backup", dev.row.id, "DCIM", "Camera", "a.jpg");
    assert.equal(fs.readFileSync(f, "utf8"), "jpeg bytes here");
    assert.equal(Math.round(fs.statSync(f).mtimeMs), 1700000000000);
    const man = await get("/door/backup/manifest", { headers: h });
    assert.deepEqual(JSON.parse(man.body).files, [["DCIM/Camera/a.jpg", body.length]]);
  });

  it("backup: traversal and odd names are refused; no token is 401", async () => {
    for (const bad of ["../x.jpg", "a/../../x", "/", "a\\b", "x.jarvis-part-1", ""]) {
      assert.equal(backupRelPath(bad), null, bad);
    }
    assert.equal(backupRelPath("/DCIM//Camera/x.jpg"), "DCIM/Camera/x.jpg");
    const dev = addDevice(dir, "Backup phone 2");
    const r = await req(doorPort, "PUT", "/door/backup/file?path=..%2F..%2Fevil", {
      headers: { "X-Jarvis-Device": dev.token, "Content-Length": "1" },
      body: "x",
    });
    assert.equal(r.status, 400);
    const anon = await req(doorPort, "PUT", "/door/backup/file?path=a.jpg", {
      headers: { "Content-Length": "1" },
      body: "x",
    });
    assert.equal(anon.status, 401);
  });

  it("backup: an upload cut halfway leaves no file behind", async () => {
    const dev = addDevice(dir, "Backup phone 3");
    const r = http.request({
      host: "127.0.0.1",
      port: doorPort,
      method: "PUT",
      path: "/door/backup/file?path=DCIM%2Fcut.jpg",
      headers: { "X-Jarvis-Device": dev.token, "Content-Length": "1000" },
    });
    r.on("error", () => {});
    r.write("only part");
    await sleep(100);
    r.destroy();
    await sleep(200);
    const root = path.join(tmp, "backup", dev.row.id);
    const left = fs.existsSync(root) ? fs.readdirSync(root, { recursive: true }) : [];
    assert.deepEqual(
      left.filter((n) => n.endsWith(".jpg") || n.includes("part")),
      [],
    );
  });

  it("upstreamHeaders leaves an unrelated request alone apart from Host", () => {
    const h = upstreamHeaders({ host: "a:1", accept: "*/*" }, "127.0.0.1:18793");
    assert.deepEqual(h, { accept: "*/*", host: "127.0.0.1:18793" });
  });
});

/** A door of its own, with two devices and its own streams.jsonl, for the socket-role tests. */
async function sideDoor(name, opts = {}) {
  const d = path.join(tmp, name);
  const { server } = createDoor({
    dir: d,
    upstream: `127.0.0.1:${upPort}`,
    tripDir,
    readGatewayToken: () => GW,
    ...opts,
  });
  const port = await listen(server);
  const a = addDevice(d, "Flip A");
  const b = addDevice(d, "Flip B");
  const file = path.join(d, "streams.jsonl");
  const rows = () =>
    fs.existsSync(file)
      ? fs
          .readFileSync(file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  const opened = [];
  return {
    port,
    tokens: { a: a.token, b: b.token },
    dir: d,
    file,
    rows,
    /** The stream id the door gave a client socket (matched by its port). */
    idOf: (ws) => rows().find((r) => r.ev === "open" && r.port === ws.port)?.id,
    open: async (dev, o) => {
      const ws = await openWs(port, dev === "b" ? b.token : a.token, o);
      opened.push(ws);
      return ws;
    },
    close() {
      for (const ws of opened) {
        ws.socket.destroy();
      }
      server.close();
    },
  };
}

describe("streams: the role of each socket (G1)", () => {
  const frameOf = (buf) => firstDataFrame(buf);
  const roleOf = (buf) => signInOf(firstDataFrame(buf));

  it("reads 7 and 16 bit lengths, unmasks, and names the role and client", () => {
    const short = JSON.stringify({
      method: "connect",
      params: { role: "node", client: { mode: "node" } },
    });
    const small = wsFrame(0x1, short);
    assert.ok((small[1] & 0x7f) < 126);
    assert.deepEqual(roleOf(small), { role: "node", client: "node" });
    const big = wsFrame(0x1, signInText("operator", { pad: "x".repeat(400) }));
    assert.equal(big[1] & 0x7f, 126);
    const f = frameOf(big);
    assert.equal(f.status, "frame");
    assert.equal(JSON.parse(f.payload.toString("utf8")).params.userAgent.length, 400);
    assert.deepEqual(signInOf(f), { role: "operator", client: "ui" });
    // A 64 bit length is read too; past the 64 kB cap the frame is given up at once.
    const wide = wsFrame(0x1, signInText("node"), { len64: true });
    assert.deepEqual(roleOf(wide), { role: "node", client: "node" });
    const huge = Buffer.from(wide.subarray(0, 10));
    huge.writeBigUInt64BE(70_000n, 2);
    assert.equal(frameOf(huge).status, "none");
    // No mode: the client id; neither: null.
    const idOnly = JSON.stringify({
      method: "connect",
      params: { role: "node", client: { id: "openclaw-android" } },
    });
    assert.deepEqual(roleOf(wsFrame(0x1, idOnly)), { role: "node", client: "openclaw-android" });
    const bare = JSON.stringify({ method: "connect", params: { role: "operator" } });
    assert.deepEqual(roleOf(wsFrame(0x1, bare)), { role: "operator", client: null });
  });

  it("a frame split over several chunks is 'more' until its last byte", () => {
    const whole = wsFrame(0x1, signInText("operator", { pad: "y".repeat(300) }));
    for (const cut of [0, 1, 2, 3, 4, 7, 8, 100, whole.length - 1]) {
      assert.equal(frameOf(whole.subarray(0, cut)).status, "more", `cut at ${cut}`);
    }
    assert.deepEqual(roleOf(whole), { role: "operator", client: "ui" });
  });

  it("ping and pong before the data frame are skipped", () => {
    const buf = Buffer.concat([
      wsFrame(0x9, "are you there"),
      wsFrame(0xa, ""),
      wsFrame(0x1, signInText("node")),
    ]);
    assert.deepEqual(roleOf(buf), { role: "node", client: "node" });
    assert.equal(frameOf(buf.subarray(0, 10)).status, "more");
  });

  it("fragmented, compressed, binary, close-first, unmasked or garbage: no role", () => {
    const text = signInText("node");
    const cases = {
      fragmented: wsFrame(0x1, text, { fin: false }),
      compressed: wsFrame(0x1, text, { rsv1: true }),
      binary: wsFrame(0x2, text),
      continuationFirst: wsFrame(0x0, text),
      closeFirst: Buffer.concat([wsFrame(0x8, ""), wsFrame(0x1, text)]),
      unmasked: wsFrame(0x1, text, { mask: false }),
      reservedOpcode: wsFrame(0x3, text),
      notJson: wsFrame(0x1, "hello there"),
      badUtf8: wsFrame(0x1, Buffer.from([0x7b, 0xff, 0xfe, 0x7d])),
      otherMethod: wsFrame(0x1, text.replace('"connect"', '"chat.send"')),
      otherRole: wsFrame(0x1, text.replace('"role":"node"', '"role":"admin"')),
      array: wsFrame(0x1, "[1,2]"),
      rawBytes: Buffer.from("GET / HTTP/1.1\r\n\r\n"),
    };
    for (const [name, buf] of Object.entries(cases)) {
      assert.equal(roleOf(buf), null, name);
    }
    assert.equal(frameOf(cases.unmasked).status, "none");
    assert.equal(frameOf(cases.closeFirst).status, "none");
    assert.equal(frameOf(cases.fragmented).fin, false);
    assert.equal(frameOf(cases.compressed).rsv, 4);
  });

  it("the input buffer is only read", () => {
    const buf = wsFrame(0x1, signInText("node"));
    const copy = Buffer.from(buf);
    roleOf(buf);
    assert.deepEqual(buf, copy);
  });

  it("the door writes one role line per signed-in socket and passes every byte unchanged", async () => {
    const door = await sideDoor("door-g1", { tapMs: 300 });
    try {
      const nodeFrame = wsFrame(0x1, signInText("node", { pad: "z".repeat(200) }));
      const pingThenNode = Buffer.concat([wsFrame(0x9, "hi"), nodeFrame, wsFrame(0x1, "{}")]);
      // The node's sign-in arrives in three TCP chunks, after a ping.
      const node = await door.open("a", {
        send: [
          pingThenNode.subarray(0, 5),
          pingThenNode.subarray(5, 60),
          pingThenNode.subarray(60),
        ],
      });
      const page = await door.open("a", {
        native: false,
        send: [wsFrame(0x1, signInText("operator", { mode: "webchat" }))],
      });
      const junk = await door.open("a", { send: [wsFrame(0x1, "not a sign-in")] });
      const late = await door.open("b");
      await sleep(450); // past tapMs
      late.socket.write(wsFrame(0x1, signInText("operator")));
      assert.ok(
        await waitFor(() => Buffer.concat(node.got).length >= pingThenNode.length),
        "echo came back",
      );
      assert.deepEqual(Buffer.concat(node.got), pingThenNode);
      await sleep(100);
      const roles = door.rows().filter((r) => r.ev === "role");
      assert.deepEqual(
        roles.map(({ at, boot, ...r }) => r),
        [
          { ev: "role", id: door.idOf(node), device: "Flip A", role: "node", client: "node" },
          {
            ev: "role",
            id: door.idOf(page),
            device: "Flip A",
            role: "operator",
            client: "webchat",
          },
        ],
      );
      assert.ok(door.idOf(junk) && door.idOf(late));
      assert.ok(roles.every((r) => typeof r.at === "string" && r.boot === roles[0].boot));
      assert.equal(fs.statSync(door.file).mode & 0o777, 0o600);
    } finally {
      door.close();
    }
  });
});

/** Each socket signs in as `role`; resolves once the door has logged all their role lines. */
async function signedIn(door, list) {
  const out = [];
  for (const [dev, role, o = {}] of list) {
    out.push(
      await door.open(dev, {
        ...o,
        send: [wsFrame(0x1, signInText(role, o.mode ? { mode: o.mode } : {}))],
      }),
    );
  }
  const ids = () => out.map((ws) => door.idOf(ws));
  assert.ok(
    await waitFor(() =>
      ids().every((id) => door.rows().some((r) => r.ev === "role" && r.id === id)),
    ),
    "every socket signed in",
  );
  return out;
}
const guardLines = (door) =>
  door
    .rows()
    .filter((r) => r.ev === "guard")
    .map(({ id, device, why }) => ({ id, device, why }));

describe("guards: an operator socket does not outlive the link (G2)", () => {
  it("50 ms after the last node socket goes, the older native operators go too", async () => {
    const door = await sideDoor("door-g2-fire", { guardNodeMs: 50 });
    try {
      const [op, page, node, otherNode] = await signedIn(door, [
        ["a", "operator"],
        ["a", "operator", { native: false, mode: "webchat" }],
        ["a", "node"],
        ["a", "node"],
      ]);
      const unknown = await door.open("a"); // never signs in
      node.socket.destroy();
      await sleep(200);
      assert.ok(op.isOpen(), "another node socket is still open");
      otherNode.socket.destroy();
      assert.ok(await waitFor(() => !op.isOpen()), "the operator was closed");
      await sleep(100);
      assert.ok(page.isOpen() && unknown.isOpen(), "a page and an unknown role are never touched");
      assert.deepEqual(guardLines(door), [
        { id: door.idOf(op), device: "Flip A", why: "operator outlived node" },
      ]);
      const close = door.rows().find((r) => r.ev === "close" && r.id === door.idOf(op));
      assert.ok(close && close.ms >= 0, "the closed socket has its close line");
      const audit = fs.readFileSync(path.join(door.dir, "audit.jsonl"), "utf8");
      assert.match(audit, /"ev":"stream_guard".*"why":"operator outlived node"/);
    } finally {
      door.close();
    }
  });

  it("a node socket back in time cancels it; an operator opened after the close stays", async () => {
    const door = await sideDoor("door-g2-back", { guardNodeMs: 300 });
    try {
      const [op, node] = await signedIn(door, [
        ["a", "operator"],
        ["a", "node"],
      ]);
      node.socket.destroy();
      const [node2] = await signedIn(door, [["a", "node"]]);
      await sleep(600);
      assert.ok(op.isOpen(), "the node came back in time");
      assert.deepEqual(guardLines(door), []);
      node2.socket.destroy();
      const [late] = await signedIn(door, [["a", "operator"]]);
      assert.ok(await waitFor(() => !op.isOpen()), "the older operator was closed");
      await sleep(100);
      assert.ok(late.isOpen(), "an operator opened after the node closed is not touched");
      assert.deepEqual(guardLines(door), [
        { id: door.idOf(op), device: "Flip A", why: "operator outlived node" },
      ]);
    } finally {
      door.close();
    }
  });

  it("a device that never had a node socket is never touched", async () => {
    const door = await sideDoor("door-g2-never", { guardNodeMs: 50 });
    try {
      // Device B: operators only, as while a new phone pairs. Device A's node comes and goes.
      const [opB, opB2, pageB] = await signedIn(door, [
        ["b", "operator"],
        ["b", "operator", { mode: "other" }],
        ["b", "operator", { native: false }],
      ]);
      const [nodeA] = await signedIn(door, [["a", "node"]]);
      opB2.socket.destroy();
      nodeA.socket.destroy();
      await sleep(400);
      assert.ok(opB.isOpen() && pageB.isOpen());
      assert.deepEqual(guardLines(door), []);
    } finally {
      door.close();
    }
  });
});

describe("guards: one native socket per role (G3)", () => {
  it("50 ms after the newer signs in, the older is closed; never the newer, a page or another client", async () => {
    const door = await sideDoor("door-g3", { guardDuplicateMs: 50 });
    try {
      const [op1, page1, page2, other, opB] = await signedIn(door, [
        ["a", "operator"],
        ["a", "operator", { native: false, mode: "webchat" }],
        ["a", "operator", { native: false, mode: "webchat" }],
        ["a", "operator", { mode: "cli" }],
        ["b", "operator"],
      ]);
      const [op2] = await signedIn(door, [["a", "operator"]]);
      assert.ok(await waitFor(() => !op1.isOpen()), "the older operator was closed");
      await sleep(150);
      assert.ok(op2.isOpen(), "never the newer one");
      assert.ok(page1.isOpen() && page2.isOpen(), "a browser may hold several");
      assert.ok(other.isOpen() && opB.isOpen(), "another client, another device");
      assert.deepEqual(guardLines(door), [
        { id: door.idOf(op1), device: "Flip A", why: "duplicate operator" },
      ]);
      // A node duplicate goes the same way, and leaves no G2 timer behind (the newer node is open).
      const [node1, node2] = await signedIn(door, [
        ["a", "node"],
        ["a", "node"],
      ]);
      assert.ok(await waitFor(() => !node1.isOpen()));
      await sleep(150);
      assert.ok(node2.isOpen() && op2.isOpen());
      assert.equal(guardLines(door).at(-1).why, "duplicate node");
    } finally {
      door.close();
    }
  });

  it("the older one stays when the newer is gone before the grace ends", async () => {
    const door = await sideDoor("door-g3-gone", { guardDuplicateMs: 200 });
    try {
      const [op1, op2] = await signedIn(door, [
        ["a", "operator"],
        ["a", "operator"],
      ]);
      op2.socket.destroy();
      await sleep(400);
      assert.ok(op1.isOpen());
      assert.deepEqual(guardLines(door), []);
    } finally {
      door.close();
    }
  });

  it("a closed socket that comes straight back (a second retry loop) stands the guard down", async () => {
    const door = await sideDoor("door-g3-rebound", { guardDuplicateMs: 50, guardReboundMs: 500 });
    try {
      const [op1, op2] = await signedIn(door, [
        ["a", "operator"],
        ["a", "operator"],
      ]);
      assert.ok(await waitFor(() => !op1.isOpen()));
      // op1's loop reconnects at once: now op2 is the older one. Closing it would start a ping-pong.
      const [op3] = await signedIn(door, [["a", "operator"]]);
      await sleep(300);
      assert.ok(op2.isOpen() && op3.isOpen(), "no second cut");
      assert.deepEqual(guardLines(door), [
        { id: door.idOf(op1), device: "Flip A", why: "duplicate operator" },
      ]);
      const audit = fs.readFileSync(path.join(door.dir, "audit.jsonl"), "utf8");
      assert.match(audit, /"ev":"stream_guard_stood_down".*"role":"operator"/);
      // Once that role is gone from the device, a later pair is judged afresh.
      op2.socket.destroy();
      op3.socket.destroy();
      await sleep(700);
      const [op4, op5] = await signedIn(door, [
        ["a", "operator"],
        ["a", "operator"],
      ]);
      assert.ok(await waitFor(() => !op4.isOpen()));
      assert.ok(op5.isOpen());
      assert.equal(guardLines(door).length, 2);
    } finally {
      door.close();
    }
  });
});

describe("streams: the page's event stream (G4)", () => {
  it("/api/ui-events gets an open and a close line, kind sse; other requests get none", async () => {
    const door = await sideDoor("door-g4");
    try {
      const res = await new Promise((resolve, reject) => {
        const q = http.request({
          host: "127.0.0.1",
          port: door.port,
          path: "/api/ui-events?have=bundle-1",
          headers: {
            "X-Jarvis-Device": door.tokens.a,
            "User-Agent": "Mozilla/5.0 (Linux; Android 16; wv)",
            Accept: "text/event-stream",
          },
        });
        q.on("response", resolve);
        q.on("error", reject);
        q.end();
      });
      let got = 0;
      res.on("data", (d) => (got += d.length));
      assert.ok(await waitFor(() => got > 40), "events flow");
      const opens = door.rows().filter((r) => r.ev === "open");
      assert.equal(opens.length, 1);
      const { at, boot, ...open } = opens[0];
      assert.ok(at && boot);
      assert.deepEqual(open, {
        ev: "open",
        id: open.id,
        device: "Flip A",
        kind: "sse",
        path: "/api/ui-events",
        port: res.socket.localPort,
      });
      res.destroy();
      assert.ok(await waitFor(() => door.rows().some((r) => r.ev === "close" && r.id === open.id)));
      const close = door.rows().find((r) => r.ev === "close" && r.id === open.id);
      assert.equal(close.device, "Flip A");
      assert.ok(close.ms > 0 && close.tx >= got && close.rx >= 0, JSON.stringify(close));
      // An ordinary request is not a stream.
      const plain = await req(door.port, "GET", "/x", {
        headers: { "X-Jarvis-Device": door.tokens.a },
      });
      assert.equal(plain.status, 200);
      assert.equal(door.rows().length, 2);
      assert.equal(fs.statSync(door.file).mode & 0o777, 0o600);
    } finally {
      door.close();
    }
  });
});

describe("guards: DOOR_GUARD=off", () => {
  it("switches every guard close off; the role lines stay", async () => {
    const saved = process.env.DOOR_GUARD;
    process.env.DOOR_GUARD = "off";
    let door;
    try {
      door = await sideDoor("door-guard-off", { guardNodeMs: 50, guardDuplicateMs: 50 });
    } finally {
      if (saved === undefined) {
        delete process.env.DOOR_GUARD;
      } else {
        process.env.DOOR_GUARD = saved;
      }
    }
    try {
      const [op, op2, node] = await signedIn(door, [
        ["a", "operator"],
        ["a", "operator"],
        ["a", "node"],
      ]);
      node.socket.destroy();
      await sleep(400);
      assert.ok(op.isOpen(), "G2 and G3 are off");
      assert.ok(op2.isOpen());
      assert.deepEqual(guardLines(door), []);
      assert.equal(door.rows().filter((r) => r.ev === "role").length, 3);
    } finally {
      door.close();
    }
  });
});

/** A door of its own with one device and a trail file in the temp folder (round 5, location trail). */
let trailDoors = 0;
async function trailDoor() {
  const d = path.join(tmp, `door-trail-${++trailDoors}`);
  const trailFile = path.join(tmp, `trail-${trailDoors}`, "find-my-phone", "trail.jsonl");
  const { server } = createDoor({
    dir: d,
    upstream: `127.0.0.1:${upPort}`,
    tripDir,
    readGatewayToken: () => GW,
    trailFile,
  });
  const port = await listen(server);
  const dev = addDevice(d, "Flip T");
  const h = { "X-Jarvis-Device": dev.token };
  return {
    dir: d,
    file: trailFile,
    post: async (body, headers = h) => {
      const r = await req(port, "POST", "/api/trail", { headers, body });
      return { status: r.status, body: r.status === 200 ? JSON.parse(r.body) : r.body };
    },
    get: (urlPath) => req(port, "GET", urlPath, { headers: h }),
    rows: () =>
      fs.existsSync(trailFile)
        ? fs
            .readFileSync(trailFile, "utf8")
            .split("\n")
            .flatMap((l) => {
              try {
                return [JSON.parse(l)];
              } catch {
                return []; // the corrupt line a test put there
              }
            })
            .filter((x) => x && typeof x === "object" && !Array.isArray(x))
        : [],
    close: () => server.close(),
  };
}

/** A tick time an hour ago, on a whole second plus 123 ms, so askedAt shows the cut to the second. */
const tickAt = (minutes = 0) =>
  Math.floor(Date.now() / 1000) * 1000 - 3600_000 + minutes * 60_000 + 123;
const isoS = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const lines = (...objs) =>
  objs.map((o) => (typeof o === "string" ? o : JSON.stringify(o))).join("\n");
const BAT = { pct: 80, charging: false, tempC: 30.5 };

describe("trail: POST /api/trail (round 5 D1)", () => {
  it("no token, or a bad one, is refused and nothing is written", async () => {
    const t = await trailDoor();
    try {
      const body = lines({ t: tickAt(), ok: false, err: "timeout" });
      assert.equal((await t.post(body, {})).status, 401);
      assert.equal((await t.post(body, { "X-Jarvis-Device": "not-a-token" })).status, 401);
      assert.equal(fs.existsSync(t.file), false);
    } finally {
      t.close();
    }
  });

  it("a fix and a miss are stored in the exact row shape", async () => {
    const t = await trailDoor();
    try {
      const t1 = tickAt();
      const t2 = tickAt(15);
      const t3 = tickAt(30);
      const r = await t.post(
        lines(
          {
            t: t1,
            ok: true,
            lat: 10.5,
            lon: 20.25,
            acc: 18.4,
            fixAt: t1 - 2000,
            src: "fused",
            why: "alarm",
            app: 478999,
            ms: 2100,
            bat: BAT,
            extra: "dropped",
          },
          { t: t2, ok: false, err: "timeout", why: "alarm", app: 478999, ms: 20010, bat: BAT },
          // No acc, a last-known fix, no optional fields.
          { t: t3, ok: true, lat: -10.5, lon: -20.25, fixAt: t3 - 600_000, src: "network:last" },
        ),
      );
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, stored: 3, duplicates: 0, skipped: 0 });
      const rows = t.rows();
      assert.equal(rows.length, 3);
      const receivedAt = rows[0].receivedAt;
      assert.ok(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(receivedAt));
      assert.ok(Math.abs(Date.parse(receivedAt) - Date.now()) < 60_000);
      const fix = {
        askedAt: isoS(t1),
        ok: true,
        lat: 10.5,
        lon: 20.25,
        acc: 18,
        fixAt: isoS(t1 - 2000),
        source: "fused",
        via: "phone",
        why: "alarm",
        app: 478999,
        ms: 2100,
        bat: BAT,
        device: "Flip T",
        receivedAt,
      };
      const miss = {
        askedAt: isoS(t2),
        ok: false,
        error: "phone: timeout",
        via: "phone",
        why: "alarm",
        app: 478999,
        ms: 20010,
        bat: BAT,
        device: "Flip T",
        receivedAt,
      };
      const last = {
        askedAt: isoS(t3),
        ok: true,
        lat: -10.5,
        lon: -20.25,
        acc: null,
        fixAt: isoS(t3 - 600_000),
        source: "network:last",
        via: "phone",
        device: "Flip T",
        receivedAt,
      };
      assert.deepEqual(rows, [fix, miss, last]);
      // The keys come in the order of the wire format, as the other writer's rows have them.
      assert.deepEqual(Object.keys(rows[0]), Object.keys(fix));
      assert.deepEqual(Object.keys(rows[1]), Object.keys(miss));
      assert.ok(rows[0].askedAt.endsWith(":00Z") || /:\d\dZ$/.test(rows[0].askedAt));
    } finally {
      t.close();
    }
  });

  it("each validation rule skips its bad line and keeps the good ones", async () => {
    const t = await trailDoor();
    try {
      const now = Date.now();
      let n = 0;
      // Every line its own second, so no good line is a duplicate of another.
      const at = () => tickAt(++n);
      const fix = (o = {}) => ({
        t: at(),
        ok: true,
        lat: 10.5,
        lon: 20.25,
        acc: 5,
        fixAt: now,
        ...o,
      });
      const bad = [
        "not json",
        "[1,2]",
        "null",
        "42",
        fix({ t: undefined }),
        fix({ t: "1795980000000" }),
        fix({ t: now - 61 * 24 * 3600_000 }),
        fix({ t: now + 11 * 60_000 }),
        fix({ ok: undefined }),
        fix({ ok: "true" }),
        fix({ lat: 90.5 }),
        fix({ lat: -91 }),
        fix({ lat: undefined }),
        fix({ lat: "10.5" }),
        fix({ lon: 180.5 }),
        fix({ lon: -181 }),
        fix({ lon: undefined }),
        fix({ fixAt: undefined }),
        fix({ fixAt: "yesterday" }),
        fix({ fixAt: 1e300 }),
        fix({ acc: -1 }),
        fix({ acc: "5" }),
        { t: at(), ok: false },
        { t: at(), ok: false, err: 7 },
        // A line over 4 kB, otherwise good.
        fix({ pad: "x".repeat(4100) }),
      ];
      const good = [
        fix({ t: now - 59 * 24 * 3600_000 }),
        fix({ t: now + 9 * 60_000 }),
        fix({ lat: -90, lon: 180, acc: 0 }),
        fix({ acc: null }),
        // Optional fields of the wrong type are dropped, the line is kept.
        fix({ why: 5, src: 7, app: "478999", ms: "2100", bat: [1, 2] }),
        fix({ bat: "full" }),
        { t: at(), ok: false, err: "e".repeat(200), why: "w".repeat(100), src: "s".repeat(50) },
      ];
      const body = [...bad, ...good].map((o) => (typeof o === "string" ? o : JSON.stringify(o)));
      // Blank lines are not lines: neither stored nor skipped.
      const r = await t.post(`${body.join("\n\n")}\n\n`);
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, {
        ok: true,
        stored: good.length,
        duplicates: 0,
        skipped: bad.length,
      });
      const rows = t.rows();
      assert.equal(rows.length, good.length);
      assert.deepEqual(
        rows.map((x) => x.askedAt),
        good.map((g) => isoS(g.t)),
      );
      assert.equal(rows[3].acc, null);
      for (const k of ["why", "source", "app", "ms", "bat"]) {
        assert.equal(k in rows[4], false, k);
      }
      assert.equal("bat" in rows[5], false);
      assert.equal(rows[6].error, `phone: ${"e".repeat(80)}`);
      assert.equal(rows[6].why, "w".repeat(40));
      assert.equal("source" in rows[6], false, "a miss has no source");
      assert.equal("pad" in rows[0], false);
    } finally {
      t.close();
    }
  });

  it("a body over 256 kB is refused; nothing stored is still a 200; GET goes upstream", async () => {
    const t = await trailDoor();
    try {
      const one = JSON.stringify({ t: tickAt(), ok: false, err: "timeout", pad: "x".repeat(3000) });
      const big = `${one}\n`.repeat(90);
      assert.ok(Buffer.byteLength(big) > 256 * 1024);
      assert.equal((await t.post(big)).status, 413);
      assert.equal(fs.existsSync(t.file), false);
      const r = await t.post("not json\n");
      assert.deepEqual(r, {
        status: 200,
        body: { ok: true, stored: 0, duplicates: 0, skipped: 1 },
      });
      assert.equal(fs.existsSync(t.file), false);
      assert.equal(JSON.parse((await t.get("/api/trail")).body).url, "/api/trail");
    } finally {
      t.close();
    }
  });

  it("a new folder is 0700 and a new file 0600; an existing file keeps its mode", async () => {
    const t = await trailDoor();
    try {
      assert.equal((await t.post(lines({ t: tickAt(), ok: false, err: "timeout" }))).status, 200);
      assert.equal(fs.statSync(path.dirname(t.file)).mode & 0o777, 0o700);
      assert.equal(fs.statSync(t.file).mode & 0o777, 0o600);
      fs.chmodSync(t.file, 0o640);
      assert.equal((await t.post(lines({ t: tickAt(1), ok: false, err: "timeout" }))).status, 200);
      assert.equal(fs.statSync(t.file).mode & 0o777, 0o640);
      assert.equal(t.rows().length, 2);
    } finally {
      t.close();
    }
  });
});

describe("trail: no duplicate rows (round 5 D2)", () => {
  it("the same batch sent twice is stored once", async () => {
    const t = await trailDoor();
    try {
      const batch = lines(
        { t: tickAt(), ok: true, lat: 10.5, lon: 20.25, acc: 18, fixAt: tickAt() - 1000 },
        { t: tickAt(15), ok: false, err: "timeout" },
      );
      assert.deepEqual((await t.post(batch)).body, {
        ok: true,
        stored: 2,
        duplicates: 0,
        skipped: 0,
      });
      assert.deepEqual((await t.post(batch)).body, {
        ok: true,
        stored: 0,
        duplicates: 2,
        skipped: 0,
      });
      assert.equal(t.rows().length, 2);
    } finally {
      t.close();
    }
  });

  it("a duplicate inside one request is counted and not written", async () => {
    const t = await trailDoor();
    try {
      // Two ticks within the same second have the same askedAt.
      const a = tickAt();
      const r = await t.post(
        lines({ t: a, ok: false, err: "timeout" }, { t: a + 500, ok: false, err: "location-off" }),
      );
      assert.deepEqual(r.body, { ok: true, stored: 1, duplicates: 1, skipped: 0 });
      assert.deepEqual(
        t.rows().map((x) => x.error),
        ["phone: timeout"],
      );
    } finally {
      t.close();
    }
  });

  it("rows of the other writer, another device and a corrupt line do not break it", async () => {
    const t = await trailDoor();
    try {
      const a = tickAt();
      const b = tickAt(15);
      const c = tickAt(30);
      fs.mkdirSync(path.dirname(t.file), { recursive: true });
      fs.writeFileSync(
        t.file,
        [
          // The other writer: no "via". Same second as a, so a must still be stored.
          JSON.stringify({ askedAt: isoS(a), ok: true, lat: 10.5, lon: 20.25, source: "fused" }),
          '{"askedAt":"2026-11-29T19:00:03Z","ok":tr',
          "[]",
          "null",
          // Another device's phone row at b: b must still be stored.
          JSON.stringify({ askedAt: isoS(b), ok: false, via: "phone", device: "Flip Other" }),
          // This device's phone row at c: c is a duplicate.
          JSON.stringify({ askedAt: isoS(c), ok: false, via: "phone", device: "Flip T" }),
          "",
        ].join("\n"),
      );
      const r = await t.post(
        lines(
          { t: a, ok: false, err: "timeout" },
          { t: b, ok: false, err: "timeout" },
          { t: c, ok: false, err: "timeout" },
        ),
      );
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, stored: 2, duplicates: 1, skipped: 0 });
      const mine = t.rows().filter((x) => x.via === "phone" && x.device === "Flip T");
      assert.deepEqual(
        mine.map((x) => x.askedAt),
        [isoS(c), isoS(a), isoS(b)],
      );
    } finally {
      t.close();
    }
  });
});

describe("card-open: a tap reaches its card (round 5 D3)", () => {
  const auditFile = () => path.join(dir, "audit.jsonl");
  const cardLines = () =>
    fs.existsSync(auditFile())
      ? fs
          .readFileSync(auditFile(), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((x) => x.event === "card-open")
      : [];

  it("a /zen/?card= load forwards unchanged and leaves one audit line", async () => {
    const h = { "X-Jarvis-Device": phone.token, Accept: "text/html", "X-Probe": "1" };
    const before = cardLines().length;
    const r = await get("/zen/?card=x&acct=all", { headers: h });
    assert.equal(r.status, 200);
    // The same request on a path the door does not audit: the upstream sees the same thing.
    const ref = await get("/zenx/?card=x&acct=all", { headers: h });
    const echo = JSON.parse(r.body);
    const refEcho = JSON.parse(ref.body);
    assert.equal(echo.method, "GET");
    assert.equal(echo.url, "/zen/?card=x&acct=all");
    assert.deepEqual(echo.headers, refEcho.headers);
    assert.deepEqual(r.headers["content-type"], ref.headers["content-type"]);
    const got = cardLines().slice(before);
    assert.equal(got.length, 1);
    const { at, ...rest } = got[0];
    assert.ok(Date.parse(at) > 0);
    assert.deepEqual(rest, { event: "card-open", device: phone.row.id, card: "x" });
    // /zen itself counts, and a long card is cut to 120 characters.
    await get(`/zen?card=${"c".repeat(200)}`, { headers: h });
    const more = cardLines().slice(before + 1);
    assert.deepEqual(
      more.map((x) => x.card),
      ["c".repeat(120)],
    );
  });

  // 2026-11-29: a notification's address ends in &src=tap (zen-mail escalate.py). The line carries it, so a
  // tap is told apart from a click on a card link inside Zen Mail, which opens the same address.
  it("the line says where the load came from when the address says so", async () => {
    const h = { "X-Jarvis-Device": phone.token };
    const before = cardLines().length;
    await get("/zen/?card=x&src=tap", { headers: h });
    await get(`/zen/?card=y&src=${"s".repeat(50)}`, { headers: h });
    await get("/zen/?card=z&src=", { headers: h });
    const got = cardLines()
      .slice(before)
      .map(({ at: _at, device: _device, ...rest }) => rest);
    assert.deepEqual(got, [
      { event: "card-open", card: "x", src: "tap" },
      { event: "card-open", card: "y", src: "s".repeat(20) },
      { event: "card-open", card: "z" },
    ]);
  });

  it("no card, an empty card, another path or another method leave no line", async () => {
    const h = { "X-Jarvis-Device": phone.token };
    const before = cardLines().length;
    await get("/zen/", { headers: h });
    await get("/zen/?card=", { headers: h });
    await get("/tinker/?card=x", { headers: h });
    await get("/zenith?card=x", { headers: h });
    await req(doorPort, "POST", "/zen/?card=x", { headers: h, body: "x" });
    // Not authenticated: refused, and no line.
    assert.equal((await get("/zen/?card=x")).status, 401);
    assert.equal(cardLines().length, before);
  });
});

describe("trail: privacy (round 5 D4)", () => {
  it("no coordinate reaches the audit, the console or an answer", async () => {
    const t = await trailDoor();
    const said = [];
    const keep = { log: console.log, error: console.error, warn: console.warn };
    for (const k of Object.keys(keep)) {
      console[k] = (...a) => said.push(a.map(String).join(" "));
    }
    const answers = [];
    try {
      // Something in the audit first, so the file exists and is read.
      assert.equal((await t.get("/door/app/installed?versionCode=1")).status, 200);
      const fix = { t: tickAt(), ok: true, lat: 10.5, lon: 20.25, acc: 3, fixAt: tickAt() };
      answers.push((await t.post(lines(fix))).body);
      answers.push((await t.post(lines(fix))).body);
      answers.push((await t.post(lines({ ...fix, t: tickAt(1), lon: 200.125 }))).body);
    } finally {
      Object.assign(console, keep);
      t.close();
    }
    assert.equal(t.rows().length, 1, "the fix itself was stored");
    const audit = fs.readFileSync(path.join(t.dir, "audit.jsonl"), "utf8");
    assert.ok(audit.length > 0);
    for (const text of [audit, said.join("\n"), JSON.stringify(answers)]) {
      assert.ok(!text.includes("10.5"), text);
      assert.ok(!text.includes("20.25"), text);
      assert.ok(!text.includes("200.125"), text);
    }
  });
});

describe("terminal: links open on the phone", () => {
  it("openableUrl takes http(s) only, with no spaces or control characters", () => {
    assert.equal(openableUrl(" https://claude.ai/oauth?a=1\n"), "https://claude.ai/oauth?a=1");
    assert.equal(openableUrl("file:///etc/passwd"), null);
    assert.equal(openableUrl("https://a b"), null);
    assert.equal(openableUrl("https://x\u0007y"), null);
  });

  it("open-on-phone drops the URL, the door takes it once and refuses junk", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "term-open-"));
    const events = [];
    const run = (...args) =>
      new Promise((resolve) =>
        execFile(
          path.join(HERE, "open-on-phone"),
          args,
          { env: { ...process.env, PHONE_DOOR_DIR: d } },
          (err) => resolve(err ? err.code : 0),
        ),
      );
    assert.equal(await run("https://claude.ai/oauth/authorize?x=1"), 0);
    assert.equal(await run("not-a-url"), 1);
    fs.writeFileSync(path.join(d, "term-open", "bad.url"), "javascript:alert(1)");
    const term = createTerminal({
      audit: (e) => events.push(e),
      openDir: path.join(d, "term-open"),
    });
    try {
      assert.deepEqual(fs.readdirSync(path.join(d, "term-open")), []);
      assert.deepEqual(events, [{ ev: "term_link", sent: 0 }]);
      assert.equal(await run("https://example.com/second"), 0);
      for (let i = 0; i < 50 && events.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(events.length, 2);
    } finally {
      term.close();
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("bind", () => {
  it("checkBind refuses empty and every-interface addresses, allows loopback and tailnet", () => {
    assert.ok(checkBind(""));
    assert.ok(checkBind("0.0.0.0"));
    assert.ok(checkBind("::"));
    assert.ok(checkBind("0"));
    assert.ok(checkBind("::ffff:0.0.0.0"));
    assert.ok(checkBind("0:0::0"));
    assert.equal(checkBind("0.0.0.0", true), null);
    assert.equal(checkBind("127.0.0.1"), null);
    assert.equal(checkBind("100.64.0.10"), null);
  });

  for (const bind of ["0.0.0.0", "", "0"]) {
    it(`the server refuses to start with PHONE_DOOR_BIND=${JSON.stringify(bind)}`, async () => {
      const env = {
        ...process.env,
        PHONE_DOOR_BIND: bind,
        PHONE_DOOR_PORT: "0",
        PHONE_DOOR_DIR: path.join(os.tmpdir(), "phone-door-never"),
      };
      delete env.PHONE_DOOR_ALLOW_ANY;
      const r = await new Promise((resolve) =>
        execFile(
          process.execPath,
          [path.join(HERE, "door.mjs")],
          { env, timeout: 5000 },
          (err, _o, stderr) => resolve({ code: err?.code, stderr }),
        ),
      );
      assert.equal(r.code, 1);
      assert.match(r.stderr, /PHONE_DOOR_BIND|refusing/);
    });
  }
});

describe("devices.mjs", () => {
  it("add prints the token once with a pairing URL; list never shows it", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "phone-door-cli-"));
    const run = (...args) =>
      new Promise((resolve) =>
        execFile(
          process.execPath,
          [path.join(HERE, "devices.mjs"), ...args],
          { env: { ...process.env, PHONE_DOOR_DIR: d } },
          (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }),
        ),
      );
    const add = await run("add", "Test", "phone", "--door", "http://100.64.0.10:18794");
    assert.equal(add.code, 0);
    const token = /token\s+(\S+)/.exec(add.stdout)[1];
    assert.match(add.stdout, /pair\s+http:\/\/100\.64\.0\.10:18794\/door\/pair\?code=\S+/);
    const list = await run("list");
    assert.match(list.stdout, /test-phone\tactive\tTest phone/);
    assert.ok(!list.stdout.includes(token));
    const pc = await run("pair-code", "test-phone", "--door", "http://h:1");
    assert.match(pc.stdout, /http:\/\/h:1\/door\/pair\?code=/);
    const rv = await run("revoke", "test-phone");
    assert.equal(rv.code, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(d, "pair-codes.json"), "utf8")).length, 0);
    assert.equal((await run("pair-code", "test-phone")).code, 1);
    fs.rmSync(d, { recursive: true, force: true });
  });
});

describe("devices.mjs phoneOnlineWarning", () => {
  it("warns when no phone peer is online and stays quiet when one is", async () => {
    const { phoneOnlineWarning } = await import("./devices.mjs");
    const off = phoneOnlineWarning({
      Peer: {
        a: { OS: "android", Online: false, HostName: "flip" },
        b: { OS: "linux", Online: true },
      },
    });
    assert.match(off, /no phone is online on the tailnet \(flip\)/);
    assert.equal(
      phoneOnlineWarning({ Peer: { a: { OS: "android", Online: true, HostName: "flip" } } }),
      null,
    );
  });
});

describe("owner credential forwarding (ownerAreaHistory)", () => {
  let owner, optedInPort, plainDoor, plainPort;
  before(async () => {
    ({ server: owner } = createDoor({
      dir,
      upstream: `127.0.0.1:${upPort}`,
      tripDir,
      readGatewayToken: () => GW,
      ownerAreaHistory: true,
      trailFile: path.join(tmp, "trail-owner", "trail.jsonl"),
    }));
    optedInPort = await listen(owner);
    ({ server: plainDoor } = createDoor({
      dir,
      upstream: `127.0.0.1:${upPort}`,
      tripDir,
      readGatewayToken: () => GW,
      trailFile: path.join(tmp, "trail-plain", "trail.jsonl"),
    }));
    plainPort = await listen(plainDoor);
  });
  after(() => {
    owner.close();
    plainDoor.close();
  });

  const SAME = { "Sec-Fetch-Site": "same-origin" };
  /** The device token the upstream saw, or undefined. */
  async function seen(port, method, url, extra = {}) {
    const r = await req(port, method, url, {
      headers: { "X-Jarvis-Device": phone.token, ...extra },
      body: method === "POST" ? "{}" : undefined,
    });
    // A refusal by the door itself (403 on a cross-site write) means nothing reached the upstream.
    if (r.status === 403) return undefined;
    assert.equal(r.status, 200, `${method} ${url}`);
    return JSON.parse(r.body).headers["x-jarvis-device"];
  }

  it("forwards the token on the two literal same-origin POSTs", async () => {
    assert.equal(await seen(optedInPort, "POST", "/api/bring-up", SAME), phone.token);
    assert.equal(await seen(optedInPort, "POST", "/api/pending/receipt", SAME), phone.token);
  });

  it("forwards the verified token only on the literal paired Worlds JSON POST", async () => {
    const h = {
      ...SAME,
      Origin: `http://127.0.0.1:${optedInPort}`,
      "Content-Type": "application/json; charset=utf-8",
      "X-Tinker-Action": "zen-worlds",
    };
    assert.equal(await seen(optedInPort, "POST", "/api/zen-worlds", h), phone.token);
    const { "Sec-Fetch-Site": _site, ...insecureContext } = h;
    assert.equal(await seen(optedInPort, "POST", "/api/zen-worlds", insecureContext), phone.token);
    for (const [m, u, extra] of [
      ["POST", "/api/zen-worlds?worlds=1", h],
      ["POST", "/api/./zen-worlds", h],
      ["POST", "/api/zen-worlds/", h],
      ["POST", "/zen/api/worlds", h],
      ["GET", "/api/zen-worlds", h],
      ["POST", "/api/zen-worlds", { ...h, Origin: undefined }],
      ["POST", "/api/zen-worlds", { ...insecureContext, Origin: undefined }],
      ["POST", "/api/zen-worlds", { ...insecureContext, Origin: "null" }],
      ["POST", "/api/zen-worlds", { ...insecureContext, Origin: "https://example.test" }],
      [
        "POST",
        "/api/zen-worlds",
        {
          ...insecureContext,
          Origin: `https://127.0.0.1:${optedInPort}`,
          "X-Forwarded-Proto": "https",
        },
      ],
      ["POST", "/api/zen-worlds", { ...h, "Sec-Fetch-Site": "same-site" }],
      ["POST", "/api/zen-worlds", { ...h, "X-Tinker-Action": "gantt-area" }],
      ["POST", "/api/zen-worlds", { ...h, "X-Tinker-Seat": "synthetic" }],
      ["POST", "/api/zen-worlds", { ...h, "Content-Type": "text/plain" }],
    ]) {
      // Node's request helper does not allow undefined header values.
      assert.equal(
        await seen(
          optedInPort,
          m,
          u,
          Object.fromEntries(Object.entries(extra).filter(([, value]) => value !== undefined)),
        ),
        undefined,
        `${m} ${u}`,
      );
    }
    assert.equal(
      await seen(plainPort, "POST", "/api/zen-worlds", {
        ...h,
        Origin: `http://127.0.0.1:${plainPort}`,
      }),
      undefined,
    );
  });

  it("keeps the gantt-area GET forward as before", async () => {
    const h = { ...SAME, "X-Tinker-Action": "gantt-area" };
    assert.equal(await seen(optedInPort, "GET", "/api/gantt/area/it", h), phone.token);
    assert.equal(await seen(optedInPort, "GET", "/api/gantt/area/it"), undefined);
  });

  it("strips the token on every variant, method, origin, seat and without the opt-in", async () => {
    const cases = [
      ["POST", "/api/bring-up?x=1", SAME],
      ["POST", "/api/bring-up/", SAME],
      ["POST", "/api//bring-up", SAME],
      ["POST", "/api/./bring-up", SAME],
      ["POST", "/api/%62ring-up", SAME],
      ["POST", "/API/bring-up", SAME],
      ["POST", "/api/pending/receipt?id=1", SAME],
      ["POST", "/api/pending/receipts", SAME],
      ["POST", "/api/pending", SAME],
      ["GET", "/api/bring-up", SAME],
      ["PUT", "/api/pending/receipt", SAME],
      ["POST", "/api/bring-up", {}],
      ["POST", "/api/bring-up", { "Sec-Fetch-Site": "cross-site" }],
      ["POST", "/api/bring-up", { "Sec-Fetch-Site": "same-site" }],
      ["POST", "/api/bring-up", { "Sec-Fetch-Site": "none" }],
      ["POST", "/api/bring-up", { ...SAME, Origin: "null" }],
      ["POST", "/api/pending/receipt", { ...SAME, "X-Tinker-Seat": "s1" }],
      ["POST", "/api/gantt/area/it", { ...SAME, "X-Tinker-Action": "gantt-area" }],
    ];
    for (const [m, u, h] of cases) {
      assert.equal(await seen(optedInPort, m, u, h), undefined, `${m} ${u} ${JSON.stringify(h)}`);
    }
    assert.equal(await seen(plainPort, "POST", "/api/bring-up", SAME), undefined);
    assert.equal(await seen(plainPort, "POST", "/api/pending/receipt", SAME), undefined);
  });

  it("refuses an unpaired caller before any forward", async () => {
    const r = await req(optedInPort, "POST", "/api/bring-up", { headers: SAME, body: "{}" });
    assert.notEqual(r.status, 200);
  });
});
