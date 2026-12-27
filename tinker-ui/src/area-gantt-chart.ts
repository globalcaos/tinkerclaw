import "./area-gantt-chart.css";
import { savedCopyTime, showSavedNote } from "./offline-cache.js";
import {
  subjectBadgeHtml,
  subjectLook,
  subjectOfAsk,
  subjectTexture,
  type SubjectLook,
} from "./subject-groups.js";

/** The page's subjects as the chart draws them (subjects weave 2026-12-18, tinker-ui/SUBJECTS-WEAVE.md
 * §5): the looks by card id, the Tasks cards with each step's worker and ask time, and the shared focus. */
export type GanttSubjects = {
  looks: ReadonlyMap<string, SubjectLook>;
  cards: readonly {
    id: string;
    steps: readonly { ticket: { key: string } | null; askedAt: number }[];
  }[];
  focus: string | null;
};

type Picture = { at: number; url: string; title: string };
type Cue = { kind: string; at: number; label: string; ref: string | null };
type Segment = {
  id: string;
  ask: string;
  start: number;
  end: number | null;
  status: string;
  domain: string | null;
  /** "transcript": a piece rebuilt from the chat log (no timed run); absent = a recorded run. */
  evidence?: string;
  summary: string;
  model: string | null;
  pictures: Picture[];
  cues?: Cue[];
  open: { session: string; turn: string | null } | null;
};
type Ask = {
  id: string;
  text: string;
  origin: string;
  start: number;
  end: number | null;
  state: string;
  result: string;
  /** The family of this ask (feed addition 2026-12-11); absent in older snapshots. */
  domain?: string | null;
};
export type Strand = {
  id: string;
  kind: string;
  label: string;
  start: number;
  end: number | null;
  status: string;
  domain: string | null;
};
/** One context event of a chat (thalamus economy 2026-12-13, C-wire.md): tool results evicted or the context
 * compacted. Null or an empty record means unknown, never zero. Sizes are context space, not tokens billed. */
export type ContextEvent = {
  at: number;
  action: "eviction" | "compaction";
  reason: string | null;
  before: number | null;
  after: number | null;
  unit: string | null;
  estimated: boolean | null;
  kept: Record<string, number | null>;
  removed: Record<string, number | null>;
  recoverable: boolean | null;
  /** Optional: context freed in tokens (B's n3 for a compaction, n2 for an eviction); same estimate status. */
  freed?: number | null;
  /** What each size counts. Both absent on older records (contextScopes); null means unknown. */
  beforeScope?: ContextScope;
  afterScope?: ContextScope;
};
export type ContextScope = "prompt" | "messages" | null;
export type Lane = {
  id: string;
  kind: string;
  parent?: string;
  childKind?: string;
  title: string;
  state: string;
  domain: string;
  source?: string;
  strands?: Strand[];
  contextEvents?: ContextEvent[];
  firstAt: number;
  lastAt: number;
  asks: Ask[];
  segments: Segment[];
  pending: {
    kind: string;
    title: string;
    detail: string;
    estimateMs: number | null;
    schedule?: "dated" | "unscheduled";
    startAt?: number | null;
    endAt?: number | null;
    notBeforeAt?: number | null;
  }[];
};
export type Feed = {
  planCoverage?: { registered: number; readable: number };
  contract: number;
  area: { name: string };
  range: { from: number; to: number };
  domains: { id: string; name: string; color: string; what: string; workedMs: number }[];
  lanes: Lane[];
  links: {
    id?: string;
    kind: string;
    /** dispatch only: the butler's routing reason, when a record holds it. */
    reason?: string;
    /** report only: the report's title. */
    title?: string;
    from: { lane: string; at: number };
    to: { lane: string; at: number };
    note: string;
    evidence: string;
    group: string | null;
  }[];
  totals: { running: number; waitingOwner: number; pending: number; done: number };
};
export function planNotice(coverage: Feed["planCoverage"], count: number) {
  if (!coverage) return "Plan coverage unavailable.";
  if (coverage.readable < coverage.registered) return "Some registered plans are unavailable.";
  if (!count)
    return coverage.registered
      ? "No upcoming work in the registered plans."
      : "No registered plan for this area.";
  return "";
}
const minute = 60000;
const span = (ms: number) =>
  ms < minute
    ? " <1 min"
    : ms < 60 * minute
      ? `${Math.round(ms / minute)} min`
      : `${+(ms / (60 * minute)).toFixed(1)} h`;
