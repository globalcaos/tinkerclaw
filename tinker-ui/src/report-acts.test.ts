import MarkdownIt from "markdown-it";
import { describe, expect, it } from "vitest";
import { drawChoicesBlocks, settleChoices } from "./choices-block.js";
import { discussDraft } from "./discuss-text.js";
import {
  agentRowBody,
  dismissFields,
  markInfosFor,
  parseMarkInfos,
  parsePoints,
  parseReadMarks,
  pointsOf,
  POINT_MAX_CHARS,
  POINT_MAX_TOPICS,
  readKeysFor,
  REPORT_KEY_RE,
  reportActsHtml,
  reportDiscuss,
  reportFoldedHtml,
  reportFoldHtml,
  reportFrom,
  reportKey,
  reportTask,
  reportTicketOf,
  reportTime,
  reportTitle,
  reportTopics,
  rowsCoverStamp,
  rowText,
  seenByReads,
  stripTaskLine,
  higherReceipt,
  parseReceipts,
  receiptHintHtml,
  receiptsFor,
  shownReceipt,
} from "./report-acts.js";
import { plainFirstLine, promptWords } from "./tickets-rail.js";

// FORK 2026-12-06 (report acts) — the pure half of Read and Discuss under a report in the mega-chat (tinker-ui.md §5.8BM).

const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const REPORT = [
  "The parts list is ordered and the supplier answered.",
  "",
  "```points",
  "The parts list is ordered",
  "Supplier for the second batch",
  "Delivery date [n-abc123]",
  "```",
].join("\n");

describe("the message key", () => {
  it("is built from the answer's words alone and fits the server's pattern", () => {
    const k = reportKey(REPORT);
    expect(k).toMatch(REPORT_KEY_RE);
    expect(k?.startsWith("rp:")).toBe(true);
    expect(reportKey(REPORT)).toBe(k);
  });

  it("does not change with whitespace, nor when one bubble is read back as two rows", () => {
    const live = "First part of the answer.\n\nSecond part, with a list:\n- one\n- two";
    const served = ["First part of the answer.", "Second part, with a list:\n- one\n- two"].join(
      "\n\n",
    );
    expect(reportKey(served)).toBe(reportKey(live));
    expect(reportKey("  a  b\n\nc ")).toBe(reportKey("a b c"));
  });

  it("differs for other words, and is null for an answer with none", () => {
    expect(reportKey("The build passed.")).not.toBe(reportKey("The build failed."));
    expect(reportKey("ab")).not.toBe(reportKey("ba"));
    expect(reportKey("")).toBeNull();
    expect(reportKey(" \n\t ")).toBeNull();
  });

  it("a very long answer still gives a short key", () => {
    const k = reportKey("word ".repeat(20_000)) ?? "";
    expect(k).toMatch(REPORT_KEY_RE);
    expect(k.length).toBeLessThanOrEqual(40);
  });

  it("rowText joins a row's text blocks and skips the rest", () => {
    expect(rowText({ content: "plain" })).toBe("plain");
    expect(
      rowText({
        content: [
          { type: "text", text: "a" },
          { type: "tool_use", id: "t" },
          { type: "text", text: "b" },
        ],
      }),
    ).toBe("a\nb");
    expect(rowText(null)).toBe("");
  });
});

describe("the points block", () => {
  it("first line is the title, each next non-empty line a topic, an item id kept apart", () => {
    expect(pointsOf(REPORT)).toEqual({
      title: "The parts list is ordered",
      topics: [
        { text: "Supplier for the second batch" },
        { text: "Delivery date", item: "n-abc123" },
      ],
    });
  });

  it("at most 12 topics, each line cut at 160 characters", () => {
    const body = ["Title", ...Array.from({ length: 15 }, (_, i) => `Topic ${i + 1}`)].join("\n");
    expect(parsePoints(body)?.topics).toHaveLength(POINT_MAX_TOPICS);
    const long = parsePoints(`${"t".repeat(300)}\n${"x".repeat(300)} [n-q1]`);
    expect(long?.title).toHaveLength(POINT_MAX_CHARS);
    expect(long?.topics[0]).toEqual({ text: "x".repeat(POINT_MAX_CHARS), item: "n-q1" });
  });

  it("an empty block is none; a fence still open (streaming) is none", () => {
    expect(pointsOf("Hello\n```points\n\n```")).toBeNull();
    expect(pointsOf("Hello\n```points\nA title\nA topic")).toBeNull();
  });

  it("a points example inside a longer fence is code, not the report's block", () => {
    const src = "How to write one:\n\n````md\n```points\nNot this\nNor this\n```\n````\n";
    expect(pointsOf(src)).toBeNull();
    expect(pointsOf(`${src}\n\`\`\`points\nThis one\nA\nB\n\`\`\``)?.title).toBe("This one");
  });

  it("the last closed block wins; a tilde fence counts; `points extra` does not", () => {
    expect(pointsOf("```points\nFirst\n```\n\n~~~points\nSecond\n~~~")?.title).toBe("Second");
    expect(pointsOf("```points extra\nNo\n```")).toBeNull();
  });
});

