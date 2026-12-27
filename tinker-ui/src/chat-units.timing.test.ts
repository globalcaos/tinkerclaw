import { describe, expect, it } from "vitest";
import {
  buildChatUnits,
  type ChatUnitDeps,
  type ReportDeps,
  type ReportFound,
} from "./chat-units.js";
import { reinsertByTurnAnchor } from "./msg-order.js";
import { oneBoxPerRun } from "./timing-owner.js";

// FORK 2026-12-21 (timing-owner.ts) — a TURN TIMING box belongs to its turn. After many answers were
// dismissed, a work mega-chat showed 168 of them in one stack above the first prompt.
// Turn N is prompt pN, tool tN, answer aN and box bN, so a box drawn while its aN is not is an orphan.

type Row = Record<string, unknown>;

const T0 = 1_797_800_000_000;
const at = (n: number) => T0 + n * 60_000;
const A = "t-abcd";
const B = "t-food";

const prompt = (n: number, text = `question ${n}`): Row => ({
  role: "user",
  _uid: `p${n}`,
  idempotencyKey: `run-${n}`,
  timestamp: at(n),
  content: [{ type: "text", text }],
});
const wake = (n: number, text = `⟦AGENT:📦 Parts⟧ turn finished, part ${n}`): Row =>
  prompt(n, text);
const tool = (n: number): Row => ({
  role: "assistant",
  _uid: `t${n}`,
  timestamp: at(n) + 5_000,
  content: [{ type: "tool_use", id: `tu${n}`, name: "Bash", input: {} }],
});
const answer = (n: number, topic: string | null = n % 2 ? A : B): Row => ({
  role: "assistant",
  _uid: `a${n}`,
  timestamp: at(n) + 20_000,
  content: [{ type: "text", text: `This is answer ${n}.${topic ? `\n\n⟦subject:${topic}⟧` : ""}` }],
});
const box = (n: number, over: Row = {}): Row => ({
  role: "assistant",
  _uid: `b${n}`,
  _isPhaseTiming: true,
  content: "turn timing",
  _phaseRunId: `run-${n}`,
  ts: at(n) + 40,
  _anchorAt: at(n) + 40,
  _anchorPrompt: `question ${n}`,
  ...over,
});
const turn = (n: number): Row[] => [prompt(n), tool(n), answer(n)];
const span = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

/** What a reload does: the server's rows of turns `from..to`, and every box the browser stored, put back. */
function reloaded(from: number, to: number, boxes: Row[]): Row[] {
  const rows = span(from, to).flatMap(turn);
  reinsertByTurnAnchor(
    rows,
    boxes.map((m) => ({ m, turn: 1 })),
  );
  return rows;
}

const textOf = (msg: unknown): string | null => {
  const c = (msg as { content?: unknown }).content;
  return Array.isArray(c)
    ? ((c as Array<{ type: string; text?: string }>).find((b) => b.type === "text")?.text ?? null)
    : null;
};

function feed(rows: Row[], rep: Partial<ReportDeps> | null = {}, over: Partial<ChatUnitDeps> = {}) {
  const found: ReportFound[] = [];
  const units = buildChatUnits(rows, {
    renderMsg: (m) => `<div data-uid="${String((m as Row)._uid)}">${textOf(m) ?? ""}</div>`,
    extractUserText: textOf,
    expandedTools: new Set(),
    streamRunId: null,
    streamMsgUid: null,
    esc: (s) => s,
    skillNoticesHtmlAfter: () => "",
    renderThinkingIndicator: () => "",
    queuedRows: () => [],
    ...(rep
      ? {
          reports: {
            readKeys: new Set<string>(),
            tailInFlight: false,
            seen: (x) => x.found && found.push(x.found),
            ...rep,
          },
        }
      : {}),
    ...over,
  });
  const keys = units.map((u) => u.key);
  const boxes = keys.filter((k) => /^u:b\d+$/.test(k)).map((k) => Number(k.slice(3)));
  return {
    keys,
    boxes,
    /** Boxes in view whose own answer is not in view. */
    orphans: boxes.filter((n) => !keys.includes(`u:a${n}`)),
    html: units.map((u) => u.html).join(""),
    key: (n: number) => found.find((f) => f.answerUnit === `u:a${n}`)?.key ?? "",
  };
}

