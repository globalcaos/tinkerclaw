// node --test extensions/tinkerclaw-megachat/lib/megachat-reminder.test.mjs
// The mega-chat reminder: the pure fire rule with an injected clock, the exact message, the prompt and state files,
// and one loop pass (tick) against a temp desk, temp task cards, a fake sessions.json and a fake callGateway.
// Invented areas, cards and session keys only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  DEFAULT_TEXT,
  REMINDER_EVERY_MIN,
  autoRemindFile,
  autoRemindOn,
  decideReminder,
  dueSteps,
  isReminderOn,
  markFired,
  readReminderState,
  readReminderText,
  readStandingJob,
  isPayPerTokenId,
  standingJobFile,
  reminderEveryMin,
  reminderMessage,
  pinAutoRemind,
  readAutoRemind,
  reminderPaths,
  rootKeyOf,
  setAutoRemind,
  setReminderEvery,
  setReminderOn,
  startReminderLoop,
} from "./megachat-reminder.mjs";
import { createLiveness } from "./task-cards-api.mjs";
import * as T from "./task-cards.mjs";

const MIN = 60_000;
const H = 60 * MIN;
const TZ = "Europe/Madrid";
// 2026-12-14, winter time: Madrid = UTC+1.
const madrid = (h, m) => Date.UTC(2026, 11, 14, h - 1, m);
const NOON = madrid(12, 0);
const step = (i, over = {}) => ({
  card: `t-card${i}`,
  step: `s${i}`,
  level: "red",
  quietMs: 9 * H,
  label: `look at thing ${i}`,
  ...over,
});
const base = {
  now: NOON,
  on: true,
  rootBusy: false,
  lastFiredAt: null,
  due: [step(1)],
  timeZone: TZ,
};

let tmp;
before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "megachat-reminder-")));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});
const freshDesk = (name) => path.join(tmp, name, "data", "tinker-ui-state.json");

describe("decideReminder", () => {
  it("fires when on, due, idle, not too soon and by day", () => {
    assert.deepEqual(decideReminder(base), { fire: true });
  });
  it("says why it does not fire", () => {
    assert.deepEqual(decideReminder({ ...base, on: false }), { fire: false, why: "off" });
    assert.deepEqual(decideReminder({ ...base, due: [] }), { fire: false, why: "nothing-due" });
    assert.deepEqual(decideReminder({ ...base, rootBusy: true }), { fire: false, why: "busy" });
    assert.deepEqual(decideReminder({ ...base, rootBusy: null }), { fire: false, why: "busy" });
    assert.deepEqual(decideReminder({ ...base, lastFiredAt: NOON - 59 * MIN }), {
      fire: false,
      why: "too-soon",
    });
    assert.deepEqual(decideReminder({ ...base, now: madrid(3, 0) }), { fire: false, why: "night" });
  });
  it("waits 60 min between two fires", () => {
    assert.equal(decideReminder({ ...base, lastFiredAt: NOON - 59 * MIN }).fire, false);
    assert.equal(decideReminder({ ...base, lastFiredAt: NOON - 60 * MIN }).fire, true);
  });
  it("keeps the night 00:00 to 07:30 Madrid", () => {
    assert.equal(decideReminder({ ...base, now: madrid(23, 59) }).fire, true);
    assert.deepEqual(decideReminder({ ...base, now: madrid(24, 0) }), {
      fire: false,
      why: "night",
    });
    assert.deepEqual(decideReminder({ ...base, now: madrid(7, 29) }), {
      fire: false,
      why: "night",
    });
    assert.equal(decideReminder({ ...base, now: madrid(7, 30) }).fire, true);
  });
});

