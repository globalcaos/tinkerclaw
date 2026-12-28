// tinker-ui/src/panels/presence-graph.ts
// FORK 2026-06-04 — Grafana-lite multi-line charts for the Exec-mode Pulse
// "Graphs" section. One chart per metric family. Features:
//   • numeric Y axis (left) + optional secondary Y axis (right) for series whose
//     scale differs wildly (e.g. github views vs clones), so neither goes flat
//   • adaptive time X axis (day → week → month → year by zoomed span)
//   • per-series options: explicit color, dashed stroke, cumulative (running sum),
//     and left/right axis assignment
//   • one point per day = that day's LAST reading (gauges; averaging would lie)
//   • no legend — lines identified via the hover tooltip
//   • header = icon + permanent name; click to collapse; pointer-drag to reorder (persisted)
//   • header health marker (2026-11-21): a line that stopped says so ("⚠ no data
//     since 19 Sep: <poller's reason>"); a line ended on purpose says "ended <date>"
//   • optional linked X axis: all charts share the longest series' window; zoom/pan one, all follow
//   • horizontal (secondary) wheel or Ctrl/⌘+wheel zooms the time window (plain
//     vertical wheel scrolls the page); drag pans;
//     double-click resets

export type GPoint = { ts: number; value: number };
export type GSeries = {
  id: string;
  label: string;
  points: GPoint[];
  color?: string;
  dash?: boolean;
  cumulative?: boolean;
  /** Trailing N-day mean of the daily values; a day with fewer than N days behind it averages the days that exist. */
  movingAverage?: number;
  site?: { since: string; status: string; order?: number };
  axis?: "left" | "right";
};
export type GGroup = {
  key: string;
  title: string;
  series: GSeries[];
  accent?: string;
  /** Shown above the others until the user drags the charts into an order of their own. */
  first?: boolean;
  /** The first view shows only the last N days; zooming out still reaches the whole series. */
  spanDays?: number;
  /** Header marker for lines that stopped or were ended (see healthMarker). */
  marker?: GMarker;
  /** A logarithmic Y axis with a tick per power of ten; a zero sits on the bottom line. */
  logY?: boolean;
  /** Time the snapshot was made, independent of the last day with a count. */
  updatedAt?: number;
  /** One line of plain text under the chart. */
  note?: string;
};

/**
 * Per-line health as served by pulsepanel.list `health` (store/health.ts in the pulse panel). `unread` is the page's
 * own: the points of this line could not be loaded, so nothing is known about them.
 */
export type SeriesHealth = {
  state: "ok" | "stale" | "ended" | "unwatched" | "unread";
  newestTs: number | null;
  retiredAt: number | null;
  reason: string | null;
};
export type GMarker = { kind: "stale" | "ended"; text: string; title: string };

const PALETTE = [
  "#8ECAE6",
  "#F4A261",
  "#F4F1DE",
  "#E76F51",
  "#64E572",
  "#4f8ff7",
  "#c084fc",
  "#fbbf24",
  "#f472b6",
  "#34d399",
];
const colorAt = (i: number) => PALETTE[i % PALETTE.length];

// Vite base ("/tinker/") so public assets resolve under the app mount, not the origin root.
const ASSET_BASE = import.meta.env.BASE_URL ?? "/";

const ICONS: Record<string, string> = {
  // GitHub TinkerClaw → real GitHub invertocat (white variant, bundled from
  // githubassets favicon-dark.png so it reads on the dark woody card).
  github: `<img src="${ASSET_BASE}github.png" width="14" height="14" style="vertical-align:-2px"/>`,
  // Git commit marker (circle on a line) — the owner's own push activity.
  activity: `<svg width="14" height="14" viewBox="0 0 24 24" style="vertical-align:-2px"><path fill="none" stroke="#8ECAE6" stroke-width="2" d="M12 3v6.2M12 14.8V21"/><circle cx="12" cy="12" r="3.1" fill="#8ECAE6"/></svg>`,
  stars: "⭐",
  moltbook: "🦞",
  // ClawHub views → real ClawHub lobster logomark (bundled from clawhub.ai's
  // logo-transparent.png); installs keep the down-arrow to read apart.
  clawhub: `<img src="${ASSET_BASE}clawhub.png" width="14" height="14" style="vertical-align:-2px"/>`,
  // ClawHub installs → a thick solid down-arrow (inline SVG, transparent
  // background) instead of the ⬇️ emoji's white-arrow-on-blue pill. Download
  // green so it reads "installs" and stays distinct from the gold stars arrow.
  clawhubinstalls: `<svg width="14" height="14" viewBox="0 0 24 24" style="vertical-align:-2px"><path fill="#4ade80" d="M9 2h6v9h5l-8 10-8-10h5z"/></svg>`,
  inbound: "🔗",
  // tinkerclaw UI favicon (the app's own brand mark) for the Website graph.
  website: `<img src="${ASSET_BASE}favicon.png" width="14" height="14" style="vertical-align:-2px;border-radius:3px"/>`,
  // FORK 2026-11-18 — model tokens per person (panels/token-users.ts).
  tokens: "🧮",
  npm: "📦",
  // Real YouTube logomark (red rounded rect + white play triangle), sized to the icon slot.
  youtube:
    '<svg width="15" height="15" viewBox="0 0 24 24" style="vertical-align:-2px"><path fill="#FF0000" d="M23.5 6.2a3 3 0 0 0-2.11-2.12C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.39.58A3 3 0 0 0 .5 6.2 31.4 31.4 0 0 0 0 12a31.4 31.4 0 0 0 .5 5.8 3 3 0 0 0 2.11 2.12C4.5 20.5 12 20.5 12 20.5s7.5 0 9.39-.58a3 3 0 0 0 2.11-2.12A31.4 31.4 0 0 0 24 12a31.4 31.4 0 0 0-.5-5.8z"/><path fill="#fff" d="M9.6 15.5V8.5l6.3 3.5z"/></svg>',
};
const icon = (key: string) => ICONS[key] ?? "📊";

const VIEW = new Map<string, { t0: number; t1: number }>();
const DATA = new Map<string, GGroup>();

const W = 360,
  H = 130,
  ML = 42,
  MR = 38,
  MT = 8,
  MB = 20;
