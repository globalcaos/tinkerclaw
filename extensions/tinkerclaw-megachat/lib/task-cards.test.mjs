// node --test extensions/tinkerclaw-megachat/lib/task-cards.test.mjs
// The Tasks panel's store (one file per area), its limits, its lock, dropped and the feed, against a temp directory.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { stuckGroups } from "./stuck-guard.mjs";
import * as T from "./task-cards.mjs";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const A = "alpha";
const IDLE = () => ({ busy: false, lastAt: null, job: false });
let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-cards-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const card = (title = "Make the slides", now = NOW, area = A) => {
  const r = T.addCard(dir, area, { title, by: "agent:main:butler" }, now);
  assert.equal(r.ok, true, r.why);
  return r.card;
};
const step = (cardId, input = {}, now = NOW, area = A) => {
  const r = T.addStep(
    dir,
    area,
    cardId,
    { label: "Draft", ask: "draft the slides", ...input },
    now,
  );
  assert.equal(r.ok, true, r.why);
  return r.step;
};
const stored = (id, area = A) => T.readBoard(dir, area).cards.find((c) => c.id === id);
const writeBoard = (area, cards) =>
  fs.writeFileSync(path.join(dir, `${area}.json`), JSON.stringify({ v: 1, area, cards }));
const fail = (r, why) => assert.deepEqual(r, { ok: false, why });

describe("paths and constants", () => {
  it("the dir sits beside the desk file", () => {
    assert.equal(T.taskCardsDirFor("/x/y/desk.json"), "/x/y/task-cards");
  });
  it("limits and lists", () => {
    assert.equal(T.LIMITS.title, 60);
    assert.equal(T.LIMITS.line, 140);
    assert.equal(T.LIMITS.cards, 300);
    assert.equal(T.DROP_AMBER_MS, 30 * MIN);
    assert.equal(T.DROP_RED_MS, 2 * HOUR);
    assert.equal(T.DONE_KEEP_MS, 14 * DAY);
    assert.deepEqual([...T.LINK_KINDS], ["doc", "page", "app", "picture", "draft", "answer"]);
    assert.equal(T.STEP_STATES.length, 6);
  });
});

describe("parseLink", () => {
  it("a file path", () => {
    assert.deepEqual(T.parseLink("doc|Open the presentation|/home/x/a.pdf"), {
      kind: "doc",
      label: "Open the presentation",
      href: "/home/x/a.pdf",
    });
  });
  it("a URL, a ~/ path, a page-relative URL", () => {
    assert.equal(
      T.parseLink("page|Site|https://example.com/a?b=1|2").href,
      "https://example.com/a?b=1|2",
    );
    assert.equal(T.parseLink("picture|Pic|~/pics/a.png").href, "~/pics/a.png");
    assert.equal(T.parseLink("app|Board|/tinker/board").href, "/tinker/board");
  });
  it("url is stored as page", () => {
    assert.deepEqual(T.parseLink("url|Open AlfaBeacon|https://alfabeacon.com/"), {
      kind: "page",
      label: "Open AlfaBeacon",
      href: "https://alfabeacon.com/",
    });
  });
  // 2026-12-23: these words were refused 25 times in nine days, and each call was made again.
  it("image, file, pdf, document and web are stored as the kind they mean", () => {
    for (const [word, kind] of [
      ["image", "picture"],
      ["file", "doc"],
      ["PDF", "doc"],
      ["document", "doc"],
      ["web", "page"],
    ]) {
      assert.deepEqual(T.parseLink(`${word}|The plan|/srv/plan`), {
        kind,
        label: "The plan",
        href: "/srv/plan",
      });
    }
  });
  it("refuses a bad kind, javascript:, //host, a relative path, a long label, missing parts", () => {
    assert.equal(T.parseLink("movie|X|/a"), null);
    assert.equal(T.parseLink("doc|X|javascript:alert(1)"), null);
    assert.equal(T.parseLink("doc|X|//evil.example/a"), null);
    assert.equal(T.parseLink("doc|X|a/b.pdf"), null);
    assert.equal(T.parseLink(`doc|${"x".repeat(61)}|/a`), null);
    assert.equal(T.parseLink("doc|/a"), null);
    assert.equal(T.parseLink("doc||/a"), null);
  });
});

describe("addCard", () => {
  it("makes a card with a t- id and every field", () => {
    const c = card();
    assert.match(c.id, /^t-[0-9a-z]+$/);
    assert.equal(c.id.slice(2, -4), NOW.toString(36));
    assert.deepEqual(
      { ...c, id: "" },
      {
        id: "",
        area: A,
        title: "Make the slides",
        line: "",
        lineAt: null,
        link: null,
        steps: [],
        createdAt: NOW,
        changedAt: NOW,
        doneAt: null,
        dismissedAt: null,
        dismissedBy: null,
        unchecked: false,
        dropped: null,
        by: "agent:main:butler",
        icon: "",
        color: T.subjectColor(c.id),
        reopened: [],
        discussed: [],
        cleared: null,
        keepOpen: null,
      },
    );
    assert.deepEqual(T.readBoard(dir, A).cards[0], c);
    assert.deepEqual(T.areasOf(dir), [A]);
  });
  it("keeps a link and unchecked", () => {
    const link = { kind: "doc", label: "Open", href: "/a.pdf" };
    const r = T.addCard(dir, A, { title: "T", link, by: "k", unchecked: true }, NOW);
    assert.deepEqual(r.card.link, link);
    assert.equal(r.card.unchecked, true);
  });
  it("refuses a long title (not cut), an empty one, a bad link, a bad area", () => {
    fail(T.addCard(dir, A, { title: "x".repeat(61), by: "k" }, NOW), "too-long");
    assert.equal(T.addCard(dir, A, { title: "x".repeat(60), by: "k" }, NOW).ok, true);
    fail(T.addCard(dir, A, { title: "  ", by: "k" }, NOW), "empty");
    fail(
      T.addCard(
        dir,
        A,
        { title: "T", by: "k", link: { kind: "doc", label: "L", href: "javascript:x" } },
        NOW,
      ),
      "bad-link",
    );
    fail(T.addCard(dir, "Bad Area", { title: "T", by: "k" }, NOW), "bad-area");
  });
  it("a full board of open cards refuses with full", () => {
    writeBoard(
      A,
      Array.from({ length: 300 }, (_, i) => ({
        id: `t-${i}`,
        title: "T",
        steps: [],
        createdAt: NOW,
        changedAt: NOW,
      })),
    );
    fail(T.addCard(dir, A, { title: "One more", by: "k" }, NOW), "full");
  });
  it("a full board with a done card makes room by removing the oldest done", () => {
    const cards = Array.from({ length: 300 }, (_, i) => ({
      id: `t-${i}`,
      title: "T",
      steps: [],
      createdAt: NOW,
      changedAt: NOW,
    }));
    cards[5].doneAt = NOW - 2 * DAY;
    cards[9].doneAt = NOW - 3 * DAY;
    writeBoard(A, cards);
    assert.equal(T.addCard(dir, A, { title: "One more", by: "k" }, NOW).ok, true);
    const ids = T.readBoard(dir, A).cards.map((c) => c.id);
    assert.equal(ids.length, 300);
    assert.equal(ids.includes("t-9"), false);
    assert.equal(ids.includes("t-5"), true);
  });
});

