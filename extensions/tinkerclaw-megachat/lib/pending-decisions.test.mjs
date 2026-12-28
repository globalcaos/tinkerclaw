// node --test extensions/tinkerclaw-megachat/lib/pending-decisions.test.mjs
// The store of decisions waiting for the owner (one file per area), its limits and its lock, and the page
// server's part of it (createPendingApi) on a bare http server against a temp directory.
/* oxlint-disable typescript/no-floating-promises -- node:test's describe() and it() return promises the runner awaits itself. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AGAIN_MAX,
  DISMISSED_SHOW_MS,
  HIDDEN_LIMITS,
  LIMITS,
  READ_LIMITS,
  addItem,
  answerItem,
  createPendingApi,
  dismissItem,
  dropItem,
  hiddenGuards,
  hideGuard,
  recentlyDismissed,
  restoreItem,
  showGuard,
  FROM_MARK,
  fromKeyOf,
  wakesOf,
  isCommandShaped,
  openItems,
  parseOptionLine,
  pendingDirFor,
  readArea,
  MARK_TEXT_MAX,
  oneLine,
  readMarkInfo,
  readMarks,
  readReceipts,
  RECEIPT_LIMITS,
  reopenItem,
  reportKeyOf,
  reportsOf,
  setRead,
  setReceipt,
  takeSweepMark,
  TASK_MARK,
} from "./pending-decisions.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse("2026-12-06T12:00:00Z");
const DAY = 86_400_000;
const TICKET = "agent:main:tinker:parts";
const ROOT = "agent:main:tinker:root1";

let tmp;
let dir;
let n = 0;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pending-decisions-"));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  dir = path.join(tmp, `w${++n}`, "pending-decisions");
});

const input = (over = {}) => ({
  area: "area-one",
  ticket: TICKET,
  title: "The parts list",
  why: "The list has two suppliers. One is cheaper, the other ships this week.",
  options: [
    { label: "Order now", text: "Order the parts from the faster supplier now." },
    { label: "Wait", text: "Wait a week for the cheaper supplier." },
  ],
  recommended: 0,
  before: null,
  by: TICKET,
  ...over,
});
const fileOf = (area = "area-one") => path.join(dir, `${area}.json`);
const onDisk = (area = "area-one") => JSON.parse(fs.readFileSync(fileOf(area), "utf8"));

describe("pendingDirFor", () => {
  it("is the folder beside the desk file", () => {
    assert.equal(
      pendingDirFor("/h/.openclaw/data/seats/s1/tinker-ui-state.json"),
      "/h/.openclaw/data/seats/s1/pending-decisions",
    );
  });
});

describe("addItem: the limits", () => {
  const cases = [
    ["an empty title", { title: "  " }, /title is empty/],
    ["a title of 81", { title: "t".repeat(81) }, /title is 81 characters, 80 at most/],
    ["an empty why", { why: "" }, /why is empty/],
    ["a why of 601", { why: "w".repeat(601) }, /why is 601 characters, 600 at most/],
    ["one option", { options: [{ label: "A", text: "A" }] }, /1 options: give 2 to 4/],
    [
      "five options",
      { options: ["A", "B", "C", "D", "E"].map((l) => ({ label: l, text: l })) },
      /5 options: give 2 to 4/,
    ],
    [
      "a label of 41",
      {
        options: [
          { label: "l".repeat(41), text: "x" },
          { label: "B", text: "B" },
        ],
      },
      /option 1: its label is 41 characters, 40 at most/,
    ],
    [
      "a text of 301",
      {
        options: [
          { label: "A", text: "A" },
          { label: "B", text: "b".repeat(301) },
        ],
      },
      /option 2: its text is 301 characters, 300 at most/,
    ],
    [
      "an empty option",
      {
        options: [
          { label: "A", text: "A" },
          { label: "", text: "" },
        ],
      },
      /option 2 is empty/,
    ],
    ["a recommended index out of range", { recommended: 2 }, /recommended option 2/],
    ["a before in the past", { before: "2026-12-06T11:59:00Z" }, /in the past/],
    ["a before that is no time", { before: "soon" }, /is not a time/],
    ["an area id that is no slug", { area: "../etc" }, /is not a slug/],
    ["no ticket", { ticket: "" }, /ticket key is missing/],
  ];
  for (const [name, over, why] of cases) {
    it(`refuses ${name} and writes nothing`, () => {
      const r = addItem(dir, input(over), NOW);
      assert.equal(r.ok, false);
      assert.match(r.why, why);
      assert.equal(fs.existsSync(dir), false);
    });
  }

  it("refuses a command-shaped option, naming which one and why", () => {
    const r = addItem(
      dir,
      input({
        options: [
          { label: "Go", text: "Go ahead" },
          { label: "Release", text: "allow JEV-AB12CD" },
        ],
      }),
      NOW,
    );
    assert.equal(r.ok, false);
    assert.match(r.why, /^option 2: its text "allow JEV-AB12CD" is a command/);
  });

  it("refuses a title that holds a command: Discuss types the title into his prompt", () => {
    for (const title of ["The plan /elevated full", "!ls of the folder", "allow JEV-AB12CD"]) {
      const r = addItem(dir, input({ title }), NOW);
      assert.equal(r.ok, false, title);
      assert.match(r.why, /^the title .* holds a command/);
    }
    assert.equal(addItem(dir, input({ title: "Blue and/or green paint" }), NOW).ok, true);
  });

  it("files a good item with every field of the contract", () => {
    const r = addItem(dir, input({ before: "2026-12-09T15:00:00Z" }), NOW);
    assert.equal(r.ok, true);
    assert.equal(r.replaced, false);
    assert.match(r.item.id, /^n-[0-9a-z]+$/);
    assert.ok(r.item.id.startsWith(`n-${NOW.toString(36)}`));
    assert.equal(r.item.id.length, `n-${NOW.toString(36)}`.length + 4);
    assert.deepEqual(onDisk(), {
      v: 1,
      items: [
        {
          id: r.item.id,
          area: "area-one",
          ticket: TICKET,
          title: "The parts list",
          why: "The list has two suppliers. One is cheaper, the other ships this week.",
          options: input().options,
          recommended: 0,
          before: "2026-12-09T15:00:00.000Z",
          by: TICKET,
          at: "2026-12-06T12:00:00.000Z",
          state: "open",
        },
      ],
    });
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => !f.endsWith(".json")),
      [],
      "no temp or lock file left",
    );
  });

  it("takes the limits at their edge", () => {
    const r = addItem(
      dir,
      input({
        title: "t".repeat(LIMITS.title),
        why: "w".repeat(LIMITS.why),
        options: ["A", "B", "C", "D"].map((l) => ({
          label: l.repeat(LIMITS.label),
          text: l.repeat(LIMITS.text),
        })),
        recommended: null,
      }),
      NOW,
    );
    assert.equal(r.ok, true);
  });
});

describe("addItem: kept current by replacing in place", () => {
  it("replaces an open item of the same ticket and title (trimmed, any case): same id, new at", () => {
    const a = addItem(dir, input(), NOW);
    addItem(dir, input({ ticket: "agent:main:tinker:other", by: ROOT }), NOW);
    const b = addItem(
      dir,
      input({
        title: "  the PARTS list ",
        options: [
          { label: "Order", text: "Order now" },
          { label: "Drop", text: "Drop the order" },
          { label: "Ask", text: "Ask for a third quote" },
        ],
      }),
      NOW + 60_000,
    );
    assert.equal(b.ok, true);
    assert.equal(b.replaced, true);
    assert.equal(b.item.id, a.item.id);
    const items = onDisk().items;
    assert.equal(items.length, 2);
    assert.equal(items[0].id, a.item.id, "in place, not moved to the end");
    assert.equal(items[0].at, "2026-12-06T12:01:00.000Z");
    assert.equal(items[0].options.length, 3);
    assert.equal(items[0].title, "the PARTS list");
  });

  it("files a new item when the old one was answered", () => {
    const a = addItem(dir, input(), NOW);
    answerItem(dir, "area-one", a.item.id, 0, NOW + 1000);
    const b = addItem(dir, input(), NOW + 2000);
    assert.equal(b.replaced, false);
    assert.notEqual(b.item.id, a.item.id);
  });
});

describe("addItem: at most 30 open items per area", () => {
  it("refuses the 31st, still replaces one, and takes a new one after a drop", () => {
    const ids = [];
    for (let i = 0; i < 30; i++) {
      const r = addItem(dir, input({ title: `Item ${i}` }), NOW + i);
      assert.equal(r.ok, true, r.why);
      ids.push(r.item.id);
    }
    const over = addItem(dir, input({ title: "One more" }), NOW + 100);
    assert.equal(over.ok, false);
    assert.match(over.why, /already holds 30 open items, 30 at most/);
    assert.equal(addItem(dir, input({ title: "item 3" }), NOW + 101).replaced, true);
    assert.equal(
      addItem(dir, input({ title: "Other area", area: "area-two" }), NOW + 102).ok,
      true,
      "the cap is per area",
    );
    assert.equal(dropItem(dir, "area-one", ids[0], ROOT, "", NOW + 103).ok, true);
    assert.equal(addItem(dir, input({ title: "One more" }), NOW + 104).ok, true);
  });
});

describe("answerItem and dropItem", () => {
  it("answers once with the option's text; a second answer is not-open", () => {
    const a = addItem(dir, input(), NOW);
    const r = answerItem(dir, "area-one", a.item.id, 1, NOW + 5000);
    assert.equal(r.ok, true);
    assert.equal(r.item.state, "answered");
    assert.deepEqual(r.item.answer, {
      option: 1,
      text: "Wait a week for the cheaper supplier.",
      at: "2026-12-06T12:00:05.000Z",
    });
    assert.deepEqual(answerItem(dir, "area-one", a.item.id, 0, NOW + 6000), {
      ok: false,
      why: "not-open",
    });
    assert.deepEqual(dropItem(dir, "area-one", a.item.id, ROOT, "", NOW + 6000), {
      ok: false,
      why: "not-open",
    });
  });

  it("says no-such and bad-option, and changes nothing", () => {
    const a = addItem(dir, input(), NOW);
    const before = fs.readFileSync(fileOf(), "utf8");
    assert.deepEqual(answerItem(dir, "area-one", "n-nothere", 0, NOW), {
      ok: false,
      why: "no-such",
    });
    assert.deepEqual(answerItem(dir, "area-two", a.item.id, 0, NOW), { ok: false, why: "no-such" });
    for (const bad of [2, -1, 0.5, "0", null]) {
      assert.deepEqual(answerItem(dir, "area-one", a.item.id, bad, NOW), {
        ok: false,
        why: "bad-option",
      });
    }
    assert.equal(fs.readFileSync(fileOf(), "utf8"), before);
    assert.deepEqual(answerItem(dir, "../x", a.item.id, 0, NOW), { ok: false, why: "bad-area" });
  });

  it("drops with who and why; an empty why is left out", () => {
    const a = addItem(dir, input(), NOW);
    const b = addItem(dir, input({ title: "Second" }), NOW);
    const r = dropItem(dir, "area-one", a.item.id, ROOT, "  settled in the chat ", NOW + 1000);
    assert.equal(r.item.state, "dropped");
    assert.deepEqual(r.item.dropped, {
      at: "2026-12-06T12:00:01.000Z",
      by: ROOT,
      why: "settled in the chat",
    });
    assert.deepEqual(dropItem(dir, "area-one", b.item.id, ROOT, "", NOW).item.dropped, {
      at: "2026-12-06T12:00:00.000Z",
      by: ROOT,
    });
    assert.deepEqual(dropItem(dir, "area-one", "n-nothere", ROOT, "", NOW), {
      ok: false,
      why: "no-such",
    });
    assert.deepEqual(openItems(dir), { "area-one": [] });
  });
});

// FORK 2026-12-08 (needs undo): his reply from a Discuss draft answers an item; his Undo reopens what he answered.
describe("answer by Discuss, reopenItem, and the conditional restore", () => {
  it("a Discuss answer records no option; reopen needs the answer's own time and counts the round", () => {
    const a = addItem(dir, input(), NOW);
    const r = answerItem(dir, "area-one", a.item.id, "discuss", NOW + 1000);
    assert.deepEqual(r.item.answer, { discuss: true, at: "2026-12-06T12:00:01.000Z" });
    assert.deepEqual(reopenItem(dir, "area-one", a.item.id, "2026-12-06T12:00:09.000Z", NOW), {
      ok: false,
      why: "stale",
    });
    assert.deepEqual(reopenItem(dir, "area-one", a.item.id, undefined, NOW), {
      ok: false,
      why: "stale",
    });
    const back = reopenItem(dir, "area-one", a.item.id, r.item.answer.at, NOW + 2000);
    assert.deepEqual(
      answerItem(dir, "area-one", a.item.id, "discuss", NOW + 2500, {
        at: a.item.at,
        round: 0,
      }),
      { ok: false, why: "stale" },
    );
    assert.equal(back.ok, true);
    assert.equal(back.item.state, "open");
    assert.equal(back.item.round, 1);
    assert.equal("answer" in back.item, false);
    assert.equal(back.item.at, a.item.at, "its filing time is kept");
    assert.deepEqual(reopenItem(dir, "area-one", a.item.id, r.item.answer.at, NOW), {
      ok: false,
      why: "not-answered",
    });
    const again = answerItem(dir, "area-one", a.item.id, 1, NOW + 3000);
    assert.equal(again.item.round, 1, "the round stays with the item");
    assert.equal(reopenItem(dir, "area-one", a.item.id, again.item.answer.at, NOW).item.round, 2);
    assert.deepEqual(reopenItem(dir, "area-one", "n-nothere", "x", NOW), {
      ok: false,
      why: "no-such",
    });
  });

  it("refuses to reopen over a newer item the ticket filed with the same title", () => {
    const a = addItem(dir, input(), NOW);
    const r = answerItem(dir, "area-one", a.item.id, 0, NOW + 1000);
    const fresh = addItem(dir, input({ why: "Asked again." }), NOW + 2000);
    assert.notEqual(fresh.item.id, a.item.id);
    const before = fs.readFileSync(fileOf(), "utf8");
    assert.deepEqual(reopenItem(dir, "area-one", a.item.id, r.item.answer.at, NOW + 3000), {
      ok: false,
      why: "replaced",
    });
    assert.equal(fs.readFileSync(fileOf(), "utf8"), before);
  });

  it("restore with `at` undoes only that dismissal", () => {
    const a = addItem(dir, input(), NOW);
    const d = dismissItem(dir, "area-one", a.item.id, NOW + 1000);
    assert.deepEqual(restoreItem(dir, "area-one", a.item.id, NOW, "2026-12-06T12:00:07.000Z"), {
      ok: false,
      why: "stale",
    });
    assert.equal(restoreItem(dir, "area-one", a.item.id, NOW, d.item.dismissed.at).ok, true);
  });
});

describe("pruning", () => {
  it("removes answered and dropped items older than 14 days at the next write, keeps the rest", () => {
    const old = addItem(dir, input({ title: "Old answered" }), NOW - 20 * DAY);
    answerItem(dir, "area-one", old.item.id, 0, NOW - 15 * DAY);
    const dropped = addItem(dir, input({ title: "Old dropped" }), NOW - 20 * DAY);
    dropItem(dir, "area-one", dropped.item.id, ROOT, "", NOW - 15 * DAY);
    const recent = addItem(dir, input({ title: "Recent answered" }), NOW - 20 * DAY);
    answerItem(dir, "area-one", recent.item.id, 0, NOW - 13 * DAY);
    const openOld = addItem(dir, input({ title: "Open and old" }), NOW - 40 * DAY);
    assert.equal(onDisk().items.length, 4, "nothing pruned yet");
    addItem(dir, input({ title: "Today" }), NOW);
    assert.deepEqual(
      onDisk().items.map((i) => i.title),
      ["Recent answered", "Open and old", "Today"],
    );
    assert.ok(openOld.ok);
  });
});

describe("the sort order", () => {
  it("puts items with a before first, soonest first, then the oldest filed first", () => {
    addItem(dir, input({ title: "Filed second" }), NOW - 2000);
    addItem(dir, input({ title: "Late deadline", before: "2026-12-20T10:00:00Z" }), NOW);
    addItem(dir, input({ title: "Filed first" }), NOW - 3000);
    addItem(dir, input({ title: "Soon deadline", before: "2026-12-07T10:00:00Z" }), NOW - 1000);
    addItem(dir, input({ title: "Answered" }), NOW - 5000);
    const answered = readArea(dir, "area-one").items.find((i) => i.title === "Answered");
    answerItem(dir, "area-one", answered.id, 0, NOW);
    addItem(dir, input({ area: "area-two", title: "Elsewhere" }), NOW);
    const got = openItems(dir);
    assert.deepEqual(Object.keys(got), ["area-one", "area-two"]);
    assert.deepEqual(
      got["area-one"].map((i) => i.title),
      ["Soon deadline", "Late deadline", "Filed first", "Filed second"],
    );
  });
});

describe("reading what is not a good file", () => {
  it("reads a missing file, a missing folder and an id that is no slug as empty", () => {
    assert.deepEqual(readArea(dir, "area-one"), { v: 1, items: [] });
    assert.deepEqual(readArea(dir, "../../etc/passwd"), { v: 1, items: [] });
    assert.deepEqual(openItems(dir), {});
  });

  it("reads a malformed file as empty, keeps a .bad copy before the first write over it", () => {
    fs.mkdirSync(dir, { recursive: true });
    for (const [area, text] of [
      ["area-one", "{not json"],
      ["area-two", JSON.stringify({ v: 2, items: [] })],
      ["area-three", JSON.stringify([1, 2])],
    ]) {
      fs.writeFileSync(fileOf(area), text);
      assert.deepEqual(readArea(dir, area), { v: 1, items: [] });
    }
    assert.deepEqual(openItems(dir), { "area-one": [], "area-three": [], "area-two": [] });
    const r = addItem(dir, input(), NOW);
    assert.equal(r.ok, true);
    assert.equal(fs.readFileSync(fileOf() + `.bad-${NOW}`, "utf8"), "{not json");
    assert.equal(onDisk().items.length, 1);
    addItem(dir, input({ title: "Second" }), NOW + 1);
    assert.equal(
      fs.readdirSync(dir).filter((f) => f.includes(".bad-")).length,
      1,
      "a good file gets no second copy",
    );
    assert.deepEqual(Object.keys(openItems(dir)).toSorted(), [
      "area-one",
      "area-three",
      "area-two",
    ]);
  });
});

describe("takeSweepMark", () => {
  it("gives each root its previous sweep, and never touches an area whose id is sweeps", () => {
    const r = addItem(dir, input({ area: "sweeps" }), NOW);
    assert.equal(r.ok, true);
    assert.deepEqual(takeSweepMark(dir, ROOT, NOW), { previous: null });
    assert.deepEqual(takeSweepMark(dir, ROOT, NOW + 1000), { previous: NOW });
    assert.deepEqual(takeSweepMark(dir, "agent:main:tinker:root2", NOW + 2000), { previous: null });
    assert.deepEqual(
      readArea(dir, "sweeps").items.map((i) => i.id),
      [r.item.id],
    );
    assert.deepEqual(Object.keys(openItems(dir)), ["sweeps"]);
  });
});

// FORK 2026-12-06 (report acts): the owner's Read marks on the butler's answers.
describe("the Read marks", () => {
  const S1 = "agent:main:tinker:mega-one";
  const S2 = "agent:main:tinker:mega-two";
  const readFile = () => path.join(dir, "_read.json");
  const readDisk = () => JSON.parse(fs.readFileSync(readFile(), "utf8"));

  it("adds, removes, and is idempotent both ways", () => {
    assert.deepEqual(readMarks(dir), {});
    assert.deepEqual(setRead(dir, S1, "run-1:0", true, NOW), { ok: true, changed: true });
    assert.deepEqual(setRead(dir, S1, "run-1:0", true, NOW + 5), { ok: true, changed: false });
    assert.deepEqual(
      readDisk(),
      { v: 1, read: { [S1]: { "run-1:0": { at: NOW, by: "owner" } } } },
      "the first time stays",
    );
    assert.deepEqual(setRead(dir, S1, "run-2:3", true, NOW + 10), { ok: true, changed: true });
    assert.deepEqual(setRead(dir, S2, "run-9:1", true, NOW + 20), { ok: true, changed: true });
    assert.deepEqual(readMarks(dir), { [S1]: ["run-1:0", "run-2:3"], [S2]: ["run-9:1"] });
    assert.deepEqual(setRead(dir, S1, "run-1:0", false, NOW + 30), { ok: true, changed: true });
    assert.deepEqual(setRead(dir, S1, "run-1:0", false, NOW + 40), { ok: true, changed: false });
    assert.deepEqual(setRead(dir, S2, "run-9:1", false, NOW + 50), { ok: true, changed: true });
    assert.deepEqual(readMarks(dir), { [S1]: ["run-2:3"] }, "a session with no mark left goes");
    assert.deepEqual(readDisk(), {
      v: 1,
      read: { [S1]: { "run-2:3": { at: NOW + 10, by: "owner" } } },
    });
    assert.deepEqual(
      fs.readdirSync(dir),
      ["_read.json"],
      "no temp file or lock is left, and no area file is made",
    );
    assert.deepEqual(openItems(dir), {}, "_read.json is never read as an area");
  });

  it("keeps at most 400 marks per session, the oldest going first", () => {
    for (let i = 0; i < READ_LIMITS.perSession; i++) {
      assert.equal(setRead(dir, S1, `m-${i}`, true, NOW + i).changed, true);
    }
    setRead(dir, S2, "other", true, NOW);
    assert.equal(readMarks(dir)[S1].length, 400);
    assert.deepEqual(setRead(dir, S1, "m-new", true, NOW + 1000), { ok: true, changed: true });
    const keys = readMarks(dir)[S1];
    assert.equal(keys.length, 400);
    assert.equal(keys[0], "m-1", "m-0 was the oldest");
    assert.equal(keys.at(-1), "m-new");
    assert.deepEqual(readMarks(dir)[S2], ["other"], "the cap is per session");
    // a mark whose time is older than every other (a clock set back) still stays
    setRead(dir, S1, "m-past", true, NOW - DAY);
    assert.ok(readMarks(dir)[S1].includes("m-past"));
    assert.equal(readMarks(dir)[S1].length, 400);
  });

  it("drops the marks older than 90 days at each write, and only then", () => {
    setRead(dir, S1, "old", true, NOW - 91 * DAY);
    setRead(dir, S2, "old-too", true, NOW - 91 * DAY);
    setRead(dir, S1, "young", true, NOW - 89 * DAY);
    assert.deepEqual(readMarks(dir), { [S1]: ["old", "young"], [S2]: ["old-too"] });
    // a write that changes nothing still prunes
    assert.deepEqual(setRead(dir, S1, "young", true, NOW), { ok: true, changed: false });
    assert.deepEqual(readMarks(dir), { [S1]: ["young"] });
  });

  it("refuses a bad session, message key or read flag before any file is made", () => {
    const refused = [
      [["", "k", true], "bad-session"],
      [["   ", "k", true], "bad-session"],
      [["x".repeat(301), "k", true], "bad-session"],
      [[42, "k", true], "bad-session"],
      [[S1, "", true], "bad-key"],
      [[S1, "a/b", true], "bad-key"],
      [[S1, "a b", true], "bad-key"],
      [[S1, "../x", true], "bad-key"],
      [[S1, "k".repeat(97), true], "bad-key"],
      [[S1, 7, true], "bad-key"],
      [[S1, "k", "yes"], "bad-read"],
      [[S1, "k", 1], "bad-read"],
    ];
    for (const [[session, key, read], why] of refused) {
      assert.deepEqual(setRead(dir, session, key, read, NOW), { ok: false, why }, String(key));
    }
    assert.equal(fs.existsSync(dir), false);
    // the edges are taken
    assert.equal(setRead(dir, "x".repeat(300), "k".repeat(96), true, NOW).ok, true);
    assert.equal(setRead(dir, S1, "A-z_0.9:x", true, NOW).ok, true);
  });

  it("keeps a key such as __proto__ a plain key", () => {
    assert.equal(setRead(dir, "__proto__", "__proto__", true, NOW).changed, true);
    assert.deepEqual(readMarks(dir), { ["__proto__"]: ["__proto__"] });
    assert.equal(setRead(dir, "__proto__", "__proto__", false, NOW).changed, true);
    assert.deepEqual(readMarks(dir), {});
  });

  it("reads a missing or malformed file as no marks, keeps a .bad copy before the first write over it", () => {
    assert.deepEqual(readMarks(path.join(dir, "nowhere")), {});
    fs.mkdirSync(dir, { recursive: true });
    for (const bad of ["{nope", "[]", '{"v":2,"read":{}}', '{"v":1,"read":[]}', ""]) {
      fs.writeFileSync(readFile(), bad);
      assert.deepEqual(readMarks(dir), {}, bad);
    }
    // bad entries inside a good file are left out, the rest is read
    fs.writeFileSync(
      readFile(),
      JSON.stringify({ v: 1, read: { [S1]: { ok: 5, "bad key": 6, t: "x" }, [S2]: [] } }),
    );
    assert.deepEqual(readMarks(dir), { [S1]: ["ok"] });
    fs.writeFileSync(readFile(), "{nope");
    assert.deepEqual(setRead(dir, S1, "k", false, NOW), { ok: true, changed: false });
    assert.equal(fs.readFileSync(readFile(), "utf8"), "{nope", "nothing changed, nothing written");
    assert.deepEqual(setRead(dir, S1, "k", true, NOW), { ok: true, changed: true });
    assert.equal(fs.readFileSync(`${readFile()}.bad-${NOW}`, "utf8"), "{nope");
    assert.deepEqual(readMarks(dir), { [S1]: ["k"] });
  });

  it("gives up after 2 s on a fresh lock and writes nothing", () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${readFile()}.lock`, "99999");
    assert.deepEqual(setRead(dir, S1, "k", true, NOW), { ok: false, why: "busy" });
    assert.equal(fs.existsSync(readFile()), false);
  });

  it("two writers in two processes lose no mark", async () => {
    fs.mkdirSync(dir, { recursive: true });
    const mod = path.join(HERE, "pending-decisions.mjs");
    const writer = (who) =>
      new Promise((resolve, reject) => {
        const code = `
          const { setRead } = await import(${JSON.stringify(mod)});
          const fails = [];
          for (let i = 0; i < 40; i++) {
            const r = setRead(${JSON.stringify(dir)}, ${JSON.stringify(S1)}, "${who}-" + i, true, Date.now());
            if (!r.ok || !r.changed) fails.push(r.why ?? "unchanged");
          }
          process.stdout.write(JSON.stringify(fails));`;
        const c = spawn(process.execPath, ["--input-type=module", "-e", code], {
          stdio: ["ignore", "pipe", "inherit"],
        });
        let out = "";
        c.stdout.on("data", (d) => (out += d));
        c.on("exit", (status) =>
          status === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${status}`)),
        );
      });
    const fails = await Promise.all([writer("one"), writer("two")]);
    assert.deepEqual(fails, [[], []]);
    const keys = readMarks(dir)[S1];
    assert.equal(keys.length, 80);
    assert.equal(new Set(keys).size, 80);
  });
});

// FORK 2026-12-06 (report acts, round 2): a mark knows who set it and why.
// FORK 2026-12-13 (response receipts): glimpsed < read, his acts only, tied to the report key.
describe("the receipts", () => {
  const S1 = "agent:main:tinker:mega-one";
  const S2 = "agent:main:tinker:mega-two";
  const file = () => path.join(dir, "_receipts.json");
  const disk = () => JSON.parse(fs.readFileSync(file(), "utf8"));
  const ID = (n) => `id-${String(n).padStart(6, "0")}`;

  it("glimpsed, then read; a glimpse never lowers a read, a second glimpse keeps its first time", () => {
    assert.deepEqual(readReceipts(dir), {});
    assert.deepEqual(setReceipt(dir, S1, "rp:a", "glimpsed", NOW), {
      ok: true,
      changed: true,
      state: "glimpsed",
    });
    assert.deepEqual(setReceipt(dir, S1, "rp:a", "glimpsed", NOW + 5), {
      ok: true,
      changed: false,
      state: "glimpsed",
    });
    assert.deepEqual(readReceipts(dir), { [S1]: { "rp:a": { state: "glimpsed", at: NOW } } });
    assert.deepEqual(setReceipt(dir, S1, "rp:a", "read", NOW + 10), {
      ok: true,
      changed: true,
      state: "read",
    });
    assert.deepEqual(setReceipt(dir, S1, "rp:a", "glimpsed", NOW + 20), {
      ok: true,
      changed: false,
      state: "read",
    });
    assert.deepEqual(readReceipts(dir), { [S1]: { "rp:a": { state: "read", at: NOW + 10 } } });
    assert.deepEqual(disk().receipts[S1]["rp:a"], {
      state: "read",
      at: NOW + 10,
      by: "owner",
      user: "owner",
      glimpsedAt: NOW,
    });
  });

  it("none takes away only a read: back to the glimpse it replaced, else to nothing; never a glimpse", () => {
    setReceipt(dir, S1, "rp:a", "glimpsed", NOW);
    setReceipt(dir, S1, "rp:a", "read", NOW + 10);
    assert.deepEqual(setReceipt(dir, S1, "rp:a", "none", NOW + 20), {
      ok: true,
      changed: true,
      state: "glimpsed",
    });
    assert.deepEqual(readReceipts(dir)[S1]["rp:a"], { state: "glimpsed", at: NOW });
    // none on a glimpse: nothing
    assert.deepEqual(setReceipt(dir, S1, "rp:a", "none", NOW + 30), {
      ok: true,
      changed: false,
      state: "glimpsed",
    });
    // read with no glimpse before, then none: gone
    setReceipt(dir, S1, "rp:b", "read", NOW + 40);
    assert.deepEqual(setReceipt(dir, S1, "rp:b", "none", NOW + 50), {
      ok: true,
      changed: true,
      state: "unseen",
    });
    assert.equal(readReceipts(dir)[S1]["rp:b"], undefined);
    // none on nothing: nothing, and a session with no receipt left leaves the file
    assert.deepEqual(setReceipt(dir, S2, "rp:z", "none", NOW), {
      ok: true,
      changed: false,
      state: "unseen",
    });
    assert.equal(readReceipts(dir)[S2], undefined);
  });

  it("a new key (the answer's words changed) is unseen whatever the old key holds", () => {
    setReceipt(dir, S1, "rp:old", "read", NOW);
    assert.equal(readReceipts(dir)[S1]["rp:new"], undefined);
    assert.equal(setReceipt(dir, S1, "rp:new", "glimpsed", NOW + 1).state, "glimpsed");
  });

  it("the same id twice is one write: a resend after an Undo does not tick again", () => {
    assert.equal(setReceipt(dir, S1, "rp:a", "read", NOW, { id: ID(1) }).changed, true);
    assert.equal(setReceipt(dir, S1, "rp:a", "none", NOW + 1, { id: ID(2) }).changed, true);
    assert.deepEqual(setReceipt(dir, S1, "rp:a", "read", NOW + 2, { id: ID(1) }), {
      ok: true,
      changed: false,
      state: "unseen",
      repeat: true,
    });
    assert.equal(readReceipts(dir)[S1], undefined);
    assert.deepEqual(Object.keys(disk().ids).toSorted(), [ID(1), ID(2)]);
    // ids are forgotten after 7 days
    setReceipt(dir, S2, "rp:x", "glimpsed", NOW + RECEIPT_LIMITS.idKeepMs + 10, { id: ID(3) });
    assert.deepEqual(Object.keys(disk().ids), [ID(3)]);
  });

  it("keeps the seat as the user, refuses bad input, and keeps a hostile key a plain key", () => {
    setReceipt(dir, S1, "rp:a", "glimpsed", NOW, { user: "seat-7" });
    assert.equal(disk().receipts[S1]["rp:a"].user, "seat-7");
    for (const [session, key, state, opts, why] of [
      ["", "rp:a", "read", {}, "bad-session"],
      [S1, "a/b", "read", {}, "bad-key"],
      [S1, "rp:a", "seen", {}, "bad-state"],
      [S1, "rp:a", true, {}, "bad-state"],
      [S1, "rp:a", "read", { id: "short" }, "bad-id"],
      [S1, "rp:a", "read", { id: "has space in it" }, "bad-id"],
    ]) {
      assert.deepEqual(setReceipt(dir, session, key, state, NOW, opts), { ok: false, why });
    }
    assert.equal(setReceipt(dir, "__proto__", "__proto__", "read", NOW).changed, true);
    const own = Object.getOwnPropertyDescriptor(readReceipts(dir), "__proto__")?.value;
    assert.deepEqual(Object.getOwnPropertyDescriptor(own, "__proto__")?.value, {
      state: "read",
      at: NOW,
    });
  });

  it("prunes receipts older than 90 days and keeps at most 400 per session, the oldest going", () => {
    setReceipt(dir, S1, "old", "read", NOW - 91 * DAY);
    setReceipt(dir, S1, "young", "read", NOW - 89 * DAY);
    setReceipt(dir, S2, "other", "glimpsed", NOW);
    assert.deepEqual(Object.keys(readReceipts(dir)[S1]), ["young"]);
    for (let i = 0; i < RECEIPT_LIMITS.perSession + 5; i++) {
      setReceipt(dir, S1, `m-${i}`, "glimpsed", NOW + i);
    }
    const kept = Object.keys(readReceipts(dir)[S1]);
    assert.equal(kept.length, RECEIPT_LIMITS.perSession);
    assert.equal(kept.at(-1), `m-${RECEIPT_LIMITS.perSession + 4}`);
    assert.ok(!kept.includes("young") && !kept.includes("m-0"));
    assert.deepEqual(Object.keys(readReceipts(dir)[S2]), ["other"]);
  });

  it("a malformed file reads as {} and is kept as .bad-<ms> before the first write", () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file(), "{nope");
    assert.deepEqual(readReceipts(dir), {});
    assert.equal(setReceipt(dir, S1, "rp:a", "read", NOW).ok, true);
    assert.ok(fs.existsSync(`${file()}.bad-${NOW}`));
    assert.equal(disk().v, 1);
  });

  it("the butler's fold writes no receipt; only the page's Dismiss does (the route test checks that half)", () => {
    assert.equal(setRead(dir, S1, "rp:a", true, NOW, { by: "butler", why: "obsolete" }).ok, true);
    assert.deepEqual(readReceipts(dir), {});
    assert.ok(!fs.existsSync(file()));
  });
});

describe("the marks: who folded a report, and why", () => {
  const S1 = "agent:main:tinker:mega-one";
  const readFile = () => path.join(dir, "_read.json");
  const readDisk = () => JSON.parse(fs.readFileSync(readFile(), "utf8"));

  it("an owner's mark with a title and a task, a butler's with a reason and a note", () => {
    assert.deepEqual(
      setRead(dir, S1, "rp:a", true, NOW, { title: "Parts list", task: "Order the parts" }),
      { ok: true, changed: true },
    );
    assert.deepEqual(
      setRead(dir, S1, "rp:b", true, NOW + 1, {
        by: "butler",
        why: "answered",
        note: "he chose the supplier on the panel",
        title: "Inbox",
        task: "Sort the inbox",
      }),
      { ok: true, changed: true },
    );
    assert.deepEqual(setRead(dir, S1, "rp:c", true, NOW + 2), { ok: true, changed: true });
    assert.deepEqual(readMarkInfo(dir), {
      [S1]: {
        "rp:a": { at: NOW, by: "owner", title: "Parts list", task: "Order the parts" },
        "rp:b": {
          at: NOW + 1,
          by: "butler",
          why: "answered",
          note: "he chose the supplier on the panel",
          title: "Inbox",
          task: "Sort the inbox",
        },
        "rp:c": { at: NOW + 2, by: "owner" },
      },
    });
    assert.deepEqual(readMarks(dir), { [S1]: ["rp:a", "rp:b", "rp:c"] }, "round 1's lists stay");
    assert.deepEqual(readDisk().read[S1]["rp:c"], { at: NOW + 2, by: "owner" });
  });

  it("an owner's mark keeps no why or note; a butler's needs a valid why; a bad by is refused", () => {
    setRead(dir, S1, "rp:a", true, NOW, { why: "obsolete", note: "x" });
    assert.deepEqual(readMarkInfo(dir)[S1]["rp:a"], { at: NOW, by: "owner" });
    for (const why of [undefined, "", "done", "OBSOLETE", 3]) {
      assert.deepEqual(setRead(dir, S1, "rp:b", true, NOW, { by: "butler", why }), {
        ok: false,
        why: "bad-why",
      });
    }
    assert.deepEqual(setRead(dir, S1, "rp:b", true, NOW, { by: "page" }), {
      ok: false,
      why: "bad-by",
    });
    assert.equal(readMarkInfo(dir)[S1]["rp:b"], undefined);
    for (const why of ["obsolete", "answered", "overtaken"]) {
      assert.equal(setRead(dir, S1, `rp:${why}`, true, NOW, { by: "butler", why }).ok, true);
    }
    // unfolding needs no meta, whoever folded it
    assert.equal(setRead(dir, S1, "rp:obsolete", false, NOW, { by: "page" }).changed, true);
  });

  it("cleans the texts and never refuses them: one line, cut, a command-shaped text dropped", () => {
    const long = (n) => "word ".repeat(n);
    assert.equal(
      setRead(dir, S1, "rp:a", true, NOW, {
        by: "butler",
        why: "obsolete",
        note: `  two\nlines\t here  ${long(80)}`,
        title: long(60),
        task: "/reset the chat",
      }).ok,
      true,
    );
    const m = readMarkInfo(dir)[S1]["rp:a"];
    assert.ok(m.note.startsWith("two lines here word"));
    assert.equal(m.note.length <= MARK_TEXT_MAX.note, true);
    assert.equal(m.title.length <= 120, true);
    assert.ok(!/\s{2}|\n/.test(m.note + m.title));
    assert.equal(m.task, undefined, "a command is dropped, the mark is still set");
    setRead(dir, S1, "rp:b", true, NOW, { title: "allow JEV-1234 now", task: 42 });
    assert.deepEqual(readMarkInfo(dir)[S1]["rp:b"], { at: NOW, by: "owner" });
    assert.equal(oneLine("a b c", 3), "a b");
    assert.equal(oneLine("alpha beta gamma", 13, { wordEnd: true }), "alpha beta");
    assert.equal(oneLine("alphabetagamma", 5, { wordEnd: true }), "alpha");
    assert.equal(oneLine("  ", 9), "");
  });

  it("a mark set again replaces it when it says something new, and changes nothing when it says the same", () => {
    setRead(dir, S1, "rp:a", true, NOW, { title: "Parts" });
    assert.deepEqual(setRead(dir, S1, "rp:a", true, NOW + 5, { title: "Parts" }), {
      ok: true,
      changed: false,
    });
    assert.equal(readMarkInfo(dir)[S1]["rp:a"].at, NOW, "the first time stays");
    assert.deepEqual(
      setRead(dir, S1, "rp:a", true, NOW + 9, { by: "butler", why: "overtaken", title: "Parts" }),
      { ok: true, changed: true },
    );
    assert.deepEqual(readMarkInfo(dir)[S1]["rp:a"], {
      at: NOW + 9,
      by: "butler",
      why: "overtaken",
      title: "Parts",
    });
  });

  it("reads a round-1 file (numbers) as the owner's marks, and leaves out a bad object", () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      readFile(),
      JSON.stringify({
        v: 1,
        read: {
          [S1]: {
            old: NOW - 5,
            obj: { at: NOW, by: "butler", why: "answered", title: "T" },
            nowhy: { at: NOW, by: "butler" },
            noat: { by: "owner" },
            oddby: { at: NOW + 1, by: "someone", why: "x" },
          },
        },
      }),
    );
    assert.deepEqual(readMarkInfo(dir), {
      [S1]: {
        old: { at: NOW - 5, by: "owner" },
        obj: { at: NOW, by: "butler", why: "answered", title: "T" },
        oddby: { at: NOW + 1, by: "owner" },
      },
    });
    assert.deepEqual(readMarks(dir), { [S1]: ["old", "obj", "oddby"] });
    assert.deepEqual(readMarkInfo(path.join(dir, "nowhere")), {});
  });
});

// FORK 2026-12-06 (report acts, round 2): the page's report key, in Node. These vectors are the page's too
// (tinker-ui/src/report-acts.ts reportKey); /tmp/jarvis/pending/report-key-vectors.json holds the same list.
export const REPORT_KEY_VECTORS = [
  { text: "The parts list is ordered.", key: "rp:i7be4b.1mti2f5.m" },
  { text: "Café à la crème: the señor’s naïve façade — ça va?", key: "rp:11xw1sk.pcf72.14" },
  { text: "Done 🎉 ship it 👍🏽", key: "rp:t80tn8.1y9s48u.g" },
  { text: "line one\r\nline two\r\n", key: "rp:1o04tm7.hydtrh.e" },
  // the same answer as two rows (joined by a blank line) and as one bubble
  { text: "First row.\n\nSecond row.", key: "rp:zrqxe5.qe2lhr.j" },
  { text: "First row. Second row.", key: "rp:zrqxe5.qe2lhr.j" },
];

describe("reportKeyOf and reportsOf", () => {
  it("gives the page's key for each vector, and null for no words", () => {
    for (const v of REPORT_KEY_VECTORS) {
      assert.equal(reportKeyOf(v.text), v.key, JSON.stringify(v.text));
    }
    assert.equal(reportKeyOf("  \n\t "), null);
    assert.equal(reportKeyOf(""), null);
    assert.equal(reportKeyOf(undefined), null);
  });

  const T0 = NOW;
  const chat = () => {
    let n = 0;
    const at = () => T0 + n++ * 60_000;
    const u = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: at() });
    const a = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: at() });
    const tool = (id) => ({
      role: "assistant",
      content: [{ type: "toolCall", id, name: "exec", arguments: {} }],
      timestamp: at(),
    });
    const res = (id) => ({
      role: "toolResult",
      toolCallId: id,
      content: [{ type: "text", text: "ok" }],
      timestamp: at(),
    });
    return [
      u("Plan the week for me"),
      a("Here is the week."),
      u(
        "⟦AGENT:🧭 Parts list⟧ turn finished, continue\n⟦TASK⟧ Order the parts for the second batch",
      ),
      { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }], timestamp: at() },
      a("Let me read the ticket."),
      tool("t1"),
      res("t1"),
      a("Checking the supplier now."),
      tool("t2"),
      res("t2"),
      a(
        "## The parts list is ordered\n\nAll twelve parts are ordered.\n\n```points\nThe parts list is ordered\nDelivery date [n-abc123]\n```",
      ),
      a("One more thing: the invoice comes on Friday."),
      u("⟦AGENT:Phone fold⟧ turn finished, continue"),
      u("[System] The gateway restarted and interrupted a turn"),
      a("**Butler:** *The restart cut nothing important.*\r\nAll good."),
      u(
        "[Sun 2026-12-06 11:05 GMT+1] ⟦AGENT:Inbox⟧ turn finished, continue\n⟦TASK⟧ Sort the inbox",
      ),
      { role: "assistant", content: "Inbox sorted: 40 mails archived.", timestamp: at() },
      u("thanks"),
      a("You're welcome."),
      u("⟦AGENT:Late job⟧ turn finished, continue"),
      tool("t3"),
      res("t3"),
      a("Still writing"),
    ];
  };

  // 2026-12-17 (mega-chat subjects): the page keys an answer without its subject line; the butler's keys must match.
  it("keys a report without its subject line, as the page does; a marker mid-text or from him stays", () => {
    const plain = "Done: the page is live.\n\n```points\nPage live\n```";
    const keyOf = (text) =>
      reportsOf([
        { role: "user", content: "Make it live", timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text }], timestamp: 2 },
      ])[0];
    const base = keyOf(plain);
    for (const marked of [
      `${plain}\n⟦subject:t-mxs0zpqzf8aw⟧`,
      `${plain}\n⟦subject:t-mxs0zpqzf8aw final⟧\n\n`,
      `${plain}\n  ⟦subject:t-mxs0zpqzf8aw final⟧  `,
    ]) {
      const r = keyOf(marked);
      assert.equal(r.key, base.key, JSON.stringify(marked));
      assert.equal(r.title, base.title);
    }
    assert.notEqual(keyOf(`⟦subject:t-mxs0zpqzf8aw⟧\n${plain}`).key, base.key);
    assert.notEqual(keyOf(`${plain}\n⟦subject:nope⟧`).key, base.key);
  });

  it("finds the reports as the page groups them: narration folded, rows joined, two wakes as one", () => {
    const rows = chat();
    const reports = reportsOf(rows);
    assert.deepEqual(
      reports.map((r) => [r.label, r.task, r.title, r.key]),
      [
        // 2026-12-11: his own prompt opens a report too, labelled with his words (report-acts.ts dismissFields)
        [
          "He asked: Plan the week for me",
          "",
          "Here is the week.",
          reportKeyOf("Here is the week."),
        ],
        [
          "🧭 Parts list",
          "Order the parts for the second batch",
          "The parts list is ordered",
          reportKeyOf(
            `${rows[10].content[0].text}\n\n${rows[11].content[0].text}`, // the narration before the last tool is left out
          ),
        ],
        [
          "System",
          "",
          "The restart cut nothing important.",
          reportKeyOf("**Butler:** *The restart cut nothing important.*\r\nAll good."),
        ],
        [
          "Inbox",
          "Sort the inbox",
          "Inbox sorted: 40 mails archived.",
          reportKeyOf("Inbox sorted: 40 mails archived."),
        ],
        ["He asked: thanks", "", "You're welcome.", reportKeyOf("You're welcome.")],
        ["Late job", "", "Still writing", reportKeyOf("Still writing")],
      ],
    );
    // the keys the page's own grouping gave for this chat (report-acts.ts and chat-units.ts, run on a copy)
    assert.deepEqual(
      reports.filter((r) => !r.label.startsWith("He asked")).map((r) => r.key),
      ["rp:2f3fto.zk7dze.3w", "rp:1j1vo32.qrbt4i.1f", "rp:1bouvyo.e82mm8.s", "rp:1vcqlf7.nc6vcj.c"],
    );
    assert.equal(reports[1].at, rows[11].timestamp, "the time of its last answer row");
    assert.ok(reports.every((r) => r.answered));
    assert.ok(
      reports.every((r) => r.from === null),
      "wakes from before contract C7 name no ticket",
    );
  });

  it("a report still being written, or with no answer yet, has no key", () => {
    const rows = chat();
    const inFlight = reportsOf(rows, { tailInFlight: true });
    assert.equal(inFlight.at(-1).key, null);
    assert.equal(inFlight.at(-1).answered, true);
    const bare = reportsOf([
      ...rows,
      { role: "user", content: "⟦AGENT:Next⟧ turn finished, continue" },
    ]);
    assert.deepEqual(
      { ...bare.at(-1), at: null },
      {
        key: null,
        at: null,
        label: "Next",
        from: null,
        wakes: [],
        task: "",
        title: "",
        answered: false,
      },
    );
    assert.deepEqual(reportsOf(null), []);
    // 2026-12-11: an answer to his own prompt is a report the butler can list and fold, like the page's
    assert.deepEqual(
      reportsOf([
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
      ]).map((r) => [r.label, r.from, r.task, r.title, r.key]),
      [["He asked: hello", null, "", "hi", reportKeyOf("hi")]],
    );
    // his prompt followed by a wake stays an exchange of its own (the page joins only two agent rows)
    assert.deepEqual(
      reportsOf([
        { role: "user", content: "how is it going?" },
        { role: "user", content: "⟦AGENT:Beds⟧ turn finished, continue" },
        { role: "assistant", content: "Beds are done." },
      ]).map((r) => [r.label, r.key]),
      [
        ["He asked: how is it going?", null],
        ["Beds", reportKeyOf("Beds are done.")],
      ],
    );
  });

  // FORK 2026-12-06 (report open, contract C7): the wake names its ticket on a `⟦FROM⟧` line.
  it("fromKeyOf reads the key on the first ⟦FROM⟧ line, a canonical key or nothing", () => {
    const K = "agent:main:tinker:abc123";
    assert.equal(FROM_MARK, "⟦FROM⟧");
    assert.equal(TASK_MARK, "⟦TASK⟧");
    assert.equal(fromKeyOf(`⟦AGENT:Beds⟧ turn finished, continue\n⟦FROM⟧ ${K}`), K);
    assert.equal(
      fromKeyOf(`⟦AGENT:Beds⟧ turn finished, continue\n⟦FROM⟧ ${K}  \n⟦TASK⟧ Dig`),
      K,
      "spaces after the key are not part of it",
    );
    assert.equal(
      fromKeyOf(`x\n⟦FROM⟧ ${K}\n⟦FROM⟧ agent:main:tinker:other`),
      K,
      "the first line counts",
    );
    for (const bad of [
      "⟦AGENT:Beds⟧ turn finished, continue",
      "x\n⟦FROM⟧ tinker:abc123", // the short form is not canonical
      "x\n⟦FROM⟧ agent:main:tinker:abc 123",
      "x\n⟦FROM⟧ agent:main:tinker:a$b",
      `x\n⟦FROM⟧ agent:${"a".repeat(121)}`,
      "x\n⟦FROM⟧ ",
      `x and ⟦FROM⟧ ${K} quoted mid-line`,
      null,
    ]) {
      assert.equal(fromKeyOf(bad), null, JSON.stringify(bad));
    }
    assert.equal(fromKeyOf(`x\n⟦FROM⟧ agent:${"a".repeat(120)}`), `agent:${"a".repeat(120)}`);
  });

  // FORK 2026-12-28 (joined wakes): the gateway joins wakes of different tickets that waited together into one row.
  it("wakesOf and reportsOf name every ticket of a joined row, each with its own task", () => {
    const A = "agent:main:tinker:aaa111";
    const B = "agent:main:tinker:bbb222";
    const w = (k, label, task) =>
      `⟦AGENT:${label}⟧ turn finished, continue\n⟦FROM⟧ ${k}${task ? `\n⟦TASK⟧ ${task}` : ""}`;
    const joined = `${w(A, "Beds", "")}\n\n${w(B, "Pond", "Fill it")}\n\n${w(A, "Beds", "Dig")}`;
    assert.deepEqual(wakesOf(joined), [
      { from: A, task: "Dig" },
      { from: B, task: "Fill it" },
    ]);
    assert.deepEqual(wakesOf("x\n⟦FROM⟧ tinker:short\n⟦TASK⟧ lost"), []);
    const [r] = reportsOf([
      { role: "user", content: joined },
      { role: "assistant", content: "Both done." },
    ]);
    assert.equal(r.from, A, "`from` stays the first ticket");
    assert.deepEqual(
      r.wakes.map((x) => x.from),
      [A, B],
    );
    // two openers back to back: the first one's ticket is carried into the report of the second
    const rows = reportsOf([
      { role: "user", content: w(B, "Pond", "Fill it") },
      { role: "user", content: w(A, "Beds", "Dig") },
      { role: "assistant", content: "Done." },
    ]);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].wakes, [
      { from: B, task: "Fill it" },
      { from: A, task: "Dig" },
    ]);
  });

  it("a ⟦FROM⟧ line gives `from` and changes no label, task, title or key", () => {
    const K = "agent:main:tinker:abc123";
    const ANSWER = "The north beds are dug.\n\n```points\nNorth beds dug\n```";
    const variants = {
      both: `⟦AGENT:Beds⟧ turn finished, continue\n⟦FROM⟧ ${K}\n⟦TASK⟧ Dig the north beds`,
      from: `⟦AGENT:Beds⟧ turn finished, continue\n⟦FROM⟧ ${K}`,
      task: "⟦AGENT:Beds⟧ turn finished, continue\n⟦TASK⟧ Dig the north beds",
      neither: "⟦AGENT:Beds⟧ turn finished, continue",
      badKey:
        "⟦AGENT:Beds⟧ turn finished, continue\n⟦FROM⟧ tinker:abc123\n⟦TASK⟧ Dig the north beds",
    };
    const got = {};
    for (const [name, opener] of Object.entries(variants)) {
      const [r] = reportsOf([
        { role: "user", content: [{ type: "text", text: opener }], timestamp: T0 },
        { role: "assistant", content: [{ type: "text", text: ANSWER }], timestamp: T0 + 1 },
      ]);
      got[name] = [r.label, r.from, r.task, r.title, r.key];
    }
    const key = reportKeyOf(ANSWER);
    assert.deepEqual(got, {
      both: ["Beds", K, "Dig the north beds", "North beds dug", key],
      from: ["Beds", K, "", "North beds dug", key],
      task: ["Beds", null, "Dig the north beds", "North beds dug", key],
      neither: ["Beds", null, "", "North beds dug", key],
      badKey: ["Beds", null, "Dig the north beds", "North beds dug", key],
    });
  });

  // 2026-12-06: the root of the tinkerclaw area had a report after a compaction that the page keyed and the
  // butler's list did not (rp:gwt0dh…): a row the system wrote whole opens a report on the page.
  it("a row the system wrote whole opens a report too, as on the page", () => {
    const at = (n) => T0 + n * 1000;
    const rows = [
      { role: "user", content: "⟦AGENT:🌙 Night jobs⟧ turn finished, continue", timestamp: at(0) },
      {
        role: "user",
        content:
          "This session is being continued from a previous conversation that ran out of context.",
        timestamp: at(1),
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "The backup runs at 03:15." }],
        timestamp: at(2),
      },
      {
        role: "user",
        content: "A scheduled reminder has been triggered. Water the plants.",
        timestamp: at(3),
      },
      { role: "assistant", content: [{ type: "text", text: "Watered." }], timestamp: at(4) },
      {
        role: "user",
        content:
          "[Thu 2026-12-03 10:00 GMT+1] These enhancements may fit this task: one. None of these may fit; use your own judgment.\n\n[System] The gateway restarted and interrupted your previous turn.",
        timestamp: at(5),
      },
      { role: "assistant", content: [{ type: "text", text: "Resumed." }], timestamp: at(6) },
      { role: "user", content: "Thanks, carry on", timestamp: at(7) },
      { role: "assistant", content: [{ type: "text", text: "Carrying on." }], timestamp: at(8) },
    ];
    assert.deepEqual(
      reportsOf(rows).map((r) => r.key),
      [
        reportKeyOf("The backup runs at 03:15."),
        reportKeyOf("Watered."),
        reportKeyOf("Resumed."),
        reportKeyOf("Carrying on."), // 2026-12-11: his own prompt opens one too
      ],
    );
  });
});

// FORK 2026-12-06 (need dismiss, C8): his Dismiss on a card of the panel; seen, not answered.
describe("dismissItem and restoreItem (C8)", () => {
  it("dismisses an open item and restores it with its fields and its at as they were", () => {
    const a = addItem(dir, input(), NOW);
    const d = dismissItem(dir, "area-one", a.item.id, NOW + 1000);
    assert.equal(d.ok, true);
    assert.equal(d.item.state, "dismissed");
    assert.deepEqual(d.item.dismissed, { at: new Date(NOW + 1000).toISOString() });
    assert.deepEqual(openItems(dir), { "area-one": [] });
    assert.deepEqual(onDisk().items[0], d.item);

    const r = restoreItem(dir, "area-one", a.item.id, NOW + 2000);
    assert.equal(r.ok, true);
    assert.deepEqual(r.item, a.item, "the same fields, the same at, no dismissed");
    assert.deepEqual(
      openItems(dir)["area-one"].map((i) => i.id),
      [a.item.id],
    );
  });

  it("refuses no-such, not-open (answered, dropped, already dismissed) and not-dismissed, and changes nothing", () => {
    const a = addItem(dir, input({ title: "One" }), NOW);
    const b = addItem(dir, input({ title: "Two" }), NOW);
    const c = addItem(dir, input({ title: "Three" }), NOW);
    answerItem(dir, "area-one", a.item.id, 0, NOW);
    dropItem(dir, "area-one", b.item.id, ROOT, "", NOW);
    dismissItem(dir, "area-one", c.item.id, NOW);
    const before = fs.readFileSync(fileOf(), "utf8");
    assert.deepEqual(dismissItem(dir, "area-one", "n-none", NOW), { ok: false, why: "no-such" });
    for (const id of [a.item.id, b.item.id, c.item.id]) {
      assert.deepEqual(dismissItem(dir, "area-one", id, NOW), { ok: false, why: "not-open" });
    }
    assert.deepEqual(restoreItem(dir, "area-one", "n-none", NOW), { ok: false, why: "no-such" });
    for (const id of [a.item.id, b.item.id]) {
      assert.deepEqual(restoreItem(dir, "area-one", id, NOW), { ok: false, why: "not-dismissed" });
    }
    assert.deepEqual(dismissItem(dir, "../x", c.item.id, NOW), { ok: false, why: "bad-area" });
    assert.equal(fs.readFileSync(fileOf(), "utf8"), before);
  });

  it("restore says full when the area holds its limit of open items", () => {
    const d = addItem(dir, input({ title: "Set aside" }), NOW);
    dismissItem(dir, "area-one", d.item.id, NOW);
    for (let i = 0; i < LIMITS.openPerArea; i++) {
      assert.equal(addItem(dir, input({ title: `Question ${i}` }), NOW).ok, true);
    }
    assert.deepEqual(restoreItem(dir, "area-one", d.item.id, NOW), { ok: false, why: "full" });
    assert.equal(
      readArea(dir, "area-one").items.find((i) => i.id === d.item.id).state,
      "dismissed",
    );
  });

  it("says busy on a fresh lock and unreadable when the file cannot be read", () => {
    const a = addItem(dir, input(), NOW);
    fs.writeFileSync(`${fileOf()}.lock`, "99999");
    assert.deepEqual(dismissItem(dir, "area-one", a.item.id, NOW), { ok: false, why: "busy" });
    assert.deepEqual(restoreItem(dir, "area-one", a.item.id, NOW), { ok: false, why: "busy" });
    fs.rmSync(`${fileOf()}.lock`);
    fs.mkdirSync(path.join(dir, "area-two.json"));
    assert.deepEqual(dismissItem(dir, "area-two", a.item.id, NOW), {
      ok: false,
      why: "unreadable",
    });
    assert.deepEqual(restoreItem(dir, "area-two", a.item.id, NOW), {
      ok: false,
      why: "unreadable",
    });
  });

  it("prunes a dismissed item 14 days after its dismissal, not after its filing", () => {
    const old = addItem(dir, input({ title: "Old" }), NOW - 30 * DAY);
    const young = addItem(dir, input({ title: "Young" }), NOW - 30 * DAY);
    dismissItem(dir, "area-one", old.item.id, NOW - 15 * DAY);
    dismissItem(dir, "area-one", young.item.id, NOW - 13 * DAY);
    addItem(dir, input({ title: "A write" }), NOW);
    const ids = onDisk().items.map((i) => i.id);
    assert.ok(!ids.includes(old.item.id));
    assert.ok(ids.includes(young.item.id));
  });

  it("need drop of a dismissed item drops it", () => {
    const a = addItem(dir, input(), NOW);
    dismissItem(dir, "area-one", a.item.id, NOW);
    const r = dropItem(dir, "area-one", a.item.id, ROOT, "overtaken", NOW + 1);
    assert.equal(r.ok, true);
    assert.equal(r.item.state, "dropped");
    assert.equal(r.item.dismissed, undefined);
    assert.deepEqual(dropItem(dir, "area-one", a.item.id, ROOT, "", NOW), {
      ok: false,
      why: "not-open",
    });
  });

  it("recentlyDismissed gives the last 48 hours, newest first", () => {
    const ids = ["A", "B", "C"].map((t) => addItem(dir, input({ title: t }), NOW).item.id);
    dismissItem(dir, "area-one", ids[0], NOW - DISMISSED_SHOW_MS - 1);
    dismissItem(dir, "area-one", ids[1], NOW - 3_600_000);
    dismissItem(dir, "area-one", ids[2], NOW - 60_000);
    assert.equal(DISMISSED_SHOW_MS, 48 * 3_600_000);
    assert.deepEqual(
      recentlyDismissed(dir, NOW)["area-one"].map((i) => i.id),
      [ids[2], ids[1]],
    );
  });
});

describe("addItem after a dismissal (C8)", () => {
  const dismissed = (over = {}) => {
    const a = addItem(dir, input(over), NOW);
    dismissItem(dir, "area-one", a.item.id, NOW + 1000);
    return a.item;
  };

  it("refuses the same ticket and title (trimmed, any case), says when and which, files nothing", () => {
    const d = dismissed();
    const before = fs.readFileSync(fileOf(), "utf8");
    for (const title of ["The parts list", "  THE PARTS LIST  ", "the parts list"]) {
      assert.deepEqual(addItem(dir, input({ title }), NOW + 5000), {
        ok: false,
        why: "dismissed",
        at: new Date(NOW + 1000).toISOString(),
        id: d.id,
      });
    }
    assert.equal(fs.readFileSync(fileOf(), "utf8"), before);
    // another ticket, or another title, is another question
    assert.equal(addItem(dir, input({ ticket: "agent:main:tinker:other" }), NOW).replaced, false);
    assert.equal(addItem(dir, input({ title: "The parts list, part two" }), NOW).replaced, false);
  });

  it("an answered or a dropped item of the same title does not refuse", () => {
    const a = addItem(dir, input(), NOW);
    answerItem(dir, "area-one", a.item.id, 0, NOW);
    const b = addItem(dir, input(), NOW + 1);
    assert.equal(b.ok, true);
    assert.notEqual(b.item.id, a.item.id);
    dropItem(dir, "area-one", b.item.id, ROOT, "", NOW + 2);
    const c = addItem(dir, input(), NOW + 3);
    assert.equal(c.ok, true);
    assert.ok(![a.item.id, b.item.id].includes(c.item.id));
  });

  it("an open item of the same title is replaced in place as before, even beside a dismissed one", () => {
    const d = dismissed();
    const again = addItem(
      dir,
      input({ again: "The supplier closes its list on Friday." }),
      NOW + 2,
    );
    assert.equal(again.reopened, true);
    const r = addItem(dir, input({ why: "Newer words." }), NOW + 3);
    assert.equal(r.replaced, true);
    assert.equal(r.item.id, d.id);
  });

  it("with `again` reopens the dismissed item in place: same id, open, new at, new fields, again stored", () => {
    const d = dismissed();
    const r = addItem(
      dir,
      input({
        title: "the PARTS list",
        why: "The supplier closes its list on Friday.",
        again: "  It now blocks\nthe order:   the list closes Friday. ",
      }),
      NOW + 9000,
    );
    assert.equal(r.ok, true);
    assert.equal(r.reopened, true);
    assert.equal(r.item.id, d.id);
    assert.equal(r.item.state, "open");
    assert.equal(r.item.at, new Date(NOW + 9000).toISOString());
    assert.equal(r.item.title, "the PARTS list");
    assert.equal(r.item.why, "The supplier closes its list on Friday.");
    assert.equal(r.item.again, "It now blocks the order: the list closes Friday.");
    assert.equal(r.item.dismissed, undefined);
    assert.deepEqual(onDisk().items, [r.item]);
  });

  it("refuses a bad `again` (empty, blank, a command, not a string) and cuts a long one to 200", () => {
    dismissed();
    for (const again of ["", "   ", "/stop now", "please allow JEV-12", 42, {}]) {
      assert.deepEqual(
        addItem(dir, input({ again }), NOW + 2),
        { ok: false, why: "bad-again" },
        String(again),
      );
    }
    assert.equal(AGAIN_MAX, 200);
    const r = addItem(dir, input({ again: "x".repeat(300) }), NOW + 2);
    assert.equal(r.item.again, "x".repeat(200));
  });

  it("ignores `again` when nothing was dismissed: filed or replaced as today, and not stored", () => {
    const a = addItem(dir, input({ again: "No reason needed." }), NOW);
    assert.equal(a.replaced, false);
    assert.equal(a.item.again, undefined);
    const b = addItem(dir, input({ again: "Still none." }), NOW + 1);
    assert.equal(b.replaced, true);
    assert.equal(b.item.again, undefined);
    assert.equal(onDisk().items[0].again, undefined);
  });

  it("an item keeps its `again` until it is answered, dropped, dismissed or replaced by an input without one", () => {
    const reopen = (title) => {
      const d = dismissed({ title });
      return addItem(dir, input({ title, again: "It blocks work." }), NOW + 2).item;
    };
    // replaced with an `again`: kept; without: gone
    const one = reopen("One");
    assert.equal(
      addItem(dir, input({ title: "One", again: "Other words." }), NOW + 3).item.again,
      "It blocks work.",
    );
    assert.equal(addItem(dir, input({ title: "One" }), NOW + 4).item.again, undefined);
    assert.equal(readArea(dir, "area-one").items.find((i) => i.id === one.id).again, undefined);
    // answered, dropped, dismissed: gone
    const two = reopen("Two");
    assert.equal(answerItem(dir, "area-one", two.id, 0, NOW + 5).item.again, undefined);
    const three = reopen("Three");
    assert.equal(dropItem(dir, "area-one", three.id, ROOT, "", NOW + 5).item.again, undefined);
    const four = reopen("Four");
    assert.equal(dismissItem(dir, "area-one", four.id, NOW + 5).item.again, undefined);
  });

  it("a reopening still respects the limit of open items", () => {
    dismissed({ title: "Set aside" });
    for (let i = 0; i < LIMITS.openPerArea; i++) {
      addItem(dir, input({ title: `Question ${i}` }), NOW);
    }
    const r = addItem(dir, input({ title: "Set aside", again: "It blocks work." }), NOW + 2);
    assert.equal(r.ok, false);
    assert.match(r.why, /30 at most/);
  });
});

// FORK 2026-12-06 (need dismiss, C8): a guard's card is only hidden; the step stays held.
describe("the hidden guard cards (C8)", () => {
  const hiddenFile = () => path.join(dir, "_hidden.json");
  const meta = { ticket: TICKET, title: "Delete the old build folder" };

  it("hides, reads as ISO, is idempotent, replaces on new words, and shows again", () => {
    assert.deepEqual(hiddenGuards(dir), {});
    assert.deepEqual(hideGuard(dir, "area-one", "g:1", meta, NOW), { ok: true, changed: true });
    assert.deepEqual(hiddenGuards(dir), {
      "area-one": { "g:1": { at: new Date(NOW).toISOString(), ...meta } },
    });
    const before = fs.readFileSync(hiddenFile(), "utf8");
    assert.deepEqual(hideGuard(dir, "area-one", "g:1", meta, NOW + 5), {
      ok: true,
      changed: false,
    });
    assert.equal(
      fs.readFileSync(hiddenFile(), "utf8"),
      before,
      "the same hide keeps its first time",
    );
    assert.deepEqual(hideGuard(dir, "area-one", "g:1", { ...meta, title: "New words" }, NOW + 9), {
      ok: true,
      changed: true,
    });
    assert.equal(hiddenGuards(dir)["area-one"]["g:1"].at, new Date(NOW + 9).toISOString());
    assert.deepEqual(showGuard(dir, "area-one", "g:1", NOW), { ok: true, changed: true });
    assert.deepEqual(showGuard(dir, "area-one", "g:1", NOW), { ok: true, changed: false });
    assert.deepEqual(hiddenGuards(dir), {});
  });

  it("refuses a bad area, guard id or ticket before any file is made; cleans the title", () => {
    assert.deepEqual(hideGuard(dir, "../x", "g", meta, NOW), { ok: false, why: "bad-area" });
    for (const id of ["", "a/b", "g".repeat(121), 7]) {
      assert.deepEqual(hideGuard(dir, "area-one", id, meta, NOW), { ok: false, why: "bad-id" });
      assert.deepEqual(showGuard(dir, "area-one", id, NOW), { ok: false, why: "bad-id" });
    }
    for (const ticket of ["", "   ", "s".repeat(301), undefined]) {
      assert.deepEqual(hideGuard(dir, "area-one", "g", { ticket }, NOW), {
        ok: false,
        why: "bad-session",
      });
    }
    assert.equal(fs.existsSync(hiddenFile()), false);
    hideGuard(dir, "area-one", "g-1", { ticket: TICKET, title: "/rm the folder" }, NOW);
    hideGuard(
      dir,
      "area-one",
      "g-2",
      { ticket: TICKET, title: `two\nlines ${"w".repeat(200)}` },
      NOW,
    );
    hideGuard(dir, "area-one", "g-3", { ticket: TICKET }, NOW);
    const h = hiddenGuards(dir)["area-one"];
    assert.equal(h["g-1"].title, "");
    assert.equal(h["g-2"].title.length, 120);
    assert.ok(h["g-2"].title.startsWith("two lines w"));
    assert.equal(h["g-3"].title, "");
  });

  it("keeps at most 200 per area, the oldest going first, and drops entries older than 14 days", () => {
    for (let i = 0; i < HIDDEN_LIMITS.perArea + 5; i++) {
      hideGuard(dir, "area-one", `g-${i}`, meta, NOW + i);
    }
    hideGuard(dir, "area-two", "g-0", meta, NOW);
    const ids = Object.keys(hiddenGuards(dir)["area-one"]);
    assert.equal(ids.length, 200);
    assert.equal(ids[0], "g-5");
    assert.equal(ids.at(-1), "g-204");
    // fourteen days on, a write drops them all but the new one
    hideGuard(dir, "area-one", "late", meta, NOW + HIDDEN_LIMITS.keepMs + 300);
    assert.deepEqual(Object.keys(hiddenGuards(dir)), ["area-one"]);
    assert.deepEqual(Object.keys(hiddenGuards(dir)["area-one"]), ["late"]);
  });

  it("reads a missing or malformed file as empty, never a throw, and keeps a .bad copy before the first write", () => {
    fs.mkdirSync(dir, { recursive: true });
    for (const raw of ["{nope", "[]", '{"v":2,"hidden":{}}', '{"v":1,"hidden":[]}']) {
      fs.writeFileSync(hiddenFile(), raw);
      assert.deepEqual(hiddenGuards(dir), {});
    }
    fs.writeFileSync(
      hiddenFile(),
      JSON.stringify({
        v: 1,
        hidden: {
          "area-one": {
            good: { at: NOW, ticket: TICKET, title: "t" },
            "a/b": { at: NOW, ticket: TICKET },
          },
          "Bad Area": { g: { at: NOW, ticket: TICKET } },
          "area-two": { nots: { at: "x", ticket: TICKET }, noticket: { at: NOW } },
        },
      }),
    );
    assert.deepEqual(Object.keys(hiddenGuards(dir)), ["area-one"]);
    assert.deepEqual(Object.keys(hiddenGuards(dir)["area-one"]), ["good"]);
    fs.writeFileSync(hiddenFile(), "{nope");
    assert.deepEqual(hideGuard(dir, "area-one", "g", meta, NOW), { ok: true, changed: true });
    const bad = fs.readdirSync(dir).filter((n) => n.startsWith("_hidden.json.bad-"));
    assert.equal(bad.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, bad[0]), "utf8"), "{nope");
    assert.deepEqual(Object.keys(hiddenGuards(dir)["area-one"]), ["g"]);
  });

  it("gives up after 2 s on a fresh lock and writes nothing", () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${hiddenFile()}.lock`, "99999");
    assert.deepEqual(hideGuard(dir, "area-one", "g", meta, NOW), { ok: false, why: "busy" });
    assert.equal(fs.existsSync(hiddenFile()), false);
  });

  it("says unreadable when the file cannot be read, and writes nothing over it", () => {
    fs.mkdirSync(hiddenFile(), { recursive: true });
    assert.deepEqual(hideGuard(dir, "area-one", "g", meta, NOW), { ok: false, why: "unreadable" });
    assert.deepEqual(hiddenGuards(dir), {});
  });

  it("two writers in two processes lose no entry", async () => {
    fs.mkdirSync(dir, { recursive: true });
    const mod = path.join(HERE, "pending-decisions.mjs");
    const writer = (who) =>
      new Promise((resolve, reject) => {
        const code = `
          const { hideGuard } = await import(${JSON.stringify(mod)});
          const fails = [];
          for (let i = 0; i < 40; i++) {
            const r = hideGuard(${JSON.stringify(dir)}, "area-one", "${who}-" + i, { ticket: ${JSON.stringify(TICKET)} }, Date.now());
            if (!r.ok || !r.changed) fails.push(r.why ?? "unchanged");
          }
          process.stdout.write(JSON.stringify(fails));`;
        const c = spawn(process.execPath, ["--input-type=module", "-e", code], {
          stdio: ["ignore", "pipe", "inherit"],
        });
        let out = "";
        c.stdout.on("data", (d) => (out += d));
        c.on("exit", (status) =>
          status === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${status}`)),
        );
      });
    const fails = await Promise.all([writer("one"), writer("two")]);
    assert.deepEqual(fails, [[], []]);
    const ids = Object.keys(hiddenGuards(dir)["area-one"]);
    assert.equal(ids.length, 80);
    assert.equal(new Set(ids).size, 80);
  });
});

describe("the lock", () => {
  it("two writers in two processes lose no item", async () => {
    fs.mkdirSync(dir, { recursive: true });
    const mod = path.join(HERE, "pending-decisions.mjs");
    const writer = (who) =>
      new Promise((resolve, reject) => {
        const code = `
          const { addItem } = await import(${JSON.stringify(mod)});
          const fails = [];
          for (let i = 0; i < 15; i++) {
            const r = addItem(${JSON.stringify(dir)}, {
              area: "area-one", ticket: "agent:main:tinker:${who}", by: "agent:main:tinker:${who}",
              title: "${who} " + i, why: "Two writers at once.",
              options: [{ label: "A", text: "A" }, { label: "B", text: "B" }],
            }, Date.now() + 60000);
            if (!r.ok) fails.push(r.why);
          }
          process.stdout.write(JSON.stringify(fails));`;
        const c = spawn(process.execPath, ["--input-type=module", "-e", code], {
          stdio: ["ignore", "pipe", "inherit"],
        });
        let out = "";
        c.stdout.on("data", (d) => (out += d));
        c.on("exit", (status) =>
          status === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${status}`)),
        );
      });
    const fails = await Promise.all([writer("one"), writer("two")]);
    assert.deepEqual(fails, [[], []]);
    const titles = readArea(dir, "area-one").items.map((i) => i.title);
    assert.equal(titles.length, 30);
    assert.equal(new Set(titles).size, 30);
  });

  it("removes a stale lock (older than 10 s) and writes", () => {
    fs.mkdirSync(dir, { recursive: true });
    const lock = `${fileOf()}.lock`;
    fs.writeFileSync(lock, "99999");
    const old = new Date(Date.now() - 11_000);
    fs.utimesSync(lock, old, old);
    assert.equal(addItem(dir, input(), NOW).ok, true);
    assert.equal(fs.existsSync(lock), false);
  });

  it("gives up after 2 s on a fresh lock, writes nothing and leaves that lock alone", () => {
    fs.mkdirSync(dir, { recursive: true });
    const lock = `${fileOf()}.lock`;
    fs.writeFileSync(lock, "99999");
    const t0 = Date.now();
    assert.deepEqual(addItem(dir, input(), NOW), { ok: false, why: "busy" });
    assert.ok(Date.now() - t0 >= 1900);
    assert.equal(fs.existsSync(lock), true);
    assert.equal(fs.existsSync(fileOf()), false);
  });
});

// The same table as isCommandLikeChoice in tinker-ui/src/choices-block.test.ts (branch feat/choice-buttons-shots):
// change both together.
describe("isCommandShaped", () => {
  const table = [
    ["/clear", true],
    [" /new", true],
    ["​/compact", true],
    ["/rewind 2", true],
    ["/home/me/notes.md", true],
    ["allow JEV-AB12CD", true],
    ["please ALLOW aegis-7f", true],
    ["Allow  JEV-000000 now", true],
    ["allow AEGIS-1Z9X0Q", true],
    ["ok, allow\tJEV-AB12CD", true],
    ["Allow NEWCODE-XY", true],
    ["allow 2 more minutes", true],
    ["!ls -la", true],
    ["! ls", true],
    ["Sure, go ahead /elevated full", true],
    ["Yes\t/think high", true],
    ["Write it to /tmp/out.txt", true],
    ["and/or", false],
    ["Wow!", false],
    ["Yes / no", false],
    ["Allow it", false],
    ["I allow myself a break", false],
    ["No", false],
    ["a/b test", false],
    ["Merge feat/x into develop now", false],
    ["disallow JEV-AB12CD", false],
    ["allowed 3 times", false],
    ["Delete the 12 old Timeshift snapshots", false],
    ["I authorise you to send the mail and push", false],
    ["", false],
  ];
  for (const [text, expected] of table) {
    it(`${JSON.stringify(text)} → ${expected}`, () => {
      assert.equal(isCommandShaped(text), expected);
    });
  }

  it("the guards' own grant forms are all refused", () => {
    for (const code of ["JEV-000000", "JEV-ZZZZZZ", "AEGIS-0A1B2C", "aegis-zzzzzz"]) {
      assert.equal(isCommandShaped(`allow ${code}`), true);
      assert.equal(isCommandShaped(`Yes, ALLOW ${code}.`), true);
    }
  });
});

describe("parseOptionLine", () => {
  const cases = [
    ["Order now", { label: "Order now", text: "Order now", recommended: false }],
    ["* Order now", { label: "Order now", text: "Order now", recommended: true }],
    ["*Order now", { label: "Order now", text: "Order now", recommended: true }],
    [
      "  * Order => Order the parts from the faster supplier",
      { label: "Order", text: "Order the parts from the faster supplier", recommended: true },
    ],
    ["Wait => Wait a week", { label: "Wait", text: "Wait a week", recommended: false }],
    ["=> only text", { label: "=> only text", text: "=> only text", recommended: false }],
    ["only label =>", { label: "only label =>", text: "only label =>", recommended: false }],
    ["a => b => c", { label: "a", text: "b => c", recommended: false }],
    ["*", { label: "", text: "", recommended: true }],
    ["", { label: "", text: "", recommended: false }],
  ];
  for (const [line, want] of cases) {
    it(JSON.stringify(line), () => {
      assert.deepEqual(parseOptionLine(line), want);
    });
  }
});

// ─── the page server's part, on a bare http server ───

describe("createPendingApi", () => {
  let server;
  let port;
  let api;
  let home;
  let pdir;
  const logs = [];

  before(async () => {
    home = path.join(tmp, "api");
    const desk = path.join(home, "data", "tinker-ui-state.json");
    pdir = pendingDirFor(desk);
    api = createPendingApi({
      deskFileForSeat: (seat) =>
        seat === "hive-none"
          ? null
          : seat === "other"
            ? path.join(home, "other", "desk.json")
            : desk,
      seatOf: (req) => req.headers["x-tinker-seat"] ?? null,
      log: (l) => logs.push(l),
    });
    server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/api/ui-events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        api.pageOpened({ res, seat: null });
        return;
      }
      void api.handle(req, res, url).then((done) => {
        if (!done) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  });
  after(() => {
    api.close();
    server.closeAllConnections();
    server.close();
  });

  const request = (method, p, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () =>
          resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }),
        );
      });
      r.on("error", reject);
      r.end(body);
    });

  /** An event-stream client: next() resolves with the next `pending` event's data. */
  function sse() {
    const events = [];
    const waiters = [];
    let buf = "";
    const req = http.get({ host: "127.0.0.1", port, path: "/api/ui-events" }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (/^event: pending$/m.test(block)) {
            const data = JSON.parse(block.match(/^data: (.*)$/m)[1]);
            const w = waiters.shift();
            w ? w(data) : events.push(data);
          }
        }
      });
    });
    return {
      next: (ms = 8000) =>
        new Promise((resolve, reject) => {
          if (events.length) {
            return resolve(events.shift());
          }
          const t = setTimeout(() => reject(new Error("no pending event")), ms);
          waiters.push((d) => {
            clearTimeout(t);
            resolve(d);
          });
        }),
      /** The events received and not yet taken by next(). */
      queued: () => events.length,
      close: () => req.destroy(),
    };
  }

  it("GET, answer, 409 on the second answer, and the event stream on connect, answer and a tool write", async () => {
    const first = addItem(pdir, input(), Date.now());
    const page = sse();
    const onConnect = await page.next();
    assert.deepEqual(Object.keys(onConnect.areas), ["area-one"]);
    assert.equal(onConnect.areas["area-one"][0].id, first.item.id);

    const got = await request("GET", "/api/pending");
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, onConnect);

    const body = JSON.stringify({ area: "area-one", id: first.item.id, option: 1 });
    const answered = await request("POST", "/api/pending/answer", body);
    assert.equal(answered.status, 200);
    assert.deepEqual(answered.body, {
      ok: true,
      at: readArea(pdir, "area-one").items.find((i) => i.id === first.item.id).answer.at,
    });
    const afterAnswer = await page.next();
    assert.deepEqual(afterAnswer.areas, { "area-one": [] });
    assert.match(
      logs.at(-1),
      new RegExp(`^\\[pending\\] answered area=area-one id=${first.item.id} option=1 pages=1$`),
    );
    assert.ok(!logs.some((l) => l.includes("cheaper supplier")), "the log never holds the text");

    assert.deepEqual(await request("POST", "/api/pending/answer", body), {
      status: 409,
      body: { ok: false, why: "not-open" },
    });

    // a file the tool writes from outside the server; the event after the answer was the only one (the watch
    // saw the server's own write and found nothing new), or this would read that duplicate
    const second = addItem(pdir, input({ title: "The second question" }), Date.now());
    const afterTool = await page.next();
    assert.deepEqual(
      afterTool.areas["area-one"].map((i) => i.id),
      [second.item.id],
    );
    page.close();
  });

  it("answers 404, 400 and 405 on the wrong item, body or method; a hive request with no seat gets 400", async () => {
    const it1 = addItem(pdir, input({ title: "Third" }), Date.now());
    const post = (b) => request("POST", "/api/pending/answer", b);
    assert.equal(
      (await post(JSON.stringify({ area: "area-one", id: "n-none", option: 0 }))).status,
      404,
    );
    assert.equal(
      (await post(JSON.stringify({ area: "area-one", id: it1.item.id, option: 7 }))).status,
      400,
    );
    for (const bad of [
      "{nope",
      "[]",
      JSON.stringify({ area: "../x", id: it1.item.id, option: 0 }),
      JSON.stringify({ area: "area-one", id: it1.item.id }),
    ]) {
      const r = await post(bad);
      assert.equal(r.status, 400, bad);
      assert.deepEqual(r.body, { ok: false, why: "bad-body" });
    }
    assert.equal((await post("x".repeat(5000))).status, 413);
    assert.equal((await request("GET", "/api/pending/answer")).status, 405);
    assert.equal((await request("POST", "/api/pending", "{}")).status, 405);
    assert.equal(
      (await request("GET", "/api/pending", undefined, { "x-tinker-seat": "hive-none" })).status,
      400,
    );
    assert.equal(readArea(pdir, "area-one").items.find((i) => i.id === it1.item.id).state, "open");
  });

  // FORK 2026-12-08 (needs undo): a Discuss answer and the Undo of an answer, over HTTP.
  it("answer by discuss and undo it: the answer's time comes back, a stale or second undo is 409", async () => {
    const A = "area-undo";
    const post = (b) => request("POST", "/api/pending/answer", JSON.stringify(b));
    const item = addItem(pdir, input({ area: A, title: "Undo me" }), Date.now()).item;
    const ans = await post({ area: A, id: item.id, discuss: true });
    assert.equal(ans.status, 200);
    assert.equal(typeof ans.body.at, "string");
    assert.match(
      logs.at(-1),
      new RegExp(`^\\[pending\\] answered-discuss area=${A} id=${item.id} pages=\\d+$`),
    );
    assert.deepEqual(
      await post({ area: A, id: item.id, undo: true, at: "2020-01-01T00:00:00.000Z" }),
      {
        status: 409,
        body: { ok: false, why: "stale" },
      },
    );
    assert.deepEqual(await post({ area: A, id: item.id, undo: true, at: ans.body.at }), {
      status: 200,
      body: { ok: true },
    });
    assert.equal(readArea(pdir, A).items[0].round, 1);
    assert.deepEqual(await post({ area: A, id: item.id, undo: true, at: ans.body.at }), {
      status: 409,
      body: { ok: false, why: "not-answered" },
    });
    for (const bad of [
      { area: A, id: item.id, discuss: true, option: 0 },
      { area: A, id: item.id, undo: true },
      { area: A, id: item.id, undo: true, at: ans.body.at, option: 1 },
      { area: A, id: item.id, discuss: false },
      { area: A, id: item.id, option: 0, undo: false },
    ]) {
      assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
    }
    const opt = await post({ area: A, id: item.id, option: 1 });
    assert.equal(opt.status, 200);
    assert.equal(readArea(pdir, A).items[0].answer.text, "Wait a week for the cheaper supplier.");
  });

  // FORK 2026-12-06 (report acts): the Read marks travel with the pending event.
  it("GET and the event carry the Read marks; POST read on and off sends ONE event per change", async () => {
    const S = "agent:main:tinker:mega-one";
    const post = (b) => request("POST", "/api/pending/read", JSON.stringify(b));
    const page = sse();
    const onConnect = await page.next();
    assert.deepEqual(onConnect.read, {});
    assert.ok(onConnect.areas, "the areas stay beside the marks");

    assert.deepEqual(await post({ session: S, key: "run-1:0", read: true }), {
      status: 200,
      body: { ok: true },
    });
    const on = await page.next();
    assert.deepEqual(on.read, { [S]: ["run-1:0"] });
    assert.deepEqual(on.areas, onConnect.areas);
    assert.equal(logs.at(-1), "[pending] read session=ker:mega-one on pages=1");
    assert.deepEqual((await request("GET", "/api/pending")).body, on);

    // the watch sees the server's own write; past its debounce no second event came
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(page.queued(), 0, "one event per change, not two");

    // the same mark again changes nothing and sends nothing
    assert.equal((await post({ session: S, key: "run-1:0", read: true })).status, 200);
    assert.equal(logs.at(-1), "[pending] read session=ker:mega-one on pages=0");
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(page.queued(), 0);

    assert.deepEqual(await post({ session: S, key: "run-1:0", read: false }), {
      status: 200,
      body: { ok: true },
    });
    assert.deepEqual((await page.next()).read, {});
    assert.equal(logs.at(-1), "[pending] read session=ker:mega-one off pages=1");
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(page.queued(), 0, "one event per change, not two");

    // a mark set from outside the server reaches the page by the watch
    assert.equal(setRead(pdir, S, "run-7:2", true, Date.now()).changed, true);
    assert.deepEqual((await page.next()).read, { [S]: ["run-7:2"] });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(page.queued(), 0);
    page.close();
  });

  // FORK 2026-12-13 (response receipts): the receipt route, and a Dismiss that is also his read receipt.
  it("POST receipt: glimpsed, read, none; one event per change; the same id twice writes once", async () => {
    const S = "agent:main:tinker:mega-rc";
    const post = (b, h) => request("POST", "/api/pending/receipt", JSON.stringify(b), h);
    const page = sse();
    const onConnect = await page.next();
    assert.ok(onConnect.receipts && typeof onConnect.receipts === "object");
    assert.deepEqual(await post({ session: S, key: "rp:a", state: "glimpsed", id: "g-00000001" }), {
      status: 200,
      body: { ok: true, state: "glimpsed" },
    });
    assert.equal((await page.next()).receipts[S]["rp:a"].state, "glimpsed");
    assert.match(logs.at(-1), /^\[pending\] receipt session=\S+ glimpsed now=glimpsed pages=1$/);
    // a resend of the same write: ok, nothing changed, no event
    assert.deepEqual(await post({ session: S, key: "rp:a", state: "glimpsed", id: "g-00000001" }), {
      status: 200,
      body: { ok: true, state: "glimpsed" },
    });
    assert.match(logs.at(-1), / repeat pages=0$/);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(page.queued(), 0);
    assert.equal(
      (await post({ session: S, key: "rp:a", state: "read", id: "r-00000001" })).body.state,
      "read",
    );
    assert.equal((await page.next()).receipts[S]["rp:a"].state, "read");
    // the Undo of the tick goes back to the glimpse
    assert.equal(
      (await post({ session: S, key: "rp:a", state: "none", id: "n-00000001" })).body.state,
      "glimpsed",
    );
    assert.equal((await page.next()).receipts[S]["rp:a"].state, "glimpsed");
    // the seat that sent it is the receipt's user
    await post(
      { session: S, key: "rp:s", state: "read", id: "s-00000001" },
      { "x-tinker-seat": "seat-9" },
    );
    const raw = JSON.parse(fs.readFileSync(path.join(pdir, "_receipts.json"), "utf8"));
    assert.equal(raw.receipts[S]["rp:s"].user, "seat-9");
    assert.equal(raw.receipts[S]["rp:s"].by, "owner");
    await page.next();
    page.close();
  });

  it("POST read on (his Dismiss) also writes his read receipt; read off keeps it; a butler fold writes none", async () => {
    const S = "agent:main:tinker:mega-dm";
    const read = (b) => request("POST", "/api/pending/read", JSON.stringify(b));
    setRead(pdir, S, "rp:butler", true, Date.now(), { by: "butler", why: "answered" });
    assert.equal(readReceipts(pdir)[S], undefined, "the butler's fold is not his receipt");
    assert.equal((await read({ session: S, key: "rp:d", read: true })).status, 200);
    assert.equal(readReceipts(pdir)[S]["rp:d"].state, "read");
    assert.equal((await read({ session: S, key: "rp:d", read: false })).status, 200);
    assert.equal(readReceipts(pdir)[S]["rp:d"].state, "read", "opening the fold keeps the tick");
    assert.equal(readMarks(pdir)[S]?.includes("rp:d") ?? false, false, "the fold is gone");
  });

  it("the receipt route answers 400 on a bad body, 405 on GET", async () => {
    const post = (b) => request("POST", "/api/pending/receipt", b);
    for (const bad of [
      "{nope",
      "null",
      JSON.stringify({ session: "agent:main:x", key: "k", state: "read" }),
      JSON.stringify({ session: "agent:main:x", key: "k", state: "seen", id: "i-00000001" }),
      JSON.stringify({ session: "", key: "k", state: "read", id: "i-00000001" }),
      JSON.stringify({ session: "agent:main:x", key: "a/b", state: "read", id: "i-00000001" }),
      JSON.stringify({ session: "agent:main:x", key: "k", state: "read", id: "bad id!" }),
    ]) {
      const r = await post(bad);
      assert.equal(r.status, 400, bad);
      assert.deepEqual(r.body, { ok: false, why: "bad-body" });
    }
    assert.equal((await request("GET", "/api/pending/receipt")).status, 405);
  });

  it("the read route answers 400 on a bad body, 413 when too large, 405 on GET, and keeps the key out of the log", async () => {
    const post = (b) => request("POST", "/api/pending/read", b);
    const before = readMarks(pdir);
    for (const bad of [
      "{nope",
      "[]",
      "null",
      JSON.stringify({ session: "", key: "k", read: true }),
      JSON.stringify({ session: "s".repeat(301), key: "k", read: true }),
      JSON.stringify({ session: "agent:main:x", key: "a/b", read: true }),
      JSON.stringify({ session: "agent:main:x", key: "k".repeat(97), read: true }),
      JSON.stringify({ session: "agent:main:x", key: "k", read: "true" }),
      JSON.stringify({ session: "agent:main:x", key: "k" }),
    ]) {
      const r = await post(bad);
      assert.equal(r.status, 400, bad);
      assert.deepEqual(r.body, { ok: false, why: "bad-body" });
    }
    assert.equal((await post("x".repeat(5000))).status, 413);
    assert.equal((await request("GET", "/api/pending/read")).status, 405);
    assert.deepEqual(readMarks(pdir), before, "nothing was written");
    const key = "secretish-message-key-0123456789";
    assert.equal(
      (await post(JSON.stringify({ session: "agent:main:x", key, read: true }))).status,
      200,
    );
    assert.ok(!logs.some((l) => l.includes(key.slice(0, 13))), "the message key is never logged");
    assert.equal(
      (
        await request(
          "POST",
          "/api/pending/read",
          JSON.stringify({ session: "agent:main:x", key, read: true }),
          { "x-tinker-seat": "hive-none" },
        )
      ).status,
      400,
    );
  });

  it("the read route maps busy to 503", async () => {
    fs.mkdirSync(pdir, { recursive: true });
    const lock = path.join(pdir, "_read.json.lock");
    fs.writeFileSync(lock, "99999");
    try {
      const r = await request(
        "POST",
        "/api/pending/read",
        JSON.stringify({ session: "agent:main:x", key: "busy-1", read: true }),
      );
      assert.deepEqual(r, { status: 503, body: { ok: false, why: "busy" } });
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });

  // FORK 2026-12-06 (report acts, round 2): his Dismiss carries the report's title and task; `marks` says who.
  it("POST read keeps a title and a task, ignores a by, why or note, and `marks` reaches GET and the event", async () => {
    const S = "agent:main:tinker:mega-marks";
    const page = sse();
    await page.next();
    const r = await request(
      "POST",
      "/api/pending/read",
      JSON.stringify({
        session: S,
        key: "rp:x1",
        read: true,
        title: "Parts list\nordered",
        task: "Order the parts",
        by: "butler",
        why: "obsolete",
        note: "not his",
      }),
    );
    assert.deepEqual(r, { status: 200, body: { ok: true } });
    const ev = await page.next();
    const at = ev.marks[S]["rp:x1"].at;
    assert.ok(Number.isFinite(at));
    assert.deepEqual(ev.marks[S], {
      "rp:x1": { at, by: "owner", title: "Parts list ordered", task: "Order the parts" },
    });
    assert.deepEqual(ev.read[S], ["rp:x1"]);
    // a butler's mark set by the tool reaches the page with its reason
    setRead(pdir, S, "rp:x2", true, Date.now(), { by: "butler", why: "answered", title: "Inbox" });
    const ev2 = await page.next();
    assert.equal(ev2.marks[S]["rp:x2"].by, "butler");
    assert.equal(ev2.marks[S]["rp:x2"].why, "answered");
    const got = (await request("GET", "/api/pending")).body;
    assert.deepEqual(Object.keys(got), [
      "areas",
      "read",
      "marks",
      "dismissed",
      "hidden",
      "receipts",
      "topicDismissals",
    ]);
    assert.deepEqual(got.marks[S], ev2.marks[S]);
    // a title that is not a string is left out; the mark is still set
    assert.equal(
      (
        await request(
          "POST",
          "/api/pending/read",
          JSON.stringify({ session: S, key: "rp:x3", read: true, title: 7, task: null }),
        )
      ).status,
      200,
    );
    assert.deepEqual(readMarkInfo(pdir)[S]["rp:x3"], {
      at: readMarkInfo(pdir)[S]["rp:x3"].at,
      by: "owner",
    });
    page.close();
  });

  it("shares topic changes between pages without changing decisions or report receipts", async () => {
    const a = sse();
    const b = sse();
    const original = await a.next();
    await b.next();
    const area = "area-chat";
    const topic = "t-hello";
    const post = (body) =>
      request("POST", "/api/pending/dismiss", JSON.stringify({ area, ...body }));
    try {
      const start = Date.now();
      const fold = await post({ topic, dismissed: true });
      assert.equal(fold.status, 200);
      const closed = fold.body.topicDismissals;
      assert.ok(closed.areas[area][topic] >= start);
      assert.deepEqual(await a.next(), { ...original, topicDismissals: closed });
      assert.deepEqual((await b.next()).topicDismissals, closed);
      const other = await request("GET", "/api/pending", undefined, { "x-tinker-seat": "other" });
      assert.deepEqual(other.body.topicDismissals, { rev: 0, areas: {} });
      await post({ area: "another", topic, dismissed: true });
      await a.next();
      await b.next();
      const open = (await post({ topic, dismissed: false })).body.topicDismissals;
      assert.equal(open.areas[area][topic], 0);
      assert.ok(open.rev > closed.rev);
      assert.ok(open.areas.another[topic] > 0);
      assert.deepEqual((await b.next()).topicDismissals, open);
      assert.deepEqual((await a.next()).topicDismissals, open);
      const imported = (await post({ importTopics: { [topic]: 100, "t-unsorted": 500 } })).body
        .topicDismissals;
      assert.deepEqual(imported.areas[area], { [topic]: 0, "t-unsorted": 500 });
      assert.deepEqual((await request("GET", "/api/pending")).body.topicDismissals, imported);
      const latest = (await post({ topic: "t-unsorted", dismissed: true })).body.topicDismissals;
      assert.ok(latest.areas[area]["t-unsorted"] >= start);
      for (const bad of [
        { topic, id: "n-one", dismissed: true },
        { topic, guard: "g", dismissed: false },
        { topic, dismissed: "false" },
        { topic: "../abc", dismissed: true },
        { area: "_read", topic, dismissed: false },
        { importTopics: { [topic]: -1 } },
        { importTopics: { [topic]: 1 }, topic, dismissed: true },
      ]) {
        assert.equal((await post(bad)).status, 400);
      }
      assert.deepEqual((await request("GET", "/api/pending")).body.topicDismissals, latest);
    } finally {
      a.close();
      b.close();
    }
  });

  // FORK 2026-12-06 (need dismiss, C8): Dismiss on a card of the panel, and its undo, over HTTP.
  it("dismiss and restore a store item: 200, 409, 404, one event per change to every page, the log", async () => {
    const A = "area-dis";
    const post = (b) => request("POST", "/api/pending/dismiss", JSON.stringify(b));
    const item = addItem(pdir, input({ area: A, title: "Dismiss me" }), Date.now()).item;
    const page = sse();
    const other = sse();
    const onConnect = await page.next();
    await other.next();
    assert.deepEqual(onConnect.dismissed[A], []);
    assert.deepEqual(onConnect.hidden, {});
    assert.deepEqual(
      onConnect.areas[A].map((i) => i.id),
      [item.id],
    );

    const dis = await post({ area: A, id: item.id, dismissed: true });
    assert.equal(dis.status, 200);
    assert.deepEqual(Object.keys(dis.body), ["ok", "at"]);
    assert.equal(dis.body.ok, true);
    const ev = await page.next();
    assert.deepEqual(ev.areas[A], []);
    assert.deepEqual(
      ev.dismissed[A].map((i) => [i.id, i.state, typeof i.dismissed.at]),
      [[item.id, "dismissed", "string"]],
    );
    assert.deepEqual(await other.next(), ev, "a second page gets the same event");
    assert.equal(logs.at(-1), `[pending] dismissed area=${A} id=${item.id} pages=2`);
    assert.ok(!logs.some((l) => l.includes("Dismiss me")), "never a title in the log");
    assert.deepEqual((await request("GET", "/api/pending")).body, ev);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(page.queued(), 0, "one event per change, not two");

    // a second dismiss changes nothing and sends nothing
    assert.deepEqual(await post({ area: A, id: item.id, dismissed: true }), {
      status: 409,
      body: { ok: false, why: "not-open" },
    });
    assert.deepEqual(await post({ area: A, id: "n-none", dismissed: true }), {
      status: 404,
      body: { ok: false, why: "no-such" },
    });

    assert.deepEqual(await post({ area: A, id: item.id, dismissed: false }), {
      status: 200,
      body: { ok: true },
    });
    const back = await page.next();
    assert.deepEqual(back.areas[A], [item]);
    assert.deepEqual(back.dismissed[A], []);
    assert.equal(logs.at(-1), `[pending] restored area=${A} id=${item.id} pages=2`);
    assert.deepEqual(await post({ area: A, id: item.id, dismissed: false }), {
      status: 409,
      body: { ok: false, why: "not-dismissed" },
    });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(page.queued(), 0);
    page.close();
    other.close();
  });

  it("restore answers 409 full when the area holds its limit of open items", async () => {
    const A = "area-full";
    const d = addItem(pdir, input({ area: A, title: "Set aside" }), Date.now()).item;
    dismissItem(pdir, A, d.id, Date.now());
    for (let i = 0; i < LIMITS.openPerArea; i++) {
      addItem(pdir, input({ area: A, title: `Question ${i}` }), Date.now());
    }
    assert.deepEqual(
      await request(
        "POST",
        "/api/pending/dismiss",
        JSON.stringify({ area: A, id: d.id, dismissed: false }),
      ),
      { status: 409, body: { ok: false, why: "full" } },
    );
  });

  it("GET gives the items dismissed in the last 48 hours, newest first, as whole items", async () => {
    const A = "area-old";
    const now = Date.now();
    const ids = ["One", "Two", "Three"].map(
      (title) => addItem(pdir, input({ area: A, title }), now - 60 * 3_600_000).item.id,
    );
    dismissItem(pdir, A, ids[0], now - 49 * 3_600_000);
    dismissItem(pdir, A, ids[1], now - 2 * 3_600_000);
    dismissItem(pdir, A, ids[2], now - 60_000);
    const got = (await request("GET", "/api/pending")).body;
    assert.deepEqual(
      got.dismissed[A].map((i) => i.id),
      [ids[2], ids[1]],
    );
    assert.equal(got.dismissed[A][0].title, "Three");
    assert.equal(got.dismissed[A][0].options.length, 2);
    assert.deepEqual(got.areas[A], []);
  });

  it("an item reopened with `again` reaches the page with its again", async () => {
    const A = "area-again";
    const d = addItem(pdir, input({ area: A }), Date.now()).item;
    dismissItem(pdir, A, d.id, Date.now());
    addItem(pdir, input({ area: A, again: "It blocks the order now." }), Date.now());
    const got = (await request("GET", "/api/pending")).body;
    assert.equal(got.areas[A][0].id, d.id);
    assert.equal(got.areas[A][0].again, "It blocks the order now.");
  });

  it("hide and show a guard's card: 200, one event per change, none when nothing changes, the log", async () => {
    const A = "area-guard";
    const post = (b) => request("POST", "/api/pending/dismiss", JSON.stringify(b));
    const page = sse();
    const first = await page.next();
    const hide = {
      area: A,
      guard: "aegis:42",
      dismissed: true,
      ticket: TICKET,
      title: "Run the migration",
    };
    assert.deepEqual(await post(hide), { status: 200, body: { ok: true } });
    const ev = await page.next();
    assert.deepEqual(Object.keys(ev.hidden[A]), ["aegis:42"]);
    assert.equal(ev.hidden[A]["aegis:42"].ticket, TICKET);
    assert.equal(ev.hidden[A]["aegis:42"].title, "Run the migration");
    assert.match(ev.hidden[A]["aegis:42"].at, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(ev.areas, first.areas, "nothing else moved");
    assert.equal(logs.at(-1), `[pending] guard-hidden area=${A} id=aegis:42 pages=1`);
    assert.ok(!logs.some((l) => l.includes("Run the migration")));
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(page.queued(), 0, "one event per change, not two");

    // the same hide again: 200, no event
    assert.deepEqual(await post(hide), { status: 200, body: { ok: true } });
    assert.equal(logs.at(-1), `[pending] guard-hidden area=${A} id=aegis:42 pages=0`);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(page.queued(), 0);

    assert.deepEqual(await post({ area: A, guard: "aegis:42", dismissed: false }), {
      status: 200,
      body: { ok: true },
    });
    assert.deepEqual((await page.next()).hidden, {});
    assert.equal(logs.at(-1), `[pending] guard-shown area=${A} id=aegis:42 pages=1`);
    assert.deepEqual(await post({ area: A, guard: "aegis:42", dismissed: false }), {
      status: 200,
      body: { ok: true },
    });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(page.queued(), 0, "showing a shown card sends nothing");
    page.close();
  });

  it("the dismiss route answers 400 on a bad body, 413 when too large, 405 on GET", async () => {
    const post = (b) => request("POST", "/api/pending/dismiss", b);
    const id = addItem(pdir, input({ area: "area-bad", title: "Stays open" }), Date.now()).item.id;
    for (const bad of [
      "{nope",
      "[]",
      "null",
      JSON.stringify({ area: "area-bad", id }),
      JSON.stringify({ area: "area-bad", id, dismissed: "true" }),
      JSON.stringify({ area: "../x", id, dismissed: true }),
      JSON.stringify({ area: "area-bad", id: "", dismissed: true }),
      JSON.stringify({ area: "area-bad", id, guard: "g", dismissed: true, ticket: TICKET }),
      JSON.stringify({ area: "area-bad", guard: "a/b", dismissed: true, ticket: TICKET }),
      JSON.stringify({ area: "area-bad", guard: "g", dismissed: true }),
      JSON.stringify({ area: "area-bad", guard: "g", dismissed: true, ticket: "" }),
      JSON.stringify({ area: "area-bad", dismissed: true }),
    ]) {
      const r = await post(bad);
      assert.equal(r.status, 400, bad);
      assert.deepEqual(r.body, { ok: false, why: "bad-body" }, bad);
    }
    assert.equal((await post("x".repeat(5000))).status, 413);
    assert.equal((await request("GET", "/api/pending/dismiss")).status, 405);
    assert.equal(readArea(pdir, "area-bad").items[0].state, "open");
    assert.equal(hiddenGuards(pdir)["area-bad"], undefined);
  });

  it("the periodic check alone carries a change the watch did not report", async () => {
    const desk = path.join(tmp, "poll", "tinker-ui-state.json");
    const d2 = pendingDirFor(desk);
    // the watch's debounce is pushed past the test, so only the check every 100 ms can see the write
    const api2 = createPendingApi({
      deskFileForSeat: () => desk,
      seatOf: () => null,
      pollMs: 100,
      debounceMs: 60_000,
    });
    const chunks = [];
    const res = { write: (s) => chunks.push(s), on: () => undefined };
    api2.pageOpened({ res, seat: null });
    assert.equal(chunks.length, 1);
    assert.match(
      chunks[0],
      /^event: pending\ndata: \{"areas":\{\},"read":\{\},"marks":\{\},"dismissed":\{\},"hidden":\{\},"receipts":\{\},"topicDismissals":\{"rev":0,"areas":\{\}\}\}\n\n$/,
    );
    addItem(d2, input(), Date.now());
    const t0 = Date.now();
    while (chunks.length < 2 && Date.now() - t0 < 3000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(chunks.length, 2);
    assert.match(chunks[1], /"title":"The parts list"/);
    // and a Read mark set outside the server, the same way
    setRead(d2, "agent:main:tinker:mega-one", "run-1:0", true, Date.now());
    const t1 = Date.now();
    while (chunks.length < 3 && Date.now() - t1 < 3000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(chunks.length, 3);
    assert.match(chunks[2], /"read":\{"agent:main:tinker:mega-one":\["run-1:0"\]\}/);
    // C8: a guard card hidden outside the server, the same way (the fingerprint covers _hidden.json)
    hideGuard(d2, "area-one", "g-1", { ticket: TICKET, title: "A held step" }, Date.now());
    const t2 = Date.now();
    while (chunks.length < 4 && Date.now() - t2 < 3000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    api2.close();
    assert.equal(chunks.length, 4);
    assert.match(
      chunks[3],
      /"hidden":\{"area-one":\{"g-1":\{"at":"[^"]+","ticket":"agent:main:tinker:parts","title":"A held step"\}\}\}/,
    );
  });
});
