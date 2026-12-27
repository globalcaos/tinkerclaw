// node --test scripts/tinker-prod-ui.origin.test.mjs
//
// tinker-prod-ui listens on loopback and adds the gateway Bearer to what it forwards, so a page
// of another site, opened in a browser on the same machine, could write repo files and run them
// (burn review 2026-11-13 s1-http-doors F1) or press Zen Mail's buttons (s3-zen-mail F1). These
// tests boot a copy of the real script in a temp root against a stub gateway and a stub Zen Mail.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { upstreamHeaders } from "./phone-door/door.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVIL = "https://evil.example";
let tmp, child, port, gw, gwSeen, zen, zenSeen, ownDiagrams, distDiagrams;
let out = ""; // everything the server printed: the journal lines the tracing tests read

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

function stub(seen) {
  return http.createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      origin: req.headers.origin,
      auth: req.headers.authorization,
    });
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
}

function send(method, urlPath, headers = {}, body = "") {
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: { host: `127.0.0.1:${port}`, ...headers },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    r.on("error", reject);
    r.end(body);
  });
}

const own = () => `http://127.0.0.1:${port}`;
const plain = { "content-type": "text/plain" };
const saveBody = '{"path":"skills/build-gantt/scripts/gantt.py","content":"print(1)"}';
// What the page server passed on to the gateway. Its own connection, opened at start for the effort level of the
// workers (2026-12-22), arrives as `GET /` and is no request of a page.
const passedOn = () => gwSeen.filter(({ url }) => url !== "/");

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prod-ui-origin-"));
  const root = path.join(tmp, "root");
  fs.mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
  fs.copyFileSync(
    path.join(HERE, "tinker-prod-ui.mjs"),
    path.join(root, "scripts", "tinker-prod-ui.mjs"),
  );
  const policy = "../extensions/tinkerclaw-tinker/page-csp-api.mjs";
  fs.mkdirSync(path.join(root, "extensions/tinkerclaw-tinker"), { recursive: true });
  fs.copyFileSync(path.join(HERE, policy), path.join(root, "scripts", policy));
  for (const lib of [
    "checkout-drift.mjs",
    "longjob-trail.mjs",
    "ui-state-merge.mjs",
    "diagram-file.mjs",
    "worker-effort-store.mjs",
  ]) {
    fs.copyFileSync(path.join(HERE, "lib", lib), path.join(root, "scripts", "lib", lib));
  }
  fs.mkdirSync(path.join(root, "tinker-ui", "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "tinker-ui", "dist", "index.html"),
    "<html><head></head><body></body></html>",
  );
  const home = path.join(tmp, "home");
  ownDiagrams = path.join(home, ".openclaw", "tinker", "diagrams");
  distDiagrams = path.join(root, "tinker-ui", "dist", "diagrams");
  fs.mkdirSync(ownDiagrams, { recursive: true });
  fs.mkdirSync(path.join(distDiagrams, "page"), { recursive: true });
  fs.mkdirSync(path.join(home, ".openclaw"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".openclaw", "openclaw.json"),
    JSON.stringify({ gateway: { auth: { token: "test-gateway-token" } } }),
  );

  gwSeen = [];
  gw = stub(gwSeen);
  const gwPort = await listen(gw);
  zenSeen = [];
  zen = stub(zenSeen);
  const zenPort = await listen(zen);
  const probe = http.createServer();
  port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));

  child = spawn(process.execPath, [path.join(root, "scripts", "tinker-prod-ui.mjs")], {
    env: {
      ...process.env,
      HOME: home,
      TINKER_PROD_PORT: String(port),
      TINKER_GATEWAY_PORT: String(gwPort),
      ZEN_MAIL_PORT: String(zenPort),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  child.stdout.on("data", (d) => {
    out += String(d);
  });
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => String(d).includes("production Tinker") && resolve());
    child.on("exit", (code) => reject(new Error(`prod-ui exited ${code}`)));
  });
});

