// FORK 2026-12-11 (tasks panel): the one-time backfill, run as the CLI over a temp HOME of invented records.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { reportKeyOf } from "../lib/pending-decisions.mjs";
import { readBoard, taskCardsDirFor } from "../lib/task-cards.mjs";
import { cutLabel, planArea } from "./task-cards-backfill.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "task-cards-backfill.mjs");
const H = 3_600_000;
const D = 24 * H;
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);
const ROOT = "agent:main:tinker:rootalpha";
const key = (id) => `agent:main:tinker:${id}`;
const LONG_ASK =
  "Rebuild the widget shelf so the blue boxes sit on the top row and the red boxes on the bottom row, then photograph it";

const homes = [];
after(() => {
  for (const h of homes) {
    fs.rmSync(h, { recursive: true, force: true });
  }
});

/** One wake/report exchange as the root's transcript stores it: the wake (user row), then the answer. */
function exchange(n, from, task, at, answer) {
  const wake = `⟦AGENT:Ticket⟧ turn finished, continue\n⟦FROM⟧ ${from}\n⟦TASK⟧ ${task}`;
  const lines = [
    {
      type: "message",
      id: `u${n}`,
      parentId: n === 1 ? null : `a${n - 1}`,
      timestamp: new Date(at).toISOString(),
      message: { role: "user", content: [{ type: "text", text: wake }], timestamp: at },
    },
  ];
  if (answer !== null) {
    // The time of this row comes from the line alone, as older transcripts store it.
    lines.push({
      type: "message",
      id: `a${n}`,
      parentId: `u${n}`,
      timestamp: new Date(at + 60_000).toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: answer }] },
    });
  }
  return lines;
}