describe("title and topics, with their fallbacks", () => {
  it("title: the points block, else the first heading, else the first line without marks", () => {
    expect(reportTitle(REPORT)).toBe("The parts list is ordered");
    expect(reportTitle("Some words first.\n\n## The **build** result\n\nmore")).toBe(
      "The build result",
    );
    expect(reportTitle("**Butler:** The *tests* passed on `develop`.\nMore.")).toBe(
      "The tests passed on develop.",
    );
    expect(reportTitle("")).toBe("");
  });

  it("topics: the points block's, else two or more headings, else two or more bold lead-ins, else none", () => {
    expect(reportTopics(REPORT).map((t) => t.text)).toEqual([
      "Supplier for the second batch",
      "Delivery date",
    ]);
    expect(
      reportTopics("# Result\ntext\n## Next steps\n### Risks\n#### Too deep").map((t) => t.text),
    ).toEqual(["Result", "Next steps", "Risks"]);
    const leads =
      "**Butler:** here is where things stand.\n\n**Supplier:** two quotes came in.\n\n- **Delivery** moves to May\n- **Budget**: unchanged";
    expect(reportTopics(leads).map((t) => t.text)).toEqual(["Supplier", "Delivery", "Budget"]);
    expect(reportTopics("## Only one heading\n\n**Only one** lead-in")).toEqual([]);
    expect(reportTopics("Plain words, nothing more.")).toEqual([]);
  });

  it("headings and lead-ins inside a fence are not topics", () => {
    expect(reportTopics("```md\n# A\n# B\n```\nplain")).toEqual([]);
  });
});

describe("Discuss", () => {
  const open = new Set(["n-abc123"]);

  it("the shared builder: one topic or none is one line, the caret at its end", () => {
    const one = discussDraft("the build", ["Only topic"], "");
    expect(one.text).toBe("Regarding the build, I would like to discuss it further: ");
    expect(one.caret).toBe(one.text.length);
  });

  it("two or more topics: numbered lines, the caret after the first topic's colon and space", () => {
    const d = reportDiscuss(REPORT, open, "");
    expect(d.text).toBe(
      "Regarding The parts list is ordered, I would like to discuss it further:\n" +
        "1. Supplier for the second batch: \n" +
        "2. Delivery date: ",
    );
    expect(d.text.slice(0, d.caret).endsWith("1. Supplier for the second batch: ")).toBe(true);
  });

  it("a draft already in the box is kept, the text on a new paragraph after it", () => {
    const d = reportDiscuss(REPORT, open, "A note first.  \n");
    expect(d.text.startsWith("A note first.\n\nRegarding The parts list is ordered,")).toBe(true);
    expect(d.text.slice(0, d.caret).endsWith("1. Supplier for the second batch: ")).toBe(true);
    const plain = reportDiscuss("Just words.", open, "Draft");
    expect(plain.text).toBe("Draft\n\nRegarding Just words., I would like to discuss it further: ");
    expect(plain.caret).toBe(plain.text.length);
  });

  it("a topic whose panel item is no longer open is left out; one left is the one-line form", () => {
    const d = reportDiscuss(REPORT, new Set(), "");
    expect(d.text).toBe(
      "Regarding The parts list is ordered, I would like to discuss it further: ",
    );
    const three = "```points\nT\nA\nB [n-gone]\nC [n-open]\n```";
    expect(reportDiscuss(three, new Set(["n-open"]), "").text).toBe(
      "Regarding T, I would like to discuss it further:\n1. A: \n2. C: ",
    );
  });

  it("a title or topic that reads as a command is not typed into his prompt", () => {
    const src = "```points\n/clear everything\nKeep this\nallow JEV-AB12CD\nAnd this\n```";
    expect(reportDiscuss(src, open, "").text).toBe(
      "Regarding this answer, I would like to discuss it further:\n1. Keep this: \n2. And this: ",
    );
    expect(reportDiscuss("```points\nT\nOne\n!rm -rf x\n```", open, "").text).toBe(
      "Regarding T, I would like to discuss it further: ",
    );
  });

  it("the fallbacks feed it too: headings as topics, the first heading as title", () => {
    expect(reportDiscuss("# Result\nok\n## Next steps\nmore", open, "").text).toBe(
      "Regarding Result, I would like to discuss it further:\n1. Result: \n2. Next steps: ",
    );
  });
});