after(() => {
  child?.kill();
  gw?.close();
  zen?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// FORK 2026-12-26: chat pictures saved straight into ~/.openclaw/tinker/diagrams opened as 404 on the PC and the phone.
describe("/tinker/diagrams/: a top-level picture opens from either folder, newest first", () => {
  const get = (p) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: p }, (res) => {
          const parts = [];
          res.on("data", (d) => parts.push(d));
          res.on("end", () =>
            resolve({ status: res.statusCode, body: Buffer.concat(parts).toString() }),
          );
        })
        .on("error", reject);
    });
  const put = (file, text, ageS) => {
    fs.writeFileSync(file, text);
    const t0 = Date.now() / 1000 - ageS;
    fs.utimesSync(file, t0, t0);
  };
  it("a picture that failed once opens after it is saved in the own folder", async () => {
    assert.equal((await get("/tinker/diagrams/late-chat.jpg")).status, 404);
    put(path.join(ownDiagrams, "late-chat.jpg"), "late", 0);
    assert.deepEqual(await get("/tinker/diagrams/late-chat.jpg"), { status: 200, body: "late" });
  });
  it("the newer copy wins over an older one in dist", async () => {
    put(path.join(distDiagrams, "both-chat.jpg"), "old", 120);
    put(path.join(ownDiagrams, "both-chat.jpg"), "new", 0);
    assert.equal((await get("/tinker/diagrams/both-chat.jpg")).body, "new");
  });
  it("a page folder is still served from dist only", async () => {
    fs.mkdirSync(path.join(ownDiagrams, "page"), { recursive: true });
    put(path.join(ownDiagrams, "page", "draft.jpg"), "draft", 0);
    assert.equal((await get("/tinker/diagrams/page/draft.jpg")).status, 404);
  });
});

describe("routes that write files or run a script refuse another site's page", () => {
  for (const p of ["/api/save-file", "/tinker/api/save-file"]) {
    it(`${p}: a foreign Origin is refused and never reaches the gateway`, async () => {
      const before = passedOn().length;
      assert.equal(await send("POST", p, { ...plain, origin: EVIL }, saveBody), 403);
      assert.equal(passedOn().length, before);
    });
    it(`${p}: Origin null (a local file, a sandboxed frame) is refused`, async () => {
      const before = passedOn().length;
      assert.equal(await send("POST", p, { ...plain, origin: "null" }, saveBody), 403);
      assert.equal(passedOn().length, before);
    });
    it(`${p}: a domain-name Host (DNS rebinding) is refused`, async () => {
      const before = passedOn().length;
      const host = `attacker.example:${port}`;
      assert.equal(
        await send("POST", p, { ...plain, host, origin: `http://${host}` }, saveBody),
        403,
      );
      assert.equal(passedOn().length, before);
    });
  }
  it("/api/kit-content (the other Bearer alias) refuses a foreign Origin", async () => {
    const before = passedOn().length;
    assert.equal(await send("GET", "/api/kit-content?path=x", { origin: EVIL }), 403);
    assert.equal(passedOn().length, before);
  });
  it("/api/gantt/agent (runs gantt.py) refuses a foreign Origin", async () => {
    assert.equal(await send("GET", "/api/gantt/agent?wf=wf_a&agent=a", { origin: EVIL }), 403);
  });
  it("/api/gantt/boards DELETE refuses a foreign Origin", async () => {
    assert.equal(await send("DELETE", "/api/gantt/boards?session=s", { origin: EVIL }), 403);
  });
  it("/api/open-file refuses a foreign Origin", async () => {
    assert.equal(
      await send("POST", "/api/open-file", { ...plain, origin: EVIL }, '{"path":"README.md"}'),
      403,
    );
  });
  it("/api/ui-state refuses a foreign Origin", async () => {
    assert.equal(await send("POST", "/api/ui-state", { ...plain, origin: EVIL }, "{}"), 403);
  });
  // FORK 2026-11-14 — a job's trail holds whatever its agent read and ran (lib/longjob-trail.mjs).
  it("/api/longjob/<id>/trail refuses a foreign Origin", async () => {
    assert.equal(await send("GET", "/api/longjob/some-job/trail", { origin: EVIL }), 403);
  });
});

describe("the owner's own page and local tools keep working", () => {
  it("save-file from this page is forwarded with the Bearer", async () => {
    assert.equal(
      await send("POST", "/tinker/api/save-file", { ...plain, origin: own() }, saveBody),
      200,
    );
    assert.deepEqual(passedOn().at(-1), {
      method: "POST",
      url: "/tinker/api/save-file",
      origin: own(),
      auth: "Bearer test-gateway-token",
    });
  });
  it("a local script with no Origin is forwarded", async () => {
    assert.equal(await send("POST", "/api/save-file", plain, saveBody), 200);
    assert.equal(passedOn().at(-1).url, "/tinker/api/save-file");
  });
  it("localhost as the Host passes", async () => {
    const host = `localhost:${port}`;
    assert.equal(await send("GET", "/tinker/api/x", { host, origin: `http://${host}` }), 200);
  });
  it("the phone door's rewritten headers pass (Host and Origin set to the loopback form)", async () => {
    const h = upstreamHeaders(
      {
        host: "jarvis.example.ts.net:8443",
        origin: "https://jarvis.example.ts.net:8443",
        "content-type": "text/plain",
      },
      `127.0.0.1:${port}`,
    );
    assert.equal(await send("POST", "/tinker/api/save-file", h, saveBody), 200);
    assert.equal(await send("POST", "/api/ui-state", h, "{}"), 200);
  });
  it("ui-state from this page is answered", async () => {
    assert.equal(await send("GET", "/api/ui-state", { origin: own() }), 200);
  });
  it("a job trail from this page is answered (404: no such job in the test home)", async () => {
    assert.equal(await send("GET", "/api/longjob/some-job/trail", { origin: own() }), 404);
  });
  it("gantt from this page is not refused", async () => {
    assert.notEqual(await send("GET", "/api/gantt/boards", { origin: own() }), 403);
  });
});

