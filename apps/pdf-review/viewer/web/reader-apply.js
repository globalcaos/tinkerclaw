import { BASE } from "./base.js";

// The shell supplies the current decoded server path and a save barrier.
// Only a PDF can queue a wake offline or watch for a rebuilt document.
export function installApply({ path, edits, save, note, queue, staleCheck, status, onSent, deck = false }) {
  const REDO_LABEL = "✎ Apply comments";
  const REDO_TITLE = deck
    ? "Save, then have the chat that made this presentation apply your comments to the same file"
    : "Save, then have the chat that made this PDF apply your comments to this same file (the PDF only, nothing else)";
  const redoBtn = document.createElement("button");
  redoBtn.id = "redoDocument";
  redoBtn.className = "toolbarButton readerBtn";
  redoBtn.textContent = REDO_LABEL;
  redoBtn.title = REDO_TITLE;
  redoBtn.hidden = true;
  document.getElementById("toolbarViewerRight").prepend(redoBtn);

  let version = 0;
  let applyN = 0, applyPoll = null, pressing = null, again = false;
  let applyChat = "", applyHref = "", applyRounds = [], sentHere = false;
  const ROUND_WORDS = { preparing: "being prepared", "with-chat": "with the chat", "not-woken": "chat not woken" };
  function applyWhere(b) {
    if (b && typeof b.chat === "string" && b.chat) applyChat = b.chat;
    if (b && Array.isArray(b.rounds)) applyRounds = b.rounds;
    if (b && typeof b.chatHref === "string" && b.chatHref) applyHref = b.chatHref;
    if (b && b.build) staleCheck?.(b.build);
  }
  // A locked comment, on its card and in the Comments list (tools.js paints .applyLocked), carries a link to the chat
  // that has it: "🤖 With «chat» · 02:11 with the chat". Tinker opens that chat at /tinker/?tab=<key> (server.py
  // chat_href); a server too old to name it gives the line without a link.
  function paintWhere() {
    const text = `🤖 With «${applyChat || "the chat"}»${applyRounds.length ? ` · ${roundsText()}` : ""}${applyHref ? " ↗" : ""}`;
    const hosts = document.querySelectorAll(".applyLocked + .commentPopup, #editorCommentsSidebarList li.applyLocked");
    for (const a of document.querySelectorAll("a.applyWith")) if (![...hosts].some((h) => h.contains(a))) a.remove();
    for (const h of hosts) {
      let a = h.querySelector(":scope > a.applyWith");
      if (!a) {
        a = document.createElement("a");
        a.className = "applyWith";
        a.addEventListener("click", (e) => { e.stopPropagation(); window.__clientLog?.("apply-where-open", { href: a.href }); });
        h.append(a);
      }
      if (a.textContent !== text) a.textContent = text;
      if (applyHref) { a.href = applyHref; a.target = window.top !== window ? "_top" : "_blank"; a.rel = "noopener"; }
      else { a.removeAttribute("href"); a.removeAttribute("target"); }
    }
  }
  window.__pdfApplyWhere = paintWhere;
  const popupWatch = new MutationObserver(() => { if (document.querySelector(".applyLocked + .commentPopup")) paintWhere(); });
  const viewerBox = document.getElementById("viewerContainer");
  if (viewerBox) popupWatch.observe(viewerBox, { childList: true, subtree: true });
  function roundsText() {
    return applyRounds.map((r) => `${r.at || "?"} ${ROUND_WORDS[r.state] || r.state || ""}`.trim()).join(" · ");
  }
  function applyShow(n) {
    applyN = Math.max(0, n | 0);
    redoBtn.classList.toggle("applying", applyN > 0);
    // 2026-11-23: the marked passages and pictures pulse while an Apply is being worked on (reader.css pdfApplying).
    document.documentElement.classList.toggle("pdfApplying", applyN > 0);
    if (applyN) redoBtn.dataset.count = String(applyN);
    else delete redoBtn.dataset.count;
    if (!pressing && redoBtn.dataset.state !== "warn") {
      redoBtn.textContent = applyN ? `${REDO_LABEL} (🤖 ${applyN})` : REDO_LABEL;
      const to = applyChat ? ` by «${applyChat}»` : "";
      redoBtn.title = applyN
        ? `${applyN} Apply ${applyN === 1 ? "round is" : "rounds are"} being worked on${to}${applyRounds.length ? ` (${roundsText()})` : ""}.${deck ? "" : " The PDF reloads by itself after each."} Press again to send the comments made since.`
        : REDO_TITLE + (applyChat ? `. Goes to «${applyChat}»` : "");
    }
    status?.(applyN);
    paintWhere(); // a locked comment says where it went, with a link to the chat
    if (applyN && !applyPoll) applyPoll = setInterval(() => { if (!document.hidden) refresh(); }, 20000);
    if (!applyN && applyPoll) { clearInterval(applyPoll); applyPoll = null; }
  }

  // Read the recorded owner on open and keep the pending count and round state
  // fresh. A late response cannot enable Apply on a replacement local preview.
  async function refresh(fallback, opening = false) {
    const where = path(), epoch = version;
    if (!where) return;
    try {
      const r = await fetch(BASE + "/api/origin?path=" + encodeURIComponent(where), { cache: "no-store" });
      const body = r.ok ? await r.json().catch(() => ({})) : {};
      if (epoch !== version || where !== path()) return;
      if (opening) {
        redoBtn.hidden = !r.ok;
        if (commentDialog?.open) applyHere.hidden = redoBtn.hidden;
      }
      applyWhere(body);
      applyShow(typeof body.applying === "number" ? body.applying : fallback ?? applyN);
    } catch (err) {
      if (epoch !== version || where !== path()) return;
      if (opening) redoBtn.hidden = true;
      if (fallback !== undefined) applyShow(fallback);
    }
  }
  // A rebuilt PDF arrived (reload()): the comments the rounds took are free again (tools.js), and one round is through.
  function applyDone() {
    window.__pdfApplyLock?.off("done");
    if (sentHere) note(`✓ ${applyChat ? `«${applyChat}»` : "The chat"} applied your comments; this is the new PDF`);
    sentHere = false;
    if (applyN) refresh(applyN - 1);
  }
  function applyWarn(err) {
    redoBtn.dataset.state = "warn";
    redoBtn.textContent = "⚠ Not woken";
    redoBtn.title = String(err.message || err);
    const epoch = version;
    setTimeout(() => {
      if (epoch !== version) return;
      delete redoBtn.dataset.state;
      applyShow(applyN);
    }, 3000);
  }

  async function redo() {
    const log = (e, d) => window.__clientLog?.(e, d);
    const where = path(), epoch = version;
    log("redo-press", { url: !!where, pending: applyN, pressing: !!pressing });
    if (!where || redoBtn.hidden) return;
    if (pressing) { again = true; return; }
    const edits0 = edits();
    delete redoBtn.dataset.state;
    pressing = press(log, where, epoch);
    try {
      await pressing;
    } finally {
      if (epoch === version) {
        pressing = null;
        applyShow(applyN);
      }
    }
    if (epoch !== version || !again) return;
    again = false;
    if (edits() !== edits0) redo();
    else log("redo-press-merged", {});
  }

  async function press(log, where, epoch) {
    redoBtn.textContent = "Saving…";
    let waking = false;
    try {
      if (!await save(log) || epoch !== version || where !== path()) return;
      waking = true;
      redoBtn.textContent = "Waking…";
      const r = await fetch(BASE + "/api/redo?path=" + encodeURIComponent(where), { method: "POST" });
      const body = await r.json().catch(() => ({}));
      if (epoch !== version || where !== path()) return;
      log("redo-answer", { status: r.status, body });
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      applyWhere(body);
      onSent?.();
      applyShow(typeof body.applying === "number" ? body.applying : applyN + 1);
      note(`🤖 Sent to «${applyChat || "the chat"}»: it is applying your comments`);
      sentHere = true;
      refresh(); // the round's state (server.py apply_rounds) for the button's title and the card
    } catch (err) {
      if (epoch !== version || where !== path()) return;
      if (queue && err instanceof TypeError && waking) {
        queue(where);
        note("✎ Apply comments waits for the connection; it is sent once your marks reach the Pi");
        return;
      }
      console.error("[redo] waking the chat failed", err);
      window.__pdfApplyLock?.off("not-woken");
      applyWarn(err);
      if (deck) note("⚠ Not woken. " + (err.message || err));
    }
  }
  redoBtn.addEventListener("click", redo);

  // Done saves a note. Only an explicit Apply press sends a round to the chat.
  const commentDialog = document.getElementById("commentManagerDialog");
  const doneBtn = document.getElementById("commentManagerSaveButton");
  const label = doneBtn?.querySelector("span");
  if (label) label.textContent = "Done";
  const applyHere = document.createElement("button");
  applyHere.id = "commentManagerApplyButton";
  applyHere.type = "button";
  applyHere.className = "secondaryButton";
  applyHere.tabIndex = 0;
  applyHere.textContent = "Apply";
  applyHere.title = "Save this comment, then have the chat apply all your comments now (as ✎ Apply comments)";
  doneBtn?.before(applyHere);
  applyHere.addEventListener("click", () => {
    window.__clientLog?.("redo-from-comment", {});
    doneBtn.click();
    redo();
  });
  if (commentDialog) new MutationObserver(() => {
    if (!commentDialog.open) return;
    applyHere.hidden = redoBtn.hidden || !path();
  }).observe(commentDialog, { attributes: true, attributeFilter: ["open"] });

  function reset() {
    version++;
    pressing = null;
    again = sentHere = false;
    applyChat = applyHref = "";
    applyRounds = [];
    delete redoBtn.dataset.state;
    redoBtn.hidden = applyHere.hidden = true;
    applyShow(0);
  }

  return {
    get pressing() { return Boolean(pressing); },
    show: () => refresh(undefined, true),
    synced: () => refresh(applyN + 1),
    done: applyDone, reset, paintWhere,
  };
}