// FORK 2026-12-13 (reminder interval): the gap comes from the area's everyMin.
describe("decideReminder with an interval", () => {
  it("15 min fires at 15, not at 14", () => {
    assert.deepEqual(decideReminder({ ...base, everyMin: 15, lastFiredAt: NOON - 14 * MIN }), {
      fire: false,
      why: "too-soon",
    });
    assert.equal(
      decideReminder({ ...base, everyMin: 15, lastFiredAt: NOON - 15 * MIN }).fire,
      true,
    );
  });
  it("4 h waits 4 h", () => {
    assert.equal(
      decideReminder({ ...base, everyMin: 240, lastFiredAt: NOON - 239 * MIN }).fire,
      false,
    );
    assert.equal(
      decideReminder({ ...base, everyMin: 240, lastFiredAt: NOON - 240 * MIN }).fire,
      true,
    );
  });
  it("a missing or bad interval reads as 60", () => {
    for (const everyMin of [undefined, 0, 7, "15", 60.5]) {
      assert.equal(decideReminder({ ...base, everyMin, lastFiredAt: NOON - 59 * MIN }).fire, false);
      assert.equal(decideReminder({ ...base, everyMin, lastFiredAt: NOON - 60 * MIN }).fire, true);
    }
  });
});

describe("reminderMessage", () => {
  const mdPath = "/home/someone/.openclaw/data/megachat-reminder.md";
  it("one step", () => {
    assert.equal(
      reminderMessage({
        due: [step(1, { quietMs: 40 * MIN, level: "amber" })],
        text: "Go.",
        mdPath,
      }),
      [
        "⟦AGENT:⏰ Reminder⟧ 1 dropped ask",
        `Prompt file: ${mdPath}`,
        "",
        "Go.",
        "",
        "Steps to look at (card · step · level · quiet):",
        "- t-card1 · s1 · amber · 40 min · look at thing 1",
      ].join("\n"),
    );
  });
  it("two steps", () => {
    assert.equal(
      reminderMessage({
        due: [step(1), step(2, { quietMs: 2 * H + 59 * MIN })],
        text: "Go.",
        mdPath,
      }),
      [
        "⟦AGENT:⏰ Reminder⟧ 2 dropped asks",
        `Prompt file: ${mdPath}`,
        "",
        "Go.",
        "",
        "Steps to look at (card · step · level · quiet):",
        "- t-card1 · s1 · red · 9 h · look at thing 1",
        "- t-card2 · s2 · red · 2 h · look at thing 2",
      ].join("\n"),
    );
  });
  it("fourteen steps: twelve lines, then the rest counted", () => {
    const due = Array.from({ length: 14 }, (_, i) => step(i + 1));
    const lines = reminderMessage({ due, text: "Go.", mdPath }).split("\n");
    assert.equal(lines[0], "⟦AGENT:⏰ Reminder⟧ 14 dropped asks");
    assert.equal(lines.filter((l) => l.startsWith("- t-card")).length, 12);
    assert.equal(lines.at(-2), "- t-card12 · s12 · red · 9 h · look at thing 12");
    assert.equal(lines.at(-1), "- and 2 more");
  });
});

describe("reminderMessage with the stuck sweep (FORK 2026-12-14)", () => {
  it("headline counts each kind; the sweep and its lines replace the dropped-only list", () => {
    const e = (card, step) => ({
      card,
      step,
      label: "x",
      ticket: "",
      proof: "p",
      waitsFor: "",
      quietMs: 2 * 3_600_000,
    });
    const groups = {
      check: [e("t-a", "s1")],
      stopped: [e("t-b", "s2")],
      overdue: [],
      backfill: [e("t-c", "s3")],
    };
    const m = reminderMessage({
      due: [],
      text: "Go.",
      mdPath: "/m.md",
      sweep: { area: "research", groups, cli: "/t.mjs" },
    });
    const lines = m.split("\n");
    assert.equal(lines[0], "⟦AGENT:⏰ Reminder⟧ stuck sweep: 1 to check, 1 dropped, 1 backfill");
    assert.equal(lines[1], "Prompt file: /m.md");
    assert.ok(m.includes("Stuck sweep for research"));
    assert.ok(lines.includes("- t-a · s1 · check · proof: p · x"));
    assert.ok(lines.includes("- t-c · s3 · backfill · parked by the 12-11 backfill · x"));
  });
  it("an empty sweep keeps the old message", () => {
    const groups = { check: [], stopped: [], overdue: [], backfill: [] };
    assert.ok(
      reminderMessage({
        due: [],
        text: "Go.",
        mdPath: "/m.md",
        sweep: { area: "a", groups, cli: "" },
      }).startsWith("⟦AGENT:⏰ Reminder⟧ 0 dropped asks"),
    );
  });
});