describe("addStep", () => {
  it("numbers steps s1, s2 and after a removal the next id is still unique", () => {
    const c = card();
    assert.equal(step(c.id).id, "s1");
    const s2 = step(c.id, { ticket: { key: "agent:main:tk1", title: "Slides" } });
    assert.equal(s2.id, "s2");
    assert.deepEqual(s2, {
      id: "s2",
      label: "Draft",
      ask: "draft the slides",
      askedAt: NOW,
      asked: 1,
      state: "going",
      waitsFor: null,
      until: null,
      need: null,
      ticket: { key: "agent:main:tk1", title: "Slides" },
      proof: null,
      changedAt: NOW,
    });
    step(c.id);
    const raw = JSON.parse(fs.readFileSync(path.join(dir, `${A}.json`), "utf8"));
    raw.cards[0].steps = raw.cards[0].steps.filter((s) => s.id !== "s2");
    fs.writeFileSync(path.join(dir, `${A}.json`), JSON.stringify(raw));
    assert.equal(step(c.id).id, "s4");
    assert.deepEqual(
      stored(c.id).steps.map((s) => s.id),
      ["s1", "s3", "s4"],
    );
  });
  it("takes state, askedAt and asked", () => {
    const c = card();
    const s = step(c.id, { state: "todo", askedAt: NOW - 5, asked: 3 }, NOW + 1);
    assert.equal(s.state, "todo");
    assert.equal(s.askedAt, NOW - 5);
    assert.equal(s.asked, 3);
    assert.equal(stored(c.id).changedAt, NOW + 1);
  });
  it("refuses a long label, a long ask, a closed state, a bad ticket, no card, a 41st step", () => {
    const c = card();
    fail(T.addStep(dir, A, c.id, { label: "x".repeat(61), ask: "a" }, NOW), "too-long");
    fail(T.addStep(dir, A, c.id, { label: "L", ask: "a".repeat(4001) }, NOW), "too-long");
    fail(T.addStep(dir, A, c.id, { label: "L", ask: "a", state: "done" }, NOW), "bad-state");
    fail(
      T.addStep(dir, A, c.id, { label: "L", ask: "a", ticket: { title: "x" } }, NOW),
      "bad-ticket",
    );
    fail(T.addStep(dir, A, "t-nope", { label: "L", ask: "a" }, NOW), "no-such");
    for (let i = 0; i < 40; i++) {
      step(c.id);
    }
    fail(T.addStep(dir, A, c.id, { label: "L", ask: "a" }, NOW), "full");
  });
  it("a new step on a done card clears doneAt", () => {
    const c = card();
    step(c.id);
    T.setStep(dir, A, c.id, "s1", { state: "done", proof: "p" }, NOW);
    assert.equal(stored(c.id).doneAt, NOW);
    step(c.id);
    assert.equal(stored(c.id).doneAt, null);
  });
});

describe("setStep", () => {
  it("going, claimed, todo", () => {
    const c = card();
    step(c.id);
    for (const state of ["claimed", "todo", "going"]) {
      const r = T.setStep(dir, A, c.id, "s1", { state }, NOW + 7);
      assert.equal(r.ok, true);
      assert.equal(r.step.state, state);
      assert.equal(r.step.changedAt, NOW + 7);
      assert.equal(r.card.changedAt, NOW + 7);
    }
  });
  it("a claim may carry its own proof; a bare claim keeps none (FORK 2026-12-25)", () => {
    const c = card();
    step(c.id);
    let r = T.setStep(dir, A, c.id, "s1", { state: "claimed", proof: " tests 12/12 " }, NOW);
    assert.equal(r.ok, true);
    assert.equal(r.step.state, "claimed");
    assert.equal(r.step.proof, "tests 12/12");
    fail(
      T.setStep(dir, A, c.id, "s1", { state: "claimed", proof: "x".repeat(301) }, NOW),
      "too-long",
    );
    r = T.setStep(dir, A, c.id, "s1", { state: "claimed" }, NOW + 1);
    assert.equal(r.ok, true);
    assert.equal(r.step.proof, null);
    r = T.setStep(dir, A, c.id, "s1", { state: "going", proof: "ignored" }, NOW + 2);
    assert.equal(r.step.proof, null);
  });
  it("done needs proof; parked needs waitsFor; needs-you needs need", () => {
    const c = card();
    step(c.id);
    fail(T.setStep(dir, A, c.id, "s1", { state: "done" }, NOW), "no-proof");
    fail(T.setStep(dir, A, c.id, "s1", { state: "done", proof: " " }, NOW), "no-proof");
    fail(T.setStep(dir, A, c.id, "s1", { state: "done", proof: "x".repeat(301) }, NOW), "too-long");
    fail(T.setStep(dir, A, c.id, "s1", { state: "parked" }, NOW), "no-waits-for");
    fail(
      T.setStep(dir, A, c.id, "s1", { state: "parked", waitsFor: "x".repeat(201) }, NOW),
      "too-long",
    );
    fail(T.setStep(dir, A, c.id, "s1", { state: "needs-you" }, NOW), "no-need");
    fail(T.setStep(dir, A, c.id, "s1", { state: "gone" }, NOW), "bad-state");
    fail(T.setStep(dir, A, c.id, "s9", { state: "going" }, NOW), "no-such");
    fail(T.setStep(dir, A, "t-nope", "s1", { state: "going" }, NOW), "no-such");
    let r = T.setStep(
      dir,
      A,
      c.id,
      "s1",
      { state: "parked", waitsFor: "the delivery", until: NOW + DAY },
      NOW,
    );
    assert.equal(r.step.waitsFor, "the delivery");
    assert.equal(r.step.until, NOW + DAY);
    r = T.setStep(dir, A, c.id, "s1", { state: "needs-you", need: "n-abc" }, NOW);
    assert.equal(r.step.need, "n-abc");
    assert.equal(r.step.waitsFor, null);
    assert.equal(r.step.until, null);
    r = T.setStep(dir, A, c.id, "s1", { state: "done", proof: "sent the file" }, NOW);
    assert.equal(r.step.proof, "sent the file");
    assert.equal(r.step.need, null);
  });
  it("doneAt is set when the last open step goes done, and cleared by again", () => {
    const c = card();
    step(c.id);
    step(c.id);
    T.setStep(dir, A, c.id, "s1", { state: "done", proof: "p" }, NOW + 1);
    assert.equal(stored(c.id).doneAt, null);
    const r = T.setStep(dir, A, c.id, "s2", { state: "done", proof: "p" }, NOW + 2);
    assert.equal(r.card.doneAt, NOW + 2);
    const again = T.setStep(dir, A, c.id, "s2", { again: true }, NOW + 3);
    assert.equal(again.card.doneAt, null);
    assert.equal(again.step.state, "going");
    assert.equal(again.step.proof, null);
  });
  it("again raises asked, reopens a done or parked step, and new words replace the ask", () => {
    const c = card();
    step(c.id, { ask: "first words" });
    T.setStep(dir, A, c.id, "s1", { state: "parked", waitsFor: "x" }, NOW);
    let r = T.setStep(dir, A, c.id, "s1", { again: true }, NOW + 5);
    assert.equal(r.step.asked, 2);
    assert.equal(r.step.askedAt, NOW + 5);
    assert.equal(r.step.state, "going");
    assert.equal(r.step.ask, "first words");
    assert.equal(r.step.waitsFor, null);
    T.setStep(dir, A, c.id, "s1", { state: "needs-you", need: "n-1" }, NOW);
    r = T.setStep(dir, A, c.id, "s1", { again: true, ask: "newer words" }, NOW + 6);
    assert.equal(r.step.asked, 3);
    assert.equal(r.step.ask, "newer words");
    assert.equal(r.step.state, "needs-you");
    fail(T.setStep(dir, A, c.id, "s1", { again: true, ask: "a".repeat(4001) }, NOW), "too-long");
  });
});

