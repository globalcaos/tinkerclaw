// node --test scripts/hive-door/ws-allowlist.test.mjs
// A regular person reaches only the calls in REGULAR_WS_METHODS over the WebSocket, and only the
// chat events about their own chats; an admin is unchanged. End to end through the door against a
// fake gateway, in the style of multiuser.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { canonKey } from "./acl.mjs";
import {
  REGULAR_WS_METHODS,
  createDoor,
  regularMayCall,
  regularMaySee,
  sessionKeysOf,
} from "./door.mjs";
import { sha256Hex } from "./table.mjs";

const GW = "REAL-GATEWAY-SECRET-1122334455";
const T = {
  alice: "alice-token-aaaaaaaa",
  bob: "bob-token-bbbbbbbb",
  carol: "carol-token-cccccccc",
  dave: "dave-token-dddddddd",
};
let tmp, tableFile, upstream, door, port;
const upSeen = []; // every frame the fake gateway received: { method, params }
const sockets = new Set();
// What the fake gateway's hello says about its Main chat (session.mainKey, session.scope).
let helloDefaults = { mainSessionKey: "agent:main:main" };

function httpReq(method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      const b = [];
      res.on("data", (d) => b.push(d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}
async function cookieFor(token) {
  const r = await httpReq("POST", "/tinker/login", {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `token=${encodeURIComponent(token)}`,
  });
  return r.headers["set-cookie"]?.[0]?.split(";")[0];
}

async function connectAs(token) {
  const cookie = await cookieFor(token);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { cookie } });
  const events = [];
  const waiting = new Map();
  let n = 0;
  ws.on("message", (m) => {
    const f = JSON.parse(m.toString());
    if (f.type === "event") events.push(f);
    if (f.type === "res" && waiting.has(f.id)) {
      waiting.get(f.id)(f);
      waiting.delete(f.id);
    }
  });
  await new Promise((r, j) => {
    ws.on("open", r);
    ws.on("error", j);
  });
  const call = (method, params = {}, { binary = false } = {}) =>
    new Promise((resolve, reject) => {
      const id = `r${++n}`;
      waiting.set(id, resolve);
      const text = JSON.stringify({ type: "req", id, method, params });
      ws.send(binary ? Buffer.from(text, "utf8") : text, { binary });
      setTimeout(() => reject(new Error(`timeout ${method}`)), 3000);
    });
  // Everyone asks for more than the page does: a node role and a device of their own.
  const hello = await call("connect", {
    auth: { token: "door-session" },
    client: { id: "webchat-ui", displayName: "Tinker UI" },
    role: "node",
    scopes: ["operator.admin"],
    device: { id: "made-up-device" },
  });
  return { ws, call, events, hello };
}
const settle = () => new Promise((r) => setTimeout(r, 120));
const sent = (method) => upSeen.filter((f) => f.method === method).length;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "door-ws-allow-"));
  tableFile = path.join(tmp, "tokens.json");
  const row = (id, admin) => ({
    tokenId: `t_${id}`,
    operatorId: id,
    displayName: id[0].toUpperCase() + id.slice(1),
    seatId: id,
    hash: sha256Hex(T[id]),
    status: "active",
    admin,
  });
  fs.writeFileSync(
    tableFile,
    JSON.stringify([row("alice", true), row("bob", false), row("carol", false), row("dave", true)]),
  );
  const storeFile = path.join(tmp, "sessions.json");
  fs.writeFileSync(
    storeFile,
    JSON.stringify({
      // The shared Main of a gateway whose session.mainKey is "home"; no chat is stored as
      // "agent:main:main", so that name is free to claim unless the door knows better.
      "agent:main:home": { sessionId: "h" },
      "agent:main:cron:nightly": { sessionId: "c" },
    }),
  );

  upstream = http.createServer((q, s) =>
    s.writeHead(200, { "content-type": "application/json" }).end("{}"),
  );
  const wss = new WebSocketServer({ server: upstream });
  wss.on("connection", (ws) => {
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", (m) => {
      let f;
      try {
        f = JSON.parse(m.toString());
      } catch {
        upSeen.push({ method: "<not json>" });
        return;
      }
      upSeen.push({ method: f.method, params: f.params });
      let payload = { echo: f.method };
      if (f.method === "connect")
        payload = {
          snapshot: {
            sessionDefaults: { ...helloDefaults },
            configPath: "/home/x/.openclaw/openclaw.json",
            stateDir: "/home/x/.openclaw",
            authMode: "token",
            presence: [{ host: "laptop" }],
            health: { sessions: { recent: [{ key: "agent:main:tinker:someone" }] } },
          },
        };
      if (f.method === "sessions.list") payload = { count: 0, sessions: [] };
      if (f.method === "test.emit")
        for (const e of f.params.events)
          for (const c of sockets) {
            const text = JSON.stringify({ type: "event", ...e });
            if (f.params.binary) c.send(Buffer.from(text, "utf8"), { binary: true });
            else c.send(text);
          }
      const answer = () => ws.send(JSON.stringify({ type: "res", id: f.id, ok: true, payload }));
      if (f.params?.search === "slow") setTimeout(answer, 200);
      else answer();
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  door = createDoor({
    stateDir: tmp,
    upstream: `127.0.0.1:${upstream.address().port}`,
    gatewayToken: GW,
    gatewayStoreFile: storeFile,
    legacyUsers: [],
    seatsFile: path.join(tmp, "operators.json"),
  });
  await new Promise((r) => door.server.listen(0, "127.0.0.1", r));
  port = door.server.address().port;
});
after(() => {
  door.server.close();
  upstream.close();
});