describe("dueSteps", () => {
  it("lists dropped steps of open cards, longest quiet first, labels on one short line", () => {
    const feed = {
      cards: [
        {
          id: "t-a",
          doneAt: null,
          dismissedAt: null,
          steps: [
            { id: "s1", label: "short", dropped: { level: "amber", quietMs: 40 * MIN } },
            { id: "s2", label: "fine", dropped: null },
            {
              id: "s3",
              label: `multi\nline ${"x".repeat(100)}`,
              dropped: { level: "red", quietMs: 3 * H },
            },
          ],
        },
        {
          id: "t-b",
          doneAt: 1,
          dismissedAt: null,
          steps: [{ id: "s1", dropped: { level: "red", quietMs: H } }],
        },
        {
          id: "t-c",
          doneAt: null,
          dismissedAt: 1,
          steps: [{ id: "s1", dropped: { level: "red", quietMs: H } }],
        },
      ],
    };
    const due = dueSteps(feed);
    assert.deepEqual(
      due.map((d) => `${d.card}/${d.step}/${d.level}`),
      ["t-a/s3/red", "t-a/s1/amber"],
    );
    assert.equal(due[0].label.length, 80);
    assert.ok(due[0].label.startsWith("multi line x"));
    assert.ok(!due[0].label.includes("\n"));
  });
});

describe("the prompt file", () => {
  it("is created with the default text and read fresh after an edit", () => {
    const desk = freshDesk("prompt");
    const { md } = reminderPaths(desk);
    assert.equal(md, path.join(path.dirname(desk), "megachat-reminder.md"));
    assert.equal(readReminderText(desk), DEFAULT_TEXT);
    assert.equal(fs.readFileSync(md, "utf8").trim(), DEFAULT_TEXT);
    fs.writeFileSync(md, "  Do the open asks first.  \n");
    assert.equal(readReminderText(desk), "Do the open asks first.");
    fs.writeFileSync(md, "   \n");
    assert.equal(readReminderText(desk), DEFAULT_TEXT);
    fs.writeFileSync(md, "y".repeat(5000));
    assert.equal(readReminderText(desk).length, 4000);
  });
});

describe("the state file", () => {
  it("defaults to on for tinkerclaw only, then keeps what is set", () => {
    const desk = freshDesk("state");
    const s0 = readReminderState(desk);
    assert.deepEqual(s0, { v: 1, areas: {}, fired: {} });
    assert.equal(isReminderOn(s0, "tinkerclaw"), true);
    assert.equal(isReminderOn(s0, "garden"), false);
    setReminderOn(desk, "tinkerclaw", false);
    setReminderOn(desk, "garden", true);
    markFired(desk, "garden", 1234);
    const s1 = readReminderState(desk);
    assert.equal(isReminderOn(s1, "tinkerclaw"), false);
    assert.equal(isReminderOn(s1, "garden"), true);
    assert.equal(s1.fired.garden, 1234);
    const onDisk = JSON.parse(fs.readFileSync(reminderPaths(desk).state, "utf8"));
    assert.deepEqual(onDisk, {
      v: 1,
      areas: { tinkerclaw: { on: false }, garden: { on: true } },
      fired: { garden: 1234 },
    });
  });
  it("keeps the interval per area beside the switch; an old file without everyMin reads as 60", () => {
    assert.deepEqual(REMINDER_EVERY_MIN, [15, 30, 60, 120, 240]);
    const desk = freshDesk("every");
    fs.mkdirSync(path.dirname(desk), { recursive: true });
    fs.writeFileSync(
      reminderPaths(desk).state,
      JSON.stringify({ v: 1, areas: { tinkerclaw: { on: true } }, fired: {} }),
    );
    const s0 = readReminderState(desk);
    assert.equal(reminderEveryMin(s0, "tinkerclaw"), 60);
    assert.equal(reminderEveryMin(s0, "garden"), 60);
    assert.equal(setReminderEvery(desk, "tinkerclaw", 15).ok, true);
    assert.equal(setReminderEvery(desk, "garden", 240).ok, true);
    setReminderOn(desk, "tinkerclaw", false);
    const s1 = readReminderState(desk);
    assert.equal(reminderEveryMin(s1, "tinkerclaw"), 15);
    assert.equal(isReminderOn(s1, "tinkerclaw"), false);
    assert.equal(reminderEveryMin(s1, "garden"), 240);
    assert.equal(isReminderOn(s1, "garden"), false, "an interval alone does not switch an area on");
    assert.deepEqual(JSON.parse(fs.readFileSync(reminderPaths(desk).state, "utf8")).areas, {
      tinkerclaw: { on: false, everyMin: 15 },
      garden: { everyMin: 240 },
    });
  });
  it("refuses an interval outside the list and drops one found in the file", () => {
    const desk = freshDesk("bad-every");
    for (const bad of [0, 10, 45, 61, "30", null, 1e9]) {
      assert.deepEqual(setReminderEvery(desk, "garden", bad), { ok: false, why: "bad-every" });
    }
    assert.equal(fs.existsSync(reminderPaths(desk).state), false);
    fs.mkdirSync(path.dirname(desk), { recursive: true });
    fs.writeFileSync(
      reminderPaths(desk).state,
      JSON.stringify({
        areas: { garden: { on: true, everyMin: 45 }, tinkerclaw: { everyMin: "x" } },
      }),
    );
    const s = readReminderState(desk);
    assert.deepEqual(s.areas, { garden: { on: true } });
    assert.equal(reminderEveryMin(s, "garden"), 60);
  });
  it("reads a corrupt file as no entries", () => {
    const desk = freshDesk("corrupt");
    fs.mkdirSync(path.dirname(desk), { recursive: true });
    fs.writeFileSync(reminderPaths(desk).state, "{nope");
    assert.deepEqual(readReminderState(desk), { v: 1, areas: {}, fired: {} });
  });
});

