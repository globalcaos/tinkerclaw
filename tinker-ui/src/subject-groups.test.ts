import { describe, expect, it } from "vitest";
import {
  SUBJECT_PALETTE as BOARD_PALETTE,
  subjectColor as boardColor,
} from "../../extensions/tinkerclaw-megachat/lib/task-cards.mjs";
import {
  SUBJECT_TEXTURES,
  subjectBadgeHtml,
  subjectCountWords,
  subjectCounts,
  subjectLooksOf,
  subjectOfAsk,
  REST_CUTOFF,
  subjectTexture,
  subjectsOfWorker,
  earlierWords,
  pendingTopics,
  regroupSubjects,
  topicBlocks,
  rowSubject,
  rowWithoutSubject,
  splitSubjectMarker,
  stripSubjectMarker,
  SUBJECT_ICON,
  SUBJECT_NAME,
  SUBJECT_PALETTE,
  subjectBarHtml,
  subjectChipHtml,
  subjectColor,
  subjectFaintHtml,
  subjectLook,
  subjectLookOf,
  exchangeUnread,
  fillSubjectChips,
  messagesWords,
  subjectChipSlot,
  subjectFocusLineHtml,
  subjectStatesOf,
  type SubjectExchange,
  rowWithoutQuotedMarks,
  withoutQuotedMarks,
  inferWakeTopics,
  ticketTopicsOf,
  AUTOREMIND_ID,
} from "./subject-groups.js";

// FORK 2026-12-17 (mega-chat subjects) — the marker, the look and the regrouping pass (tinker-ui.md §5.8CA).

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

describe("the subject marker", () => {
  it("the last line, interim or final, is taken off and read", () => {
    expect(splitSubjectMarker("Done.\n\n⟦subject:t-mxrm2r15ab3c⟧")).toEqual({
      text: "Done.",
      mark: { id: "t-mxrm2r15ab3c", final: false },
    });
    expect(splitSubjectMarker("Here it is.\n⟦subject:t-abcd final⟧\n")).toEqual({
      text: "Here it is.",
      mark: { id: "t-abcd", final: true },
    });
  });

  it("blanks around it and after it are tolerated", () => {
    expect(splitSubjectMarker("x\n   ⟦subject:t-abcd⟧   \n\n  \n").mark).toEqual({
      id: "t-abcd",
      final: false,
    });
    expect(splitSubjectMarker("⟦subject:t-abcd final⟧").text).toBe("");
  });

  it("a marker anywhere but the last non-empty line is plain text and stays", () => {
    const t = "⟦subject:t-abcd⟧\nthen more words";
    expect(splitSubjectMarker(t)).toEqual({ text: t, mark: null });
    const mid = "see ⟦subject:t-abcd⟧ here";
    expect(splitSubjectMarker(mid)).toEqual({ text: mid, mark: null });
  });

  it("a malformed marker is not one", () => {
    for (const bad of [
      "x\n⟦subject:T-ABCD⟧",
      "x\n⟦subject:t-ab⟧",
      "x\n⟦subject:abcd⟧",
      "x\n⟦subject:t-abcd done⟧",
    ]) {
      expect(splitSubjectMarker(bad)).toEqual({ text: bad, mark: null });
    }
  });

  it("a marker still being written is taken off, with no mark", () => {
    for (const part of [
      "⟦",
      "⟦subj",
      "⟦subject:",
      "⟦subject:t-ab",
      "⟦subject:t-abcd fi",
      "⟦subject:t-abcd final",
    ]) {
      expect(splitSubjectMarker(`Working on it.\n${part}`)).toEqual({
        text: "Working on it.",
        mark: null,
      });
    }
    expect(stripSubjectMarker("no marker here")).toBe("no marker here");
  });
});

describe("rows", () => {
  const say = (content: unknown) => ({ role: "assistant", _uid: "a1", content });

  it("an assistant row's last text block names the subject; any other row none", () => {
    expect(rowSubject(say([{ type: "text", text: "ok\n⟦subject:t-abcd final⟧" }]))).toEqual({
      id: "t-abcd",
      final: true,
    });
    expect(rowSubject(say("ok\n⟦subject:t-abcd⟧"))).toEqual({ id: "t-abcd", final: false });
    expect(
      rowSubject({ role: "user", content: [{ type: "text", text: "⟦subject:t-abcd⟧" }] }),
    ).toBeNull();
    expect(rowSubject(say([{ type: "tool_use", id: "x" }]))).toBeNull();
  });

  it("the row without the marker is a copy; a row with none is itself, never changed", () => {
    const row = say([
      { type: "text", text: "first" },
      { type: "text", text: "second\n⟦subject:t-abcd⟧" },
      { type: "text", text: "  " },
    ]);
    const shown = rowWithoutSubject(row);
    expect(shown).not.toBe(row);
    expect(shown._uid).toBe("a1");
    expect(shown.content).toEqual([
      { type: "text", text: "first" },
      { type: "text", text: "second" },
      { type: "text", text: "  " },
    ]);
    expect((row.content as unknown[])[1]).toEqual({
      type: "text",
      text: "second\n⟦subject:t-abcd⟧",
    });
    const plain = say([{ type: "text", text: "no marker" }]);
    expect(rowWithoutSubject(plain)).toBe(plain);
    const his = { role: "user", content: "⟦subject:t-abcd⟧" };
    expect(rowWithoutSubject(his)).toBe(his);
    expect(rowWithoutSubject(say("x\n⟦subject:t-abcd⟧")).content).toBe("x");
  });
});

describe("the look", () => {
  it("the fallback colour is the board's own, for any id", () => {
    expect([...SUBJECT_PALETTE]).toEqual([...BOARD_PALETTE]);
    for (const id of ["t-mxrm2r15ab3c", "t-abcd", "t-zzzzzzzz", "t-0000"]) {
      expect(subjectColor(id)).toBe(boardColor(id));
    }
  });

  it("a card's title, icon and colour; the fallbacks when it has none or is unknown", () => {
    expect(
      subjectLookOf({ id: "t-abcd", title: "Parts order", icon: "📦", color: "#112233" }),
    ).toEqual({ id: "t-abcd", name: "Parts order", icon: "📦", color: "#112233" });
    expect(subjectLookOf({ id: "t-abcd", title: "X", icon: "", color: "red" })).toEqual({
      id: "t-abcd",
      name: "X",
      icon: SUBJECT_ICON,
      color: subjectColor("t-abcd"),
    });
    expect(subjectLook("t-zzzz")).toEqual({
      id: "t-zzzz",
      name: SUBJECT_NAME,
      icon: SUBJECT_ICON,
      color: subjectColor("t-zzzz"),
    });
  });

  it("markup escapes the name and never trusts a colour it did not check", () => {
    const look = { id: "t-abcd", name: '<b>"x"</b>', icon: "📦", color: "url(x)" };
    const chip = subjectChipHtml(look, "answer", esc);
    expect(chip).toContain("&lt;b>&quot;x&quot;&lt;/b>");
    expect(chip).toContain(`--subject:${subjectColor("t-abcd")}`);
    expect(chip).not.toContain("url(x)");
    expect(subjectBarHtml("sg-1", look, 3, false, "<p>in</p>", esc)).toContain(
      '<div class="subject-bar-body" hidden><p>in</p></div>',
    );
    expect(subjectBarHtml("sg-1", look, 1, true, "", esc)).toContain('aria-expanded="true"');
    expect(earlierWords(1)).toBe("1 earlier message");
    expect(earlierWords(4)).toBe("4 earlier messages");
    const faint = subjectFaintHtml("rp:k", look, "Ordered", "11:05", "<p>all</p>", "", esc);
    expect(faint).toContain('data-report-key="rp:k"');
    expect(faint).toContain("data-report-open");
    expect(faint).toContain('<div class="report-body" hidden><p>all</p></div>');
  });
});