const PW = W - ML - MR,
  PH = H - MT - MB;
const DAY = 86_400_000;
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const PG_ORDER_KEY = "pulse.pg.order";
export const PG_LINK_KEY = "pulse.pg.linkX";
const OKEY = PG_ORDER_KEY,
  CKEY = "pulse.pg.collapsed",
  LKEY = PG_LINK_KEY;
function loadOrder(): string[] {
  try {
    return JSON.parse(localStorage.getItem(OKEY) || "[]");
  } catch {
    return [];
  }
}
function saveOrder(keys: string[]): void {
  try {
    localStorage.setItem(OKEY, JSON.stringify(keys));
  } catch {
    /* ignore */
  }
}
function loadCollapsed(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(CKEY) || "{}");
  } catch {
    return {};
  }
}
function saveCollapsed(o: Record<string, boolean>): void {
  try {
    localStorage.setItem(CKEY, JSON.stringify(o));
  } catch {
    /* ignore */
  }
}

export function loadLinkX(): boolean {
  try {
    return localStorage.getItem(LKEY) === "1";
  } catch {
    return false;
  }
}
export function saveLinkX(on: boolean): void {
  try {
    localStorage.setItem(LKEY, on ? "1" : "0");
  } catch {
    /* ignore */
  }
}

/** Union of every loaded group's full data span — the longest series wins. */
export function longestRange(): { t0: number; t1: number } {
  let t0 = Infinity,
    t1 = -Infinity;
  for (const g of DATA.values()) {
    const r = fullRange(g);
    if (r.t0 < t0) t0 = r.t0;
    if (r.t1 > t1) t1 = r.t1;
  }
  if (!isFinite(t0)) {
    const n = Date.now();
    return { t0: n - DAY, t1: n };
  }
  if (t0 === t1) {
    t0 -= DAY;
    t1 += DAY;
  }
  return { t0, t1 };
}

function clampTo(
  span: { t0: number; t1: number },
  limit: { t0: number; t1: number },
): {
  t0: number;
  t1: number;
} {
  const width = span.t1 - span.t0;
  let { t0, t1 } = span;
  if (t0 < limit.t0) {
    t0 = limit.t0;
    t1 = t0 + width;
  }
  if (t1 > limit.t1) {
    t1 = limit.t1;
    t0 = t1 - width;
  }
  if (t0 < limit.t0) t0 = limit.t0;
  return { t0, t1 };
}

// One point per calendar day = that day's LAST reading (gauges/cumulative —
// averaging same-day polls would distort, e.g. inbound [0,0,31] → ~10).
function dailyLast(points: GPoint[]): GPoint[] {
  if (points.length <= 1) return points.slice();
  const b = new Map<number, GPoint>();
  for (const p of points) {
    const day = Math.floor(p.ts / DAY) * DAY + DAY / 2;
    const prev = b.get(day);
    if (!prev || p.ts >= prev.ts) b.set(day, { ts: day, value: p.value });
  }
  return [...b.values()].sort((a, c) => a.ts - c.ts);
}
/** Test seam + renderer: daily-last, then optional running sum. */
export function seriesPoints(s: GSeries): GPoint[] {
  let pts = dailyLast(s.points);
  if (s.cumulative) {
    let run = 0;
    pts = pts.map((p) => ({ ts: p.ts, value: (run += p.value) }));
  }
  const n = s.movingAverage;
  if (n && n > 1) {
    // Points are one per day (dailyLast); a missing day is unknown, not zero, so it is left out.
    const daily = pts;
    pts = daily.map((p, i) => {
      let sum = 0,
        count = 0;
      for (let j = i; j >= 0 && daily[j].ts > p.ts - n * DAY; j--) {
        sum += daily[j].value;
        count++;
      }
      return { ts: p.ts, value: sum / count };
    });
  }
  return pts;
}

function fullRange(g: GGroup): { t0: number; t1: number } {
  let t0 = Infinity,
    t1 = -Infinity;
  for (const s of g.series)
    for (const p of dailyLast(s.points)) {
      if (p.ts < t0) t0 = p.ts;
      if (p.ts > t1) t1 = p.ts;
    }
  if (!isFinite(t0)) {
    const n = Date.now();
    return { t0: n - DAY, t1: n };
  }
  if (t0 === t1) {
    t0 -= DAY;
    t1 += DAY;
  }
  return { t0, t1 };
}
function niceNum(range: number, round: boolean): number {
  const r = range || 1,
    exp = Math.floor(Math.log10(r)),
    f = r / Math.pow(10, exp);
  const nf = round
    ? f < 1.5
      ? 1
      : f < 3
        ? 2
        : f < 7
          ? 5
          : 10
    : f <= 1
      ? 1
      : f <= 2
        ? 2
        : f <= 5
          ? 5
          : 10;
  return nf * Math.pow(10, exp);
}
function yTicks(min: number, max: number, n = 4): number[] {
  if (min === max) {
    min = Math.min(0, min);
    max = max + 1;
  }
  const step = niceNum(niceNum(max - min, false) / (n - 1), true);
  const lo = Math.floor(min / step) * step,
    hi = Math.ceil(max / step) * step,
    out: number[] = [];
  for (let v = lo; v <= hi + step * 0.5; v += step) out.push(Number(v.toFixed(6)));
  return out;
}
function fmtNum(v: number): string {
  // Token counts reach billions (2026-11-18); without this a day of 5 B read "5000M".
  if (Math.abs(v) >= 1e9) return (v / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
  if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}
function xTicks(t0: number, t1: number): { ts: number; label: string }[] {
  const span = t1 - t0,
    out: { ts: number; label: string }[] = [],
    d = (ts: number) => new Date(ts);
  const dm = (ts: number) => `${d(ts).getDate()} ${MON[d(ts).getMonth()]}`;
  if (span <= 16 * DAY) {
    const step = span <= 8 * DAY ? DAY : 2 * DAY;
    for (let ts = Math.ceil(t0 / DAY) * DAY; ts <= t1; ts += step) out.push({ ts, label: dm(ts) });
  } else if (span <= 100 * DAY) {
    for (let ts = Math.ceil(t0 / (7 * DAY)) * 7 * DAY; ts <= t1; ts += 7 * DAY)
      out.push({ ts, label: dm(ts) });
  } else if (span <= 800 * DAY) {
    let ts = new Date(d(t0).getFullYear(), d(t0).getMonth() + 1, 1).getTime();
    while (ts <= t1) {
      const dd = d(ts);
      out.push({ ts, label: `${MON[dd.getMonth()]} ${String(dd.getFullYear()).slice(2)}` });
      ts = new Date(dd.getFullYear(), dd.getMonth() + 1, 1).getTime();
    }
  } else {
    let ts = new Date(d(t0).getFullYear() + 1, 0, 1).getTime();
    while (ts <= t1) {
      out.push({ ts, label: String(d(ts).getFullYear()) });
      ts = new Date(d(ts).getFullYear() + 1, 0, 1).getTime();
    }
  }
  if (out.length > 7) {
    const k: typeof out = [],
      st = Math.ceil(out.length / 6);
    for (let i = 0; i < out.length; i += st) k.push(out[i]);
    return k;
  }
  return out;
}
function esc(s: string): string {
  return s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );
}

