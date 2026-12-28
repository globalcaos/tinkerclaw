// node --test extensions/tinkerclaw-megachat/lib/stuck-guard.test.mjs
// The stuck guard's pure rules (FORK 2026-12-14): the stuck groups of a feed, the root's claimed block, the once-only
// nudge, the resume plan per error kind, the silent root's line, and the guard file. Invented cards and keys only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import * as G from "./stuck-guard.mjs";

const NOW = 1_800_000_000_000;
const H = 3_600_000;
const TK = "agent:main:tinker:tk1";
const step = (id, over = {}) => ({
  id,
  label: `do ${id}`,
  ask: `do ${id}`,
  state: "going",
  ticket: { key: TK, title: "Ticket one" },
  proof: null,
  waitsFor: null,
  dropped: null,
  ...over,
});
const card = (id, steps, over = {}) => ({
  id,
  line: "",
  link: null,
  doneAt: null,
  dismissedAt: null,
  steps,
  ...over,
});

describe("stuckGroups", () => {
  const feed = {
    cards: [
      card("t-a", [
        step("s1", { state: "claimed" }),
        step("s2", { dropped: { quietMs: 3 * H, level: "red" } }),
        step("s3"),
        step("s4", {
          state: "parked",
          waitsFor: "the butler to check it against the ticket's last answer (filled from history)",
        }),
        step("s5", {
          state: "parked",
          waitsFor: "the spare laptop",
          dropped: { quietMs: H, level: "red" },
        }),
        step("s6", { state: "parked", waitsFor: "the spare laptop" }),
      ]),
      card("t-done", [step("s1", { state: "claimed" })], { doneAt: NOW }),
    ],
  };
  const g = G.stuckGroups(feed);
  it("sorts each step into its kind, skips done cards, fresh going and true waits", () => {
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(g).map(([k, v]) => [k, v.map((e) => `${e.card}.${e.step}`)]),
      ),
      { check: ["t-a.s1"], stopped: ["t-a.s2"], backfill: ["t-a.s4"], overdue: ["t-a.s5"] },
    );
    assert.equal(G.stuckCount(g), 4);
  });
  // FORK 2026-12-25: a bare `--claimed` on s28 of t-mxyfybtoowok showed the card's sentence (about another step) as
  // its proof, and the reader is asked to close a step on that proof. A step's proof is its own or none.
  it("a claim without its own proof says so; the card's line follows, marked as the card's", () => {
    const c = card("t-b", [step("s1", { state: "claimed" })], {
      line: "Voice queue live",
      link: { href: "/tmp/voice.md" },
    });
    const e = G.stuckGroups({ cards: [c] }).check[0];
    assert.equal(e.proof, "");
    assert.equal(
      G.stuckLine("check", e),
      "- t-b · s1 · check · no proof given (card's line, not proof: Voice queue live, /tmp/voice.md) · do s1",
    );
    assert.doesNotMatch(G.stuckLine("check", e), /· proof: /);
  });
  it("a claim with its own proof shows that proof, never the card's line", () => {
    const c = card("t-c", [step("s1", { state: "claimed", proof: "merged 7dc6fa0aec29" })], {
      line: "Voice queue live",
    });
    const e = G.stuckGroups({ cards: [c] }).check[0];
    assert.equal(e.proof, "merged 7dc6fa0aec29");
    assert.equal(
      G.stuckLine("check", e),
      "- t-c · s1 · check · proof: merged 7dc6fa0aec29 · do s1",
    );
  });
  it("lines in the reminder's card · step shape, every group capped with its 'and N more'", () => {
    const lines = G.stuckLines(g);
    assert.equal(lines[0], "- t-a · s1 · check · no proof given · do s1");
    assert.equal(lines[1], "- t-a · s2 · stopped · quiet 3 h · do s2");
    const many = { check: [], stopped: [], overdue: [], backfill: [] };
    for (let i = 0; i < 15; i++) {
      many.backfill.push({ ...g.backfill[0], step: `s${i}` });
    }
    const capped = G.stuckLines(many, 12);
    assert.equal(capped.length, 13);
    assert.match(capped[12], /and 3 more backfill steps/);
  });
  it("the sweep text names the area and the tool, and forbids NO_REPLY after starting", () => {
    const t = G.sweepText({ area: "thebook", cli: "/x/openclaw-ticket.mjs" });
    assert.match(t, /Stuck sweep for thebook/);
    assert.match(t, /node \/x\/openclaw-ticket\.mjs card stuck thebook/);
    assert.match(t, /never answer NO_REPLY/);
  });
});

