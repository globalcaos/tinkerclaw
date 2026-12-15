// FORK 2026-12-13 (need: an automatic purple line starts only when someone is active on the Tinker page,
// typing or moving the pointer over it).
//
// Is someone at THIS device, on this Tinker page, right now? Only a real input event counts: a trusted key, pointer
// motion, wheel, touch or click, while the page is visible and focused. Focus alone, a restored tab, a poll or a
// heartbeat never count. Presence lasts PRESENCE_TTL_MS after the last such event and ends at once when the page is
// hidden or loses focus.
//
// What is kept: the times of those events and whether a key went to a text field. Never which key, never where the
// pointer was, never anything outside this page, and nothing is sent anywhere. voice-in-browser.ts reads it to decide
// whether a purple line may start by itself (startVoicePolling `presence`).

/** Presence lasts this long after the last real input event. */
export const PRESENCE_TTL_MS = 30_000;
/** A key in a text field less than this ago = he is typing: an automatic line waits for the pause. */
export const TYPING_PAUSE_MS = 1_500;
/** Kept presence periods (newest last): enough to judge every line the queue still holds (6 h at most). */
const MAX_PERIODS = 200;

export type VoicePresence = {
  /** Someone is here now: a real input event within the TTL, page visible and focused. */
  fresh(now?: number): boolean;
  /** A key went to a text field less than TYPING_PAUSE_MS ago. */
  typing(now?: number): boolean;
  /** Was someone present at time `t` (ms since the epoch)? False before the first event of this page load. */
  presentAt(t: number): boolean;
  /** Start of the presence period in force now; Infinity when nobody is here. */
  presentSince(now?: number): number;
  /** `cb` runs when presence comes back after an absence, and when a typing pause ends. Returns the unsubscribe. */
  onChange(cb: () => void): () => void;
};

export type PresenceKind = "key" | "pointer" | "touch" | "click" | "wheel";

export type PresenceTracker = VoicePresence & {
  /** One real input event (the DOM listeners call this; tests call it directly). */
  note(kind: PresenceKind, inTextField?: boolean, now?: number): void;
  /** The page was hidden or lost focus: presence ends now. */
  leave(now?: number): void;
  /** Remove the DOM listeners. */
  stop(): void;
};

type Period = { from: number; until: number };

export function createPresence(
  opts: {
    now?: () => number;
    ttlMs?: number;
    typingPauseMs?: number;
    /** Page visible and focused now (default: document.visibilityState and document.hasFocus()). */
    onScreen?: () => boolean;
    /** Listen on this window (default: the page's). Null = no DOM listeners (tests). */
    win?: Window | null;
  } = {},
): PresenceTracker {
  const clock = opts.now ?? (() => Date.now());
  const ttl = opts.ttlMs ?? PRESENCE_TTL_MS;
  const pause = opts.typingPauseMs ?? TYPING_PAUSE_MS;
  const onScreen =
    opts.onScreen ??
    (() =>
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      document.hasFocus());
  const periods: Period[] = [];
  let typedAt = -Infinity;
  let pauseTimer: ReturnType<typeof setTimeout> | null = null;
  const subs = new Set<() => void>();
  const fire = () =>
    subs.forEach((cb) => {
      try {
        cb();
      } catch (err) {
        console.error("[voice-presence] a listener failed", err);
      }
    });

  const current = (now: number): Period | null => {
    const p = periods.at(-1);
    return p && p.until >= now ? p : null;
  };
  const tracker: PresenceTracker = {
    fresh: (now = clock()) => current(now) !== null && onScreen(),
    typing: (now = clock()) => now - typedAt < pause && tracker.fresh(now),
    presentAt: (t) => periods.some((p) => p.from <= t && t <= p.until),
    presentSince: (now = clock()) => (tracker.fresh(now) ? current(now)!.from : Infinity),
    onChange: (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    note: (_kind, inTextField = false, now = clock()) => {
      const back = current(now) === null;
      if (back) {
        periods.push({ from: now, until: now + ttl });
        if (periods.length > MAX_PERIODS) periods.splice(0, periods.length - MAX_PERIODS);
      } else {
        periods.at(-1)!.until = now + ttl;
      }
      if (inTextField) {
        typedAt = now;
        if (pauseTimer) clearTimeout(pauseTimer);
        // The pause he leaves in his typing is when a waiting line may start: look again then.
        pauseTimer = setTimeout(() => {
          pauseTimer = null;
          fire();
        }, pause + 50);
      }
      if (back) fire();
    },
    leave: (now = clock()) => {
      const p = current(now);
      if (p) p.until = now - 1; // gone from this moment on (fresh() counts `until >= now` as here)
      typedAt = -Infinity;
    },
    stop: () => undefined,
  };

  const win = opts.win === undefined ? (typeof window !== "undefined" ? window : null) : opts.win;
  if (win) {
    const textField = (t: EventTarget | null): boolean => {
      const el = t as HTMLElement | null;
      if (!el || typeof el.closest !== "function") return false;
      return (
        el.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']") !==
        null
      );
    };
    // Only the event's trust flag, its type and whether it went to a text field are read; never `key`, `code`,
    // coordinates or the target's contents.
    const on = (kind: PresenceKind) => (e: Event) => {
      if (!e.isTrusted || !onScreen()) return;
      tracker.note(kind, kind === "key" && textField(e.target));
    };
    const listeners: [string, (e: Event) => void][] = [
      ["keydown", on("key")],
      ["pointermove", on("pointer")],
      ["pointerdown", on("pointer")],
      ["touchstart", on("touch")],
      ["click", on("click")],
      ["wheel", on("wheel")],
    ];
    const gone = () => {
      if (!onScreen()) tracker.leave();
    };
    listeners.forEach(([t, fn]) => win.addEventListener(t, fn, { capture: true, passive: true }));
    win.addEventListener("blur", gone);
    win.document?.addEventListener("visibilitychange", gone);
    tracker.stop = () => {
      listeners.forEach(([t, fn]) => win.removeEventListener(t, fn, { capture: true }));
      win.removeEventListener("blur", gone);
      win.document?.removeEventListener("visibilitychange", gone);
      if (pauseTimer) clearTimeout(pauseTimer);
      subs.clear();
    };
  }
  return tracker;
}
