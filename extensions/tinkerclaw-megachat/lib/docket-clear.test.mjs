// node --test extensions/tinkerclaw-megachat/lib/docket-clear.test.mjs
// The Docket's clearing pass: each outcome on its proof, every "never", Undo, and a joined id that opens its new card.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runPass } from "../cli/docket-clear.mjs";
import { branchesIn, planClearing, waitsForHim } from "./docket-clear.mjs";
import * as T from "./task-cards.mjs";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const A = "tinkerclaw";
let data;
let dir;
const IDLE = () => ({ busy: false, job: false });

beforeEach(() => {
  data = fs.mkdtempSync(path.join(os.tmpdir(), "docket-clear-"));
  dir = path.join(data, "task-cards");
  fs.mkdirSync(dir);
});
afterEach(() => fs.rmSync(data, { recursive: true, force: true }));

const ticket = (k) => ({ key: `agent:main:tinker:${k}`, title: `ticket ${k}` });
function card(title, steps, at = NOW - 5 * DAY) {
  const c = T.addCard(dir, A, { title, by: "agent:main:butler" }, at);
  assert.equal(c.ok, true, c.why);
  for (const s of steps) {
    const r = T.addStep(
      dir,
      A,
      c.card.id,
      { label: s.label, ask: s.ask ?? s.label, ticket: s.ticket, state: "going" },
      at,
    );
    assert.equal(r.ok, true, r.why);
    if (s.state && s.state !== "going") {
      const ch = { state: s.state };
      if (s.state === "parked") {
        ch.waitsFor = s.waitsFor ?? "something";
      }
      if (s.state === "done") {
        ch.proof = s.proof ?? "shown";
      }
      if (s.state === "needs-you") {
        ch.need = s.need ?? "n-x";
      }
      const r2 = T.setStep(dir, A, c.card.id, r.step.id, ch, at);
      assert.equal(r2.ok, true, r2.why);
    }
  }
  return c.card.id;
}
const board = () => T.readBoard(dir, A).cards;
const plan = (facts = {}) =>
  planClearing({ cards: board(), facts: { live: IDLE, ...facts }, now: NOW });
const of = (d, id) => d.find((x) => x.id === id);

