// node --test scripts/tinker-prod-ui.bring-up.test.mjs
//
// 2026-12-13: POST /api/bring-up answered the owner's "By the way" line (Zen Mail included) to any
// tokenless same-origin caller, because a seatless desk on this page counted as the owner. The fix
// makes isBringUpOwner require a verified owner device. This test takes the REAL isBringUpOwner,
// isGanttOwner and isOwnPage out of tinker-prod-ui.mjs (the script itself boots a server and is not
// importable) and puts them in front of the REAL createBringUpApi. The desk, the board and the
// collector are spies: a refused caller must never reach them. Only synthetic temp fixtures.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBringUpApi } from "../extensions/tinkerclaw-megachat/lib/bring-up-api.mjs";
import { addDevice, revokeDevice } from "./phone-door/door.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, "tinker-prod-ui.mjs"), "utf8");
const DOOR_URL = pathToFileURL(path.join(HERE, "phone-door", "door.mjs")).href;
const ROOT = "agent:main:tinker:synthetic-root";
const OPS = ["offer", "ack", "undo", "glimpse"];
const HOST = "127.0.0.1:18987";
const page = { host: HOST, origin: `http://${HOST}` };

/** The source of one top-level function of tinker-prod-ui.mjs, from its header to the first "\n}\n". */
function slice(header) {
  const start = SRC.indexOf(header);
  assert.ok(start >= 0, `tinker-prod-ui.mjs lost ${header}`);
  const end = SRC.indexOf("\n}\n", start);
  return SRC.slice(start, end + 2);
}
const GATE_SRC = [
  slice("function isOwnPage(req) {"),
  slice("async function isGanttOwner(req) {"),
  slice("async function isBringUpOwner(req) {"),
]
  .join("\n")
  .replaceAll('"./phone-door/door.mjs"', JSON.stringify(DOOR_URL));

/** The production gate, bound to a synthetic devices dir and owner list. */
function productionGate({ ownerIds, devicesDir, requireSeat = false }) {
  return new Function(
    "net",
    "REQUIRE_SEAT",
    "GANTT_OWNER_DEVICES",
    "PHONE_DOOR_DIR",
    `${GATE_SRC}\nreturn isBringUpOwner;`,
  )(net, requireSeat, new Set(ownerIds), devicesDir);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prod-ui-bring-up-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const devicesDir = path.join(tmp, "devices");
const owner = addDevice(devicesDir, "Synthetic owner");
const other = addDevice(devicesDir, "Synthetic other");
const revoked = addDevice(devicesDir, "Synthetic revoked owner");
revokeDevice(devicesDir, revoked.row.id);
const ownerIds = [owner.row.id, revoked.row.id];

const desk = path.join(tmp, "desk", "tinker-ui-state.json");
fs.mkdirSync(path.dirname(desk), { recursive: true });
fs.writeFileSync(
  desk,
  JSON.stringify({
    choices: {
      "areas:book": JSON.stringify({
        on: true,
        areas: [{ id: "work", name: "Synthetic area" }],
        roots: { work: ROOT },
      }),
    },
  }),
);

function harness(gateOpts = {}) {
  const calls = { desk: 0, gather: 0, collect: 0 };
  let n = 0;
  const api = createBringUpApi({
    deskFile: () => (calls.desk++, desk),
    isOwner: productionGate({ ownerIds, devicesDir, ...gateOpts }),
    gather: async () => (calls.gather++, { cards: [], decisions: [] }),
    collect: async () => {
      calls.collect++;
      return [
        {
          objective: "zen:synthetic-account:opaque-id",
          revision: 1,
          kind: "decision",
          area: "main",
          title: "synthetic-secret-subject",
        },
      ];
    },
    zenDbPath: path.join(tmp, "no-such-zen.db"),
    randomToken: () => `tok_${String(++n).padStart(20, "0")}`,
  });
  return { api, calls };
}

async function post(api, body, headers) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = "POST";
  req.headers = headers;
  const res = {
    status: 0,
    body: "",
    setHeader() {},
    writeHead(s) {
      this.status = s;
    },
    end(b) {
      this.body = b ?? "";
    },
  };
  await api.handle(req, res);
  return { status: res.status, json: JSON.parse(res.body) };
}
const bodyFor = (op) =>
  op === "offer"
    ? { op, sessionKey: ROOT }
    : { op, sessionKey: ROOT, token: "tok_0000000000000000000001" };