describe("tick", () => {
  const ROOT = "agent:main:tinker:root-tc";
  const OTHER_ROOT = "agent:main:tinker:root-garden";
  const TICKET = "agent:main:tinker:ticket-one";
  let desk;
  let sessionsFile;
  let sent;
  let clock;
  let loop;
  const writeSessions = (rootStatus) =>
    fs.writeFileSync(
      sessionsFile,
      JSON.stringify({
        [ROOT]: { status: rootStatus, updatedAt: NOON - H },
        [OTHER_ROOT]: { status: "idle", updatedAt: NOON - H },
        [TICKET]: { status: "idle", updatedAt: NOON - 3 * H },
      }),
    );

  before(() => {
    desk = freshDesk("tick");
    const home = path.dirname(path.dirname(desk));
    sessionsFile = path.join(home, "sessions.json");
    fs.mkdirSync(path.dirname(desk), { recursive: true });
    const book = {
      v: 1,
      on: true,
      areas: [
        { id: "tinkerclaw", name: "TinkerClaw" },
        { id: "garden", name: "Garden" },
        { id: "rootless", name: "No root" },
      ],
      roots: { tinkerclaw: "tinker:root-tc", garden: OTHER_ROOT },
    };
    fs.writeFileSync(desk, JSON.stringify({ choices: { "areas:book": JSON.stringify(book) } }));
    const dir = T.taskCardsDirFor(desk);
    for (const area of ["tinkerclaw", "garden", "rootless"]) {
      const c = T.addCard(dir, area, { title: "a task", by: ROOT }, NOON - 3 * H);
      assert.equal(c.ok, true);
      const s = T.addStep(
        dir,
        area,
        c.card.id,
        { label: "build the thing", ask: "please build", ticket: { key: TICKET, title: "t" } },
        NOON - 3 * H,
      );
      assert.equal(s.ok, true);
    }
    writeSessions("idle");
    sent = [];
    clock = NOON;
    loop = startReminderLoop({
      callGateway: async (req) => {
        sent.push(req);
        return { ok: true };
      },
      liveness: createLiveness({ sessionsFile, longjobRoot: path.join(home, "no-jobs") }),
      deskFile: desk,
      timeZone: TZ,
      now: () => clock,
      firstMs: 3_600_000,
    });
  });
  after(() => loop.stop());

  it("fires once for a due idle area that is on, and not for an area that is off", async () => {
    const out = await loop.tick();
    // FORK 2026-12-13 (one Auto-remind): the first pass pins each root's entry from the old switch.
    assert.deepEqual(JSON.parse(fs.readFileSync(autoRemindFile(desk), "utf8")).chats, {
      [ROOT]: true,
      [OTHER_ROOT]: false,
    });
    assert.deepEqual(out, [
      { area: "tinkerclaw", fire: true, steps: 1 },
      { area: "garden", fire: false, why: "off" },
    ]);
    assert.equal(sent.length, 1);
    const [req] = sent;
    assert.equal(req.method, "sessions.send");
    assert.equal(req.timeoutMs, 60_000);
    assert.equal(req.params.key, ROOT);
    assert.equal(req.params.fromSessionKey, ROOT);
    assert.equal(req.params.idempotencyKey, `reminder-tinkerclaw-${NOON}`);
    // FORK 2026-12-14 (stuck guard): every fire is a stuck sweep.
    assert.ok(
      req.params.message.startsWith(
        "⟦AGENT:⏰ Reminder⟧ stuck sweep: 0 to check, 1 dropped, 0 backfill\n",
      ),
    );
    assert.ok(req.params.message.includes(`Prompt file: ${reminderPaths(desk).md}\n`));
    assert.ok(req.params.message.includes("Stuck sweep for tinkerclaw"));
    assert.ok(req.params.message.includes(" · s1 · stopped · quiet 3 h · build the thing"));
    assert.equal(readReminderState(desk).fired.tinkerclaw, NOON);
  });

  it("does not fire again within 60 min", async () => {
    clock = NOON + 59 * MIN;
    const out = await loop.tick();
    assert.deepEqual(out[0], { area: "tinkerclaw", fire: false, why: "too-soon" });
    assert.equal(sent.length, 1);
  });

  it("does not fire while the root runs a turn", async () => {
    writeSessions("running");
    clock = NOON + 61 * MIN;
    const out = await loop.tick();
    assert.deepEqual(out[0], { area: "tinkerclaw", fire: false, why: "busy" });
    assert.equal(sent.length, 1);
  });

  it("does not fire when switched off; another area fires once switched on", async () => {
    writeSessions("idle");
    // FORK 2026-12-13 (one Auto-remind): the old field no longer turns a pinned area; the root's entry does.
    setReminderOn(desk, "garden", true);
    assert.equal(
      autoRemindOn(readAutoRemind(desk), readReminderState(desk), "garden", OTHER_ROOT),
      false,
    );
    setAutoRemind(desk, ROOT, false);
    setAutoRemind(desk, OTHER_ROOT, true);
    clock = NOON + 2 * H;
    const out = await loop.tick();
    assert.deepEqual(out, [
      { area: "tinkerclaw", fire: false, why: "off" },
      { area: "garden", fire: true, steps: 1 },
    ]);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].params.key, OTHER_ROOT);
  });

  // FORK 2026-12-13 (reminder interval): the loop passes the area's everyMin to the fire rule.
  it("fires again after the area's 15 min, not at 14", async () => {
    setReminderEvery(desk, "garden", 15);
    clock = NOON + 2 * H + 14 * MIN;
    assert.deepEqual((await loop.tick())[1], { area: "garden", fire: false, why: "too-soon" });
    assert.equal(sent.length, 2);
    clock = NOON + 2 * H + 15 * MIN;
    assert.deepEqual((await loop.tick())[1], { area: "garden", fire: true, steps: 1 });
    assert.equal(sent.length, 3);
  });
});

