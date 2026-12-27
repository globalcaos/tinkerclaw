import MarkdownIt from "markdown-it";
import { describe, expect, it } from "vitest";
import {
  buildChatUnits,
  isReportOpener,
  opensAnswerWithActs,
  reportExchanges,
  type ChatUnitDeps,
  type ReportDeps,
  type ReportFound,
} from "./chat-units.js";
import { drawChoicesBlocks } from "./choices-block.js";
import { reportKey, type ExchangeMark } from "./report-acts.js";

// FORK 2026-12-06 (report acts) — in the mega view a report's complete answer gets Read and Discuss, and a report
// marked Read folds whole to one line (tinker-ui.md §5.8BM). Without `reports` nothing changes.

type Row = Record<string, unknown>;

const md = MarkdownIt({ html: false, linkify: true, breaks: true });
drawChoicesBlocks(md);

const textOf = (msg: unknown): string | null => {
  const c = (msg as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return c.find((b) => b.type === "text")?.text ?? null;
};
const user = (uid: string, text: string, extra: Row = {}): Row => ({
  role: "user",
  _uid: uid,
  content: [{ type: "text", text }],
  ...extra,
});
const say = (uid: string, text: string, extra: Row = {}): Row => ({
  role: "assistant",
  _uid: uid,
  content: [{ type: "text", text }],
  ...extra,
});
const tool = (uid: string): Row => ({
  role: "assistant",
  _uid: uid,
  content: [{ type: "tool_use", id: `t-${uid}`, name: "read", input: {} }],
});
const result = (uid: string): Row => ({
  role: "user",
  _uid: uid,
  content: [{ type: "tool_result", tool_use_id: `t-${uid.replace("r", "c")}`, content: "ok" }],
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

function reports(over: Partial<ReportDeps> = {}): {
  deps: ReportDeps;
  seen: Array<ExchangeMark & { found?: ReportFound }>;
} {
  const seen: Array<ExchangeMark & { found?: ReportFound }> = [];
  return {
    seen,
    deps: { readKeys: new Set(), tailInFlight: false, seen: (x) => seen.push(x), ...over },
  };
}

const WAKE = "⟦AGENT:📦 Parts order⟧ The ticket finished; tell the owner.";
const ANSWER = "The parts are ordered.\n\n```points\nParts ordered\nSupplier\nDate\n```";

const html = (rows: Row[], over: Partial<ChatUnitDeps> = {}): string =>
  buildChatUnits(rows, deps(over))
    .map((u) => u.html)
    .join("");

describe("which openings make a report", () => {
  it("an agent's row, a [System] row, another session's message; never his own prompt", () => {
    expect(isReportOpener(user("a", WAKE), textOf)).toBe(true);
    expect(isReportOpener(user("a", "[System] The gateway restarted."), textOf)).toBe(true);
    expect(
      isReportOpener(
        user("a", '<cross-session-message from-name="x">hi</cross-session-message>'),
        textOf,
      ),
    ).toBe(true);
    expect(isReportOpener(user("a", "how is the parts order going?"), textOf)).toBe(false);
    expect(isReportOpener(say("a", WAKE), textOf)).toBe(false);
    expect(isReportOpener(user("a", WAKE, { _rewoundExchange: true }), textOf)).toBe(false);
  });

  // 2026-12-11 (21:57): the buttons go under EVERY answer; his own prompt opens an exchange with acts too.
  it("acts: any prompt opens an exchange with Dismiss and Discuss, his own included; never a reply or a rewind", () => {
    expect(opensAnswerWithActs(user("a", WAKE), textOf)).toBe(true);
    expect(opensAnswerWithActs(user("a", "[System] The gateway restarted."), textOf)).toBe(true);
    expect(opensAnswerWithActs(user("a", "how is the parts order going?"), textOf)).toBe(true);
    expect(opensAnswerWithActs(say("a", WAKE), textOf)).toBe(false);
    expect(opensAnswerWithActs(result("r1"), textOf)).toBe(false);
    expect(opensAnswerWithActs(user("a", "hi", { _rewoundExchange: true }), textOf)).toBe(false);
  });
});

describe("buildChatUnits — report acts", () => {
  const rows = [user("u1", "hello"), say("a1", "hi"), user("w1", WAKE), say("a2", ANSWER)];

  it("without `reports` (any chat but the mega view) nothing changes, byte for byte", () => {
    const plain = html(rows);
    expect(plain).not.toContain("report-");
    expect(html(rows, { reports: reports().deps })).not.toBe(plain); // the mega view draws them
  });

  it("every complete answer gets the two buttons right after it, a report and an answer to his prompt alike", () => {
    const units = buildChatUnits(rows, deps({ reports: reports().deps }));
    const keys = units.map((u) => u.key);
    const at = keys.indexOf("u:a2");
    expect(keys[at + 1]).toBe("report-acts:u:a2");
    expect(units[at + 1].html).toContain(`data-report-key="${reportKey(ANSWER)}"`);
    expect(units[at + 1].html).toContain('<div class="report-acts">');
    expect(units.filter((u) => u.html.includes("report-acts"))).toHaveLength(2);
    // a one-line answer to his prompt still names a subject: it gets them too
    expect(keys[keys.indexOf("u:a1") + 1]).toBe("report-acts:u:a1");
    expect(units[keys.indexOf("u:a1") + 1].html).toContain(`data-report-key="${reportKey("hi")}"`);
  });

  it("the page's data: the key, the answer's source, the opening unit, the title and where it came from", () => {
    const r = reports();
    buildChatUnits(rows, deps({ reports: r.deps }));
    expect(r.seen.map((x) => x.report)).toEqual([reportKey("hi"), reportKey(ANSWER)]);
    expect(r.seen[0].found).toMatchObject({
      openerUnit: "u:u1",
      title: "hi",
      from: "",
      folded: false,
    });
    expect(r.seen[1].found).toMatchObject({
      key: reportKey(ANSWER),
      source: ANSWER,
      openerUnit: "u:w1",
      title: "Parts ordered",
      from: "📦 Parts order",
      folded: false,
    });
  });

  it("never while it streams or while the chat's turn is still going", () => {
    const streaming = buildChatUnits(
      rows,
      deps({ reports: reports().deps, streamRunId: "r", streamMsgUid: "a2" }),
    );
    expect(streaming.some((u) => u.key === "report-acts:u:a2")).toBe(false);
    // the earlier answer to his prompt is complete: it keeps its buttons while the later one streams
    expect(streaming.some((u) => u.key === "report-acts:u:a1")).toBe(true);
    const going = buildChatUnits(rows, deps({ reports: reports({ tailInFlight: true }).deps }));
    expect(going.some((u) => u.key === "report-acts:u:a2")).toBe(false);
    // An earlier report is complete even while a later turn runs.
    const later = [...rows, user("u2", "and now?")];
    const r = buildChatUnits(later, deps({ reports: reports({ tailInFlight: true }).deps }));
    expect(r.some((u) => u.key === "report-acts:u:a2")).toBe(true);
  });

  it("an exchange with no answer yet (only tools) gets nothing", () => {
    const r = buildChatUnits(
      [user("w1", WAKE), tool("c1"), result("r1")],
      deps({ reports: reports().deps }),
    );
    expect(r.some((u) => u.html.includes("report-acts"))).toBe(false);
  });

  it("buttons sit after the last answer row, under the folded steps, with the run's tools", () => {
    const run = [user("w1", WAKE), tool("c1"), result("r1"), say("a2", ANSWER)];
    const units = buildChatUnits(run, deps({ reports: reports().deps }));
    const keys = units.map((u) => u.key);
    expect(keys.indexOf("report-acts:u:a2")).toBe(keys.indexOf("u:a2") + 1);
    expect(keys.some((k) => k.startsWith("g:"))).toBe(true);
  });

  it("marked Read: the opening row and everything the exchange drew become ONE unit, the line on top", () => {
    const run = [
      user("u1", "hello"),
      say("a1", "hi"),
      user("w1", WAKE),
      tool("c1"),
      result("r1"),
      say("a2", ANSWER),
      user("u2", "thanks"),
      say("a3", "you are welcome"),
    ];
    const r = reports({ readKeys: new Set([reportKey(ANSWER) ?? ""]) });
    const units = buildChatUnits(run, deps({ reports: r.deps }));
    const keys = units.map((u) => u.key);
    expect(keys).toContain("report:u:w1");
    for (const gone of ["u:w1", "u:a2", "report-acts:u:a2"]) {
      expect(keys).not.toContain(gone);
    }
    expect(keys.some((k) => k.startsWith("g:"))).toBe(false); // the steps went into the fold too
    for (const kept of ["u:u1", "u:a1", "u:u2", "u:a3"]) {
      expect(keys).toContain(kept);
    }
    const fold = units.find((u) => u.key === "report:u:w1")?.html ?? "";
    expect(fold).toContain('<button type="button" class="report-folded" data-report-open');
    expect(fold).toContain('<span class="report-folded-title">Parts ordered</span>');
    expect(fold).toContain('<span class="report-folded-from">📦 Parts order</span>');
    expect(fold).toContain('<div class="report-body" hidden>');
    expect(fold).toContain('data-uid="w1"'); // the opening row is folded with it, kept hidden
    expect(r.seen.find((x) => x.report === reportKey(ANSWER))?.found?.folded).toBe(true);
  });

  // FORK 2026-12-06 (report acts, round 2): the wake's task line is the gist; a butler's mark brings its reason.
  it("a wake with a task line: the folded line's title is the task; a butler's mark shows its reason", () => {
    const wake = "⟦AGENT:📦 Parts order⟧ turn finished, continue\n⟦TASK⟧ find a cheaper supplier";
    const k = reportKey(ANSWER) ?? "";
    const r = reports({
      readKeys: new Set([k]),
      marks: new Map([[k, { at: 1, by: "butler", why: "answered", note: "settled above" }]]),
    });
    const units = buildChatUnits([user("w1", wake), say("a2", ANSWER)], deps({ reports: r.deps }));
    const fold = units.find((u) => u.key === "report:u:w1")?.html ?? "";
    expect(fold).toContain('title="settled above"');
    expect(fold).toContain(
      '<span class="report-folded-title">find a cheaper supplier</span><span class="report-folded-why">answered</span>',
    );
    expect(fold).toContain('<span class="report-folded-from">📦 Parts order</span>');
    const found = r.seen.find((x) => x.found)?.found;
    expect(found?.task).toBe("find a cheaper supplier");
    expect(found?.openerText).toBe(wake);
  });

  // FORK 2026-12-25 (butler decision 22:13): a butler's `report collapse` waits while that answer is on his screen.
  it("a butler's fold waits while the answer is on his screen; his own fold does not", () => {
    const k = reportKey(ANSWER) ?? "";
    const draw = (by: "butler" | "owner", onScreen: string[]) => {
      const r = reports({
        readKeys: new Set([k]),
        marks: new Map([[k, { at: 1, by }]]),
        onScreen: new Set(onScreen),
      });
      return buildChatUnits(rows, deps({ reports: r.deps })).map((u) => u.key);
    };
    expect(draw("butler", ["u:a2"])).not.toContain("report:u:w1");
    expect(draw("butler", [])).toContain("report:u:w1");
    expect(draw("owner", ["u:a2"])).toContain("report:u:w1");
  });

  it("an owner's mark shows no reason; a wake without a task line keeps today's title", () => {
    const k = reportKey(ANSWER) ?? "";
    const r = reports({ readKeys: new Set([k]), marks: new Map([[k, { at: 1, by: "owner" }]]) });
    const fold =
      buildChatUnits(rows, deps({ reports: r.deps })).find((u) => u.key === "report:u:w1")?.html ??
      "";
    expect(fold).not.toContain("report-folded-why");
    expect(fold).toContain('<span class="report-folded-title">Parts ordered</span>');
  });

  it("two agent rows back to back open one exchange: both fold with the report that answers them", () => {
    const run = [
      user("u1", "hello"),
      say("a1", "hi"),
      user("w1", WAKE),
      user("w2", "⟦AGENT:🧾 Invoice⟧ Another ticket finished."),
      say("a2", ANSWER),
    ];
    const r = reports({ readKeys: new Set([reportKey(ANSWER) ?? ""]) });
    const units = buildChatUnits(run, deps({ reports: r.deps }));
    const keys = units.map((u) => u.key);
    expect(keys).toContain("report:u:w1");
    expect(keys).not.toContain("u:w1");
    expect(keys).not.toContain("u:w2");
    expect(r.seen.map((x) => x.report)).toEqual([reportKey("hi"), reportKey(ANSWER)]);
    expect(r.seen[1].found?.openerUnit).toBe("u:w1");
    // An agent row followed by his own prompt stays an exchange of its own.
    const own = reports();
    buildChatUnits(
      [user("w1", WAKE), user("u2", "what now?"), say("a2", "this")],
      deps({ reports: own.deps }),
    );
    expect(own.seen.map((x) => x.report)).toEqual([null, reportKey("this")]);
  });

  it("reportExchanges: a chat the page does not show gives the same exchanges, read from its rows", () => {
    const run = [user("u1", "hello"), say("a1", "hi"), user("w1", WAKE), say("a2", ANSWER)];
    expect(reportExchanges(run, textOf, false).map((x) => x.report)).toEqual([
      reportKey("hi"),
      reportKey(ANSWER),
    ]);
    expect(reportExchanges(run, textOf, true).map((x) => x.report)).toEqual([
      reportKey("hi"),
      null,
    ]);
  });

  it("a fold error line shows under the buttons", () => {
    const k = reportKey(ANSWER) ?? "";
    const r = reports({ errors: new Map([[k, "Not dismissed."]]) });
    expect(html(rows, { reports: r.deps })).toContain(
      '<div class="report-err" role="alert">Not dismissed.</div>',
    );
  });

  it("the key does not change between the live-written answer and its copy from chat.history", () => {
    // Live: one bubble the page wrote, no transcript id, its own stamps.
    const live = [
      user("w1", WAKE),
      say("a2", "First part.\n\nSecond part.\n\n```points\nT\nA\nB\n```", {
        _runId: "run-1",
        _bubbleStartedAt: 1000,
      }),
    ];
    // Served: the same words in two rows, with transcript ids and server times.
    const served = [
      user("w1x", WAKE, { __openclaw: { id: "e1" }, timestamp: 900 }),
      say("a2x", "First part.", { __openclaw: { id: "e2" }, timestamp: 1100 }),
      say("a3x", "Second part.\n```points\nT\nA\nB\n```", {
        __openclaw: { id: "e3" },
        timestamp: 1200,
      }),
    ];
    const a = reports();
    const b = reports();
    buildChatUnits(live, deps({ reports: a.deps }));
    buildChatUnits(served, deps({ reports: b.deps }));
    const ka = a.seen.find((x) => x.found)?.found?.key;
    const kb = b.seen.find((x) => x.found)?.found?.key;
    expect(ka).toBeTruthy();
    expect(kb).toBe(ka);
  });

  it("a choices block in a report still settles live, and its points block draws nothing", () => {
    const ask = "Pick one.\n\n```choices\n* A\nB\n```\n\n```points\nPick one\nA or B\n```";
    const out = html([user("w1", WAKE), say("a2", ask)], { reports: reports().deps });
    expect(out).toContain("choices--live");
    expect(out).not.toContain("A or B");
  });
});

// FORK 2026-12-06 (report open, round 3) — Full answer under a ticket's report, only for one of the area's tickets.
describe("buildChatUnits — Full answer", () => {
  const KEY = "agent:main:tinker:abc123";
  const tickets = [
    { key: KEY, title: "Parts order" },
    { key: "agent:main:tinker:def456", title: "Invoice run" },
  ];
  const HEAD = "⟦AGENT:📦 Parts order⟧ turn finished, continue";
  const acts = (wake: string, over: Partial<ReportDeps> = {}): string =>
    buildChatUnits(
      [user("w1", wake), say("a2", ANSWER)],
      deps({ reports: reports({ tickets, ...over }).deps }),
    ).find((u) => u.key === "report-acts:u:a2")?.html ?? "";
  const FULL = `<button type="button" class="report-full" data-report-full="${KEY}" title="Show the whole answer here, over the mega-chat">Full answer</button>`;

  it("drawn for the row's ⟦FROM⟧ key when it is one of the area's tickets, after Discuss", () => {
    const html = acts(`${HEAD}\n⟦FROM⟧ ${KEY}\n⟦TASK⟧ find a cheaper supplier`);
    // FORK 2026-12-13 (response receipts): the receipt hint follows the buttons (CSS draws it at the row's left)
    expect(html).toContain(
      `data-report-discuss>Discuss</button>${FULL}<span class="report-receipt"`,
    );
  });

  it("not drawn for a key that is not this area's ticket, nor without the area's list", () => {
    expect(acts(`${HEAD}\n⟦FROM⟧ agent:main:tinker:zzz999`)).not.toContain("report-full");
    const bare = buildChatUnits(
      [user("w1", `${HEAD}\n⟦FROM⟧ ${KEY}`), say("a2", ANSWER)],
      deps({ reports: reports().deps }),
    );
    expect(bare.map((u) => u.html).join("")).not.toContain("report-full");
    expect(acts(`${HEAD}\n⟦FROM⟧ ${KEY}`, { tickets: [] })).not.toContain("report-full");
  });

  it("no ⟦FROM⟧ line: the title fallback with one match, two matches, none", () => {
    expect(acts(HEAD)).toContain(FULL);
    const twins = [...tickets, { key: "agent:main:tinker:x2", title: "📦 Parts order" }];
    expect(acts(HEAD, { tickets: twins })).not.toContain("report-full");
    expect(acts("⟦AGENT:🧾 Weekly plan⟧ turn finished, continue")).not.toContain("report-full");
  });

  it("not on a [System] report, not on a folded report", () => {
    expect(acts(`[System] Parts order finished.\n⟦FROM⟧ ${KEY}`)).not.toContain("report-full");
    const k = reportKey(ANSWER) ?? "";
    const units = buildChatUnits(
      [user("w1", `${HEAD}\n⟦FROM⟧ ${KEY}`), say("a2", ANSWER)],
      deps({ reports: reports({ tickets, readKeys: new Set([k]) }).deps }),
    );
    const all = units.map((u) => u.html).join("");
    expect(all).toContain("report-folded");
    expect(all).not.toContain("report-full");
    // the folded line itself never carries the mark or the key
    const line = /<button type="button" class="report-folded"[^]*?<\/button>/.exec(all)?.[0] ?? "";
    expect(line).not.toContain("⟦FROM⟧");
    expect(line).not.toContain(KEY);
  });

  it("the report found carries the ticket; a row without the line draws byte for byte as before", () => {
    const r = reports({ tickets });
    buildChatUnits(
      [user("w1", `${HEAD}\n⟦FROM⟧ ${KEY}`), say("a2", ANSWER)],
      deps({ reports: r.deps }),
    );
    expect(r.seen.find((x) => x.found)?.found?.ticket).toBe(KEY);
    const rows = [user("u1", "hello"), say("a1", "hi"), user("w1", WAKE), say("a2", ANSWER)];
    // WAKE's label matches no ticket of this list: the same markup with the list and without it
    const other = [{ key: KEY, title: "Something else" }];
    expect(html(rows, { reports: reports({ tickets: other }).deps })).toBe(
      html(rows, { reports: reports().deps }),
    );
  });
});

describe("worker chats under a mega-chat answer", () => {
  const tickets = Array.from({ length: 7 }, (_, i) => ({
    key: `agent:main:tinker:work${i}`,
    title: `Crew ${i}`,
  }));
  const workerDeps = (keys: string[], over: Partial<ReportDeps> = {}) =>
    reports({
      tickets,
      workers: { root: "tinker:home", subjects: new Map([["t-shop", keys]]) },
      ...over,
    }).deps;
  const rows = [user("p", "Check this"), say("a", "Ready.\n⟦subject:t-shop final⟧")];
  const call = {
    role: "assistant",
    _uid: "c1",
    content: [
      {
        type: "tool_use",
        id: "t-c1",
        name: "exec",
        input: {
          command: `cd scripts && node ./openclaw-ticket.mjs send 'work0' ask; openclaw-ticket.mjs send tinker:work1 ask`,
        },
      },
    ],
  };
  it("joins the last mark and this run's visible orders, once per current area ticket, then keeps report controls", () => {
    const h = html([rows[0], call, result("r1"), rows[1]], {
      reports: workerDeps(["tinker:work0", "tinker:foreign", tickets[2].key]),
    });
    expect(h.match(/data-answer-worker=/g)).toHaveLength(3);
    expect(h.indexOf("Ready.")).toBeLessThan(h.indexOf("Crew 0"));
    expect(h).toContain("Crew 1");
    expect(h.indexOf("Crew 2")).toBeLessThan(h.indexOf("report-discuss"));
    expect(h).not.toContain("foreign");
  });
  it("uses the CLI receipt for a variable destination without guessing from shell text", () => {
    const draw = (command: string, content: string) =>
      html(
        [
          rows[0],
          { ...call, content: [{ ...call.content[0], name: "Bash", input: { command } }] },
          { ...result("r1"), content: [{ type: "tool_result", tool_use_id: "t-c1", content }] },
          rows[1],
        ],
        { reports: workerDeps([]) },
      );
    const cmd = 'node ./openclaw-ticket.mjs send "$worker" ask';
    const receipt =
      "opened a chat\nsent to agent:main:tinker:work3 (run test)\nsent to tinker:work4; asleep";
    expect(draw(cmd, receipt).match(/data-answer-worker=/g)).toHaveLength(2);
    expect(draw(cmd, "no receipt")).not.toContain("answer-workers");
    expect(draw("echo openclaw-ticket.mjs send work0 ask", receipt)).not.toContain(
      "answer-workers",
    );
    expect(draw("node ./openclaw-ticket.mjs send work0 ask", "nothing was sent")).not.toContain(
      "answer-workers",
    );
  });
  it("keeps old answers current, escaped and unabridged after a rename and a card join", () => {
    const renamed = "📋 A long name <taken> & kept in full";
    const h = html([rows[0], say("a", "Ready.\n⟦subject:t-older⟧")], {
      reports: workerDeps([tickets[0].key], {
        topicAlias: new Map([["t-older", "t-shop"]]),
        tickets: [{ ...tickets[0], title: renamed }],
      }),
    });
    expect(h).toContain("data-no-translate>📋 A long name &lt;taken> &amp; kept in full</button>");
  });
  it("folds after five and reveals only the rest on expansion", () => {
    const rep = workerDeps(tickets.map((t) => t.key));
    const h = html(rows, { reports: rep });
    expect(h.match(/data-answer-worker=/g)).toHaveLength(5);
    expect(h).toContain(">+2</button>");
    const id = h.match(/data-tid="(answer-workers:[^"]+)"/)![1];
    const all = html(rows, { reports: rep, expandedTools: new Set([id]) });
    expect(all.match(/data-answer-worker=/g)).toHaveLength(7);
    expect(all).toContain("Crew 6");
  });
  it("does not infer from answer text, another chat, failed tools, or an unfinished turn", () => {
    const rep = workerDeps([tickets[0].key]);
    const text = say("a", "openclaw-ticket.mjs send work0 ask");
    expect(html([rows[0], text], { reports: rep })).not.toContain("answer-workers");
    expect(html([rows[0], call, result("r1"), rows[1]])).not.toContain("answer-workers");
    const error = {
      ...result("r1"),
      content: [{ type: "tool_result", tool_use_id: "t-c1", is_error: true, content: "failed" }],
    };
    expect(html([rows[0], call, error, text], { reports: rep })).not.toContain("answer-workers");
    expect(html(rows, { reports: { ...rep, tailInFlight: true } })).not.toContain("answer-workers");
  });
});