describe("regroupSubjects", () => {
  const u = (key: string) => ({ key, html: `<${key}>` });
  const ex = (o: Partial<SubjectExchange> & Pick<SubjectExchange, "start" | "end">) => ({
    opener: true,
    owner: false,
    mark: null,
    complete: true,
    answers: 1,
    report: null,
    ...o,
  });
  const S = (final = false) => ({ id: "t-abcd", final });

  it("nothing tagged final: the same units", () => {
    const units = [u("p1"), u("a1")];
    const out = regroupSubjects(
      units,
      [ex({ start: 0, end: 2, mark: S() })],
      undefined,
      new Set(),
      esc,
    );
    expect(out).toEqual(units);
  });

  it("a final gathers its cycle at its place: his prompt, one bar, the final's run; others keep order", () => {
    const units = [
      u("p1"),
      u("a1"), // his prompt, interim
      u("x1"),
      u("b1"), // another subject
      u("w2"),
      u("a2"), // a wake, interim (rework)
      u("n1"),
      u("c1"), // untagged
      u("w3"),
      u("a3"),
      u("acts3"), // the wake that brings the result, the final
      u("tail"),
    ];
    const report = {
      key: "rp:f",
      title: "Ordered",
      time: "11:05",
      folded: false,
      openerUnit: "w3",
    };
    const exchanges = [
      ex({ start: 0, end: 2, owner: true, mark: S() }),
      ex({ start: 2, end: 4, mark: { id: "t-other", final: false } }),
      ex({ start: 4, end: 6, mark: S() }),
      ex({ start: 6, end: 8 }),
      ex({ start: 8, end: 11, mark: S(true), report }),
    ];
    const out = regroupSubjects(units, exchanges, undefined, new Set(), esc);
    expect(out.map((x) => x.key)).toEqual([
      "x1",
      "b1",
      "n1",
      "c1",
      "p1",
      "subject-bar:w3",
      "a3",
      "acts3",
      "tail",
    ]);
    const bar = out[5].html;
    for (const k of ["a1", "w2", "a2", "w3"]) {
      expect(bar).toContain(`<${k}>`);
    }
    expect(bar).not.toContain("<p1>");
    expect(bar).not.toContain("<a3>");
    expect(bar).toContain("4 earlier messages"); // a1, w2, a2, w3
    expect(bar).toContain(" hidden>");
    expect(report.openerUnit).toBe("p1");
    // opened: the same bar, its body shown
    const open = regroupSubjects(units, exchanges, undefined, new Set(["sg-w3"]), esc);
    expect(open[5].html).toContain('aria-expanded="true"');
    expect(open[5].html).not.toContain(" hidden>");
  });

  it("the final's own prompt is his first in the cycle: it is the prompt on top", () => {
    const units = [u("w1"), u("a1"), u("p2"), u("a2")];
    const out = regroupSubjects(
      units,
      [ex({ start: 0, end: 2, mark: S() }), ex({ start: 2, end: 4, owner: true, mark: S(true) })],
      undefined,
      new Set(),
      esc,
    );
    expect(out.map((x) => x.key)).toEqual(["p2", "subject-bar:p2", "a2"]);
    expect(out[1].html).toContain("<w1><a1>");
  });

  it("dismissed: the whole cycle is one faint line holding it all", () => {
    const units = [u("p1"), u("a1"), u("y1"), u("fold3")];
    const report = { key: "rp:f", title: "Ordered", time: "11:05", folded: true, openerUnit: "w3" };
    const out = regroupSubjects(
      units,
      [
        ex({ start: 0, end: 2, owner: true, mark: S() }),
        ex({ start: 2, end: 3 }),
        ex({ start: 3, end: 4, mark: S(true), report }),
      ],
      new Map([["t-abcd", { id: "t-abcd", name: "Parts", icon: "📦", color: "#123456" }]]),
      new Set(),
      esc,
    );
    expect(out.map((x) => x.key)).toEqual(["y1", "subject-faint:fold3"]);
    expect(out[1].html).toContain('data-report-key="rp:f"');
    expect(out[1].html).toContain("📦");
    expect(out[1].html).toContain(">Parts<");
    expect(out[1].html).toContain(">Ordered<");
    expect(out[1].html).toContain("<p1><a1><fold3>");
  });

  it("a final that is not complete yet closes nothing; a new prompt after a final starts a new cycle", () => {
    const units = [u("p1"), u("a1"), u("p2"), u("a2"), u("p3"), u("a3")];
    const notYet = regroupSubjects(
      units.slice(0, 4),
      [
        ex({ start: 0, end: 2, owner: true, mark: S() }),
        ex({ start: 2, end: 4, mark: S(true), complete: false }),
      ],
      undefined,
      new Set(),
      esc,
    );
    expect(notYet.map((x) => x.key)).toEqual(["p1", "a1", "p2", "a2"]);
    const after = regroupSubjects(
      units,
      [
        ex({ start: 0, end: 2, owner: true, mark: S() }),
        ex({ start: 2, end: 4, mark: S(true) }),
        ex({ start: 4, end: 6, owner: true, mark: S() }),
      ],
      undefined,
      new Set(),
      esc,
    );
    expect(after.map((x) => x.key)).toEqual(["p1", "subject-bar:p2", "a2", "p3", "a3"]);
  });
});

// FORK 2026-12-18 (subjects weave): texture, counts, badge, joins.