describe("the /zen/ proxy", () => {
  const mute = (headers) =>
    send(
      "POST",
      "/zen/api/sender",
      { ...plain, ...headers },
      '{"acct":"work","addr":"a@b.example","act":"mute"}',
    );
  it("refuses another site's POST instead of lending it Zen Mail's origin", async () => {
    const before = zenSeen.length;
    assert.equal(await mute({ origin: EVIL }), 403);
    assert.equal(zenSeen.length, before);
  });
  it("refuses Origin null", async () => {
    const before = zenSeen.length;
    assert.equal(await mute({ origin: "null" }), 403);
    assert.equal(zenSeen.length, before);
  });
  it("refuses a domain-name Host (DNS rebinding)", async () => {
    const before = zenSeen.length;
    assert.equal(
      await send("GET", "/zen/api/state?acct=all", { host: `attacker.example:${port}` }),
      403,
    );
    assert.equal(zenSeen.length, before);
  });
  it("passes this page's own POST, with Zen Mail's origin", async () => {
    assert.equal(await mute({ origin: own() }), 200);
    assert.equal(zenSeen.at(-1).url, "/api/sender");
    assert.match(zenSeen.at(-1).origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(zenSeen.at(-1).origin, own());
  });
});

// FORK 2026-11-29: the master/slave chains live in the ui-state choice "loop:chains", and a POST
// carries the page's whole snapshot, so a page that holds an older list drops a chain another
// page drew. Two builds lost their chain that way with nothing to say which page wrote it.
describe("a state POST that changes the chain list is traced", () => {
  const chains = (...pairs) =>
    JSON.stringify(pairs.map(([master, slave]) => ({ master, slave, color: 0 })));
  const post = (list, headers = {}) =>
    send(
      "POST",
      "/api/ui-state",
      { "content-type": "application/json", origin: own(), ...headers },
      JSON.stringify({ collapsed: {}, flags: {}, choices: { "loop:chains": list } }),
    );
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  it("a dropped chain is named with the bundle and the device that sent the list", async () => {
    assert.equal(await post(chains(["tab-a", "tab-b"], ["tab-c", "tab-d"])), 200);
    assert.equal(
      await post(chains(["tab-a", "tab-b"]), {
        "x-tinker-build": "old-bundle",
        "x-jarvis-device": "phone",
      }),
      200,
    );
    await settle();
    assert.match(out, /\[ui-state\] chains 2→1 build=old-bundle device=phone .*-\[tab-c→tab-d\]/);
  });

  it("a POST that leaves the list as it was prints no chain line", async () => {
    const lines = () => out.split("\n").filter((l) => l.includes("[ui-state] chains")).length;
    const had = lines();
    assert.equal(await post(chains(["tab-a", "tab-b"])), 200);
    await settle();
    assert.equal(lines(), had);
  });

  it("a list that is not JSON never breaks the write", async () => {
    assert.equal(await post("not json"), 200);
  });
});

// FORK 2026-12-13: the voice's failures and heap readings reach this server's journal (tinker-ui voice-log.ts).
describe("the voice log", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
  const body = JSON.stringify({
    kind: "error",
    via: "piper",
    msg: "[voice-in-browser] voice chain failed RangeError: Array buffer allocation failed",
    textLen: 1234,
    heapUsed: 2147483648,
    heapLimit: 4294967296,
  });
  it("a report from this page is one [voice] line with path, length and heap", async () => {
    const status = await send(
      "POST",
      "/api/voice-log",
      { "content-type": "application/json", origin: own(), "x-tinker-action": "voice-log" },
      body,
    );
    assert.equal(status, 204);
    await settle();
    assert.match(
      out,
      /\[voice\] error via=piper len=1234 heap=2048\/4096MB \(50%\) \[voice-in-browser\] voice chain failed RangeError/,
    );
  });
  it("a POST without the page's header is refused", async () => {
    const status = await send(
      "POST",
      "/api/voice-log",
      { "content-type": "application/json", origin: own() },
      body,
    );
    assert.equal(status, 403);
  });
});

