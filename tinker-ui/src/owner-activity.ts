// FORK 2026-12-13 (response receipts, objective card t-mxltzv1y971s; tinker-ui.md §5.8BM) — is the owner at this page
// right now, and has he looked at a report?
//
// Whether he is at the page is NOT decided here: the page has one presence tracker, voice-presence.ts (trusted input
// only, ended at once by blur or a hidden tab), and app.ts passes its fresh() in as GlimpseContext.active. This module
// adds what only the glimpse needs: how fast the feed is scrolling, kept in memory only (no event, no position, no key),
// and the dwell clock per report.
//
// The glimpse rule (GlimpseTracker, pure, the clock passed in): a report counts as GLIMPSED when the head of its answer
// (its first answer row, at most HEAD_MAX_PX tall) is at least 60 % in view for 2.5 s without a break, while the page is
// visible and focused, the shared presence tracker says he is here (a trusted input in the last 30 s), and the feed is not scrolling faster than about one screen
// a second. Each key fires once per page life. This is a heuristic: it says his eyes were probably there, not that he
// read it. Reading is his own tick.

/** The thresholds of the glimpse rule. */
export const GLIMPSE = Object.freeze({
  /** How long the head must stay in view, without a break. */
  dwellMs: 2_500,
  /** The share of the head that must be in view. */
  minVisible: 0.6,
  /** Faster than this (screens per second), he is skimming past, not looking. */
  maxScreensPerSec: 1,
  /** The head of a report: its first answer row, cut to this height (a long first row would never be 60 % in view). */
  headMaxPx: 240,
  /** The scroll speed is measured over this window. */
  speedWindowMs: 500,
  /** Ticks further apart than this break the dwell (a frozen tab, a sleeping laptop). */
  maxTickGapMs: 1_000,
});

// ── The feed's scroll speed ──

/** Recent moves: when, and how many screens. Only the last speedWindowMs are kept. */
let moves: Array<{ at: number; screens: number }> = [];
let lastTop: number | null = null;

/** Records the feed's scroll position at one scroll event. */
export function noteFeedScroll(top: number, viewportPx: number, at = Date.now()): void {
  if (!Number.isFinite(top) || !(viewportPx > 0)) {
    return;
  }
  if (lastTop !== null) {
    moves.push({ at, screens: Math.abs(top - lastTop) / viewportPx });
  }
  lastTop = top;
  moves = moves.filter((m) => at - m.at <= GLIMPSE.speedWindowMs);
}

/** Screens per second over the last speedWindowMs; 0 when the feed did not move. */
export function feedScreensPerSecond(now = Date.now()): number {
  let screens = 0;
  for (const m of moves) {
    if (now - m.at <= GLIMPSE.speedWindowMs) {
      screens += m.screens;
    }
  }
  return screens / (GLIMPSE.speedWindowMs / 1000);
}

/** Starts measuring the feed's scroll speed; returns the undo. A passive capture listener: nothing is stopped. */
export function installFeedSpeed(win: Window, feed: () => HTMLElement | null): () => void {
  const onScroll = (ev: Event) => {
    const el = feed();
    if (el && ev.target === el) {
      noteFeedScroll(el.scrollTop, el.clientHeight);
    }
  };
  const opts = { capture: true, passive: true } as const;
  win.document.addEventListener("scroll", onScroll, opts);
  return () => win.document.removeEventListener("scroll", onScroll, opts);
}

/** For tests: forget every move. */
export function resetOwnerActivity(): void {
  moves = [];
  lastTop = null;
}

// ── How much of a report's head is in view ──

type Span = { top: number; bottom: number };

/**
 * The share (0 to 1) of a report's head that lies inside the view. The head is the element's top `headMaxPx` (all of it
 * when shorter). A zero-height element is 0.
 */
export function headVisibleFraction(el: Span, view: Span, headMaxPx = GLIMPSE.headMaxPx): number {
  const top = el.top;
  const bottom = Math.min(el.bottom, el.top + headMaxPx);
  const h = bottom - top;
  if (!(h > 0)) {
    return 0;
  }
  const seen = Math.min(bottom, view.bottom) - Math.max(top, view.top);
  return Math.max(0, Math.min(1, seen / h));
}

// ── The glimpse rule ──

/** What a tick knows about the page beyond the reports. */
export type GlimpseContext = {
  /** document.visibilityState === "visible" */
  visible: boolean;
  /** document.hasFocus() */
  focused: boolean;
  /** The shared presence tracker's fresh() (voice-presence.ts): a trusted input within its TTL, page on screen. */
  active: boolean;
  /** feedScreensPerSecond() */
  screensPerSec: number;
};

/** One report on screen at a tick: its key and the share of its head in view. */
export type GlimpseSample = { key: string; fraction: number };

/**
 * The dwell clock per report. tick() is called a few times a second; a report whose head held in view under the rule
 * for GLIMPSE.dwellMs gets onGlimpse(key), once for the tracker's life. Any break (the rule fails, the report leaves the
 * samples, the ticks stall) starts its clock again.
 */
export class GlimpseTracker {
  private since = new Map<string, number>();
  private fired = new Set<string>();
  private lastTick: number | null = null;

  constructor(private readonly onGlimpse: (key: string) => void) {}

  tick(now: number, ctx: GlimpseContext, samples: readonly GlimpseSample[]): void {
    const stalled = this.lastTick !== null && now - this.lastTick > GLIMPSE.maxTickGapMs;
    this.lastTick = now;
    const ok =
      !stalled &&
      ctx.visible &&
      ctx.focused &&
      ctx.active &&
      ctx.screensPerSec <= GLIMPSE.maxScreensPerSec;
    const holding = new Set<string>();
    if (ok) {
      for (const s of samples) {
        if (s.fraction >= GLIMPSE.minVisible && !this.fired.has(s.key)) {
          holding.add(s.key);
        }
      }
    }
    for (const k of this.since.keys()) {
      if (!holding.has(k)) {
        this.since.delete(k);
      }
    }
    for (const k of holding) {
      const from = this.since.get(k);
      if (from === undefined) {
        this.since.set(k, now);
      } else if (now - from >= GLIMPSE.dwellMs) {
        this.since.delete(k);
        this.fired.add(k);
        this.onGlimpse(k);
      }
    }
  }

  /** True once this key fired. */
  has(key: string): boolean {
    return this.fired.has(key);
  }
}