// FORK 2026-08-21 — bug "the Pulse hover tooltip hides under the chat panel".
// The tip used to be a position:absolute child of .pg-body, and .exec-panel
// (base.css:4527) is `overflow-y:auto; overflow-x:hidden` — so every descendant
// is CLIPPED at the panel's 360px right edge. No z-index escapes an ancestor
// overflow clip; the chat is merely what lies beyond that edge. Fix = the idiom
// this app already uses for #global-hint (app.ts) and .sd-tip (base.css:9671):
// ONE position:fixed node on <body>, outside every clipping ancestor, placed in
// VIEWPORT coordinates and clamped to the viewport.
const TIP_ID = "pg-tip-floating";
let TIP_EL: HTMLElement | null = null;
// clearHover() of the chart that currently owns the tooltip, so a scroll, a
// resize or a re-render can drop that chart's crosshair + dimming as well.
let ACTIVE_HOVER: (() => void) | null = null;

/** Hide the tip WITHOUT creating it — safe to call before anyone has hovered. */
function hideFloatingTip(): void {
  const el = TIP_EL ?? document.getElementById(TIP_ID);
  if (el && el.style.display !== "none") el.style.display = "none";
}

/** Drop the whole hover state (tip + crosshair + dimming) of the owning chart. */
function clearPresenceGraphHover(): void {
  const f = ACTIVE_HOVER;
  ACTIVE_HOVER = null;
  if (f) f();
  else hideFloatingTip();
}

/**
 * The singleton tip node: created once, lazily, and re-found by id (never
 * duplicated) if the module-level cache is ever reset by a Vite HMR swap.
 */
function floatingTip(): HTMLElement {
  let el: HTMLElement | null = TIP_EL;
  if (!el || !el.isConnected) el = document.getElementById(TIP_ID);
  if (!el) {
    el = document.createElement("div");
    el.id = TIP_ID;
    el.className = "pg-tip";
    el.style.display = "none";
  }
  if (!el.isConnected) document.body.appendChild(el);
  if (el.dataset.pgWired !== "1") {
    el.dataset.pgWired = "1";
    // A fixed tip does NOT scroll with the exec panel, so any scroll drops the
    // hover (capture: `scroll` does not bubble, and the scroller is .exec-panel,
    // not window). One pointermove brings it straight back, correctly placed.
    window.addEventListener("scroll", clearPresenceGraphHover, true);
    window.addEventListener("resize", clearPresenceGraphHover);
    // Safety net for every exit a chart's own pointerleave cannot see: the panel
    // re-rendering under a motionless cursor, an exec-tab switch, exec mode going
    // off, the KPI error path replacing #exec-graphs-body. Costs one truthiness
    // test per pointermove whenever no tip is up.
    document.addEventListener(
      "pointermove",
      (ev) => {
        if (!ACTIVE_HOVER) return;
        const t = ev.target as Element | null;
        if (!t || typeof t.closest !== "function" || !t.closest(".pg-body")) {
          clearPresenceGraphHover();
        }
      },
      true,
    );
  }
  TIP_EL = el;
  return el;
}

/**
 * Show the tip with its top-left at (vx, vy) in VIEWPORT coordinates, clamped to
 * the viewport by the tip's MEASURED size. The old clamp,
 * `Math.min(r.width - 118, …)`, was chart-relative and assumed a 118px-wide
 * tooltip — which is why a long series label ran past the panel edge to begin
 * with. Measure-then-place is #global-hint's own shape (app.ts positionHint()).
 */
function showFloatingTip(html: string, vx: number, vy: number): void {
  const el = floatingTip();
  el.innerHTML = html;
  el.style.display = "";
  // Measure AFTER display:"" (a display:none node measures 0). left/top are
  // written in the same task, so the browser never paints the pre-clamp spot.
  const tw = el.offsetWidth,
    th = el.offsetHeight,
    pad = 6;
  el.style.left = `${Math.max(pad, Math.min(vx, window.innerWidth - pad - tw))}px`;
  el.style.top = `${Math.max(pad, Math.min(vy, window.innerHeight - pad - th))}px`;
}