describe("WebSocket allow-list for regular people", () => {
  let alice, bob, carol;

  /** The call is refused by the door with a clear message and nothing reaches the gateway. */
  async function refused(who, method, params, why, opts) {
    const before = upSeen.length;
    const r = await who.call(method, params, opts);
    assert.equal(r.ok, false, `${method} ${JSON.stringify(params)}`);
    assert.equal(r.error.code, "INVALID_REQUEST");
    if (why) assert.match(r.error.message, why, `${method} ${JSON.stringify(params)}`);
    assert.equal(upSeen.length, before, `${method} never reached the gateway`);
  }

  it("a regular person's connect goes up as a read+write operator without a device; an admin's is untouched", async () => {
    alice = await connectAs(T.alice);
    bob = await connectAs(T.bob);
    carol = await connectAs(T.carol);
    const connects = upSeen.filter((f) => f.method === "connect");
    assert.equal(connects.length, 3);
    assert.equal(connects[0].params.role, "node", "admin unchanged");
    assert.deepEqual(connects[0].params.scopes, ["operator.admin"]);
    assert.deepEqual(connects[0].params.device, { id: "made-up-device" });
    for (const c of connects.slice(1)) {
      assert.equal(c.params.role, "operator");
      // Without operator.admin the gateway does not treat chat.send's sender as the owner.
      assert.deepEqual(c.params.scopes, ["operator.read", "operator.write"]);
      assert.equal(c.params.device, undefined);
    }
    for (const c of connects) assert.equal(c.params.auth.token, GW);
  });

  it("the hello's host paths, auth mode, presence and health reach admins only", () => {
    const a = alice.hello.payload.snapshot;
    assert.equal(a.configPath, "/home/x/.openclaw/openclaw.json");
    assert.ok(a.presence);
    assert.ok(a.health);
    const b = bob.hello.payload.snapshot;
    assert.equal(b.sessionDefaults.mainSessionKey, "agent:main:hive:bob:main");
    for (const f of ["configPath", "stateDir", "authMode", "presence", "health"])
      assert.equal(b[f], undefined, f);
  });

  it("admin unchanged: config, approvals, nodes and unknown methods still reach the gateway", async () => {
    for (const method of [
      "config.get",
      "exec.approvals.set",
      "exec.approval.resolve",
      "node.invoke",
      "no.such.method",
    ]) {
      const before = sent(method);
      assert.equal((await alice.call(method, { anything: 1 })).ok, true, method);
      assert.equal(sent(method), before + 1, method);
    }
  });

  it("chat send: allowed on the person's own chat, refused on someone else's", async () => {
    const before = sent("chat.send");
    const own = await bob.call("chat.send", {
      sessionKey: "tinker:b1",
      message: "hi",
      idempotencyKey: "i1",
    });
    assert.equal(own.ok, true);
    assert.equal(sent("chat.send"), before + 1);
    await refused(
      carol,
      "chat.send",
      { sessionKey: "tinker:b1", message: "x", idempotencyKey: "i2" },
      /someone else/,
    );
    await refused(
      bob,
      "chat.send",
      { sessionKey: "agent:main:cron:nightly", message: "x", idempotencyKey: "i3" },
      /someone else/,
    );
  });

  it("every call the page makes for an ordinary chat passes, with the params the page sends", async () => {
    // The params tinker-ui/src/app.ts sends today (2026-11-20) for each allow-listed call.
    const k = "tinker:b1";
    const calls = [
      ["chat.send", { sessionKey: k, message: "m", idempotencyKey: "p1", thinking: "high" }],
      ["chat.send", { sessionKey: k, message: "m", idempotencyKey: "p2", model: "auto" }],
      ["chat.send", { sessionKey: k, message: "m", idempotencyKey: "p3", attachments: [{}] }],
      ["chat.history", { sessionKey: k, limit: 200 }],
      ["chat.history", { sessionKey: k, afterSeq: 3, epoch: "e" }],
      ["chat.history", { sessionKey: k, beforeSeq: 3, limit: 50, epoch: "e" }],
      [
        "chat.history",
        { sessionKey: k, resetArchiveBefore: 9, archiveOffset: 0, archiveFloor: 1, limit: 50 },
      ],
      ["chat.abort", { sessionKey: k }],
      ["sessions.patch", { key: k, cookiePhrase: "t", cookiePhraseUserSet: true }],
      ["sessions.patch", { key: k, model: null }],
      ["sessions.patch", { key: k, model: "m", paidModelOk: true }],
      ["sessions.reset", { key: k, reason: "new" }],
      ["sessions.compact", { key: k, keepFraction: 0.5 }],
      ["sessions.fork", { key: k, label: "copy" }],
      ["sessions.create", { parentSessionKey: k, label: "copy" }],
      ["sessions.suggestTitle", { sessionKey: k, prompt: "p" }],
      ["sessions.attachments", { sessionKey: k }],
      ["sessions.attachmentStop", { sessionKey: k, attachmentId: "a" }],
      ["prefrontal.plan.close", { sessionKey: k, status: "aborted" }],
      ["agent.identity.get", {}],
      ["agent.identity.get", { sessionKey: k }],
      ["sessions.list", { includeHive: true, operatorId: "bob" }],
      ["sessions.subscribe", {}],
      ["models.list", {}],
      ["config.models", {}],
    ];
    for (const [method, params] of calls) {
      const before = sent(method);
      const r = await bob.call(method, params);
      assert.equal(r.ok, true, `${method} ${JSON.stringify(params)}`);
      assert.equal(sent(method), before + 1, `${method} reached the gateway`);
    }
    assert.deepEqual(
      [...new Set(calls.map((c) => c[0])), "sessions.delete"].sort(),
      [...REGULAR_WS_METHODS.keys()].sort(),
      "the list holds nothing the page does not call",
    );
  });

  it("config, exec approvals, node and other admin methods are refused", async () => {
    for (const method of [
      "config.get",
      "config.set",
      "config.apply",
      "config.patch",
      "config.readExternalFile",
      "exec.approvals.get",
      "exec.approvals.set",
      "exec.approval.list",
      "exec.approval.resolve",
      "node.list",
      "node.invoke",
      "node.pair.approve",
      "device.pair.approve",
      "cron.run",
      "sessions.send",
      "sessions.usage",
      "sessions.rewind",
      "chat.inject",
      "agent",
      "send",
      "logs.tail",
      "secrets.resolve",
      "test.emit",
    ])
      await refused(bob, method, {}, /admins only/);
  });

  it("an unknown method is refused, also names an object answers for itself", async () => {
    for (const method of [
      "no.such.method",
      "__proto__",
      "constructor",
      "toString",
      "hasOwnProperty",
      "CHAT.SEND",
      " chat.send",
    ])
      await refused(bob, method, { sessionKey: "tinker:b1" }, /admins only/);
  });

  it("a chat named in an unusual field, or any field outside the call's list, is refused", async () => {
    const mine = "tinker:b1";
    const alices = "agent:main:hive:alice:main";
    await refused(bob, "chat.history", { sessionKey: mine, key: alices }, /"key"/);
    await refused(
      bob,
      "chat.send",
      { sessionKey: mine, message: "x", idempotencyKey: "i4", targetKey: alices },
      /"targetKey"/,
    );
    await refused(bob, "chat.history", { session: { key: alices } }, /"session"/);
    await refused(bob, "sessions.list", { spawnedBy: alices }, /"spawnedBy"/);
    await refused(bob, "sessions.create", { agentId: "ops" }, /"agentId"/);
    await refused(bob, "chat.history", {}, /say which/);
    await refused(bob, "chat.history", { sessionKey: [mine] }, /must name a chat/);
    await refused(bob, "chat.history", { sessionKey: null }, /must name a chat/);
    await refused(bob, "chat.history", [mine], /must be an object/);
  });

  it("a person cannot widen their own chat's powers through allowed calls", async () => {
    await refused(
      bob,
      "sessions.patch",
      { key: "tinker:b1", execHost: "gateway", execSecurity: "full" },
      /"execHost"/,
    );
    await refused(
      bob,
      "sessions.patch",
      { key: "tinker:b1", elevatedLevel: "on" },
      /"elevatedLevel"/,
    );
    await refused(
      bob,
      "chat.send",
      {
        sessionKey: "tinker:b1",
        message: "x",
        idempotencyKey: "i5",
        execSecurityLevel: "critical",
      },
      /"execSecurityLevel"/,
    );
    await refused(
      bob,
      "chat.send",
      { sessionKey: "tinker:b1", message: "x", idempotencyKey: "i6", deliver: true },
      /"deliver"/,
    );
    await refused(
      bob,
      "chat.send",
      {
        sessionKey: "tinker:b1",
        message: "x",
        idempotencyKey: "i6b",
        systemInputProvenance: { kind: "internal_system" },
      },
      /"systemInputProvenance"/,
    );
    const ok = await bob.call("sessions.patch", {
      key: "tinker:b1",
      model: "m1",
      cookiePhrase: "t",
    });
    assert.equal(ok.ok, true);
  });

  it("another agent's chats and another person's Main are refused, and not claimed", async () => {
    await refused(
      bob,
      "chat.send",
      { sessionKey: "agent:ops:tinker:x", message: "x", idempotencyKey: "i7" },
      /this agent/,
    );
    await refused(bob, "chat.history", { sessionKey: "hive:erin:main" }, /someone else/);
    await refused(bob, "chat.history", { sessionKey: "agent:main:hive:Erin:MAIN" }, /someone else/);
    assert.equal(door.acl.entry("agent:main:hive:erin:main"), null, "erin's Main is not bob's");
    assert.equal((await bob.call("chat.history", { sessionKey: "hive:bob:main" })).ok, true);
  });

  it("keys the gateway reads differently from the ACL are refused", async () => {
    for (const sessionKey of ["global", " UNKNOWN ", "agent:main::hive:bob:main", "tinker:x:"])
      await refused(bob, "chat.history", { sessionKey }, /one of your chats/);
  });

  it("the gateway's shared Main chat cannot be claimed under any of its names", async () => {
    for (const sessionKey of ["main", "agent:main:main", " Agent:Main:MAIN "])
      await refused(bob, "chat.history", { sessionKey }, /someone else/);
    assert.equal(door.acl.entry("agent:main:main"), null, "nobody owns the shared Main");
  });

  it("a request id still waiting for its answer cannot be reused, and connect cannot be repeated", async () => {
    const before = sent("sessions.list");
    const answers = [];
    const onMsg = (m) => {
      const f = JSON.parse(m.toString());
      if (f.type === "res" && f.id === "dup") answers.push(f);
    };
    bob.ws.on("message", onMsg);
    // The fake gateway answers this one after 200 ms, so the second frame arrives while it is pending.
    const frame = JSON.stringify({
      type: "req",
      id: "dup",
      method: "sessions.list",
      params: { search: "slow" },
    });
    bob.ws.send(frame);
    bob.ws.send(frame);
    await new Promise((r) => setTimeout(r, 400));
    bob.ws.off("message", onMsg);
    assert.equal(sent("sessions.list"), before + 1, "the second never reached the gateway");
    assert.equal(answers.length, 2);
    assert.equal(answers[0].ok, false);
    assert.match(answers[0].error.message, /new id/);
    assert.equal(answers[1].ok, true);
    await refused(bob, "connect", { auth: { token: "door-session" } }, /new id/);
  });

  it("a request without a string id is refused", async () => {
    const before = upSeen.length;
    for (const id of [7, null, "", { a: 1 }, undefined])
      bob.ws.send(JSON.stringify({ type: "req", id, method: "sessions.list", params: {} }));
    await settle();
    assert.equal(upSeen.length, before);
  });

  it("a binary frame is judged like a text frame", async () => {
    await refused(bob, "config.get", {}, /admins only/, { binary: true });
    await refused(carol, "chat.history", { sessionKey: "tinker:b1" }, /someone else/, {
      binary: true,
    });
    const before = sent("chat.history");
    const r = await bob.call("chat.history", { sessionKey: "tinker:b1" }, { binary: true });
    assert.equal(r.ok, true);
    assert.equal(sent("chat.history"), before + 1);
  });

  it("a frame that is not a request is dropped for a regular person", async () => {
    const before = upSeen.length;
    bob.ws.send(JSON.stringify({ type: "res", id: "x", ok: true, payload: {} }));
    bob.ws.send(JSON.stringify({ type: "event", event: "node.event", payload: {} }));
    bob.ws.send("not json");
    bob.ws.send("null");
    bob.ws.send(Buffer.from([0xff, 0xfe, 0x00]), { binary: true });
    await settle();
    assert.equal(upSeen.length, before);
  });

  it("events: a regular person gets only chat events about their own chats", async () => {
    for (const p of [alice, bob, carol]) p.events.length = 0;
    await alice.call("test.emit", {
      events: [
        { event: "chat", payload: { sessionKey: "agent:main:tinker:b1", state: "delta" } },
        { event: "chat", payload: { state: "delta" } },
        {
          event: "exec.approval.requested",
          payload: { id: "a1", request: { command: "x", sessionKey: "agent:main:tinker:b1" } },
        },
        { event: "plugin.approval.requested", payload: { id: "p1" } },
        { event: "device.pair.requested", payload: { deviceId: "d" } },
        { event: "node.pair.requested", payload: { nodeId: "n" } },
        { event: "presence", payload: { presence: [] } },
        { event: "cron", payload: { jobId: "j" } },
        { event: "tick", payload: { ts: 1 } },
      ],
    });
    await settle();
    const names = (p) => p.events.map((e) => e.event);
    assert.deepEqual(names(bob), ["chat", "tick"]);
    assert.equal(bob.events[0].payload.sessionKey, "agent:main:tinker:b1");
    assert.deepEqual(names(carol), ["tick"]);
    assert.equal(names(alice).length, 9, "admin unchanged");
  });

  it("events sent as binary frames are filtered for a regular person too", async () => {
    for (const p of [alice, bob, carol]) p.events.length = 0;
    await alice.call("test.emit", {
      binary: true,
      events: [
        { event: "presence", payload: { presence: [{ host: "laptop" }] } },
        { event: "chat", payload: { sessionKey: "agent:main:hive:alice:main", state: "final" } },
        { event: "chat", payload: { sessionKey: "agent:main:tinker:b1", state: "final" } },
      ],
    });
    await settle();
    assert.deepEqual(
      bob.events.map((e) => e.event),
      ["chat"],
    );
    assert.equal(bob.events[0].payload.sessionKey, "agent:main:tinker:b1");
    assert.deepEqual(carol.events, []);
    assert.equal(alice.events.length, 3, "admin unchanged");
    for (const p of [alice, bob, carol]) p.ws.close();
  });
});

