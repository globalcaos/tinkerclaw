import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createBringUpApi } from "./bring-up-api.mjs";

const ROOT_WORK = "agent:main:tinker:work1";
const ROOT_HOME = "agent:main:tinker:home1";

function setup({ candidates, cards = [], owner = true, leaseMs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bring-up-api-"));
  const desk = path.join(dir, "tinker-ui-state.json");
  const book = {
    on: true,
    areas: [
      { id: "work", name: "ORBIS" },
      { id: "home", name: "Home" },
    ],
    roots: { work: ROOT_WORK, home: ROOT_HOME },
  };
  fs.writeFileSync(desk, JSON.stringify({ choices: { "areas:book": JSON.stringify(book) } }));
  let t = 1_000_000;
  let n = 0;
  const calls = { collect: 0, gather: 0 };
  const state = { candidates: candidates ?? [decision()] };
  const api = createBringUpApi({
    deskFile: () => desk,
    isOwner: async () => owner,
    gather: async () => {
      calls.gather += 1;
      return { cards, decisions: [] };
    },
    collect: async (input) => {
      calls.collect += 1;
      if (state.fail) throw new Error("sqlite locked");
      assert.equal(typeof input.zenDbPath, "string");
      return state.candidates;
    },
    now: () => t,
    randomToken: () => `tok_${String(++n).padStart(20, "0")}`,
    limits: leaseMs ? { leaseMs } : {},
  });
  const ledger = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, "bring-up", "ledger.json"), "utf8"));
    } catch {
      return null;
    }
  };
  return { api, calls, state, ledger, tick: (ms) => (t += ms) };
}

function decision(over = {}) {
  return {
    objective: "decision:d1",
    revision: 5,
    kind: "decision",
    area: "work",
    title: "Pick the conveyor fix",
    ...over,
  };
}

async function post(api, body, headers = {}) {
  const req = Readable.from([Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]);
  req.method = "POST";
  req.headers = headers;
  const res = {
    status: 0,
    headers: {},
    body: "",
    headersSent: false,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    writeHead(s, h) {
      this.status = s;
      Object.assign(this.headers, h);
      this.headersSent = true;
    },
    end(b) {
      this.body = b ?? "";
    },
  };
  await api.handle(req, res);
  return { status: res.status, json: JSON.parse(res.body) };
}

test("a non-owner gets 403 and no source is read", async () => {
  const { api, calls } = setup({ owner: false });
  const r = await post(api, { op: "offer", sessionKey: ROOT_WORK });
  assert.equal(r.status, 403);
  assert.equal(calls.collect + calls.gather, 0);
});

test("an owner check that throws fails closed", async () => {
  const s = setup();
  const api = createBringUpApi({
    deskFile: () => "/nonexistent",
    isOwner: () => {
      throw new Error("door down");
    },
    collect: async () => [decision()],
  });
  assert.equal((await post(api, { op: "offer", sessionKey: ROOT_WORK })).status, 403);
  assert.equal(s.calls.collect, 0);
});

test("bad bodies are refused", async () => {
  const { api } = setup();
  assert.equal((await post(api, "not json")).status, 400);
  assert.equal((await post(api, { op: "nuke", sessionKey: ROOT_WORK })).status, 400);
  assert.equal((await post(api, { op: "ack", sessionKey: ROOT_WORK })).status, 400);
  assert.equal((await post(api, { op: "offer", sessionKey: "a b" })).status, 400);
});

test("a chat that is no area's root gets nothing", async () => {
  const { api } = setup();
  const r = await post(api, { op: "offer", sessionKey: "agent:main:tinker:random" });
  assert.deepEqual(r, { status: 200, json: { item: null } });
});

test("offer returns one item and is not a glimpse", async () => {
  const { api, ledger } = setup();
  const r = await post(api, { op: "offer", sessionKey: ROOT_WORK });
  assert.equal(r.status, 200);
  const it = r.json.item;
  assert.equal(it.source, "decision");
  assert.equal(it.sourceId, "d1");
  assert.equal(it.area, "work");
  assert.match(it.line, /Pick the conveyor fix/);
  assert.match(it.token, /^[A-Za-z0-9_-]{16,64}$/);
  assert.equal(ledger(), null);
});