// FORK 2026-06-07 — bug task-mq3ghvqy (Zooming into graphs): a series whose only points sit
// OUTSIDE the zoomed window (e.g. clawhub with one reading far-left and one far-right) used to
// vanish, because the render/domain code only looked at in-window points. These helpers return the
// in-window points PLUS the nearest bracketing point on each side, so the connecting line still
// crosses the window and the Y-axis can be scaled to the segment that's actually visible.
function interpY(a: GPoint, b: GPoint, t: number): number {
  return b.ts === a.ts ? a.value : a.value + ((t - a.ts) / (b.ts - a.ts)) * (b.value - a.value);
}
function yAtTime(P: GPoint[], t: number): number | null {
  if (!P.length) return null;
  if (t <= P[0].ts) return P[0].value;
  if (t >= P[P.length - 1].ts) return P[P.length - 1].value;
  for (let i = 1; i < P.length; i++) if (t <= P[i].ts) return interpY(P[i - 1], P[i], t);
  return P[P.length - 1].value;
}
// in-window points + nearest point before t0 + nearest point after t1, sorted ascending by ts
function bracketed(points: GPoint[], t0: number, t1: number): GPoint[] {
  const inWin: GPoint[] = [];
  let before: GPoint | null = null,
    after: GPoint | null = null;
  for (const p of points) {
    if (p.ts < t0) {
      if (!before || p.ts > before.ts) before = p;
    } else if (p.ts > t1) {
      if (!after || p.ts < after.ts) after = p;
    } else inWin.push(p);
  }
  const out = inWin.slice();
  if (before) out.push(before);
  if (after) out.push(after);
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

type YDomain = { lo: number; hi: number; ticks: number[]; log?: boolean };

/** Where a value sits on the plot, from the top (0) to the bottom (1). */
function yFrac(D: YDomain | null, v: number): number {
  if (D?.log) {
    const a = Math.log10(D.lo),
      b = Math.log10(D.hi);
    return 1 - (Math.log10(Math.max(v, D.lo)) - a) / Math.max(1e-9, b - a);
  }
  const lo = D?.lo ?? 0,
    hi = D?.hi ?? 1;
  return 1 - (v - lo) / Math.max(1e-9, hi - lo);
}

/** A tick per power of ten from below the smallest value above zero to above the largest. */
function logDomain(min: number, max: number): YDomain {
  if (!(max > 0)) return { lo: 1, hi: 10, ticks: [1, 10], log: true };
  const a = Math.floor(Math.log10(min > 0 && isFinite(min) ? min : max)),
    b = Math.max(a + 1, Math.ceil(Math.log10(max)));
  const step = Math.ceil((b - a) / 6);
  const ticks: number[] = [];
  for (let e = a; e <= b; e += step) ticks.push(Math.pow(10, e));
  if (ticks[ticks.length - 1] < Math.pow(10, b)) ticks.push(Math.pow(10, b));
  return { lo: ticks[0], hi: ticks[ticks.length - 1], ticks, log: true };
}

function domainOf(g: GGroup, side: "left" | "right", t0: number, t1: number): YDomain | null {
  const ser = g.series.filter((s) => (s.axis === "right" ? "right" : "left") === side);
  if (!ser.length) return null;
  let min = Infinity,
    max = -Infinity,
    minPos = Infinity;
  const see = (v: number) => {
    if (v < min) min = v;
    if (v > max) max = v;
    if (v > 0 && v < minPos) minPos = v;
  };
  for (const s of ser) {
    const P = bracketed(seriesPoints(s), t0, t1);
    if (!P.length) continue;
    // in-window vertices
    for (const p of P) if (p.ts >= t0 && p.ts <= t1) see(p.value);
    // window-edge crossings: when the line spans across an edge, the value it actually shows at
    // that edge is the interpolation — include it so a line passing THROUGH the window scales right.
    const lo = P[0].ts,
      hi = P[P.length - 1].ts;
    if (lo <= t0 && hi >= t0) see(yAtTime(P, t0)!);
    if (lo <= t1 && hi >= t1) see(yAtTime(P, t1)!);
  }
  if (g.logY) return logDomain(minPos, max);
  if (!isFinite(min)) {
    min = 0;
    max = 1;
  }
  const ticks = yTicks(Math.min(min, max), Math.max(min, max));
  return { lo: ticks[0], hi: ticks[ticks.length - 1], ticks };
}

/** What a chart shows before any zoom: its whole series, or the last `spanDays` of it. */
function firstView(g: GGroup): { t0: number; t1: number } {
  const full = fullRange(g);
  if (!g.spanDays) return full;
  return { t0: Math.max(full.t0, full.t1 - g.spanDays * DAY), t1: full.t1 };
}

function viewOf(g: GGroup): { t0: number; t1: number } {
  if (loadLinkX()) return VIEW.get(g.key) ?? longestRange();
  return VIEW.get(g.key) ?? firstView(g);
}

function renderSvg(g: GGroup): string {
  const view = viewOf(g);
  const { t0, t1 } = view;
  const L = domainOf(g, "left", t0, t1),
    R = domainOf(g, "right", t0, t1);
  const colorIdx = new Map<string, number>();
  g.series.forEach((s, i) => colorIdx.set(s.id, i));
  const rightColor =
    g.series.find((s) => s.axis === "right")?.color ??
    (R ? colorAt(colorIdx.get(g.series.find((s) => s.axis === "right")!.id)!) : "#8a8f98");
  const xPix = (ts: number) => ML + ((ts - t0) / Math.max(1, t1 - t0)) * PW;
  const yPixL = (v: number) => MT + yFrac(L, v) * PH;
  const yPixR = (v: number) => MT + yFrac(R, v) * PH;

  // Clip the data lines to the plot rect so bracketing segments (drawn from points that lie
  // outside the zoomed window — see bracketed()) never overflow onto the axes/labels.
  const clipId = `pgclip-${g.key.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  let svg = `<svg class="pg-svg" viewBox="0 0 ${W} ${H}" width="100%" preserveAspectRatio="none"><defs><clipPath id="${clipId}"><rect x="${ML}" y="${MT}" width="${PW}" height="${PH}"/></clipPath></defs>`;
  if (L)
    for (const v of L.ticks) {
      const y = yPixL(v).toFixed(1);
      svg += `<line class="pg-grid" x1="${ML}" y1="${y}" x2="${W - MR}" y2="${y}"/><text class="pg-ylab" x="${ML - 5}" y="${y}" dy="3" text-anchor="end">${fmtNum(v)}</text>`;
    }
  if (R)
    for (const v of R.ticks) {
      const y = yPixR(v).toFixed(1);
      svg += `<text class="pg-ylab" x="${W - MR + 5}" y="${y}" dy="3" text-anchor="start" fill="${rightColor}">${fmtNum(v)}</text>`;
    }
  for (const t of xTicks(t0, t1)) {
    const x = xPix(t.ts).toFixed(1);
    svg += `<line class="pg-xtick" x1="${x}" y1="${MT}" x2="${x}" y2="${MT + PH}"/><text class="pg-xlab" x="${x}" y="${H - 5}" text-anchor="middle">${esc(t.label)}</text>`;
  }
  g.series.forEach((s, si) => {
    // bracketed() keeps the nearest point on each side of the window so the line still crosses a
    // zoomed-in window even when no data point falls inside it (bug task-mq3ghvqy).
    const pts = bracketed(seriesPoints(s), t0, t1);
    if (!pts.length) return;
    const yp = s.axis === "right" ? yPixR : yPixL;
    const col = s.color ?? colorAt(colorIdx.get(s.id)!);
    const dash = s.dash ? ' stroke-dasharray="5 3"' : "";
    // clip the line to the plot so off-window bracketing segments don't paint over the axes
    svg += `<path class="pg-line" data-sid="${si}" clip-path="url(#${clipId})" d="${pts.map((p, j) => `${j ? "L" : "M"}${xPix(p.ts).toFixed(1)},${yp(p.value).toFixed(1)}`).join(" ")}" fill="none" stroke="${col}"${dash}/>`;
    // draw vertex dots only for points actually inside the window (not the off-window brackets)
    for (const p of pts)
      if (p.ts >= t0 && p.ts <= t1)
        svg += `<circle data-sid="${si}" cx="${xPix(p.ts).toFixed(1)}" cy="${yp(p.value).toFixed(1)}" r="1.9" fill="${col}"/>`;
  });
  svg += `<line class="pg-cross" style="display:none" y1="${MT}" y2="${MT + PH}"/></svg>`;
  return svg;
}

const REASON_SHORT = 60;

function dayLabel(ts: number, now: number): string {
  const d = new Date(ts);
  const y = d.getFullYear() === new Date(now).getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MON[d.getMonth()]}${y}`;
}

function shortReason(r: string | null): string {
  if (!r) {
    return "";
  }
  return `: ${r.length > REASON_SHORT ? `${r.slice(0, REASON_SHORT - 1)}…` : r}`;
}

/**
 * FORK 2026-11-21 — the header marker for one graph. A graph whose lines have
 * all stopped reads "⚠ no data since 19 Sep: <reason>"; when only some have,
 * "⚠ 4 of 44 lines: no data since …". Lines whose points the page could not load
 * come first ("⚠ not loaded: <reason>", 2026-12-22). Lines ended on purpose read
 * "ended <date>" and never warn. The full per-line list goes in the tooltip. Null
 * when every line is fine.
 */
export function healthMarker(
  lines: Array<{ label: string; health?: SeriesHealth }>,
  now = Date.now(),
): GMarker | null {
  const unread = lines.filter((l) => l.health?.state === "unread");
  const stale = lines.filter((l) => l.health?.state === "stale");
  const ended = lines.filter((l) => l.health?.state === "ended");
  if (unread.length) {
    const count =
      unread.length === lines.length ? "" : `${unread.length} of ${lines.length} lines: `;
    return {
      kind: "stale",
      text: `⚠ ${count}not loaded${shortReason(unread[0].health?.reason ?? null)}`,
      title: unread.map((l) => `${l.label}: not loaded: ${l.health?.reason ?? "?"}`).join("\n"),
    };
  }
  if (stale.length) {
    const oldest = stale.reduce<{ label: string; health?: SeriesHealth } | null>((a, l) => {
      const t = l.health?.newestTs ?? -Infinity;
      return !a || t < (a.health?.newestTs ?? -Infinity) ? l : a;
    }, null)!;
    const since =
      oldest.health?.newestTs == null
        ? "no data yet"
        : `no data since ${dayLabel(oldest.health.newestTs, now)}`;
    const live = lines.length - ended.length;
    const count = stale.length === live ? "" : `${stale.length} of ${live} lines: `;
    const title = stale
      .map((l) => {
        const h = l.health!;
        const when =
          h.newestTs == null ? "no data yet" : `no data since ${dayLabel(h.newestTs, now)}`;
        return `${l.label}: ${when}${h.reason ? `: ${h.reason}` : ""}`;
      })
      .join("\n");
    return {
      kind: "stale",
      text: `⚠ ${count}${since}${shortReason(oldest.health?.reason ?? null)}`,
      title,
    };
  }
  if (ended.length) {
    const last = Math.max(...ended.map((l) => l.health?.retiredAt ?? 0));
    const title = ended
      .map((l) => `${l.label}: ended ${dayLabel(l.health?.retiredAt ?? 0, now)}`)
      .join("\n");
    const text =
      ended.length === lines.length
        ? `ended ${dayLabel(last, now)}`
        : `${ended.length} line${ended.length === 1 ? "" : "s"} ended`;
    return { kind: "ended", text, title };
  }
  return null;
}

function chartHtml(g: GGroup): string {
  // Omit the artificial 0–1 scale until a site reports a point.
  const emptySites =
    g.series.some((line) => line.site?.order !== undefined) &&
    g.series.every((line) => !line.points.length);
  const collapsed = loadCollapsed()[g.key] ? " collapsed" : "";
  const marker = g.marker
    ? `<span class="pg-health pg-health-${g.marker.kind}" title="${esc(g.marker.title)}">${esc(g.marker.text)}</span>`
    : "";
  return `
    <div class="pg-chart${collapsed}" data-group="${esc(g.key)}">
      <div class="pg-head" title="Drag to reorder · click to collapse">
        <span class="pg-grip">⠿</span><span class="pg-icon">${icon(g.key)}</span><span class="pg-name">${esc(g.title)}</span>${g.accent ? `<span class="pg-accent">${esc(g.accent)}</span>` : ""}${marker}
      </div>
      <div class="pg-body"${emptySites ? " hidden" : ""}>${renderSvg(g)}</div>
      ${g.note ? `<div class="pg-note">${esc(g.note)}</div>` : ""}
      ${g.updatedAt ? `<div class="pg-updated"><span>Updated</span> <time datetime="${new Date(g.updatedAt).toISOString()}">${esc(new Date(g.updatedAt).toLocaleString())}</time></div>` : ""}
    </div>`;
}

export function renderPresenceGraphsHtml(groups: GGroup[]): string {
  DATA.clear();
  if (!groups.length) return `<div class="exec-kpi-empty">No graphs configured yet.</div>`;
  for (const g of groups) DATA.set(g.key, g);
  const ord = loadOrder();
  groups = [...groups].sort((a, b) => {
    const ia = ord.indexOf(a.key),
      ib = ord.indexOf(b.key);
    return (ia < 0 ? (a.first ? -1 : 999) : ia) - (ib < 0 ? (b.first ? -1 : 999) : ib);
  });
  return groups.map(chartHtml).join("");
}

/** Test seam: wipe in-memory series + view windows between specs. */
export function resetPresenceGraphStateForTests(): void {
  DATA.clear();
  VIEW.clear();
}

function rerenderAll(container: HTMLElement): void {
  clearPresenceGraphHover();
  container.querySelectorAll<HTMLElement>(".pg-chart").forEach((chart) => {
    const key = chart.dataset.group || "";
    const g = DATA.get(key);
    const body = chart.querySelector(".pg-body") as HTMLElement | null;
    if (g && body) body.innerHTML = renderSvg(g);
  });
}

function paintView(
  container: HTMLElement,
  range: { t0: number; t1: number },
  onlyKey?: string,
): void {
  const linked = loadLinkX();
  if (linked || !onlyKey) {
    for (const key of DATA.keys()) VIEW.set(key, { ...range });
    rerenderAll(container);
    return;
  }
  VIEW.set(onlyKey, { ...range });
  const chart = container.querySelector<HTMLElement>(
    `.pg-chart[data-group="${CSS.escape(onlyKey)}"]`,
  );
  const g = DATA.get(onlyKey);
  const body = chart?.querySelector(".pg-body") as HTMLElement | null;
  if (g && body) {
    clearPresenceGraphHover();
    body.innerHTML = renderSvg(g);
  }
}

/** Turn linked-X on (union of every series) or off (each chart its own span). */
export function applyLinkX(container: HTMLElement, on: boolean): void {
  saveLinkX(on);
  if (on) paintView(container, longestRange());
  else {
    for (const key of DATA.keys()) VIEW.delete(key);
    rerenderAll(container);
  }
}

export function attachPresenceGraphs(container: HTMLElement): void {
  // The caller has just replaced every .pg-chart via innerHTML, so a tooltip
  // still up belongs to charts that no longer exist — and it now lives on
  // <body>, where no pointerleave can ever reach it.
  clearPresenceGraphHover();
  if (loadLinkX()) {
    const union = longestRange();
    for (const key of DATA.keys()) VIEW.set(key, { ...union });
  }
  if (container.dataset.pgDnd !== "1") {
    container.dataset.pgDnd = "1";
    // HTML5 drag-and-drop on a header that also click-collapses is a coin
    // flip in Chromium (2026-09-10: drag-and-drop must work).
    // Pointer events + a 4px threshold: a click still collapses, a drag reorders.
    const THRESH = 4;
    let drag: {
      el: HTMLElement;
      startY: number;
      moved: boolean;
      pointerId: number;
    } | null = null;
    container.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      if (ev.pointerType === "touch") return; // touch reorders by long-press (below)
      const target = ev.target as HTMLElement;
      if (target.closest(".pg-body, button, input, a")) return;
      const head = target.closest(".pg-head") as HTMLElement | null;
      if (!head || !container.contains(head)) return;
      const el = head.closest(".pg-chart") as HTMLElement | null;
      if (!el) return;
      drag = { el, startY: ev.clientY, moved: false, pointerId: ev.pointerId };
      head.setPointerCapture?.(ev.pointerId);
    });
    container.addEventListener("pointermove", (ev) => {
      if (!drag || ev.pointerId !== drag.pointerId) return;
      if (!drag.moved) {
        if (Math.abs(ev.clientY - drag.startY) < THRESH) return;
        drag.moved = true;
        drag.el.dataset.dragging = "1";
      }
      const over = document
        .elementFromPoint?.(ev.clientX, ev.clientY)
        ?.closest<HTMLElement>(".pg-chart");
      if (!over || over === drag.el || !container.contains(over)) return;
      const r = over.getBoundingClientRect();
      container.insertBefore(drag.el, ev.clientY < r.top + r.height / 2 ? over : over.nextSibling);
    });
    const finish = (ev: PointerEvent) => {
      if (!drag || ev.pointerId !== drag.pointerId) return;
      const moved = drag.moved;
      const el = drag.el;
      delete el.dataset.dragging;
      if (moved) {
        el.dataset.justDragged = "1";
        saveOrder(
          [...container.querySelectorAll<HTMLElement>(".pg-chart")].map(
            (c) => c.dataset.group || "",
          ),
        );
      }
      drag = null;
      if (moved) ev.preventDefault();
    };
    container.addEventListener("pointerup", finish);
    container.addEventListener("pointercancel", finish);

    // FORK 2026-10-20 (phone): press and hold anywhere on a chart picks it up; drag and drop
    // it among the others. A slide before the hold is a scroll or a pan, not a pick-up; a second
    // finger is a pinch. Once picked up, touchmove is cancelled so the panel does not scroll away.
    const LP_MS = 450;
    const LP_SLOP = 8;
    let lp: { timer: number; x: number; y: number; id: number; el: HTMLElement } | null = null;
    const dropLp = () => {
      if (lp) window.clearTimeout(lp.timer);
      lp = null;
    };
    container.addEventListener(
      "pointerdown",
      (ev) => {
        if (ev.pointerType !== "touch") return;
        const el = (ev.target as HTMLElement).closest(".pg-chart") as HTMLElement | null;
        if (!el || !container.contains(el)) return;
        if (lp) return dropLp(); // second finger: pinch, not a pick-up
        const x = ev.clientX;
        const y = ev.clientY;
        const id = ev.pointerId;
        lp = {
          x,
          y,
          id,
          el,
          timer: window.setTimeout(() => {
            if (!lp) return;
            drag = { el: lp.el, startY: lp.y, moved: true, pointerId: lp.id };
            lp.el.dataset.dragging = "1";
            try {
              (
                window as Window & { JarvisNative?: { vibrate?: (ms: number) => void } }
              ).JarvisNative?.vibrate?.(30);
            } catch {
              /* a buzz is a nicety */
            }
            lp = null;
          }, LP_MS),
        };
      },
      true,
    );
    container.addEventListener(
      "pointermove",
      (ev) => {
        if (
          lp &&
          ev.pointerId === lp.id &&
          Math.hypot(ev.clientX - lp.x, ev.clientY - lp.y) > LP_SLOP
        )
          dropLp();
      },
      true,
    );
    container.addEventListener("pointerup", (ev) => lp && ev.pointerId === lp.id && dropLp(), true);
    container.addEventListener(
      "pointercancel",
      (ev) => lp && ev.pointerId === lp.id && dropLp(),
      true,
    );
    container.addEventListener(
      "touchmove",
      (ev) => {
        if (drag?.moved) ev.preventDefault();
      },
      { passive: false },
    );
  }
  container.querySelectorAll<HTMLElement>(".pg-chart").forEach((chart) => {
    if (chart.dataset.wired === "1") return;
    chart.dataset.wired = "1";
    const key = chart.dataset.group || "";
    const head = chart.querySelector(".pg-head") as HTMLElement;
    const body = chart.querySelector(".pg-body") as HTMLElement;
    const svgEl = () => body.querySelector("svg") as SVGSVGElement;
    const limit = () => (loadLinkX() ? longestRange() : fullRange(DATA.get(key)!));
    // No zoom yet: start from what the chart shows (its first view), not from the outer limit.
    const win = () => VIEW.get(key) ?? (loadLinkX() ? limit() : firstView(DATA.get(key)!));
    const plotFrac = (cx: number) => {
      const r = svgEl().getBoundingClientRect();
      return (cx - r.left - (ML / W) * r.width) / ((PW / W) * r.width);
    };

    head.addEventListener("click", () => {
      if (chart.dataset.justDragged === "1") {
        delete chart.dataset.justDragged;
        return;
      }
      chart.classList.toggle("collapsed");
      const c = loadCollapsed();
      c[key] = chart.classList.contains("collapsed");
      saveCollapsed(c);
    });

    // Plain vertical wheel scrolls the page. The horizontal (secondary) wheel —
    // or Ctrl/⌘+wheel — zooms the time X axis (right/down = out, left/up = in).
    body.addEventListener(
      "wheel",
      (ev) => {
        const horiz = Math.abs(ev.deltaX) > Math.abs(ev.deltaY);
        const delta = ev.ctrlKey || ev.metaKey ? ev.deltaY : horiz ? ev.deltaX : 0;
        if (delta === 0) return; // plain vertical wheel → let the page scroll
        ev.preventDefault();
        if (!DATA.get(key)) return;
        const frac = Math.max(0, Math.min(1, plotFrac(ev.clientX)));
        const v = win(),
          span = v.t1 - v.t0,
          f = limit();
        const nspan = Math.max(DAY, Math.min(f.t1 - f.t0, span * (delta > 0 ? 1.25 : 0.8)));
        const center = v.t0 + frac * span;
        paintView(
          container,
          clampTo({ t0: center - frac * nspan, t1: center - frac * nspan + nspan }, f),
          key,
        );
      },
      { passive: false },
    );

    // Mouse/pen: drag pans (desktop, unchanged).
    let dragX: number | null = null,
      dragWin: { t0: number; t1: number } | null = null;
    body.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType === "touch") return;
      dragX = ev.clientX;
      dragWin = { ...win() };
      body.style.cursor = "grabbing";
    });
    window.addEventListener("pointermove", (ev) => {
      if (ev.pointerType === "touch" || dragX == null || !dragWin) return;
      const r = svgEl().getBoundingClientRect(),
        span = dragWin.t1 - dragWin.t0;
      const dt = -((ev.clientX - dragX) / ((PW / W) * r.width)) * span;
      paintView(container, clampTo({ t0: dragWin.t0 + dt, t1: dragWin.t1 + dt }, limit()), key);
    });
    const panEnd = () => {
      dragX = null;
      dragWin = null;
      body.style.cursor = "";
    };
    window.addEventListener("pointerup", panEnd);
    window.addEventListener("pointercancel", panEnd);

    // FORK 2026-10-20: on a phone the three gestures mixed together and zoom was erratic. Touch is
    // one gesture at a time, decided once:
    //   • every finger is CAPTURED on .pg-body, which paintView never replaces. Before, the finger's
    //     own target (an SVG node) was thrown away by the repaint, its pointerup went nowhere, and a
    //     stale finger turned the next one-finger touch into a phantom pinch;
    //   • one finger: after 10 px the axis is locked. Vertical = the panel's scroll (the browser's,
    //     touch-action: pan-y), the chart ignores it; horizontal = pan;
    //   • two fingers: pinch on the real 2-D finger distance; no pan again until every finger is up.
    // FORK 2026-10-20: a tap shows the numbers at that spot (the hover tooltip); a touch that
    // starts within DOT_GRAB px of that dot drags it along the graph instead of panning.
    const DOT_GRAB = 28;
    let dotX: number | null = null;
    type Touch = { x: number; y: number };
    const fingers = new Map<number, Touch>();
    let g: {
      mode: "undecided" | "pan" | "scroll" | "pinch" | "inspect";
      x0: number;
      y0: number;
      win0: { t0: number; t1: number };
      d0: number;
      frac: number;
    } | null = null;
    const dist = () => {
      const [a, b] = [...fingers.values()];
      return Math.max(30, Math.hypot(a.x - b.x, a.y - b.y));
    };
    body.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType !== "touch") return;
      if (fingers.size === 0) g = null; // a new gesture: forget everything from the last one
      try {
        body.setPointerCapture(ev.pointerId);
      } catch {
        /* capture is best-effort */
      }
      fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (fingers.size === 1) {
        g = {
          mode: dotX != null && Math.abs(ev.clientX - dotX) <= DOT_GRAB ? "inspect" : "undecided",
          x0: ev.clientX,
          y0: ev.clientY,
          win0: { ...win() },
          d0: 0,
          frac: 0,
        };
      } else if (fingers.size === 2 && g && g.mode !== "scroll") {
        const [a, b] = [...fingers.values()];
        g = {
          ...g,
          mode: "pinch",
          win0: { ...win() },
          d0: dist(),
          frac: Math.max(0, Math.min(1, plotFrac((a.x + b.x) / 2))),
        };
      }
    });
    body.addEventListener("pointermove", (ev) => {
      if (ev.pointerType !== "touch" || !fingers.has(ev.pointerId) || !g) return;
      fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (chart.dataset.dragging === "1" || !DATA.get(key)) return;
      const f = limit();
      if (g.mode === "undecided") {
        const dx = ev.clientX - g.x0;
        const dy = ev.clientY - g.y0;
        if (Math.hypot(dx, dy) < 10) return;
        g.mode = Math.abs(dx) > Math.abs(dy) ? "pan" : "scroll";
      }
      if (g.mode === "inspect" && fingers.size === 1) {
        hoverAt(ev);
        dotX = ev.clientX;
        return;
      }
      if (g.mode === "pan" && fingers.size === 1) {
        const r = svgEl().getBoundingClientRect();
        const span = g.win0.t1 - g.win0.t0;
        const dt = -((ev.clientX - g.x0) / ((PW / W) * r.width)) * span;
        paintView(container, clampTo({ t0: g.win0.t0 + dt, t1: g.win0.t1 + dt }, f), key);
      } else if (g.mode === "pinch" && fingers.size === 2) {
        const span = g.win0.t1 - g.win0.t0;
        const nspan = Math.max(DAY, Math.min(f.t1 - f.t0, (span * g.d0) / dist()));
        const center = g.win0.t0 + g.frac * span;
        paintView(
          container,
          clampTo({ t0: center - g.frac * nspan, t1: center - g.frac * nspan + nspan }, f),
          key,
        );
      }
    });
    const touchEnd = (ev: PointerEvent) => {
      if (ev.pointerType !== "touch") return;
      // A tap (one finger, never moved past the axis threshold) puts the info dot there.
      if (
        ev.type === "pointerup" &&
        g?.mode === "undecided" &&
        fingers.size === 1 &&
        chart.dataset.dragging !== "1"
      ) {
        hoverAt(ev);
        dotX = ev.clientX;
      }
      fingers.delete(ev.pointerId);
      if (fingers.size === 0) g = null;
    };
    body.addEventListener("pointerup", touchEnd);
    body.addEventListener("pointercancel", touchEnd);
    // While the dot is being dragged the panel must not scroll under it.
    body.addEventListener(
      "touchmove",
      (ev) => {
        if (g?.mode === "inspect") ev.preventDefault();
      },
      { passive: false },
    );
    body.addEventListener("dblclick", () => {
      if (loadLinkX()) paintView(container, longestRange());
      else {
        VIEW.delete(key);
        const g = DATA.get(key);
        if (g) {
          clearPresenceGraphHover();
          body.innerHTML = renderSvg(g);
        }
      }
    });

    // Hover = ISOLATE the single nearest line: dim the others, thicken the
    // hovered one, and show only its name + value (not all series at once).
    const dimSeries = (svg: SVGSVGElement, hi: number | null) =>
      svg.querySelectorAll<SVGElement>("[data-sid]").forEach((e) => {
        const on = hi == null || Number(e.dataset.sid) === hi;
        e.style.opacity = on ? "1" : "0.1";
        if (e.tagName === "path") e.style.strokeWidth = hi != null && on ? "2.4" : "";
      });
    // Drop this chart's whole hover state: tooltip + crosshair + series dimming.
    const clearHover = () => {
      dotX = null;
      ACTIVE_HOVER = null;
      hideFloatingTip();
      const svg = svgEl();
      if (!svg) return;
      const c = svg.querySelector(".pg-cross") as SVGLineElement | null;
      if (c) c.style.display = "none";
      dimSeries(svg, null);
    };
    body.addEventListener("pointermove", (ev) => {
      if (ev.pointerType === "touch") return; // touch shows the numbers on a tap / dot drag (above)
      hoverAt(ev);
    });
    // FORK 2026-10-20 (phone): the hover body as a function, so a tap and a dot drag reuse it.
    function hoverAt(ev: { clientX: number; clientY: number }): void {
      if (dragX != null) return;
      const g = DATA.get(key);
      if (!g) return;
      const svg = svgEl();
      if (!svg) return;
      const r = svg.getBoundingClientRect();
      const frac = plotFrac(ev.clientX);
      const cross = svg.querySelector(".pg-cross") as SVGLineElement | null;
      if (frac < 0 || frac > 1) return clearHover();
      const v = win(),
        ts = v.t0 + frac * (v.t1 - v.t0);
      const L = domainOf(g, "left", v.t0, v.t1),
        R = domainOf(g, "right", v.t0, v.t1);
      const yOf = (val: number, axis?: "left" | "right") =>
        MT + yFrac(axis === "right" ? R : L, val) * PH;
      const cyView = ((ev.clientY - r.top) / r.height) * H;
      // nearest series = smallest vertical pixel gap at the cursor's x
      let hi: number | null = null,
        hp: GPoint | null = null,
        hdist = Infinity;
      g.series.forEach((s, si) => {
        const pts = seriesPoints(s);
        let bp: GPoint | null = null;
        for (const p of pts) if (!bp || Math.abs(p.ts - ts) < Math.abs(bp.ts - ts)) bp = p;
        if (!bp) return;
        const d = Math.abs(yOf(bp.value, s.axis) - cyView);
        if (d < hdist) {
          hdist = d;
          hi = si;
          hp = bp;
        }
      });
      if (hi == null || !hp) return clearHover();
      dimSeries(svg, hi);
      const s = g.series[hi],
        col = s.color ?? colorAt(hi);
      if (cross) {
        const x = ML + frac * PW;
        cross.style.display = "";
        cross.setAttribute("x1", String(x));
        cross.setAttribute("x2", String(x));
      }
      const dd = new Date(hp.ts),
        xpix = (ML / W) * r.width + frac * (PW / W) * r.width;
      // VIEWPORT coordinates now — the same anchor as before (8px right of the
      // crosshair, 2px below the chart's top edge, and .pg-svg's box is flush
      // with .pg-body's), but absolute, because the tip lives on <body> and is
      // clamped against the viewport rather than against the chart.
      ACTIVE_HOVER = clearHover;
      showFloatingTip(
        `<div class="pg-tipdate">${dd.getDate()} ${MON[dd.getMonth()]} ${dd.getFullYear()}</div><span class="pg-tiprow"><i style="background:${col}"></i>${esc(s.label)}: <b>${fmtNum(hp.value)}</b></span>`,
        r.left + xpix + 8,
        r.top + 2,
      );
    }
    // A lifted finger leaves the numbers up (the dot stays where it was left); the mouse clears them.
    body.addEventListener("pointerleave", (ev) => {
      if (ev.pointerType !== "touch") clearHover();
    });
  });
}