describe("an admin who loses admin rights while connected", () => {
  it("is disconnected at the next call, and reconnects with a regular person's scopes", async () => {
    const dave = await connectAs(T.dave);
    assert.deepEqual(upSeen.filter((f) => f.method === "connect").at(-1).params.scopes, [
      "operator.admin",
    ]);
    assert.equal((await dave.call("config.get", {})).ok, true);
    const rows = JSON.parse(fs.readFileSync(tableFile, "utf8"));
    rows.find((r) => r.operatorId === "dave").admin = false;
    fs.writeFileSync(tableFile, JSON.stringify(rows));
    fs.utimesSync(tableFile, new Date(), new Date(Date.now() + 5000));
    await new Promise((r) => setTimeout(r, 550)); // the door re-reads the table at most every 500 ms
    // The old connection still holds operator.admin upstream: an allowed call on it would run
    // chat.send as the owner. The door closes it instead.
    const before = upSeen.length;
    const closed = new Promise((r) => dave.ws.on("close", () => r(true)));
    dave.ws.send(
      JSON.stringify({
        type: "req",
        id: "after-demotion",
        method: "chat.send",
        params: { sessionKey: "tinker:d1", message: "/exec host=gateway", idempotencyKey: "d1" },
      }),
    );
    assert.equal(
      await Promise.race([closed, new Promise((r) => setTimeout(() => r(false), 2000))]),
      true,
    );
    assert.equal(upSeen.length, before, "nothing went up on the admin connection");
    const again = await connectAs(T.dave);
    assert.deepEqual(upSeen.filter((f) => f.method === "connect").at(-1).params.scopes, [
      "operator.read",
      "operator.write",
    ]);
    assert.equal((await again.call("config.get", {})).ok, false);
    again.ws.close();
  });
});

