import MarkdownIt from "markdown-it";
import { describe, expect, it } from "vitest";
import {
  buildChatUnits,
  type ChatUnitDeps,
  type ReportDeps,
  type ReportFound,
} from "./chat-units.js";
import { reportKey, type ExchangeMark, type Receipt } from "./report-acts.js";
import type { SubjectLook, SubjectStates } from "./subject-groups.js";
import { topicDismissals } from "./topic-dismissals.js";

// FORK 2026-12-17 (mega-chat subjects, tinker-ui.md §5.8CA) — the feed with the butler's subject markers: the marker is
// never drawn or keyed, tagged rows get a chip, a final answer gathers its cycle, a dismissed cycle is one faint line.

type Row = Record<string, unknown>;

const md = MarkdownIt({ html: false, linkify: true, breaks: true });

const textOf = (msg: unknown): string | null => {
  const c = (msg as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return c.find((b) => b.type === "text")?.text ?? null;
};
const user = (uid: string, text: string): Row => ({
  role: "user",
  _uid: uid,
  content: [{ type: "text", text }],
});
const say = (uid: string, text: string): Row => ({
  role: "assistant",
  _uid: uid,
  content: [{ type: "text", text }],
});

function deps(over: Partial<ChatUnitDeps> = {}): ChatUnitDeps {
  return {
    renderMsg: (msg) => {
      const m = msg as Row;
      return `<div class="msg ${String(m.role)}" data-uid="${String(m._uid)}">${md.render(textOf(m) ?? "")}</div>`;
    },
    extractUserText: textOf,
    expandedTools: new Set(),
    streamRunId: null,
    streamMsgUid: null,
    esc: (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"),
    skillNoticesHtmlAfter: () => "",
    renderThinkingIndicator: () => "",
    queuedRows: () => [],
    ...over,
  };
}

const LOOKS = new Map<string, SubjectLook>([
  ["t-abcd", { id: "t-abcd", name: "Parts order", icon: "📦", color: "#2e7d6b" }],
  ["t-food", { id: "t-food", name: "Lunch", icon: "🍝", color: "#b5651d" }],
]);

function reports(over: Partial<ReportDeps> = {}): {
  deps: ReportDeps;
  seen: Array<ExchangeMark & { found?: ReportFound }>;
} {
  const seen: Array<ExchangeMark & { found?: ReportFound }> = [];
  return {
    seen,
    deps: {
      readKeys: new Set(),
      tailInFlight: false,
      subjects: LOOKS,
      seen: (x) => seen.push(x),
      ...over,
    },
  };
}

const ANSWER = "The parts are ordered.\n\n```points\nParts ordered\nSupplier\nDate\n```";
const rows = [
  user("p1", "please order the parts"),
  say("a1", "On it, a worker has it.\n\n⟦subject:t-abcd⟧"),
  user("u2", "what about lunch?"),
  say("b1", "Pasta.\n\n⟦subject:t-food⟧"),
  user("w1", "⟦AGENT:📦 Parts order⟧ The worker stopped short."),
  say("a2", "I sent it back for rework.\n⟦subject:t-abcd⟧\n"),
  user("w2", "⟦AGENT:📦 Parts order⟧ The ticket finished; tell the owner."),
  say("a3", `${ANSWER}\n\n   ⟦subject:t-abcd final⟧  \n`),
];

const keysOf = (units: { key: string }[]) => units.map((u) => u.key);

describe("buildChatUnits — mega-chat subjects", () => {
  it("the marker is never drawn, in the mega view or any other chat", () => {
    for (const over of [{}, { reports: reports().deps }]) {
      const all = buildChatUnits(rows, deps(over))
        .map((u) => u.html)
        .join("");
      expect(all).not.toContain("⟦subject");
      expect(all).toContain("I sent it back for rework.");
    }
    // no chip, no bar outside the mega view
    const plain = buildChatUnits(rows, deps())
      .map((u) => u.html)
      .join("");
    expect(plain).not.toContain("subject-");
  });

  it("the report is keyed and titled on the answer without its marker", () => {
    const r = reports();
    buildChatUnits(rows, deps({ reports: r.deps }));
    const last = r.seen.at(-1)?.found;
    expect(last?.key).toBe(reportKey(ANSWER));
    expect(last?.source).not.toContain("⟦");
    expect(last?.title).toBe("Parts ordered");
    expect(r.seen.map((x) => x.report)).toEqual([
      reportKey("On it, a worker has it."),
      reportKey("Pasta."),
      reportKey("I sent it back for rework."),
      reportKey(ANSWER),
    ]);
  });

  // FORK 2026-12-18 (topic blocks, owner 17:01): one block per topic, by last activity; head, one bar, his latest
  // prompt, the latest answer; Dismiss at the foot only when the topic is closed.
  it("topic blocks: head, one bar of the rest, his prompt, the final and its buttons, Dismiss at the foot", () => {
    const r = reports();
    const units = buildChatUnits(rows, deps({ reports: r.deps }));
    expect(keysOf(units)).toEqual([
      "topic-head:t-food",
      "u:u2",
      "u:b1",
      "report-acts:u:b1",
      "topic-foot:t-food",
      "topic-head:t-abcd",
      "topic-bar:t-abcd",
      "u:p1",
      "u:a3",
      "report-acts:u:a3",
      "topic-foot:t-abcd",
      "~thinking",
    ]);
    const bar = units[6].html;
    expect(bar).toContain('data-tid="tb-t-abcd"');
    expect(bar).toContain("📦");
    expect(bar).toContain("Parts order");
    expect(bar).toContain("4 earlier messages");
    expect(bar).toContain('<div class="subject-bar-body" hidden>');
    for (const uid of ["a1", "w1", "a2", "w2"]) {
      expect(bar).toContain(`data-uid="${uid}"`);
    }
    expect(bar).not.toContain('data-uid="a3"');
    // chips: on his prompt, on the final, on the other subject's prompt and answer
    expect(units[7].html).toContain("subject-chip--prompt");
    expect(units[7].html).toContain('data-subject="t-abcd"');
    expect(units[8].html).toContain("subject-chip--answer");
    expect(units[1].html).toContain('data-subject="t-food"');
    expect(units[2].html).toContain("🍝");
    // every row of a block sits on its wash; the foot holds the one Dismiss
    expect(units[5].html).toContain('class="topic-row topic-row--first" data-topic-row="t-abcd"');
    expect(units[10].html).toContain('data-subject-dismiss="t-abcd"');
    expect(units[10].html).toContain("topic-row--last");
    expect(units.filter((u) => u.html.includes("data-report-read"))).toHaveLength(0);
  });

  it("the bar opens in place when its key is in the expanded set", () => {
    const units = buildChatUnits(
      rows,
      deps({ reports: reports().deps, expandedTools: new Set(["tb-t-abcd"]) }),
    );
    const bar = units.find((u) => u.key === "topic-bar:t-abcd")?.html ?? "";
    expect(bar).toContain('aria-expanded="true"');
    expect(bar).toContain('<div class="subject-bar-body">');
  });

  it("a final he marked Read before the blocks: its one line is the block's latest answer", () => {
    const r = reports({ readKeys: new Set([reportKey(ANSWER) ?? ""]) });
    const units = buildChatUnits(rows, deps({ reports: r.deps }));
    expect(keysOf(units)).toEqual([
      "topic-head:t-food",
      "u:u2",
      "u:b1",
      "report-acts:u:b1",
      "topic-foot:t-food",
      "topic-head:t-abcd",
      "topic-bar:t-abcd",
      "u:p1",
      "report:u:w2",
      "topic-foot:t-abcd",
      "~thinking",
    ]);
    const line = units[8].html;
    expect(line).toContain(`data-report-key="${reportKey(ANSWER)}"`);
    expect(line).toContain("data-report-open");
    expect(line).toContain("Parts ordered");
  });

  it("a dismissed topic is one line, in the order of its last activity", () => {
    const units = buildChatUnits(
      rows,
      deps({ reports: reports({ dismissedSubjects: new Map([["t-abcd", 0]]) }).deps }),
    );
    expect(keysOf(units)).toEqual([
      "topic-head:t-food",
      "u:u2",
      "u:b1",
      "report-acts:u:b1",
      "topic-foot:t-food",
      "subject-dismissed:t-abcd",
      "~thinking",
    ]);
    expect(units[5].html).toContain('data-subject-undismiss="t-abcd"');
  });

  it("before the final lands (or while it streams) the subject stays in place, each row with its chip", () => {
    const early = rows.slice(0, 6);
    const units = buildChatUnits(early, deps({ reports: reports().deps }));
    expect(keysOf(units)).toEqual([
      "topic-head:t-food",
      "u:u2",
      "u:b1",
      "report-acts:u:b1",
      "topic-foot:t-food",
      "topic-head:t-abcd",
      "topic-bar:t-abcd",
      "u:p1",
      "u:a2",
      "report-acts:u:a2",
      "topic-foot:t-abcd",
      "~thinking",
    ]);
    expect(keysOf(units)).toContain("topic-foot:t-abcd"); // no final yet: Dismiss all the same (owner 17:50)
    expect(units.filter((u) => u.html.includes("subject-chip")).length).toBe(5); // a1, w1 sit in the bar (one unit)
    const going = buildChatUnits(rows, deps({ reports: reports({ tailInFlight: true }).deps }));
    expect(keysOf(going)).toContain("topic-foot:t-abcd"); // still being written: Dismiss too, the work goes on
    expect(keysOf(going)).toContain("u:w2"); // the run being written shows whole
    expect(keysOf(going)).toContain("u:p1");
  });

  it("no marker anywhere: the units are exactly as before, with or without the subjects", () => {
    const plainRows = rows.map((r) =>
      r.role === "assistant"
        ? say(String(r._uid), textOf(r)!.replace(/\n*\s*⟦subject:[^⟧]*⟧\s*$/u, ""))
        : r,
    );
    const a = buildChatUnits(plainRows, deps({ reports: reports().deps }));
    const b = buildChatUnits(plainRows, deps({ reports: reports({ subjects: undefined }).deps }));
    expect(a).toEqual(b);
    expect(a.map((u) => u.html).join("")).not.toContain("subject-");
    expect(keysOf(a)).toEqual([
      "u:p1",
      "u:a1",
      "report-acts:u:a1",
      "u:u2",
      "u:b1",
      "report-acts:u:b1",
      "u:w1",
      "u:a2",
      "report-acts:u:a2",
      "u:w2",
      "u:a3",
      "report-acts:u:a3",
      "~thinking",
    ]);
  });

  it("a card the page has not read shows the fallback look", () => {
    const units = buildChatUnits(rows, deps({ reports: reports({ subjects: new Map() }).deps }));
    const bar = units.find((u) => u.key === "topic-head:t-abcd")?.html ?? "";
    expect(bar).toContain("🔖");
    expect(bar).toContain(">Topic<");
  });
});

// FORK 2026-12-18 (subjects weave, chat lane): the mega-chat as the OS — tell apart, filter, collapse, never miss.
describe("buildChatUnits — subjects weave", () => {
  // Keep the unseen final within the first day so this exercises the unread dot.
  const recent = Date.now() - rows.length * 60_000;
  const timed = rows.map((r, i) => ({ ...r, timestamp: recent + i * 60_000 }));

  it.each(["visible", "offscreen"])(
    "does not reapply legacy rest to an open %s topic on a late board update",
    (where) => {
      const at = Date.parse("2026-12-24T18:00:00Z");
      const history = [
        { ...user("p1", "Check the order"), timestamp: at },
        { ...say("a1", `${ANSWER}\n\n⟦subject:t-abcd⟧`), timestamp: at + 1000 },
      ];
      const opened = new Map<string, number>();
      const draw = (done: boolean, dismissed = false) => {
        const r = reports({
          subjects: new Map([["t-abcd", { ...LOOKS.get("t-abcd")!, done }]]),
          reopenedSubjects: opened,
          rememberOpenTopics: (ids) => {
            for (const id of ids) opened.set(id, at + 5000);
          },
          dismissedSubjects: dismissed ? new Map([["t-abcd", at + 6000]]) : undefined,
          onScreen: new Set(done && where === "visible" ? ["u:a1"] : []),
        });
        return keysOf(buildChatUnits(history, deps({ reports: r.deps })));
      };
      expect(draw(false)).toContain("topic-head:t-abcd");
      expect(draw(true)).toContain("u:a1");
      expect(draw(true, true)).toContain("subject-dismissed:t-abcd");
    },
  );

  it("keeps an offscreen topic open when the board joins it to a finished one", () => {
    const at = Date.parse("2026-12-24T18:00:00Z");
    const page = [
      { ...user("p1", "Check the order"), timestamp: at },
      { ...say("a1", "Ready.\n\n⟦subject:t-abcd⟧"), timestamp: at + 1000 },
    ];
    const opened = new Map<string, number>();
    const draw = (joined: boolean, dismissed = false) => {
      const r = reports({
        subjects: new Map([["t-food", { ...LOOKS.get("t-food")!, done: true }]]),
        topicAlias: joined ? new Map([["t-abcd", "t-food"]]) : undefined,
        reopenedSubjects: opened,
        rememberOpenTopics: (ids) => {
          for (const id of ids) opened.set(id, at + 3000);
        },
        dismissedSubjects: dismissed ? new Map([["t-food", at + 6000]]) : undefined,
        onScreen: new Set(),
      });
      return keysOf(buildChatUnits(page, deps({ reports: r.deps })));
    };
    expect(draw(false)).toContain("topic-head:t-abcd");
    expect(draw(true)).toContain("topic-head:t-food");
    expect(draw(true, true)).toContain("subject-dismissed:t-food");
  });

  it("keeps a legacy topic open across a late receipt and reload without writing a dismissal", () => {
    const at = Date.parse("2026-12-25T18:00:00Z");
    const history = [
      { ...user("p1", "Check the order"), timestamp: at },
      { ...say("a1", `${ANSWER}\n\n⟦subject:t-abcd final⟧`), timestamp: at + 1000 },
    ];
    const store = () =>
      topicDismissals(
        async () => {
          throw new Error("unexpected write");
        },
        () => {},
        () => {},
        () => null,
      );
    const draw = (area: string, receipt: boolean) => {
      const client = store();
      const r = reports({
        reopenedSubjects: client.reopened(area),
        rememberOpenTopics: (ids) => client.rememberOpenTopics(area, ids),
        restedBefore: new Set(receipt ? [reportKey(ANSWER)!] : []),
      });
      return buildChatUnits(history, deps({ reports: r.deps }));
    };
    expect(keysOf(draw("early", true))).toContain("subject-dismissed:t-abcd");
    expect(keysOf(draw("late", false))).toContain("u:a1");
    expect(keysOf(draw("late", true))).toContain("u:a1");
    expect(keysOf(draw("early", true))).toContain("subject-dismissed:t-abcd");
  });

  it("every chip shows the swatch and is the subject's filter button", () => {
    const units = buildChatUnits(rows, deps({ reports: reports().deps }));
    const chips =
      units
        .map((u) => u.html)
        .join("")
        .match(/<div class="subject-chip [^]*?<\/div>/g) ?? [];
    expect(chips.length).toBe(8); // u2, b1, p1, a3, and a1, w1, a2, w2 inside the bar
    for (const c of chips) {
      expect(c).toContain('class="subject-swatch"');
      expect(c).toMatch(/data-subject-focus="t-(abcd|food)"/);
    }
    expect(units.find((u) => u.key === "topic-bar:t-abcd")?.html).toContain(
      'class="subject-swatch"',
    );
  });

  it("focus: the subject is gathered at the bottom, the rest stays above in order, the line sits on top", () => {
    const r = reports({ focus: "t-food", receipts: new Map() });
    const units = buildChatUnits(rows, deps({ reports: r.deps }));
    expect(keysOf(units)).toEqual([
      "subject-focus-line",
      "topic-head:t-abcd",
      "topic-bar:t-abcd",
      "u:p1",
      "u:a3",
      "report-acts:u:a3",
      "topic-foot:t-abcd",
      "subject-gather-head:t-food",
      "u:u2",
      "u:b1", // the topic's latest answer: open
      "report-acts:u:b1",
      "topic-foot:t-food",
      "~thinking",
    ]);
    const line = units[0].html;
    expect(line).toContain("Lunch");
    expect(line).toContain("· 1 unread");
    expect(line).toContain(">Put back</button>");
    expect(units[8].html).toContain('aria-pressed="true"'); // the focused subject's chip reads pressed
    expect(units.map((u) => u.html).join("")).not.toContain("subject-out");
    // no focus: no line, no gather
    const all = buildChatUnits(rows, deps({ reports: reports().deps }));
    expect(keysOf(all)).not.toContain("subject-focus-line");
    expect(keysOf(all).some((k) => k.startsWith("subject-gather-head"))).toBe(false);
  });

  it("blocks fold every topic: the chips carry no fold caret, and an old fold of his changes nothing", () => {
    const early = rows.slice(0, 6);
    const open = buildChatUnits(early, deps({ reports: reports().deps }));
    expect(open.map((u) => u.html).join("")).not.toContain("data-subject-fold");
    const folded = buildChatUnits(
      early,
      deps({ reports: reports({ foldedSubjects: new Set(["t-abcd"]) }).deps }),
    );
    expect(keysOf(folded)).toEqual(keysOf(open));
  });

  it("never miss: unread per subject from the receipts; a dot on an unread answer; the bar says how many", () => {
    const seenStates: SubjectStates[] = [];
    const r = reports({
      receipts: new Map<string, Receipt>([
        [reportKey("I sent it back for rework.") ?? "", "glimpsed"],
      ]),
      subjectsSeen: (s) => seenStates.push(s),
    });
    const units = buildChatUnits(timed, deps({ reports: r.deps }));
    // a1 is older than the glimpsed a2: scrolled past. a3 is newer and unseen. Lunch is its own subject.
    expect(seenStates.length).toBe(1);
    const states = seenStates[0];
    expect([...states.unread]).toEqual([
      ["t-food", 1],
      ["t-abcd", 1],
    ]);
    expect([...states.closed]).toEqual(["t-abcd"]);
    expect([...states.open]).toEqual(["t-food"]);
    expect(units.find((u) => u.key === "u:a3")?.html).toContain("subject-chip-dot");
    expect(units.find((u) => u.key === "u:b1")?.html).toContain("subject-chip-dot");
    expect(units.find((u) => u.key === "topic-bar:t-abcd")?.html).not.toContain("unread</span>");
    // nothing glimpsed: a1 and a2 are unread inside the bar
    const none = buildChatUnits(timed, deps({ reports: reports({ receipts: new Map() }).deps }));
    expect(none.find((u) => u.key === "topic-bar:t-abcd")?.html).toContain("· 2 unread");
    // no receipts on the server: nothing is called unread
    const old = buildChatUnits(timed, deps({ reports: reports().deps }));
    expect(old.map((u) => u.html).join("")).not.toContain("subject-chip-dot");
  });
});

// FORK 2026-12-18 (compaction mid-turn) — Claude Code compacted inside the butler's answer to the 11:33 prompt and stored
// its summary as a user row between two tool calls. That row cut the exchange in two: the prompt lost its topic and the
// first sentence got its own Read/Dismiss. The summary now folds into the turn it interrupted.
describe("buildChatUnits — a compaction inside a turn", () => {
  const SUMMARY =
    "This session is being continued from a previous conversation that ran out of context. Summary: …";
  const turn = [
    user("p1", "gather the topic, do not filter it"),
    say("n1", "He is correcting the filter; sending it to the worker."),
    user("c1", SUMMARY),
    say("f1", "The filter goes.\n\n```points\nTopics gather\n```\n⟦subject:t-abcd⟧"),
  ];

  it("one exchange: his prompt carries the topic, the summary folds, only the final has acts", () => {
    const units = buildChatUnits(turn, deps({ reports: reports().deps }));
    const keys = keysOf(units);
    expect(keys).not.toContain("u:c1");
    expect(keys).not.toContain("report-acts:u:n1");
    expect(keys).toContain("report-acts:u:f1");
    const prompt = units.find((u) => u.key === "u:p1")?.html ?? "";
    expect(prompt).toContain('data-subject="t-abcd"');
    // nothing dropped: the summary and the first sentence are still drawn, inside the turn
    const all = units.map((u) => u.html).join("");
    expect(all).toContain('data-uid="c1"');
    expect(all).toContain('data-uid="n1"');
  });

  it("a summary is still a boundary-free row in a plain chat: the answer after it stays the answer", () => {
    const units = buildChatUnits(turn, deps());
    expect(keysOf(units)).toContain("u:f1");
    expect(keysOf(units)).not.toContain("u:c1");
  });
});

// FORK 2026-12-18 (topic blocks, owner 17:01): "Group all the present megachat messages also, assign them a topic."
describe("buildChatUnits — the backfill map", () => {
  const oc = (row: Row, id: string): Row => ({ ...row, __openclaw: { id } });
  const old = [
    oc(user("p1", "how is the parts order going?"), "x1"),
    say("a1", "Still waiting for the supplier."),
    oc(user("p2", "and lunch?"), "x2"),
    say("a2", "Pasta at one."),
    oc(user("p3", "anything else?"), "x3"),
    say("a3", "Nothing."),
  ];

  it("keeps an on-screen answer when the board first supplies its finished topic", () => {
    const at = Date.parse("2026-12-24T18:00:00Z");
    const page = old.slice(0, 2).map((row, i) => ({ ...row, timestamp: at + i }));
    const first = buildChatUnits(page, deps({ reports: reports().deps }));
    expect(keysOf(first)).toContain("u:a1");
    const r = reports({
      subjects: new Map([["t-abcd", { ...LOOKS.get("t-abcd")!, done: true }]]),
      topicMap: new Map([["oc:x1", "t-abcd"]]),
      onScreen: new Set(["u:a1"]),
    });
    expect(keysOf(buildChatUnits(page, deps({ reports: r.deps })))).toContain("u:a1");
  });

  it("an answer with no mark takes its topic from the map by its opening row; the rest is Unsorted", () => {
    const topicMap = new Map([
      ["oc:x1", "t-abcd"],
      ["oc:x2", "t-food"],
    ]);
    const units = buildChatUnits(old, deps({ reports: reports({ topicMap }).deps }));
    expect(keysOf(units)).toEqual([
      "topic-head:t-abcd",
      "oc:x1",
      "u:a1",
      "report-acts:u:a1",
      "topic-foot:t-abcd",
      "topic-head:t-food",
      "oc:x2",
      "u:a2",
      "report-acts:u:a2",
      "topic-foot:t-food",
      "topic-head:t-unsorted",
      "oc:x3",
      "u:a3",
      "report-acts:u:a3",
      "topic-foot:t-unsorted",
      "~thinking",
    ]);
    // every block, backfilled or Unsorted, ends in its Dismiss
    expect(keysOf(units).filter((k) => k.startsWith("topic-foot:")).length).toBe(3);
    // no map: nothing has a topic, the chat draws as before
    const plain = buildChatUnits(old, deps({ reports: reports().deps }));
    expect(keysOf(plain).some((k) => k.startsWith("topic-"))).toBe(false);
  });
});

describe("quiet mega-chat", () => {
  const wake = (id: string) => user(id, "⟦AGENT:Parts⟧ Inventory checked.");
  const html = (page: Row[], over: Partial<ChatUnitDeps> = {}) =>
    buildChatUnits(page, deps({ reports: reports().deps, ...over }))
      .map((u) => u.html)
      .join("");

  it("settles a bridge tool's narration plus NO_REPLY without a report or subject change", () => {
    const title = "Checking which items arrived.";
    const r = reports();
    const page = [
      wake("w"),
      {
        role: "assistant",
        _uid: "tool",
        content: [{ type: "tool_use", _purpose: title, name: "lookup", id: "job" }],
      },
      say(
        "silent",
        `${title}\n\nNO_REPLY\n\n\`\`\`points\nNo changes\n\`\`\`\n⟦subject:t-abcd final⟧`,
      ),
    ];
    const result = html(page, { reports: r.deps });
    expect(result).not.toContain("NO_REPLY");
    expect(result).not.toContain("data-topic-row");
    expect(r.seen.map((x) => x.report)).toEqual([null]);
    expect(html([wake("w"), say("silent", "NO_REPLY")])).not.toContain("NO_REPLY");
  });

  it.each(["choices", "html-render", "text"])(
    "keeps NO_REPLY with a %s block, and never strips unrelated prose",
    (lang) => {
      expect(
        html([wake("w"), say("result", `NO_REPLY\n\n\`\`\`${lang}\nConfirm\n\`\`\``)]),
      ).toContain("Confirm");
      expect(html([wake("w"), say("result", "Failed.\n\nNO_REPLY")])).toContain("Failed.");
    },
  );

  // FORK 2026-12-25 (butler decision 22:13): no topic closes by itself any more; a receipt alone (read or glimpsed
  // after the cutoff) leaves the topic open. Only a receipt from before the cutoff keeps today's closed ones closed.
  it("a reader receipt no longer closes a topic; only one from before the cutoff keeps it closed", () => {
    const key = reportKey(ANSWER)!;
    const marked = (receipt: Receipt) =>
      html(rows, {
        reports: reports({
          receipts: new Map([[key, receipt]]),
          readKeys: new Set([key]),
          marks: new Map([[key, { by: "butler", at: 123 }]]),
        }).deps,
      });
    for (const receipt of ["unseen", "read", "glimpsed"] as const)
      expect(marked(receipt)).not.toContain('data-subject-undismiss="t-abcd"');
  });

  it("folds only consecutive matching notices, including weekly envelopes with different ids", () => {
    const quota =
      "⚠️ Agent failed before reply: Not running model: quota is exhausted.\nLogs: follow";
    const weekly = (id: number) =>
      `__ERR_ENV__:${JSON.stringify({ id, timestamp: id, category: "rate_limit", explanation: "Weekly usage limit", llm: { durationMs: id } })}`;
    const page = [
      wake("w1"),
      say("a1", quota),
      wake("w2"),
      say("a2", quota),
      wake("w3"),
      say("a3", quota),
      wake("w4"),
      say("a4", weekly(1)),
      wake("w5"),
      say("a5", weekly(2)),
    ];
    const closed = html(page);
    expect(closed.match(/quota is exhausted/g)).toHaveLength(1);
    expect(closed).toContain("×3");
    expect(closed).toContain("×2");
    expect(closed).not.toContain('data-uid="a4"');
    expect(closed).toContain('data-uid="a5"');
    expect(
      html(page, { expandedTools: new Set(["limits-u:a1"]) }).match(/quota is exhausted/g),
    ).toHaveLength(3);
    expect(html([say("a1", quota), say("a2", weekly(1)), say("a3", quota)])).not.toContain("×");
    expect(html([say("a1", quota), user("p", "again"), say("a2", quota)])).not.toContain("×");
  });
});

// FORK 2026-12-28 (unsorted wakes, owner 07:09) — a wake the butler did not tag goes to the topic it serves.
describe("buildChatUnits — untagged wakes find their topic", () => {
  const T0 = Date.parse("2026-12-27T10:00:00Z");
  const at = (row: Row, min: number): Row => ({ ...row, timestamp: T0 + min * 60_000 });
  const wakeOf = (id: string, ticket: string) =>
    user(
      id,
      `⟦AGENT:${ticket}⟧ turn finished, continue\n⟦FROM⟧ agent:main:tinker:${ticket}\n⟦TASK⟧ go on`,
    );
  const page = [
    at(wakeOf("w1", "mxparts1"), 0),
    at(say("a1", "The parts are on the way.\n\n⟦subject:t-abcd⟧"), 1),
    at(wakeOf("w2", "mxparts1"), 2),
    at(say("s2", "NO_REPLY"), 3),
    at(wakeOf("w3", "mxlunch1"), 4),
    at(say("a3", "Pasta is booked."), 5),
    at(user("w4", "⟦AGENT:⏰ Reminder⟧ standing job\nPrompt file: /x/thebook.md"), 6),
    at(say("s4", "NO_REPLY"), 7),
    at(wakeOf("w5", "mxnobody"), 8),
    at(say("a5", "Something else."), 9),
    // a joined row of two tickets' wakes names neither
    at(user("w6", `${textOf(wakeOf("x", "mxparts1"))}\n\n${textOf(wakeOf("y", "mxlunch1"))}`), 10),
    at(say("s6", "NO_REPLY"), 11),
  ];
  const block = (units: { key: string; html: string }[], id: string) => {
    const keys = units.map((u) => u.key);
    const from = keys.indexOf(`topic-head:${id}`);
    const to = keys.indexOf(`topic-foot:${id}`);
    return from < 0 || to < from
      ? ""
      : units
          .slice(from, to + 1)
          .map((u) => u.html)
          .join("");
  };
  const ticketTopics = new Map([["agent:main:tinker:mxlunch1", "t-food"]]);

  it("takes the ticket's tagged topic, then its board card, then Auto-remind; the rest is Unsorted", () => {
    const units = buildChatUnits(page, deps({ reports: reports({ ticketTopics }).deps }));
    const parts = block(units, "t-abcd");
    expect(parts).toContain('data-uid="w1"');
    expect(parts).toContain('data-uid="w2"');
    expect(block(units, "t-food")).toContain('data-uid="a3"');
    expect(block(units, "t-autoremind")).toContain('data-uid="w4"');
    expect(block(units, "t-autoremind")).toContain("Auto-remind");
    const unsorted = block(units, "t-unsorted");
    expect(unsorted).toContain('data-uid="a5"');
    expect(unsorted).not.toContain('data-uid="w2"');
    expect(unsorted).not.toContain('data-uid="w4"');
    expect(unsorted).toContain('data-uid="w6"');
    // every block still ends in its Dismiss
    expect(units.filter((u) => u.key.startsWith("topic-foot:")).length).toBe(4);
  });

  it("without the board, a ticket with no tagged wake stays Unsorted", () => {
    const units = buildChatUnits(page, deps({ reports: reports().deps }));
    expect(block(units, "t-food")).toBe("");
    expect(block(units, "t-unsorted")).toContain('data-uid="a3"');
  });

  it("a silent wake after a Dismiss does not open the topic again", () => {
    const dismissedSubjects = new Map([["t-abcd", T0 + 90_000]]);
    const units = buildChatUnits(
      page,
      deps({ reports: reports({ ticketTopics, dismissedSubjects }).deps }),
    );
    expect(units.map((u) => u.key)).toContain("subject-dismissed:t-abcd");
    expect(units.map((u) => u.key)).not.toContain("topic-head:t-abcd");
  });

  // FORK 2026-12-28 (joined wakes): a row of two tickets' wakes, the gateway's join of wakes that waited together.
  it("a joined row goes to a topic only when its tickets agree on it", () => {
    const both = new Map([
      ["agent:main:tinker:mxlunch1", "t-food"],
      ["agent:main:tinker:mxparts1", "t-food"],
    ]);
    const joined = [
      at(user("j1", `${textOf(wakeOf("x", "mxparts1"))}\n\n${textOf(wakeOf("y", "mxlunch1"))}`), 0),
      at(say("ja", "Both handled."), 1),
    ];
    const agree = buildChatUnits(joined, deps({ reports: reports({ ticketTopics: both }).deps }));
    expect(block(agree, "t-food")).toContain('data-uid="ja"');
    const split = buildChatUnits(
      page.slice(0, 2).concat(joined.map((r) => at(r, 30 + (r === joined[0] ? 0 : 1)))),
      deps({ reports: reports({ ticketTopics }).deps }),
    );
    expect(block(split, "t-unsorted")).toContain('data-uid="ja"');
  });

  it("an untagged answer is never guessed into a topic the butler closed with final", () => {
    const closed = [
      at(wakeOf("w1", "mxparts1"), 0),
      at(say("a1", "All parts are in.\n\n⟦subject:t-abcd final⟧"), 1),
      at(wakeOf("w2", "mxparts1"), 2),
      at(say("a2", "One more crate came."), 3),
      at(wakeOf("w3", "mxparts1"), 4),
      at(say("s3", "NO_REPLY"), 5),
    ];
    const units = buildChatUnits(closed, deps({ reports: reports().deps }));
    expect(block(units, "t-unsorted")).toContain('data-uid="a2"');
    expect(block(units, "t-unsorted")).not.toContain('data-uid="w3"');
  });

  it("a topic closed by a joined row's final mark is not reopened by one of its tickets' untagged answers", () => {
    const rows = [
      at(wakeOf("w1", "mxparts1"), 0),
      at(say("a1", "Parts ordered.\n\n⟦subject:t-abcd⟧"), 1),
      at(user("j2", `${textOf(wakeOf("x", "mxlunch1"))}\n\n${textOf(wakeOf("y", "mxparts1"))}`), 2),
      at(say("a2", "Both settled.\n\n⟦subject:t-abcd final⟧"), 3),
      at(wakeOf("w3", "mxparts1"), 4),
      at(say("a3", "A late note on the parts."), 5),
    ];
    const units = buildChatUnits(rows, deps({ reports: reports().deps }));
    expect(block(units, "t-unsorted")).toContain('data-uid="a3"');
  });

  it("a wake still being written gets no guessed topic: it stays at the bottom, the dismissed topic stays shut", () => {
    const dismissedSubjects = new Map([["t-abcd", T0 + 90_000]]);
    const live = [
      ...page.slice(0, 2),
      at(wakeOf("w9", "mxparts1"), 20),
      at(say("a9", "Checking the parts again"), 21),
    ];
    const units = buildChatUnits(
      live,
      deps({ reports: reports({ ticketTopics, dismissedSubjects, tailInFlight: true }).deps }),
    );
    const keys = units.map((u) => u.key);
    expect(keys).not.toContain("topic-head:t-abcd");
    expect(block(units, "t-abcd")).toBe("");
    const tail = units
      .slice(-3)
      .map((u) => u.html)
      .join("");
    expect(tail).toContain('data-uid="a9"');
  });
});