describe("subjects weave: the shared look", () => {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

  it("gives subjects of one colour different textures, oldest first, and keeps them when a newer one arrives", () => {
    const a = { id: "t-aaaa", title: "A", color: "#257de0", createdAt: 1 };
    const b = { id: "t-bbbb", title: "B", color: "#257de0", createdAt: 2 };
    const c = { id: "t-cccc", title: "C", color: "#f47230", createdAt: 3 };
    const one = subjectLooksOf([b, a, c]);
    expect(one.get("t-aaaa")?.texture).toBe("solid");
    expect(one.get("t-bbbb")?.texture).toBe("dots");
    expect(one.get("t-cccc")?.texture).toBe("solid");
    const two = subjectLooksOf([
      a,
      b,
      c,
      { id: "t-dddd", title: "D", color: "#257DE0", createdAt: 9 },
    ]);
    expect(two.get("t-bbbb")?.texture).toBe("dots");
    expect(two.get("t-dddd")?.texture).toBe("rows");
  });

  it("falls back to a stable texture from the id", () => {
    expect(SUBJECT_TEXTURES).toContain(subjectTexture("t-zzzz"));
    expect(subjectTexture("t-zzzz")).toBe(subjectTexture("t-zzzz"));
  });

  it("counts tasks by state and words the count", () => {
    const n = subjectCounts([
      { state: "done" },
      { state: "going" },
      { state: "needs-you" },
      { state: "parked" },
      { state: "claimed" },
    ]);
    expect(n).toEqual({ tasks: 5, open: 4, needsYou: 1, going: 2, parked: 1, done: 1 });
    expect(subjectCountWords(n)).toBe("5 tasks · 4 open · 1 needs you");
    expect(subjectCountWords(subjectCounts([{ state: "done" }]))).toBe("1 task");
    expect(subjectCountWords(subjectCounts([{ state: "todo" }, { state: "going" }]))).toBe(
      "2 tasks · all open",
    );
  });

  it("draws one badge with swatch, texture, focus hook and unread", () => {
    const look = subjectLooksOf([
      { id: "t-aaaa", title: "Voice <x>", icon: "🔊", color: "#257de0" },
    ]).get("t-aaaa")!;
    const html = subjectBadgeHtml(look, esc, { count: "3 tasks", unread: 2, focus: true });
    expect(html).toContain('data-subject-focus="t-aaaa"');
    expect(html).toContain('data-texture="solid"');
    expect(html).toContain('class="subject-swatch"');
    expect(html).toContain("Voice &lt;x>");
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-label="2 unread"');
  });

  it("joins workers and asks to subjects, never guessing between two", () => {
    const cards = [
      { id: "t-aaaa", steps: [{ ticket: { key: "w1" }, askedAt: 1_000_000 }] },
      {
        id: "t-bbbb",
        steps: [
          { ticket: { key: "w1" }, askedAt: 9_000_000 },
          { ticket: null, askedAt: 5 },
        ],
      },
      { id: "t-cccc", steps: [{ ticket: { key: "w2" }, askedAt: 1 }] },
    ];
    expect(subjectsOfWorker(cards, "w1")).toEqual(["t-bbbb", "t-aaaa"]);
    expect(subjectOfAsk(cards, "w1", 1_100_000)).toBe("t-aaaa");
    expect(subjectOfAsk(cards, "w1", 9_100_000)).toBe("t-bbbb");
    expect(subjectOfAsk(cards, "w1", 5_000_000)).toBeNull();
    expect(subjectOfAsk(cards, "w2", 99_999_999)).toBe("t-cccc");
    expect(subjectOfAsk(cards, "w9", 1)).toBeNull();
  });
});