describe("outcomes", () => {
  it("closed: the ticket's last answer says merged into develop and develop has that merge", () => {
    const id = card("Make the slides", [
      { label: "Slides", ask: "make the slides for the talk", ticket: ticket("a") },
    ]);
    const facts = {
      merges: [{ sha: "abc1234567890", at: NOW - 2 * DAY, subject: "Merge feat/slides" }],
      final: () => ({
        at: NOW - 2 * DAY + 60_000,
        text: "Slides done. Merged into develop, branch deleted.",
      }),
    };
    const d = of(plan(facts), id);
    assert.equal(d.outcome, "closed");
    assert.equal(d.source.kind, "ticket");
    assert.match(d.source.ref, /Merged into develop/);
  });

  it("open: the same answer without a merge in develop is no proof", () => {
    const id = card("Make the slides", [{ label: "Slides", ticket: ticket("a") }]);
    const facts = { merges: [], final: () => ({ at: NOW - DAY, text: "Merged into develop." }) };
    assert.equal(of(plan(facts), id).outcome, "open");
  });

  it("open: an answer that says it is NOT merged", () => {
    const id = card("Make the slides", [{ label: "Slides", ticket: ticket("a") }]);
    const facts = {
      merges: [{ sha: "abc", at: NOW - 2 * DAY, subject: "Merge x" }],
      final: () => ({
        at: NOW - DAY,
        text: "Not merged into develop yet, merged into develop tomorrow.",
      }),
    };
    assert.equal(of(plan(facts), id).outcome, "open");
  });

  it("closed: a parked step waits for a branch that develop merged after it", () => {
    const id = card("Voice gate", [
      {
        label: "Speak after activity",
        state: "parked",
        waitsFor: "ticket mxbm merging voice-presence-gate",
      },
    ]);
    const facts = {
      merges: [
        { sha: "def4567890123", at: NOW - DAY, subject: "Merge voice-presence-gate: speak only" },
      ],
    };
    const d = of(plan(facts), id);
    assert.equal(d.outcome, "closed");
    assert.equal(d.source.kind, "merge");
    assert.equal(d.source.at, NOW - DAY);
  });

  it("closed: the same ask is done with proof on a newer card", () => {
    const id = card(
      "Old",
      [
        {
          label: "Harbor preview",
          ask: "enable print previews for both harbor and summit reports",
        },
      ],
      NOW - 9 * DAY,
    );
    card(
      "New",
      [
        {
          label: "Preview",
          ask: "enable print previews for both harbor and summit reports please",
          state: "done",
          proof: "Harbor and Summit render print previews",
        },
      ],
      NOW - DAY,
    );
    const d = of(plan(), id);
    assert.equal(d.outcome, "closed");
    assert.match(d.source.ref, /Harbor and Summit render print previews/);
  });

  it("joined: every open step is asked on a bigger card about the same subject; it joins that card", () => {
    const small = card("Business Central API skill c2ja", [
      {
        label: "Skill to read Business Central programmatically",
        state: "parked",
        waitsFor: "ORBIS IT app ID",
        ticket: ticket("c2ja"),
      },
    ]);
    const big = card("Business Central API reader 7rrq", [
      { label: "a", state: "done", ticket: ticket("7rrq") },
      {
        label: "Skill to read Business Central programmatically",
        state: "parked",
        waitsFor: "ORBIS IT app ID",
        ticket: ticket("7rrq"),
      },
    ]);
    const d = of(plan(), small);
    assert.equal(d.outcome, "joined");
    assert.equal(d.into, big);
    assert.equal(of(plan(), big).outcome, "open");
  });

  it("joined: the same worker's step on two cards joins, whatever the titles say", () => {
    const small = card("Odd name", [
      { label: "Ship the build", state: "parked", waitsFor: "the Mac", ticket: ticket("w") },
    ]);
    const big = card("Other words", [
      { label: "a", state: "done" },
      { label: "Ship the build", state: "parked", waitsFor: "the Mac", ticket: ticket("w") },
    ]);
    assert.equal(of(plan(), small).into, big);
  });

  it("open: identical instructions to different workers on unrelated subjects are separate jobs", () => {
    const wait = "Waiting for the shared preview server";
    const map = card("Atlas map legend", [
      {
        label: "Correct the scale indicator",
        state: "done",
        ticket: ticket("worker01"),
      },
      {
        label: "The server is ready, publish the revised preview",
        state: "parked",
        waitsFor: wait,
        ticket: ticket("worker01"),
      },
    ]);
    const menu = card("Orchard lunch menu", [
      { label: "a", state: "done", ticket: ticket("worker02") },
      { label: "b", state: "done", ticket: ticket("worker02") },
      {
        label: "The server is ready, publish the revised preview",
        state: "parked",
        waitsFor: wait,
        ticket: ticket("worker02"),
      },
    ]);
    const d = plan();
    assert.deepEqual([of(d, map).outcome, of(d, menu).outcome], ["open", "open"]);
  });

  it("open: no proof", () => {
    const id = card("Something", [{ label: "do a thing", ticket: ticket("z") }]);
    const d = of(plan({ final: () => null }), id);
    assert.deepEqual([d.outcome, d.why], ["open", "no proof found"]);
  });
});

describe("to check: filled in afterwards, every ask done", () => {
  const unchecked = (id) => {
    const doc = JSON.parse(fs.readFileSync(path.join(dir, `${A}.json`), "utf8"));
    doc.cards.find((c) => c.id === id).unchecked = true;
    fs.writeFileSync(path.join(dir, `${A}.json`), JSON.stringify(doc));
  };
  const commit = (map) => (sha) => map[sha] ?? null;

  it("closed: every proof holds and its commits are in develop; the source is dated", () => {
    const id = card("Gantt page", [
      { label: "Draw it", state: "done", proof: "merged 9519db95e8fe into develop" },
      { label: "Colours", state: "done", proof: "same as the board" },
    ]);
    unchecked(id);
    const d = of(
      plan({ commit: commit({ "9519db95e8fe": { inDevelop: true, at: NOW - DAY } }) }),
      id,
    );
    assert.equal(d.outcome, "closed");
    assert.match(d.why, /all 2 asks are done with proof; its commit is in develop/);
    assert.equal(d.source.kind, "proof");
    assert.ok(Number.isFinite(d.source.at));
  });

  it("open: a commit of its proof is not in develop; a hex word that is no commit counts for nothing", () => {
    const id = card("Panel", [
      { label: "x", state: "done", proof: "a1b2c3d4e5f6 and 04ae9a224f5a4de8" },
    ]);
    unchecked(id);
    const d = of(plan({ commit: commit({ a1b2c3d4e5f6: { inDevelop: false, at: NOW } }) }), id);
    assert.deepEqual([d.outcome, d.why], ["open", "commit a1b2c3d4e5f is not in develop"]);
    const ok = of(plan({ commit: commit({ a1b2c3d4e5f6: { inDevelop: true, at: NOW } }) }), id);
    assert.equal(ok.outcome, "closed");
  });

  it("a butler's reopen: answered when a step was finished after it, else left alone", () => {
    const id = card("Budget panel", [{ label: "x", state: "done", proof: "shown" }], NOW - 3 * DAY);
    unchecked(id);
    const doc = JSON.parse(fs.readFileSync(path.join(dir, `${A}.json`), "utf8"));
    const c = doc.cards.find((x) => x.id === id);
    c.reopened = [{ at: NOW - DAY, why: "Triage: s1 sent again" }];
    fs.writeFileSync(path.join(dir, `${A}.json`), JSON.stringify(doc));
    assert.equal(of(plan(), id), undefined);
    c.steps[0].changedAt = NOW - DAY + 15 * 60_000;
    fs.writeFileSync(path.join(dir, `${A}.json`), JSON.stringify(doc));
    assert.equal(of(plan(), id).outcome, "closed");
  });

  it("left alone: a checked card, a card he kept, a card whose worker runs, and no commit lookup", () => {
    const checked = card("Checked", [{ label: "x", state: "done", proof: "shown" }]);
    const runs = card("Runs", [{ label: "x", state: "done", proof: "shown", ticket: ticket("r") }]);
    unchecked(runs);
    const named = card("Named", [{ label: "x", state: "done", proof: "commit a1b2c3d4e5f6" }]);
    unchecked(named);
    const d = plan({ live: (k) => ({ busy: k.endsWith(":r"), job: false }) });
    assert.equal(of(d, checked), undefined);
    assert.equal(of(d, runs), undefined);
    assert.deepEqual(
      [of(d, named).outcome, of(d, named).why],
      ["open", "its commits were not looked up"],
    );
  });
});

