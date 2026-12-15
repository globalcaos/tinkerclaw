import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// FORK 2026-12-06 (pending decisions; tinker-ui.md §5.8BK) — the panel's wiring lives in app.ts, which a test cannot
// import, so this reads its source (the method of choices-tap.test.ts). It proves the call shape: a tap goes to the
// item's ticket and never through the composer, the store hears of it only after the gateway took it, the command check
// runs before the send, and the guard's Allow words come from amygdala-ui.ts.
describe("app.ts wires the pending panel (source check)", () => {
  // Resolved from the run root, NOT from import.meta.url: under jsdom that is an http:// URL.
  const srcRoot = ["tinker-ui/src", "src"]
    .map((p) => join(process.cwd(), p))
    .find((p) => existsSync(join(p, "app.ts")));
  const raw = srcRoot ? readFileSync(join(srcRoot, "app.ts"), "utf8") : "";
  // Line comments stripped, so a comment can neither satisfy nor break an assertion.
  const app = raw.replace(/\/\/.*$/gm, "");
  const slice = (from: string, to: string): string => {
    const i = app.indexOf(from);
    return i < 0 ? "" : app.slice(i, app.indexOf(to, i));
  };
  const tap = slice("async function onPendingAct(", "\n}\n");

  it("finds app.ts and the tap handler", () => {
    expect(srcRoot, `app.ts not found from ${process.cwd()}`).toBeTruthy();
    expect(tap.length).toBeGreaterThan(500);
  });

  it("the panel sits in the chat column under the ticket head and above the messages, hidden by default", () => {
    const head = raw.indexOf('id="ticket-head"');
    const panel = raw.indexOf('<section id="pending-panel" class="pd" hidden');
    const messages = raw.indexOf('<div class="messages" id="messages">');
    expect(head).toBeGreaterThan(-1);
    expect(panel).toBeGreaterThan(head);
    expect(messages).toBeGreaterThan(panel);
  });

  it("a tap sends the option's text to the item's ticket, read from the page's list, never through the composer", () => {
    expect(tap).toContain("if (!panel || !card || !panel.contains(card) || btn.disabled) {");
    expect(tap).toContain(
      'pendingEntriesOf(panel.dataset.area ?? "").find((e) => entryId(e) === id)',
    );
    expect(tap).toContain(
      "const opt = Number.isInteger(option) ? entry.item.options[option] : undefined;",
    );
    expect(tap).toContain("text = opt.text;");
    expect(tap).toContain("ticket = entry.item.ticket;");
    // FORK 2026-12-08 (needs undo): the same key on a retry, a new one after an Undo reopened the card.
    expect(tap).toContain("idempotencyKey = optionKey(entry.item, option);");
    expect(tap).toContain("await sendAsTyped(ticket, markTapped(label, text), idempotencyKey);");
    expect(tap).not.toMatch(
      /\bsend\(|sendFromComposer\(|sendOwnerTap\(|chat-textarea|setComposerText\(/,
    );
    // A second tap on an item in flight does nothing.
    expect(tap.indexOf("pendingInFlight.has(id)")).toBeLessThan(tap.indexOf("sendAsTyped("));
  });

  it("for a moment after a tap took a card off, the panel ignores every click (a double tap on a phone)", () => {
    expect(tap).toMatch(
      /pendingHidden\.add\(id\);\s*pendingErrors\.delete\(id\);\s*pendingCardLeftAt = performance\.now\(\);/,
    );
    const mount = slice("function mountPendingPanel(", "\n}\n");
    const handler = mount.slice(mount.indexOf('el.addEventListener("click"'));
    const gate = handler.indexOf("if (!tapSettled(performance.now(), pendingCardLeftAt)) {");
    expect(gate).toBeGreaterThan(-1);
    for (const act of [
      "[data-pending-open]",
      "data-pending-option",
      "[data-pending-discuss]",
      ".pd-head",
    ]) {
      expect(handler.indexOf(act)).toBeGreaterThan(gate);
    }
  });

  it("the command check runs before the send", () => {
    expect(tap).toMatch(
      /if \(isCommandLikeChoice\(opt\.text\)\) \{\s*console\.warn\("\[pending\] refused a command-shaped option"\);\s*return;\s*\}/,
    );
    expect(tap.indexOf("isCommandLikeChoice(opt.text)")).toBeLessThan(tap.indexOf("sendAsTyped("));
  });

  it("the answer POST follows the gateway's ack, and a failed send puts the item back with a line", () => {
    const sendAt = tap.indexOf("await sendAsTyped(");
    const failed = tap.slice(sendAt, tap.indexOf("showPendingSent("));
    expect(failed).toContain("pendingHidden.delete(id);");
    expect(failed).toContain("pendingErrors.set(");
    expect(failed).toMatch(/return;\s*\}\s*$/);
    expect(tap.indexOf("answerPending(entry.item, option, id)")).toBeGreaterThan(sendAt);
    const answer = slice("async function answerPending(", "\n}\n");
    expect(answer).toContain('fetch("/api/pending/answer", {');
    expect(answer).toContain("JSON.stringify({ area: item.area, id: item.id, option })");
    expect(answer).toContain("res.status === 409");
  });

  it("the guard's Allow is built by amygdala-ui.ts from the guard's own intervention, and only there", () => {
    expect(raw).toMatch(/import \{ allowWords, [^}]*\} from "\.\/amygdala-ui\.js";/);
    const allow = tap.slice(
      tap.indexOf('btn.hasAttribute("data-pending-allow")'),
      tap.indexOf("} else {"),
    );
    expect(allow).toContain("amyUi.store.openInterventions().find((x) => x.id === entry.guard.id)");
    expect(allow).toContain("const words = allowWords(iv?.grant);");
    expect(allow).toContain("text = words;");
    expect(app).not.toMatch(/`allow \$\{/);
  });

  it("a send into a ticket carries what a typed prompt carries, through one shared function", () => {
    const shared = slice("async function sendAsTyped(", "\n}\n");
    expect(shared).toContain("const message = await buildInjectedPrompt(text);");
    expect(shared).toContain('return req("chat.send", {');
    expect(shared).toContain("...typedTurnFields(key, text, idempotencyKey).fields,");
    const send = slice("async function send(", "\nfunction retryProvider(");
    expect(send).toContain(
      "const typed = typedTurnFields(sentSessionKey, text, clientMsgId, oneTurn);",
    );
    expect(send).toContain("...typed.fields,");
    expect(send).not.toContain("effortPinBySession.get(");
    expect(send).not.toContain("armFractalTurn(");
    const fields = slice("function typedTurnFields(", "\n}\n");
    expect(fields).toContain("isModelPinnedFor(sentSessionKey) && !oneTurn");
    expect(fields).toContain("effortPinBySession.get(sentSessionKey)");
    expect(fields).toContain("autoOnNextSend.delete(sentSessionKey)");
    expect(fields).toContain(
      "armFractalTurn(localStorage, runId, sentSessionKey, Date.now(), text);",
    );
  });

  // FORK 2026-12-08 (needs undo): Discuss names the card, keeps his draft, sends nothing; a store card is tied to it.
  it("Discuss writes the draft through the composer's own setter and sends nothing", () => {
    const mount = slice("function mountPendingPanel(", "\n}\n");
    expect(mount).toContain(
      'discussPending(t.closest<HTMLElement>("[data-pending-id]")?.dataset.pendingId ?? "");',
    );
    const discuss = slice("function discussPending(", "\n}\n");
    expect(discuss).toContain(
      'const d = pendingDiscussDraft(entry, pendingTicketLook(ticket).name, box?.value ?? "");',
    );
    expect(discuss).toContain("setComposerText(d.text, d.caret);");
    // only a store card gets a link; a guard's card is never closed by a Discuss reply
    expect(discuss).toContain('if (entry.kind === "store" && root) {');
    expect(discuss).not.toMatch(
      /\bsend\(|sendAsTyped\(|\breq\(|fetch\(|postPendingRoute\(|setPendingUndo\(/,
    );
    const setter = slice("function setComposerText(", "\n}\n");
    expect(setter).toContain('ta.dispatchEvent(new Event("input", { bubbles: true }));');
    expect(setter).toContain("ta.setSelectionRange(caret, caret);");
    expect(app).toContain("function setComposerText(text: string, caret = text.length): void {");
  });

  it("a Discuss reply closes its card after composer or replay acknowledgement", () => {
    const send = slice("async function send(", "\n}\n");
    expect(send).toContain(
      "fromComposer && !keepDraft ? pendingDiscussReplies(sentSessionKey, text) : []",
    );
    expect(send).toContain("...(discussReplies.length ? { discussReplies } : {})");
    const ack = send.indexOf(".then((ack: unknown) => {");
    expect(ack).toBeGreaterThan(-1);
    expect(send.slice(ack)).toMatch(
      /if \(!isQueued\) \{\s*notePendingDiscussSent\(discussReplies\);/,
    );
    const replay = slice("async function resendOutboxEntry(", "\n}\n");
    expect(replay.indexOf("notePendingDiscussSent(entry.discussReplies);")).toBeGreaterThan(
      replay.indexOf('await req("chat.send"'),
    );
    const note = slice("function notePendingDiscussSent(", "\n}\n");
    expect(note).toContain("at: l.at,");
    expect(note).toContain("round: l.round,");
    expect(note).not.toMatch(
      /sendAsTyped\(|\breq\(|chat\.send|allowWords\(|\/api\/pending\/dismiss/,
    );
  });

  it("the list comes from the stream's event and from the page's re-read, with the seat header", () => {
    expect(app).toContain('onUiEvent("pending", (ev) => {');
    const read = slice("async function readPendingDecisions(", "\n}\n");
    expect(read).toContain('res = await fetch("/api/pending", {');
    expect(read).toContain("...pendingSeatHeaders()");
    expect(read).toContain("res.status === 404");
    expect(app).toMatch(
      /const rereadDesk = \(\) => \{\s*void resyncTabsFromFile\(\);\s*void readPendingDecisions\(\);\s*\};/,
    );
    expect(app).toContain("setInterval(rereadDesk, 20_000);");
  });

  it("the phone fold counts from the panel's own list, the whole area", () => {
    expect(app).toContain("areaWaits: (areaId) => waitsOf(pendingEntriesOf(areaId)),");
    expect(app).not.toContain("guardWaits");
    const draw = slice("function renderPendingPanel(", "\n}\n");
    expect(draw).toContain("const entries = shown ? pendingEntriesOf(areaId) : [];");
    expect(draw).toContain("const shown = book.on && !!tab && isRootTab(tab, book);");
  });

  // FORK 2026-12-06 (need dismiss; tinker-ui.md §5.8BK round 4): Dismiss on a card. FORK 2026-12-08 (needs undo): the
  // foot line and its Put back are gone; one Undo takes back the last Dismiss or accepted answer.
  describe("need dismiss and Undo", () => {
    const dismiss = slice("async function dismissPending(", "\n}\n");
    const undo = slice("async function undoPending(", "\n}\n");
    const post = slice("async function postPendingRoute(", "\n}\n");
    const answer = slice("async function answerPending(", "\n}\n");
    const mount = slice("function mountPendingPanel(", "\n}\n");
    const handler = mount.slice(mount.indexOf('el.addEventListener("click"'));
    // Everything that would answer, allow, refuse, send, wake, type, open or fold.
    const FORBIDDEN =
      /sendAsTyped\(|\breq\(|chat\.send|allowWords\(|\.grant\b|onPendingAct\(|answerPending\(|setComposerText\(|chat-textarea|openPendingTicket\(|switchToTab\(|setReportRead\(|repaintReport\(|showPendingSent\(sentWords/;

    it("finds the taps and the POST", () => {
      expect(dismiss.length).toBeGreaterThan(300);
      expect(undo.length).toBeGreaterThan(300);
      expect(post.length).toBeGreaterThan(300);
    });

    it("the delegate routes Dismiss and Undo behind the same tap guard; no foot line is left", () => {
      const gate = handler.indexOf("if (!tapSettled(performance.now(), pendingCardLeftAt)) {");
      expect(gate).toBeGreaterThan(-1);
      for (const act of ["[data-pending-dismiss]", "[data-pending-undo]"]) {
        expect(handler.indexOf(act)).toBeGreaterThan(gate);
      }
      expect(handler).toContain(
        'void dismissPending(t.closest<HTMLElement>("[data-pending-id]")?.dataset.pendingId ?? "");',
      );
      expect(handler).toContain("void undoPending();");
      for (const gone of [
        "data-pending-restore",
        "data-pending-dismissed",
        "pendingGoneOpen",
        "pd--foot",
      ]) {
        expect(app).not.toContain(gone);
      }
      expect(handler).toContain('"button[data-pending-option], button[data-pending-allow]"');
    });

    it("Dismiss: the card leaves at once, then the store form or the guard form is posted, from the page's list", () => {
      expect(dismiss).toContain(
        "if (!panel || !id || pendingInFlight.has(id) || pendingGone === null) {",
      );
      expect(dismiss).toContain(
        "const entry = pendingEntriesOf(areaId).find((e) => entryId(e) === id);",
      );
      const leave = dismiss.indexOf("pendingHidden.add(id);");
      const postAt = dismiss.indexOf(
        'const r = await postPendingRoute("/api/pending/dismiss", dismissBody(areaId, entry));',
      );
      expect(leave).toBeGreaterThan(-1);
      expect(postAt).toBeGreaterThan(leave);
      expect(dismiss.slice(leave, postAt)).toContain("pendingCardLeftAt = performance.now();");
      expect(dismiss.slice(leave, postAt)).toContain("renderPendingPanel();");
      expect(dismiss).toContain("const outcome = dismissOutcome(r.status, r.why);");
      expect(dismiss.slice(postAt)).toMatch(
        /if \(outcome !== "ok"\) \{\s*pendingHidden\.delete\(id\);\s*showPendingSent\(outcome\);/,
      );
      // the Undo is offered only after the server took it
      expect(dismiss.indexOf("setPendingUndo(")).toBeGreaterThan(
        dismiss.indexOf('if (outcome !== "ok")'),
      );
    });

    it("Undo posts through undoRequest and reads undoOutcome; it never sends, types or allows", () => {
      expect(undo).toContain("const call = undoRequest(u);");
      expect(undo).toContain("const r = await postPendingRoute(call.url, call.body);");
      expect(undo).toContain("const outcome = undoOutcome(r.status, r.why);");
      expect(undo).toMatch(
        /if \(outcome !== "ok"\) \{\s*showPendingSent\(outcome\);\s*return;\s*\}/,
      );
    });

    it("an Allow never makes an Undo: only a store answer, a Dismiss and a Discuss reply do", () => {
      expect(tap).not.toContain("setPendingUndo(");
      expect(tap).toMatch(
        /if \(entry\.kind === "store"\) \{\s*await answerPending\(entry\.item, option, id\);/,
      );
      expect(answer).toMatch(
        /setPendingUndo\(\{\s*kind: "answer",\s*area: item\.area,\s*id: item\.id,\s*at,\s*title: item\.title,\s*sent: true,\s*\}\);/,
      );
      const callers = app.match(/setPendingUndo\(\{\s*kind: "[a-z]+"/g) ?? [];
      expect(callers.map((c) => c.replace(/\s+/g, " ")).toSorted()).toEqual([
        'setPendingUndo({ kind: "answer"',
        'setPendingUndo({ kind: "answer"',
        'setPendingUndo({ kind: "dismiss"',
        'setPendingUndo({ kind: "hide"',
      ]);
    });

    it("the POST carries the seat header and reads only the route's own answer", () => {
      expect(post).toContain("const res = await fetch(url, {");
      expect(post).toContain('method: "POST",');
      expect(post).toContain("...pendingSeatHeaders()");
      expect(post).toContain("body: JSON.stringify(body),");
      expect(post).toContain("if (status === 200 && reply?.ok !== true) {");
    });

    it("the Dismiss and Undo paths can reach no code that allows, refuses, answers, sends, types or opens", () => {
      for (const part of [dismiss, undo, post]) {
        expect(part).not.toMatch(FORBIDDEN);
      }
      // The guard's Allow is still built only inside onPendingAct, from a data-pending-allow button.
      expect(app.match(/allowWords\(/g)?.length).toBe(1);
      expect(tap).toContain('if (btn.hasAttribute("data-pending-allow")) {');
    });

    it("the list leaves out the server's hidden guard cards, so every count does", () => {
      const entries = slice("function pendingEntriesOf(", "\n}\n");
      expect(entries).toContain("hiddenGuardIds(pendingGone, areaId),");
      expect(entries).toContain("pendingGuardsOf(areaId),");
      expect(app).toContain("areaWaits: (areaId) => waitsOf(pendingEntriesOf(areaId)),");
      const read = slice("async function readPendingDecisions(", "\n}\n");
      expect(read).toContain("pendingGone = parseDismissals(body);\n    adoptPending(next);");
      expect(app).toContain("pendingGone = parseDismissalsJson(data);\n    adoptPending(next);");
      expect(read.match(/pendingGone = null;\s*adoptPending\(\{\}\);/g)?.length).toBe(2);
      const adopt = slice("function adoptPending(", "\n}\n");
      expect(adopt).toContain("const sig = JSON.stringify([next, pendingGone]);");
    });

    it("the panel draws Dismiss when the server keeps dismissals, and the Undo of its own area only", () => {
      const draw = slice("function renderPendingPanel(", "\n}\n");
      expect(draw).toContain("canDismiss: pendingGone !== null,");
      expect(draw).toMatch(
        /const undo =\s*pendingUndo && shown && pendingUndo\.action\.area === areaId\s*\? undoLabel\(pendingUndo\.action\)\s*: null;/,
      );
      expect(draw).toContain("const shape = panelShape(shown, entries.length, sent, undo);");
      expect(draw).toContain("(!openIds.has(id) || serverHid.has(id)) &&");
    });
  });
});
