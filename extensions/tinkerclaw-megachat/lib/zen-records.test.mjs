import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { addItem, dismissItem, pendingDirFor } from "./pending-decisions.mjs";
import { addCard, addStep, taskCardsDirFor } from "./task-cards.mjs";
import { readWorldRecords } from "./zen-records.mjs";

const tick = Date.UTC(2026, 11, 15, 13);
const HOUR = 3_600_000;
const root = "agent:main:tinker:root";
const ticket = "agent:main:tinker:ticket";
const other = "agent:main:tinker:other";
const homeOnly = "agent:main:tinker:personal";
const topic = "work:0123456789abcdef";
const otherTopic = "personal:0123456789abcdef";
const iso = (time) => new Date(time).toISOString();
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

function fixtures(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "zen-records-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const deskFile = path.join(base, "desk.json");
  const book = {
    on: true,
    areas: [{ id: "orbis" }, { id: "family" }],
    roots: { orbis: root, family: homeOnly },
    chats: { [ticket]: "orbis", [other]: "family" },
  };
  const desk = () =>
    write(deskFile, {
      choices: { "areas:book": JSON.stringify(book) },
      tabs: [{ id: "ticket", sessionKey: ticket }],
    });
  desk();
  const panel = pendingDirFor(deskFile);
  const board = taskCardsDirFor(deskFile);
  const jobRoot = path.join(base, "jobs");
  const read = (opts) =>
    readWorldRecords({
      deskFile,
      user: "owner",
      area: "orbis",
      acct: "work",
      jobRoot,
      now: tick,
      ...opts,
    });
  function item(title, opts) {
    const result = addItem(
      panel,
      {
        title,
        area: "orbis",
        by: root,
        ticket,
        why: "Which example?",
        recommended: 1,
        before: iso(tick + HOUR),
        options: [
          { label: "A", text: "Use example A" },
          { label: "B", text: "Use example B" },
        ],
        ...opts,
      },
      tick,
    );
    assert.ok(result.ok, result.why);
    return result.item.id;
  }
  function task(title, href, key) {
    const result = addCard(
      board,
      "orbis",
      { title, by: root, link: { kind: "doc", label: title, href } },
      tick,
    );
    assert.ok(result.ok, result.why);
    if (key) {
      const step = addStep(
        board,
        "orbis",
        result.card.id,
        { label: title, ask: "Test a fixture", ticket: { key } },
        tick,
      );
      assert.ok(step.ok, step.why);
    }
    return result.card.id;
  }
  function job(id, fields = {}) {
    const dir = path.join(jobRoot, `lj-${id}`);
    fs.mkdirSync(dir, { recursive: true });
    write(path.join(dir, "state.json"), {
      id,
      status: "running",
      updatedAt: tick,
      session: ticket,
      label: id,
      ...fields,
    });
  }
  return { desk, book, panel, board, read, item, task, job };
}

test("same native decision joins by exact task ticket, updates closure atomically, and does not go urgent again", async (t) => {
  const f = fixtures(t);
  const id = f.item("Connect the example");
  f.task("Example fit", `/zen/?card=${topic}`, ticket);
  const initial = await f.read();
  const d = initial.records.find((row) => row.id === `decision:${id}`);
  assert.equal(d.topic, topic);
  assert.equal(d.href, `/tinker/?tab=${encodeURIComponent(ticket)}`);
  assert.equal(d.decision.id, id);
  assert.equal(d.decision.urgent, true);
  assert.equal(d.decision.quiet, false);
  assert.equal(d.decision.recommendation, "Use example B");
  assert.deepEqual(initial.panel, [
    { id, area: "orbis", state: "open", round: 0, at: iso(tick), zen: topic },
  ]);
  assert.equal(initial.records.filter((row) => row.kind === "communication").length, 1);
  const expired = (await f.read({ now: tick + HOUR })).records.find((r) => r.id === d.id);
  assert.equal(expired.decision.urgent, false);
  assert.equal(expired.revision, d.revision);
  const result = dismissItem(f.panel, "orbis", id, tick + 10);
  assert.ok(result.ok);
  const closed = await f.read({ now: tick + 10 });
  assert.equal(closed.panel[0].state, "dismissed");
  assert.equal(closed.panel[0].at, iso(tick + 10));
  assert.equal(closed.records.find((r) => r.id === d.id).decision.urgent, false);
  assert.notEqual(closed.records.find((r) => r.id === d.id).revision, d.revision);
});

