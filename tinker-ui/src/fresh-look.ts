/**
 * FORK 2026-12-26 — a page he has only just looked at may swap to a new build at once.
 *
 * Measured on 26 Dec at 07:49: the phone app started from its kept offline copy (a build of
 * 25 Dec 11:22, the last one the app had loaded), learnt within a second that a newer build was
 * served, and still showed the old page for 19.6 s, because the reload waited for the gateway to
 * answer history and then for the composer to be quiet. He read and typed on that old page.
 *
 * A page that was shown a moment ago and that he has not touched holds nothing to lose: no text
 * typed in this look (drafts are saved on every keystroke anyway), no place scrolled to. So within
 * FRESH_LOOK_MS of being shown, and before his first touch, key or scroll, a new build reloads
 * straight away. After that the normal deferral rules apply unchanged.
 */
export const FRESH_LOOK_MS = 10_000;

export type LookState = { shownAt: number; touched: boolean };

export function isFreshLook(look: LookState, now: number): boolean {
  return !look.touched && now - look.shownAt >= 0 && now - look.shownAt < FRESH_LOOK_MS;
}

/** Starts the look at page load, starts it again when the page comes back into view, ends it on
 *  his first touch, key or scroll, or when focus moves into a frame (a card, the PDF reader: their
 *  events do not reach this window, but the move of focus does, as a window blur). */
export function trackLook(win: Window, doc: Document, now: () => number = Date.now): LookState {
  const look: LookState = { shownAt: now(), touched: false };
  doc.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "visible") {
      look.shownAt = now();
      look.touched = false;
    }
  });
  const touch = () => {
    look.touched = true;
  };
  for (const type of [
    "pointerdown",
    "keydown",
    "wheel",
    "touchmove",
    "input",
    "blur",
    "paste",
    "drop",
  ]) {
    win.addEventListener(type, touch, { capture: true, passive: true });
  }
  return look;
}

/** sessionStorage key: the build a fresh-look swap last left, and when. */
export const FRESH_SWAP_KEY = "tinker.freshSwap";
const FRESH_SWAP_ONCE_MS = 60_000;

/**
 * One fresh-look swap away from a build per minute. If the door is still slow, the reload can land
 * on the same kept copy again (the service worker serves it after 4 s without an answer); a second
 * swap would only repeat that, so the normal deferral rules take over instead of a reload loop.
 * Records the attempt when it allows one.
 */
export function mayFreshSwap(
  store: Pick<Storage, "getItem" | "setItem">,
  ownBundle: string | null,
  now: number,
): boolean {
  try {
    const last = JSON.parse(store.getItem(FRESH_SWAP_KEY) || "null") as {
      from?: string | null;
      at?: number;
    } | null;
    if (
      last &&
      last.from === ownBundle &&
      typeof last.at === "number" &&
      now - last.at < FRESH_SWAP_ONCE_MS
    ) {
      return false;
    }
    store.setItem(FRESH_SWAP_KEY, JSON.stringify({ from: ownBundle, at: now }));
  } catch {
    // storage blocked: no record, so no fresh swap (the normal rules still reload the page)
    return false;
  }
  return true;
}