describe("setLink, sayCard, dropCard, clearUnchecked", () => {
  it("setLink sets and clears; refuses a bad link", () => {
    const c = card();
    const link = { kind: "answer", label: "The answer", href: "https://example.com/x" };
    assert.deepEqual(T.setLink(dir, A, c.id, link, NOW + 1).card.link, link);
    assert.equal(T.setLink(dir, A, c.id, null, NOW + 2).card.link, null);
    fail(T.setLink(dir, A, c.id, { kind: "doc", label: "x", href: "ftp://x" }, NOW), "bad-link");
    fail(
      T.setLink(dir, A, c.id, { kind: "doc", label: "x".repeat(61), href: "/a" }, NOW),
      "too-long",
    );
    fail(T.setLink(dir, A, "t-nope", null, NOW), "no-such");
  });
  it("sayCard sets the line and lineAt, and the link when given; refuses a long line", () => {
    const c = card();
    T.setLink(dir, A, c.id, { kind: "doc", label: "L", href: "/a" }, NOW);
    let r = T.sayCard(dir, A, c.id, { line: "The slides are ready." }, NOW + 3);
    assert.equal(r.card.line, "The slides are ready.");
    assert.equal(r.card.lineAt, NOW + 3);
    assert.equal(r.card.link.href, "/a");
    r = T.sayCard(
      dir,
      A,
      c.id,
      { line: "x", link: { kind: "page", label: "P", href: "/b" } },
      NOW + 4,
    );
    assert.equal(r.card.link.href, "/b");
    fail(T.sayCard(dir, A, c.id, { line: "x".repeat(141) }, NOW), "too-long");
    assert.equal(T.sayCard(dir, A, c.id, { line: "x".repeat(140) }, NOW).ok, true);
    fail(
      T.sayCard(dir, A, c.id, { line: "x", link: { kind: "doc", label: "L", href: "x" } }, NOW),
      "bad-link",
    );
  });
  it("dropCard stores the why; clearUnchecked clears the mark and keeps changedAt", () => {
    const c = T.addCard(dir, A, { title: "T", by: "k", unchecked: true }, NOW).card;
    const r = T.clearUnchecked(dir, A, c.id, NOW + 9);
    assert.equal(r.card.unchecked, false);
    assert.equal(r.card.changedAt, NOW);
    assert.deepEqual(T.dropCard(dir, A, c.id, "made by mistake", NOW + 1).card.dropped, {
      why: "made by mistake",
      at: NOW + 1,
    });
    fail(T.dropCard(dir, A, "t-nope", "x", NOW), "no-such");
  });
});

describe("dismiss, restore, reopen, discussed", () => {
  it("dismissCard sets dismissedAt and dismissedBy; restoreCard clears both; changedAt stays", () => {
    const c = card();
    let r = T.dismissCard(dir, A, c.id, NOW + 5);
    assert.equal(r.card.dismissedAt, NOW + 5);
    assert.equal(r.card.dismissedBy, "owner");
    assert.equal(r.card.changedAt, NOW);
    r = T.restoreCard(dir, A, c.id, NOW + 6);
    assert.equal(r.card.dismissedAt, null);
    assert.equal(r.card.dismissedBy, null);
    fail(T.dismissCard(dir, A, "t-nope", NOW), "no-such");
    fail(T.restoreCard(dir, A, "t-nope", NOW), "no-such");
  });
  it("reopenCard needs a why, clears the dismissal and appends to reopened", () => {
    const c = card();
    T.dismissCard(dir, A, c.id, NOW + 1);
    fail(T.reopenCard(dir, A, c.id, " ", NOW + 2), "no-why");
    fail(T.reopenCard(dir, A, c.id, "x".repeat(201), NOW + 2), "too-long");
    const r = T.reopenCard(dir, A, c.id, "he asked again", NOW + 2);
    assert.equal(r.card.dismissedAt, null);
    assert.equal(r.card.dismissedBy, null);
    assert.deepEqual(r.card.reopened, [{ at: NOW + 2, why: "he asked again" }]);
    assert.equal(r.card.changedAt, NOW + 2);
    assert.deepEqual(r.was, { dismissed: true, dropped: false, restarted: [] });
    fail(T.reopenCard(dir, A, "t-nope", "x", NOW), "no-such");
    fail(T.reopenCard(dir, A, c.id, "nothing is open", NOW + 3), "nothing-to-reopen");
  });
  it("FORK 2026-12-14: reopen brings back a card dropped by mistake and restarts the clock of open steps", () => {
    const c = card();
    step(c.id, { ticket: { key: "agent:main:tk1", title: "Slides" } }, NOW);
    step(c.id, { label: "Proof", ask: "proofread it" }, NOW);
    T.setStep(dir, A, c.id, "s2", { state: "done", proof: "read" }, NOW + 1);
    T.dropCard(dir, A, c.id, "made twice", NOW + 2);
    const r = T.reopenCard(dir, A, c.id, "it was not a mistake", NOW + 5 * HOUR);
    assert.equal(r.ok, true, r.why);
    assert.deepEqual(r.was, { dismissed: false, dropped: true, restarted: ["s1"] });
    assert.equal(stored(c.id).dropped, null);
    assert.equal(stored(c.id).steps[0].changedAt, NOW + 5 * HOUR);
    assert.equal(stored(c.id).steps[1].changedAt, NOW + 1, "a done step keeps its time");
    assert.equal(
      T.stepDropped(stored(c.id).steps[0], NOW + 5 * HOUR + MIN, IDLE),
      null,
      "the quiet clock starts again",
    );
  });
  it("noteDiscussed appends { at, step }, keeps the last 20, refuses an unknown step", () => {
    const c = card();
    step(c.id);
    assert.deepEqual(T.noteDiscussed(dir, A, c.id, null, NOW + 1).card.discussed, [
      { at: NOW + 1, step: null },
    ]);
    assert.deepEqual(T.noteDiscussed(dir, A, c.id, "s1", NOW + 2).card.discussed.at(-1), {
      at: NOW + 2,
      step: "s1",
    });
    fail(T.noteDiscussed(dir, A, c.id, "s7", NOW), "no-such");
    fail(T.noteDiscussed(dir, A, "t-nope", null, NOW), "no-such");
    for (let i = 0; i < 25; i++) {
      T.noteDiscussed(dir, A, c.id, null, NOW + 10 + i);
    }
    const d = stored(c.id).discussed;
    assert.equal(d.length, 20);
    assert.equal(d.at(-1).at, NOW + 34);
    assert.equal(stored(c.id).changedAt, NOW);
  });
});

describe("findCard and openCardForTicket", () => {
  it("findCard looks in every area", () => {
    const c = card("In beta", NOW, "beta");
    assert.deepEqual(T.findCard(dir, c.id), { area: "beta", card: stored(c.id, "beta") });
    assert.equal(T.findCard(dir, "t-nope"), null);
  });
  it("the newest open card with a step of that ticket; dismissed, dropped and done skipped", () => {
    const tk = { key: "agent:main:tk1", title: "Slides" };
    const old = card("Old", NOW);
    step(old.id, { ticket: tk }, NOW);
    const fresh = card("Fresh", NOW + 10);
    step(fresh.id, { ticket: tk }, NOW + 10);
    assert.equal(T.openCardForTicket(dir, A, "agent:main:tk1").id, fresh.id);
    assert.equal(T.openCardForTicket(dir, A, "tk1").id, fresh.id);
    T.dismissCard(dir, A, fresh.id, NOW + 11);
    assert.equal(T.openCardForTicket(dir, A, "agent:main:tk1").id, old.id);
    T.setStep(dir, A, old.id, "s1", { state: "done", proof: "p" }, NOW + 12);
    assert.equal(T.openCardForTicket(dir, A, "agent:main:tk1"), null);
    const third = card("Third", NOW + 13);
    step(third.id, { ticket: tk }, NOW + 13);
    T.dropCard(dir, A, third.id, "x", NOW + 14);
    assert.equal(T.openCardForTicket(dir, A, "agent:main:tk1"), null);
    assert.equal(T.openCardForTicket(dir, A, "agent:main:other"), null);
  });
});