const denied = [
  ["tokenless same-origin page", page],
  ["tokenless, no Origin (local tool)", { host: HOST }],
  ["unknown device token", { ...page, "x-jarvis-device": "synthetic-unknown-token-000000" }],
  ["revoked owner device", { ...page, "x-jarvis-device": revoked.token }],
  ["another (non-owner) device", { ...page, cookie: `jarvis_device=${other.token}` }],
  [
    "owner token behind a seat header",
    { ...page, "x-tinker-seat": "s1", "x-jarvis-device": owner.token },
  ],
  [
    "owner token from a foreign Origin",
    { ...page, origin: "https://evil.example", "x-jarvis-device": owner.token },
  ],
];

for (const [name, headers] of denied) {
  test(`${name}: 403 on every op, desk and sources never touched`, async () => {
    const { api, calls } = harness();
    for (const op of OPS) {
      const r = await post(api, bodyFor(op), headers);
      assert.equal(r.status, 403, `${op}`);
      assert.deepEqual(r.json, { error: "owner only" });
    }
    assert.deepEqual(calls, { desk: 0, gather: 0, collect: 0 });
  });
}

test("seat mode (TINKER_REQUIRE_SEAT) refuses even the owner device", async () => {
  const { api, calls } = harness({ requireSeat: true });
  for (const op of OPS)
    assert.equal(
      (await post(api, bodyFor(op), { ...page, "x-jarvis-device": owner.token })).status,
      403,
    );
  assert.deepEqual(calls, { desk: 0, gather: 0, collect: 0 });
});

test("an empty owner list refuses even an enrolled device", async () => {
  const { api, calls } = harness({ ownerIds: [] });
  assert.equal(
    (await post(api, bodyFor("offer"), { ...page, "x-jarvis-device": owner.token })).status,
    403,
  );
  assert.deepEqual(calls, { desk: 0, gather: 0, collect: 0 });
});

test("the allowlisted owner device gets a redacted offer and can glimpse, ack and undo it", async () => {
  const { api, calls } = harness();
  const auth = { ...page, cookie: `jarvis_device=${owner.token}` };
  const r = await post(api, bodyFor("offer"), auth);
  assert.equal(r.status, 200);
  const item = r.json.item;
  assert.ok(item, "an item is offered");
  assert.equal(item.source, "zen");
  assert.equal(item.sourceId, "");
  assert.match(item.line, /Zen Mail/);
  assert.doesNotMatch(JSON.stringify(item), /opaque-id|synthetic-account|synthetic-secret-subject/);
  for (const op of ["glimpse", "ack", "undo"]) {
    const s = await post(api, { op, sessionKey: ROOT, token: item.token }, auth);
    assert.equal(s.status, 200, `${op} ${JSON.stringify(s.json)}`);
  }
  assert.ok(calls.desk > 0 && calls.collect > 0);
});

// ─── 2026-12-14: both owner POST routes through the REAL phone door (loopback HTTP proxy) ───
// The phone reaches this page only through scripts/phone-door/door.mjs, which strips the device credential and
// forwards it (opts.ownerAreaHistory) only on exact same-origin owner routes. Here the real door sits in front of
// a loopback upstream that runs the server's own gates: isOwnPage, isBringUpOwner, and the /api/pending/receipt
// branch sliced word for word out of tinker-prod-ui.mjs, ahead of the REAL createBringUpApi and createPendingApi.
// Every desk read is a spy; a refused caller must leave all of them at zero and write no receipt.
import http from "node:http";
import {
  createPendingApi,
  readReceipts,
} from "../extensions/tinkerclaw-megachat/lib/pending-decisions.mjs";
import { createDoor } from "./phone-door/door.mjs";

/** The server's receipt branch, verbatim: from its `if` to the `return;` that closes it. */
function receiptBranch() {
  const head = '    if (pathname === "/api/pending/receipt") {\n      void (async () => {';
  const start = SRC.indexOf(head);
  assert.ok(start >= 0, "tinker-prod-ui.mjs lost the owner gate on /api/pending/receipt");
  const end = SRC.indexOf("\n      return;\n    }\n", start);
  const block = SRC.slice(start, end + "\n      return;\n    }\n".length);
  assert.ok(
    block.indexOf("isBringUpOwner(req)") < block.indexOf("pendingApi.handle"),
    "the owner check must run before the pending store is touched",
  );
  return block;
}