// FORK 2026-12-13 (one Auto-remind: recall and the reminder are one switch): an area's on/off is its root's entry in total-recall's
// switch file, which memory recall reads for the same chat.
describe("one Auto-remind", () => {
  const ROOT = "agent:main:tinker:root-one";
  let desk;
  before(() => {
    desk = freshDesk("one-switch");
    fs.mkdirSync(path.dirname(desk), { recursive: true });
    const book = {
      v: 1,
      on: true,
      areas: [{ id: "garden", name: "Garden" }],
      roots: { garden: ROOT },
    };
    fs.writeFileSync(desk, JSON.stringify({ choices: { "areas:book": JSON.stringify(book) } }));
  });

  it("lives beside the desk file, under total-recall's name", () => {
    assert.equal(autoRemindFile(desk), path.join(path.dirname(desk), "recall-switch.json"));
    assert.equal(rootKeyOf(desk, "garden"), ROOT);
    assert.equal(rootKeyOf(desk, "nowhere"), "");
  });

  it("falls back to the old switch until pinned, then reads only the root's entry", () => {
    setReminderOn(desk, "garden", true);
    const state = readReminderState(desk);
    assert.equal(autoRemindOn(readAutoRemind(desk), state, "garden", ROOT), true);
    assert.equal(pinAutoRemind(desk, [{ id: "garden", rootKey: ROOT }]), 1);
    assert.equal(pinAutoRemind(desk, [{ id: "garden", rootKey: ROOT }]), 0);
    setReminderOn(desk, "garden", false);
    assert.equal(autoRemindOn(readAutoRemind(desk), readReminderState(desk), "garden", ROOT), true);
    setAutoRemind(desk, ROOT, false);
    assert.equal(
      autoRemindOn(readAutoRemind(desk), readReminderState(desk), "garden", ROOT),
      false,
    );
  });

  it("keeps every other field of the file, and global off is off", () => {
    fs.writeFileSync(
      autoRemindFile(desk),
      JSON.stringify({ global: false, chats: { "agent:main:x": false, [ROOT]: true }, note: 1 }),
    );
    assert.equal(
      autoRemindOn(readAutoRemind(desk), readReminderState(desk), "garden", ROOT),
      false,
    );
    setAutoRemind(desk, "agent:main:y", true);
    const doc = JSON.parse(fs.readFileSync(autoRemindFile(desk), "utf8"));
    assert.deepEqual(doc, {
      global: false,
      chats: { "agent:main:x": false, [ROOT]: true, "agent:main:y": true },
      note: 1,
    });
  });
});