describe("busyParents (2026-12-14, the release desk read as Dropped while its sub-agents ran)", () => {
  it("a running child keeps its parents busy up the chain; done, stale and parentless rows do not", () => {
    const rows = Object.entries({
      "agent:main:tinker:desk": { status: "done", updatedAt: NOW },
      "agent:main:subagent:a": {
        status: "running",
        updatedAt: NOW - MIN,
        spawnedBy: "agent:main:tinker:desk",
      },
      "agent:main:subagent:b": {
        status: "running",
        updatedAt: NOW - MIN,
        spawnedBy: "agent:main:subagent:c",
      },
      "agent:main:subagent:c": {
        status: "done",
        updatedAt: NOW,
        spawnedBy: "agent:main:tinker:lane",
      },
      "agent:main:subagent:d": {
        status: "running",
        updatedAt: NOW - 7 * HOUR,
        spawnedBy: "agent:main:tinker:old",
      },
      "agent:main:subagent:e": {
        status: "done",
        updatedAt: NOW,
        spawnedBy: "agent:main:tinker:idle",
      },
      "agent:main:subagent:f": {
        run: { live: true },
        status: "done",
        updatedAt: NOW,
        spawnedBy: "agent:main:tinker:live",
      },
      "agent:main:tinker:top": { status: "running", updatedAt: NOW },
    });
    assert.deepEqual([...T.busyParents(rows, NOW)].toSorted(), [
      "agent:main:subagent:c",
      "agent:main:tinker:desk",
      "agent:main:tinker:lane",
      "agent:main:tinker:live",
    ]);
    assert.equal(T.busyParents(null, NOW).size, 0);
    assert.equal(T.CHILD_FRESH_MS, 6 * HOUR);
  });
});

describe("linkNeed, readStep and openNeedSet (Daa live, 2026-12-14)", () => {
  const tk = { key: "agent:main:tk1", title: "Slides" };
  const other = { key: "agent:main:tk2", title: "Other" };

  it("the ticket's newest todo or going step waits for the decision; filed again keeps that step", () => {
    const older = card("Older", NOW);
    step(older.id, { ticket: tk }, NOW);
    const newer = card("Newer", NOW + 10);
    step(newer.id, { ticket: tk }, NOW + 10);
    step(newer.id, { label: "Theirs", ask: "a different job", ticket: other }, NOW + 20);
    assert.deepEqual(T.linkNeed(dir, A, "agent:main:tk1", "n-1", NOW + 30), {
      card: newer.id,
      step: "s1",
    });
    const s = stored(newer.id).steps[0];
    assert.equal(s.state, "needs-you");
    assert.equal(s.need, "n-1");
    assert.equal(stored(newer.id).steps[1].state, "going", "another ticket's step is not touched");
    assert.deepEqual(T.linkNeed(dir, A, "tk1", "n-1", NOW + 31), {
      card: newer.id,
      step: "s1",
      already: true,
    });
    assert.deepEqual(T.linkNeed(dir, A, "agent:main:tk1", "n-2", NOW + 32), {
      card: older.id,
      step: "s1",
    });
    assert.equal(T.linkNeed(dir, A, "agent:main:tk1", "n-3", NOW + 33), null);
    assert.equal(T.linkNeed(dir, A, "agent:main:nobody", "n-4", NOW + 34), null);
    assert.equal(T.linkNeed(dir, A, "", "n-5", NOW + 35), null);
  });

  it("skips dismissed, done and dropped cards, and parked or claimed steps", () => {
    const gone = card("Dismissed", NOW);
    step(gone.id, { ticket: tk }, NOW);
    T.dismissCard(dir, A, gone.id, NOW + 1);
    const dropped = card("Dropped", NOW + 2);
    step(dropped.id, { ticket: tk }, NOW + 2);
    T.dropCard(dir, A, dropped.id, "made by mistake", NOW + 3);
    const done = card("Done", NOW + 4);
    step(done.id, { ticket: tk }, NOW + 4);
    T.setStep(dir, A, done.id, "s1", { state: "done", proof: "p" }, NOW + 5);
    const held = card("Held", NOW + 6);
    step(held.id, { ticket: tk, state: "claimed" }, NOW + 6);
    step(held.id, { label: "Waits", ask: "wait for the parts", ticket: tk }, NOW + 7);
    T.setStep(dir, A, held.id, "s2", { state: "parked", waitsFor: "the parts" }, NOW + 8);
    assert.equal(T.linkNeed(dir, A, "agent:main:tk1", "n-1", NOW + 9), null);
  });

  it("readStep: a needs-you step whose decision left the panel reads as going; unknown keeps it", () => {
    const s = { id: "s1", state: "needs-you", need: "n-1" };
    assert.equal(T.readStep(s, new Set(["n-1"])), s);
    assert.deepEqual(T.readStep(s, new Set(["n-9"])), { id: "s1", state: "going", need: null });
    assert.equal(T.readStep(s, null), s);
    assert.equal(T.readStep(s, undefined), s);
    const g = { id: "s2", state: "going", need: null };
    assert.equal(T.readStep(g, new Set()), g);
  });

  it("openNeedSet holds only open items; the feed leaves Your call once the decision is answered", async () => {
    const P = await import("./pending-decisions.mjs");
    const pd = path.join(dir, "pending");
    const filed = P.addItem(
      pd,
      {
        area: A,
        ticket: tk.key,
        title: "The parts list",
        why: "Two suppliers: one cheaper, one ships this week.",
        options: [
          { label: "Order now", text: "Order from the faster supplier now." },
          { label: "Wait", text: "Wait a week for the cheaper one." },
        ],
        recommended: 0,
        before: null,
        by: tk.key,
      },
      NOW,
    );
    assert.equal(filed.ok, true, filed.why);
    const c = card("Parts", NOW);
    step(c.id, { ticket: tk }, NOW);
    T.linkNeed(dir, A, tk.key, filed.item.id, NOW + 1);
    const feed = () =>
      T.boardFeed({
        dir,
        areas: [{ id: A, name: "Alpha" }],
        area: A,
        now: NOW + 2,
        live: IDLE,
        familiesOf: () => null,
        openNeeds: T.openNeedSet(pd),
      }).cards[0];
    assert.deepEqual([...T.openNeedSet(pd)], [filed.item.id]);
    assert.equal(feed().state, "needs-you");
    assert.equal(feed().outcome, "decision");
    P.answerItem(pd, A, filed.item.id, 0, NOW + 3);
    assert.equal(T.openNeedSet(pd).size, 0);
    assert.equal(feed().state, "going");
    assert.equal(feed().steps[0].state, "going");
    assert.equal(feed().outcome, "blocked", "an idle ticket after his answer is not running");
    assert.equal(
      stored(c.id).steps[0].state,
      "needs-you",
      "the store keeps it for the butler to move",
    );
    assert.equal(T.openNeedSet(path.join(dir, "no-such")).size, 0);
  });
});

describe("similarStep and dismissedSimilar", () => {
  const asks = (...xs) => ({ steps: xs.map((ask, i) => ({ id: `s${i + 1}`, ask })) });
  it("finds a near repeat", () => {
    const c = asks("buy milk", "prepare the quarterly sales presentation slides for the board");
    assert.equal(T.similarStep(c, "please prepare the sales presentation slides").id, "s2");
  });
  it("an unrelated ask is not a repeat; two shared words are not enough", () => {
    const c = asks("prepare the quarterly sales presentation slides");
    assert.equal(T.similarStep(c, "book a table for dinner tonight"), null);
    assert.equal(T.similarStep(asks("sales slides"), "sales slides"), null);
  });
  it("the stop list does not count", () => {
    const c = asks("the and for with that this you are");
    assert.equal(T.similarStep(c, "the and for with that this you are"), null);
    assert.equal(
      T.similarStep(asks("fix the printer driver now"), "fix your printer driver now").id,
      "s1",
    );
  });
  it("the highest score wins", () => {
    const c = asks("alpha beta gamma omega", "alpha beta gamma delta zeta");
    assert.equal(T.similarStep(c, "alpha beta gamma delta").id, "s2");
  });
  it("dismissedSimilar looks only at dismissed cards of the area", () => {
    const open = card("Open");
    step(open.id, { ask: "prepare the quarterly sales presentation" });
    assert.equal(T.dismissedSimilar(dir, A, "prepare the quarterly sales presentation"), null);
    const gone = card("Gone");
    step(gone.id, { ask: "prepare the quarterly sales presentation" });
    T.dismissCard(dir, A, gone.id, NOW + 1);
    const r = T.dismissedSimilar(dir, A, "prepare quarterly sales presentation again");
    assert.equal(r.card.id, gone.id);
    assert.equal(r.step.id, "s1");
    assert.equal(T.dismissedSimilar(dir, A, "book a dinner table"), null);
    assert.equal(T.dismissedSimilar(dir, "beta", "prepare quarterly sales presentation"), null);
  });
});