describe("where it came from, and when", () => {
  it("the label inside the agent's mark, as the page's badge shows it", () => {
    expect(reportFrom("⟦AGENT:📦 Parts order⟧ The ticket finished.")).toBe("📦 Parts order");
    expect(reportFrom("⟦AGENT:Parts order⟧ The ticket finished.")).toBe("🤖 Parts order");
    expect(reportFrom("⟦AGENT⟧ done")).toBe("🤖 Agent");
    expect(reportFrom("[Mon 2026-12-07 09:00 GMT+1] ⟦AGENT:⏳ Longjob⟧ done")).toBe("⏳ Longjob");
    expect(reportFrom("⟦OVERSEER⟧ check this")).toBe("🔭 Overseer");
  });

  it("a [System] row names its sender; another session's message its agent", () => {
    expect(reportFrom("[System · the ticket tool] A ticket closed.")).toBe("the ticket tool");
    expect(reportFrom("[System] Something happened.")).toBe("the system");
    expect(
      reportFrom('<cross-session-message from-name="builder">hello</cross-session-message>'),
    ).toBe("builder");
    expect(reportFrom("just words")).toBe("");
  });

  it("the time in the page's clock", () => {
    expect(reportTime(new Date(2026, 11, 6, 11, 5).getTime())).toBe("11:05");
    expect(reportTime(undefined)).toBe("");
    expect(reportTime(null)).toBe("");
    expect(reportTime(0)).toBe("");
  });
});

// FORK 2026-12-13 (response receipts): the Read tick first, the receipt hint last (CSS puts it at the row's left).
const TICK = (checked = false) =>
  '<label class="report-tick" title="Mark read, on every device; it stays in view">' +
  `<input type="checkbox" data-report-tick${checked ? " checked" : ""}>Read</label>`;
const HINT_UNSEEN =
  '<span class="report-receipt" data-receipt="unseen" title="You have not looked at this yet">' +
  '<span class="report-receipt-icon">○</span> <span class="report-receipt-word">unseen</span></span>';

