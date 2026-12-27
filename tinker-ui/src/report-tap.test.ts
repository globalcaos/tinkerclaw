import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// FORK 2026-12-06 (report acts) — the taps live in app.ts, which a test cannot import, so this reads its source (the
// method of choices-tap.test.ts). Proves the wiring: the feed draws reports only in the mega view, Read is set at once
// and then POSTed, a failure puts the report back, and Discuss goes through the composer's one setter.
describe("app.ts wires Read and Discuss under a report (source check)", () => {
  const srcRoot = ["tinker-ui/src", "src"]
    .map((p) => join(process.cwd(), p))
    .find((p) => existsSync(join(p, "app.ts")));
  const raw = srcRoot ? readFileSync(join(srcRoot, "app.ts"), "utf8") : "";
  const app = raw.replace(/\/\/.*$/gm, "");
  const slice = (from: string, to: string): string => {
    const i = app.indexOf(from);
    return i < 0 ? "" : app.slice(i, app.indexOf(to, i));
  };

  it("finds app.ts", () => {
    expect(srcRoot, `app.ts not found from ${process.cwd()}`).toBeTruthy();
  });

  it("the feed gets `reports` only in the mega view: the switch on and an area's root chat on screen", () => {
    expect(app).toContain("reports: reportDepsNow(),");
    const deps = slice("function reportDepsNow(", "\n}\n");
    expect(deps).toContain(
      "const tab = megaViewTab();\n  if (!key || !tab) {\n    return undefined;\n  }",
    );
    expect(deps).toContain("readKeys: readKeysNow(key),");
    expect(deps).toContain("tailInFlight: viewedTurnInFlight(),");
    const mega = slice("function megaViewTab(", "\n}\n");
    expect(mega).toContain("return book.on && tab && isRootTab(tab, book) ? tab : null;");
  });

  // FORK 2026-12-06 (report acts, round 2)
  it("the feed gets who folded each report; the blue row of an agent's prompt goes through agentRowBody", () => {
    expect(slice("function reportDepsNow(", "\n}\n")).toContain(
      "marks: markInfosFor(markInfos, key, keysMatch),",
    );
    const agentBranch = slice("const agentMark = AGENT_MARKER_RE.exec(userText);", "const label =");
    expect(agentBranch).toContain("const body = agentRowBody(");
    // a wake that misses the agent branch (a stamp kept in front) and the EEG marker's tooltip: no raw task line
    const bubble = slice("function renderUserBubbleWithPromptToggle(", "const promptFold =");
    expect(bubble.indexOf("userText = stripTaskLine(userText);")).toBeGreaterThan(
      bubble.indexOf("const body = agentRowBody("),
    );
    expect(app).toContain('const pt = stripTaskLine(um || "").trim();');
    expect(app).toContain("const pt = stripTaskLine(\n");
    expect(slice("function adoptReadMarksText(", "\n}\n")).toContain(
      "adoptReadMarks(parseReadMarks(body), parseMarkInfos(body));",
    );
  });

  it("the marks come with the pending list, from the GET and from the event", () => {
    expect(app).toContain(
      "adoptPending(next);\n    adoptReadMarks(parseReadMarks(body), parseMarkInfos(body));",
    );
    expect(app).toContain("adoptPending(next);\n    adoptReadMarksText(data);");
  });

  it("the click acts only on the page's own markup in the feed, for a key the last paint drew", () => {
    const h = slice(
      '"button[data-report-read], button[data-report-discuss], button[data-report-open], button[data-report-full]"',
      "\n  });\n",
    );
    expect(h).toContain('!btn.closest("#messages") ||');
    expect(h).toContain('btn.closest(".chat-html-inline") ||');
    expect(h).toContain('btn.closest(".report-body") ||');
    expect(h).toContain("!reportsNow.has(key)");
    expect(h).toContain("discussReport(key);");
    expect(h).toContain('openReportTicket(key, btn.dataset.reportFull ?? "");');
    expect(h).toContain('void setReportRead(key, btn.hasAttribute("data-report-read"));');
  });

  it("Read is set at once, then POSTed; 404 keeps it for the page; any other failure puts it back", () => {
    const fn = slice("async function setReportRead(", "\n}\n");
    const set = fn.indexOf("readLocal.set(local, read);");
    const paint = fn.indexOf("repaintReport(key, read);");
    const post = fn.indexOf('fetch("/api/pending/read", {');
    expect(set).toBeGreaterThan(0);
    expect(paint).toBeGreaterThan(set);
    expect(post).toBeGreaterThan(paint);
    expect(fn).toContain("body: JSON.stringify({ session, key, read, ...about }),");
    expect(fn).toContain(
      "const about = read && found ? dismissFields(found.openerText, found.source) : null;",
    );
    expect(fn).toContain("...pendingSeatHeaders()");
    expect(fn).toContain("if (res.status === 404 || (res.ok && !json)) {");
    expect(fn.match(/putReportBack\(local, key, read\);/g)).toHaveLength(2);
    const back = slice("function putReportBack(", "\n}\n");
    expect(back).toContain("readLocal.delete(local);");
    expect(back).toContain("reportErrors.set(");
  });

  it("folding keeps the feed still: the repaint is anchored on the report's own node", () => {
    const fn = slice("function repaintReport(", "\n}\n");
    expect(fn).toContain("updateChat();");
    expect(fn).toContain("setChatScrollTop(pane, pane.scrollTop + (now - anchor));");
  });

  it("Discuss reads the page's data and goes through the composer's one setter; nothing is sent", () => {
    const fn = slice("function discussReport(", "\n}\n");
    expect(fn).toContain("const report = reportsNow.get(key);");
    expect(fn).toContain(
      'const d = reportDiscuss(report.source, open, box?.value ?? "", report.task);',
    );
    expect(fn).toContain("setComposerText(d.text, d.caret);");
    expect(fn).not.toMatch(/\bsend\(|sendAsTyped\(|req\(/);
  });

  it("a root this page does not show: its last rows are read and grouped by the feed's own code", () => {
    const fn = slice("async function absorbReadSeenAway(", "\n}\n");
    expect(fn).toContain('await req<{ messages?: unknown[] } | null>("chat.history", {');
    expect(fn).toContain("limit: READ_SEEN_ROWS,");
    expect(fn).toContain("if (!now || !rowsCoverStamp(rows, now.s, READ_SEEN_ROWS)) {");
    expect(fn).toContain("normalizeHistoryRenderBlocks(rows);");
    expect(fn).toContain(
      "if (!seenByReads(reportExchanges(rows, extractUserText, busy), read, now.s)) {",
    );
    expect(fn).toContain("storeTabSeen();");
    expect(slice("function adoptReadMarks(", "\n}\n")).toContain("void absorbReadSeenAway();");
    expect(slice("async function readPendingDecisions(", "\n}\n")).toContain(
      "void absorbReadSeenAway();",
    );
  });

  it("a chat whose reports after its seen stamp are all marked Read is seen", () => {
    const fn = slice("function absorbReadSeen(", "\n}\n");
    expect(fn).toContain("if (!seenByReads(exchangesNow, readKeysNow(key), rec.s)) {");
    expect(fn).toContain("const next = markSeen(rec, finalStampOf(sessionRowFor(key), rec));");
    expect(fn).toContain("storeTabSeen();");
  });
  // FORK 2026-12-06 (report open, round 3)
  it("the feed gets the area's tickets as the tickets rail lists them, and the page's key comparison", () => {
    const deps = slice("function reportDepsNow(", "\n}\n");
    expect(deps).toContain("const areaId = areaOfTab(areaBookNow(), tab);");
    expect(deps).toContain("return (tickets ??= areaTicketsNow(areaId));");
    expect(deps).toContain("keysMatch,");
    const list = slice("function areaTicketsNow(", "\n}\n");
    expect(list).toContain("tabsInArea(book, tabs, areaId)");
    expect(list).toContain(".filter((t) => !!t.sessionKey && !isRootTab(t, book))");
    expect(list).toContain("ticketsRailAsleep(areaId)");
    // the rail draws its cards and its asleep chips from the same two
    const rail = slice("function updateTicketsRail(", "\n}\n");
    // (since 2026-12-19 an asleep one whose worker is busy is a card in Working, so it left the chips, not the rail)
    expect(rail).toContain(
      "...tabsInArea(book, tabs, areaId)\n      .filter((t) => !isRootTab(t, book))\n      .map((t) => cardOf(t, false)),",
    );
    expect(rail).toContain("...sleepers.busy.map((a) =>");
    expect(rail).toContain("visible ? ticketsRailAsleep(areaId) : [],");
  });

  // FORK 2026-12-07 (mega-chat only): Full answer no longer switches into the ticket; it shows the answer over the
  // mega-chat. The peek only READS the ticket's history: it sends nothing, types nothing, switches no tab.
  it("Full answer re-checks the ticket at the tap and opens its answer over the mega-chat; nothing is sent", () => {
    const fn = slice("function openReportTicket(", "\n}\n");
    expect(fn).toContain("const report = reportsNow.get(key);");
    expect(fn).toContain("!keysMatch(report.ticket, ticket)");
    expect(fn).toContain("areaTicketsNow(areaOfTab(areaBookNow(), tab)).find((t) =>");
    expect(fn).toContain("keysMatch(t.key, ticket)");
    expect(fn).toContain("openAnswerPeek(listed.key);");
    expect(fn).not.toContain("openPendingTicket(");
    expect(fn).not.toMatch(
      /\bsend\(|sendAsTyped\(|req\(|fetch\(|setComposerText\(|setReportRead\(/,
    );
    const peek = slice("function openAnswerPeek(", "\n}\n");
    expect(peek).toContain('req<{ messages?: unknown[] } | null>("chat.history"');
    expect(peek).not.toMatch(
      /\bsend\(|sendAsTyped\(|fetch\(|setComposerText\(|setReportRead\(|switchToTab\(|openPendingTicket\(/,
    );
    expect(slice("function openPendingTicket(", "\n}\n")).toContain("switchToTab(tab.id);");
  });
});
