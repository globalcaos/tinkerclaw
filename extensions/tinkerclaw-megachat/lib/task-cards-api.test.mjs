// node --test extensions/tinkerclaw-megachat/lib/task-cards-api.test.mjs
// The Tasks panel's routes (createTasksApi) against a temp home: the feed with liveness and families, his acts, the
// status codes, the sessions.json cache and the push. Invented cards and ticket keys only.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { DEFAULT_TEXT } from "./megachat-reminder.mjs";
import { createLiveness, createTasksApi, parseTopics } from "./task-cards-api.mjs";
import * as T from "./task-cards.mjs";

const H = 3_600_000;
const BUSY = "agent:main:tinker:busy-one";
const QUIET = "agent:main:tinker:quiet-one";
const DOZY = "agent:main:tinker:dozy-one";
const JOB = "agent:main:tinker:job-one";

let home;
let desk;
let dir;
let sessionsFile;
let longjobRoot;
let domainsDir;
let api;
let server;
let base;
let seatless = false;
const logs = [];

const writeJson = (file, doc) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc));
};
const book = (areas) => JSON.stringify({ v: 1, at: 1, on: true, areas, roots: {} });
const get = async (q = "") => {
  const res = await fetch(`${base}/api/tasks${q}`);
  return { status: res.status, body: await res.json() };
};
const post = async (p, body, method = "POST") => {
  const init =
    method === "GET"
      ? { method }
      : {
          method,
          headers: { "Content-Type": "application/json" },
          body: typeof body === "string" ? body : JSON.stringify(body),
        };
  const res = await fetch(`${base}/api/tasks/${p}`, init);
  return { status: res.status, body: await res.json() };
};
/** A card with one step on that ticket, the step last moved `agoMs` ago. */
const seed = (area, title, ticket, agoMs) => {
  const at = Date.now() - agoMs;
  const c = T.addCard(dir, area, { title, by: "agent:main:tinker:root" }, at);
  assert.equal(c.ok, true);
  const s = T.addStep(
    dir,
    area,
    c.card.id,
    { label: title, ask: `please ${title}`, ticket: ticket ? { key: ticket, title } : null },
    at,
  );
  assert.equal(s.ok, true);
  return c.card.id;
};