/**
 * The invented install. Tickets:
 *   shelf  idle, task A asked twice (answered), task B answered and dismissed by him
 *   fence  busy, task C answered
 *   garden idle, ended 5 days ago, task D marked answered by the butler   -> skipped
 *   shed   idle, no report, the sweep saw open work in its last answer    -> one going step
 *   gate   idle, task E answered, open work seen by the sweep              -> going
 *   attic  last active 10 days ago, task F                                 -> outside the window
 */
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tc-backfill-"));
  homes.push(home);
  const dataDir = path.join(home, ".openclaw", "data");
  const sessDir = path.join(home, ".openclaw", "agents", "main", "sessions");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sessDir, { recursive: true });
  const ids = ["shelf", "fence", "garden", "shed", "gate", "attic"];
  const book = {
    on: true,
    areas: [{ id: "main" }, { id: "alpha" }],
    roots: { alpha: ROOT },
    chats: Object.fromEntries(ids.map((id) => [key(id), "alpha"])),
  };
  const desk = {
    tabs: [
      { id: "rootalpha", sessionKey: ROOT, title: "Alpha" },
      { id: "shelf", sessionKey: key("shelf"), title: "Widget shelf" },
      { id: "fence", sessionKey: key("fence"), title: "Paint the fence" },
      { id: "garden", sessionKey: key("garden"), title: "Old garden" },
      { id: "shed", sessionKey: key("shed"), title: "Shed deploy" },
      { id: "gate", sessionKey: key("gate"), title: "Gate hinge" },
    ],
    choices: { "areas:book": JSON.stringify(book) },
  };
  fs.writeFileSync(path.join(dataDir, "tinker-ui-state.json"), JSON.stringify(desk));

  const answers = {
    a1: "Shelf: blue boxes moved to the top row.",
    a2: "Shelf: red boxes moved too, photo attached.",
    b: "Shelf: the label printer is set up.",
    c: "Fence: first coat on, second coat next.",
    d: "Garden: hedges trimmed.",
    e: "Gate: hinge swapped.",
    f: "Attic: boxes counted.",
  };
  const rows = [
    {
      type: "session",
      version: 3,
      id: "sess-root",
      timestamp: new Date(NOW - 20 * D).toISOString(),
    },
    ...exchange(1, key("attic"), "Count the attic boxes", NOW - 10 * D, answers.f),
    ...exchange(2, key("garden"), "Trim the hedges", NOW - 5 * D, answers.d),
    ...exchange(3, key("shelf"), LONG_ASK, NOW - 30 * H, answers.a1),
    ...exchange(4, key("shelf"), "Set up the label printer", NOW - 20 * H, answers.b),
    ...exchange(5, key("shelf"), LONG_ASK, NOW - 10 * H, answers.a2),
    ...exchange(6, key("fence"), "Paint the fence green", NOW - 6 * H, answers.c),
    ...exchange(7, key("gate"), "Swap the gate hinge", NOW - 4 * H, answers.e),
  ];
  fs.writeFileSync(
    path.join(sessDir, "root.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  const entry = (updatedAt, extra = {}) => ({ sessionId: "x", updatedAt, ...extra });
  const sessions = {
    [ROOT]: entry(NOW - 3 * H, { sessionFile: "root.jsonl" }),
    [key("shelf")]: entry(NOW - 9 * H, { status: "done" }),
    [key("fence")]: entry(NOW - 1 * H, { status: "running" }),
    [key("garden")]: entry(NOW - 5 * D + 2 * 60_000, { status: "done" }),
    [key("shed")]: entry(NOW - 2 * H, { status: "done", label: "Shed deploy" }),
    [key("gate")]: entry(NOW - 4 * H + 60_000, { status: "done" }),
    [key("attic")]: entry(NOW - 10 * D + 60_000, { status: "done" }),
  };
  fs.writeFileSync(path.join(sessDir, "sessions.json"), JSON.stringify(sessions));

  const pending = path.join(dataDir, "pending-decisions");
  fs.mkdirSync(pending, { recursive: true });
  fs.writeFileSync(
    path.join(pending, "_read.json"),
    JSON.stringify({
      v: 1,
      read: {
        [ROOT]: {
          [reportKeyOf(answers.b)]: { at: NOW - 19 * H, by: "owner" },
          [reportKeyOf(answers.d)]: { at: NOW - 5 * D + 5 * 60_000, by: "butler", why: "answered" },
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(pending, "sweep-open.json"),
    JSON.stringify({
      [key("shed")]: { at: NOW - 2 * H, open: "Still open: deploy the shed lights" },
      [key("gate")]: { at: NOW - 4 * H + 60_000, open: "Next step: oil the latch" },
      // seen at an older answer: no longer the ticket's last activity, so not open work
      [key("shelf")]: { at: NOW - 30 * H, open: "Still to do: the red boxes" },
    }),
  );
  return { home, desk: path.join(dataDir, "tinker-ui-state.json") };
}

function run(fx, ...args) {
  const r = spawnSync(
    process.execPath,
    [CLI, "--home", fx.home, "--desk", fx.desk, "--now", String(NOW), ...args],
    { encoding: "utf8" },
  );
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const board = (fx) => readBoard(taskCardsDirFor(fx.desk), "alpha").cards;
const cardOf = (cards, id) => cards.find((c) => c.steps.some((s) => s.ticket?.key === key(id)));

test("cutLabel cuts on a word end with an ellipsis", () => {
  assert.equal(cutLabel("short", 60), "short");
  const cut = cutLabel(LONG_ASK, 60);
  assert.ok(cut.length <= 60 && cut.endsWith("…"));
  assert.ok(LONG_ASK.startsWith(cut.slice(0, -1)));
  assert.ok(!cut.slice(0, -1).endsWith(" "));
});

test("one card per active ticket, states from the records", () => {
  const fx = makeHome();
  const r = run(fx, "--all");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^area alpha: 4 cards, 5 steps \(1 done, 1 claimed, 3 going\)$/m);
  const cards = board(fx);
  assert.equal(cards.length, 4);
  for (const c of cards) {
    assert.equal(c.unchecked, true);
    assert.equal(c.by, "backfill");
  }
  // old done-only ticket skipped; ticket outside the window skipped
  assert.equal(cardOf(cards, "garden"), undefined);
  assert.equal(cardOf(cards, "attic"), undefined);

  const shelf = cardOf(cards, "shelf");
  assert.equal(shelf.title, "Widget shelf");
  assert.equal(shelf.steps.length, 2);
  const [a, b] = shelf.steps;
  // repeated task -> one step asked twice, oldest first; answered, idle, no open work -> claimed
  assert.equal(a.ask, LONG_ASK);
  assert.equal(a.asked, 2);
  assert.equal(a.askedAt, NOW - 30 * H + 60_000);
  assert.equal(a.state, "claimed");
  assert.ok(a.label.length <= 60 && a.label.endsWith("…"));
  assert.deepEqual(a.ticket, { key: key("shelf"), title: "Widget shelf" });
  // marked by him -> done with proof
  assert.equal(b.state, "done");
  assert.equal(
    b.proof,
    `backfill: report marked dismissed ${new Date(NOW - 19 * H).toISOString()}`,
  );

  // busy -> going
  assert.equal(cardOf(cards, "fence").steps[0].state, "going");
  // answered and idle, but open work seen by the sweep -> going
  assert.equal(cardOf(cards, "gate").steps[0].state, "going");
  // no report, open work -> one going step labelled from the open line
  const shed = cardOf(cards, "shed");
  assert.equal(shed.steps.length, 1);
  assert.equal(shed.steps[0].state, "going");
  assert.equal(shed.steps[0].label, "Still open: deploy the shed lights");
});

test("an ask sent to three or more tickets is a broadcast and gets no step", () => {
  const t0 = 1_800_000_000_000;
  const tk = (id) => ({
    key: `agent:main:tinker:${id}`,
    title: id,
    lastAt: t0 - 60_000,
    busy: false,
  });
  const rep = (id, task, ago) => ({
    from: `agent:main:tinker:${id}`,
    task,
    at: t0 - ago,
    answered: true,
  });
  const cards = planArea({
    tickets: [tk("a"), tk("b"), tk("c")],
    reports: [
      rep("a", "Keep every objective moving", 3_600_000),
      rep("b", "keep every  objective moving ", 3_500_000),
      rep("c", "Keep every objective moving", 3_400_000),
      rep("a", "Paint the fence", 3_000_000),
      rep("b", "Shared by two only", 2_000_000),
      rep("c", "Shared by two only", 1_900_000),
    ],
    marks: new Map(),
    now: t0,
    days: 7,
  });
  const labels = (id) =>
    cards.find((c) => c.ticket.key.endsWith(`:${id}`))?.steps.map((s) => s.label);
  assert.deepEqual(labels("a"), ["Paint the fence"]);
  assert.deepEqual(labels("b"), ["Shared by two only"]);
  assert.deepEqual(labels("c"), ["Shared by two only"]);
});

// FORK 2026-12-28 (joined wakes): a joined row stands for each of its tickets, and one Dismiss closes none of them.
test("a joined report gives each ticket its own ask, and its Dismiss marks no step done", () => {
  const t0 = 1_800_000_000_000;
  const A = "agent:main:tinker:ja";
  const B = "agent:main:tinker:jb";
  const cards = planArea({
    tickets: [A, B].map((key) => ({ key, title: key, lastAt: t0 - 60_000, busy: true })),
    reports: [
      {
        key: "r1",
        from: A,
        task: "Dig the beds",
        wakes: [
          { from: A, task: "Dig the beds" },
          { from: B, task: "Fill the pond" },
        ],
        at: t0 - 120_000,
        answered: true,
      },
    ],
    marks: new Map([
      ["r1", { mark: { by: "butler", at: t0 - 100_000 }, at: t0 - 100_000, by: "butler" }],
    ]),
    now: t0,
    days: 7,
  });
  const step = (k) => cards.find((c) => c.ticket.key === k)?.steps[0];
  assert.equal(step(A).label, "Dig the beds");
  assert.equal(step(B).label, "Fill the pond");
  assert.equal(step(A).state, "going");
  assert.equal(step(B).state, "going");
});

test("a ticket with more asks than a card holds keeps its newest ones", () => {
  const t0 = 1_800_000_000_000;
  const reports = Array.from({ length: 45 }, (_, i) => ({
    from: "agent:main:tinker:big",
    task: `Ask number ${i}`,
    at: t0 - (45 - i) * 60_000,
    answered: true,
  }));
  const [card] = planArea({
    tickets: [{ key: "agent:main:tinker:big", title: "Big", lastAt: t0 - 60_000, busy: false }],
    reports,
    marks: new Map(),
    now: t0,
    days: 7,
  });
  assert.equal(card.steps.length, 40);
  assert.equal(card.steps[0].label, "Ask number 5");
  assert.equal(card.steps.at(-1).label, "Ask number 44");
});

test("a ticket whose tab is closed takes its name from the cookie phrase, not its id", () => {
  const fx = makeHome();
  const desk = JSON.parse(fs.readFileSync(fx.desk, "utf8"));
  desk.tabs = desk.tabs.filter((t) => t.id !== "gate");
  fs.writeFileSync(fx.desk, JSON.stringify(desk));
  const sessFile = path.join(fx.home, ".openclaw", "agents", "main", "sessions", "sessions.json");
  const sessions = JSON.parse(fs.readFileSync(sessFile, "utf8"));
  sessions[key("gate")].cookiePhrase = "🚪 Gate hinge chat";
  fs.writeFileSync(sessFile, JSON.stringify(sessions));
  const r = run(fx, "--dry-run", "--area", "alpha");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^card "🚪 Gate hinge chat" \| agent:main:tinker:gate \| unchecked$/m);
});

test("never prints a full ask outside --dry-run", () => {
  const fx = makeHome();
  const r = run(fx);
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes(LONG_ASK) && !r.err.includes(LONG_ASK));
  assert.ok(!r.out.includes("Swap the gate hinge"));
});

test("--dry-run prints the cards and writes nothing", () => {
  const fx = makeHome();
  const r = run(fx, "--dry-run", "--area", "alpha");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^card "Widget shelf" \| agent:main:tinker:shelf \| unchecked$/m);
  assert.match(r.out, /^ {4}claimed ×2 \| .*…/m);
  assert.ok(r.out.includes(LONG_ASK));
  assert.match(r.out, /area alpha: 4 cards, 5 steps .*dry run/);
  assert.equal(fs.existsSync(taskCardsDirFor(fx.desk)), false);
});

test("a second run writes nothing; --force refills only an empty board", () => {
  const fx = makeHome();
  assert.equal(run(fx).code, 0);
  const dir = taskCardsDirFor(fx.desk);
  const first = fs.readFileSync(path.join(dir, "alpha.json"), "utf8");
  const filled = JSON.parse(fs.readFileSync(path.join(dir, "_backfill.json"), "utf8"));
  assert.deepEqual(filled, { v: 1, areas: { alpha: NOW } });

  const again = run(fx, "--area", "alpha");
  assert.equal(again.code, 0, again.err);
  assert.equal(again.out.trim(), `area alpha: already filled ${new Date(NOW).toISOString()}`);
  assert.equal(fs.readFileSync(path.join(dir, "alpha.json"), "utf8"), first);

  // the board still holds cards: --force does not fill it again
  assert.match(run(fx, "--force").out, /already filled/);
  assert.equal(fs.readFileSync(path.join(dir, "alpha.json"), "utf8"), first);

  // an emptied board: --force fills it again
  fs.writeFileSync(
    path.join(dir, "alpha.json"),
    JSON.stringify({ v: 1, area: "alpha", cards: [] }),
  );
  assert.match(run(fx, "--force").out, /area alpha: 4 cards/);
  assert.equal(board(fx).length, 4);
});

test("--now fixes the window", () => {
  const fx = makeHome();
  // a week and a day later every ticket is outside the 7-day window
  const later = spawnSync(
    process.execPath,
    [CLI, "--home", fx.home, "--desk", fx.desk, "--now", String(NOW + 8 * D), "--dry-run"],
    { encoding: "utf8" },
  );
  assert.equal(later.status, 0, later.stderr);
  assert.match(later.stdout, /area alpha: 0 cards, 0 steps/);
  // nine days earlier only the attic ticket is in the window, ended a day before: one claimed card
  const earlier = spawnSync(
    process.execPath,
    [CLI, "--home", fx.home, "--desk", fx.desk, "--now", String(NOW - 9 * D), "--dry-run"],
    { encoding: "utf8" },
  );
  assert.equal(earlier.status, 0, earlier.stderr);
  assert.match(earlier.stdout, /^card "attic" \| agent:main:tinker:attic \| unchecked$/m);
  assert.match(earlier.stdout, /area alpha: 1 cards, 1 steps \(0 done, 1 claimed, 0 going\)/);
});

test("bad usage and an unknown area are refused", () => {
  const fx = makeHome();
  assert.equal(run(fx, "--bogus").code, 1);
  assert.equal(run(fx, "--area", "nope").code, 1);
  assert.equal(run(fx, "--area", "alpha", "--all").code, 1);
});