const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
export function planDates(p: Lane["pending"][number]) {
  const dates = [
    p.startAt != null && `Starts ${when(p.startAt)}`,
    p.endAt != null && `Ends ${when(p.endAt)}`,
  ].filter(Boolean);
  return [
    dates.join(" · ") || "Unscheduled",
    p.notBeforeAt != null && `Not before ${when(p.notBeforeAt)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}
// Like gantt.py: compress unworked gaps over forty minutes; keep an independent forecast track.
export function foldedScale(from: number, to: number, work: [number, number][]) {
  const bands: { a: number; b: number; x: number; w: number; fold: boolean }[] = [];
  let cursor = from,
    total = 0;
  function add(a: number, b: number, idle: boolean) {
    if (b <= a) return;
    const fold = idle && b - a > 40 * minute,
      w = fold ? 5 * minute : b - a;
    bands.push({ a, b, x: total, w, fold });
    total += w;
  }
  for (const [s, e] of work.sort((a, b) => a[0] - b[0])) {
    if (e <= cursor || s >= to) continue;
    const a = Math.max(cursor, s),
      b = Math.min(to, e);
    add(cursor, a, true);
    add(a, b, false);
    cursor = b;
  }
  add(cursor, to, true);
  function x(t: number) {
    let lo = 0,
      hi = bands.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (bands[m].b < t) lo = m + 1;
      else hi = m;
    }
    const b = bands[lo];
    return b ? (b.x + (Math.max(0, t - b.a) / (b.b - b.a)) * b.w) / total : 1;
  }
  return { x, bands };
}
// One bar per task (2026-12-11 12:31): what was done, what is still to do, and where the
// butler split work off and merged it back, with the reason for each split. Pictures stay out of it.
type Link = Feed["links"][number];
export type Task = {
  status: "running" | "done" | "todo" | "failed";
  start: number | null;
  end: number;
  why: string;
  /** When the ask behind `why` was sent (the first split, else that ask's start): the time its subject is found by. */
  askAt: number | null;
  split: Link | null;
  merge: Link | null;
  rounds: number;
  turns: number;
  worked: number;
  outcome: string | null;
  counts: Record<string, number>;
  models: string[];
  open: Segment["open"];
};
const OUTCOMES = ["deploy", "merge", "commit", "document"];
// The request behind a split, cut to one sentence: the quoted request when the brief quotes one, else
// the brief without its "who, when:" lead-in.
export function whyLine(text: string) {
  let t = text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^Sent to [^:]{1,80}:\s*/, "");
  const quoted = t.match(/["\u201c]([^"\u201d]{8,})/);
  t = quoted ? quoted[1] : t.replace(/^[^:"]{0,60}?\d{1,2}:\d{2}[^:]*:\s*/, "");
  const sentence = t.match(/^(.{20,}?[.!?])(\s|$)/);
  if (sentence) t = sentence[1];
  return t.length > 140 ? t.slice(0, 139).trimEnd() + "\u2026" : t;
}
export function taskOf(l: Lane, links: Link[], now: number): Task {
  const segs = [...l.segments].sort((a, b) => a.start - b.start),
    last = segs[segs.length - 1],
    running = l.state === "running" || segs.some((s) => s.end == null),
    splits = links
      .filter((k) => k.kind === "dispatch" && k.to.lane === l.id)
      .sort((a, b) => a.from.at - b.from.at),
    merges = links
      .filter((k) => k.kind === "report" && k.from.lane === l.id)
      .sort((a, b) => a.to.at - b.to.at),
    counts: Record<string, number> = {};
  for (const s of segs) {
    for (const c of s.cues ?? []) counts[c.kind] = (counts[c.kind] ?? 0) + 1;
    if (s.pictures.length) counts.picture = (counts.picture ?? 0) + s.pictures.length;
  }
  const briefAsk = l.asks.find(
      (a) => ["butler", "owner"].includes(a.origin) && !a.text.startsWith(">>"),
    ),
    brief = splits[0]?.note ?? briefAsk?.text ?? "";
  return {
    status: running
      ? "running"
      : // To do = asked for and not started; a chat nobody asked anything of is not a task.
        !segs.length &&
          l.lastAt == null &&
          l.state !== "asleep" &&
          (l.asks.length || l.pending.length)
        ? "todo"
        : last && ["failed", "cut"].includes(last.status)
          ? "failed"
          : "done",
    start: segs.length ? segs[0].start : null,
    end: running ? now : Math.max(0, ...segs.map((s) => s.end ?? now)),
    why: whyLine(brief),
    askAt: splits[0]?.from.at ?? briefAsk?.start ?? segs[0]?.start ?? null,
    split: splits[0] ?? null,
    merge: running ? null : (merges[merges.length - 1] ?? null),
    rounds: splits.length,
    turns: segs.length,
    worked: segs.reduce((n, s) => n + ((s.end ?? now) - s.start), 0),
    outcome: OUTCOMES.find((k) => counts[k]) ?? null,
    counts,
    models: [...new Set(segs.map((s) => s.model).filter((m): m is string => !!m))],
    open: last?.open ?? null,
  };
}
export function outcomeLine(counts: Record<string, number>) {
  return [...OUTCOMES, "picture"]
    .filter((k) => counts[k])
    .map((k) => `${counts[k]} ${k}${counts[k] > 1 ? "s" : ""}`)
    .join(" \u00b7 ");
}
// ── Subjects (subjects weave 2026-12-18, tinker-ui/SUBJECTS-WEAVE.md §5): subjects that share a family
// hue are told apart by texture. A bar keeps its family hue and takes its subject's texture and icon; the legend
// gains a row of subject badges.
export const MAX_SUBJECTS = 12;
/** The legend's subjects: one per subject with bars in view, with its bar count, the most recent bar first. */
export function subjectsInView(bars: readonly { subject: string | null; end: number }[]) {
  const by = new Map<string, { id: string; tasks: number; last: number }>();
  for (const b of bars) {
    if (!b.subject) continue;
    const s = by.get(b.subject) ?? { id: b.subject, tasks: 0, last: -Infinity };
    s.tasks++;
    s.last = Math.max(s.last, b.end);
    by.set(b.subject, s);
  }
  return [...by.values()].sort((a, b) => b.last - a.last || (a.id < b.id ? -1 : 1));
}
export const taskWords = (n: number) => `${n} task${n === 1 ? "" : "s"}`;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** A subject badge as an element: subject-groups.ts draws the badges of every view. */
function badgeEl(look: SubjectLook, opts: Parameters<typeof subjectBadgeHtml>[2]) {
  const t = document.createElement("template");
  t.innerHTML = subjectBadgeHtml(look, esc, opts);
  return t.content.firstElementChild as HTMLElement;
}
// ── Families (2026-12-11 18:13): colour is the family and nothing else. A bar takes its family's hue,
// each piece inside it the hue of the ask it served, and state is drawn by fill, stripes or outline.
export const OTHER = "other";
export const BURN = "burn";
export const NEUTRAL = "#968a7a";
export const MAX_FAMILIES = 7;
export type Family = {
  key: string;
  name: string;
  color: string;
  /** Tickets of this family that show in the range (a bar, to do, or pending items). */
  tasks: number;
  /** Open work: running tasks, tasks not started, and pending items. */
  open: number;
  /** The domain ids drawn under this key (more than one for "Other"). */
  members: string[];
};
/** Open work of one ticket: 1 when running, plus its pending items (or 1 when it is to do with none). */
export function laneOpen(l: Pick<Lane, "pending">, t: Pick<Task, "status">) {
  return (t.status === "running" ? 1 : 0) + (l.pending.length || (t.status === "todo" ? 1 : 0));
}
/** The families on screen: at most `max` chips; the smallest by tasks in range fold into "Other" (grey), as do
 * tickets with no known family. Burn-queue lanes are no family: they get their own grey group, no chip. */
export function familiesOf(
  domains: Pick<Feed["domains"][number], "id" | "name" | "color">[],
  lanes: Lane[],
  tasks: Map<string, Pick<Task, "status">>,
  inRange: (l: Lane) => boolean,
  max = MAX_FAMILIES,
) {
  const all = new Map<string, Family>(
    domains.map((d) => [
      d.id,
      {
        key: d.id,
        name: d.name,
        color: d.color,
        tasks: 0,
        open: 0,
        members: [d.id],
      },
    ]),
  );
  const stray: Family = {
    key: OTHER,
    name: "Other",
    color: NEUTRAL,
    tasks: 0,
    open: 0,
    members: [],
  };
  for (const l of lanes) {
    if (l.kind !== "ticket" || l.source === "burn-queue") continue;
    const f = all.get(l.domain) ?? stray,
      t = tasks.get(l.id);
    if (inRange(l)) f.tasks++;
    if (t) f.open += laneOpen(l, t);
  }
  const order = [...all.values()].sort((a, b) => b.tasks - a.tasks || b.open - a.open);
  const strays = stray.tasks > 0 || stray.open > 0;
  const room = order.length + (strays ? 1 : 0) > max ? max - 1 : order.length;
  const keep = order.slice(0, room),
    folded = order.slice(room);
  const list = [...keep];
  if (folded.length || strays) {
    for (const f of folded) {
      stray.tasks += f.tasks;
      stray.open += f.open;
      stray.members.push(f.key);
    }
    list.push(stray);
  }
  const shown = new Set(keep.map((f) => f.key));
  const keyOf = (domain: string | null | undefined) =>
    domain != null && shown.has(domain) ? domain : OTHER;
  const byKey = new Map(list.map((f) => [f.key, f]));
  const color = (key: string) => byKey.get(key)?.color ?? NEUTRAL;
  return {
    list,
    keyOf,
    color,
    /** The hue a domain id is drawn in (folded and unknown ones are grey). */
    hue: (domain: string | null | undefined) => color(keyOf(domain)),
    groupOf: (l: Lane) => (l.source === "burn-queue" ? BURN : keyOf(l.domain)),
  };
}
/** The ticket's asks by family, its own family first: from `asks[].domain`, else from the pieces' families
 * (one per ask) when the feed predates that field. */
export function purity(l: Lane) {
  const counts = new Map<string | null, number>(),
    inc = (k: string | null) => counts.set(k, (counts.get(k) ?? 0) + 1);
  if (l.asks.some((a) => a.domain !== undefined)) for (const a of l.asks) inc(a.domain ?? null);
  else {
    const seen = new Map<string, string | null>();
    for (const s of l.segments) if (!seen.has(s.ask)) seen.set(s.ask, s.domain ?? null);
    for (const v of seen.values()) inc(v);
  }
  return [...counts]
    .map(([domain, n]) => ({ domain, n }))
    .sort((a, b) => +(b.domain === l.domain) - +(a.domain === l.domain) || b.n - a.n);
}
/** "Kitchen and garden 7 of 9 asks · Gantt 2" */
export function purityLine(
  shares: { domain: string | null; n: number }[],
  name: (id: string | null) => string,
) {
  const total = shares.reduce((a, s) => a + s.n, 0);
  return shares
    .map((s, i) =>
      i
        ? `${name(s.domain)} ${s.n}`
        : `${name(s.domain)} ${s.n} of ${total} ask${total === 1 ? "" : "s"}`,
    )
    .join(" · ");
}
/** The family a split sent work to, and whether it is off-family: the dispatched ask (the ticket's first ask
 * at or after the dispatch) belongs to another family than the receiving row; for a ticket→ticket split, the
 * two rows' families differ. Unknown families never count as off. */
export function splitFamily(
  link: Pick<Link, "from" | "to">,
  lane: Lane,
  source: Pick<Lane, "kind" | "domain"> | undefined,
) {
  if (source && source.kind !== "trunk")
    return {
      family: lane.domain,
      off: !!source.domain && !!lane.domain && source.domain !== lane.domain,
    };
  const ask = [...lane.asks].sort((a, b) => a.start - b.start).find((a) => a.start >= link.from.at);
  const family =
    (ask &&
      (ask.domain !== undefined
        ? ask.domain
        : lane.segments.find((s) => s.ask === ask.id)?.domain)) ||
    lane.domain;
  return { family, off: !!family && !!lane.domain && family !== lane.domain };
}
/** Strands stacked in as few tracks as they need (first fit by start). */
export function packStrands(strands: Strand[], now: number) {
  const ends: number[] = [];
  return [...strands]
    .sort((a, b) => a.start - b.start)
    .map((s) => {
      let track = ends.findIndex((e) => e <= s.start);
      if (track < 0) track = ends.push(0) - 1;
      ends[track] = s.end ?? now;
      return { strand: s, track };
    });
}
/** The most strands running at once and the middle of the first stretch where that happens. */
export function widestOverlap(spans: { start: number; end: number | null }[], now: number) {
  const ev = spans
    .flatMap((s) => [
      [s.start, 1],
      [s.end ?? now, -1],
    ])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let n = 0,
    best = 0,
    at = 0;
  ev.forEach(([t, d], i) => {
    n += d;
    if (n > best) {
      best = n;
      at = (t + (ev[i + 1]?.[0] ?? t)) / 2;
    }
  });
  return { n: best, at };
}
/** How many workers ran at once (pieces + strands), per family, as steps between change points. */
export function widthSteps(spans: { start: number; end: number; key: string }[]) {
  const points = [...new Set(spans.flatMap((s) => [s.start, s.end]))].sort((a, b) => a - b);
  const steps: { a: number; b: number; by: Map<string, number>; n: number }[] = [];
  let max = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i],
      b = points[i + 1],
      by = new Map<string, number>();
    let n = 0;
    for (const s of spans)
      if (s.start <= a && s.end >= b) {
        by.set(s.key, (by.get(s.key) ?? 0) + 1);
        n++;
      }
    if (n) steps.push({ a, b, by, n });
    max = Math.max(max, n);
  }
  return { steps, max };
}
/** Light or dark ink for text and icons on a hue, by relative luminance. */
export function inkFor(hex: string) {
  const v = hex.replace("#", "");
  const c = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255);
  const [r, g, b] = c.map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Contrast against near-white (#fffaf0) vs dark wood (#2b2118): pick the larger.
  return 1.05 / (lum + 0.05) >= (lum + 0.05) / 0.0655 ? "#fffaf0" : "#2b2118";
}
/** Mix a hue toward another colour (0 = the hue, 1 = the other). */
/** A computed colour as #rrggbb; anything else (empty, rgb(), a name) gives the fallback. */
export function hexOr(value: string, fallback: string) {
  const v = value.trim();
  return /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;
}
export function mix(hex: string, toward: string, k: number) {
  const p = (h: string) => [0, 2, 4].map((i) => parseInt(h.replace("#", "").slice(i, i + 2), 16));
  const a = p(hex),
    b = p(toward);
  return (
    "#" +
    a
      .map((x, i) =>
        Math.round(x + (b[i] - x) * k)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
// The icon at the end of a task bar: the strongest thing it produced, proved by a recorded result.
const CUE_ICONS: Record<string, string> = {
  commit:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 8h4M11 8h4"/><circle cx="8" cy="8" r="3"/></svg>',
  merge:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="3" r="1.6"/><circle cx="4" cy="13" r="1.6"/><circle cx="12" cy="8" r="1.6"/><path d="M4 4.6v6.8M4 5.5c0 2.5 2 2.5 6.4 2.5"/></svg>',
  deploy:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2l3.5 4H9.5v4h-3V6H4.5z"/><path d="M3 13h10"/></svg>',
  document:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5h5l3 3v10H4z"/><path d="M9 1.5v3h3M6 8.5h4M6 11h4"/></svg>',
};
export function cueIcon(kind: string) {
  const i = document.createElement("i");
  i.className = "ag-cue-icon " + kind;
  i.innerHTML = CUE_ICONS[kind] ?? "";
  return i;
}
// ── Context events (thalamus economy 2026-12-13): a mark on the chat's row where its context was cut down.
// The publisher sends words from a fixed vocabulary (context-contract.md); this map gives each its plain name.
// A key not in the map shows as its own words only when it is a plain token; anything else shows as "unlisted",
// so no free text from a record reaches the page.
export const CONTEXT_WORDS: Record<string, string> = {
  eviction: "Old tool results dropped",
  compaction: "Context compacted",
  tokens: "tokens",
  // Reasons (C-feed-checks.md, from context-contract.md).
  auto: "context near its limit",
  manual: "asked by hand (/compact)",
  "cli-internal": "the CLI's own compaction",
  "pi-auto": "automatic compaction",
  queued: "queued compaction",
  overflow: "context overflow",
  timeout: "timeout",
  evict: "eviction",
  preemptive: "before the limit (preemptive)",
  "cache-cold": "prompt cache gone cold",
};
/** Keys inside kept/removed (C-feed-checks.md): token keys are always estimates; the rest are counts. */
export const CONTEXT_KEYS: Record<string, { name: string; tokens: boolean }> = {
  systemTokens: { name: "system part", tokens: true },
  toolResultTokens: { name: "tool-result text", tokens: true },
  conversationTokens: { name: "conversation", tokens: true },
  injectedTokens: { name: "injected text", tokens: true },
  tokens: { name: "tool-result text", tokens: true },
  toolResults: { name: "tool results", tokens: false },
  trimmed: { name: "cut to head and tail", tokens: false },
  cleared: { name: "replaced by a placeholder", tokens: false },
};
export const CONTEXT_NOTE = "Context space in the chat, not tokens billed or saved.";
export function contextWord(key: string | null | undefined) {
  if (key == null || key === "") return null;
  const k = String(key);
  if (Object.prototype.hasOwnProperty.call(CONTEXT_WORDS, k)) return CONTEXT_WORDS[k];
  return /^[a-z][a-z0-9]*([_.-][a-z0-9]+){0,5}$/i.test(k) && k.length <= 40
    ? k.replace(/[_.-]+/g, " ")
    : "unlisted";
}
const num = (n: number) => n.toLocaleString("en");
const estWord = (e: boolean | null) =>
  e === true ? " (estimate)" : e === false ? " (measured)" : " (estimate or measure unknown)";
/** What the two sizes count. A record with neither field is read by what wrote it: the CLI's compaction
 * measures the whole prompt before and the messages after; a manual one is known to be that only when it
 * carries the CLI record's estimates. An eviction measures the messages both times. */
export function contextScopes(e: ContextEvent): { before: ContextScope; after: ContextScope } {
  const known = (v: ContextScope | undefined) => (v === "prompt" || v === "messages" ? v : null);
  if (e.beforeScope !== undefined || e.afterScope !== undefined)
    return { before: known(e.beforeScope), after: known(e.afterScope) };
  if (e.action === "eviction") return { before: "messages", after: "messages" };
  const cli =
    e.reason === "cli-internal" ||
    e.reason === "auto" ||
    e.kept?.systemTokens != null ||
    ["toolResultTokens", "conversationTokens", "injectedTokens"].some(
      (k) => e.removed?.[k] != null,
    );
  return cli ? { before: "prompt", after: "messages" } : { before: null, after: null };
}
/** Only two sizes of one known scope may be subtracted or joined by an arrow. */
const comparable = (e: ContextEvent) => {
  const s = contextScopes(e);
  return s.before != null && s.before === s.after;
};
const SCOPE_WORDS = { prompt: "whole prompt", messages: "messages only" };
/** "120,000 → 40,000 tokens (estimate)", or two labelled sizes when they count different or unknown things. */
export function contextSize(e: ContextEvent) {
  const side = (n: number | null) => (n == null ? "unknown" : num(n));
  if (e.before == null && e.after == null) return "Size before and after unknown";
  const unit = contextWord(e.unit) ?? "units unknown";
  if (comparable(e))
    return `Size ${side(e.before)} → ${side(e.after)} ${unit}${estWord(e.estimated)}`;
  const s = contextScopes(e),
    one = (name: string, n: number | null, scope: ContextScope) =>
      `${name} (${scope ? SCOPE_WORDS[scope] : "scope unknown"}): ${n == null ? "unknown" : `${num(n)} ${unit}`}`;
  return `${one("Before", e.before, s.before)} · ${one("After", e.after, s.after)}${estWord(e.estimated)}`;
}
/** "Freed about 80,000 tokens of context (estimate)", or "" when the feed has no figure. */
export function contextFreed(e: ContextEvent) {
  return e.freed == null || !comparable(e)
    ? ""
    : `Freed ${num(e.freed)} tokens of context${estWord(e.estimated)}`;
}
/** "tool results 4 · conversation ~9,000 tokens (estimated)"; an empty record is "unknown", never none. */
export function contextCounts(
  rec: Record<string, number | null> | null | undefined,
  skip: string[] = [],
) {
  const entries = Object.entries(rec ?? {}).filter(([k]) => !skip.includes(k));
  if (!entries.length) return "unknown";
  return entries
    .map(([k, v]) => {
      const key = Object.prototype.hasOwnProperty.call(CONTEXT_KEYS, k) ? CONTEXT_KEYS[k] : null,
        name = key?.name ?? contextWord(k);
      if (v == null) return `${name} unknown`;
      return key?.tokens ? `${name} ~${num(v)} tokens (estimated)` : `${name} ${num(v)}`;
    })
    .join(" · ");
}
/** Removed keys not shown, so an eviction's freed figure is not said twice. */
const removedSkip = (e: ContextEvent) =>
  e.action === "eviction" && contextFreed(e) ? ["tokens"] : [];
/** The kept system part is in a whole-prompt size and not in a messages-only one: say so. */
function contextKept(e: ContextEvent) {
  const s = contextScopes(e),
    outside = e.kept?.systemTokens != null && s.before === "prompt" && s.after === "messages";
  return `${contextCounts(e.kept)}${outside ? " (outside the after size)" : ""}`;
}
export function contextRecover(r: boolean | null) {
  return r === true
    ? "Recoverable: the originals are kept"
    : r === false
      ? "Not recoverable"
      : "Recoverable: unknown";
}
/** The card lines for one event, full detail. */
export function contextLines(e: ContextEvent) {
  return [
    `${contextWord(e.action)} · ${when(e.at)}`,
    `Why: ${contextWord(e.reason) ?? "not recorded"}`,
    contextSize(e),
    contextFreed(e),
    `Kept: ${contextKept(e)}`,
    `Removed: ${contextCounts(e.removed, removedSkip(e))}`,
    contextRecover(e.recoverable),
  ].filter(Boolean);
}
/** One short line for an event inside a crowded mark. */
export function contextShort(e: ContextEvent) {
  return [
    `${when(e.at)} ${e.action === "eviction" ? "dropped" : "compacted"}`,
    contextWord(e.reason) ?? "why not recorded",
    contextSize(e).replace(/^Size /, ""),
    contextFreed(e).replace(/^Freed/, "freed"),
    `kept ${contextKept(e)}`,
    `removed ${contextCounts(e.removed, removedSkip(e))}`,
    contextRecover(e.recoverable).replace("Recoverable: the originals are kept", "recoverable"),
  ]
    .filter(Boolean)
    .join(" · ");
}
/** Events closer than `gap` pixels share one mark. Nothing is merged or dropped: equal events stay two events. */
export function contextClusters(events: ContextEvent[], px: (t: number) => number, gap = 10) {
  const out: { x: number; events: ContextEvent[] }[] = [];
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    const x = px(e.at),
      last = out[out.length - 1];
    if (last && x - px(last.events[last.events.length - 1].at) < gap) last.events.push(e);
    else out.push({ x, events: [e] });
  }
  return out;
}
/** The mark's shape: eviction, compaction, or mixed when one mark holds both. */
export function contextKind(events: Pick<ContextEvent, "action">[]) {
  const kinds = new Set(events.map((e) => e.action));
  return kinds.size === 1 ? [...kinds][0] : "mixed";
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}
export function mountAreaGantt(
  host: HTMLElement,
  areaId: string,
  /** The house token for the gateway's route (megachat-api-headers.ts); the page server needs none. */
  authHeaders: () => Record<string, string>,
  openSession: (session: string, turn: string | null) => void,
  /** The page's subjects, read at every draw; absent = bars draw as before the weave. */
  subjects?: () => GanttSubjects | undefined,
): (() => void) & { repaint: () => void } {
  const root = el("section", "ag-chart"),
    tip = el("aside", "ag-tip");
  tip.hidden = true;
  host.append(root);
  document.body.append(tip);
  let copyAt: number | null = null; // phone app offline: the time of the saved answer drawn
  let data: Feed | undefined,
    preset = "week",
    sort = "recent",
    quiet = false,
    focus: string | null = null,
    allSubjects = false,
    zoom = 1,
    offset = 0,
    aborted = false,
    seq = 0,
    ctrl: AbortController | undefined,
    frame = 0;
  // On a touch screen a tap shows a bar's card and a second tap opens its chat; Back closes an open card first.
  let lastPointer = "mouse",
    tipFor: Element | null = null,
    pinned = false;
  root.addEventListener(
    "pointerdown",
    (e) => {
      lastPointer = e.pointerType;
      if (tipFor && !tipFor.contains(e.target as Node)) hide();
    },
    true,
  );
  root.addEventListener("keydown", () => (lastPointer = "key"), true);
  const back = (event: Event) => {
    if (tip.hidden) return;
    close();
    event.preventDefault();
  };
  window.addEventListener("area-gantt-back", back);
  // A pinned card (context marks) scrolls and takes focus; it closes on Back, Escape, Tab or a press outside.
  const outside = (e: Event) => {
    const at = e.target as Node;
    if (pinned && !tip.contains(at) && !tipFor?.contains(at)) hide();
  };
  const keys = (e: KeyboardEvent) => {
    if (!pinned || (e.key !== "Escape" && !(e.key === "Tab" && e.target === tip))) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", keys, true);
  const expanded = new Set<string>();
  let drag: { x: number; offset: number; width: number; range: number } | null = null,
    suppress = false,
    feedRange = 0,
    trackEl: HTMLElement | null = null,
    pinch: { dist: number; zoom: number } | null = null;
  /** Where a screen x falls on the time track, 0 (left) to 1 (right). */
  const atX = (clientX: number) => {
    const rect = trackEl?.getBoundingClientRect();
    return rect && rect.width ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0.5;
  };
  /** Zoom to `z` keeping the time under `at` in place: from the feed's whole span down to ten minutes. */
  const zoomAt = (z: number, at: number) => {
    if (!feedRange) return;
    const next = Math.max(1, Math.min(Math.max(1, feedRange / (10 * minute)), z));
    offset += (feedRange / zoom - feedRange / next) * (1 - at);
    zoom = next;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  };
  // Two fingers pinch time around their middle; one finger keeps panning and scrolling as before.
  const fingers = (e: TouchEvent) => {
    const [a, b] = [e.touches[0], e.touches[1]];
    return {
      dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
      mid: (a.clientX + b.clientX) / 2,
    };
  };
  // A redraw detaches the touched elements, and the browser keeps sending the gesture to them; a detached
  // element no longer bubbles to window. So the move and end listeners sit on the touched elements themselves.
  const held = new Set<EventTarget>();
  const release = () => {
    for (const t of held) {
      t.removeEventListener("touchmove", pinchMove as EventListener);
      t.removeEventListener("touchend", pinchEnd as EventListener);
      t.removeEventListener("touchcancel", pinchEnd as EventListener);
    }
    held.clear();
  };
  const pinchStart = (e: TouchEvent) => {
    if (e.touches.length !== 2 || !(e.target as Element).closest?.(".ag-scroll")) return;
    drag = null;
    suppress = true;
    pinch = { dist: Math.max(1, fingers(e).dist), zoom };
    release();
    for (const t of [e.touches[0].target, e.touches[1].target]) {
      if (held.has(t)) continue;
      held.add(t);
      t.addEventListener("touchmove", pinchMove as EventListener, { passive: false });
      t.addEventListener("touchend", pinchEnd as EventListener);
      t.addEventListener("touchcancel", pinchEnd as EventListener);
    }
  };
  const pinchMove = (e: TouchEvent) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const f = fingers(e);
    zoomAt(pinch.zoom * (f.dist / pinch.dist), atX(f.mid));
  };
  const pinchEnd = (e: TouchEvent) => {
    if (pinch && e.touches.length < 2) {
      pinch = null;
      release();
      setTimeout(() => (suppress = false), 0);
    }
  };
  root.addEventListener("touchstart", pinchStart, { passive: true });
  // A new skin repaints the chart at once: the theme rewrites :root's variables and the body's classes.
  const skinKey = () =>
    [
      document.documentElement.style.getPropertyValue("--surface"),
      document.body.classList.contains("look-themed"),
      document.body.classList.contains("look-light"),
    ].join("|");
  let skinWas = skinKey();
  const reskin = new MutationObserver(() => {
    const k = skinKey();
    if (k === skinWas) return;
    skinWas = k;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  });
  reskin.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
  reskin.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  const hide = () => {
    tip.hidden = true;
    tipFor = null;
    pinned = false;
    tip.classList.remove("pinned");
    tip.removeAttribute("tabindex");
  };
  /** Hide, and give the keyboard back to the mark when the card held it (without reopening it). */
  const close = () => {
    const from = tipFor as HTMLElement | null,
      held = document.activeElement === tip;
    hide();
    if (!held || !from?.isConnected) return;
    from.focus({ preventScroll: true });
    hide();
  };
  function card(
    target: Element,
    title: string,
    lines: string[],
    click?: () => void,
    extra: () => HTMLElement[] = () => [],
    pins = false,
    /** Drawn under the title, above the lines (a bar's subject badge). */
    lead: () => HTMLElement[] = () => [],
  ) {
    const show = (x: number, y: number) => {
      hide();
      tip.replaceChildren(
        el("strong", "", title),
        ...lead(),
        ...lines.filter(Boolean).map((s) => el("div", "", s)),
        ...extra(),
      );
      tip.hidden = false;
      tipFor = target;
      tip.style.left = Math.max(4, Math.min(innerWidth - tip.offsetWidth - 6, x + 12)) + "px";
      tip.style.top = Math.max(4, Math.min(innerHeight - tip.offsetHeight - 6, y + 12)) + "px";
      tip.scrollTop = 0;
    };
    const below = () => {
      const r = target.getBoundingClientRect();
      show(r.left, r.bottom);
    };
    target.addEventListener("pointerenter", (e) => {
      const p = e as PointerEvent;
      if (p.pointerType !== "touch" && !pinned) show(p.clientX, p.clientY);
    });
    target.addEventListener("pointerleave", (e) => {
      if ((e as PointerEvent).pointerType !== "touch" && !pinned) hide();
    });
    target.addEventListener("focus", () => {
      if (lastPointer !== "touch") below();
    });
    target.addEventListener("blur", () => {
      if (lastPointer !== "touch" && !pinned) hide();
    });
    target.addEventListener("click", () => {
      if (suppress) return;
      if (pins) {
        if (!pinned || tipFor !== target) below();
        pinned = true;
        tip.classList.add("pinned");
        tip.tabIndex = 0;
        tip.focus({ preventScroll: true });
        return;
      }
      if (lastPointer === "touch" && tipFor !== target) {
        below();
        return;
      }
      click?.();
    });
  }
  const button = (txt: string, fn: () => void, active = false) => {
    const b = el("button", active ? "selected" : "", txt);
    b.type = "button";
    b.onclick = fn;
    return b;
  };
  async function load() {
    const n = ++seq;
    ctrl?.abort();
    ctrl = new AbortController();
    try {
      const r = await fetch(`/api/gantt/area/${encodeURIComponent(areaId)}?range=${preset}`, {
        signal: ctrl.signal,
        credentials: "same-origin",
        mode: "same-origin",
        headers: { ...authHeaders(), "X-Tinker-Action": "gantt-area" },
        cache: "no-store",
      });
      if (!r.ok) throw Error("Timeline unavailable");
      const d: Feed = await r.json();
      if (d.contract !== 1 || !Array.isArray(d.lanes)) throw Error("Timeline unavailable");
      if (n === seq && !aborted) {
        data = d;
        copyAt = savedCopyTime(r);
        draw();
      }
    } catch (e) {
      if (n !== seq || aborted) return;
      if (!(e instanceof DOMException && e.name === "AbortError"))
        console.error("Area timeline", e);
      data = undefined;
      root.replaceChildren();
      hide();
      const err = el("p", "ag-error", "Timeline unavailable. ");
      err.append(button("Retry", load));
      root.prepend(err);
    }
  }
  function draw() {
    if (!data) return;
    const d = data,
      now = Date.now(),
      end = Math.max(d.range.from + 1, d.range.to, ...(d.totals.running ? [now] : [])),
      range = end - d.range.from,
      width = range / zoom;
    feedRange = range;
    offset = Math.max(0, Math.min(range - width, offset));
    const to = end - offset,
      from = to - width;
    // The phone scrolls the chart itself. Rebuilding the rows can reset both scrollports.
    const chartTop = root.scrollTop,
      chartLeft = root.scrollLeft,
      boardScroll = root.querySelector(".ag-scroll"),
      boardTop = boardScroll?.scrollTop ?? 0,
      boardLeft = boardScroll?.scrollLeft ?? 0;
    hide();
    root.replaceChildren();
    const head = el("header", "ag-head");
    head.append(el("small", "", "WORK HISTORY"), el("h2", "", d.area.name));
    const metrics = el("div", "ag-metrics");
    for (const [v, k] of [
      [d.totals.running, "Running now"],
      [d.totals.waitingOwner, "Waiting for you"],
      [d.totals.pending, "Pending"],
      [d.totals.done, "Done"],
    ]) {
      const m = el("span");
      m.append(el("b", "", String(v)), document.createTextNode(String(k)));
      metrics.append(m);
    }
    head.append(metrics);
    root.append(head);
    const phone = document.body.classList.contains("phone");
    const domains = new Map(d.domains.map((v) => [v.id, v]));
    const tools = el("nav", "ag-tools");
    for (const [k, t] of [
      ["today", "Today"],
      ["3d", "3 days"],
      ["week", "Week"],
      ["all", "All"],
    ])
      tools.append(
        button(
          t,
          () => {
            preset = k;
            offset = 0;
            zoom = 1;
            void load();
          },
          k === preset,
        ),
      );
    const sel = el("select");
    sel.ariaLabel = "Sort tasks";
    for (const [k, t] of [
      ["recent", "Recent first"],
      ["start", "By start"],
    ]) {
      const o = el("option", "", t);
      o.value = k;
      sel.append(o);
    }
    sel.value = sort;
    sel.onchange = () => {
      sort = sel.value;
      draw();
    };
    if (phone) {
      const zoomBy = (f: number) => () => zoomAt(zoom * f, 0.5);
      const out = button("−", zoomBy(1 / 1.6)),
        inn = button("+", zoomBy(1.6));
      out.ariaLabel = "Zoom out";
      inn.ariaLabel = "Zoom in";
      tools.append(sel, out, inn, el("small", "", "Pinch to zoom · drag to pan"));
    } else
      tools.append(sel, el("small", "", "Sideways wheel or Shift+wheel to zoom · drag to pan"));
    const notice = planNotice(
      d.planCoverage,
      d.lanes.reduce((n, l) => n + l.pending.filter((p) => p.kind === "planned").length, 0),
    );
    const work: [number, number][] = [];
    for (const l of d.lanes) for (const s of l.segments) work.push([s.start, s.end ?? now]);
    const scale = foldedScale(from, to, work),
      x = (t: number) => scale.x(t) * 100;
    const tasks = new Map(d.lanes.map((l) => [l.id, taskOf(l, d.links, now)]));
    const lanesById = new Map(d.lanes.map((l) => [l.id, l]));
    const rows: Lane[] = [],
      children = new Map<string, Lane[]>(),
      shows = (t: Task) => t.start != null && t.start <= to && t.end >= from;
    // Ranked over the feed's range, not the zoomed view, so chips and groups keep their place while zooming.
    const fams = familiesOf(d.domains, d.lanes, tasks, (l) => {
      const t = tasks.get(l.id)!;
      return (
        (t.start != null && t.start <= end && t.end >= d.range.from) ||
        t.status === "todo" ||
        l.pending.length > 0
      );
    });
    if (focus && !fams.list.some((f) => f.key === focus)) focus = null;
    const famName = (id: string | null) =>
      id == null ? "No family" : (domains.get(id)?.name ?? id);
    const laneHue = (l: Lane) =>
      l.kind === "trunk" || l.source === "burn-queue" ? NEUTRAL : fams.hue(l.domain);
    // Tints mix toward the chart's own paper and ink, which follow the Tinker skin (look-themed).
    const skin = getComputedStyle(root),
      paper = hexOr(skin.getPropertyValue("--paper"), "#fcf7ed"),
      dark = document.body.classList.contains("look-themed")
        ? hexOr(skin.getPropertyValue("--wood"), "#2b1d10")
        : "#2b1d10";
    const paint = (e: HTMLElement | SVGElement, hue: string) => {
      e.style.setProperty("--hue", hue);
      e.style.setProperty("--edge", mix(hue, dark, 0.28));
      e.style.setProperty("--tint", mix(hue, paper, 0.55));
      e.style.setProperty("--ink", inkFor(hue));
      e.style.setProperty("--wash", mix(hue, paper, 0.84));
    };
    // The page's subjects and its one shared focus (app.ts subjectFocusNow); bars and badges draw from them.
    const subj = subjects?.(),
      subjectFocus = subj?.focus ?? null,
      subjectBars: { subject: string | null; end: number }[] = [];
    // The legend acts: a chip per family with its open work; a click shows that family alone (the rest dimmed).
    const legend = el("div", "ag-families");
    legend.setAttribute("role", "toolbar");
    legend.ariaLabel = "Families";
    for (const f of fams.list) {
      const chip = button(
        "",
        () => {
          focus = focus === f.key ? null : f.key;
          draw();
          // Bring the chosen family's group into view, just under the butler's row.
          const sc = root.querySelector<HTMLElement>(".ag-scroll"),
            band =
              focus && root.querySelector<HTMLElement>(`.ag-band[data-fam="${CSS.escape(focus)}"]`),
            butler = root.querySelector<HTMLElement>(".ag-trunk");
          if (sc && band) {
            if (sc.scrollHeight > sc.clientHeight + 1)
              sc.scrollTop = Math.max(
                0,
                band.offsetTop - (butler ? butler.offsetTop + butler.offsetHeight : 0),
              );
            // The phone scrolls the whole chart, not the board.
            else
              root.scrollTop +=
                band.getBoundingClientRect().top - root.getBoundingClientRect().top - 8;
          }
        },
        focus === f.key,
      );
      chip.className = "ag-fam" + (focus === f.key ? " selected" : "");
      chip.setAttribute("aria-pressed", String(focus === f.key));
      paint(chip, f.color);
      chip.append(el("i"), el("span", "", f.name), el("b", "", String(f.open)));
      chip.title =
        `${f.name}: ${f.open} open (running, to do and pending)` +
        (f.members.length > 1 ? ` · ${f.members.map(famName).join(", ")}` : "");
      legend.append(chip);
    }
    if (focus) legend.append(button("Show all", () => ((focus = null), draw())));
    root.append(legend);
    const key = el("div", "ag-key");
    for (const [k, t] of [
      ["done", "Done"],
      ["running", "Running"],
      ["todo", "To do"],
      ["failed", "Failed"],
      ["strand", "Sub-agents"],
      ["ctx-eviction", "Old tool results dropped"],
      ["ctx-compaction", "Context compacted"],
    ]) {
      const item = el("span", "ag-key-" + k);
      item.append(el("i"), document.createTextNode(t));
      key.append(item);
    }
    root.append(key, tools);
    if (notice) root.append(el("p", "ag-plan-notice", notice));
    for (const l of d.lanes)
      if (l.parent) {
        const a = children.get(l.parent) || [];
        a.push(l);
        children.set(l.parent, a);
      }
    const add = (l: Lane) => {
      rows.push(l);
      if (expanded.has(l.id)) children.get(l.id)?.forEach(add);
    };
    // Grouped by family; inside a group running first, then work not started, then what is done.
    const order = { running: 0, todo: 1, failed: 2, done: 2 };
    const groupRank = new Map(
      [...fams.list.map((f) => f.key), OTHER, BURN].map((k, i) => [k, i] as const),
    );
    const tickets = d.lanes
      .filter((l) => l.kind === "ticket")
      .sort((a, b) => {
        const ta = tasks.get(a.id)!,
          tb = tasks.get(b.id)!;
        return (
          groupRank.get(fams.groupOf(a))! - groupRank.get(fams.groupOf(b))! ||
          order[ta.status] - order[tb.status] ||
          (sort === "start" ? (ta.start ?? 0) - (tb.start ?? 0) : tb.end - ta.end)
        );
      });
    d.lanes.filter((l) => l.kind === "trunk").forEach(add);
    let hidden = 0;
    const bands = new Map<string, string>();
    let lastGroup = "";
    // A chat with context events in view keeps its row even when it has no piece of work there.
    const ctxIn = (l: Lane) => (l.contextEvents ?? []).some((e) => e.at >= from && e.at <= to);
    for (const l of tickets) {
      const t = tasks.get(l.id)!;
      if (!shows(t) && t.status !== "todo" && !l.pending.length && !ctxIn(l)) {
        hidden++;
        if (!quiet) continue;
      }
      const g = fams.groupOf(l);
      if (g !== lastGroup) bands.set(l.id, (lastGroup = g));
      add(l);
    }
    const scroll = el("div", "ag-scroll"),
      board = el("div", "ag-board");
    scroll.append(board);
    root.append(scroll);
    let zebra = 0;
    const row = (label: HTMLElement) => {
      const r = el("div", "ag-row"),
        track = el("div", "ag-track"),
        future = el("div", "ag-future");
      r.append(label, track, future);
      board.append(r);
      return { r, track, future };
    };
    const axis = row(el("small", "ag-label", phone ? "TASK" : "TASK · WHY IT WAS SPLIT OFF"));
    axis.r.classList.add("ag-axis");
    const tickCount = Math.max(2, Math.floor(axis.track.clientWidth / (phone ? 80 : 125)));
    const nearNow = now >= from && Math.abs(now - to) < minute;
    for (let n = 0; n <= tickCount; n++) {
      const pos = n / tickCount;
      let low = from,
        high = to;
      for (let j = 0; j < 40; j++) {
        const mid = (low + high) / 2;
        if (scale.x(mid) < pos) low = mid;
        else high = mid;
      }
      const tick = el(
        "small",
        "ag-tick",
        n === tickCount && nearNow
          ? "NOW"
          : phone
            ? new Date(Math.round(high)).toLocaleString(
                undefined,
                width > 36 * 60 * minute
                  ? { month: "short", day: "numeric" }
                  : { hour: "2-digit", minute: "2-digit" },
              )
            : when(Math.round(high)),
      );
      tick.style.left = pos * 100 + "%";
      tick.style.transform = `translateX(${-pos * 100}%)`;
      axis.track.append(tick);
    }
    axis.future.textContent = phone ? "TO DO" : "TO DO NEXT";
    const ns = "http://www.w3.org/2000/svg";
    const w = axis.track.clientWidth,
      px = (t: number) => (w * x(t)) / 100;
    const clip = (t: number) => Math.max(0, Math.min(100, x(Math.max(from, Math.min(to, t)))));
    // How wide the work ran: workers at once (pieces + sub-agent strands), stacked by family hue.
    {
      const spans: { start: number; end: number; key: string }[] = [];
      for (const l of d.lanes) {
        if (l.kind === "trunk") continue;
        for (const s of l.segments)
          spans.push({
            start: s.start,
            end: s.end ?? now,
            key: fams.keyOf(s.domain),
          });
        for (const s of l.strands ?? [])
          spans.push({
            start: s.start,
            end: s.end ?? now,
            key: fams.keyOf(s.domain ?? l.domain),
          });
      }
      const inView = spans
        .filter((s) => s.end > from && s.start < to)
        .map((s) => ({
          ...s,
          start: Math.max(from, s.start),
          end: Math.min(to, s.end),
        }));
      const { steps, max } = widthSteps(inView);
      const strip = row(el("small", "ag-label", phone ? "AT ONCE" : "WORKERS AT ONCE"));
      strip.r.classList.add("ag-strip");
      if (max) {
        const g = document.createElementNS(ns, "svg"),
          h = 20,
          unit = h / max,
          keys = [...fams.list.map((f) => f.key), OTHER];
        g.setAttribute("viewBox", `0 0 ${Math.max(1, w)} ${h}`);
        g.setAttribute("preserveAspectRatio", "none");
        for (const s of steps) {
          let y = h;
          for (const k of keys) {
            const n = s.by.get(k);
            if (!n) continue;
            const rect = document.createElementNS(ns, "rect");
            rect.setAttribute("x", String(px(s.a)));
            rect.setAttribute("width", String(Math.max(0.5, px(s.b) - px(s.a))));
            rect.setAttribute("y", String((y -= n * unit)));
            rect.setAttribute("height", String(n * unit));
            rect.setAttribute("fill", fams.color(k));
            rect.dataset.fam = k;
            if (focus && k !== focus) rect.classList.add("dim");
            g.append(rect);
          }
        }
        strip.track.append(g);
        strip.future.textContent = `max ${max}`;
        card(strip.track, "Workers at once", [
          "Pieces of work and sub-agents running at the same time, in their family's colour.",
          `At most ${max} at once in this view.`,
        ]);
      }
    }
    const chipMin = Math.min(220, Math.round(8 + 30 * Math.log2(zoom)));
    const maxPlan = Math.max(
      1,
      ...rows.map((l) => l.pending.reduce((a, p) => a + (p.estimateMs || 0), 0)),
    );
    const rowEls = new Map<string, HTMLElement>();
    for (const l of rows) {
      const kids = children.get(l.id),
        t = tasks.get(l.id)!,
        trunk = l.kind === "trunk",
        group = trunk ? "" : fams.groupOf(l),
        // The subject of the ask this bar answers (burn rows and the butler have none).
        sid =
          subj && !trunk && l.source !== "burn-queue"
            ? subjectOfAsk(subj.cards, l.id, t.askAt ?? t.start ?? NaN)
            : null,
        // FORK 2026-12-22 (one colour per topic, owner 09:19): a bar that answers a topic is drawn in the topic's
        // colour, the same as its chip, Docket card and Workers badge; the rest keep the family hue.
        hue = sid ? subjectLook(sid, subj!.looks).color : laneHue(l),
        dim =
          (!!focus && !trunk && group !== focus) ||
          (!!subjectFocus && !trunk && sid !== subjectFocus),
        label = button(
          `${kids?.length ? (expanded.has(l.id) ? "▾ " : "▸ ") : ""}${l.title}`,
          () => {
            if (kids?.length) {
              expanded.has(l.id) ? expanded.delete(l.id) : expanded.add(l.id);
              draw();
            } else if (t.open) openSession(t.open.session, t.open.turn);
          },
        );
      const bandKey = bands.get(l.id);
      if (bandKey) {
        const f = fams.list.find((v) => v.key === bandKey),
          band = el("div", "ag-band");
        paint(band, bandKey === BURN ? NEUTRAL : fams.color(bandKey));
        band.dataset.fam = bandKey;
        band.append(el("span", "", bandKey === BURN ? "Burn queue" : (f?.name ?? "Other")));
        band.classList.toggle("ag-dim", !!focus && bandKey !== focus);
        board.append(band);
        zebra = 0;
      }
      label.className = "ag-label";
      const shares = trunk || l.source === "burn-queue" ? [] : purity(l),
        pure = shares.length ? purityLine(shares, famName) : "";
      if (shares.length) {
        const mark = el("span", "ag-purity");
        for (const s of shares) {
          const part = el("i");
          part.style.flexGrow = String(s.n);
          part.style.background = fams.hue(s.domain);
          mark.append(part);
        }
        mark.addEventListener("click", (e) => {
          if (lastPointer === "touch") e.stopPropagation();
        });
        label.prepend(mark);
        card(mark, l.title, [pure, "Asks of this ticket by family, its own first."]);
      }
      label.append(
        el(
          "small",
          "",
          trunk ? "The butler: splits work into tasks and merges the results" : t.why || l.state,
        ),
      );
      let cell: HTMLElement = label;
      if (kids?.some((child) => child.childKind === "phase")) {
        cell = el("div", "ag-board-owner");
        const link = el("a", "ag-board-link", "Open build board");
        link.href = `/api/gantt/view?${new URLSearchParams({ session: l.id })}`;
        link.target = "_blank";
        link.rel = "noopener";
        cell.append(label, link);
      }
      const { r, track, future } = row(cell);
      rowEls.set(l.id, r);
      paint(r, hue);
      r.classList.toggle("ag-alt", !trunk && zebra++ % 2 === 1);
      r.classList.toggle("ag-dim", dim);
      r.classList.toggle("ag-child", l.kind === "child");
      r.classList.toggle("ag-trunk", trunk);
      if (trunk) {
        if (shows(t)) {
          const spine = el("i", "ag-spine");
          spine.style.left = clip(t.start!) + "%";
          spine.style.width = clip(t.end) - clip(t.start!) + "%";
          track.append(spine);
        }
      } else if (t.start != null && shows(t)) {
        const v = domains.get(l.domain),
          b = el("button", "ag-task " + t.status),
          left = clip(t.start),
          barW = clip(t.end) - left;
        b.type = "button";
        b.ariaLabel = `${l.title}: ${t.status}`;
        b.dataset.lane = l.id;
        b.style.left = left + "%";
        b.style.width = barW + "%";
        // Drift: each piece in the hue of the family its ask belongs to; the frame keeps the ticket's.
        const segs = l.segments.filter((s) => (s.end ?? now) >= from && s.start <= to);
        for (const s of segs) {
          if (barW <= 0) break;
          const a = clip(s.start),
            z = clip(s.end ?? now),
            piece = el("i", "ag-piece" + (s.evidence === "transcript" ? " transcript" : ""));
          piece.style.left = ((a - left) / barW) * 100 + "%";
          piece.style.width = ((z - a) / barW) * 100 + "%";
          // A topic's bar is its topic colour throughout; the family drift stays in the purity mark and its card.
          piece.style.background = sid ? hue : fams.hue(s.domain);
          b.append(piece);
        }
        // The subject: its texture over the pieces (under the running stripes), its icon at the bar's head.
        const look = sid ? subjectLook(sid, subj!.looks) : null;
        if (sid && look) {
          b.dataset.subject = sid;
          b.dataset.texture = look.texture ?? subjectTexture(sid);
          b.style.setProperty("--subject", look.color);
          b.append(el("i", "ag-texture"), el("i", "ag-subject-icon", look.icon));
          b.ariaLabel = `${l.title}: ${t.status} · ${look.name}`;
          b.classList.toggle("ag-lit", sid === subjectFocus);
        }
        subjectBars.push({ subject: sid, end: t.end });
        if (t.outcome) {
          const icon = cueIcon(t.outcome);
          icon.classList.add("ag-outcome");
          b.append(icon);
        }
        track.append(b);
        const fromLog = segs.filter((s) => s.evidence === "transcript").length,
          drift = new Map<string, number>();
        for (const s of l.segments)
          if (s.domain && s.domain !== l.domain)
            drift.set(s.domain, (drift.get(s.domain) ?? 0) + 1);
        card(
          b,
          l.title,
          [
            t.why,
            `${when(t.start)} → ${t.status === "running" ? "now" : when(t.end)} · ${span(t.worked)} of work in ${t.turns} turn${t.turns === 1 ? "" : "s"}`,
            pure,
            drift.size
              ? "Pieces for other families: " +
                [...drift].map(([k, n]) => `${famName(k)} ${n}`).join(", ")
              : "",
            fromLog
              ? `${fromLog === segs.length ? "All pieces" : `${fromLog} of ${segs.length} pieces`} from the chat log`
              : "",
            (l.strands ?? []).length
              ? `${l.strands!.length} sub-agent${l.strands!.length === 1 ? "" : "s"}, ${widestOverlap(l.strands!, now).n} at once at most`
              : "",
            t.rounds > 1 ? `Sent back to work ${t.rounds} times by the butler` : "",
            outcomeLine(t.counts),
            t.models.join(", "),
          ],
          t.open ? () => openSession(t.open!.session, t.open!.turn) : undefined,
          () => {
            if (!v) return [];
            const chip = el("div", "ag-tip-domain", v.name);
            chip.style.setProperty("--ink", fams.hue(v.id));
            return [chip];
          },
          false,
          () => {
            if (!sid || !look) return [];
            const line = el("div", "ag-tip-subject");
            line.append(badgeEl(look, { focus: sid === subjectFocus }));
            return [line];
          },
        );
      }
      // Parallel sub-agents: one thin strand each under the bar, a failed one ends in red.
      const strands = (l.strands ?? []).filter((s) => (s.end ?? now) >= from && s.start <= to);
      if (strands.length) {
        r.classList.add("ag-has-strands");
        for (const { strand: s, track: k } of packStrands(strands, now)) {
          const a = clip(s.start),
            z = clip(s.end ?? now),
            line = el("i", "ag-strand " + s.status);
          line.dataset.lane = l.id;
          line.style.left = a + "%";
          line.style.width = Math.max(0.3, z - a) + "%";
          line.style.top = 34 + Math.min(k, 3) * 3 + "px";
          line.style.background = fams.hue(s.domain ?? l.domain);
          line.tabIndex = 0;
          track.append(line);
          card(line, s.label, [
            s.kind === "longjob" ? "Long job" : "Sub-agent",
            `${when(s.start)} → ${s.end == null ? "now" : when(s.end)} · ${span((s.end ?? now) - s.start)}`,
            {
              running: "Running",
              done: "Done",
              failed: "Failed",
              cut: "Stopped",
            }[s.status] ?? s.status,
          ]);
        }
        const wide = widestOverlap(strands, now);
        if (wide.n > 1) {
          const xn = el("small", "ag-xn", `×${wide.n}`);
          xn.style.left = clip(wide.at) + "%";
          track.append(xn);
        }
      }
      // Context events: one small mark per moment above the bar; shape = what happened, never colour.
      const ctxEvents = (l.contextEvents ?? []).filter((e) => e.at >= from && e.at <= to);
      for (const c of contextClusters(ctxEvents, px, phone ? 16 : 11)) {
        const n = c.events.length,
          kind = contextKind(c.events),
          mark = el("button", "ag-ctx " + kind),
          drops = c.events.filter((e) => e.action === "eviction").length;
        mark.type = "button";
        mark.dataset.lane = l.id;
        mark.dataset.count = String(n);
        mark.style.left = clip(c.events[0].at) + "%";
        mark.append(el("i"));
        if (n > 1) mark.append(el("b", "", String(n)));
        const what =
          n === 1
            ? contextWord(kind)!
            : [drops && `${drops} dropped`, n - drops && `${n - drops} compacted`]
                .filter(Boolean)
                .join(", ");
        mark.ariaLabel = `Context of ${l.title}: ${what}, ${when(c.events[0].at)}${n > 1 ? `, ${n} events` : ""}`;
        mark.addEventListener("click", (e) => e.stopPropagation());
        track.append(mark);
        card(
          mark,
          n === 1 ? `Context: ${l.title}` : `Context: ${l.title}, ${n} events`,
          n <= 3
            ? c.events
                .flatMap((e, i) => [...(n > 1 ? [`— ${i + 1} of ${n}`] : []), ...contextLines(e)])
                .concat(CONTEXT_NOTE)
            : [
                ...c.events.map((e, i) => `${i + 1}. ${contextShort(e)}`),
                "Zoom in to separate them.",
                CONTEXT_NOTE,
              ],
          undefined,
          undefined,
          true,
        );
      }
      for (const p of l.pending) {
        const b = el("button", "ag-pending " + p.kind, p.title);
        if (p.estimateMs) b.style.width = (100 * p.estimateMs) / maxPlan + "%";
        // Zoomed in, every chip gets room for its words (the column scrolls sideways).
        if (zoom > 1) b.style.minWidth = chipMin + "px";
        future.append(b);
        card(b, p.title, [
          p.detail,
          p.kind === "planned" ? planDates(p) : "",
          p.estimateMs != null ? "Estimate " + span(p.estimateMs) : p.kind,
        ]);
      }
      if (t.status === "todo" && !l.pending.length && !ctxIn(l))
        future.append(el("span", "ag-pending todo", "Not started"));
    }
    // The subjects row above the families: one badge per subject with bars in view, its task count, most recent
    // first, 12 then "+N". A tap focuses the subject for the whole page (app.ts, the shared [data-subject-focus]).
    if (subj) {
      const listed = subjectsInView(subjectBars),
        shown = allSubjects ? listed : listed.slice(0, MAX_SUBJECTS);
      // The subject in focus keeps its badge, so the tap that clears it is always on screen.
      if (subjectFocus && !shown.some((s) => s.id === subjectFocus))
        shown.push(
          listed.find((s) => s.id === subjectFocus) ?? { id: subjectFocus, tasks: 0, last: 0 },
        );
      if (shown.length) {
        const line = el("div", "ag-subjects");
        line.setAttribute("role", "toolbar");
        line.ariaLabel = "Topics";
        line.append(el("small", "", "Topics"));
        for (const s of shown) {
          const look = subjectLook(s.id, subj.looks);
          line.append(
            badgeEl(look, {
              count: s.tasks ? taskWords(s.tasks) : "none in view",
              focus: s.id === subjectFocus,
              title: `${look.name}: ${taskWords(s.tasks)} in this view`,
            }),
          );
        }
        const rest = listed.filter((s) => !shown.includes(s));
        if (rest.length || (allSubjects && listed.length > MAX_SUBJECTS)) {
          const more = button(
            rest.length ? `+${rest.length}` : "Fewer",
            () => ((allSubjects = rest.length > 0), draw()),
          );
          more.className = "ag-subjects-more";
          more.title = rest.map((s) => subjectLook(s.id, subj.looks).name).join(", ");
          line.append(more);
        }
        legend.before(line);
      }
    }
    const overlay = el("div", "ag-overlay");
    board.append(overlay);
    const top = rows.length ? rowEls.get(rows[0].id)!.offsetTop : 0;
    overlay.style.top = top + "px";
    for (const b of scale.bands.filter((b) => b.fold)) {
      const fold = el("i", "ag-fold");
      fold.style.left = x(b.a) + "%";
      fold.style.width = x(b.b) - x(b.a) + "%";
      overlay.append(fold);
    }
    if (now >= from && now <= to + minute) {
      const mark = el("i", "ag-now");
      mark.style.left = x(now) + "%";
      if (!nearNow) mark.append(el("b", "ag-now-label", "NOW"));
      overlay.append(mark);
    }
    if (hidden)
      root.append(
        button(`${quiet ? "Hide" : "Show"} ${hidden} quiet chats`, () => {
          quiet = !quiet;
          draw();
        }),
      );
    scroll.scrollTop = boardTop;
    scroll.scrollLeft = boardLeft;
    root.scrollTop = chartTop;
    root.scrollLeft = chartLeft;
    trackEl = axis.track;
    // Sideways wheel (trackpad swipe, or Shift+wheel) zooms time around the pointer; the plain wheel scrolls rows.
    scroll.onwheel = (e) => {
      if (!(e.target as Element).closest(".ag-track")) return;
      const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      if (!sideways && !e.shiftKey) return;
      e.preventDefault();
      const d =
        (sideways ? e.deltaX : e.deltaY) * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
      zoomAt(zoom * Math.exp(-Math.max(-300, Math.min(300, d)) * 0.0035), atX(e.clientX));
    };
    scroll.onpointerdown = (e) => {
      if (e.button === 0 && (e.target as Element).closest(".ag-track"))
        drag = {
          x: e.clientX,
          offset,
          width: axis.track.clientWidth,
          range: width,
        };
    };
    showSavedNote(root, copyAt); // slice b: drawn from the phone's saved copy
  }
  const move = (e: PointerEvent) => {
    if (!drag || pinch || (Math.abs(e.clientX - drag.x) < 4 && !suppress)) return;
    suppress = true;
    offset = drag.offset + ((e.clientX - drag.x) * drag.range) / drag.width;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  };
  const up = () => {
    drag = null;
    setTimeout(() => (suppress = false), 0);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  window.addEventListener("resize", draw);
  root.textContent = "Loading work history…";
  void load();
  const poll = setInterval(load, 15000);
  const tick = setInterval(() => {
    if (data?.totals.running && tip.hidden && !drag) draw();
  }, 5000);
  const dispose = () => {
    aborted = true;
    ctrl?.abort();
    clearInterval(poll);
    clearInterval(tick);
    cancelAnimationFrame(frame);
    reskin.disconnect();
    release();
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    window.removeEventListener("resize", draw);
    window.removeEventListener("area-gantt-back", back);
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", keys, true);
    tip.remove();
    root.remove();
  };
  // The page calls repaint when the shared subject focus changes (app.ts subjectFocusRepaints).
  // FORK 2026-12-18 (subjects weave F4): a newly focused subject brings its first lit bar into view, as the Docket
  // brings its entry; otherwise the first screen can read as "everything went grey".
  let shownFocus: string | null = null;
  const bringLit = () => {
    const lit = root.querySelector<HTMLElement>(".ag-lit");
    if (!lit) return;
    const sc = root.querySelector<HTMLElement>(".ag-scroll");
    const box = sc && sc.scrollHeight > sc.clientHeight + 1 ? sc : root;
    const r = lit.getBoundingClientRect(),
      b = box.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - b.height / 3;
    if (sc && (r.left < b.left || r.right > b.right) && sc.scrollWidth > sc.clientWidth + 1)
      sc.scrollLeft += r.left - b.left - b.width / 3;
  };
  const repaint = () => {
    if (aborted) return;
    draw();
    const now = subjects?.()?.focus ?? null;
    if (now && now !== shownFocus) bringLit();
    shownFocus = now;
  };
  return Object.assign(dispose, { repaint });
}
