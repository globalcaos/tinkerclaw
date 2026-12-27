import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createBringUpApi } from "./bring-up-api.mjs";
import {
  addItem,
  answerItem,
  dismissItem,
  pendingDirFor,
  readArea,
  reopenItem,
} from "./pending-decisions.mjs";
import { addCard, addStep, setStep, taskCardsDirFor } from "./task-cards.mjs";
import { applyNoticeState, onWorldQuiet } from "./zen-notice.mjs";

const START = Date.parse("2026-12-15T10:00:00Z");
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const WORK = "agent:main:tinker:work";
const HOME = "agent:main:tinker:home";
const json = (file, doc) => fs.writeFileSync(file, JSON.stringify(doc));

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zen-notice-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deskFile = path.join(dir, "desk.json");
  const book = {
    on: true,
    areas: [{ id: "work" }, { id: "home" }],
    roots: { work: WORK, home: HOME },
  };
  json(deskFile, { choices: { "areas:book": JSON.stringify(book) } });
  const pending = pendingDirFor(deskFile);
  const input = {
    area: "work",
    ticket: WORK,
    by: WORK,
    title: "Select a drill jig",
    why: "Production needs a fixture.",
    options: [
      { label: "New", text: "Use a new fixture" },
      { label: "Old", text: "Reuse the old fixture" },
    ],
    recommended: 0,
    before: iso(START + 3 * HOUR),
  };
  const first = addItem(pending, input, START);
  assert.equal(first.ok, true);
  const id = first.item.id;
  let tick = START + 10;
  const api = createBringUpApi({
    deskFile: () => deskFile,
    isOwner: () => true,
    zenDbPath: null,
    now: () => tick,
  });
  const workFile = path.join(pending, "work.json");
  const ledger = path.join(dir, "bring-up", "ledger.json");
  const row = () => readArea(pending, "work").items[0];
  const setRow = (r) => json(workFile, { v: 1, items: [r] });
  function record(r = row()) {
    return {
      id: `decision:${r.id}`,
      kind: "decision",
      title: r.title,
      at: r.at,
      state: r.state,
      project: "manufacturing",
      status: "live",
      revision: "synthetic",
      decision: {
        id: r.id,
        area: r.area,
        round: r.round ?? 0,
        why: r.why,
        recommendation: r.options[r.recommended]?.text ?? null,
        options: r.options,
        before: r.before,
        urgent: true,
        quiet: false,
        status: r.state,
      },
    };
  }
  const view = (r = record(), area = "work") =>
    applyNoticeState({ deskFile, area, records: [r], now: tick })[0];
  const quiet = (act, r = record(), area = "work") =>
    onWorldQuiet({ deskFile, area, record: r, now: tick, act });
  function task(area, ...needs) {
    const dir = taskCardsDirFor(deskFile);
    const card = addCard(dir, area, { title: "Sample task" }, tick).card;
    const set = (step, need) =>
      setStep(dir, area, card.id, step, { state: "needs-you", need }, tick);
    for (const need of needs) {
      const step = addStep(
        dir,
        area,
        card.id,
        { label: "Prepare fixture", ticket: { key: area === "work" ? WORK : HOME } },
        tick,
      ).step;
      assert.equal(set(step.id, need).ok, true);
    }
    return { id: card.id, set };
  }
  return {
    api,
    id,
    pending,
    ledger,
    workFile,
    deskFile,
    row,
    setRow,
    record,
    view,
    quiet,
    task,
    tick: (delta = 0) => (tick += delta),
  };
}

async function post(api, op, token, sessionKey = WORK) {
  const req = Readable.from([Buffer.from(JSON.stringify({ op, token, sessionKey }))]);
  req.method = "POST";
  req.headers = {};
  let status, data;
  await api.handle(req, {
    writeHead(n) {
      status = n;
    },
    end(body) {
      data = JSON.parse(body);
    },
  });
  return { status, ...data };
}

const offer = async (api, sessionKey = WORK) =>
  (await post(api, "offer", undefined, sessionKey)).item;