test("no panel records or identifiers for foreign or revoked tickets; do not infer ambiguous joins", async (t) => {
  const f = fixtures(t);
  const id = f.item("Unclear link");
  const foreign = f.item("Other scope", { ticket: other });
  const crossAccount = f.item("Other account", { why: `See zen:${otherTopic}` });
  f.item("Family store", { area: "family", ticket: homeOnly, by: homeOnly });
  f.task("Candidate 1", `/zen/?card=${topic}`, ticket);
  f.task("Candidate 2", "/zen/?card=work:fedcba9876543210", ticket);
  const feed = await f.read();
  assert.deepEqual(
    feed.panel.map((r) => r.id),
    [id],
  );
  assert.equal(feed.records.find((r) => r.id === `decision:${id}`).topic, undefined);
  assert.equal(
    feed.sources.panel,
    "unknown",
    "do not claim a complete decision census from ambiguous evidence",
  );
  assert.deepEqual(
    feed.suppression,
    [],
    "a foreign Zen topic must not become a suppression marker",
  );
  assert.ok(!JSON.stringify(feed).includes(foreign));
  assert.ok(!JSON.stringify(feed).includes(crossAccount));
  assert.ok(!JSON.stringify(feed).includes("Family store"));
  f.book.chats[ticket] = "family";
  f.desk();
  assert.equal(feed.isCurrent(), false);
  const revoked = await f.read();
  assert.deepEqual(revoked.panel, []);
  assert.deepEqual(
    revoked.records,
    [],
    "task/communication projections cannot proxy a moved ticket",
  );
  f.book.on = false;
  f.desk();
  await assert.rejects(f.read(), { code: "scope-denied" });
});

test("partial jobs remain unknown; only verified projected jobs and safe knowledge links appear", async (t) => {
  const f = fixtures(t);
  f.task("Reference", "https://example.test/guide");
  f.task("Unsafe href", "https://user:pass@example.test/guide");
  f.task("Allowed linked job", "/api/longjob/local/state.json");
  f.task("Foreign linked job", "/api/longjob/foreign/state.json");
  f.job("local", { updatedAt: tick - HOUR });
  f.job("foreign", { chat: other });
  f.job("ambient");
  const result = await f.read();
  assert.deepEqual(result.sources, { tasks: "live", panel: "unknown", jobs: "unknown" });
  assert.deepEqual(
    result.records.filter((r) => r.kind === "job").map((r) => [r.id, r.status]),
    [["job:local", "stale"]],
  );
  assert.deepEqual(
    result.records.filter((r) => r.kind === "knowledge").map((r) => r.href),
    ["https://example.test/guide"],
  );
  const scoped = await f.read({
    jobsForSessions: async (keys) => {
      assert.deepEqual(keys, [root, ticket]);
      return [
        { id: "exact", session: ticket, status: "running", updatedAt: tick },
        { id: "cross", session: homeOnly, status: "running", updatedAt: tick },
      ];
    },
  });
  assert.deepEqual(
    scoped.records.filter((r) => r.kind === "job").map((r) => r.id),
    ["job:exact", "job:local"],
  );
});

test("bad stores are unknown; a valid empty panel is live; authorization is rechecked after an async read", async (t) => {
  const f = fixtures(t);
  fs.mkdirSync(f.panel, { recursive: true });
  const file = path.join(f.panel, "orbis.json");
  write(file, { v: 1, items: [{ id: "n-mismatched", area: "family", state: "open" }] });
  assert.equal((await f.read()).panelLive, false);
  write(file, { v: 1, items: [] });
  assert.equal((await f.read()).panelLive, true);
  await assert.rejects(
    f.read({
      jobsForSessions: async () => {
        f.book.roots.orbis = homeOnly;
        f.desk();
        return [];
      },
    }),
    { code: "scope-denied" },
  );
});

test("a partly normalized task board cannot attest complete shared-decision coverage", async (t) => {
  const f = fixtures(t);
  f.item("Unbound decision");
  f.task("Candidate", `/zen/?card=${topic}`, ticket);
  const file = path.join(f.board, "orbis.json");
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  doc.cards[0].steps[0].state = "bad-fixture-state";
  write(file, doc);
  const feed = await f.read();
  assert.equal(feed.sources.tasks, "unknown");
  assert.equal(feed.sources.panel, "unknown");
  assert.equal(feed.panelReadable, true);
});