describe("seen", () => {
  it("0 when never; markSeen stores the time", () => {
    assert.equal(T.readSeen(dir), 0);
    assert.deepEqual(T.markSeen(dir, NOW), { ok: true, at: NOW });
    assert.equal(T.readSeen(dir), NOW);
    assert.deepEqual(T.areasOf(dir), []);
  });
});

describe("quietMs", () => {
  it("busy, job, no lastAt, normal", () => {
    assert.equal(T.quietMs({ busy: true, lastAt: NOW - HOUR, job: false, now: NOW }), null);
    assert.equal(T.quietMs({ busy: false, lastAt: NOW - HOUR, job: true, now: NOW }), null);
    assert.equal(T.quietMs({ busy: false, lastAt: null, job: false, now: NOW }), null);
    assert.equal(T.quietMs({ busy: null, lastAt: NOW - HOUR, job: false, now: NOW }), HOUR);
    assert.equal(T.quietMs({ busy: false, lastAt: NOW + 5, job: false, now: NOW }), 0);
  });
});

describe("runningJobChats", () => {
  it("running jobs moved in the last 6 h, keys made canonical", () => {
    const put = (name, st) => {
      fs.mkdirSync(path.join(dir, name));
      fs.writeFileSync(path.join(dir, name, "state.json"), JSON.stringify(st));
    };
    put("lj-1", { status: "running", session: "tk1" });
    put("lj-2", { status: "done", session: "agent:main:tk2" });
    put("lj-3", { status: "running", session: "agent:main:tk3" });
    put("other", { status: "running", session: "agent:main:tk4" });
    const old = (Date.now() - 7 * HOUR) / 1000;
    fs.utimesSync(path.join(dir, "lj-3", "state.json"), old, old);
    assert.deepEqual([...T.runningJobChats(dir, Date.now())], ["agent:main:tk1"]);
    assert.deepEqual([...T.runningJobChats(path.join(dir, "none"), Date.now())], []);
  });
});

describe("stepDropped", () => {
  const tk = { key: "agent:main:tk1", title: "Slides" };
  const st = (over) => ({
    id: "s1",
    label: "L",
    ask: "a",
    askedAt: 0,
    asked: 1,
    state: "going",
    waitsFor: null,
    until: null,
    need: null,
    ticket: tk,
    proof: null,
    changedAt: 0,
    ...over,
  });
  const idleSince = (lastAt) => () => ({ busy: false, lastAt, job: false });
  it("a ticket step: 29 min null, 31 min amber, 2 h 1 min red", () => {
    assert.equal(T.stepDropped(st(), NOW, idleSince(NOW - 29 * MIN)), null);
    assert.deepEqual(T.stepDropped(st(), NOW, idleSince(NOW - 31 * MIN)), {
      quietMs: 31 * MIN,
      level: "amber",
    });
    assert.deepEqual(T.stepDropped(st(), NOW, idleSince(NOW - 121 * MIN)), {
      quietMs: 121 * MIN,
      level: "red",
    });
  });
  it("todo with a ticket counts too; claimed waits for the butler, never dropped", () => {
    assert.equal(T.stepDropped(st({ state: "claimed" }), NOW, idleSince(NOW - 3 * HOUR)), null);
    assert.equal(T.stepDropped(st({ state: "todo" }), NOW, idleSince(NOW - 3 * HOUR)).level, "red");
  });
  it("a busy ticket at 5 h, a running job: null", () => {
    assert.equal(
      T.stepDropped(st(), NOW, () => ({ busy: true, lastAt: NOW - 5 * HOUR, job: false })),
      null,
    );
    assert.equal(
      T.stepDropped(st(), NOW, () => ({ busy: false, lastAt: NOW - 5 * HOUR, job: true })),
      null,
    );
  });
  it("quiet counts from the newer of lastAt and the step's changedAt", () => {
    assert.equal(
      T.stepDropped(st({ changedAt: NOW - 10 * MIN }), NOW, idleSince(NOW - 5 * HOUR)),
      null,
    );
    assert.equal(
      T.stepDropped(st({ changedAt: NOW - 40 * MIN }), NOW, idleSince(null)).level,
      "amber",
    );
  });
  it("parked: until passed is red, not passed or none is null", () => {
    assert.deepEqual(T.stepDropped(st({ state: "parked", until: NOW - MIN }), NOW, IDLE), {
      quietMs: MIN,
      level: "red",
    });
    assert.equal(T.stepDropped(st({ state: "parked", until: NOW + MIN }), NOW, IDLE), null);
    assert.equal(
      T.stepDropped(st({ state: "parked", until: null, changedAt: 0 }), NOW, idleSince(0)),
      null,
    );
  });
  it("no ticket, going: 1 h 59 null, 2 h 1 red", () => {
    assert.equal(T.stepDropped(st({ ticket: null, changedAt: NOW - 119 * MIN }), NOW, IDLE), null);
    assert.deepEqual(T.stepDropped(st({ ticket: null, changedAt: NOW - 121 * MIN }), NOW, IDLE), {
      quietMs: 121 * MIN,
      level: "red",
    });
  });
  it("needs-you and done never", () => {
    assert.equal(T.stepDropped(st({ state: "needs-you", need: "n" }), NOW, idleSince(0)), null);
    assert.equal(T.stepDropped(st({ state: "done", proof: "p" }), NOW, idleSince(0)), null);
  });
  it("a live() that throws reads as no data", () => {
    assert.equal(
      T.stepDropped(st({ changedAt: NOW }), NOW, () => {
        throw new Error("x");
      }),
      null,
    );
  });
});

describe("cardState", () => {
  const s = (state, over = {}) => ({
    id: "s",
    state,
    ticket: null,
    changedAt: NOW,
    until: null,
    ...over,
  });
  const cs = (...steps) => T.cardState({ steps }, NOW, IDLE);
  it("first match: needs-you, dropped, going, parked, done", () => {
    assert.equal(
      cs(s("done"), s("parked"), s("going"), s("going", { changedAt: 0 }), s("needs-you")),
      "needs-you",
    );
    assert.equal(cs(s("done"), s("parked"), s("going"), s("going", { changedAt: 0 })), "dropped");
    assert.equal(cs(s("done"), s("parked", { until: NOW - 1 }), s("going")), "dropped");
    assert.equal(cs(s("done"), s("parked"), s("claimed")), "going");
    assert.equal(cs(s("done"), s("parked")), "parked");
    assert.equal(cs(s("done"), s("done")), "done");
  });
  it("a card with no steps is going", () => {
    assert.equal(cs(), "going");
  });
});