test("native Read quiets the same Worlds decision without changing the panel; native Undo reverses it", async (t) => {
  const s = setup(t);
  const original = fs.readFileSync(s.workFile, "utf8");
  assert.equal(s.view().decision.quiet, false);
  assert.equal(fs.existsSync(s.ledger), false, "passive view is inert");
  const item = await offer(s.api);
  assert.equal(item.sourceId, s.id);
  assert.equal(s.view().decision.quiet, false, "a chat offer is not an acknowledgement");
  assert.equal((await post(s.api, "ack", item.token)).status, 200);
  assert.equal(s.view().decision.quiet, true);
  assert.equal(s.view().decision.urgent, false);
  assert.equal(await offer(s.api), null);
  assert.equal((await post(s.api, "undo", item.token)).status, 200);
  assert.equal(s.view().decision.quiet, false);
  assert.equal(fs.readFileSync(s.workFile, "utf8"), original);
});

test("Worlds snooze invalidates a held chat offer, then expires; acknowledgement survives a fresh API", async (t) => {
  const s = setup(t);
  const held = await offer(s.api);
  assert.deepEqual(s.quiet("snooze"), { ok: true });
  assert.equal(s.view().decision.quiet, true);
  assert.equal((await post(s.api, "glimpse", held.token)).status, 409);
  assert.equal(await offer(s.api), null);
  s.tick(HOUR);
  assert.equal(s.view().decision.quiet, false);
  assert.equal((await offer(s.api)).sourceId, s.id);
  assert.deepEqual(s.quiet("ack"), { ok: true });
  const other = createBringUpApi({
    deskFile: () => s.deskFile,
    isOwner: () => true,
    zenDbPath: null,
    now: s.tick,
  });
  assert.equal(await offer(other), null);
  assert.equal(s.row().state, "open");
});

test("Worlds snooze removes a linked blocker but not unrelated steps on the same board or card", async (t) => {
  const s = setup(t);
  const card = s.task("work", s.id, "Check a measurement");
  const other = s.task("work", "Arrange delivery");
  const held = await offer(s.api);
  assert.equal(held.source, "task");
  assert.equal(held.sourceId, card.id);
  assert.deepEqual(s.quiet("snooze"), { ok: true });
  assert.equal((await post(s.api, "glimpse", held.token)).status, 409);
  const remaining = new Map([
    [card.id, "Check a measurement"],
    [other.id, "Arrange delivery"],
  ]);
  for (let i = 0; i < 2; i++) {
    const item = await offer(s.api);
    assert.ok(remaining.has(item.sourceId));
    assert.ok(item.line.includes(remaining.get(item.sourceId)));
    remaining.delete(item.sourceId);
    assert.equal((await post(s.api, "ack", item.token)).status, 200);
  }
  assert.equal(s.view().decision.quiet, true);
  assert.equal(await offer(s.api), null);
  s.tick(HOUR);
  const next = await offer(s.api);
  assert.equal(next.sourceId, card.id);
  assert.deepEqual(s.quiet("ack"), { ok: true });
  assert.equal((await post(s.api, "ack", next.token)).status, 409);
  assert.equal(await offer(s.api), null);
});

test("Read and Undo on a task blocker change only its exact Worlds decision", async (t) => {
  const s = setup(t);
  const card = s.task("work", s.id, "Check a measurement");
  const foreign = s.task("home", s.id);
  const original = fs.readFileSync(s.workFile, "utf8");
  const item = await offer(s.api);
  assert.equal(item.sourceId, card.id);
  assert.equal((await post(s.api, "glimpse", item.token)).status, 200);
  assert.equal((await post(s.api, "ack", item.token)).status, 200);
  assert.equal(s.view().decision.quiet, true);
  const other = await offer(s.api, HOME);
  assert.equal(other.sourceId, foreign.id, "a same-ID blocker across areas does not inherit Read");
  assert.equal((await post(s.api, "ack", other.token, HOME)).status, 200);
  assert.equal((await post(s.api, "undo", item.token)).status, 200);
  assert.equal(s.view().decision.quiet, false);
  assert.equal(fs.readFileSync(s.workFile, "utf8"), original);
});