describe("the gateway's shared Main chat when the gateway names it differently", () => {
  it("a configured main key: every name of the Main is judged as that chat, and never claimed", async () => {
    helloDefaults = { mainKey: "home", scope: "per-sender", mainSessionKey: "agent:main:home" };
    const bob = await connectAs(T.bob); // the door learns the main key from this hello
    assert.equal(
      bob.hello.payload.snapshot.sessionDefaults.mainSessionKey,
      "agent:main:hive:bob:main",
    );
    const before = upSeen.length;
    // The gateway resolves each of these to agent:main:home, a chat from before multi-user mode
    // that bob may not see. "agent:main:main" is no chat of its own there.
    for (const sessionKey of ["main", "home", "agent:main:main", "agent:main:home", " MAIN "]) {
      const read = await bob.call("chat.history", { sessionKey });
      assert.equal(read.ok, false, sessionKey);
      assert.match(read.error.message, /someone else/, sessionKey);
      const write = await bob.call("chat.send", { sessionKey, message: "x", idempotencyKey: "m1" });
      assert.equal(write.ok, false, sessionKey);
    }
    assert.equal(upSeen.length, before, "nothing reached the gateway");
    assert.equal(door.acl.entry("agent:main:main"), null, "the alias was not claimed");
    const alice = await connectAs(T.alice);
    assert.equal((await alice.call("chat.history", { sessionKey: "agent:main:home" })).ok, true);
    for (const p of [alice, bob]) p.ws.close();
  });

  it("one global chat (session.scope global): every name of the Main is refused", async () => {
    helloDefaults = { mainKey: "main", scope: "global", mainSessionKey: "global" };
    const carol = await connectAs(T.carol);
    const before = upSeen.length;
    for (const sessionKey of ["main", "agent:main:main", "global"]) {
      const r = await carol.call("chat.history", { sessionKey });
      assert.equal(r.ok, false, sessionKey);
      assert.match(r.error.message, /one of your chats/, sessionKey);
    }
    assert.equal(upSeen.length, before, "nothing reached the gateway");
    assert.equal((await carol.call("chat.history", { sessionKey: "hive:carol:main" })).ok, true);
    carol.ws.close();
  });
});