before(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "task-cards-api-")));
  desk = path.join(home, "data", "tinker-ui-state.json");
  dir = T.taskCardsDirFor(desk);
  sessionsFile = path.join(home, "sessions.json");
  longjobRoot = path.join(home, "documents");
  domainsDir = path.join(home, "domains");
  writeJson(desk, { choices: {} });
  // Before the first feed: the server keeps its list of running long jobs for 15 s.
  writeJson(path.join(longjobRoot, "lj-synthetic", "state.json"), {
    status: "running",
    session: JOB,
  });
  api = createTasksApi({
    deskFileForSeat: () => (seatless ? null : desk),
    seatOf: () => null,
    home,
    sessionsFile,
    longjobRoot,
    domainsDir,
    log: (line) => logs.push(line),
    pollMs: 50,
    debounceMs: 10,
  });
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    void api.handle(req, res, url).then((done) => {
      if (!done) {
        res.writeHead(404).end("{}");
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  api.close();
  await new Promise((r) => server.close(r));
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  seatless = false;
});

describe("GET /api/tasks", () => {
  // FORK 2026-12-18 (topic blocks): the backfill map of an area rides with its feed; bad entries are left out.
  it("serves an area's topic map, keeps only good entries, and none for an area without one", async () => {
    writeJson(desk, { choices: { "areas:book": book([{ id: "alpha", name: "A", icon: "a" }]) } });
    writeJson(path.join(home, ".openclaw", "data", "megachat-topics", "alpha.json"), {
      map: {
        "oc:ab12": "t-abcd1234",
        "oc:bad key": "t-abcd1234",
        "oc:cd34": "nope",
        "x:1": "t-abcd1234",
      },
    });
    const { body } = await get("?area=alpha");
    assert.deepEqual(body.topics, { alpha: { "oc:ab12": "t-abcd1234" } });
    assert.deepEqual(parseTopics({ map: [] }), null);
    writeJson(path.join(home, ".openclaw", "data", "megachat-topics", "alpha.json"), { map: {} });
    assert.equal((await get("?area=alpha")).body.topics, undefined);
  });

  it("answers 200 and an empty board when there is no store", async () => {
    const { status, body } = await get("?area=alpha");
    assert.equal(status, 200);
    assert.equal(body.v, 1);
    assert.deepEqual(body.cards, []);
    assert.deepEqual(body.families, []);
    assert.equal(body.seenAt, 0);
    assert.equal((await get()).status, 200);
  });

  it("computes states and dropped from sessions.json and the long jobs, with names and families", async () => {
    const now = Date.now();
    writeJson(desk, {
      choices: {
        "areas:book": book([
          { id: "alpha", name: "Alpha work", icon: "a" },
          { id: "beta", name: "Beta work", icon: "b" },
        ]),
      },
    });
    writeJson(sessionsFile, {
      [BUSY]: { status: "running", updatedAt: now - 5 * H },
      [QUIET]: { status: "done", updatedAt: now - 3 * H },
      [DOZY]: { run: { live: false }, status: "running", updatedAt: now - 45 * 60_000 },
      [JOB]: { status: "done", updatedAt: now - 5 * H },
    });
    writeJson(path.join(domainsDir, "alpha.json"), {
      version: 1,
      domains: [{ id: "fam-one", name: "Family one", what: "x", color: "#112233", keywords: [] }],
      lanes: { [QUIET]: "fam-one", [BUSY]: "not-a-domain" },
    });
    const busy = seed("alpha", "Busy work", BUSY, 5 * H);
    const quiet = seed("alpha", "Quiet work", QUIET, 3 * H);
    const dozy = seed("alpha", "Dozy work", DOZY, 3 * H);
    const job = seed("alpha", "Job work", JOB, 5 * H);
    const lone = seed("beta", "Beta work item", null, 10 * 60_000);

    const { status, body } = await get("?area=alpha");
    assert.equal(status, 200);
    assert.deepEqual(body.areas, [{ id: "alpha", name: "Alpha work" }]);
    assert.deepEqual(body.families, [{ id: "fam-one", name: "Family one", color: "#112233" }]);
    const byId = new Map(body.cards.map((c) => [c.id, c]));
    assert.equal(byId.size, 4);
    assert.equal(byId.get(busy).state, "going");
    assert.equal(byId.get(busy).steps[0].dropped, null);
    assert.equal(byId.get(busy).family, null);
    assert.equal(byId.get(quiet).state, "dropped");
    assert.equal(byId.get(quiet).steps[0].dropped.level, "red");
    assert.equal(byId.get(quiet).family, "fam-one");
    assert.equal(byId.get(dozy).state, "dropped");
    assert.equal(byId.get(dozy).steps[0].dropped.level, "amber");
    assert.equal(byId.get(job).state, "going");
    assert.equal(byId.get(job).new, true);
    assert.equal(body.cards[0].state, "dropped");

    const all = (await get("?area=all")).body;
    assert.deepEqual(
      all.areas.map((a) => a.id),
      ["alpha", "beta"],
    );
    assert.equal(all.cards.length, 5);
    assert.equal(all.cards.find((c) => c.id === lone).area, "beta");

    for (const q of ["?area=nowhere", "?area=..%2Fx", "?area=Bad%20Id"]) {
      const r = await get(q);
      assert.equal(r.status, 200, q);
      assert.deepEqual(r.body.cards, [], q);
    }
  });

  it("names an area the book does not hold by its id, and refuses POST with 405", async () => {
    seed("gamma", "Gamma work", null, 0);
    const { body } = await get("?area=gamma");
    assert.deepEqual(body.areas, [{ id: "gamma", name: "gamma" }]);
    assert.equal(body.cards.length, 1);
    const res = await fetch(`${base}/api/tasks`, { method: "POST", body: "{}" });
    assert.equal(res.status, 405);
  });

  it("answers 400 when a hive request names no seat", async () => {
    seatless = true;
    assert.equal((await get()).status, 400);
    assert.equal((await post("seen", {})).status, 400);
  });
});

describe("his acts", () => {
  it("seen: marks the board seen and the feed says so", async () => {
    const r = await post("seen", {});
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(typeof r.body.at, "number");
    assert.equal((await get()).body.seenAt, r.body.at);
    assert.equal(T.readSeen(dir), r.body.at);
  });

  it("dismiss and restore: by id, the area from the store", async () => {
    const id = seed("beta", "To dismiss", null, 0);
    const d = await post("dismiss", { id });
    assert.deepEqual(d, { status: 200, body: { ok: true } });
    assert.equal(typeof T.findCard(dir, id).card.dismissedAt, "number");
    const r = await post("restore", { id });
    assert.deepEqual(r, { status: 200, body: { ok: true } });
    assert.equal(T.findCard(dir, id).card.dismissedAt, null);
  });

  it("FORK 2026-12-22: a joined card is in the feed's fold, its acts land on the card it joined; Undo puts it back", async () => {
    const from = seed("beta", "Copy of it", null, 0);
    const into = seed("beta", "The one", null, 0);
    const src = { kind: "board", ref: "same ask", at: Date.now() };
    assert.equal(
      T.joinCards(dir, "beta", from, into, { why: "same topic", source: src }, Date.now()).ok,
      true,
    );
    const g = await get("?area=beta");
    const fc = g.body.cards.find((c) => c.id === from);
    assert.equal(fc.cleared.outcome, "joined");
    assert.equal(fc.cleared.into, into);
    assert.equal(fc.cleared.before, undefined);
    assert.deepEqual((await post("discussed", { id: from })).status, 200);
    assert.equal(T.findCard(dir, into).card.discussed.length, 1);
    const u = await post("undo-clear", { id: from });
    assert.deepEqual(u, { status: 200, body: { ok: true } });
    const back = T.findCard(dir, from, { follow: false }).card;
    assert.equal(back.cleared, null);
    assert.equal(back.steps.length, 1);
    assert.equal(T.findCard(dir, into).card.steps.length, 1);
    assert.equal((await post("undo-clear", { id: from })).body.why, "not-cleared");
  });

  it("discussed: the card, or one of its steps", async () => {
    const id = seed("beta", "To discuss", null, 0);
    assert.equal((await post("discussed", { id })).status, 200);
    assert.equal((await post("discussed", { id, step: "s1" })).status, 200);
    assert.deepEqual(
      T.findCard(dir, id).card.discussed.map((d) => d.step),
      [null, "s1"],
    );
    assert.equal((await post("discussed", { id, step: "s9" })).status, 404);
    assert.equal((await post("discussed", { id, step: "../x" })).status, 400);
  });

  it("maps bad bodies, unknown ids, big bodies and other methods", async () => {
    for (const p of ["dismiss", "restore", "discussed"]) {
      assert.equal((await post(p, { id: "t-nosuchcard" })).status, 404, p);
      assert.equal((await post(p, {})).status, 400, p);
      assert.equal((await post(p, { id: 7 })).status, 400, p);
      assert.equal((await post(p, "{broken")).status, 400, p);
      assert.equal((await post(p, "[]")).status, 400, p);
      assert.equal((await post(p, { id: "x".repeat(5000) })).status, 413, p);
      assert.equal((await post(p, undefined, "GET")).status, 405, p);
    }
    assert.equal((await post("seen", "{broken")).status, 400);
    assert.equal((await post("seen", { pad: "x".repeat(5000) })).status, 413);
    assert.equal((await post("seen", undefined, "GET")).status, 405);
  });
});

describe("liveness", () => {
  it("FORK 2026-12-14: a ticket whose sub-agent runs is busy, even when its own row says done", () => {
    const file = path.join(home, "children-sessions.json");
    const now = Date.now();
    writeJson(file, {
      "agent:main:tinker:desk": { status: "done", updatedAt: now - 3_600_000 },
      "agent:main:subagent:k1": {
        status: "running",
        updatedAt: now - 60_000,
        spawnedBy: "agent:main:tinker:desk",
      },
      "agent:main:subagent:k2": {
        status: "running",
        updatedAt: now,
        spawnedBy: "agent:main:tinker:gone",
      },
      "agent:main:tinker:idle": { status: "done", updatedAt: now - 3_600_000 },
    });
    const lv = createLiveness({ sessionsFile: file, longjobRoot });
    assert.equal(lv.at(now)("agent:main:tinker:desk").busy, true);
    assert.equal(lv.at(now)("agent:main:tinker:desk").lastAt, now - 3_600_000);
    assert.equal(lv.at(now)("agent:main:tinker:idle").busy, false);
    // A parent with no row of its own is still working while its child runs.
    assert.equal(lv.at(now)("agent:main:tinker:gone").busy, true);
  });
  it("parses sessions.json once per mtime change and at most once a second", () => {
    const file = path.join(home, "cache-sessions.json");
    const t0 = Date.now();
    writeJson(file, { [BUSY]: { status: "running", updatedAt: 1000 } });
    const stamp = 1_700_000_000; // whole seconds, so utimes gives the same mtime back
    fs.utimesSync(file, stamp, stamp);
    const lv = createLiveness({ sessionsFile: file, longjobRoot });
    assert.deepEqual(lv.at(t0)(BUSY), { busy: true, lastAt: 1000, job: false, pin: "" });
    assert.equal(lv.parses, 1);
    const size = fs.statSync(file).size;
    // Same size, same mtime: not parsed again, even after the second.
    fs.writeFileSync(file, JSON.stringify({ [BUSY]: { status: "stopped", updatedAt: 1000 } }));
    assert.equal(fs.statSync(file).size, size);
    fs.utimesSync(file, stamp, stamp);
    assert.equal(lv.at(t0 + 500)(BUSY).busy, true);
    assert.equal(lv.at(t0 + 1500)(BUSY).busy, true);
    assert.equal(lv.parses, 1);
    // A new mtime: parsed again, but not inside the same second.
    fs.utimesSync(file, stamp, stamp + 5);
    assert.equal(lv.at(t0 + 2000)(BUSY).busy, true);
    assert.equal(lv.parses, 1);
    assert.equal(lv.at(t0 + 2600)(BUSY).busy, false);
    assert.equal(lv.parses, 2);
    // A short key is the main agent's; an unknown one has no data.
    assert.equal(lv.at(t0 + 2600)("tinker:busy-one").lastAt, 1000);
    assert.deepEqual(lv.at(t0 + 2600)("agent:main:tinker:none"), {
      busy: null,
      lastAt: null,
      job: false,
      pin: "",
    });
  });

  it("reads each agent's own sessions.json under home, and the long jobs", () => {
    const h = path.join(home, "agent-home");
    writeJson(path.join(h, ".openclaw", "agents", "other", "sessions", "sessions.json"), {
      "agent:other:tinker:x": { status: "idle", updatedAt: 42 },
      // FORK 2026-12-13 (standing jobs): a chat's model pin rides the record.
      "agent:other:tinker:pinned": {
        status: "idle",
        updatedAt: 43,
        providerOverride: "deepinfra",
        modelOverride: "Qwen/Q",
      },
    });
    const lv = createLiveness({ home: h, longjobRoot });
    assert.deepEqual(lv.at(Date.now())("agent:other:tinker:x"), {
      busy: false,
      lastAt: 42,
      job: false,
      pin: "",
    });
    assert.equal(lv.at(Date.now())("agent:other:tinker:pinned").pin, "deepinfra/Qwen/Q");
    assert.equal(lv.at(Date.now())(JOB).job, true);
  });
});

describe("pushes", () => {
  it("a page stream gets an event on open and after a store write", async () => {
    const res = Object.assign(new EventEmitter(), {
      chunks: [],
      write(c) {
        this.chunks.push(c);
        return true;
      },
    });
    api.pageOpened({ res, seat: null });
    const event = 'event: tasks\ndata: {"changed":true}\n\n';
    assert.deepEqual(res.chunks, [event]);
    seed("beta", "Written by the tool", null, 0);
    const until = Date.now() + 3000;
    while (res.chunks.length < 2 && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(res.chunks.length >= 2, true);
    assert.equal(res.chunks[1], event);
    res.emit("close");
    const n = res.chunks.length;
    await post("seen", {});
    assert.equal(res.chunks.length, n);
  });
});

// FORK 2026-12-12 (mega-chat reminder): the per-area switch and its prompt file.
describe("/api/tasks/reminder", () => {
  const md = () => path.join(path.dirname(desk), "megachat-reminder.md");
  const state = () => path.join(path.dirname(desk), "megachat-reminder.json");

  it("GET answers the default (on for tinkerclaw, off elsewhere) and creates the prompt file", async () => {
    assert.equal(fs.existsSync(md()), false);
    const a = await post("reminder?area=tinkerclaw", undefined, "GET");
    assert.equal(a.status, 200);
    assert.deepEqual(a.body, {
      ok: true,
      area: "tinkerclaw",
      on: true,
      everyMin: 60,
      file: md(),
      lastAt: null,
    });
    assert.equal(fs.readFileSync(md(), "utf8").trim(), DEFAULT_TEXT);
    const b = await post("reminder?area=garden", undefined, "GET");
    assert.deepEqual(b.body, {
      ok: true,
      area: "garden",
      on: false,
      everyMin: 60,
      file: md(),
      lastAt: null,
    });
  });

  it("POST sets the switch per area, logs it, and GET reads it back with the last fire", async () => {
    const r = await post("reminder", { area: "tinkerclaw", on: false });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, area: "tinkerclaw", on: false, everyMin: 60 });
    assert.equal(logs.at(-1), "[tasks] reminder area=tinkerclaw on=false");
    await post("reminder", { area: "garden", on: true });
    const doc = JSON.parse(fs.readFileSync(state(), "utf8"));
    doc.fired = { garden: 4321 };
    fs.writeFileSync(state(), JSON.stringify(doc));
    assert.equal((await post("reminder?area=tinkerclaw", undefined, "GET")).body.on, false);
    const g = await post("reminder?area=garden", undefined, "GET");
    assert.equal(g.body.on, true);
    assert.equal(g.body.lastAt, 4321);
  });

  // FORK 2026-12-13 (one Auto-remind): an area with a root reads and writes the root's entry in recall-switch.json.
  it("with a root: GET pins the root's entry, POST on writes it there", async () => {
    const before = fs.readFileSync(desk, "utf8");
    const ROOT = "agent:main:tinker:root-orchard";
    const doc = JSON.parse(before);
    doc.choices = {
      ...doc.choices,
      "areas:book": JSON.stringify({
        v: 1,
        at: 1,
        on: true,
        areas: [{ id: "orchard", name: "Orchard" }],
        roots: { orchard: ROOT },
      }),
    };
    writeJson(desk, doc);
    const sw = path.join(path.dirname(desk), "recall-switch.json");
    try {
      assert.equal((await post("reminder?area=orchard", undefined, "GET")).body.on, false);
      assert.equal(JSON.parse(fs.readFileSync(sw, "utf8")).chats[ROOT], false);
      const r = await post("reminder", { area: "orchard", on: true });
      assert.equal(r.body.on, true);
      assert.equal(JSON.parse(fs.readFileSync(sw, "utf8")).chats[ROOT], true);
      assert.equal(JSON.parse(fs.readFileSync(state(), "utf8")).areas.orchard?.on, undefined);
      assert.equal((await post("reminder?area=orchard", undefined, "GET")).body.on, true);
    } finally {
      fs.writeFileSync(desk, before);
      fs.rmSync(sw, { force: true });
    }
  });

  // FORK 2026-12-13 (reminder interval): everyMin alone, with on, and refused outside the list.
  it("POST sets the interval alone or with the switch; GET reads it back", async () => {
    const r = await post("reminder", { area: "garden", everyMin: 15 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, area: "garden", on: true, everyMin: 15 });
    assert.equal(logs.at(-1), "[tasks] reminder area=garden everyMin=15");
    const both = await post("reminder", { area: "tinkerclaw", on: true, everyMin: 240 });
    assert.deepEqual(both.body, { ok: true, area: "tinkerclaw", on: true, everyMin: 240 });
    assert.equal(logs.at(-1), "[tasks] reminder area=tinkerclaw on=true everyMin=240");
    assert.equal((await post("reminder?area=garden", undefined, "GET")).body.everyMin, 15);
    assert.equal((await post("reminder?area=tinkerclaw", undefined, "GET")).body.everyMin, 240);
    const doc = JSON.parse(fs.readFileSync(state(), "utf8"));
    assert.deepEqual(doc.areas.garden, { on: true, everyMin: 15 });
  });

  it("refuses an interval outside the list and writes nothing", async () => {
    const before = fs.readFileSync(state(), "utf8");
    for (const everyMin of [0, 10, 45, "30", null, 60.5]) {
      const r = await post("reminder", { area: "garden", on: false, everyMin });
      assert.equal(r.status, 400, String(everyMin));
      assert.deepEqual(r.body, { ok: false, why: "bad-every" });
    }
    assert.equal(fs.readFileSync(state(), "utf8"), before);
    const none = await post("reminder", { area: "garden" });
    assert.equal(none.status, 400);
    assert.deepEqual(none.body, { ok: false, why: "bad-body" });
  });

  it("refuses a bad area, a bad body and other methods", async () => {
    for (const q of ["reminder", "reminder?area=", "reminder?area=..%2Fx"]) {
      const r = await post(q, undefined, "GET");
      assert.equal(r.status, 400, q);
      assert.deepEqual(r.body, { ok: false, why: "bad-area" });
    }
    assert.deepEqual((await post("reminder", { area: "../x", on: true })).body, {
      ok: false,
      why: "bad-area",
    });
    const noOn = await post("reminder", { area: "garden", on: "yes" });
    assert.equal(noOn.status, 400);
    assert.deepEqual(noOn.body, { ok: false, why: "bad-body" });
    assert.equal((await post("reminder", "[1]")).status, 400);
    assert.equal((await post("reminder", {}, "PUT")).status, 405);
  });

  it("wants a seat when the server wants one", async () => {
    seatless = true;
    assert.equal((await post("reminder?area=garden", undefined, "GET")).status, 400);
  });
});