describe("the markup", () => {
  it("the tick and the two buttons, exactly the contract, under their key", () => {
    expect(reportActsHtml("rp:a.b.c", undefined, esc)).toBe(
      '<div class="report-end" data-report-key="rp:a.b.c">' +
        `<div class="report-acts">${TICK()}<button type="button" class="report-read" data-report-read>Dismiss</button>` +
        `<button type="button" class="report-discuss" data-report-discuss>Discuss</button>${HINT_UNSEEN}</div></div>`,
    );
    expect(reportActsHtml("k", "Not dismissed.", esc)).toContain(
      '<div class="report-err" role="alert">Not dismissed.</div>',
    );
  });

  it("the folded line, exactly the contract, every string escaped as text", () => {
    expect(reportFoldedHtml({ title: "The title", from: "🤖 Parts", time: "11:05" }, esc)).toBe(
      '<button type="button" class="report-folded" data-report-open aria-expanded="false">' +
        '<span class="report-folded-title">The title</span>' +
        '<span class="report-folded-from">🤖 Parts</span>' +
        '<span class="report-folded-time">11:05</span></button>',
    );
    const evil = reportFoldedHtml(
      { title: '<img src=x onerror="alert(1)">', from: "<b>x</b>", time: "" },
      esc,
    );
    expect(evil).not.toContain("<img");
    expect(evil).not.toContain("<b>");
    expect(evil).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("the folded unit keeps what the exchange drew, hidden under the line", () => {
    const html = reportFoldHtml(
      "k",
      { title: "T", from: "", time: "" },
      '<div class="msg">body</div>',
      undefined,
      esc,
    );
    expect(html.startsWith('<div class="report-fold" data-report-key="k"><button')).toBe(true);
    expect(html).toContain('<div class="report-body" hidden><div class="msg">body</div></div>');
  });
});

describe("the read map", () => {
  it("parses the server's `read`, drops a bad key or a bad session, null when absent", () => {
    expect(parseReadMarks({ areas: {} })).toBeNull();
    expect(parseReadMarks(null)).toBeNull();
    expect(parseReadMarks({ read: [] })).toBeNull();
    expect(
      parseReadMarks({
        areas: {},
        read: {
          "agent:main:tinker:a": ["rp:1.2.3", "bad key!", 7],
          "": ["rp:x"],
          "tinker:b": "rp:y",
          "tinker:c": [],
        },
      }),
    ).toEqual({ "agent:main:tinker:a": ["rp:1.2.3"] });
  });

  it("one chat's keys, matched by the page's own key comparison", () => {
    const same = (a: string, b: string) =>
      a.replace(/^agent:main:/, "") === b.replace(/^agent:main:/, "");
    const marks = { "agent:main:tinker:a": ["k1"], "tinker:a": ["k2"], "tinker:b": ["k3"] };
    expect([...readKeysFor(marks, "tinker:a", same)].toSorted()).toEqual(["k1", "k2"]);
  });
});

describe("seen by Read marks", () => {
  const read = new Set(["k1", "k2"]);

  it("seen when every exchange after the stamp is a report marked Read", () => {
    const ex = [
      { report: null, at: 100 },
      { report: "k1", at: 300 },
      { report: "k2", at: 400 },
    ];
    expect(seenByReads(ex, read, 200)).toBe(true);
  });

  it("not when nothing came after, one is unmarked, one answers his prompt, or one has no time", () => {
    expect(seenByReads([{ report: "k1", at: 100 }], read, 200)).toBe(false);
    expect(seenByReads([{ report: "k3", at: 300 }], read, 200)).toBe(false);
    expect(
      seenByReads(
        [
          { report: "k1", at: 300 },
          { report: null, at: 350 },
        ],
        read,
        200,
      ),
    ).toBe(false);
    expect(seenByReads([{ report: null }], read, 200)).toBe(false);
  });
});

describe("a chat the page does not show: do its last rows reach back to the stamp?", () => {
  it("yes when the chat has fewer rows than asked for, or its first row is not later than the stamp", () => {
    expect(rowsCoverStamp([{ timestamp: 900 }], 500, 3)).toBe(true);
    const rows = [{ timestamp: 400 }, { timestamp: 600 }, { timestamp: 700 }];
    expect(rowsCoverStamp(rows, 500, 3)).toBe(true);
    expect(rowsCoverStamp(rows, 300, 3)).toBe(false);
    expect(rowsCoverStamp([{}, { timestamp: 600 }, { timestamp: 700 }], 500, 3)).toBe(false);
  });
});

describe("the points fence on md()", () => {
  const md = MarkdownIt({ html: false, linkify: true, breaks: true });
  drawChoicesBlocks(md);

  it("draws nothing, closed or still open", () => {
    expect(md.render("Hello.\n\n```points\nTitle\nTopic\n```\n")).toBe("<p>Hello.</p>\n");
    expect(md.render("Hello.\n\n```points\nTitle\nTop")).toBe("<p>Hello.</p>\n");
    expect(md.render("```points\n<img src=x onerror=alert(1)>\n```")).toBe("");
  });

  it("a choices block and a points block in one message both work, and the choices still settle", () => {
    const html = md.render(
      "Pick one.\n\n```choices\n? Which?\n* A\nB\n```\n\n```points\nThe title\nOne\nTwo\n```\n",
    );
    expect(html).toContain('<div class="choices" data-choices>');
    expect(html).not.toContain("The title");
    expect(settleChoices(html, { kind: "live" })).toContain("choices--live");
  });

  it("a points example inside a longer fence stays code", () => {
    expect(md.render("````md\n```points\nTitle\n```\n````")).toContain("<code");
  });
});

// FORK 2026-12-06 (report acts, round 2) — Dismiss: who folded a report and why, and the wake's task line.

const WAKE_T =
  "⟦AGENT:📦 Parts order⟧ turn finished, continue\n⟦TASK⟧ find a cheaper supplier for the bolts";

describe("the wake's task line", () => {
  it("is the ⟦TASK⟧ line's words, one line, 140 characters at most", () => {
    expect(reportTask(WAKE_T)).toBe("find a cheaper supplier for the bolts");
    expect(reportTask("⟦AGENT:x⟧ turn finished, continue\n⟦TASK⟧   two   spaces  ")).toBe(
      "two spaces",
    );
    expect(reportTask(`⟦AGENT:x⟧ turn finished, continue\n⟦TASK⟧ ${"w".repeat(200)}`)).toHaveLength(
      140,
    );
  });

  it('is "" without the line, and for a line that reads as a command', () => {
    expect(reportTask("⟦AGENT:x⟧ turn finished, continue")).toBe("");
    expect(reportTask("⟦AGENT:x⟧ turn finished, continue\n⟦TASK⟧ /reset the chat")).toBe("");
    expect(reportTask("⟦AGENT:x⟧ turn finished, continue\n⟦TASK⟧ ")).toBe("");
  });

  it("the blue row reads `finished: <task>`; the raw mark never shows; a row without it is untouched", () => {
    expect(agentRowBody("turn finished, continue\n⟦TASK⟧ find a cheaper supplier")).toBe(
      "finished: find a cheaper supplier",
    );
    expect(agentRowBody("turn finished, continue")).toBe("turn finished, continue");
    expect(agentRowBody("The ticket finished; tell the owner.")).toBe(
      "The ticket finished; tell the owner.",
    );
    // a command-like task: the line goes, the row reads as before
    expect(agentRowBody("turn finished, continue\n⟦TASK⟧ /reset")).toBe("turn finished, continue");
    // another first line: the task line is only taken out
    expect(agentRowBody("Something else\n⟦TASK⟧ the task\nmore")).toBe("Something else\nmore");
    expect(stripTaskLine("a\n⟦TASK⟧ b")).toBe("a");
    expect(stripTaskLine("a\nb")).toBe("a\nb");
  });

  it("Discuss: the task line is the title when no points block names one", () => {
    expect(
      reportDiscuss("The bolts are cheaper now.", new Set(), "", "find a cheaper supplier").text,
    ).toBe("Regarding find a cheaper supplier, I would like to discuss it further: ");
    expect(
      reportDiscuss(
        "Done.\n\n```points\nBolts priced\n```",
        new Set(),
        "",
        "find a cheaper supplier",
      ).text,
    ).toBe("Regarding Bolts priced, I would like to discuss it further: ");
    expect(reportDiscuss("The bolts are cheaper now.", new Set(), "").text).toBe(
      "Regarding The bolts are cheaper now., I would like to discuss it further: ",
    );
  });
});

describe("who folded a report, and why (`marks`)", () => {
  const S = "agent:main:tinker:root";
  const K1 = "rp:a.b.c";
  const K2 = "rp:d.e.f";

  it("reads the owner's and the butler's marks; bad entries are left out", () => {
    const m = parseMarkInfos({
      read: { [S]: [K1, K2] },
      marks: {
        [S]: {
          [K1]: { at: 5, by: "owner", title: "Parts order", task: "find a supplier" },
          [K2]: { at: 6, by: "butler", why: "obsolete", note: "the order was cancelled" },
          "bad key!": { at: 1, by: "owner" },
          "rp:x.y.z": { at: 1, by: "butler", why: "bored" },
          "rp:n.u.l": null,
        },
        "": { [K1]: { at: 1, by: "owner" } },
        "agent:main:tinker:other": [K1],
      },
    });
    expect(m).toEqual({
      [S]: {
        [K1]: { at: 5, by: "owner", title: "Parts order", task: "find a supplier" },
        [K2]: { at: 6, by: "butler", why: "obsolete", note: "the order was cancelled" },
      },
    });
  });

  it("a body without `marks` (an older page server): every read key is the owner's; neither field: null", () => {
    expect(parseMarkInfos({ read: { [S]: [K1] } })).toEqual({
      [S]: { [K1]: { at: 0, by: "owner" } },
    });
    expect(parseMarkInfos({ areas: [] })).toBeNull();
    expect(parseMarkInfos(null)).toBeNull();
    expect(parseMarkInfos("x")).toBeNull();
  });

  it("one chat's marks, through the page's key comparison", () => {
    const m =
      parseMarkInfos({ marks: { [S]: { [K1]: { at: 1, by: "butler", why: "answered" } } } }) ?? {};
    const mine = markInfosFor(m, "tinker:root", (a, b) => a.endsWith(b) || b.endsWith(a));
    expect(mine.get(K1)).toEqual({ at: 1, by: "butler", why: "answered" });
    expect(markInfosFor(m, "tinker:else", (a, b) => a === b).size).toBe(0);
  });

  it("the folded line shows a butler's reason as one dim word, its note as the tooltip, all escaped", () => {
    const h = reportFoldedHtml(
      {
        title: "Bolts",
        from: "📦 Parts order",
        time: "11:05",
        why: "overtaken",
        note: '"><img onerror=x>',
      },
      esc,
    );
    expect(h).toContain(
      '<button type="button" class="report-folded" data-report-open aria-expanded="false" title="&quot;&gt;&lt;img onerror=x&gt;">',
    );
    expect(h).toContain(
      '<span class="report-folded-title">Bolts</span><span class="report-folded-why">overtaken</span>',
    );
    expect(h).not.toContain("<img");
    const owner = reportFoldedHtml({ title: "Bolts", from: "x", time: "" }, esc);
    expect(owner).not.toContain("report-folded-why");
    expect(owner).not.toContain("title=");
  });
});

describe("what Dismiss sends", () => {
  it("title: the ⟦AGENT:…⟧ label without the robot; task: the task line, else the report's title", () => {
    expect(
      dismissFields("⟦AGENT:Parts order⟧ turn finished, continue\n⟦TASK⟧ find a supplier", "Done."),
    ).toEqual({
      title: "Parts order",
      task: "find a supplier",
    });
    expect(
      dismissFields("⟦AGENT:📦 Parts order⟧ turn finished, continue", "# Bolts priced\n\nok"),
    ).toEqual({
      title: "📦 Parts order",
      task: "Bolts priced",
    });
    expect(dismissFields("[System] The gateway restarted.", "Back up.").task).toBe("Back up.");
    // 2026-12-11: an answer to his own prompt names no agent; the butler's sweep reads his first line.
    expect(
      dismissFields(
        "[Fri 2026-12-11 22:02 GMT+1] how is the parts order?\nand the bolts",
        "Ordered.",
      ),
    ).toEqual({
      title: "He asked: how is the parts order?",
      task: "Ordered.",
    });
  });

  it("plain text, at most 120 and 140 characters", () => {
    const d = dismissFields(`⟦AGENT:${"n".repeat(60)}⟧ x\n⟦TASK⟧ ${"t ".repeat(100)}`, "y");
    expect(d.title.length).toBeLessThanOrEqual(120);
    expect(d.task.length).toBeLessThanOrEqual(140);
    expect(d.task).not.toContain("\n");
  });
});

// FORK 2026-12-06 (report acts, round 2) — the butler keys a report in Node (scripts/pending-decisions.mjs
// reportKeyOf, lane BACK); its vectors, copied here, must give the very same key on the page.
describe("the key equals the butler's", () => {
  const VECTORS: Array<{ text: string; key: string }> = [
    { text: "The parts list is ordered.", key: "rp:i7be4b.1mti2f5.m" },
    { text: "Café à la crème: the señor’s naïve façade — ça va?", key: "rp:11xw1sk.pcf72.14" },
    { text: "Done 🎉 ship it 👍🏽", key: "rp:t80tn8.1y9s48u.g" },
    { text: "line one\r\nline two\r\n", key: "rp:1o04tm7.hydtrh.e" },
    { text: "First row.\n\nSecond row.", key: "rp:zrqxe5.qe2lhr.j" },
    { text: "First row. Second row.", key: "rp:zrqxe5.qe2lhr.j" },
  ];
  it.each(VECTORS)("$key", ({ text, key }) => {
    expect(reportKey(text)).toBe(key);
  });
});

// FORK 2026-12-06 (report open, round 3) — Full answer: the third button, and which ticket's chat it opens.
describe("Full answer", () => {
  const KEY = "agent:main:tinker:abc123";
  const OTHER = "agent:main:tinker:zzz999";
  const tickets = [
    { key: KEY, title: "Parts order" },
    { key: "agent:main:tinker:def456", title: "Invoice run" },
  ];
  const canon = (k: string): string => (k.startsWith("agent:") ? k : `agent:main:${k}`);
  const same = (a: string, b: string): boolean => canon(a) === canon(b);
  const HEAD = "⟦AGENT:📦 Parts order⟧ turn finished, continue";

  it("the row of three buttons, exactly the contract", () => {
    expect(reportActsHtml("rp:a.b.c", undefined, esc, KEY)).toBe(
      '<div class="report-end" data-report-key="rp:a.b.c">' +
        `<div class="report-acts">${TICK()}<button type="button" class="report-read" data-report-read>Dismiss</button>` +
        '<button type="button" class="report-discuss" data-report-discuss>Discuss</button>' +
        `<button type="button" class="report-full" data-report-full="${KEY}" title="Show the whole answer here, over the mega-chat">Full answer</button>${HINT_UNSEEN}</div></div>`,
    );
    // no ticket: the two buttons, byte for byte as before
    expect(reportActsHtml("rp:a.b.c", undefined, esc, "")).toBe(
      reportActsHtml("rp:a.b.c", undefined, esc),
    );
    expect(reportActsHtml("k", undefined, esc)).not.toContain("report-full");
  });

  it("the key in the attribute is escaped", () => {
    const html = reportActsHtml("k", undefined, esc, 'agent:"><img src=x onerror=alert(1)>');
    expect(html).not.toContain("<img");
    expect(html).toContain('data-report-full="agent:&quot;&gt;&lt;img');
  });

  it("the row's ⟦FROM⟧ key, when it is one of the area's tickets", () => {
    expect(reportTicketOf(`${HEAD}\n⟦FROM⟧ ${KEY}`, tickets, same)).toBe(KEY);
    expect(reportTicketOf(`${HEAD}\n⟦TASK⟧ x\n⟦FROM⟧ ${KEY}`, tickets, same)).toBe(KEY);
    // the listed ticket's own key is returned (the short form the page holds)
    expect(
      reportTicketOf(`${HEAD}\n⟦FROM⟧ ${KEY}`, [{ key: "tinker:abc123", title: "x" }], same),
    ).toBe("tinker:abc123");
  });

  it("a key that is not this area's ticket is never returned, and no title fallback then", () => {
    expect(reportTicketOf(`${HEAD}\n⟦FROM⟧ ${OTHER}`, tickets, same)).toBe("");
    expect(reportTicketOf(`${HEAD}\n⟦FROM⟧ not-a-key`, tickets, same)).toBe("");
    expect(reportTicketOf(`${HEAD}\n⟦FROM⟧ ${KEY}`, [], same)).toBe("");
  });

  it("no ⟦FROM⟧ line: the one ticket whose title is the wake's label; two or none: nothing", () => {
    expect(reportTicketOf(HEAD, tickets, same)).toBe(KEY);
    expect(reportTicketOf("⟦AGENT:Parts order⟧ turn finished, continue", tickets, same)).toBe(KEY);
    expect(reportTicketOf("⟦AGENT:🤖 Invoice run⟧ turn finished, continue", tickets, same)).toBe(
      "agent:main:tinker:def456",
    );
    const twins = [...tickets, { key: OTHER, title: "📦 Parts order" }];
    expect(reportTicketOf(HEAD, twins, same)).toBe("");
    expect(reportTicketOf("⟦AGENT:Weekly plan⟧ turn finished, continue", tickets, same)).toBe("");
    expect(reportTicketOf("⟦AGENT:Parts⟧ turn finished, continue", tickets, same)).toBe("");
  });

  it("only a ticket's wake: not a [System] row, the Overseer, a long job, his own words", () => {
    const sys = `[System] Parts order finished.\n⟦FROM⟧ ${KEY}`;
    expect(reportTicketOf(sys, tickets, same)).toBe("");
    expect(reportTicketOf(`⟦OVERSEER⟧ Parts order\n⟦FROM⟧ ${KEY}`, tickets, same)).toBe("");
    const job = [{ key: KEY, title: "Longjob" }];
    expect(reportTicketOf("⏳ Longjob finished", job, same)).toBe("");
    expect(reportTicketOf("⟦AGENT:⏳ Longjob⟧ done", job, same)).toBe("");
    expect(reportTicketOf(`⟦AGENT:⏳ Longjob⟧ done\n⟦FROM⟧ ${KEY}`, tickets, same)).toBe("");
    expect(reportTicketOf("Parts order", tickets, same)).toBe("");
  });
});

// FORK 2026-12-06 (report open, round 3) — the surfaces of the wake row (§5.8BM) never show the ⟦FROM⟧ line or its key.
describe("the wake row's surfaces with a ⟦FROM⟧ line", () => {
  const KEY = "agent:main:tinker:abc123";
  const WAKE = `⟦AGENT:📦 Parts order⟧ turn finished, continue\n⟦FROM⟧ ${KEY}\n⟦TASK⟧ find a supplier`;
  it("the blue row, the stripped text, the tickets rail's cut, the folded line, what Dismiss sends", () => {
    const drawn = [
      agentRowBody(WAKE.slice("⟦AGENT:📦 Parts order⟧".length).trim()),
      stripTaskLine(WAKE),
      stripTaskLine(`[Mon 2026-12-06 11:05 CET] ${WAKE}`),
      promptWords(WAKE),
      plainFirstLine(WAKE),
      reportFrom(WAKE),
      reportFoldedHtml({ title: reportTask(WAKE), from: reportFrom(WAKE), time: "11:05" }, esc),
      JSON.stringify(dismissFields(WAKE, "The answer.")),
    ];
    for (const d of drawn) {
      expect(d).not.toContain("⟦FROM⟧");
      expect(d).not.toContain(KEY);
    }
  });
});

// FORK 2026-12-13 (response receipts): unseen < glimpsed < read, his acts only, one hint per report node.
describe("the receipts", () => {
  const S = "agent:main:tinker:mega";
  const same = (a: string, b: string) =>
    a.replace(/^agent:main:/, "") === b.replace(/^agent:main:/, "");
  const count = (html: string, needle: string) => html.split(needle).length - 1;

  it("parseReceipts keeps good entries, drops bad ones, and is null for an older server", () => {
    expect(parseReceipts({})).toBeNull();
    expect(parseReceipts({ receipts: [] })).toBeNull();
    expect(
      parseReceipts({
        receipts: {
          [S]: {
            "rp:a": { state: "read", at: 5 },
            "rp:b": { state: "glimpsed", at: 6 },
            "rp:c": { state: "seen", at: 7 },
            "a/b": { state: "read", at: 8 },
            "rp:d": { state: "read", at: "9" },
          },
          "": { "rp:x": { state: "read", at: 1 } },
          bad: [],
        },
      }),
    ).toEqual({ [S]: { "rp:a": { state: "read", at: 5 }, "rp:b": { state: "glimpsed", at: 6 } } });
  });

  it("receiptsFor reads both key forms of the chat and keeps the higher", () => {
    const r = receiptsFor(
      {
        "tinker:mega": { "rp:a": { state: "glimpsed", at: 1 } },
        [S]: { "rp:a": { state: "read", at: 2 }, "rp:b": { state: "glimpsed", at: 3 } },
        "agent:main:tinker:other": { "rp:c": { state: "read", at: 4 } },
      },
      S,
      same,
    );
    expect([...r]).toEqual([
      ["rp:a", "read"],
      ["rp:b", "glimpsed"],
    ]);
    expect(higherReceipt("glimpsed", "read")).toBe("read");
    expect(higherReceipt("read", "unseen")).toBe("read");
  });

  it("shownReceipt: an owner's fold with no receipt was his reading; a butler's fold never is", () => {
    expect(shownReceipt(undefined, undefined)).toBe("unseen");
    expect(shownReceipt(undefined, { at: 1, by: "owner" })).toBe("read");
    expect(shownReceipt(undefined, { at: 1, by: "butler", why: "obsolete" })).toBe("unseen");
    expect(shownReceipt("glimpsed", { at: 1, by: "butler", why: "answered" })).toBe("glimpsed");
  });

  it("the row draws the tick from the receipt and exactly one hint, whatever the state", () => {
    for (const r of ["unseen", "glimpsed", "read"] as const) {
      const html = reportActsHtml("rp:k", undefined, esc, "", r);
      expect(count(html, 'class="report-receipt"')).toBe(1);
      expect(html).toContain(`data-receipt="${r}"`);
      expect(html.includes(" checked>")).toBe(r === "read");
      // drawn twice from the same map: the same bytes, no second unread marker
      expect(reportActsHtml("rp:k", undefined, esc, "", r)).toBe(html);
    }
    expect(reportActsHtml("rp:k", undefined, esc, "", "glimpsed")).toContain(
      '>👁</span> <span class="report-receipt-word">glimpsed<',
    );
    expect(reportActsHtml("rp:k", undefined, esc, "", "read")).toContain(
      '>✓</span> <span class="report-receipt-word">read<',
    );
  });

  it("the folded line: one hint; a butler's fold says not read by you until he reads it", () => {
    const line = { title: "Bolts", from: "🤖 Parts", time: "11:05" };
    expect(reportFoldedHtml(line, esc)).not.toContain("report-receipt");
    const butler = reportFoldedHtml({ ...line, why: "obsolete", receipt: "unseen" }, esc);
    expect(count(butler, 'class="report-receipt"')).toBe(1);
    expect(butler).toContain('report-receipt-word">not read by you<');
    expect(reportFoldedHtml({ ...line, why: "answered", receipt: "glimpsed" }, esc)).toContain(
      'report-receipt-word">glimpsed, not read by you<',
    );
    expect(reportFoldedHtml({ ...line, why: "answered", receipt: "read" }, esc)).toContain(
      'report-receipt-word">read<',
    );
    expect(reportFoldedHtml({ ...line, receipt: "read" }, esc)).toContain(
      'report-receipt-word">read<',
    );
    expect(receiptHintHtml("unseen", false)).toContain('report-receipt-word">unseen<');
  });
});