describe("regularMayCall and regularMaySee", () => {
  const ctx = { operatorId: "bob", canon: (k) => canonKey(k, "main"), defaultAgent: "main" };

  it("every allow-listed call names chats only in its declared fields, and offers no power field", () => {
    for (const [method, r] of REGULAR_WS_METHODS) {
      for (const k of r.keys) assert.ok(r.fields.has(k), `${method}.${k}`);
      for (const f of [
        "execHost",
        "execSecurity",
        "execAsk",
        "execNode",
        "elevatedLevel",
        "agentId",
        "spawnedBy",
        "sendPolicy",
        "deliver",
        "execSecurityLevel",
        "systemInputProvenance",
        "originatingChannel",
      ])
        assert.ok(!r.fields.has(f), `${method} offers ${f}`);
    }
  });

  it("returns the keys the ACL must judge, and refuses the rest", () => {
    assert.deepEqual(
      regularMayCall(
        "chat.send",
        { sessionKey: "tinker:x", message: "m", idempotencyKey: "i" },
        ctx,
      ),
      { ok: true, keys: ["agent:main:tinker:x"], shared: [] },
    );
    assert.deepEqual(
      regularMayCall("sessions.create", { parentSessionKey: "Tinker:X", label: "l" }, ctx).keys,
      ["agent:main:tinker:x"],
    );
    assert.equal(regularMayCall("sessions.create", {}, ctx).ok, true);
    assert.equal(regularMayCall("sessions.list", undefined, ctx).ok, true);
    assert.equal(regularMayCall("config.get", {}, ctx).ok, false);
    assert.equal(regularMayCall(undefined, {}, ctx).ok, false);
    assert.equal(regularMayCall("chat.abort", { sessionKey: "hive:bob:main" }, ctx).ok, true);
    assert.equal(regularMayCall("chat.abort", { sessionKey: "hive:bobby:main" }, ctx).ok, false);
    assert.equal(regularMayCall("chat.abort", { sessionKey: "agent:other:x" }, ctx).ok, false);
    assert.equal(regularMayCall("chat.abort", { sessionKey: "global" }, ctx).ok, false);
    assert.equal(regularMayCall("chat.abort", { sessionKey: "x".repeat(401) }, ctx).ok, false);
  });

  it("no allowed field can name a chat outside the fields the rule judges", () => {
    // The door authorizes only the keys regularMayCall returns, so every param that the door's
    // generic key finder (sessionKeysOf) would read must be one of the rule's own key fields.
    for (const [method, r] of REGULAR_WS_METHODS) {
      const all = Object.fromEntries([...r.fields].map((f) => [f, `tinker:${f}`]));
      const judged = r.keys.map((f) => `tinker:${f}`).sort();
      assert.deepEqual(sessionKeysOf(method, all).sort(), judged, method);
      for (const f of ["keys", "sessionKeys"]) assert.ok(!r.fields.has(f), `${method} offers ${f}`);
    }
  });

  it("the shared Main is returned under the gateway's key for it, marked as not claimable", () => {
    const home = { ...ctx, mainKey: "home" };
    for (const sessionKey of ["main", "home", "agent:main:main", "Agent:Main:Home"])
      assert.deepEqual(regularMayCall("chat.history", { sessionKey }, home), {
        ok: true,
        keys: ["agent:main:home"],
        shared: ["agent:main:home"],
      });
    assert.deepEqual(regularMayCall("chat.history", { sessionKey: "main" }, ctx).shared, [
      "agent:main:main",
    ]);
    assert.deepEqual(
      regularMayCall("chat.history", { sessionKey: "tinker:main" }, home).shared,
      [],
    );
    const global = { ...ctx, scope: "global" };
    for (const sessionKey of ["main", "agent:main:main"])
      assert.equal(regularMayCall("chat.history", { sessionKey }, global).ok, false, sessionKey);
    assert.equal(regularMayCall("chat.history", { sessionKey: "hive:bob:main" }, global).ok, true);
  });

  it("a hive key belongs to the person with the longest operator id that fits", () => {
    const ids = ["a", "a:b", "bob"];
    const as = (operatorId) => ({ ...ctx, operatorId, hiveIds: ids });
    const call = (who, sessionKey) => regularMayCall("chat.history", { sessionKey }, as(who)).ok;
    assert.equal(call("a", "hive:a:main"), true);
    assert.equal(call("a", "hive:a:b:main"), false, "the Main of a:b, not a chat of a");
    assert.equal(call("a:b", "hive:a:b:main"), true);
    assert.equal(call("a:b", "hive:a:main"), false);
    assert.equal(call("a", "hive:a:c:main"), true, "nobody is called a:c");
    assert.equal(call("bob", "hive:a:main"), false);
  });

  it("the shared Main inside the owner's hive space is open to every seat; the owner's other chats are not", () => {
    const ids = ["dana", "bob", "carol"];
    const seat = {
      ...ctx,
      operatorId: "bob",
      hiveIds: ids,
      sharedMain: "agent:main:hive:dana:main",
    };
    for (const sessionKey of [
      "agent:main:hive:dana:main",
      "hive:dana:main",
      "Agent:Main:Hive:Dana:Main",
    ])
      assert.deepEqual(regularMayCall("chat.history", { sessionKey }, seat), {
        ok: true,
        keys: ["agent:main:hive:dana:main"],
        shared: ["agent:main:hive:dana:main"],
      });
    assert.equal(
      regularMayCall("chat.send", { sessionKey: "hive:dana:main", message: "hi" }, seat).ok,
      true,
    );
    for (const sessionKey of ["hive:dana:notes", "hive:dana:main:x", "hive:carol:main"])
      assert.equal(regularMayCall("chat.history", { sessionKey }, seat).ok, false, sessionKey);
    // No shared Main configured: the owner's Main stays the owner's.
    const plain = { ...ctx, operatorId: "bob", hiveIds: ids };
    assert.equal(regularMayCall("chat.history", { sessionKey: "hive:dana:main" }, plain).ok, false);
  });

  it("lets through only the connection's own events and visible chat events", () => {
    const mine = (k) => k === "agent:main:tinker:x";
    assert.equal(regularMaySee("chat", { sessionKey: "agent:main:tinker:x" }, mine), true);
    assert.equal(regularMaySee("chat", { sessionKey: "agent:main:tinker:y" }, mine), false);
    assert.equal(regularMaySee("agent", {}, mine), false);
    assert.equal(
      regularMaySee("exec.approval.requested", { sessionKey: "agent:main:tinker:x" }, mine),
      false,
    );
    assert.equal(regularMaySee("health", { sessionKey: "agent:main:tinker:x" }, mine), false);
    assert.equal(regularMaySee("tick", {}, mine), true);
  });
});