// FORK 2026-12-18 (subjects weave, chat lane) — tell apart, filter, collapse, never miss (tinker-ui/SUBJECTS-WEAVE.md §5).
describe("subjects weave: the mega-chat", () => {
  const look = {
    id: "t-abcd",
    name: "Parts order",
    icon: "📦",
    color: "#2e7d6b",
    texture: "dots" as const,
  };
  const u = (key: string) => ({ key, html: `<${key}>` });
  const ex = (
    o: Partial<SubjectExchange> & Pick<SubjectExchange, "start" | "end">,
  ): SubjectExchange => ({
    opener: true,
    owner: false,
    mark: null,
    complete: true,
    answers: 1,
    report: null,
    ...o,
  });
  const A = (final = false) => ({ id: "t-abcd", final });
  const B = (final = false) => ({ id: "t-food", final });

  it("the chip shows the swatch first, focuses on a tap, and adds the caret and dot only when asked", () => {
    const plain = subjectChipHtml(look, "answer", esc);
    expect(plain.indexOf('class="subject-swatch"')).toBeLessThan(plain.indexOf("subject-icon"));
    expect(plain).toContain('data-subject-focus="t-abcd"');
    expect(plain).toContain('data-texture="dots"');
    expect(plain).toContain('aria-pressed="false"');
    expect(plain).not.toContain("data-subject-fold");
    expect(plain).not.toContain("data-subject-hold");
    expect(plain).not.toContain("subject-chip-dot");
    const all = subjectChipHtml(look, "prompt", esc, { open: true, unread: true, focus: true });
    expect(all).toContain("subject-chip--prompt is-unread is-focus");
    expect(all).toContain('data-subject-fold="t-abcd"');
    expect(all).toContain('data-subject-hold="t-abcd"');
    expect(all).toContain('class="subject-chip-dot"');
    expect(all).toContain('aria-pressed="true"');
    // the fold caret is not inside the focus button: a tap on it never filters
    expect(all.indexOf("data-subject-fold")).toBeGreaterThan(all.indexOf("</button>"));
  });

  it("the bar and the faint line show the swatch; a bar counts unread; an open fold unfolds on a tap", () => {
    const bar = subjectBarHtml("sg-1", look, 3, false, "<p>in</p>", esc, { unread: 2 });
    expect(bar).toContain('class="subject-swatch"');
    expect(bar).toContain('data-tid="sg-1"');
    expect(bar).toContain("· 3 earlier messages");
    expect(bar).toContain("· 2 unread");
    expect(subjectBarHtml("sg-1", look, 3, false, "", esc)).not.toContain("unread");
    const fold = subjectBarHtml("sf-t-abcd", look, 4, false, "<p>in</p>", esc, { fold: true });
    expect(fold).toContain('data-subject-fold="t-abcd"');
    expect(fold).not.toContain("data-tid");
    expect(fold).toContain("· 4 messages");
    expect(fold).toContain("subject-group--folded");
    expect(messagesWords(1)).toBe("1 message");
    const faint = subjectFaintHtml("rp:k", look, "Ordered", "11:05", "", "", esc);
    expect(faint).toContain('class="subject-swatch"');
  });

  it("unread is per subject: unseen and newer than the newest of its subject he glimpsed or read", () => {
    const exchanges = [
      ex({ start: 0, end: 2, mark: A(), receipt: "unseen", at: 10 }), // older than a glimpse: scrolled past
      ex({ start: 2, end: 4, mark: A(), receipt: "glimpsed", at: 20 }),
      ex({ start: 4, end: 6, mark: B(), receipt: "unseen", at: 25, answers: 2 }), // its own floor
      ex({ start: 6, end: 8, mark: A(), receipt: "unseen", at: 30 }),
      ex({ start: 8, end: 10, mark: A(), receipt: "unseen" }), // unknown time counts as new
      ex({ start: 10, end: 12, receipt: "unseen", at: 40 }), // untagged
      ex({ start: 12, end: 14, mark: A(), at: 50 }), // no receipt: no report, or none on the server
      ex({ start: 14, end: 16, mark: A(), receipt: "read", at: 60 }),
    ];
    // the read one at 60 raises the floor over the one at 30
    expect(exchangeUnread(exchanges)).toEqual([0, 0, 2, 0, 1, 0, 0, 0]);
    expect(exchangeUnread(exchanges.slice(0, 7))).toEqual([0, 0, 2, 1, 1, 0, 0]);
    const states = subjectStatesOf(exchanges.slice(0, 7));
    expect([...states.unread]).toEqual([
      ["t-food", 2],
      ["t-abcd", 2],
    ]);
    expect(states.messages.get("t-abcd")).toBe(5);
  });

  it("open and closed subjects: a complete final closes; a later ask opens it again", () => {
    const s = subjectStatesOf([
      ex({ start: 0, end: 2, mark: A() }),
      ex({ start: 2, end: 4, mark: A(true) }),
      ex({ start: 4, end: 6, mark: B() }),
      ex({ start: 6, end: 8, mark: { id: "t-cccc", final: false } }),
      ex({ start: 8, end: 10, mark: { id: "t-cccc", final: true }, complete: false }), // streaming
    ]);
    expect([...s.open].sort()).toEqual(["t-cccc", "t-food"]);
    expect([...s.closed]).toEqual(["t-abcd"]);
    const again = subjectStatesOf([
      ex({ start: 0, end: 2, mark: A(true) }),
      ex({ start: 2, end: 4, mark: A() }),
    ]);
    expect([...again.open]).toEqual(["t-abcd"]);
    expect(again.closed.size).toBe(0);
  });

  it("an open subject he folded is one bar at its latest message; the live exchange stays out", () => {
    const units = [u("p1"), u("a1"), u("p2"), u("b1"), u("w3"), u("a3"), u("p4"), u("a4")];
    const exchanges = [
      ex({ start: 0, end: 2, owner: true, mark: A(), receipt: "unseen", at: 1 }),
      ex({ start: 2, end: 4, owner: true, mark: B() }),
      ex({ start: 4, end: 6, mark: A(), receipt: "unseen", at: 2 }),
      ex({ start: 6, end: 8, owner: true, mark: A(), complete: false }),
    ];
    const out = regroupSubjects(units, exchanges, undefined, new Set(), esc, undefined, {
      folded: new Set(["t-abcd"]),
    });
    expect(out.map((x) => x.key)).toEqual(["p2", "b1", "subject-fold:t-abcd", "p4", "a4"]);
    const bar = out[2].html;
    for (const k of ["p1", "a1", "w3", "a3"]) {
      expect(bar).toContain(`<${k}>`);
    }
    expect(bar).toContain("· 4 messages");
    expect(bar).toContain("· 2 unread");
    expect(bar).toContain('data-subject-fold="t-abcd"');
    expect(bar).toContain(" hidden>");
    // a fold kept for a subject that is not open changes nothing
    const closed = [ex({ start: 0, end: 2, mark: A(true) })];
    expect(
      regroupSubjects([u("p1"), u("a1")], closed, undefined, new Set(), esc, undefined, {
        folded: new Set(["t-abcd"]),
      }),
    ).toEqual([u("p1"), u("a1")]);
  });

  it("a final still closes its cycle as today, its bar counting the unread before it", () => {
    const out = regroupSubjects(
      [u("p1"), u("a1"), u("w2"), u("a2")],
      [
        ex({ start: 0, end: 2, owner: true, mark: A(), receipt: "unseen", at: 1 }),
        ex({ start: 2, end: 4, mark: A(true), receipt: "unseen", at: 2 }),
      ],
      undefined,
      new Set(),
      esc,
      undefined,
      { folded: new Set(["t-abcd"]) },
    );
    expect(out.map((x) => x.key)).toEqual(["p1", "subject-bar:w2", "a2"]);
    expect(out[1].html).toContain("· 1 unread");
    expect(out[1].html).toContain('data-tid="sg-w2"');
  });

  it("the focus GATHERS the subject at the bottom: the rest stays above in order, nothing hidden", () => {
    const units = [
      u("lead"),
      u("p1"),
      u("a1"),
      u("p2"),
      u("b1"),
      u("n1"),
      u("c1"),
      u("p4"),
      { key: "e", html: "" },
    ];
    const exchanges = [
      ex({ start: 1, end: 3, owner: true, mark: A() }),
      ex({ start: 3, end: 5, owner: true, mark: B() }),
      ex({ start: 5, end: 7 }), // untagged
      ex({ start: 7, end: 9, owner: true, complete: false }), // his prompt, the answer still coming
    ];
    const out = regroupSubjects(units, exchanges, undefined, new Set(), esc, undefined, {
      focus: "t-food",
    });
    expect(out.map((x) => x.key)).toEqual([
      "lead",
      "p1",
      "a1",
      "n1",
      "c1",
      "p4",
      "e",
      "subject-gather-head:t-food",
      "p2", // his prompt: open
      "b1", // FORK 2026-12-18 (topic blocks): the topic's latest answer stays open
      "topic-foot:t-food", // owner 17:50: every topic ends in Dismiss, finished or not
    ]);
    expect(out.map((x) => x.html).join("")).not.toContain("subject-out");
    expect(out[7].html).not.toContain("data-subject-dismiss"); // the head has none: Dismiss is at the foot
    expect(out[10].html).toContain('data-subject-dismiss="t-food"');
    expect(out[7].html).toContain(">Put back</button>");
    expect(out[7].html).toContain("topic-row--first"); // on the topic's wash
    expect(out[9].html).toContain("<b1>");
    // the other subject: its prompt and its final stay open; the interim answer and the wake line fold together
    const fin = regroupSubjects(
      [u("p1"), u("a1"), u("p2"), u("b1"), u("w3"), u("a3")],
      [
        ex({ start: 0, end: 2, owner: true, mark: A() }),
        ex({ start: 2, end: 4, owner: true, mark: B() }),
        ex({ start: 4, end: 6, mark: A(true) }),
      ],
      undefined,
      new Set(),
      esc,
      undefined,
      { focus: "t-abcd" },
    );
    expect(fin.map((x) => x.key)).toEqual([
      "p2",
      "b1",
      "subject-gather-head:t-abcd",
      "p1",
      "subject-interim:a1",
      "a3",
      "topic-foot:t-abcd", // its last answer is final: the one Dismiss, at the foot
    ]);
    expect(fin[6].html).toContain('data-subject-dismiss="t-abcd"');
    expect(fin[4].html).toContain("2 interim messages");
    expect(fin[4].html).toContain("<a1><w3>");
    // opened by a tap: the bar's own group id is in the expanded set
    const open = regroupSubjects(
      [u("p1"), u("a1"), u("w3"), u("a3")],
      [ex({ start: 0, end: 2, owner: true, mark: A() }), ex({ start: 2, end: 4, mark: A(true) })],
      undefined,
      new Set(["sgx-a1"]),
      esc,
      undefined,
      { focus: "t-abcd" },
    );
    expect(open[2].html).toContain('aria-expanded="true"');
  });

  it("a dismissed subject is one line at its latest message; its live exchange stays; unread counts only what is new", () => {
    const units = [u("p1"), u("a1"), u("p2"), u("b1"), u("w3"), u("a3"), u("p4"), u("a4")];
    const exchanges = [
      ex({ start: 0, end: 2, owner: true, mark: A(), receipt: "unseen", at: 10 }),
      ex({ start: 2, end: 4, owner: true, mark: B() }),
      ex({ start: 4, end: 6, mark: A(true), receipt: "unseen", at: 30 }),
      ex({ start: 6, end: 8, owner: true, mark: A(), complete: false }),
    ];
    const out = regroupSubjects(units, exchanges, undefined, new Set(), esc, undefined, {
      dismissed: new Map([["t-abcd", 20]]),
    });
    expect(out.map((x) => x.key)).toEqual(["p2", "b1", "subject-dismissed:t-abcd", "p4", "a4"]);
    const line = out[2].html;
    expect(line).toContain('data-subject-undismiss="t-abcd"');
    expect(line).toContain("· dismissed · 4 messages");
    expect(line).toContain("· 1 unread"); // a3 came after the dismissal, a1 before
    // gathered wins over dismissed
    const g = regroupSubjects(units, exchanges, undefined, new Set(), esc, undefined, {
      focus: "t-abcd",
      dismissed: new Map([["t-abcd", 20]]),
    });
    expect(g.map((x) => x.key)).not.toContain("subject-dismissed:t-abcd");
    expect(g.map((x) => x.key)).toContain("subject-gather-head:t-abcd");
  });

  it("the states say when he last asked about each subject", () => {
    const st = subjectStatesOf([
      ex({ start: 0, end: 2, owner: true, mark: A(), at: 5 }),
      ex({ start: 2, end: 4, mark: A(true), at: 9 }),
      ex({ start: 4, end: 6, owner: true, mark: B(), at: 7 }),
    ]);
    expect(st.asked.get("t-abcd")).toBe(5);
    expect(st.asked.get("t-food")).toBe(7);
  });

  it("the chip slots are written once the feed is known: caret when open, dot on an unread answer, focus", () => {
    const exchanges = [
      ex({ start: 0, end: 2, mark: A(), receipt: "unseen" }),
      ex({ start: 2, end: 4, mark: B(true), receipt: "unseen" }),
      ex({ start: 4, end: 6 }),
    ];
    const units = [
      { key: "p1", html: `${subjectChipSlot(0, "prompt")}<p1>` },
      { key: "a1", html: `<rail>${subjectChipSlot(0, "answer")}<a1></rail>` },
      { key: "b1", html: `${subjectChipSlot(1, "answer")}<b1>` },
      { key: "x", html: `${subjectChipSlot(2, "answer")}<x>` },
      { key: "y", html: "<y>" },
    ];
    const out = fillSubjectChips(units, exchanges, undefined, esc, "t-food");
    expect(out.map((x) => x.html).join("")).not.toContain("<!--subject-chip");
    expect(out[0].html).toContain("subject-chip--prompt");
    expect(out[0].html).toContain("data-subject-fold"); // open
    expect(out[0].html).not.toContain("subject-chip-dot"); // the dot is on the answer
    expect(out[1].html).toMatch(/^<rail><div class="subject-chip subject-chip--answer is-unread"/);
    expect(out[1].html).toContain("subject-chip-dot");
    expect(out[2].html).not.toContain("data-subject-fold"); // closed by its final
    expect(out[2].html).toContain('aria-pressed="true"');
    expect(out[3].html).toBe("<x>"); // untagged: the slot draws nothing
    expect(out[4]).toBe(units[4]);
  });

  it("the focus line: the badge, gathered below, N unread, and Put back (both clear the focus)", () => {
    const line = subjectFocusLineHtml(look, 3, 5, esc);
    expect(line).toContain('class="subject-badge is-focus"');
    expect(line.match(/data-subject-focus="t-abcd"/g)?.length).toBe(2);
    expect(line).toContain(">gathered below<");
    expect(line).toContain("· 3 unread");
    expect(line).toContain(">Put back</button>");
    expect(subjectFocusLineHtml(look, 0, 5, esc)).toContain("· 0 unread");
    expect(subjectFocusLineHtml(look, 0, 0, esc)).toContain("nothing of it in this chat yet");
  });
});