test("a held task token cannot read a different step or a changed panel revision", async (t) => {
  const s = setup(t);
  const card = s.task("work", s.id);
  const original = await offer(s.api);
  assert.equal(card.set("s1", "Check a measurement").ok, true);
  assert.equal(
    (await post(s.api, "ack", original.token)).status,
    409,
    "the panel alias cannot validate a relinked task",
  );
  assert.equal(s.view().decision.quiet, false);
  assert.equal(card.set("s1", s.id).ok, true);
  const stale = await offer(s.api);
  s.setRow({ ...s.row(), why: "Updated fixture specification." });
  assert.equal((await post(s.api, "ack", stale.token)).status, 409);
  const current = await offer(s.api);
  assert.equal((await post(s.api, "ack", current.token)).status, 200);
  s.setRow({ ...s.row(), why: "New fixture specification." });
  assert.equal((await post(s.api, "undo", current.token)).status, 409);
  assert.equal(s.view().decision.quiet, false);
  assert.equal((await offer(s.api)).sourceId, card.id);
});

test("same ID and timestamp do not hide a changed deadline or revive a stale tap", async (t) => {
  const s = setup(t);
  const record = s.record();
  const held = await offer(s.api);
  assert.equal((await post(s.api, "ack", held.token)).status, 200);
  s.setRow({ ...s.row(), before: iso(START + 4 * HOUR) });
  assert.equal(s.view(record).decision.quiet, true, "old evidence cannot jump");
  assert.equal(s.quiet("ack", record).ok, false);
  assert.equal(s.view().decision.quiet, false);
  assert.equal((await offer(s.api)).sourceId, s.id);
});

test("an identical ID in another area cannot inherit or overwrite quiet", async (t) => {
  const s = setup(t);
  const home = { ...s.row(), area: "home", ticket: HOME, by: HOME };
  json(path.join(s.pending, "home.json"), { v: 1, items: [home] });
  const item = await offer(s.api);
  assert.equal((await post(s.api, "ack", item.token)).status, 200);
  assert.equal(s.quiet("ack", s.record(), "home").ok, false);
  assert.equal(s.view(s.record(home), "home").decision.quiet, false);
  assert.equal((await offer(s.api, HOME)).area, "home");
});

test("answered and dismissed never jump; reopening an answer makes a fresh round", async (t) => {
  const s = setup(t);
  assert.deepEqual(s.quiet("ack"), { ok: true });
  const answered = answerItem(s.pending, "work", s.id, 0, s.tick(1));
  assert.equal(answered.ok, true);
  assert.equal(s.view().decision.quiet, true);
  assert.equal(await offer(s.api), null);
  assert.equal(reopenItem(s.pending, "work", s.id, answered.item.answer.at, s.tick(1)).ok, true);
  assert.equal(s.view().decision.quiet, false);
  const held = await offer(s.api);
  assert.equal(dismissItem(s.pending, "work", s.id, s.tick(1)).ok, true);
  assert.equal((await post(s.api, "ack", held.token)).status, 409);
  assert.equal(s.view().decision.quiet, true);
  assert.equal(await offer(s.api), null);
});

test("missing, ambiguous, expired, malformed, or foreign evidence stays quiet without writes", (t) => {
  const s = setup(t);
  const r = s.record();
  for (const before of [null, "2026-12-15", "2026-12-15T00:00:00Z", "2026-02-31T12:00:00Z"]) {
    const changed = { ...r, decision: { ...r.decision, before } };
    assert.equal(s.view(changed).decision.quiet, true);
    assert.equal(s.quiet("ack", changed).ok, false);
  }
  assert.equal(s.view({ ...r, id: "decision:foreign" }).decision.quiet, true);
  json(s.workFile, { v: 1, items: [s.row(), s.row()] });
  assert.equal(s.view(r).decision.quiet, true);
  assert.equal(s.quiet("ack", r).ok, false);
  assert.equal(fs.existsSync(s.ledger), false);
});
