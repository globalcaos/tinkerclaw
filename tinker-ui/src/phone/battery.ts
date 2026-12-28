// 2026-11-29 — battery fixes for the Tinker page inside the Jarvis app (audit lane D). The pure rules
// live here so they are unit-tested; app.ts only wires them. Each one changes behaviour in the app
// only: in a plain browser every rule answers "as before".

/** The page runs inside the Jarvis Android app: its bridge exposes `isApp`. Same test as app.ts `inPhoneApp`. */
export function isJarvisApp(win: unknown): boolean {
  return (
    typeof (win as { JarvisNative?: { isApp?: unknown } } | null)?.JarvisNative?.isApp ===
    "function"
  );
}

/** localStorage key that turns the chat's debug mirror back on inside the app. */
export const DEBUG_SNAPSHOT_KEY = "tinker.debugSnapshot";

/**
 * D5: may the page upload its debug copy of the chat (`debug.dumpUiSnapshot`)? Always in a browser.
 * In the app only when `localStorage["tinker.debugSnapshot"] === "1"`: each upload was the whole chat.
 */
export function uiSnapshotAllowed(inApp: boolean, flag: string | null): boolean {
  return !inApp || flag === "1";
}

type ClassTest = { contains(name: string): boolean };

/**
 * D3: is the right drawer (sessions and models panels) off screen? Only in the app, in phone mode,
 * while the drawer is neither open nor being dragged open (body classes set by phone-mode.ts).
 * Anywhere else the panels are on screen, so this is false.
 */
export function rightDrawerHidden(inApp: boolean, body: ClassTest): boolean {
  return (
    inApp &&
    body.contains("phone") &&
    !body.contains("phone-right-open") &&
    !body.contains("phone-right-drag")
  );
}

// Kept here, not in app.ts, so a paint during app.ts's own module evaluation cannot hit a `let`
// that is not initialised yet.
let drawerPanelsStale = false;

/** D3: skip this drawer-panel paint? A skip is remembered, so the drawer repaints once when it opens. */
export function skipDrawerPanelPaint(inApp: boolean, body: ClassTest): boolean {
  const skip = rightDrawerHidden(inApp, body);
  if (skip) {
    drawerPanelsStale = true;
  }
  return skip;
}

/** D3: did a paint get skipped since the last call? Clears the mark. */
export function takeDrawerPanelsStale(): boolean {
  const stale = drawerPanelsStale;
  drawerPanelsStale = false;
  return stale;
}

/**
 * D8 (2026-12-27): are the bottom strip's panels off screen? The context timeline, the context treemap and the
 * response map sit in `.context-timeline` and `.bottom-right-panel`, which phone.css hides outright under body.phone:
 * no drawer or rim tab opens them. Only in the app, as the rules above; anywhere else this is false.
 */
export function bottomStripHidden(inApp: boolean, body: ClassTest): boolean {
  return inApp && body.contains("phone");
}

let bottomStripStale = false;

/** D8: skip this bottom-strip read? A skip is remembered, so the strip reads once when it comes on screen. */
export function skipBottomStripRead(inApp: boolean, body: ClassTest): boolean {
  const skip = bottomStripHidden(inApp, body);
  if (skip) {
    bottomStripStale = true;
  }
  return skip;
}

/** D8: was a bottom-strip read skipped since the last call? Clears the mark. */
export function takeBottomStripStale(): boolean {
  const stale = bottomStripStale;
  bottomStripStale = false;
  return stale;
}

/** D2: in the app an idle poll runs on every 5th tick only (a 4 s tick → 20 s, a 5 s tick → 25 s). */
export const APP_IDLE_POLL_EVERY = 5;

/**
 * D2: does this tick of a fast poll run? In a browser, always. In the app, while something it shows
 * is running (`busy`), or on every `every`-th tick.
 */
export function appPollTickDue(
  inApp: boolean,
  busy: boolean,
  tick: number,
  every = APP_IDLE_POLL_EVERY,
): boolean {
  return !inApp || busy || tick % every === 0;
}

/** D7: in the app a streamed answer is redrawn at most this often. */
export const STREAM_RENDER_MS = 120;

/**
 * D7: how long to wait before drawing a streamed delta, given when the last delta was drawn.
 * 0 = draw now (the first delta after a quiet spell shows at once); otherwise the rest of the interval.
 */
export function deltaRenderDelay(
  now: number,
  lastRenderAt: number,
  interval = STREAM_RENDER_MS,
): number {
  const since = now - lastRenderAt;
  return since >= interval || since < 0 ? 0 : interval - since;
}

/** localStorage key that brings back the read-ahead of every tab inside the app. */
export const PREFETCH_ALL_KEY = "tinker.prefetchAllTabs";

/**
 * D6: which background tabs get their history read ahead when the page connects? In a browser all of
 * them, as before. In the app only the tabs with an answer the owner has not read, the ones a tap is
 * likely to open; any other tab is read when it is opened (a switch reads it anyway). The old way comes
 * back with `localStorage["tinker.prefetchAllTabs"] === "1"`.
 * Measured 2026-11-29 on the phone: a cold open read 100 rows for each of 19 tabs, 15 to 19 MB through
 * the page's socket before the first tap, at every cold open.
 */
export function tabsToPrefetch<T extends { id: string }>(
  inApp: boolean,
  flag: string | null,
  tabs: readonly T[],
  unreadIds: readonly string[],
): T[] {
  if (!inApp || flag === "1") {
    return [...tabs];
  }
  const unread = new Set(unreadIds);
  return tabs.filter((t) => unread.has(t.id));
}