describe("boardFeed", () => {
  const areas = [
    { id: "alpha", name: "Alpha" },
    { id: "beta", name: "Beta" },
  ];
  const fams = {
    alpha: {
      domains: [
        { id: "fam-a", name: "Family A", color: "#111111" },
        { id: "fam-shared", name: "Shared", color: "#222222" },
      ],
      lanes: {
        "agent:main:tk1": "fam-a",
        "agent:main:tk2": "fam-shared",
        "agent:main:tk9": "fam-unknown",
      },
    },
    beta: { domains: [{ id: "fam-shared", name: "Shared", color: "#222222" }], lanes: {} },
  };
  const feed = (over = {}) =>
    T.boardFeed({
      dir,
      areas,
      area: "all",
      now: NOW,
      live: IDLE,
      familiesOf: (a) => fams[a] ?? null,
      ...over,
    });

  it("an empty dir gives an empty feed with areas and families", () => {
    const f = feed();
    assert.equal(f.v, 1);
    assert.equal(f.now, NOW);
    assert.equal(f.seenAt, 0);
    assert.deepEqual(f.areas, areas);
    assert.deepEqual(
      f.families.map((x) => x.id),
      ["fam-a", "fam-shared"],
    );
    assert.deepEqual(f.cards, []);
  });
  it("a card in the feed carries every field; steps carry dropped", () => {
    const c = card("Make the slides", NOW - 3 * HOUR);
    step(c.id, {}, NOW - 3 * HOUR);
    const f = feed();
    const fc = f.cards[0];
    assert.equal(fc.state, "dropped");
    assert.deepEqual(fc.steps[0].dropped, { quietMs: 3 * HOUR, level: "red" });
    assert.equal(fc.area, A);
    assert.equal(fc.new, true);
    for (const k of [
      "line",
      "lineAt",
      "link",
      "family",
      "createdAt",
      "changedAt",
      "doneAt",
      "dismissedAt",
      "unchecked",
      "discussed",
    ]) {
      assert.ok(k in fc, k);
    }
    assert.equal("by" in fc, false);
    assert.equal("dropped" in fc, false);
  });
  it("cards with the stored dropped are absent", () => {
    const c = card();
    T.dropCard(dir, A, c.id, "mistake", NOW);
    assert.deepEqual(feed().cards, []);
  });
  it("a dismissed card is present with dismissedAt, whatever its state, while younger than 14 days", () => {
    const going = card("Going");
    step(going.id);
    T.dismissCard(dir, A, going.id, NOW);
    const done = card("Done");
    step(done.id);
    T.setStep(dir, A, done.id, "s1", { state: "done", proof: "p" }, NOW);
    T.dismissCard(dir, A, done.id, NOW);
    const f = feed({ now: NOW + DAY });
    assert.deepEqual(
      f.cards.map((x) => [x.title, x.dismissedAt]),
      [
        ["Going", NOW],
        ["Done", NOW],
      ],
    );
    assert.deepEqual(
      feed({ now: NOW + 14 * DAY + 1 }).cards.map((x) => x.title),
      [],
    );
  });
  it("a dismissed card that now needs him stays dismissed (no state change brings it back)", () => {
    const c = card();
    step(c.id);
    T.dismissCard(dir, A, c.id, NOW);
    T.setStep(dir, A, c.id, "s1", { state: "needs-you", need: "n-1" }, NOW + 1);
    const fc = feed().cards[0];
    assert.equal(fc.state, "needs-you");
    assert.equal(fc.dismissedAt, NOW);
    assert.equal(fc.dismissedBy, "owner");
  });
  it("new against _seen.json", () => {
    const a = card("Before", NOW - 10);
    card("After", NOW + 10);
    T.markSeen(dir, NOW);
    const f = feed();
    assert.equal(f.seenAt, NOW);
    const byTitle = Object.fromEntries(f.cards.map((x) => [x.title, x.new]));
    assert.deepEqual(byTitle, { Before: false, After: true });
    assert.ok(a);
  });
  it("orders by state, then newest change first", () => {
    const mk = (title, at, fn) => {
      const c = card(title, at);
      step(c.id, {}, at);
      fn?.(c);
      return c;
    };
    mk("done", NOW - 5, (c) =>
      T.setStep(dir, A, c.id, "s1", { state: "done", proof: "p" }, NOW - 5),
    );
    mk("parked", NOW - 4, (c) =>
      T.setStep(dir, A, c.id, "s1", { state: "parked", waitsFor: "w" }, NOW - 4),
    );
    mk("going old", NOW - 3);
    mk("going new", NOW - 1);
    mk("dropped", NOW - 3 * HOUR);
    mk("needs", NOW - 6, (c) =>
      T.setStep(dir, A, c.id, "s1", { state: "needs-you", need: "n" }, NOW - 6),
    );
    assert.deepEqual(
      feed().cards.map((x) => x.title),
      ["needs", "dropped", "going new", "going old", "parked", "done"],
    );
  });
  it("family from the newest step with a ticket, only when that id is a domain", () => {
    const c = card("Fam");
    step(c.id, { ticket: { key: "agent:main:tk1", title: "a" } });
    assert.equal(feed().cards[0].family, "fam-a");
    step(c.id);
    assert.equal(feed().cards[0].family, "fam-a");
    step(c.id, { ticket: { key: "agent:main:tk2", title: "b" } });
    assert.equal(feed().cards[0].family, "fam-shared");
    step(c.id, { ticket: { key: "agent:main:tk9", title: "c" } });
    assert.equal(feed().cards[0].family, null);
    const bare = card("Bare", NOW, "beta");
    assert.equal(feed().cards.find((x) => x.id === bare.id).family, null);
    assert.equal(feed({ familiesOf: () => null }).cards[0].family, null);
  });
  // FORK 2026-12-22 (one colour per topic, owner 09:19): a card keeps one colour for life.
  const unstore = (area) => {
    const file = path.join(dir, `${area}.json`);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const c of doc.cards) {
      delete c.color;
    }
    fs.writeFileSync(file, JSON.stringify(doc));
  };
  const raw = (area, id) =>
    JSON.parse(fs.readFileSync(path.join(dir, `${area}.json`), "utf8")).cards.find(
      (c) => c.id === id,
    );
  it("a new card stores its colour once; a ticket of a family joining later does not recolour it", () => {
    const c = card("Colour");
    assert.equal(raw(A, c.id).color, T.subjectColor(c.id));
    step(c.id, { ticket: { key: "agent:main:tk1", title: "a" } });
    const fc = feed().cards[0];
    assert.equal(fc.family, "fam-a");
    assert.equal(fc.color, T.subjectColor(c.id));
  });
  it("an old card without a colour shows the colour it had and keeps it from then on, without turning unread", () => {
    const c = card("Old");
    step(c.id, { ticket: { key: "agent:main:tk1", title: "a" } });
    unstore(A);
    const before = raw(A, c.id);
    assert.equal("color" in before, false);
    assert.equal(feed().cards[0].color, "#111111");
    const after = raw(A, c.id);
    assert.equal(after.color, "#111111");
    assert.equal(after.changedAt, before.changedAt);
    step(c.id, { ticket: { key: "agent:main:tk2", title: "b" } });
    assert.equal(feed().cards[0].color, "#111111");
  });
  it("a failed family lookup freezes nothing", () => {
    const c = card("Unsure");
    step(c.id, { ticket: { key: "agent:main:tk1", title: "a" } });
    unstore(A);
    assert.equal(feed({ familiesOf: () => null }).cards[0].color, T.subjectColor(c.id));
    assert.equal("color" in raw(A, c.id), false);
    assert.equal(feed().cards[0].color, "#111111");
  });
  it("freezeColors never overwrites a stored colour and is idempotent", () => {
    const c = card("Kept");
    assert.equal(T.freezeColors(dir, A, { [c.id]: "#abcdef" }, NOW), 0);
    assert.equal(raw(A, c.id).color, T.subjectColor(c.id));
    unstore(A);
    assert.equal(T.freezeColors(dir, A, { [c.id]: "#abcdef" }, NOW), 1);
    assert.equal(T.freezeColors(dir, A, { [c.id]: "#000000" }, NOW), 0);
    assert.equal(raw(A, c.id).color, "#abcdef");
  });
  it("area all vs one area; an unknown area has no cards", () => {
    card("In alpha", NOW, "alpha");
    card("In beta", NOW, "beta");
    assert.deepEqual(
      feed()
        .cards.map((x) => x.title)
        .toSorted(),
      ["In alpha", "In beta"],
    );
    const b = feed({ area: "beta" });
    assert.deepEqual(
      b.cards.map((x) => x.title),
      ["In beta"],
    );
    assert.deepEqual(b.areas, [{ id: "beta", name: "Beta" }]);
    assert.deepEqual(
      b.families.map((x) => x.id),
      ["fam-shared"],
    );
    assert.deepEqual(feed({ area: "gamma" }).cards, []);
  });
  it("an unreadable area file reads as no cards", () => {
    card("In beta", NOW, "beta");
    fs.writeFileSync(path.join(dir, "alpha.json"), "{not json");
    assert.deepEqual(
      feed().cards.map((x) => x.title),
      ["In beta"],
    );
    fs.rmSync(path.join(dir, "alpha.json"));
    fs.mkdirSync(path.join(dir, "alpha.json"));
    assert.deepEqual(
      feed().cards.map((x) => x.title),
      ["In beta"],
    );
  });
  it("a familiesOf that throws reads as no families", () => {
    card();
    const f = feed({
      familiesOf: () => {
        throw new Error("x");
      },
    });
    assert.deepEqual(f.families, []);
    assert.equal(f.cards.length, 1);
  });
});