describe("subjectLookOf: a title that starts with an emoji (F3)", () => {
  it("takes the emoji as the icon and drops it from the name", () => {
    const look = subjectLookOf({ id: "t-1", title: "🧹 Tasks board triage" });
    expect(look.icon).toBe("🧹");
    expect(look.name).toBe("Tasks board triage");
  });
  it("keeps the card's own different icon and the whole title", () => {
    const look = subjectLookOf({ id: "t-1", title: "🧹 Tasks", icon: "📦" });
    expect(look.icon).toBe("📦");
    expect(look.name).toBe("🧹 Tasks");
  });
  it("keeps the default icon for a plain title", () => {
    expect(subjectLookOf({ id: "t-1", title: "Plain" }).icon).toBe(SUBJECT_ICON);
  });
});

describe("quoted marker lines outside answers (2026-12-18)", () => {
  it("drops marker-only lines from a summary row and keeps its words", () => {
    const row = {
      role: "user",
      content: [
        {
          type: "text",
          text: "Summary:\nThe disk was copied.\n⟦subject:t-mxstq6z4lpzy⟧\nThen it was checked.\n  ⟦subject:t-mxstq6z4lpzy final⟧\n",
        },
      ],
    };
    const out = rowWithoutQuotedMarks(row) as { content: Array<{ text: string }> };
    expect(out.content[0].text).toBe("Summary:\nThe disk was copied.\nThen it was checked.\n");
    expect(out).not.toBe(row);
  });
  it("leaves an answer, a marker inside a sentence and a row without markers alone", () => {
    const answer = { role: "assistant", content: "Done.\n⟦subject:t-abcd⟧" };
    expect(rowWithoutQuotedMarks(answer)).toBe(answer);
    const plain = { role: "user", content: "no marker here" };
    expect(rowWithoutQuotedMarks(plain)).toBe(plain);
    expect(withoutQuotedMarks("see ⟦subject:t-abcd⟧ in the text")).toBe(
      "see ⟦subject:t-abcd⟧ in the text",
    );
  });
});