// FORK 2026-12-13 (standing jobs): an area's own job rides its Auto-remind: same switch, same interval, no step needed.
describe("standing jobs", () => {
  const mdPath = "/home/someone/.openclaw/data/megachat-reminder.md";
  const job = {
    text: "Sweep the tickets.\nNO_REPLY when nothing changed.",
    path: "/x/megachat-reminder.d/garden.md",
  };

  it("the fire rule: a job fires with nothing due; without one nothing-due still holds", () => {
    assert.deepEqual(decideReminder({ ...base, due: [], standing: true }), { fire: true });
    assert.deepEqual(decideReminder({ ...base, due: [], standing: false }), {
      fire: false,
      why: "nothing-due",
    });
    assert.deepEqual(decideReminder({ ...base, due: [], standing: true, on: false }), {
      fire: false,
      why: "off",
    });
    assert.deepEqual(decideReminder({ ...base, due: [], standing: true, rootBusy: true }), {
      fire: false,
      why: "busy",
    });
    assert.deepEqual(decideReminder({ ...base, due: [], standing: true, now: madrid(3, 0) }), {
      fire: false,
      why: "night",
    });
  });

  it("the message: job alone, job with steps, a metered pin named in the headline", () => {
    assert.equal(
      reminderMessage({ due: [], text: "Go.", mdPath, job }),
      ["⟦AGENT:⏰ Reminder⟧ standing job", `Prompt file: ${job.path}`, "", job.text].join("\n"),
    );
    assert.equal(
      reminderMessage({ due: [step(1)], text: "Go.", mdPath, job, metered: "deepinfra/Qwen/Q" }),
      [
        "⟦AGENT:⏰ Reminder⟧ standing job · 1 dropped ask · pinned to deepinfra/Qwen/Q, pay-per-token",
        `Prompt file: ${job.path}`,
        `Reminder text file: ${mdPath}`,
        "",
        job.text,
        "",
        "Go.",
        "",
        "Steps to look at (card · step · level · quiet):",
        "- t-card1 · s1 · red · 9 h · look at thing 1",
      ].join("\n"),
    );
  });

  it("the file: beside the desk, read fresh, missing or empty = no job, never created", () => {
    const desk = freshDesk("standing-file");
    const file = standingJobFile(desk, "garden");
    assert.equal(file, path.join(path.dirname(desk), "megachat-reminder.d", "garden.md"));
    assert.equal(readStandingJob(desk, "garden"), null);
    assert.equal(fs.existsSync(file), false);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "  \n");
    assert.equal(readStandingJob(desk, "garden"), null);
    fs.writeFileSync(file, "\nDo the hourly sweep.\n");
    assert.deepEqual(readStandingJob(desk, "garden"), { text: "Do the hourly sweep.", path: file });
    assert.equal(readStandingJob(desk, "../garden"), null);
  });

  it("the metered rule", () => {
    assert.equal(isPayPerTokenId("deepinfra/Qwen/Qwen3.8-2.4T-A95B"), true);
    assert.equal(isPayPerTokenId("moonshot/kimi-k3"), true);
    assert.equal(isPayPerTokenId("claude-code/claude-opus-5-5"), false);
    assert.equal(isPayPerTokenId(""), false);
  });

  describe("tick", () => {
    const ROOT = "agent:main:tinker:root-job";
    const QUIET_ROOT = "agent:main:tinker:root-quiet";
    let desk;
    let sessionsFile;
    let sent;
    let clock;
    let loop;
    before(() => {
      desk = freshDesk("standing-tick");
      const home = path.dirname(path.dirname(desk));
      sessionsFile = path.join(home, "sessions.json");
      fs.mkdirSync(path.dirname(desk), { recursive: true });
      const book = {
        v: 1,
        on: true,
        areas: [
          { id: "garden", name: "Garden" },
          { id: "quiet", name: "Quiet" },
        ],
        roots: { garden: ROOT, quiet: QUIET_ROOT },
      };
      fs.writeFileSync(desk, JSON.stringify({ choices: { "areas:book": JSON.stringify(book) } }));
      fs.writeFileSync(
        sessionsFile,
        JSON.stringify({
          [ROOT]: {
            status: "idle",
            updatedAt: NOON - H,
            providerOverride: "deepinfra",
            modelOverride: "Qwen/Qwen3.8-2.4T-A95B",
          },
          [QUIET_ROOT]: { status: "idle", updatedAt: NOON - H },
        }),
      );
      for (const a of ["garden", "quiet"]) {
        fs.mkdirSync(path.dirname(standingJobFile(desk, a)), { recursive: true });
        fs.writeFileSync(standingJobFile(desk, a), `The ${a} hourly job.\n`);
      }
      setAutoRemind(desk, ROOT, true);
      setAutoRemind(desk, QUIET_ROOT, false);
      sent = [];
      clock = NOON;
      loop = startReminderLoop({
        callGateway: async (req) => {
          sent.push(req);
          return { ok: true };
        },
        liveness: createLiveness({ sessionsFile, longjobRoot: path.join(home, "no-jobs") }),
        deskFile: desk,
        timeZone: TZ,
        now: () => clock,
        firstMs: 3_600_000,
      });
    });
    after(() => loop.stop());

    it("fires the job of an area that is on with no step due; an area that is off stays quiet", async () => {
      const out = await loop.tick();
      assert.deepEqual(out, [
        { area: "garden", fire: true, steps: 0, job: true },
        { area: "quiet", fire: false, why: "off" },
      ]);
      assert.equal(sent.length, 1);
      const msg = sent[0].params.message;
      assert.equal(sent[0].params.key, ROOT);
      assert.ok(
        msg.startsWith(
          "⟦AGENT:⏰ Reminder⟧ standing job · pinned to deepinfra/Qwen/Qwen3.8-2.4T-A95B, pay-per-token\n",
        ),
      );
      assert.ok(msg.includes(`Prompt file: ${standingJobFile(desk, "garden")}\n`));
      assert.ok(msg.endsWith("\n\nThe garden hourly job."));
    });

    it("waits the area's interval, then fires again; a deleted job stops it", async () => {
      clock = NOON + 59 * MIN;
      assert.deepEqual((await loop.tick())[0], { area: "garden", fire: false, why: "too-soon" });
      clock = NOON + 60 * MIN;
      assert.equal((await loop.tick())[0].fire, true);
      fs.rmSync(standingJobFile(desk, "garden"));
      clock = NOON + 121 * MIN;
      assert.deepEqual((await loop.tick())[0], { area: "garden", fire: false, why: "nothing-due" });
      assert.equal(sent.length, 2);
    });
  });
});