describe("pruning", () => {
  it("dropped cards over a day, done over 14 days (dismissed or not), dismissed over 14 days go on the next write", () => {
    const dropped = card("dropped");
    T.dropCard(dir, A, dropped.id, "x", NOW);
    const done = card("done");
    step(done.id);
    T.setStep(dir, A, done.id, "s1", { state: "done", proof: "p" }, NOW);
    const doneDis = card("done dismissed");
    step(doneDis.id);
    T.setStep(dir, A, doneDis.id, "s1", { state: "done", proof: "p" }, NOW);
    T.dismissCard(dir, A, doneDis.id, NOW);
    const dis = card("dismissed going");
    step(dis.id);
    T.dismissCard(dir, A, dis.id, NOW);
    card("open");
    card("probe", NOW + DAY + 1);
    assert.equal(stored(dropped.id), undefined);
    assert.equal(T.readBoard(dir, A).cards.length, 5);
    card("probe 2", NOW + 14 * DAY + 1);
    assert.deepEqual(
      T.readBoard(dir, A).cards.map((c) => c.title),
      ["open", "probe", "probe 2"],
    );
  });
  it("above 300 cards the oldest done go first", () => {
    const cards = Array.from({ length: 302 }, (_, i) => ({
      id: `t-${i}`,
      title: "T",
      steps: [],
      createdAt: NOW,
      changedAt: NOW,
    }));
    cards[1].doneAt = NOW - DAY;
    cards[2].doneAt = NOW - 3 * DAY;
    cards[3].doneAt = NOW - 2 * DAY;
    writeBoard(A, cards);
    T.clearUnchecked(dir, A, "t-0", NOW);
    const ids = T.readBoard(dir, A).cards.map((c) => c.id);
    assert.equal(ids.length, 300);
    assert.deepEqual(
      ["t-1", "t-2", "t-3"].filter((x) => ids.includes(x)),
      ["t-1"],
    );
  });
});

describe("lock and file", () => {
  it("a fresh lock held by another writer fails with busy", () => {
    const c = card();
    fs.writeFileSync(path.join(dir, `${A}.json.lock`), "999999");
    fail(T.dismissCard(dir, A, c.id, NOW), "busy");
    assert.equal(stored(c.id).dismissedAt, null);
  });
  it("a stale lock (over 10 s) is taken over", () => {
    const c = card();
    const lock = path.join(dir, `${A}.json.lock`);
    fs.writeFileSync(lock, "999999");
    const old = (Date.now() - 11_000) / 1000;
    fs.utimesSync(lock, old, old);
    assert.equal(T.dismissCard(dir, A, c.id, NOW).ok, true);
    assert.equal(fs.existsSync(lock), false);
  });
  it("a malformed file is kept aside before the first write over it", () => {
    fs.writeFileSync(path.join(dir, `${A}.json`), "{bad");
    assert.deepEqual(T.readBoard(dir, A).cards, []);
    card();
    assert.ok(fs.readdirSync(dir).some((n) => n.startsWith(`${A}.json.bad-`)));
    assert.equal(T.readBoard(dir, A).cards.length, 1);
    assert.deepEqual(T.areasOf(dir), [A]);
  });
  it("no temp files are left behind", () => {
    card();
    assert.deepEqual(fs.readdirSync(dir), [`${A}.json`]);
  });
});

describe("outcome", () => {
  const tk = { key: "agent:main:tinker:t1", title: "Slides ticket" };
  const st = (over = {}) => ({
    id: "s1",
    label: "Draft",
    ask: "draft",
    askedAt: 0,
    asked: 1,
    state: "going",
    waitsFor: null,
    until: null,
    need: null,
    ticket: null,
    proof: null,
    changedAt: NOW,
    ...over,
  });
  const cd = (steps, over = {}) => ({ id: "c1", unchecked: false, steps, ...over });
  const BUSY = () => ({ busy: true, lastAt: NOW, job: false });
  const JOB = () => ({ busy: false, lastAt: NOW - DAY, job: true });
  const NODATA = () => ({ busy: null, lastAt: null, job: false });
  const out = (s, c = cd([s]), live = IDLE) => T.stepOutcome(s, c, NOW, live).outcome;

  it("verified only from done with proof on a checked card", () => {
    assert.equal(out(st({ state: "done", proof: "link opened, 200" })), "verified");
    assert.equal(out(st({ state: "done", proof: "  " })), "review");
    assert.equal(out(st({ state: "done", proof: null })), "review");
    const s = st({ state: "done", proof: "p" });
    assert.equal(out(s, cd([s], { unchecked: true })), "review");
    assert.equal(out(st({ state: "claimed", ticket: tk }), undefined, BUSY), "review");
  });
  it("running only when the ticket's chat is busy or a job runs for it", () => {
    assert.equal(out(st({ ticket: tk }), undefined, BUSY), "running");
    assert.equal(out(st({ ticket: tk }), undefined, JOB), "running");
    // just changed but idle is still not running: a run ending proves nothing either way
    const idle = T.stepOutcome(st({ ticket: tk }), null, NOW, IDLE);
    assert.equal(idle.outcome, "blocked");
    assert.match(idle.reason, /^Stopped/);
    assert.match(T.stepOutcome(st({ ticket: tk }), null, NOW, NODATA).reason, /^Unknown/);
    assert.equal(out(st({ state: "todo" })), "blocked");
    assert.equal(
      out(st({ ticket: tk }), undefined, () => {
        throw new Error("x");
      }),
      "blocked",
    );
  });
  it("parked is blocked with what it waits for; needs-you is a decision", () => {
    const p = T.stepOutcome(st({ state: "parked", waitsFor: "the floor plan" }), null, NOW, IDLE);
    assert.deepEqual(p, { outcome: "blocked", reason: "Waits for: the floor plan" });
    const late = st({ state: "parked", waitsFor: "x", until: NOW - 1 });
    assert.match(T.stepOutcome(late, null, NOW, IDLE).reason, /^Wait overdue/);
    const d = T.stepOutcome(st({ state: "needs-you", need: "n-mxyg0hv8qhp1" }), null, NOW, IDLE);
    assert.deepEqual(d, { outcome: "decision", reason: "Waits for your answer" });
    assert.doesNotMatch(d.reason, /n-mx/);
  });
  it("the card takes its worst step: decision, blocked, review, running, verified", () => {
    const done = st({ id: "s1", state: "done", proof: "p" });
    const run = st({ id: "s2", label: "Run", ticket: tk });
    const rev = st({ id: "s3", label: "Check", state: "claimed" });
    const blk = st({ id: "s4", label: "Wait", state: "parked", waitsFor: "w" });
    const dec = st({ id: "s5", label: "Ask", state: "needs-you", need: "n" });
    const co = (...s) => T.cardOutcome(cd(s), NOW, BUSY);
    assert.equal(co(done).outcome, "verified");
    assert.equal(co(done, run).outcome, "running");
    assert.equal(co(done, run, rev).outcome, "review");
    assert.equal(co(blk, done, run, rev).outcome, "blocked");
    assert.deepEqual(co(done, blk).reason, "Wait: Waits for: w");
    assert.equal(co(done, run, rev, blk, dec).outcome, "decision");
    assert.equal(
      co(done, st({ id: "s2", state: "done", proof: "q" })).reason,
      "All 2 asks done with proof",
    );
    assert.equal(T.cardOutcome(cd([]), NOW, BUSY).outcome, "blocked");
    assert.equal(T.cardOutcome(cd([done], { unchecked: true }), NOW, BUSY).outcome, "review");
  });
  it("a repeated ask reopens a verified step and clears its proof", () => {
    const c = card();
    step(c.id);
    T.setStep(dir, A, c.id, "s1", { state: "done", proof: "sent" }, NOW + 1);
    assert.equal(T.cardOutcome(stored(c.id), NOW + 2, IDLE).outcome, "verified");
    const r = T.setStep(dir, A, c.id, "s1", { again: true }, NOW + 3);
    assert.equal(r.step.proof, null);
    assert.equal(T.cardOutcome(stored(c.id), NOW + 4, IDLE).outcome, "blocked");
  });
  it("the feed carries outcome and reason on every card and step, nothing stored", () => {
    const c = card();
    step(c.id, { ticket: tk });
    const before = fs.readFileSync(path.join(dir, `${A}.json`), "utf8");
    const f = T.boardFeed({
      dir,
      areas: [{ id: A, name: "Alpha" }],
      area: A,
      now: NOW,
      live: BUSY,
      familiesOf: () => null,
    });
    assert.equal(f.v, 1);
    assert.equal(f.cards[0].outcome, "running");
    assert.match(f.cards[0].reason, /^Draft: Running in Slides ticket/);
    assert.equal(f.cards[0].steps[0].outcome, "running");
    assert.equal(f.cards[0].state, "going");
    assert.equal(fs.readFileSync(path.join(dir, `${A}.json`), "utf8"), before);
    assert.equal(stored(c.id).steps[0].outcome, undefined);
  });
});