// FORK 2026-12-18 (topic blocks, owner 17:01) — one block per topic, the bare minimum in view.
describe("topicBlocks", () => {
  const u = (key: string) => ({ key, html: `<${key}>` });
  const ex = (o: Partial<SubjectExchange> & Pick<SubjectExchange, "start" | "end">) => ({
    opener: true,
    owner: false,
    mark: null,
    complete: true,
    answers: 1,
    report: null,
    ...o,
  });
  const A = (final = false) => ({ id: "t-abcd", final });
  const B = (final = false) => ({ id: "t-food", final });
  const keys = (out: { key: string }[]) => out.map((x) => x.key);
  // p1/a1 A his prompt · w2/a2 A wake · p3/b3 B · w4/a4 A wake (the latest of A) · n5/c5 untagged · p6 live, no topic
  const units = ["p1", "a1", "w2", "a2", "p3", "b3", "w4", "a4", "n5", "c5", "p6"].map(u);
  const exchanges = [
    ex({ start: 0, end: 2, owner: true, mark: A() }),
    ex({ start: 2, end: 4, mark: A() }),
    ex({ start: 4, end: 6, owner: true, mark: B(true) }),
    ex({ start: 6, end: 8, mark: A() }),
    ex({ start: 8, end: 10 }),
    ex({ start: 10, end: 11, owner: true, complete: false, answers: 0 }),
  ];

  it("keeps closed the topics the old rest had closed before the cutoff, never open work, respecting reopen and pending", () => {
    const old = REST_CUTOFF - 90_000_000;
    const pending = pendingTopics(
      [
        { id: "t-old1", steps: [{ need: "q", ticket: null }] },
        { id: "t-food", steps: [{ need: null, ticket: { key: "worker" } }] },
      ],
      [
        { id: "q", ticket: "other" },
        { id: "guard:x", ticket: "worker" },
      ],
      { "t-old1": "t-abcd" },
      (a, b) => a === b,
    );
    expect([...pending.keys()]).toEqual(["t-abcd", "t-food"]);
    const draw = (final: boolean, at: number, opened = 0, waiting = false, done = false) =>
      topicBlocks(
        [u("prompt"), u("result")],
        [ex({ start: 0, end: 2, mark: A(final), at })],
        new Map([["t-abcd", { id: "t-abcd", name: "Parts", icon: "x", color: "#112233", done }]]),
        new Set(),
        esc,
        undefined,
        { reopened: new Map([["t-abcd", opened]]), pending: waiting ? pending : undefined },
      )[0].key;
    expect(draw(true, old)).toBe("subject-dismissed:t-abcd");
    expect(draw(true, REST_CUTOFF - 82_800_000)).toBe("topic-head:t-abcd");
    expect(draw(false, old)).toBe("topic-head:t-abcd");
    expect(draw(true, old, old)).toBe("topic-head:t-abcd");
    expect(draw(true, old, old - 1)).toBe("subject-dismissed:t-abcd");
    expect(draw(true, old, 0, true)).toBe("topic-head:t-abcd");
    // A card closed with proof rests without the final marker; open work, a reopen or a panel item still keep it.
    expect(draw(false, old, 0, false, true)).toBe("subject-dismissed:t-abcd");
    expect(draw(false, REST_CUTOFF - 82_800_000, 0, false, true)).toBe("topic-head:t-abcd");
    expect(draw(false, old, old, false, true)).toBe("topic-head:t-abcd");
    expect(draw(false, old, 0, true, true)).toBe("topic-head:t-abcd");
    // After the cutoff nothing rests by age: a day-old finished topic stays open.
    expect(draw(true, REST_CUTOFF + 1)).toBe("topic-head:t-abcd");
  });

  it("keeps blocked work, a decision and live choices out of the automatic fold", () => {
    const ids = pendingTopics(
      [
        { id: "park", state: "parked", steps: [] },
        { id: "ask", state: "needs-you", steps: [] },
        { id: "lost", state: "dropped", steps: [] },
        { id: "block", outcome: "blocked", steps: [] },
        { id: "child", steps: [{ outcome: "decision", need: null, ticket: null }] },
        { id: "ok", state: "done", steps: [] },
      ],
      [],
      { child: "parent" },
      (a, b) => a === b,
    );
    expect([...ids.keys()]).toEqual(["park", "ask", "lost", "block", "parent"]);
    const draw = (state: string) =>
      topicBlocks(
        [
          u("prompt"),
          { key: "choice", html: `<div class="choices choices--${state}" data-choices></div>` },
        ],
        [ex({ start: 0, end: 2, mark: A(true), at: 100 })],
        undefined,
        new Set(),
        esc,
      )[0].key;
    expect(draw("live")).toBe("topic-head:t-abcd");
    expect(draw("answered")).toBe("subject-dismissed:t-abcd");
  });

  it("keeps an unresolved failure beside later progress, folding it when resolved", () => {
    const page = [u("wake"), u("old"), u("question"), u("failure"), u("next"), u("progress")];
    const list = [10, 20, 30].map((at, i) =>
      ex({ start: 2 * i, end: 2 * i + 2, mark: A(), at, owner: i === 1 }),
    );
    const pending = pendingTopics(
      [{ id: "t-abcd", steps: [{ need: null, ticket: null, outcome: "blocked", changedAt: 19 }] }],
      [],
      {},
      (a, b) => a === b,
    );
    const draw = (open: boolean) =>
      topicBlocks(page, list, undefined, new Set(), esc, undefined, {
        pending: open ? pending : undefined,
      }).map((u) => u.key);
    expect(draw(true)).toContain("failure");
    expect(draw(true)).not.toContain("old");
    expect(draw(true)).toContain("progress");
    expect(draw(true).filter((k) => k === "question")).toHaveLength(1);
    expect(draw(false)).not.toContain("failure");
  });

  it.each(['class="choices choices--live"', 'data-amy-act="answer"'])(
    "a newer final never answers %s",
    (attr) => {
      const page = [u("wake"), { key: "ask", html: `<div ${attr}></div>` }, u("next"), u("update")];
      const list = [
        ex({ start: 0, end: 2, mark: A(), at: 10 }),
        ex({ start: 2, end: 4, mark: A(true), at: 20 }),
      ];
      const rows = topicBlocks(page, list, undefined, new Set(), esc);
      expect(rows.map((u) => u.key)).toEqual([
        "topic-head:t-abcd",
        "topic-bar:t-abcd",
        "ask",
        "update",
        "topic-foot:t-abcd",
      ]);
    },
  );

  // FORK 2026-12-25 (owner request 21:36): no shared rested-topics button. Each rested or dismissed topic is its own
  // collapsed line, in its own place.
  it("draws every rested or dismissed topic as its own collapsed line in place, with no rested-topics button", () => {
    const page = ["pre", "a", "b", "c", "d", "e"].map(u);
    const list = ["t-abcd", "t-food", "t-live", "t-rest", "t-last"].map((id, i) =>
      ex({
        start: i + 1,
        end: i + 2,
        mark: { id, final: i === 0 },
        at: 100,
      }),
    );
    const out = topicBlocks(page, list, undefined, new Set(), esc, undefined, {
      dismissed: new Map([
        ["t-food", 200],
        ["t-rest", 200],
      ]),
    });
    expect(keys(out)).toEqual([
      "pre",
      "subject-dismissed:t-abcd",
      "subject-dismissed:t-food",
      "topic-head:t-live",
      "c",
      "topic-foot:t-live",
      "subject-dismissed:t-rest",
      "topic-head:t-last",
      "e",
      "topic-foot:t-last",
    ]);
    const html = out.map((x) => x.html).join("");
    expect(html).not.toContain("tb-rested");
    expect(html).not.toContain("rested topic");
    expect(out.filter((x) => x.key.startsWith("subject-dismissed:"))).toHaveLength(3);
  });

  // FORK 2026-12-25 (owner request 21:32): an answer he was reading folded with no Dismiss tap. A newer exchange of the same topic moved the one he was reading into the closed topic bar.
  it("keeps an earlier exchange on his screen open when a newer one of its topic arrives", () => {
    const page = ["p1", "a1", "w2", "a2"].map(u);
    const list = [
      ex({ start: 0, end: 2, owner: true, mark: A(), at: Date.now() }),
      ex({ start: 2, end: 4, mark: A(), at: Date.now() }),
    ];
    const draw = (onScreen?: string[]) =>
      keys(
        topicBlocks(page, list, undefined, new Set(), esc, undefined, {
          onScreen: onScreen ? new Set(onScreen) : undefined,
        }),
      );
    expect(draw()).toEqual([
      "topic-head:t-abcd",
      "topic-bar:t-abcd",
      "p1",
      "a2",
      "topic-foot:t-abcd",
    ]);
    expect(draw(["a1"])).toEqual([
      "topic-head:t-abcd",
      "topic-bar:t-abcd",
      "p1",
      "a1",
      "a2",
      "topic-foot:t-abcd",
    ]);
    expect(draw(["a1", "w2"])).toEqual([
      "topic-head:t-abcd",
      "p1",
      "a1",
      "w2",
      "a2",
      "topic-foot:t-abcd",
    ]);
  });

  // FORK 2026-12-25 (butler decision 22:13): a topic line closes only by his Dismiss, in view or out of view.
  it("leaves a finished, seen, scrolled-away topic open; his Dismiss makes it one line; an old closed one stays closed", () => {
    const report = {
      key: "rp:x",
      title: "t",
      time: "",
      folded: false,
      receipt: "glimpsed" as const,
      openerUnit: "prompt",
    };
    const draw = (at: number, opts: Parameters<typeof topicBlocks>[6] = {}) =>
      keys(
        topicBlocks(
          [u("prompt"), u("result")],
          [ex({ start: 0, end: 2, mark: A(true), at, report, receipt: "glimpsed" })],
          new Map([
            ["t-abcd", { id: "t-abcd", name: "Parts", icon: "x", color: "#112233", done: true }],
          ]),
          new Set(),
          esc,
          undefined,
          opts,
        ),
      );
    const now = REST_CUTOFF + 3_600_000;
    expect(draw(now, { onScreen: new Set() })).toEqual([
      "topic-head:t-abcd",
      "topic-bar:t-abcd",
      "result",
      "topic-foot:t-abcd",
    ]);
    expect(draw(now, { dismissed: new Map([["t-abcd", now + 1]]) })).toEqual([
      "subject-dismissed:t-abcd",
    ]);
    // Glimpsed before the cutoff: the old rest had closed it today; it stays one line, never "dismissed".
    const before = REST_CUTOFF - 600_000;
    const old = topicBlocks(
      [u("prompt"), u("result")],
      [ex({ start: 0, end: 2, mark: A(true), at: before, report, receipt: "glimpsed" })],
      undefined,
      new Set(),
      esc,
      undefined,
      { restedBefore: new Set(["rp:x"]) },
    );
    expect(keys(old)).toEqual(["subject-dismissed:t-abcd"]);
    expect(old[0].html).not.toContain("dismissed ·");
    // The same answer glimpsed only after the cutoff: open.
    expect(draw(before)).toEqual([
      "topic-head:t-abcd",
      "topic-bar:t-abcd",
      "result",
      "topic-foot:t-abcd",
    ]);
  });

  it("still folds what he is looking at when he dismisses it himself", () => {
    const out = topicBlocks(
      [u("prompt"), u("result")],
      [ex({ start: 0, end: 2, mark: A(), at: 100 })],
      undefined,
      new Set(),
      esc,
      undefined,
      {
        dismissed: new Map([["t-abcd", 200]]),
        onScreen: new Set(["result"]),
      },
    );
    expect(keys(out)).toEqual(["subject-dismissed:t-abcd"]);
  });

  // FORK 2026-12-25 (owner request 21:36): each topic shows whether its task is finished or keeps going, from its card.
  it("marks a collapsed topic finished or keeps going from its card, and the mark follows the board", () => {
    const card = (steps: string[]) => ({
      id: "t-abcd",
      title: "Parts",
      state: "going",
      steps: steps.map((state) => ({ state })),
    });
    const line = (
      looks?: Map<
        string,
        ReturnType<typeof subjectLooksOf> extends Map<string, infer L> ? L : never
      >,
    ) =>
      topicBlocks(
        [u("prompt"), u("result")],
        [ex({ start: 0, end: 2, mark: A(), at: 100 })],
        looks,
        new Set(),
        esc,
        undefined,
        {
          dismissed: new Map([["t-abcd", 200]]),
        },
      );
    const open = line(subjectLooksOf([card(["done", "going"])]));
    const done = line(subjectLooksOf([card(["done", "done"])]));
    expect(keys(open)).toEqual(keys(done));
    expect(open[0].html).toContain('data-topic-mark="going"');
    expect(open[0].html).toContain("Keeps going");
    expect(done[0].html).toContain('data-topic-mark="finished"');
    expect(done[0].html).toContain("Finished");
    for (const st of ["todo", "claimed", "parked", "needs-you"]) {
      expect(line(subjectLooksOf([card(["done", st])]))[0].html).toContain(
        'data-topic-mark="going"',
      );
    }
    // No card, a dropped card or a step state it cannot read: no mark, never a guess.
    expect(line()[0].html).not.toContain("topic-mark");
    expect(line(subjectLooksOf([{ ...card(["done"]), state: "dropped" }]))[0].html).not.toContain(
      "topic-mark",
    );
    expect(
      line(subjectLooksOf([{ id: "t-abcd", title: "Parts", state: "going", steps: [{}] }]))[0].html,
    ).not.toContain("topic-mark");
  });

  it("blocks by last activity: head, one bar of the rest, his latest prompt, the latest answer; live run at the bottom", () => {
    const out = topicBlocks(units, exchanges, undefined, new Set(), esc);
    expect(keys(out)).toEqual([
      "topic-head:t-food",
      "p3",
      "b3",
      "topic-foot:t-food", // B's last answer is final: Dismiss at the foot
      "topic-head:t-abcd",
      "topic-bar:t-abcd",
      "p1",
      "a4",
      "topic-foot:t-abcd", // not finished: Dismiss all the same (owner 17:50)
      "topic-head:t-unsorted",
      "topic-bar:t-unsorted", // its wake line folds, as in any block
      "c5",
      "topic-foot:t-unsorted", // old, no topic: Dismiss too
      "p6",
    ]);
    const bar = out[5].html;
    expect(bar).toContain("· 4 earlier messages"); // a1, w2, a2, w4: 6 messages, 2 in view
    for (const k of ["<a1>", "<w2>", "<a2>", "<w4>"]) {
      expect(bar).toContain(k);
    }
    expect(out[8].html).toContain('data-subject-dismiss="t-abcd"');
    expect(out[8].html).toContain("topic-row--last");
    expect(out[0].html).toContain('class="topic-row topic-row--first"');
    expect(out[3].html).toContain("topic-row--last");
    expect(out[3].html).toContain('data-subject-dismiss="t-food"');
    expect(out[9].html).toContain("Unsorted");
    expect(out[9].html).not.toContain("data-subject-focus");
    expect(out[12].html).toContain('data-subject-dismiss="t-unsorted"');
    expect(out[13].html).toBe("<p6>"); // the live run with no topic: plain, in view
  });

  it("a done card closes its topic: Dismiss with no final", () => {
    const looks = new Map([
      ["t-abcd", { id: "t-abcd", name: "A", icon: "x", color: "#112233", done: true }],
    ]);
    const out = topicBlocks(units, exchanges, looks, new Set(), esc);
    expect(keys(out)).toContain("topic-foot:t-abcd");
  });

  it("a dismissed topic is one line in its place; gathered, it shows whole at the bottom on its wash", () => {
    const d = topicBlocks(units, exchanges, undefined, new Set(), esc, undefined, {
      dismissed: new Map([["t-abcd", 0]]),
    });
    expect(keys(d)).toContain("subject-dismissed:t-abcd");
    expect(keys(d)).not.toContain("topic-head:t-abcd");
    const g = topicBlocks(units, exchanges, undefined, new Set(), esc, undefined, {
      focus: "t-abcd",
    });
    expect(keys(g).slice(-6)).toEqual([
      "subject-gather-head:t-abcd",
      "p1",
      "subject-interim:a1",
      "a4",
      "topic-foot:t-abcd", // gathered, unfinished: Dismiss at its end
      "p6",
    ]);
    expect(keys(g)[keys(g).length - 1]).toBe("p6");
    expect(g.find((x) => x.key === "subject-gather-head:t-abcd")!.html).toContain(
      "topic-row--first",
    );
    expect(g.find((x) => x.key === "subject-gather-head:t-abcd")!.html).not.toContain("Dismiss");
  });

  it("an answer he folded with Read stays in view as its one line", () => {
    const one = [u("p1"), u("report:p1")];
    const out = topicBlocks(
      [...one],
      [ex({ start: 0, end: 1, owner: true, mark: A() }), ex({ start: 1, end: 2, mark: A() })],
      undefined,
      new Set(),
      esc,
    );
    expect(keys(out)).toEqual(["topic-head:t-abcd", "p1", "report:p1", "topic-foot:t-abcd"]);
  });

  it("a dismissed topic opens again by itself when an answer is written after the dismissal, the new input at its end", () => {
    const timed = exchanges.map((e, i) => ({ ...e, at: 100 + i })); // A's exchanges at 100, 101, 103
    const kept = topicBlocks(units, timed, undefined, new Set(), esc, undefined, {
      dismissed: new Map([["t-abcd", 103]]), // dismissed after its last answer: one line
    });
    // The dismissal is its own collapsed line, still reversible (no shared rested pile since 2026-12-25).
    expect(keys(kept)).toContain("subject-dismissed:t-abcd");
    expect(kept.find((u) => u.key === "subject-dismissed:t-abcd")?.html).toContain(
      'data-subject-undismiss="t-abcd"',
    );
    expect(keys(kept)).not.toContain("topic-head:t-abcd");
    // A wake answer for A lands after the dismissal (no prompt of his): the block is back, that answer in view.
    const later = timed.map((e, i) => (i === 3 ? { ...e, at: 200 } : e));
    const back = topicBlocks(units, later, undefined, new Set(), esc, undefined, {
      dismissed: new Map([["t-abcd", 150]]),
    });
    expect(keys(back)).not.toContain("subject-dismissed:t-abcd");
    const k = keys(back);
    expect(k.slice(k.indexOf("topic-head:t-abcd"), k.indexOf("topic-foot:t-abcd") + 1)).toEqual([
      "topic-head:t-abcd",
      "topic-bar:t-abcd",
      "p1",
      "a4",
      "topic-foot:t-abcd",
    ]);
    // An exchange with no time (old backfill) never reopens a dismissed topic.
    const old = topicBlocks(units, exchanges, undefined, new Set(), esc, undefined, {
      dismissed: new Map([["t-unsorted", 1]]),
    });
    expect(keys(old)).toContain("subject-dismissed:t-unsorted");
  });
});

