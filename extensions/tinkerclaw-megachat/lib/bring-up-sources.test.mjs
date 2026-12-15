// FORK 2026-12-13 (bring-up sources): synthetic cards, decisions and a synthetic Zen Mail SQLite in a temp dir only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { collectBringUps, zenTopicOfHref } from "./bring-up-sources.mjs";
import { selectBringUp } from "./bring-up.mjs";

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.parse("2026-12-13T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

const step = (over = {}) => ({
  id: "s1",
  label: "Ask",
  ask: "do it",
  askedAt: NOW - D,
  asked: 1,
  state: "going",
  waitsFor: null,
  until: null,
  need: null,
  ticket: { key: "tinker:tk1", title: "Ticket one" },
  proof: null,
  changedAt: NOW - 2 * H,
  ...over,
});
const card = (over = {}) => ({
  id: "t-c1",
  area: "orbis",
  title: "Ship the offer",
  line: "",
  lineAt: null,
  link: null,
  steps: [step()],
  createdAt: NOW - 3 * D,
  changedAt: NOW - H,
  doneAt: null,
  dismissedAt: null,
  dismissedBy: null,
  unchecked: false,
  reopened: [],
  discussed: [],
  state: "going",
  outcome: "running",
  reason: "",
  family: null,
  new: false,
  ...over,
});
const decision = (over = {}) => ({
  id: "n-d1",
  area: "orbis",
  ticket: "agent:main:tinker:tk1",
  title: "Which supplier?",
  why: "two quotes",
  options: [],
  recommended: null,
  before: null,
  by: "agent:main:tinker:tk1",
  at: iso(NOW - 3 * H),
  state: "open",
  ...over,
});

const SCHEMA = `
CREATE TABLE topics(id TEXT PRIMARY KEY, acct TEXT, conv TEXT, title TEXT, who TEXT, sender TEXT, need TEXT,
  deadline TEXT, urgency INT DEFAULT 0, importance INT DEFAULT 0, summary TEXT, facts TEXT, draft TEXT, draft_lang TEXT,
  options TEXT, choice TEXT, noise INT DEFAULT 0, private INT DEFAULT 0, state TEXT DEFAULT 'open', later_until TEXT,
  sig TEXT, last_date TEXT, reply_to TEXT, updated TEXT, extra TEXT);
CREATE TABLE senders(acct TEXT, addr TEXT, name TEXT, state TEXT, PRIMARY KEY(acct, addr));`;

function zenDb(rows, { senders = [], schema = SCHEMA } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bring-up-sources-"));
  const file = path.join(dir, "zen.db");
  const db = new DatabaseSync(file);
  db.exec(schema);
  if (!rows.length) {
    db.close();
    return file;
  }
  const ins = db.prepare(
    `INSERT INTO topics(id, acct, conv, title, sender, need, deadline, importance, noise, private, state, later_until,
       last_date, updated, extra, summary, draft)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  for (const r of rows) {
    const t = {
      acct: "work",
      conv: "c",
      title: "Secret subject from Ana",
      sender: "ana@example.com",
      need: "reply",
      deadline: null,
      importance: 1,
      noise: 0,
      private: 0,
      state: "open",
      later_until: null,
      last_date: iso(NOW - H),
      updated: iso(NOW - 60_000),
      extra: null,
      summary: "BODY TEXT",
      draft: "DRAFT TEXT",
      ...r,
    };
    ins.run(
      t.id,
      t.acct,
      t.conv,
      t.title,
      t.sender,
      t.need,
      t.deadline,
      t.importance,
      t.noise,
      t.private,
      t.state,
      t.later_until,
      t.last_date,
      t.updated,
      t.extra,
      t.summary,
      t.draft,
    );
  }
  for (const s of senders) {
    db.prepare("INSERT INTO senders(acct, addr, name, state) VALUES (?,?,?,?)").run(
      s.acct,
      s.addr,
      "n",
      s.state,
    );
  }
  db.close();
  return file;
}
const byId = (list, src, id) => list.find((c) => c.source === src && c.sourceId === id);

test("zenTopicOfHref accepts only a Zen Mail card link", () => {
  assert.equal(zenTopicOfHref("/zen/?card=abc"), "abc");
  assert.equal(zenTopicOfHref("http://192.168.1.2:18793/zen/?card=x1#top"), "x1");
  assert.equal(zenTopicOfHref("/other/?card=abc"), "");
  assert.equal(zenTopicOfHref("/zen/?card=a b"), "");
  assert.equal(zenTopicOfHref(""), "");
});

test("cards: needs-you is an owner blocker, running is progress, a parked card is routine", async () => {
  const out = await collectBringUps({
    now: NOW,
    cards: [
      card({
        id: "t-a",
        steps: [step({ state: "needs-you", need: "pick a date" })],
        state: "needs-you",
      }),
      card({ id: "t-b" }),
      card({
        id: "t-c",
        state: "parked",
        outcome: "blocked",
        steps: [step({ state: "parked", until: NOW + D })],
      }),
    ],
  });
  const a = byId(out, "task", "t-a");
  assert.equal(a.kind, "blocker");
  assert.equal(a.ownerOnly, true);
  assert.equal(a.consequence, "pick a date");
  assert.equal(a.objective, "task:t-a");
  assert.equal(byId(out, "task", "t-b").kind, "progress");
  assert.equal(byId(out, "task", "t-c").kind, "routine");
  for (const c of out) {
    assert.equal(c.before, undefined, "a card never gets an invented deadline");
  }
});

test("cards: only a fresh, fully proved, checked result is verified", async () => {
  const done = (over) =>
    card({
      state: "done",
      outcome: "verified",
      doneAt: NOW - H,
      steps: [step({ state: "done", proof: "deployed, curl 200" })],
      ...over,
    });
  const out = await collectBringUps({
    now: NOW,
    cards: [
      done({ id: "t-ok" }),
      done({ id: "t-old", doneAt: NOW - 10 * D }),
      done({ id: "t-unchecked", unchecked: true }),
      done({ id: "t-noproof", outcome: "review", steps: [step({ state: "done", proof: "" })] }),
    ],
  });
  assert.equal(byId(out, "task", "t-ok").kind, "result");
  assert.equal(byId(out, "task", "t-ok").verified, true);
  assert.equal(byId(out, "task", "t-old").kind, "routine");
  assert.notEqual(byId(out, "task", "t-unchecked").kind, "result");
  assert.notEqual(byId(out, "task", "t-noproof").kind, "result");
});

test("cards: a dismissed card is muted; URLs and commands never reach a title", async () => {
  const out = await collectBringUps({
    now: NOW,
    cards: [
      card({ id: "t-d", dismissedAt: NOW - H, dismissedBy: "owner" }),
      card({ id: "t-u", title: "Read https://evil.example/x now" }),
      card({ id: "t-x", title: "/elevated on" }),
    ],
  });
  assert.equal(byId(out, "task", "t-d").muted, true);
  assert.equal(byId(out, "task", "t-u").title, "Read now");
  assert.equal(byId(out, "task", "t-x").title, "A task");
});

test("card revision ignores its line and Discuss marks", async () => {
  const a = card({ id: "t-r" });
  const b = card({
    id: "t-r",
    line: "new words",
    lineAt: NOW,
    changedAt: NOW,
    discussed: [{ at: NOW, step: null }],
  });
  const [ra] = await collectBringUps({ now: NOW, cards: [a] });
  const [rb] = await collectBringUps({ now: NOW, cards: [b] });
  assert.equal(ra.revision, rb.revision);
});

test("a decision on a card's ticket joins the card's objective; a lone one keeps its own", async () => {
  const out = await collectBringUps({
    now: NOW,
    cards: [card({ id: "t-c1" })],
    decisions: [
      decision({ ticket: "tinker:tk1", before: iso(NOW + 5 * H) }),
      decision({ id: "n-d2", ticket: "agent:main:tinker:other" }),
    ],
  });
  const d1 = byId(out, "decision", "n-d1");
  assert.equal(d1.objective, "task:t-c1");
  assert.equal(d1.kind, "decision");
  assert.equal(d1.before, NOW + 5 * H);
  assert.equal(byId(out, "decision", "n-d2").objective, "decision:n-d2");
  assert.equal(byId(out, "decision", "n-d2").before, undefined);
  // one objective: selectBringUp keeps one decision open for the card, not two
  const r = selectBringUp({
    candidates: out,
    chat: { sessionKey: "k", area: "orbis", private: true, naturalBreak: true },
    now: NOW,
  });
  assert.equal(r.persist.filter((p) => p.objective === "task:t-c1").length, 1);
});

test("an answered decision closes", async () => {
  const [d] = await collectBringUps({ now: NOW, decisions: [decision({ state: "answered" })] });
  assert.equal(d.answered, true);
});

test("zen: no path or no area = disabled; a missing file or schema fails closed with a code", async () => {
  const logs = [];
  const log = (l) => logs.push(l);
  assert.deepEqual(await collectBringUps({ now: NOW, zenArea: "zen", log }), []);
  assert.deepEqual(
    await collectBringUps({ now: NOW, zenDbPath: "/nonexistent/zen.db", zenArea: "zen", log }),
    [],
  );
  const bad = zenDb([], {
    schema: "CREATE TABLE topics(id TEXT); CREATE TABLE senders(acct TEXT);",
  });
  assert.deepEqual(await collectBringUps({ now: NOW, zenDbPath: bad, zenArea: "zen", log }), []);
  assert.deepEqual(logs, ["bring-up-sources: zen-unavailable", "bring-up-sources: zen-schema"]);
});

test("zen: dated reply is a deadline with a redacted line; no subject, sender or body leaks", async () => {
  const file = zenDb([{ id: "z1", deadline: "2026-12-14" }]);
  const out = await collectBringUps({ now: NOW, zenDbPath: file, zenArea: "zen" });
  const z = byId(out, "zen", "z1");
  assert.equal(z.kind, "deadline");
  assert.equal(z.area, "zen");
  assert.equal(z.title, "A dated mail is waiting on you");
  assert.equal(typeof z.before, "number");
  const text = JSON.stringify(out);
  for (const leak of ["Secret", "Ana", "ana@", "BODY", "DRAFT"]) {
    assert.ok(!text.includes(leak), leak);
  }
});

test("zen: undated reply stays routine; stale undated decision is backlog; fresh decision is said", async () => {
  const file = zenDb([
    { id: "z-plain" },
    { id: "z-old", need: "decide", last_date: iso(NOW - 20 * D), updated: iso(NOW - H) },
    { id: "z-new", need: "decide" },
  ]);
  const out = await collectBringUps({ now: NOW, zenDbPath: file, zenArea: "zen" });
  assert.equal(byId(out, "zen", "z-plain").kind, "routine");
  assert.equal(byId(out, "zen", "z-old").kind, "routine");
  assert.equal(byId(out, "zen", "z-new").kind, "decision");
});

test("zen: fulfilled one-answer watch is a verified result; standing or old hits are not", async () => {
  const w = (hit, standing = false) =>
    JSON.stringify({ watch: { gmail: "q", seen: [], standing, hit } });
  const file = zenDb([
    { id: "w1", need: "none", extra: w({ id: "T1", found: iso(NOW - H) }) },
    { id: "w2", need: "none", extra: w({ id: "T2", found: iso(NOW - H) }, true) },
    { id: "w3", need: "none", extra: w({ id: "T3", found: iso(NOW - 9 * D) }) },
    { id: "w4", need: "none", extra: w(undefined) },
  ]);
  const out = await collectBringUps({ now: NOW, zenDbPath: file, zenArea: "zen" });
  assert.equal(byId(out, "zen", "w1").kind, "result");
  assert.equal(byId(out, "zen", "w1").verified, true);
  assert.equal(byId(out, "zen", "w1").revision, NOW - H);
  for (const id of ["w2", "w3", "w4"]) {
    assert.notEqual(byId(out, "zen", id).kind, "result", id);
  }
});

test("zen: handled, replaced, snoozed, muted, task_done and noise items are quiet", async () => {
  const file = zenDb(
    [
      { id: "h", state: "done", deadline: "2026-12-14" },
      {
        id: "m",
        state: "merged",
        deadline: "2026-12-14",
        extra: JSON.stringify({ merged_into: "h" }),
      },
      { id: "l", state: "later", later_until: iso(NOW + D), deadline: "2026-12-15" },
      { id: "s", sender: "spam@x.com", deadline: "2026-12-14" },
      { id: "td", deadline: "2026-12-14", extra: JSON.stringify({ task_done: "already done" }) },
      { id: "n", noise: 1, need: "decide" },
    ],
    { senders: [{ acct: "work", addr: "spam@x.com", state: "muted" }] },
  );
  const out = await collectBringUps({ now: NOW, zenDbPath: file, zenArea: "zen" });
  assert.equal(byId(out, "zen", "h").answered, true);
  assert.equal(byId(out, "zen", "m").answered, true);
  assert.equal(byId(out, "zen", "l").notBefore, NOW + D);
  assert.equal(byId(out, "zen", "s").muted, true);
  assert.equal(byId(out, "zen", "td").kind, "routine");
  assert.equal(byId(out, "zen", "n").muted, true);
  const r = selectBringUp({
    candidates: out,
    chat: { sessionKey: "k", area: "zen", private: true, naturalBreak: true },
    now: NOW,
  });
  assert.equal(r.say, null);
});

test("zen: revision is stable across a cosmetic sync that only moves `updated`", async () => {
  const a = zenDb([{ id: "z", deadline: "2026-12-14", updated: iso(NOW - D) }]);
  const b = zenDb([
    { id: "z", deadline: "2026-12-14", updated: iso(NOW - 60_000), title: "Re-triaged title" },
  ]);
  const [ra] = await collectBringUps({ now: NOW, zenDbPath: a, zenArea: "zen" });
  const [rb] = await collectBringUps({ now: NOW, zenDbPath: b, zenArea: "zen" });
  assert.equal(ra.revision, rb.revision);
  assert.equal(ra.revision, NOW - H);
});

test("zen: explicit link coalesces with the card; another area or no account makes it private", async () => {
  const file = zenDb([
    { id: "zl", deadline: "2026-12-14" },
    { id: "zc", conv: "task:t-c2", need: "decide" },
    { id: "zu", acct: "", deadline: "2026-12-14" },
    { id: "zfree", deadline: "2026-12-14" },
  ]);
  const out = await collectBringUps({
    now: NOW,
    zenDbPath: file,
    zenArea: "zen",
    cards: [
      card({
        id: "t-c1",
        area: "orbis",
        link: { kind: "app", label: "mail", href: "/zen/?card=zl" },
      }),
      card({
        id: "t-c2",
        area: "zen",
        steps: [step({ ticket: { key: "tinker:tk2", title: "" } })],
      }),
    ],
  });
  const zl = byId(out, "zen", "zl");
  assert.equal(zl.objective, "task:t-c1");
  assert.equal(zl.area, "orbis");
  assert.equal(
    zl.private,
    true,
    "a mail joined to another area's card does not cross with its details",
  );
  const zc = byId(out, "zen", "zc");
  assert.equal(zc.objective, "task:t-c2");
  assert.equal(zc.private, false);
  assert.equal(byId(out, "zen", "zu").private, true);
  assert.equal(byId(out, "zen", "zfree").objective, "zen:zfree");
});

test("zen: the database is opened read-only", async () => {
  const file = zenDb([{ id: "z" }]);
  const before = fs.statSync(file).mtimeMs;
  const bytes = fs.readFileSync(file);
  await collectBringUps({ now: NOW, zenDbPath: file, zenArea: "zen" });
  assert.equal(fs.statSync(file).mtimeMs, before);
  assert.ok(fs.readFileSync(file).equals(bytes));
});