describe("never", () => {
  const twins = () => {
    const small = card("Build copy", [
      { label: "Same ask here", state: "parked", waitsFor: "the build" },
    ]);
    card("Build main", [
      { label: "x", state: "done" },
      { label: "Same ask here", state: "parked", waitsFor: "the build" },
    ]);
    return small;
  };

  it("a card that waits for him: needs-you, a decision, a wait on him", () => {
    assert.equal(waitsForHim({ state: "needs-you" }), true);
    assert.equal(waitsForHim({ state: "going", need: "n-1" }), true);
    assert.equal(waitsForHim({ state: "parked", waitsFor: "his Allow on the commit" }), true);
    assert.equal(
      waitsForHim({ state: "parked", waitsFor: "Owner hears it on the flip phone" }),
      true,
    );
    assert.equal(waitsForHim({ state: "parked", waitsFor: "the nightly build" }), false);
    const small = card("Windows", [{ label: "Native app", state: "needs-you", need: "n-w" }]);
    card("Windows 2", [
      { label: "a", state: "done" },
      { label: "Native app", state: "needs-you", need: "n-w" },
    ]);
    const d = of(plan({ merges: [] }), small);
    assert.deepEqual([d.outcome, d.why], ["open", "waits for you"]);
  });

  it("a card he dismissed is not even looked at", () => {
    const small = twins();
    T.dismissCard(dir, A, small, NOW);
    assert.equal(of(plan(), small), undefined);
  });

  it("a card he restored by hand is never touched", () => {
    const small = twins();
    T.dismissCard(dir, A, small, NOW - HOUR);
    T.restoreCard(dir, A, small, NOW);
    assert.deepEqual(
      [of(plan(), small).outcome, of(plan(), small).why],
      ["open", "you kept it open"],
    );
  });

  it("a card a butler reopened is never touched", () => {
    const small = twins();
    T.dismissCard(dir, A, small, NOW - HOUR);
    T.reopenCard(dir, A, small, "he asked again", NOW);
    assert.equal(of(plan(), small).why, "reopened on request");
  });

  it("a card whose worker runs now", () => {
    const id = card("Running", [{ label: "Slides", ticket: ticket("busy") }]);
    const facts = {
      live: () => ({ busy: true, job: false }),
      merges: [{ sha: "a", at: NOW - DAY, subject: "Merge" }],
      final: () => ({ at: NOW - DAY + 1, text: "merged into develop" }),
    };
    assert.equal(
      of(planClearing({ cards: board(), facts, now: NOW }), id).why,
      "its worker runs now",
    );
  });

  it("no card or step is ever deleted, no step state changes; the store refuses a dismissed or kept card", () => {
    const small = twins();
    const before = JSON.stringify(board().map((c) => c.steps.map((s) => s.state)));
    runPass({ data, areas: [A], write: false, facts: { live: IDLE }, now: NOW });
    assert.equal(JSON.stringify(board().map((c) => c.steps.map((s) => s.state))), before);
    T.dismissCard(dir, A, small, NOW);
    const src = { kind: "board", ref: "x", at: NOW };
    assert.equal(T.clearCard(dir, A, small, { why: "w", source: src }, NOW).why, "dismissed");
    T.restoreCard(dir, A, small, NOW);
    assert.equal(T.clearCard(dir, A, small, { why: "w", source: src }, NOW).why, "kept-open");
    assert.equal(board().length, 2);
  });
});