// FORK 2026-12-28 (unsorted wakes, owner 07:09)
describe("inferWakeTopics", () => {
  const ex = (over: Partial<SubjectExchange>): SubjectExchange => ({
    start: 0,
    end: 1,
    opener: true,
    owner: false,
    mark: null,
    complete: true,
    answers: 1,
    report: null,
    ...over,
  });
  const T = "agent:main:tinker:mxparts1";

  it("borrows the latest earlier tag of the same ticket, else the first later one, never final", () => {
    const list = [
      ex({ from: T, mark: { id: "t-aaaa", final: false } }),
      ex({ from: T }),
      ex({ from: T, settled: true, complete: false, answers: 0 }),
      ex({ from: T, mark: { id: "t-bbbb", final: false } }),
      ex({ from: T }),
    ];
    const out = inferWakeTopics(list);
    expect(out[1].mark).toEqual({ id: "t-aaaa", final: false });
    expect(out[2].home).toBe("t-aaaa");
    expect(out[2].mark).toBeNull();
    expect(out[4].mark).toEqual({ id: "t-bbbb", final: false });
    expect(inferWakeTopics([ex({ from: T }), list[3]])[0].mark?.id).toBe("t-bbbb");
  });

  // FORK 2026-12-28 (round 2): a guess never reopens a topic the butler closed with `final`.
  it("after a final tag, a complete answer stays Unsorted and a silent row still goes home", () => {
    const list = [
      ex({ from: T, mark: { id: "t-aaaa", final: true } }),
      ex({ from: T }),
      ex({ from: T, settled: true, complete: false, answers: 0 }),
    ];
    const out = inferWakeTopics(list);
    expect(out[1].mark).toBeNull();
    expect(out[2].home).toBe("t-aaaa");
  });

  it("falls back to the board, then Auto-remind; leaves his prompts, live runs and other rows alone", () => {
    const board = new Map([[T, "t-cccc"]]);
    const list = [
      ex({ from: T }),
      ex({ reminder: true, settled: true, complete: false, answers: 0 }),
      ex({ owner: true }),
      ex({ from: T, complete: false }),
      ex({}),
      ex({ from: "agent:main:tinker:mxother1" }),
    ];
    const out = inferWakeTopics(list, board);
    expect(out[0].mark?.id).toBe("t-cccc");
    expect(out[1].home).toBe(AUTOREMIND_ID);
    expect(out.slice(2)).toEqual(list.slice(2));
  });
});

describe("ticketTopicsOf", () => {
  it("maps a ticket to its one card, through a join; a ticket on two cards names neither", () => {
    const step = (key: string) => ({ ticket: { key } });
    const m = ticketTopicsOf(
      [
        { id: "t-aaaa", steps: [step("k1"), step("k2")] },
        { id: "t-bbbb", steps: [step("k2"), { ticket: null }] },
        { id: "t-old1", steps: [step("k3")] },
        { id: "t-cccc", steps: [step("k3")] },
      ],
      { "t-old1": "t-cccc" },
    );
    expect([...m]).toEqual([
      ["k1", "t-aaaa"],
      ["k3", "t-cccc"],
    ]);
  });
});
