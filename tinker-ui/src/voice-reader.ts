// FORK 2026-12-01 (need: read an answer aloud from a selected word, as the PDF reader does). Select words in an answer, press ▶: the voice reads
// from the first selected word to the end of the answer, one paragraph at a time. The paragraph being read is
// painted yellow and kept in view. While it reads, the topbar toolbox shows ⏮ ⏸ ⏭ ⏹: ⏮/⏭ jump to the
// previous/next paragraph, ⏸ stops the voice and keeps the place (it turns into ▶, which goes on from the
// start of that paragraph), ⏹ stops, clears the highlight and hides the buttons. While the purple lines
// of a chat are read (voice-in-browser.ts), the same toolbox shows ⏹ alone.

import {
  getVoiceRate,
  lastVoicePath,
  pauseVoiceNow,
  prepareInBrowser,
  resumeVoiceNow,
  setVoiceRate,
  speakableText,
  speakText,
  stopVoiceNow,
} from "./voice-in-browser.js";
import { voiceHeap } from "./voice-log.js";

/** A block an answer is read by: paragraphs, list items, titles, quotes, table cells. */
const BLOCK = "p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, dd, dt";
/** Never read: code, tool rows, collapsed details, buttons. */
const SKIP = "pre, code, details, button, .tool-row, .tool-call, .msg-tools, script, style";

/** The answer's readable blocks in reading order: the innermost of each nest, skipping code and tools. */
export function readingBlocks(answer: Element): HTMLElement[] {
  return [...answer.querySelectorAll<HTMLElement>(BLOCK)].filter(
    (el) =>
      !el.closest(SKIP) &&
      !el.querySelector(BLOCK) &&
      speakableText(el.textContent ?? "").length > 0,
  );
}

/** The assistant answer that holds a node, or null (a prompt, a thinking row, outside the chat). */
export function answerOf(node: Node | null): HTMLElement | null {
  const el = node instanceof Element ? node : (node?.parentElement ?? null);
  // FORK 2026-12-01 (the architect: no ▶ on selected text in the book tab): an answer pinned in the dock and a job's
  // report row (round results, Apply comments) are read too, not only the chat's own answers.
  const pinned = el?.closest<HTMLElement>("#pin-dock .pd-body");
  if (pinned) return pinned;
  const msg = el?.closest<HTMLElement>(".msg.assistant, .msg.msg-agent");
  return msg && !msg.classList.contains("msg-thinking") ? msg : null;
}

/**
 * Where a selection starts reading: the answer's blocks, the index of the block holding the selection's
 * start, and that block's words from the first selected word on. Null when the selection is not in an answer.
 */