// FORK 2026-12-05: the area book (tinker-ui/src/areas.ts) is one choice holding a stamped document. A page posts its
// whole snapshot, so without a rule a page that had not re-read the file would put an older book back, and a page with
// no book would delete it.
describe("the newer area book stays in the file", () => {
  const book = (at, name) =>
    JSON.stringify({
      v: 1,
      at,
      on: true,
      areas: [{ id: "work", name, icon: "🏭" }],
      tabs: {},
      chats: {},
    });
  const post = (choices) =>
    send(
      "POST",
      "/api/ui-state",
      { "content-type": "application/json", origin: own() },
      JSON.stringify({ collapsed: {}, flags: {}, choices }),
    );
  const filed = () =>
    JSON.parse(
      fs.readFileSync(path.join(tmp, "home", ".openclaw", "data", "tinker-ui-state.json"), "utf-8"),
    ).choices["areas:book"];

  it("an older book, no book and a broken one leave the newer book in place; a newer one replaces it", async () => {
    assert.equal(await post({ "areas:book": book(200, "Work") }), 200);
    assert.equal(await post({ "areas:book": book(100, "Old") }), 200);
    assert.equal(JSON.parse(filed()).areas[0].name, "Work");
    assert.equal(await post({}), 200);
    assert.equal(JSON.parse(filed()).at, 200);
    assert.equal(await post({ "areas:book": "{broken" }), 200);
    assert.equal(JSON.parse(filed()).at, 200);
    assert.equal(await post({ "areas:book": book(300, "Plant") }), 200);
    assert.equal(JSON.parse(filed()).areas[0].name, "Plant");
    // A tie is the page's: a page that only pruned its book posts it with the same stamp.
    assert.equal(await post({ "areas:book": book(300, "Pruned") }), 200);
    assert.equal(JSON.parse(filed()).areas[0].name, "Pruned");
  });

  it("a newer book from an older build that does not know a field keeps that field", async () => {
    const withRoots = JSON.stringify({
      ...JSON.parse(book(400, "Work")),
      roots: { work: "agent:main:tinker:r1" },
    });
    assert.equal(await post({ "areas:book": withRoots }), 200);
    // The old build writes no `roots` key at all, with a newer stamp: its change stays, the roots stay too.
    assert.equal(await post({ "areas:book": book(500, "Moved") }), 200);
    const got = JSON.parse(filed());
    assert.equal(got.areas[0].name, "Moved");
    assert.deepEqual(got.roots, { work: "agent:main:tinker:r1" });
    // A current build that empties the roots writes the key: that is a real change and lands.
    assert.equal(
      await post({
        "areas:book": JSON.stringify({ ...JSON.parse(book(600, "Moved")), roots: {} }),
      }),
      200,
    );
    assert.deepEqual(JSON.parse(filed()).roots, {});
  });
});

// FORK 2026-12-01: an agent's chain request (slave-chat.py create|release) waits in
// ~/.openclaw/data/chain-requests.json until the owner's page draws it and clears it.
describe("chain requests for the page", () => {
  const file = () => path.join(tmp, "home", ".openclaw", "data", "chain-requests.json");
  const getList = () =>
    new Promise((resolve, reject) => {
      http
        .get(
          {
            host: "127.0.0.1",
            port,
            path: "/api/chain/requests",
            headers: { host: `127.0.0.1:${port}` },
          },
          (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => resolve(JSON.parse(body).requests));
          },
        )
        .on("error", reject);
    });

  it("lists fresh requests, drops expired ones, and DELETE clears one", async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(
      file(),
      JSON.stringify({
        requests: [
          {
            id: "a",
            op: "link",
            masterKey: "agent:main:tinker:m",
            slaveKey: "agent:main:tinker:s",
            at: now,
          },
          { id: "b", op: "release", masterKey: "agent:main:tinker:m", at: now },
          // FORK 2026-12-05 (lane root): a chat filed as a ticket of an area's mega-chat.
          {
            id: "t",
            op: "ticket",
            masterKey: "agent:main:tinker:root",
            slaveKey: "agent:main:tinker:job",
            title: "Map import",
            at: now,
          },
          { id: "tbad", op: "ticket", masterKey: "agent:main:tinker:root", at: now },
          { id: "other", op: "split", masterKey: "m", slaveKey: "s", at: now },
          { id: "old", op: "link", masterKey: "m", slaveKey: "s", at: "2020-01-01T00:00:00Z" },
          { id: "bad", op: "link", masterKey: "m", at: now },
        ],
      }),
    );
    assert.deepEqual(
      (await getList()).map((r) => r.id),
      ["a", "b", "t"],
    );
    assert.equal(await send("DELETE", "/api/chain/requests?id=a"), 200);
    assert.deepEqual(
      (await getList()).map((r) => r.id),
      ["b", "t"],
    );
  });

  it("a page of another site may not clear a request", async () => {
    assert.equal(await send("DELETE", "/api/chain/requests?id=b", { origin: EVIL }), 403);
  });
});