test("race: two devices offering at once get at most one item", async () => {
  const { api } = setup();
  const [a, b] = await Promise.all([
    post(api, { op: "offer", sessionKey: ROOT_WORK }),
    post(api, { op: "offer", sessionKey: ROOT_WORK }),
  ]);
  const items = [a.json.item, b.json.item].filter(Boolean);
  assert.equal(items.length, 1);
});

test("reconnect: a lease never glimpsed comes back after its TTL with a new token", async () => {
  const { api, tick, ledger } = setup({ leaseMs: 1000 });
  const first = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.equal((await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item, null);
  tick(1001);
  const again = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.ok(again);
  assert.notEqual(again.token, first.token);
  const old = await post(api, { op: "glimpse", sessionKey: ROOT_WORK, token: first.token });
  assert.equal(old.status, 409);
  assert.equal(ledger(), null);
});

test("glimpse, ack and undo write the ledger; a glimpsed item is not offered again", async () => {
  const { api, ledger } = setup();
  const it = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.deepEqual(
    (await post(api, { op: "glimpse", sessionKey: ROOT_WORK, token: it.token })).json,
    {
      ok: true,
    },
  );
  assert.equal(ledger().objectives["decision:d1"].glimpsed, 5);
  assert.equal(ledger().open.objective, "decision:d1");
  assert.equal((await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item, null);
  // glimpsing twice is refused: the lease is gone
  assert.equal(
    (await post(api, { op: "glimpse", sessionKey: ROOT_WORK, token: it.token })).status,
    409,
  );
  // another chat cannot ack it
  assert.equal(
    (await post(api, { op: "ack", sessionKey: ROOT_HOME, token: it.token })).status,
    409,
  );
  assert.deepEqual((await post(api, { op: "ack", sessionKey: ROOT_WORK, token: it.token })).json, {
    ok: true,
  });
  assert.equal(ledger().objectives["decision:d1"].acked, 5);
  assert.equal(ledger().open, null);
  assert.deepEqual((await post(api, { op: "undo", sessionKey: ROOT_WORK, token: it.token })).json, {
    ok: true,
  });
  assert.equal(ledger().objectives["decision:d1"].acked, undefined);
  assert.equal(
    (await post(api, { op: "undo", sessionKey: ROOT_WORK, token: it.token })).status,
    409,
  );
});

test("Read/Dismiss inside the dwell acks the offered token; a racing glimpse after it is a no-op", async () => {
  const { api, ledger } = setup();
  const it = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  // another chat cannot ack the lease
  assert.equal(
    (await post(api, { op: "ack", sessionKey: ROOT_HOME, token: it.token })).status,
    409,
  );
  const [a, g] = await Promise.all([
    post(api, { op: "ack", sessionKey: ROOT_WORK, token: it.token }),
    post(api, { op: "glimpse", sessionKey: ROOT_WORK, token: it.token }),
  ]);
  assert.deepEqual([a.status, g.status], [200, 200]);
  const e = ledger().objectives["decision:d1"];
  assert.equal(e.glimpsed, 5);
  assert.equal(e.acked, 5);
  assert.equal(ledger().open, null);
  // a double click is fine, and nothing is offered again
  assert.equal(
    (await post(api, { op: "ack", sessionKey: ROOT_WORK, token: it.token })).status,
    200,
  );
  assert.equal((await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item, null);
  // undo makes the line unacknowledged again (open), still glimpsed
  assert.equal(
    (await post(api, { op: "undo", sessionKey: ROOT_WORK, token: it.token })).status,
    200,
  );
  assert.equal(ledger().objectives["decision:d1"].acked, undefined);
  assert.equal(ledger().objectives["decision:d1"].glimpsed, 5);
  assert.equal(ledger().open.objective, "decision:d1");
  // an early ack revalidates: an answer between offer and ack is stale and writes nothing
  const s2 = setup();
  const it2 = (await post(s2.api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  s2.state.candidates = [decision({ answered: true })];
  assert.deepEqual(await post(s2.api, { op: "ack", sessionKey: ROOT_WORK, token: it2.token }), {
    status: 409,
    json: { ok: false, why: "stale" },
  });
  assert.equal(s2.ledger(), null);
});

test("a critical item gets exactly one timely last reminder, kept across glimpse and ack", async () => {
  const H = 3_600_000;
  const T0 = 1_000_000;
  const { api, tick, ledger } = setup({ candidates: [decision({ before: T0 + 3 * H })] });
  const first = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.ok(first);
  await post(api, { op: "glimpse", sessionKey: ROOT_WORK, token: first.token });
  assert.equal(ledger().objectives["decision:d1"].reminded, undefined);
  tick(1.5 * H); // now inside the last window, glimpsed before it
  const last = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.ok(last, "the one last reminder");
  // the page never confirmed it: the lease runs out, the reminder is not spent and comes again
  tick(91_000);
  assert.equal(ledger().objectives["decision:d1"].reminded, undefined);
  const again = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.ok(again);
  // Read inside the dwell: glimpse + reminded + ack in one write
  assert.equal(
    (await post(api, { op: "ack", sessionKey: ROOT_WORK, token: again.token })).status,
    200,
  );
  assert.equal(ledger().objectives["decision:d1"].reminded, 5);
  assert.equal(
    (await post(api, { op: "undo", sessionKey: ROOT_WORK, token: again.token })).status,
    200,
  );
  assert.equal(ledger().objectives["decision:d1"].reminded, 5, "undo keeps the reminder spent");
  tick(10 * 60_000);
  assert.equal(
    (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item,
    null,
    "no second reminder",
  );
});

test("a glimpsed last reminder is spent too", async () => {
  const H = 3_600_000;
  const { api, tick, ledger } = setup({ candidates: [decision({ before: 1_000_000 + 3 * H })] });
  await post(api, {
    op: "glimpse",
    sessionKey: ROOT_WORK,
    token: (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item.token,
  });
  tick(1.5 * H);
  const last = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.equal(
    (await post(api, { op: "glimpse", sessionKey: ROOT_WORK, token: last.token })).status,
    200,
  );
  assert.equal(ledger().objectives["decision:d1"].reminded, 5);
  tick(60_000);
  assert.equal((await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item, null);
});

test("a snoozed item or one past its expiry between offer and glimpse is stale", async () => {
  const { api, state, ledger } = setup();
  const it = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  state.candidates = [decision({ notBefore: 9e15 })];
  assert.equal(
    (await post(api, { op: "glimpse", sessionKey: ROOT_WORK, token: it.token })).status,
    409,
  );
  const s2 = setup();
  const it2 = (await post(s2.api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  s2.state.candidates = [decision({ expiresAt: 1 })];
  assert.equal(
    (await post(s2.api, { op: "glimpse", sessionKey: ROOT_WORK, token: it2.token })).status,
    409,
  );
  assert.equal(ledger(), null);
  assert.equal(s2.ledger(), null);
});

test("a changed revision or an answer between offer and glimpse is stale", async () => {
  const { api, state, ledger } = setup();
  const it = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  state.candidates = [decision({ revision: 6 })];
  const r = await post(api, { op: "glimpse", sessionKey: ROOT_WORK, token: it.token });
  assert.deepEqual(r, { status: 409, json: { ok: false, why: "stale" } });
  assert.equal(ledger(), null);
  const it2 = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  state.candidates = [decision({ revision: 6, answered: true })];
  assert.equal(
    (await post(api, { op: "glimpse", sessionKey: ROOT_WORK, token: it2.token })).status,
    409,
  );
});

test("an item of another area is not offered here; a private one is redacted", async () => {
  const { api } = setup({ candidates: [decision({ area: "home", title: "Secret family thing" })] });
  assert.equal((await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item, null);
  const home = (await post(api, { op: "offer", sessionKey: ROOT_HOME })).json.item;
  assert.equal(home.area, "home");
  assert.match(home.line, /Secret family thing/);
  const p = setup({ candidates: [decision({ private: true, title: "Private bit" })] });
  const it2 = (await post(p.api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.equal(it2.sourceId, "d1");
  assert.doesNotMatch(it2.line, /Private bit/);
});

test("a zen candidate keeps its source; one the page cannot open is never offered", async () => {
  const { api } = setup({
    candidates: [decision({ objective: "zen:gmail:42", title: "Mail from Joan" })],
  });
  const it = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.equal(it.source, "zen");
  assert.equal(it.sourceId, "gmail:42");
  const bad = setup({ candidates: [decision({ objective: "zen::42" })] });
  assert.equal((await post(bad.api, { op: "offer", sessionKey: ROOT_WORK })).json.item, null);
  // a task opens its card on the area's board (app.ts openBringUpTaskCard): the card id, never a ticket key
  const card = {
    source: "task",
    sourceId: "t-abc",
    objective: "task:t-abc",
    revision: 3,
    kind: "blocker",
    ownerOnly: true,
    area: "work",
    title: "Card",
  };
  const off = setup({ candidates: [card] });
  assert.equal(
    (await post(off.api, { op: "offer", sessionKey: ROOT_WORK })).json.item,
    null,
    "card not on the board: no line",
  );
  const on = setup({
    candidates: [card],
    cards: [
      {
        id: "t-abc",
        area: "work",
        steps: [{ id: "s1", state: "needs-you", ticket: { key: "agent:main:tinker:t1" } }],
      },
    ],
  });
  const it3 = (await post(on.api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.equal(it3?.source, "task");
  assert.equal(it3?.sourceId, "t-abc", "the card id the page opens");
});

test("a collector failure brings nothing up", async () => {
  const { api, state, calls } = setup();
  state.fail = true;
  assert.deepEqual(await post(api, { op: "offer", sessionKey: ROOT_WORK }), {
    status: 200,
    json: { item: null },
  });
  assert.equal(calls.collect, 1);
});

test("GET is not allowed", async () => {
  const { api } = setup();
  const req = Readable.from([]);
  req.method = "GET";
  req.headers = {};
  let status = 0;
  await api.handle(req, {
    setHeader() {},
    writeHead(s) {
      status = s;
    },
    end() {},
  });
  assert.equal(status, 405);
});

// ── the real collector (bring-up-sources.mjs) over a temporary synthetic Zen Mail sqlite: no real data ──

import { DatabaseSync } from "node:sqlite";

const NOW = Date.parse("2026-12-13T12:00:00Z");

function realSetup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bring-up-api-real-"));
  const desk = path.join(dir, "tinker-ui-state.json");
  const book = {
    on: true,
    areas: [
      { id: "work", name: "ORBIS" },
      { id: "home", name: "Home" },
    ],
    roots: { work: ROOT_WORK, home: ROOT_HOME },
  };
  fs.writeFileSync(desk, JSON.stringify({ choices: { "areas:book": JSON.stringify(book) } }));
  const zen = path.join(dir, "zen.db");
  const db = new DatabaseSync(zen);
  db.exec(`CREATE TABLE topics(id TEXT PRIMARY KEY, acct TEXT, conv TEXT, title TEXT, sender TEXT, need TEXT,
    deadline TEXT, importance INT DEFAULT 0, noise INT DEFAULT 0, private INT DEFAULT 0, state TEXT DEFAULT 'open',
    later_until TEXT, last_date TEXT, updated TEXT, extra TEXT);
    CREATE TABLE senders(acct TEXT, addr TEXT, name TEXT, state TEXT, PRIMARY KEY(acct, addr));`);
  const ins = db.prepare(
    "INSERT INTO topics(id, acct, conv, title, sender, need, deadline, state, last_date, updated, extra) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  );
  const recent = new Date(NOW - 3_600_000).toISOString();
  ins.run(
    "gmail:aaa",
    "gmail",
    "c1",
    "Invoice from ACME",
    "x@acme.test",
    "decide",
    null,
    "open",
    recent,
    recent,
    "{}",
  );
  ins.run(
    "gmail:done",
    "gmail",
    "c2",
    "Handled one",
    "y@t.test",
    "decide",
    null,
    "done",
    recent,
    recent,
    "{}",
  );
  ins.run(
    "gmail:old",
    "gmail",
    "c3",
    "Expired one",
    "z@t.test",
    "reply",
    "2026-12-10",
    "open",
    recent,
    recent,
    "{}",
  );
  ins.run(
    "gmail:home",
    "gmail",
    "task:t-home1",
    "Family secret",
    "f@t.test",
    "decide",
    null,
    "open",
    recent,
    recent,
    "{}",
  );
  db.close();
  const cards = [
    {
      id: "t-home1",
      area: "home",
      title: "Home plan",
      state: "running",
      createdAt: NOW - 86_400_000,
      steps: [
        {
          id: "s1",
          state: "running",
          changedAt: NOW - 86_400_000,
          ticket: { key: "agent:main:tinker:home-t1" },
        },
      ],
    },
  ];
  let t = NOW;
  let n = 0;
  const api = createBringUpApi({
    deskFile: () => desk,
    isOwner: async () => true,
    gather: async () => ({ cards, decisions: [] }),
    zenDbPath: zen,
    zenArea: "work",
    now: () => t,
    randomToken: () => `real_${String(++n).padStart(20, "0")}`,
  });
  const ledger = () =>
    JSON.parse(fs.readFileSync(path.join(dir, "bring-up", "ledger.json"), "utf8"));
  return { api, ledger, zen, tick: (ms) => (t += ms) };
}

test("real collector -> API: open Zen item offered, handled and expired filtered, other area private, ack and undo", async () => {
  const { api, ledger, zen } = realSetup();
  const before = fs.readFileSync(zen);
  const it = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.ok(it);
  assert.equal(it.source, "zen");
  assert.equal(it.sourceId, "gmail:aaa", "the only open, unexpired work item");
  assert.equal(it.area, "work");
  assert.doesNotMatch(it.line, /ACME|acme|Invoice/, "no subject or sender in the line");
  // Read right away, before any glimpse
  assert.equal(
    (await post(api, { op: "ack", sessionKey: ROOT_WORK, token: it.token })).status,
    200,
  );
  const e = ledger().objectives["zen:gmail:aaa"];
  assert.ok(e.acked > 0 && e.glimpsed === e.acked);
  // the done one and the expired one never come
  assert.equal((await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item, null);
  assert.equal(
    (await post(api, { op: "undo", sessionKey: ROOT_WORK, token: it.token })).status,
    200,
  );
  assert.equal(ledger().objectives["zen:gmail:aaa"].acked, undefined);
  // the mail linked to the home card: never in the work chat, redacted in the home chat, opened by its topic id
  const s = realSetup();
  const h = (await post(s.api, { op: "offer", sessionKey: ROOT_HOME })).json.item;
  assert.ok(h);
  assert.equal(h.area, "home");
  assert.equal(h.sourceId, "gmail:home");
  assert.doesNotMatch(h.line, /Family|secret|f@t/);
  assert.match(h.line, /one item in Home needs you/);
  // one line at a time across chats: the home lease holds the work line back, and nothing of home leaks there
  assert.equal((await post(s.api, { op: "offer", sessionKey: ROOT_WORK })).json.item, null);
  assert.equal(
    (await post(s.api, { op: "ack", sessionKey: ROOT_HOME, token: h.token })).status,
    200,
  );
  const w = (await post(s.api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.equal(w?.sourceId, "gmail:aaa", "the work chat sees only work mail");
  // read-only: the Zen file is byte for byte the same
  assert.deepEqual(fs.readFileSync(zen), before);
});

test("global Zen: neither area receives a native id; an immediate ack prevents re-offer across roots", async () => {
  const { api } = setup({
    candidates: [decision({ area: "main", objective: "zen:account:opaque", title: "sensitive" })],
  });
  const item = (await post(api, { op: "offer", sessionKey: ROOT_WORK })).json.item;
  assert.equal(item.sourceId, "");
  assert.match(item.line, /Zen Mail/);
  assert.doesNotMatch(JSON.stringify(item), /opaque|account|sensitive/);
  assert.equal(
    (await post(api, { op: "ack", token: item.token, sessionKey: ROOT_WORK })).status,
    200,
  );
  assert.equal((await post(api, { op: "offer", sessionKey: ROOT_HOME })).json.item, null);
});

test("undo can be followed by another dismissal; an older undo cannot erase a newer Read", async () => {
  const { api, state, ledger } = setup();
  const fire = async (op, token) => post(api, { op, token, sessionKey: ROOT_WORK });
  const a = (await fire("offer")).json.item.token;
  for (const op of ["ack", "undo", "ack"]) assert.equal((await fire(op, a)).status, 200);
  state.candidates = [decision({ revision: 6 })];
  const b = (await fire("offer")).json.item.token;
  assert.equal((await fire("ack", b)).status, 200);
  assert.equal((await fire("undo", a)).status, 409);
  assert.equal(ledger().objectives["decision:d1"].acked, 6);
});