export function readingStart(
  range: Range,
): { blocks: HTMLElement[]; index: number; firstText: string } | null {
  const answer = answerOf(range.startContainer);
  if (!answer) return null;
  const blocks = readingBlocks(answer);
  let index = blocks.findIndex((b) => b.contains(range.startContainer));
  if (index < 0) {
    // The selection starts between blocks (a heading's margin, a bare text node): the first block after it.
    index = blocks.findIndex(
      (b) =>
        range.startContainer.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ||
        b.contains(range.startContainer),
    );
    if (index < 0) return null;
    return { blocks, index, firstText: blocks[index].textContent ?? "" };
  }
  const rest = document.createRange();
  rest.setStart(range.startContainer, range.startOffset);
  rest.setEnd(blocks[index], blocks[index].childNodes.length);
  // A selection that starts mid-word reads from that word's start.
  const head = document.createRange();
  head.setStart(blocks[index], 0);
  head.setEnd(range.startContainer, range.startOffset);
  const before = head.toString();
  const cut = before.match(/[\p{L}\p{N}'’-]+$/u)?.[0] ?? "";
  return { blocks, index, firstText: cut + rest.toString() };
}

type Mode = "queue" | "reader" | null;

let keyHandler: ((ev: KeyboardEvent) => void) | null = null;
let keysWired = false;

/** FORK 2026-12-01 (no ▶ in the book tab, cause unseen): the last selection's decision, kept for the snapshot. */
export type SelDecision = { at: string; shown: boolean; reason: string; where: string };

const READING = "voice-reading-para";

export function initVoiceReader(opts: {
  /** The chat's message list (selections outside it are ignored). */
  messages: () => HTMLElement | null;
  /** The reader takes the voice: the purple line on the air stops and waits (voice-in-browser holdVoiceQueue). */
  stopQueue: () => void;
  /** ⏹ on a spoken line: it and the chat's other waiting lines are dropped (voice-in-browser stopVoiceQueue). */
  dropQueue: () => void;
  /**
   * Bring a paragraph into view through the chat's viewport model (app.ts voiceFocus). "start": play was pressed
   * on a selection; "jump": previous, next, or play after a pause; "advance": the reading went on by itself.
   * This module never scrolls: a scroll of its own was read as the owner's gesture and fought the stream.
   */
  focus?: (target: Element, mode: "start" | "jump" | "advance") => void;
  /** The reading ended or was stopped: the view is no longer held. */
  released?: () => void;
  /** The key of the chat row that holds a node, and the row for a key (chat-render.ts): a redraw is survived by it. */
  rowKey?: (node: Element) => string | null;
  rowByKey?: (key: string) => Element | null;
  /** The chat on screen (FORK 2026-12-01: a reading belongs to the chat it started in). */
  session?: () => string;
}): {
  /** The open chat changed: leaving the reading's chat pauses it; coming back reads on from that paragraph. */
  tabChanged: () => void;
  /** The purple-line queue started (a line) or ended (null): show or hide its ⏹. */
  queueLine: (reading: boolean) => void;
  /** True while a selection is being read: the queue waits. */
  active: () => boolean;
  /** The paragraph being read now, when it is on the page. */
  current: () => HTMLElement | null;
  /** The chat was redrawn: a paragraph whose node was replaced is found again and highlighted again. */
  repainted: () => void;
  /** The last selection's ▶ decision, for the page snapshot (why no ▶ appeared). */
  selState: () => SelDecision | null;
  /** The last ⏸/▶/⏹ or yellow ▶ press and what it reached, for the page snapshot. */
  pressState: () => { at: string; button: string; effect: string } | null;
} {
  const ctl = document.getElementById("tb-voice-ctl");
  const prevBtn = document.getElementById("vc-prev");
  const playBtn = document.getElementById("vc-play");
  const nextBtn = document.getElementById("vc-next");
  const stopBtn = document.getElementById("vc-stop");
  const selBtn = document.createElement("button");
  selBtn.id = "sel-read";
  selBtn.type = "button";
  selBtn.textContent = "▶";
  selBtn.title = "Read aloud from here";
  selBtn.setAttribute("aria-label", "Read aloud from here");
  selBtn.hidden = true;
  document.body.appendChild(selBtn);

  let mode: Mode = null;
  let blocks: HTMLElement[] = [];
  let index = 0;
  let firstText = ""; // the first block's words from the selected word on
  let firstIndex = -1;
  let playing = false;
  let gen = 0;
  let answerKey: string | null = null; // the chat row of the answer being read
  let answerNth = 0; // which answer of that row
  let owner = ""; // the chat the reading belongs to
  let resumeOnReturn = false; // it was playing when he left that chat
  let held = false; // the reading's sound is held in place (play goes on from there)
  let queueHeld = false; // the purple line on the air is held
  let otherLine = false; // a reading waits on its own chat while this chat's purple line speaks
  /** On the chat the reading belongs to (always true without a session callback). */
  const home = () => !opts.session || opts.session() === owner;
  const ANSWER = ".msg.assistant:not(.msg-thinking)";
  const words = (b: Element | undefined) => speakableText(b?.textContent ?? "").slice(0, 80);
  const remember = (answer: Element) => {
    answerKey = opts.rowKey?.(answer) ?? null;
    const row = answerKey ? opts.rowByKey?.(answerKey) : null;
    answerNth = row ? Math.max(0, [...row.querySelectorAll(ANSWER)].indexOf(answer)) : 0;
  };
  /** At least partly inside the chat pane: he is still looking at it. */
  const onScreen = (b: Element | undefined): boolean => {
    const pane = opts.messages()?.getBoundingClientRect();
    if (!b || !pane || !b.isConnected) return false;
    const r = b.getBoundingClientRect();
    return r.bottom > pane.top && r.top < pane.bottom;
  };

  const paint = () => {
    if (!ctl) return;
    // FORK 2026-12-01 (the architect: the play controls belong to each tab): a reading's buttons show on its own chat only.
    ctl.hidden = mode === null || (mode === "reader" && !home() && !otherLine);
    const reader = mode === "reader" && home();
    for (const b of [prevBtn, nextBtn]) if (b) b.hidden = !reader;
    // A purple line can be paused too (2026-12-01): ⏸/▶ shows with its ⏹.
    if (playBtn) playBtn.hidden = !(reader || mode === "queue" || otherLine);
    const on = reader ? playing : !queueHeld;
    if (playBtn) {
      playBtn.textContent = on ? "⏸" : "▶";
      playBtn.dataset.hint = on ? "Pause" : "Play";
    }
  };
  const mark = (how: "start" | "jump" | "advance" | "none" = "none") => {
    document.querySelectorAll(`.${READING}`).forEach((el) => el.classList.remove(READING));
    const b = mode === "reader" && home() ? blocks[index] : null;
    if (b) {
      b.classList.add(READING);
      if (how !== "none") opts.focus?.(b, how);
    }
  };
  /**
   * A redraw replaced the paragraph's node (its answer is still streaming, or its turn ended and the transcript
   * row took the live row's place). Find the answer by its row, else the paragraph by its words.
   */
  const repainted = () => {
    if (mode !== "reader" || !home() || blocks[index]?.isConnected) return;
    const sig = words(blocks[index]);
    const root = opts.messages();
    const row = answerKey ? opts.rowByKey?.(answerKey) : null;
    const answer = row
      ? row.matches(ANSWER)
        ? row
        : row.querySelectorAll(ANSWER)[answerNth]
      : null;
    let next = answer ? readingBlocks(answer) : [];
    if (!next[index] && root && sig.length >= 12) {
      const hit = [...root.querySelectorAll<HTMLElement>(BLOCK)].find((b) => {
        const w = words(b);
        return !b.closest(SKIP) && answerOf(b) !== null && (w.startsWith(sig) || sig.startsWith(w));
      });
      const found = hit ? answerOf(hit) : null;
      if (hit && found) {
        next = readingBlocks(found);
        const at = next.indexOf(hit);
        if (at >= 0) {
          firstIndex += at - index;
          index = at;
          remember(found);
        }
      }
    }
    if (next[index]) {
      blocks = next;
      mark();
    }
  };
  const textAt = (i: number) => (i === firstIndex ? firstText : (blocks[i]?.textContent ?? ""));

  /** Read from block `index` to the end of the answer, unless stopped, paused or moved. */
  const run = async (entry: "start" | "jump" = "jump") => {
    const my = ++gen;
    playing = true;
    paint();
    let how: "start" | "jump" | "advance" | "none" = entry;
    // FORK 2026-12-13 (the reader stopped mid-reading; a V8 OOM 9 s after ▶): a heap line at ▶ and every 10th
    // paragraph, so a climb toward the limit shows in tinker-prod-ui's journal.
    let said10 = 0;
    const heapLine = (why: string) =>
      voiceHeap(
        lastVoicePath()?.via ?? "none",
        speakableText(textAt(index)).length,
        `${why} para=${index + 1}/${blocks.length}`,
      );
    heapLine(entry);
    while (my === gen && index < blocks.length) {
      if (said10 > 0 && said10 % 10 === 0) heapLine("every10");
      mark(how);
      prepareInBrowser(speakableText(textAt(index + 1))); // the next paragraph is made while this one plays
      const said = await speakText(textAt(index), () => my === gen);
      if (my !== gen) return;
      if (said === false) {
        // FORK 2026-12-07: this paragraph had no voice; stay on it with ▶ shown instead of running on in silence.
        pause();
        return;
      }
      // The next paragraph is brought into view only while he is still looking at this one.
      how = onScreen(blocks[index]) ? "advance" : "none";
      index++;
      said10++;
    }
    if (my === gen) stop();
  };
  const stop = () => {
    gen++;
    stopVoiceNow();
    playing = false;
    held = false;
    resumeOnReturn = false;
    mode = null;
    blocks = [];
    firstIndex = -1;
    mark();
    opts.released?.();
    getSelection()?.removeAllRanges();
    paint();
  };
  /** Stop the voice and keep only the paragraph: play reads it again from its start. */
  const pause = () => {
    gen++;
    stopVoiceNow();
    held = false;
    playing = false;
    paint();
  };
  /**
   * FORK 2026-12-01 (the architect: play goes on exactly where it stopped, a word or two back). Hold the sound in place;
   * while the voice is still being made there is nothing to hold, so the paragraph is stopped instead.
   */
  const hold = () => {
    if (!pauseVoiceNow()) return pause();
    held = true;
    playing = false;
    paint();
  };
  const play = () => {
    if (held && resumeVoiceNow()) {
      held = false;
      playing = true;
      paint();
      return;
    }
    held = false;
    void run("jump");
  };
  /** The purple line: space or ⏸ holds it, space or ▶ goes on. */
  const toggleQueue = () => {
    if (queueHeld) {
      queueHeld = !resumeVoiceNow();
    } else {
      queueHeld = pauseVoiceNow();
    }
    paint();
  };
  const jump = (dir: 1 | -1) => {
    if (mode !== "reader") return;
    const to = Math.min(blocks.length - 1, Math.max(0, index + dir));
    gen++;
    stopVoiceNow();
    if (held) {
      held = false;
      playing = true; // a jump while held reads the new paragraph
    }
    index = to;
    if (playing) void run("jump");
    else mark("jump");
  };
  const start = (range: Range) => {
    const at = readingStart(range);
    if (!at) return;
    opts.stopQueue(); // he chose what to hear: the purple lines wait
    stopVoiceNow();
    owner = opts.session?.() ?? "";
    resumeOnReturn = false;
    blocks = at.blocks;
    index = at.index;
    firstIndex = at.index;
    firstText = at.firstText;
    mode = "reader";
    const answer = answerOf(at.blocks[at.index]);
    if (answer) remember(answer);
    getSelection()?.removeAllRanges();
    void run("start");
  };

  // FORK 2026-12-07 (a press that did nothing, cause unseen): the last ⏸/▶/⏹ press and what it reached,
  // for the page snapshot.
  let lastPress: { at: string; button: string; effect: string } | null = null;
  function press(button: string, effect: string) {
    lastPress = { at: new Date().toISOString(), button, effect };
  }

  // The ▶ under a selection in an answer.
  let lastRange: Range | null = null;
  let selTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSel: SelDecision | null = null;
  const note = (range: Range | null, shown: boolean, reason: string) => {
    if (!range) return; // a collapsed selection (a click) is no decision
    const n = range.startContainer;
    const el = n instanceof Element ? n : n.parentElement;
    const host = el?.closest("[class]");
    const cls = (host?.getAttribute("class") ?? "").trim().replace(/\s+/g, ".");
    lastSel = {
      at: new Date().toISOString(),
      shown,
      reason,
      where: `${host?.tagName.toLowerCase() ?? "?"}.${cls}`.slice(0, 120),
    };
  };
  const placeSelBtn = () => {
    const sel = getSelection();
    const range = sel && !sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0) : null;
    const root = opts.messages();
    const inDock =
      document.getElementById("pin-dock")?.contains(range?.startContainer ?? null) ?? false;
    if (
      !range ||
      !(root?.contains(range.startContainer) || inDock) ||
      !answerOf(range.startContainer)
    ) {
      const inside = !!range && (root?.contains(range.startContainer) || inDock);
      note(range, false, inside ? "not an answer" : "outside the chat");
      selBtn.hidden = true;
      return;
    }
    note(range, true, "shown");
    lastRange = range.cloneRange();
    const r = range.getBoundingClientRect();
    // Below the selection: the phone's own copy menu sits above it.
    const top = Math.min(window.innerHeight - 48, r.bottom + 8);
    const left = Math.min(window.innerWidth - 48, Math.max(8, r.left + r.width / 2 - 20));
    selBtn.style.top = `${top}px`;
    selBtn.style.left = `${left}px`;
    selBtn.hidden = false;
  };
  document.addEventListener("selectionchange", () => {
    if (selTimer) clearTimeout(selTimer);
    selTimer = setTimeout(placeSelBtn, 200);
  });
  // pointerdown keeps the selection alive on a desktop click; click starts the reading.
  selBtn.addEventListener("pointerdown", (e) => e.preventDefault());
  selBtn.addEventListener("click", () => {
    selBtn.hidden = true;
    press("selection", lastRange ? "reading starts" : "no selection kept");
    if (lastRange) start(lastRange);
    lastRange = null;
  });
  document.getElementById("messages")?.addEventListener(
    "scroll",
    () => {
      if (!selBtn.hidden) placeSelBtn();
    },
    { passive: true },
  );

  prevBtn?.addEventListener("click", () => jump(-1));
  nextBtn?.addEventListener("click", () => jump(1));
  playBtn?.addEventListener("click", () => {
    if (mode === "queue" || otherLine) {
      toggleQueue();
      return press("play", `line ${queueHeld ? "held" : "playing"}`);
    }
    if (mode !== "reader") return press("play", "no reading");
    if (playing) hold();
    else play();
    press("play", `reading ${playing ? "playing" : held ? "held" : "paused"}`);
  });
  stopBtn?.addEventListener("click", () => {
    press("stop", mode === "queue" ? "line" : mode === "reader" ? "reading" : "nothing");
    if (mode === "queue") {
      opts.dropQueue();
      mode = null;
      getSelection()?.removeAllRanges();
      paint();
      return;
    }
    if (mode === "reader" && !home()) {
      opts.dropQueue(); // this chat's spoken line; the reading paused on its own chat stays
      otherLine = false;
      queueHeld = false;
      paint();
      return;
    }
    stop();
  });

  // FORK 2026-12-01 (the architect): keys while the voice reads. Space pauses or plays, ↑/↓ go to the previous/next
  // paragraph, ←/→ make the voice slower/faster (also on a purple line). Never while he types in a box.
  let rateEl: HTMLElement | null = null;
  let rateTimer: ReturnType<typeof setTimeout> | null = null;
  const showRate = (r: number) => {
    if (!ctl) return;
    if (!rateEl) {
      rateEl = document.createElement("span");
      rateEl.id = "vc-rate";
      rateEl.className = "voice-rate";
      rateEl.style.cssText = "font-size:12px;margin-right:4px;opacity:.85;align-self:center";
      ctl.prepend(rateEl);
    }
    rateEl.textContent = `${r.toFixed(1)}×`;
    rateEl.hidden = false;
    if (rateTimer) clearTimeout(rateTimer);
    rateTimer = setTimeout(() => {
      if (rateEl) rateEl.hidden = true;
    }, 1500);
  };
  keyHandler = (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.defaultPrevented) return;
    const t = ev.target as HTMLElement | null;
    if (t?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true']"))
      return;
    const reading = mode === "reader" && home();
    const speaking = reading || ((mode === "queue" || otherLine) && !(ctl?.hidden ?? true));
    if (!speaking) return;
    let used = true;
    const space = ev.key === " " || ev.code === "Space";
    // A purple line: space pauses and goes on; it always plays at normal speed (the architect, 2026-12-01).
    if (!reading) {
      if (space) toggleQueue();
      else used = false;
    } else if (ev.key === "ArrowRight") showRate(setVoiceRate(getVoiceRate() + 0.1));
    else if (ev.key === "ArrowLeft") showRate(setVoiceRate(getVoiceRate() - 0.1));
    else if (ev.key === "ArrowDown") jump(1);
    else if (ev.key === "ArrowUp") jump(-1);
    else if (space) {
      if (playing) hold();
      else play();
    } else used = false;
    if (used) ev.preventDefault();
  };
  if (!keysWired) {
    keysWired = true; // one listener for the page; it serves the reader made last
    document.addEventListener("keydown", (ev) => keyHandler?.(ev));
  }

  const tabChanged = () => {
    if (mode !== "reader") return;
    if (!home()) {
      // He left the chat being read: the voice stops at once, the place is kept.
      if (playing) {
        pause();
        resumeOnReturn = true;
      } else if (held) {
        pause(); // a held sound would be taken by the other chat's voice: it stays paused at its paragraph
      }
      mark();
      paint();
      return;
    }
    otherLine = false;
    repainted();
    mark();
    paint();
    if (resumeOnReturn) {
      resumeOnReturn = false;
      void run("jump"); // from the start of the paragraph he left
    }
  };

  return {
    tabChanged,
    queueLine: (reading) => {
      if (mode === "reader" && home()) return;
      // A reading paused on another chat gives the toolbox to this chat's spoken line, and gets it back on return.
      if (mode === "reader") {
        otherLine = reading;
        queueHeld = false;
        paint();
        return;
      }
      mode = reading ? "queue" : null;
      queueHeld = false;
      paint();
    },
    active: () => mode === "reader" && home(),
    current: () =>
      mode === "reader" && home() && blocks[index]?.isConnected ? blocks[index] : null,
    repainted,
    selState: () => lastSel,
    pressState: () => lastPress,
  };
}