// FORK 2026-12-03: the install's page settings reach the page here as they do from the plugin (pageSettings in both).
describe("the page is told the install's settings", () => {
  const cfgFile = () => path.join(tmp, "home", ".openclaw", "openclaw.json");
  const page = () =>
    new Promise((resolve, reject) => {
      http
        .get(
          { host: "127.0.0.1", port, path: "/tinker/", headers: { host: `127.0.0.1:${port}` } },
          (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            // The nonce of the config script is new at every load; the rest of the page is compared as it is.
            res.on("end", () => resolve(body.replace(/ nonce="[^"]+"/, "")));
          },
        )
        .on("error", reject);
    });
  const withVoice = (voice) => {
    const cfg = JSON.parse(fs.readFileSync(cfgFile(), "utf8"));
    cfg.plugins = { entries: { "tinkerclaw-tinker": { config: { voice } } } };
    fs.writeFileSync(cfgFile(), JSON.stringify(cfg));
  };
  const AS_BEFORE =
    '<html><head><script>window.__TINKER_CONFIG={"token":"test-gateway-token"}</script>\n</head><body></body></html>';

  it("nothing set, or the gateway's voice: the page is as before", async () => {
    assert.equal(await page(), AS_BEFORE);
    withVoice({ engine: "gateway", lang: "es-ES" });
    assert.equal(await page(), AS_BEFORE);
  });
  it("the browser's voice: the next load has it, with no restart of this server", async () => {
    withVoice({ engine: "browser", gender: "female", lang: "es-ES" });
    assert.match(
      await page(),
      /__TINKER_CONFIG=\{"token":"test-gateway-token","voice":\{"engine":"browser","gender":"female","lang":"es-ES"\}\}</,
    );
  });
  it("the look, as it is set", async () => {
    const withLook = (look) => {
      const cfg = JSON.parse(fs.readFileSync(cfgFile(), "utf8"));
      cfg.plugins = { entries: { "tinkerclaw-tinker": { config: { look } } } };
      fs.writeFileSync(cfgFile(), JSON.stringify(cfg));
    };
    withLook({ enabled: true, theme: "linen" });
    assert.match(
      await page(),
      /__TINKER_CONFIG=\{"token":"test-gateway-token","look":\{"enabled":true,"theme":"linen"\}\}</,
    );
    withLook({ enabled: false });
    assert.match(
      await page(),
      /__TINKER_CONFIG=\{"token":"test-gateway-token","look":\{"enabled":false\}\}</,
    );
  });
  it("the projects: only when they are switched on, and not which files they are", async () => {
    const withProjects = (projects) => {
      const cfg = JSON.parse(fs.readFileSync(cfgFile(), "utf8"));
      cfg.plugins = { entries: { "tinkerclaw-tinker": { config: { projects } } } };
      fs.writeFileSync(cfgFile(), JSON.stringify(cfg));
    };
    withProjects({
      enabled: true,
      dir: "notes",
      openPhrase: "About {name}: ",
      longChatMessages: 0,
    });
    assert.match(
      await page(),
      /__TINKER_CONFIG=\{"token":"test-gateway-token","projects":\{"openPhrase":"About \{name\}: ","longChatMessages":0\}\}</,
    );
    withProjects({ dir: "notes" });
    assert.equal(await page(), AS_BEFORE);
  });
  it("the plain name of new chats, and the empty one that brings the fortunes back", async () => {
    const withName = (newChatName) => {
      const cfg = JSON.parse(fs.readFileSync(cfgFile(), "utf8"));
      fs.writeFileSync(cfgFile(), JSON.stringify({ ...cfg, plugins: {}, ui: { newChatName } }));
    };
    withName("New chat");
    assert.match(
      await page(),
      /__TINKER_CONFIG=\{"token":"test-gateway-token","newChatName":"New chat"\}</,
    );
    withName(" ");
    assert.match(
      await page(),
      /__TINKER_CONFIG=\{"token":"test-gateway-token","newChatName":""\}</,
    );
  });
});