describe("claimedBlock (cause 1)", () => {
  const e = (card, ticket) => ({
    card,
    step: "s1",
    label: "x",
    ticket,
    proof: "p",
    waitsFor: "",
    quietMs: 0,
  });
  it("the waking ticket's claims come first, with the command to close them", () => {
    const b = G.claimedBlock({
      check: [e("t-other", "agent:main:tinker:tk2"), e("t-mine", TK)],
      fromTicket: G.wokenBy(`turn finished, continue\n⟦FROM⟧ ${TK}\n⟦TASK⟧ go`),
      cli: "/x/t.mjs",
    });
    assert.ok(b.indexOf("t-mine") < b.indexOf("t-other"));
    assert.match(b, /From the ticket that woke you:/);
    assert.match(b, /--done --proof/);
  });
  it("a joined wake: the claims of every ticket that woke it come first", () => {
    const TK2 = "agent:main:tinker:tk2";
    const prompt = `turn finished, continue\n⟦FROM⟧ ${TK}\n\nturn finished, continue\n⟦FROM⟧ ${TK2}`;
    assert.deepEqual(G.wokenByAll(prompt), [TK, TK2]);
    const b = G.claimedBlock({
      check: [e("t-third", "agent:main:tinker:tk3"), e("t-two", TK2), e("t-mine", TK)],
      fromTicket: G.wokenByAll(prompt),
      cli: "/x/t.mjs",
    });
    const woke = b.slice(b.indexOf("From the ticket that woke you:"), b.indexOf("Also waiting:"));
    assert.match(woke, /t-mine/);
    assert.match(woke, /t-two/);
    assert.doesNotMatch(woke, /t-third/);
  });
  it("nothing claimed and no notes: no block", () => {
    assert.equal(G.claimedBlock({ check: [], fromTicket: "", cli: "x" }), "");
  });
  it("notes alone make a block", () => {
    assert.match(
      G.claimedBlock({
        check: [],
        fromTicket: "",
        notes: [{ at: NOW, text: "woke tk1" }],
        cli: "x",
      }),
      /woke tk1/,
    );
  });
});

describe("the once-only nudge (cause 2)", () => {
  const feed = {
    cards: [
      card("t-a", [
        step("s1"),
        step("s2", { state: "claimed" }),
        step("s3", { ticket: { key: "other" } }),
      ]),
    ],
  };
  it("only this ticket's going steps", () => {
    assert.deepEqual(
      G.goingStepsOf(feed, TK).map((s) => s.step),
      ["s1"],
    );
  });
  it("a step nudged in the last day is not nudged again; after a day it may be", () => {
    const st = { v: 1, nudged: { [G.nudgeKey(TK, "t-a", "s1")]: NOW - H }, resumed: {}, notes: {} };
    assert.equal(G.stepsToNudge(G.goingStepsOf(feed, TK), TK, st, NOW).length, 0);
    assert.equal(G.stepsToNudge(G.goingStepsOf(feed, TK), TK, st, NOW + 24 * H).length, 1);
  });
  it("the message names the step and the three ways out", () => {
    const m = G.nudgeMessage([{ card: "t-a", step: "s1", label: "do s1" }], "/x/t.mjs");
    assert.ok(m.startsWith(G.GUARD_MARK));
    assert.match(m, /--claimed/);
    assert.match(m, /--parked --waits-for/);
    assert.match(m, /continue the work/);
  });
});

describe("resumePlan (cause 3)", () => {
  const base = {
    pinned: "",
    seatRoom: null,
    lastResumedAt: undefined,
    now: NOW,
    sonnet: "claude-code/claude-sonnet-5-5",
  };
  const HYD =
    "The encrypted content for item rs_1 could not be verified. Reason: reasoning hydration failed: Encrypted content could not be decrypted or parsed.";
  it("error kinds", () => {
    assert.equal(G.errorKind(HYD), "hydration");
    assert.equal(G.errorKind("rate_limit: usage limit, resets at 8pm"), "limit");
    assert.equal(G.errorKind("aborted by the owner"), "final");
    assert.equal(G.errorKind("gateway restart drain"), "final");
    assert.equal(G.errorKind("socket hang up"), "other");
  });
  it("hydration: pin Sonnet when the seat has room, else only tell", () => {
    assert.deepEqual(
      [
        G.resumePlan({ ...base, error: HYD, seatRoom: true }).act,
        G.resumePlan({ ...base, error: HYD, seatRoom: true }).pin,
      ],
      ["pin-and-resend", "claude-code/claude-sonnet-5-5"],
    );
    assert.equal(G.resumePlan({ ...base, error: HYD, seatRoom: false }).act, "tell");
  });
  it("limit: resend on Auto, only tell when pinned to the limited model", () => {
    assert.equal(G.resumePlan({ ...base, error: "usage limit" }).act, "resend");
    assert.equal(
      G.resumePlan({ ...base, error: "usage limit", pinned: "openai-codex/gpt-6" }).act,
      "tell",
    );
  });
  it("once in 6 h; an owner stop is never resent", () => {
    assert.equal(
      G.resumePlan({ ...base, error: "socket hang up", lastResumedAt: NOW - H }).act,
      "tell",
    );
    assert.equal(
      G.resumePlan({ ...base, error: "socket hang up", lastResumedAt: NOW - 7 * H }).act,
      "resend",
    );
    assert.equal(G.resumePlan({ ...base, error: "aborted" }).act, "tell");
  });
});