test("source: the receipt gate sits before the generic pending handler, with no other way in", () => {
  const block = receiptBranch();
  const at = SRC.indexOf(block);
  const generic = SRC.indexOf(
    "    void pendingApi.handle(req, res, url);\n    return;\n  }\n  // FORK 2026-12-11",
  );
  assert.ok(at > 0 && generic > at, "the receipt branch must return before the generic handle");
  assert.equal(
    SRC.split("pendingApi.handle(").length - 1,
    2,
    "exactly two calls into the pending store",
  );
});

async function doorRig() {
  const dir = fs.mkdtempSync(path.join(tmp, "door-"));
  const doorDir = path.join(dir, "door");
  const owner = addDevice(doorDir, "Synthetic owner phone");
  const other = addDevice(doorDir, "Synthetic other phone");
  const revoked = addDevice(doorDir, "Synthetic revoked owner phone");
  revokeDevice(doorDir, revoked.row.id);
  const gates = new Function(
    "net",
    "REQUIRE_SEAT",
    "GANTT_OWNER_DEVICES",
    "PHONE_DOOR_DIR",
    `${GATE_SRC}\nreturn { isOwnPage, isBringUpOwner };`,
  )(net, false, new Set([owner.row.id, revoked.row.id]), doorDir);
  const deskFile = path.join(dir, "desk", "tinker-ui-state.json");
  fs.mkdirSync(path.dirname(deskFile), { recursive: true });
  fs.copyFileSync(desk, deskFile);
  const calls = { bringUpDesk: 0, pendingDesk: 0, collect: 0 };
  let n = 0;
  const bringUpApi = createBringUpApi({
    deskFile: () => (calls.bringUpDesk++, deskFile),
    isOwner: gates.isBringUpOwner,
    gather: async () => ({ cards: [], decisions: [] }),
    collect: async () => {
      calls.collect++;
      return [
        {
          objective: "zen:synthetic-account:opaque-id",
          revision: 1,
          kind: "decision",
          area: "main",
          title: "synthetic-secret-subject",
        },
      ];
    },
    zenDbPath: path.join(dir, "no-such-zen.db"),
    randomToken: () => `tok_${String(++n).padStart(20, "0")}`,
  });
  const pendingApi = createPendingApi({
    deskFileForSeat: () => (calls.pendingDesk++, deskFile),
    seatOf: () => null,
    pollMs: 60_000,
  });
  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const receipt = new Function(
    "req",
    "res",
    "url",
    "pathname",
    "pendingApi",
    "json",
    "isBringUpOwner",
    receiptBranch(),
  );
  const upstream = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    if (pathname.startsWith("/api/") && !gates.isOwnPage(req)) {
      return json(res, 403, { error: "not from this page" });
    }
    if (pathname === "/api/bring-up") return void bringUpApi.handle(req, res);
    receipt(req, res, url, pathname, pendingApi, json, gates.isBringUpOwner);
    if (!res.writableEnded && !res.headersSent && pathname !== "/api/pending/receipt") {
      void pendingApi.handle(req, res, url);
    }
  });
  const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
  const upPort = await listen(upstream);
  const { server: door } = createDoor({
    dir: doorDir,
    upstream: `127.0.0.1:${upPort}`,
    tripDir: path.join(dir, "trip"),
    backupDir: path.join(dir, "backup"),
    readGatewayToken: () => "synthetic-gateway-token",
    trailFile: path.join(dir, "trail", "trail.jsonl"),
    ownerAreaHistory: true,
  });
  const doorPort = await listen(door);
  const doorOrigin = `http://127.0.0.1:${doorPort}`;
  const send = (method, p, headers, body) =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = http.request(
        {
          host: "127.0.0.1",
          port: doorPort,
          method,
          path: p,
          headers: {
            origin: doorOrigin,
            "sec-fetch-site": "same-origin",
            ...(data ? { "content-type": "application/json", "content-length": data.length } : {}),
            ...headers,
          },
        },
        (res) => {
          let b = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (b += c));
          res.on("end", () => resolve({ status: res.statusCode, body: b }));
        },
      );
      r.on("error", reject);
      r.end(data);
    });
  return {
    owner,
    other,
    revoked,
    calls,
    doorOrigin,
    send,
    receipts: () => readReceipts(path.join(path.dirname(deskFile), "pending-decisions")),
    close: () => {
      door.close();
      upstream.close();
      door.closeAllConnections?.();
      upstream.closeAllConnections?.();
    },
  };
}