describe("the subject's look: icon and colour (2026-12-17, mega-chat subjects)", () => {
  const feedOf = (familiesOf = () => null) =>
    T.boardFeed({
      dir,
      areas: [{ id: A, name: "Alpha" }],
      area: A,
      now: NOW,
      live: IDLE,
      familiesOf,
    });
  it("isIcon takes one emoji (ZWJ and flags too) and refuses words, digits, spaces and the marks", () => {
    for (const ok of ["🎨", "🧑‍💻", "🇪🇸", "❤️"]) {
      assert.equal(T.isIcon(ok), true, ok);
    }
    for (const bad of ["", "a", "🎨a", "🎨 🎨", "1", "⟦🎨⟧", "→", "🎨🎨🎨🎨🎨🎨🎨🎨🎨", 5, null]) {
      assert.equal(T.isIcon(bad), false, String(bad));
    }
  });
  it("addCard stores the icon, refuses a bad one, keeps none as empty", () => {
    const r = T.addCard(dir, A, { title: "Look", by: "b", icon: " 🎨 " }, NOW);
    assert.equal(r.card.icon, "🎨");
    assert.equal(stored(r.card.id).icon, "🎨");
    fail(T.addCard(dir, A, { title: "X", by: "b", icon: "art" }, NOW), "bad-icon");
    assert.equal(card("Plain").icon, "");
    assert.equal(T.readBoard(dir, A).cards.length, 2);
  });
  it("setIcon changes it, an empty one takes it away, a bad one writes nothing", () => {
    const c = card();
    assert.equal(T.setIcon(dir, A, c.id, "🧭", NOW + 1).card.icon, "🧭");
    fail(T.setIcon(dir, A, c.id, "x y", NOW + 2), "bad-icon");
    assert.equal(stored(c.id).icon, "🧭");
    assert.equal(T.setIcon(dir, A, c.id, "", NOW + 3).card.icon, "");
    fail(T.setIcon(dir, A, "t-none", "🧭", NOW), "no-such");
  });
  it("a stored icon that is not one emoji reads as none; an old card without the field too", () => {
    writeBoard(A, [
      { id: "t-old1", title: "Old", steps: [] },
      { id: "t-bad1", title: "Bad", steps: [], icon: "<b>" },
    ]);
    assert.deepEqual(
      T.readBoard(dir, A).cards.map((c) => c.icon),
      ["", ""],
    );
  });
  // 2026-12-22: a new card stores its colour; only an old card without one takes its family's colour.
  it("the feed gives every card its icon and a colour: the stored one, else the family's, else a fixed one from its id", () => {
    const a = card("A");
    T.setIcon(dir, A, a.id, "🎨", NOW);
    const b = card("B");
    step(b.id, { ticket: { key: "agent:main:tinker:tkb", title: "B ticket" } });
    const n = card("N");
    step(n.id, { ticket: { key: "agent:main:tinker:tkb", title: "N ticket" } });
    const file = path.join(dir, `${A}.json`);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const c of doc.cards) {
      if (c.id !== n.id) {
        delete c.color;
      }
    }
    fs.writeFileSync(file, JSON.stringify(doc));
    const f = feedOf(() => ({
      domains: [{ id: "fam", name: "Family", color: "#123456" }],
      lanes: { "agent:main:tinker:tkb": "fam" },
    }));
    const fa = f.cards.find((c) => c.id === a.id);
    const fb = f.cards.find((c) => c.id === b.id);
    assert.equal(fa.icon, "🎨");
    assert.equal(fa.color, T.subjectColor(a.id));
    assert.ok(T.SUBJECT_PALETTE.includes(fa.color));
    assert.equal(fb.icon, "");
    assert.equal(fb.color, "#123456");
    assert.equal(f.cards.find((c) => c.id === n.id).color, T.subjectColor(n.id));
    assert.equal(T.subjectColor(a.id), T.subjectColor(a.id));
  });
});

// FORK 2026-12-20: the 13:01 reminder flagged s1 of "Refusal rewind on Qwen" stopped while its worker ran tests.
describe("the stuck sweep skips a step whose worker is busy or runs a job", () => {
  const OLD = { key: "agent:main:tinker:old-ticket", title: "First pass" };
  const NEW = { key: "agent:main:tinker:new-ticket", title: "Live proof" };
  const sweepAt = (now, live) =>
    stuckGroups(
      T.boardFeed({
        dir,
        areas: [{ id: A, name: "Alpha" }],
        area: A,
        now,
        live,
        familiesOf: () => null,
      }),
    ).stopped.map((e) => `${e.step}@${e.ticket}`);
  const liveOf = (byKey) => (k) => byKey[k] ?? { busy: null, lastAt: null, job: false };

  it("a repeat sent to another ticket moves the step to that ticket", () => {
    const c = card("Refusal rewind", NOW);
    step(c.id, { ticket: OLD, state: "going" }, NOW);
    const r = T.setStep(dir, A, c.id, "s1", { again: true, ticket: NEW }, NOW + 2 * HOUR);
    assert.equal(r.ok, true, r.why);
    assert.deepEqual(stored(c.id).steps[0].ticket, NEW);
    assert.equal(stored(c.id).steps[0].asked, 2);
    // A repeat that names no ticket keeps the one it had.
    T.setStep(dir, A, c.id, "s1", { again: true }, NOW + 2 * HOUR + 1);
    assert.deepEqual(stored(c.id).steps[0].ticket, NEW);
  });

  it("today's case: busy worker or running job -> no alarm; idle worker, no job -> alarm", () => {
    const c = card("Refusal rewind", NOW);
    step(c.id, { ticket: OLD, state: "going" }, NOW);
    T.setStep(dir, A, c.id, "s1", { again: true, ticket: NEW }, NOW + 2 * HOUR);
    const at = NOW + 2 * HOUR + 34 * MIN;
    const oldDone = { busy: false, lastAt: NOW, job: false };
    // The worker is in a turn (tests on the Spark in the foreground): no alarm.
    const busy = liveOf({
      [OLD.key]: oldDone,
      [NEW.key]: { busy: true, lastAt: NOW + 2 * HOUR, job: false },
    });
    assert.deepEqual(sweepAt(at, busy), []);
    // The worker's turn ended but its minion or long job still runs: no alarm.
    const job = liveOf({
      [OLD.key]: oldDone,
      [NEW.key]: { busy: false, lastAt: NOW + 2 * HOUR, job: true },
    });
    assert.deepEqual(sweepAt(at, job), []);
    // The worker is idle and nothing runs for it: still flagged, exactly as before.
    const idle = liveOf({
      [OLD.key]: oldDone,
      [NEW.key]: { busy: false, lastAt: NOW + 2 * HOUR, job: false },
    });
    assert.deepEqual(sweepAt(at, idle), [`s1@${NEW.key}`]);
  });
});