// FORK 2026-12-20 (stuck sweep): a ticket's minion job counts as a running job, like a longjob.
describe("minion jobs", () => {
  const tokenFile = () => {
    const f = path.join(home, "hub.token");
    fs.writeFileSync(f, "tok\n");
    return f;
  };
  const hubSays = (jobs, ok = true) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, auth: init.headers.authorization });
      return { ok, json: async () => ({ jobs }) };
    };
    return { calls, fetchImpl };
  };

  it("reads the chats of the jobs in flight from the hub's labels", async () => {
    const { calls, fetchImpl } = hubSays([
      {
        id: "a",
        state: "running",
        labels: { owner: "project_run", session: "agent:main:tinker:worker" },
      },
      { id: "b", state: "queued", labels: { session: "tinker:short" } },
      { id: "c", state: "running", labels: { owner: "pi_build" } },
    ]);
    const set = await T.minionJobChats({ url: "http://hub:1", tokenFile: tokenFile(), fetchImpl });
    assert.deepEqual([...set].toSorted(), ["agent:main:tinker:short", "agent:main:tinker:worker"]);
    assert.equal(calls[0].auth, "Bearer tok");
    assert.match(
      calls[0].url,
      /^http:\/\/hub:1\/v1\/jobs\?state=queued,placing,running,collecting/,
    );
  });

  it("no token, a refusal or a dead hub: no minion jobs, nothing else changes", async () => {
    const ok = hubSays([{ labels: { session: "agent:main:tinker:w" } }]);
    const none = path.join(home, "no-token");
    assert.equal(
      (await T.minionJobChats({ url: "http://h", tokenFile: none, fetchImpl: ok.fetchImpl })).size,
      0,
    );
    const refused = hubSays([{ labels: { session: "agent:main:tinker:w" } }], false);
    assert.equal(
      (
        await T.minionJobChats({
          url: "http://h",
          tokenFile: tokenFile(),
          fetchImpl: refused.fetchImpl,
        })
      ).size,
      0,
    );
    const dead = async () => {
      throw new Error("ECONNREFUSED");
    };
    assert.equal(
      (await T.minionJobChats({ url: "http://h", tokenFile: tokenFile(), fetchImpl: dead })).size,
      0,
    );
  });

  it("liveness names a chat by its label without the key's four-letter tail (no bare key on a card)", () => {
    const file = path.join(home, "label-sessions.json");
    const K = "agent:main:tinker:mxx0sr12";
    writeJson(file, {
      [K]: { status: "done", updatedAt: 1000, label: "Gateway freezes slow every chat sr12" },
    });
    const lv = createLiveness({
      sessionsFile: file,
      longjobRoot,
      minionJobs: async () => new Set(),
    });
    assert.equal(lv.at(Date.now())(K).label, "Gateway freezes slow every chat");
  });

  it("liveness counts a chat's minion job as its job once refreshed, and asks the hub at most every 15 s", async () => {
    const file = path.join(home, "minion-sessions.json");
    const W = "agent:main:tinker:minion-worker";
    writeJson(file, { [W]: { status: "done", updatedAt: 1000 } });
    let asked = 0;
    let set = new Set([W]);
    const lv = createLiveness({
      sessionsFile: file,
      longjobRoot,
      minionJobs: async () => {
        asked += 1;
        return set;
      },
    });
    const t = Date.now();
    await lv.refresh(t);
    assert.deepEqual(lv.at(t)(W), { busy: false, lastAt: 1000, job: true, pin: "" });
    assert.equal(lv.at(t)("agent:main:tinker:other").job, false);
    set = new Set();
    await lv.refresh(t + 5_000);
    assert.equal(asked, 1, "inside 15 s the last answer stands");
    await lv.refresh(t + 16_000);
    assert.equal(asked, 2);
    assert.equal(lv.at(t + 16_000)(W).job, false, "the job ended: idle again");
  });
});