const RECEIPT = {
  session: ROOT,
  key: "msg-synthetic-0001",
  state: "read",
  id: "rcpt-synthetic-0001",
};

test("through the door: the owner phone gets a redacted notice and its Read reaches the store", async () => {
  const rig = await doorRig();
  try {
    const auth = { "x-jarvis-device": rig.owner.token };
    const offer = await rig.send("POST", "/api/bring-up", auth, { op: "offer", sessionKey: ROOT });
    assert.equal(offer.status, 200, offer.body);
    const item = JSON.parse(offer.body).item;
    assert.ok(item, "an item is offered");
    assert.equal(item.source, "zen");
    assert.equal(item.sourceId, "");
    assert.match(item.line, /Zen Mail/);
    assert.doesNotMatch(offer.body, /opaque-id|synthetic-account|synthetic-secret-subject/);
    const r = await rig.send("POST", "/api/pending/receipt", auth, RECEIPT);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(JSON.parse(r.body), { ok: true, state: "read" });
    assert.equal(rig.receipts()[ROOT]?.[RECEIPT.key]?.state, "read");
    // The same store, as every page reads it through the door.
    const all = await rig.send("GET", "/api/pending", auth);
    assert.equal(all.status, 200, all.body);
    assert.equal(JSON.parse(all.body).receipts[ROOT][RECEIPT.key].state, "read");
  } finally {
    rig.close();
  }
});

for (const [name, headersOf] of [
  ["another (non-owner) phone", (rig) => ({ "x-jarvis-device": rig.other.token })],
  ["another phone by cookie", (rig) => ({ cookie: `jarvis_device=${rig.other.token}` })],
  ["revoked owner phone", (rig) => ({ "x-jarvis-device": rig.revoked.token })],
  ["unknown token", () => ({ "x-jarvis-device": "synthetic-unknown-token-000000000000" })],
  ["no credential", () => ({})],
  [
    "owner phone behind a seat header",
    (rig) => ({ "x-jarvis-device": rig.owner.token, "x-tinker-seat": "s1" }),
  ],
  [
    "owner phone from a foreign Origin",
    (rig) => ({
      "x-jarvis-device": rig.owner.token,
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    }),
  ],
  [
    "owner phone, cross-site fetch",
    (rig) => ({ "x-jarvis-device": rig.owner.token, "sec-fetch-site": "cross-site" }),
  ],
]) {
  test(`through the door: ${name} is refused on both POST routes before any desk read or write`, async () => {
    const rig = await doorRig();
    try {
      const h = headersOf(rig);
      for (const op of OPS) {
        const r = await rig.send("POST", "/api/bring-up", h, bodyFor(op));
        assert.notEqual(r.status, 200, `bring-up ${op}: ${r.body}`);
      }
      const r = await rig.send("POST", "/api/pending/receipt", h, RECEIPT);
      assert.notEqual(r.status, 200, `receipt: ${r.body}`);
      assert.deepEqual(rig.calls, { bringUpDesk: 0, pendingDesk: 0, collect: 0 });
      assert.deepEqual(rig.receipts(), {});
    } finally {
      rig.close();
    }
  });
}

test("through the door: the owner's receipt by any other method is refused before the store", async () => {
  const rig = await doorRig();
  try {
    const auth = { "x-jarvis-device": rig.owner.token };
    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      const r = await rig.send(
        method,
        "/api/pending/receipt",
        auth,
        method === "GET" ? undefined : RECEIPT,
      );
      assert.notEqual(r.status, 200, `${method}: ${r.body}`);
    }
    assert.equal(rig.calls.pendingDesk, 0);
    assert.deepEqual(rig.receipts(), {});
  } finally {
    rig.close();
  }
});
