// FORK 2026-12-22 (owner 12:14): the helper rows and their stops filled half the chat's bottom; the Workers rail takes
// over what they did, so the same thing never shows twice.
//
// The helper rows under the thinking indicator (longjob-rows.ts: child runs, long jobs, background tasks) are the
// "strip". Where the Workers rail holds the viewed chat's helpers (its card, or the loose group of the mega-chat), the
// strip is not drawn at all: one place, not two. Where the rail exists but is not on screen (closed, too narrow, the
// phone drawer), one closed line stands in and opens the rail. Where there is no rail (an ordinary chat), the strip
// folds into one closed line above the input that opens on a tap and keeps his choice.
//
// The chat's own thinking row (its turn, with its Stop) and a compaction row are not helpers: they always show.
//
// Pure: no DOM, no storage. app.ts gives the facts and binds the click ([data-helper-strip]).

/** rail: helpers are in the rail on screen, draw none. open-rail: one line that opens the rail. fold: one line that folds. */
export type HelperStripMode = "rail" | "open-rail" | "fold";

export function helperStripMode(i: {
  /** The Workers rail is on for this page (area switch on). */
  railOn: boolean;
  /** The rail is on screen now (its column, or opened over the chat, or the phone drawer open). */
  railShown: boolean;
  /** The viewed chat belongs to the rail's area, so its helpers are drawn there. */
  chatInRail: boolean;
}): HelperStripMode {
  if (!i.railOn || !i.chatInRail) {
    return "fold";
  }
  return i.railShown ? "rail" : "open-rail";
}

/** "6 running", "6 running · 1 failed", "1 done": the closed line's words. "" when there is nothing. */
export function helperStripWords(n: { running: number; done: number; failed: number }): string {
  const parts: string[] = [];
  if (n.running > 0) parts.push(`${n.running} running`);
  if (n.failed > 0) parts.push(`${n.failed} failed`);
  if (n.done > 0) parts.push(`${n.done} done`);
  return parts.join(" · ");
}

/**
 * The one closed line. mode open-rail: a tap opens the Workers rail (or the phone drawer). mode fold: a tap opens or
 * closes the helper rows here (open says which). "" when the words are empty.
 */
export function helperStripLineHtml(
  words: string,
  mode: "open-rail" | "fold",
  open: boolean,
  esc: (s: string) => string,
): string {
  if (!words) {
    return "";
  }
  const helpers = `Helpers: ${words}`;
  const hint =
    mode === "open-rail"
      ? "Open Workers: each helper shows inside its worker, with its own stop."
      : open
        ? "Hide the helpers"
        : "Show each helper, with its own stop";
  const caret = mode === "open-rail" ? "›" : open ? "▾" : "▸";
  return (
    `<button type="button" class="helper-strip" data-helper-strip="${mode}" aria-expanded="${mode === "fold" && open ? "true" : "false"}" data-hint="${esc(hint)}">` +
    `<span class="helper-strip-caret" aria-hidden="true">${caret}</span> 🧩 ${esc(helpers)}` +
    (mode === "open-rail" ? ` <span class="helper-strip-go">in Workers</span>` : "") +
    `</button>`
  );
}