describe("the silent root (addendum 06:59)", () => {
  it("NO_REPLY and empty are silent; a sentence is not", () => {
    assert.equal(G.isSilentReply("NO_REPLY"), true);
    assert.equal(G.isSilentReply("  "), true);
    assert.equal(G.isSilentReply("Started ticket X."), false);
  });
  it("only wakes this root armed during the turn, and the line names ticket and task", () => {
    const rec = (rootKey, armedAt) => ({
      rootKey,
      armedAt,
      ticketKey: TK,
      argv: [
        "--label",
        "🪨 Triage",
        "--message",
        `turn finished, continue\n⟦FROM⟧ ${TK}\n⟦TASK⟧ sweep the board, costs $$5`,
      ],
    });
    const root = "agent:main:tinker:root";
    const got = G.wakesArmedInTurn(
      [
        rec(root, NOW - 10_000),
        rec(root, NOW - 10 * 60_000),
        rec("agent:main:tinker:else", NOW - 5_000),
      ],
      root,
      NOW - 60_000,
      NOW,
    );
    assert.equal(got.length, 1);
    assert.equal(
      G.startedLine(got),
      "🤖 Started in ticket 🪨 Triage: sweep the board, costs $5. I report here when it ends.",
    );
  });
});

describe("the guard file", () => {
  it("notes are queued per root, taken once, and old nudges pruned", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stuck-guard-"));
    const desk = path.join(dir, "tinker-ui-state.json");
    G.addNote(desk, "root", "one", NOW);
    G.addNote(desk, "root", "two", NOW + 1);
    G.changeGuard(desk, (g) => void (g.nudged.old = NOW - 25 * H), NOW);
    assert.deepEqual(
      G.takeNotes(desk, "root", NOW + 2).map((n) => n.text),
      ["one", "two"],
    );
    assert.deepEqual(G.takeNotes(desk, "root", NOW + 3), []);
    assert.equal(G.readGuard(desk).nudged.old, undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("cause 6: a child's end that never reached its parent", () => {
  it("parentRanSince: a recorded turn at or after the end; the row's time only a minute after", () => {
    assert.equal(G.parentRanSince({ turnAt: 1000, lastAt: null, endedAt: 1000 }), true);
    assert.equal(G.parentRanSince({ turnAt: 999, lastAt: 1000 + 59_999, endedAt: 1000 }), false);
    assert.equal(G.parentRanSince({ turnAt: null, lastAt: 1000 + 60_000, endedAt: 1000 }), true);
    // seen live (after this gateway started): the row's time does not count
    assert.equal(
      G.parentRanSince({ turnAt: null, lastAt: 1000 + 60_000, endedAt: 1000, seenSince: 500 }),
      false,
    );
  });
  it("orphanParentOk and the wake text", () => {
    assert.equal(G.orphanParentOk("agent:main:tinker:abc"), true);
    assert.equal(G.orphanParentOk("agent:main:subagent:abc"), false);
    assert.equal(G.orphanParentOk(undefined), false);
    const m = G.orphanWakeMessage([{ parent: "p", child: "agent:main:subagent:c1", endedAt: 0 }]);
    assert.ok(m.startsWith(G.GUARD_MARK));
    assert.match(m, /agent:main:subagent:c1 ended at \d\d:\d\d \(ok\)/);
    assert.match(m, /claim the step with proof/);
  });
});

describe("the ticket command in the guard's texts", () => {
  it("is one the shell can run when the tool's folder has a space", () => {
    const cli = "/srv/My Tools/openclaw-ticket.mjs";
    const claimed = {
      card: "t-a",
      step: "s1",
      label: "x",
      ticket: TK,
      proof: "p",
      waitsFor: "",
      quietMs: 0,
    };
    for (const text of [
      G.sweepText({ area: "garden", cli }),
      G.claimedBlock({ check: [claimed], fromTicket: TK, cli }),
      G.nudgeMessage([{ card: "t-a", step: "s1", label: "do s1" }], cli),
    ]) {
      assert.match(text, /`node '\/srv\/My Tools\/openclaw-ticket\.mjs' card st/);
    }
  });
});