describe("a TURN TIMING box belongs to its turn", () => {
  const stored = span(1, 40).map((n) => box(n));

  it("a reload draws no box whose turn is not on the page, and keeps it in the page's rows", () => {
    const rows = reloaded(31, 40, stored);
    const before = rows.slice();
    const f = feed(rows);
    expect(f.orphans).toEqual([]);
    expect(f.boxes).toEqual([40, 39].toSorted((a, b) => a - b)); // each topic's latest answer
    expect(f.html).not.toContain('data-uid="b30"');
    expect(f.html).toContain('data-uid="b31"'); // folded with its turn, still in the document
    expect(rows).toEqual(before);
    expect(rows.filter((r) => r._isPhaseTiming)).toHaveLength(40);
  });

  it("the same in a chat that is not a mega-chat", () => {
    const f = feed(reloaded(38, 40, stored), null);
    expect(f.boxes).toEqual([38, 39, 40]);
    expect(f.orphans).toEqual([]);
  });

  it("Dismiss on one answer, on many, on a whole topic, then a reload: no box is left behind", () => {
    const live = span(31, 40).flatMap((n) => [prompt(n), box(n), tool(n), answer(n)]);
    for (const rows of [live, reloaded(31, 40, stored)]) {
      const open = feed(rows);
      const one = feed(rows, { readKeys: new Set([open.key(40)]) });
      expect(one.boxes).toEqual([39]);
      const many = feed(rows, { readKeys: new Set(span(32, 40).map(open.key)) });
      expect(many.boxes).toEqual([]);
      const topic = feed(rows, { dismissedSubjects: new Map([[A, at(99)]]) });
      expect(topic.boxes).toEqual([40]);
      const all = feed(rows, {
        dismissedSubjects: new Map([
          [A, at(99)],
          [B, at(99)],
        ]),
      });
      expect(all.boxes).toEqual([]);
      // Each dismissed topic is its own collapsed line (no shared rested-topics pile since 2026-12-25).
      expect([...all.keys].sort()).toEqual(
        [`subject-dismissed:${A}`, `subject-dismissed:${B}`, "~thinking"].sort(),
      );
      for (const id of [A, B]) {
        expect(all.html).toContain(`data-subject-undismiss="${id}"`);
      }
    }
  });

  it("older messages loaded: each box comes back in its own turn, wherever the page kept it", () => {
    const rows = reloaded(31, 40, stored);
    const first = rows.findIndex((r) => r.role === "user");
    const older = [...rows.slice(0, first), ...span(21, 30).flatMap(turn), ...rows.slice(first)];
    const f = feed(older, null);
    expect(f.boxes).toEqual(span(21, 40));
    expect(f.orphans).toEqual([]);
    for (const n of span(21, 40)) {
      const i = f.keys.indexOf(`u:b${n}`);
      expect(i).toBeGreaterThan(f.keys.indexOf(`u:p${n}`));
      expect(n === 40 || i < f.keys.indexOf(`u:p${n + 1}`)).toBe(true);
    }
  });

  it("the page's front trimmed: the boxes of the turns that left go with them", () => {
    const rows = span(31, 40).flatMap((n) => [prompt(n), box(n), tool(n), answer(n)]);
    const trimmed = rows.filter((r) => r._isPhaseTiming || Number(String(r._uid).slice(1)) >= 39);
    expect(feed(trimmed, null).boxes).toEqual([39, 40]);
  });

  it("a page cut in the middle of a turn: its box waits for the prompt, unless the page saw its run write", () => {
    const rows = reloaded(38, 40, stored).filter((r) => r._uid !== "p38");
    expect(feed(rows, null).boxes).toEqual([39, 40]);
    const seen = rows.map((r) => (r._uid === "a38" ? { ...r, _runId: "run-38" } : r));
    const f = feed(seen, null);
    expect(f.boxes).toEqual([38, 39, 40]);
    expect(f.keys.indexOf("u:b38")).toBeLessThan(f.keys.indexOf("u:p39"));
  });

  it("a hole in the page (a trim keeps watched rows): the missing turns' boxes do not join the turn before the hole", () => {
    const rows = [...turn(1), box(1), box(2), box(3), box(4), ...turn(5), box(5)];
    for (const rep of [null, {}]) {
      expect(feed(rows, rep).html).not.toMatch(/data-uid="b[234]"/);
      expect(feed(rows, rep).orphans).toEqual([]);
    }
  });

  it("a reflection's box has its own run id and no prompt: it stays with the 🌿 section that closes its run", () => {
    const leaf = {
      ...answer(1, null),
      _uid: "f1",
      content: [{ type: "text", text: "🌿 FRACTAL: a lesson" }],
    };
    const own = box(1, { _uid: "b9", _phaseRunId: "reflection", _anchorAt: at(1) + 21_000 });
    const f = feed([...turn(1), box(1), own, leaf, ...turn(2)], null);
    expect(f.html).toContain('data-uid="b9"');
    expect(f.html.indexOf('data-uid="b9"')).toBeLessThan(f.html.indexOf('data-uid="f1"'));
  });

  it("a retry runs under a fresh id below the old prompt: its box is in view while it runs and after", () => {
    const again = box(1, { _uid: "b2", _phaseRunId: "retry", _anchorAt: at(3) });
    const old = [prompt(1), box(1), { ...answer(1, null), _uid: "e1" }];
    expect(feed([...old, again], null, { turnInFlight: true }).boxes).toEqual([1, 2]);
    const wrote = { ...answer(2, null), _runId: "retry" };
    expect(feed([...old, again, wrote], null).boxes).toEqual([1, 2]);
  });

  it("a wake with no reply folds with its box; it reopens nothing he dismissed and moves no topic", () => {
    const quiet = [wake(3), box(3), tool(3)];
    const head = [prompt(1), box(1), answer(1), prompt(2), box(2), answer(2, null)];
    for (const rows of [
      [...head, ...quiet],
      [...head, ...quiet, prompt(4), box(4), answer(4)],
    ]) {
      const f = feed(rows);
      expect(f.orphans).toEqual([]);
      expect(f.html).toContain('data-uid="b3"');
      expect(f.html).toContain('data-uid="p3"');
      const d = feed(rows, { dismissedSubjects: new Map([["t-unsorted", at(2) + 30_000]]) });
      expect(d.keys).toContain("subject-dismissed:t-unsorted");
      expect(d.orphans).toEqual([]);
      expect(d.html).toContain('data-uid="b3"');
    }
  });

  it("his own prompt that got no answer: in view while it is the last, then with the answer that followed", () => {
    const rows = [prompt(1), box(1), answer(1), prompt(2), box(2)];
    expect(feed(rows).keys.slice(-3)).toEqual(["u:p2", "u:b2", "~thinking"]);
    const f = feed([...rows, prompt(3), box(3), answer(3)]);
    expect(f.orphans).toEqual([]);
    expect(f.html).toContain('data-uid="p2"');
  });

  it("the box of a wake that is starting never sits in the topic above; its row takes it over", () => {
    const old = [prompt(1), box(1), tool(1), answer(1)];
    const early = box(2, { _anchorPrompt: "question 1" }); // written before the wake's row reached the page
    const dismissed = { dismissedSubjects: new Map([[A, at(99)]]) };
    // The answer above is as finished as it was: it stays folded, whole, and keeps its buttons when it is open.
    const folded = feed([...old, early], { ...dismissed, tailInFlight: true });
    expect(folded.keys).toEqual([`subject-dismissed:${A}`, "u:b2", "~thinking"]);
    expect(folded.html).toContain(`data-subject-undismiss="${A}"`);
    expect(feed([...old, early], { tailInFlight: true }).keys).toContain("report-acts:u:a1");
    for (const rep of [{}, dismissed]) {
      const starting = feed([...old, early], { ...rep, tailInFlight: true });
      expect(starting.keys.slice(-2)).toEqual(["u:b2", "~thinking"]);
      const running = feed([...old, early, wake(2), tool(2)], { ...rep, tailInFlight: true });
      expect(running.keys.slice(-4)).toEqual(["u:p2", "u:b2", "u:t2", "~thinking"]);
      const ended = feed([...old, early, wake(2), tool(2), answer(2)], rep);
      expect(ended.orphans).toEqual([]);
      expect(ended.boxes).toContain(2);
      expect(ended.keys.indexOf("u:b2")).toBeLessThan(ended.keys.indexOf("u:a2"));
    }
  });

  it("a live turn ends while the others are folded: its box stays with it and folds with it", () => {
    const old = span(1, 6).flatMap((n) => [prompt(n), box(n), tool(n), answer(n)]);
    const dismissedSubjects = new Map([
      [A, at(6) + 30_000],
      [B, at(6) + 30_000],
    ]);
    const running = feed([...old, prompt(7), box(7), tool(7)], {
      dismissedSubjects,
      tailInFlight: true,
    });
    expect(running.boxes).toEqual([7]);
    const rows = [...old, prompt(7), box(7), tool(7), answer(7)];
    const ended = feed(rows, { dismissedSubjects });
    expect(ended.boxes).toEqual([7]);
    expect(ended.orphans).toEqual([]);
    expect(
      feed(rows, {
        dismissedSubjects: new Map([
          [A, at(99)],
          [B, at(99)],
        ]),
      }).boxes,
    ).toEqual([]);
  });

  it("wakes of one worker open with the same words: a box never moves to a later one", () => {
    const same = `⟦AGENT:📦 A worker with a rather long ticket title here⟧ turn finished, continue. ${"x".repeat(40)}`;
    const mine = (n: number) => box(n, { _anchorPrompt: same.slice(0, 80) });
    const rows = [38, 39, 40].flatMap((n) => [wake(n, `${same} ${n}`), tool(n), answer(n)]);
    reinsertByTurnAnchor(
      rows,
      span(1, 40).map((n) => ({ m: mine(n), turn: 1 })),
    );
    const f = feed(rows, null);
    expect(f.boxes).toEqual([38, 39, 40]);
    expect(f.keys.indexOf("u:b38")).toBeLessThan(f.keys.indexOf("u:p39"));
  });

  it("a page that holds nothing but a wake with no reply folds it into the topic the backfill gives it", () => {
    const rows = [{ ...wake(1), __openclaw: { id: "x1" } }, box(1), tool(1)];
    const topicMap = new Map([["oc:x1", A]]);
    expect(feed(rows, { topicMap, dismissedSubjects: new Map([[A, at(99)]]) }).boxes).toEqual([]);
    expect(feed(rows, { topicMap }).boxes).toEqual([]);
    expect(feed(rows, { topicMap, focus: A }).html).toContain('data-uid="b1"');
  });

  it("two stored boxes of one run (a reload in the middle of a turn) come back as one, with the stages of both", () => {
    const e = (label: string, startedAt: number) => ({ label, startedAt, ms: 1, done: true });
    const pairs = [
      { id: "x", row: box(1, { _phaseEntries: [e("sending", 1), e("choosing", 2)] }) },
      { id: "y", row: box(1, { _phaseEntries: [e("choosing", 2), e("memory", 3)] }) },
      { id: "z", row: box(2, { _phaseEntries: [e("sending", 9)] }) },
      { id: "w", row: box(3, { _phaseRunId: "" }) },
      { id: "v", row: box(3, { _phaseRunId: "" }) },
    ];
    const copy = structuredClone(pairs);
    const out = oneBoxPerRun(pairs);
    expect(out.map((r) => r.id)).toEqual(["x", "z", "w", "v"]);
    expect((out[0].row._phaseEntries as Array<{ label: string }>).map((p) => p.label)).toEqual([
      "sending",
      "choosing",
      "memory",
    ]);
    expect(pairs).toEqual(copy);
  });

  it("a box or a prompt with no run id goes by its time", () => {
    const rows = [38, 39, 40].flatMap(turn).map(({ idempotencyKey: _k, ...r }) => r as Row);
    reinsertByTurnAnchor(
      rows,
      span(1, 40).map((n) => ({ m: box(n, { _phaseRunId: n % 2 ? "" : `run-${n}` }), turn: 1 })),
    );
    const f = feed(rows, null);
    expect(f.boxes).toEqual([38, 39, 40]);
    expect(f.orphans).toEqual([]);
  });
});
