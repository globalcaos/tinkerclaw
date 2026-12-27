// A change of the look in one step (2026-12-22, "Whose look"): whatever the change moves, the reader keeps their place.
// - The box: the same textarea node, so its text stays the reader's; its selection and its focus.
// - The chat: the follow-the-end state, or else the block at the pane's middle and where on it the middle fell
//   (chat-viewport.ts middleFraction / scrollTopForMiddle), never a raw scrollTop: new columns re-wrap every row.
// - The side lists: their own scroll.
// The View Transition is decoration only: without it, or under prefers-reduced-motion, the same change happens at once.
import { middleFraction, scrollTopForMiddle } from "./chat-viewport.js";

/** Within this many px of the end the chat is following it. */
const FOLLOW_SLACK_PX = 4;
/** How long the columns slide without View Transitions (styles/look.css body.look-morphing). */
const MORPH_MS = 250;
/** The lists whose scroll a change of the look keeps. */
const SIDE_LISTS = [".sidebar", "#projects-list", ".right-panels", "#models-panel"];

type BoxPlace = {
  node: HTMLTextAreaElement;
  value: string;
  start: number;
  end: number;
  direction: "forward" | "backward" | "none";
  focused: boolean;
};
type ChatPlace =
  | { pane: HTMLElement; follow: true }
  | { pane: HTMLElement; follow: false; node: Element; fraction: number }
  | null;

function boxPlace(doc: Document): BoxPlace | null {
  const node = doc.getElementById("chat-textarea") as HTMLTextAreaElement | null;
  if (!node) {
    return null;
  }
  return {
    node,
    value: node.value,
    start: node.selectionStart ?? node.value.length,
    end: node.selectionEnd ?? node.value.length,
    direction: (node.selectionDirection as BoxPlace["direction"]) ?? "none",
    focused: doc.activeElement === node,
  };
}

/** The block of the chat at the pane's middle: the deepest child of a row that holds the middle, else the row. */
function chatPlace(doc: Document): ChatPlace {
  const pane = doc.getElementById("messages");
  if (!pane || pane.clientHeight <= 0) {
    return null;
  }
  if (pane.scrollHeight - pane.scrollTop - pane.clientHeight <= FOLLOW_SLACK_PX) {
    return { pane, follow: true };
  }
  const box = pane.getBoundingClientRect();
  const mid = box.top + pane.clientHeight / 2;
  for (const row of Array.from(pane.children)) {
    const r = row.getBoundingClientRect();
    if (r.height > 0 && r.top <= mid && r.bottom > mid) {
      return {
        pane,
        follow: false,
        node: row,
        fraction: middleFraction({
          paneTop: box.top,
          paneHeight: pane.clientHeight,
          nodeTop: r.top,
          nodeHeight: r.height,
        }),
      };
    }
  }
  return null;
}

/**
 * Reads where the reader is; the function it returns puts them back there, and may be called more than once.
 * - The box's text is never written: the look never replaces the textarea, so only the reader (typing, dictation, a
 *   send that clears it) changes it, and writing the old text back would undo that.
 * - A later call leaves a scroll alone when it moved since the call before wrote it: the reader scrolled.
 */
export function capturePlace(doc: Document = document): () => void {
  const box = boxPlace(doc);
  const chat = chatPlace(doc);
  const lists = SIDE_LISTS.flatMap((sel) => {
    const el = doc.querySelector<HTMLElement>(sel);
    return el && el.scrollTop > 0 ? [{ el, top: el.scrollTop, wrote: null as number | null }] : [];
  });
  /** The chat's scrollTop as the last call left it; null before the first call. */
  let chatWrote: number | null = null;
  return () => {
    if (box?.node.isConnected) {
      // Only a box the reader was typing in gets its focus and selection back: setting a selection on another one can
      // raise a phone's keyboard, and its selection is still there anyway (the node is never replaced). A box whose text
      // changed since keeps the caret where that change left it.
      if (box.focused && box.node.value === box.value) {
        if (doc.activeElement !== box.node) {
          box.node.focus({ preventScroll: true });
        }
        try {
          box.node.setSelectionRange(box.start, box.end, box.direction);
        } catch {
          // A box that is not shown: the selection waits for the next focus.
        }
      }
    }
    if (chat?.pane.isConnected && (chatWrote === null || chat.pane.scrollTop === chatWrote)) {
      if (chat.follow) {
        chat.pane.scrollTop = chat.pane.scrollHeight;
      } else if (chat.node.isConnected) {
        const r = chat.node.getBoundingClientRect();
        if (r.height > 0) {
          chat.pane.scrollTop = scrollTopForMiddle({
            scrollTop: chat.pane.scrollTop,
            paneTop: chat.pane.getBoundingClientRect().top,
            paneHeight: chat.pane.clientHeight,
            nodeTop: r.top,
            nodeHeight: r.height,
            fraction: chat.fraction,
          });
        }
      }
      // Read back: the browser may have clamped what was written.
      chatWrote = chat.pane.scrollTop;
    }
    for (const list of lists) {
      if (list.el.isConnected && (list.wrote === null || list.el.scrollTop === list.wrote)) {
        list.el.scrollTop = list.top;
        list.wrote = list.el.scrollTop;
      }
    }
  };
}

const reducedMotion = (win: Window) =>
  typeof win.matchMedia === "function" &&
  win.matchMedia("(prefers-reduced-motion: reduce)").matches;

type WithTransition = Document & {
  startViewTransition?: (run: () => void) => { finished: Promise<void> };
};

/**
 * Runs `apply` (the whole change of the look) and keeps the reader's place through it. With `animate` and a browser
 * that has View Transitions, the change is cross-faded; `apply` then runs a moment later, inside the transition.
 */
export function morph(apply: () => void, opts: { animate?: boolean; doc?: Document } = {}): void {
  const doc = opts.doc ?? document;
  const win = doc.defaultView ?? window;
  const restore = capturePlace(doc);
  const run = () => {
    apply();
    restore();
  };
  const start = (doc as WithTransition).startViewTransition;
  if (opts.animate && typeof start === "function" && !reducedMotion(win)) {
    try {
      void start.call(doc, run).finished.then(restore, restore);
      return;
    } catch (err) {
      console.error("[look] the transition could not start; the look changes at once", err);
    }
  }
  if (opts.animate && !reducedMotion(win)) {
    // No View Transitions here: styles/look.css slides the columns while this class is on.
    doc.body.classList.add("look-morphing");
    win.setTimeout(() => doc.body.classList.remove("look-morphing"), MORPH_MS + 50);
  }
  run();
  // The new columns lay out on the next frame: put the place back once more there.
  if (typeof win.requestAnimationFrame === "function") {
    win.requestAnimationFrame(restore);
  }
}