describe("writing, Undo, modes", () => {
  it("dry run changes nothing; a switched-on area writes, with the reason and the source", () => {
    const small = card("Build copy", [
      { label: "Same ask here", state: "parked", waitsFor: "the build" },
    ]);
    const big = card("Build main", [
      { label: "x", state: "done" },
      { label: "Same ask here", state: "parked", waitsFor: "the build" },
    ]);
    const raw = fs.readFileSync(path.join(dir, `${A}.json`), "utf8");
    let rec = runPass({ data, areas: [A], write: true, facts: { live: IDLE }, now: NOW });
    assert.equal(rec.areas[A].mode, "dry");
    assert.equal(rec.areas[A].joined, 1);
    assert.equal(fs.readFileSync(path.join(dir, `${A}.json`), "utf8"), raw);
    fs.writeFileSync(path.join(dir, "_clearing.json"), JSON.stringify({ v: 1, on: [A] }));
    rec = runPass({ data, areas: [A], write: true, facts: { live: IDLE }, now: NOW });
    assert.equal(rec.areas[A].mode, "on");
    const s = board().find((c) => c.id === small);
    assert.equal(s.cleared.outcome, "joined");
    assert.equal(s.cleared.into, big);
    assert.equal(s.steps.length, 0);
    const b = board().find((c) => c.id === big);
    assert.equal(b.steps.length, 3);
    assert.deepEqual(b.steps[2].from, { card: small, step: "s1" });
    assert.equal(b.steps[2].state, "parked");
    // the old id opens the new card
    assert.equal(T.findCard(dir, small).card.id, big);
    assert.equal(T.findCard(dir, small).joinedFrom, small);
    assert.equal(T.findCard(dir, small, { follow: false }).card.id, small);
    // the work goes on the card it joined; a write on the joined card is refused
    assert.equal(T.addStep(dir, A, small, { label: "more" }, NOW).why, "joined");
    // the feed: out of the work, in the page's fold
    const areas = [{ id: A, name: A }];
    assert.equal(
      T.boardFeed({ dir, areas, area: A, now: NOW, live: IDLE }).cards.some((c) => c.id === small),
      false,
    );
    const page = T.boardFeed({ dir, areas, area: A, now: NOW, live: IDLE, withCleared: true });
    const fc = page.cards.find((c) => c.id === small);
    assert.equal(fc.cleared.outcome, "joined");
    assert.equal(fc.cleared.before, undefined);
    assert.match(fs.readFileSync(path.join(dir, "_clearing-log.jsonl"), "utf8"), /"act":"joined"/);
  });

  it("Undo puts a joined card back exactly as it was, takes its steps back, and keeps it open for good", () => {
    const small = card("Build copy", [
      { label: "Same ask here", state: "parked", waitsFor: "the build" },
    ]);
    const big = card("Build main", [
      { label: "x", state: "done" },
      { label: "Same ask here", state: "parked", waitsFor: "the build" },
    ]);
    const was = board();
    const src = { kind: "board", ref: "x", at: NOW };
    assert.equal(T.joinCards(dir, A, small, big, { why: "same", source: src }, NOW).ok, true);
    assert.equal(T.undoClear(dir, A, small, NOW + 1).ok, true);
    const now = board();
    const strip = (c) => ({ ...c, keepOpen: null, cleared: null });
    assert.deepEqual(now.map(strip), was.map(strip));
    assert.equal(now.find((c) => c.id === small).keepOpen, NOW + 1);
    assert.equal(of(plan(), small).why, "you kept it open");
  });

  it("Undo of a closed card; a closed card that gets work is open again", () => {
    const id = card("Old", [{ label: "Do it", state: "parked", waitsFor: "the build" }]);
    const src = { kind: "merge", ref: "abc Merge x", at: NOW - HOUR };
    assert.equal(T.clearCard(dir, A, id, { why: "Done: x merged", source: src }, NOW).ok, true);
    assert.equal(board()[0].cleared.source.ref, "abc Merge x");
    assert.equal(T.undoClear(dir, A, id, NOW).ok, true);
    assert.equal(board()[0].cleared, null);
    const id2 = card("Other", [{ label: "Do that", state: "parked", waitsFor: "the build" }]);
    T.clearCard(dir, A, id2, { why: "Done", source: src }, NOW);
    T.addStep(dir, A, id2, { label: "again" }, NOW + 5);
    assert.equal(board().find((c) => c.id === id2).cleared, null);
  });

  it("branch words in a wait", () => {
    assert.deepEqual(branchesIn("ticket x merging voice-presence-gate and feat/docket-clear"), [
      "voice-presence-gate",
      "feat/docket-clear",
    ]);
    assert.deepEqual(branchesIn("Robin's Mac back on Tailscale"), []);
  });
});
