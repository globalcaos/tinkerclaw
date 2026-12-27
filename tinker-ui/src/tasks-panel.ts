// FORK 2026-12-11 (tasks panel): the board of everything the butler is doing for the owner, one card per subject,
// drawn over an area's mega-chat. GET /api/tasks gives the feed (v1); this module reads it and draws the board as HTML.
// Sections in a fixed order (Needs you, Dropped, Going, Parked, Done), then two folds at the foot (Done earlier,
// Dismissed).
//
// FORK 2026-12-18 (subjects weave, tinker-ui/SUBJECTS-WEAVE.md): the board is the DOCKET. A card is a
// subject and its steps are its tasks. Each entry: the subject's badge (subject-groups.ts, the page's looks passed in)
// with its task count, a thin band in the subject's colour and texture, the butler's line as its explanation, a
// stacked bar of its tasks by state, then ALL its tasks (open first, done dim, folded after SUBJECT_TASKS), then Chat,
// Gantt, Discuss. With a subject in focus its entry is lit and the others dim. The Docket and the Gantt are two faces
// of one pane: paneFacesHtml is the switch at the top of either.
//
// Pure: no DOM, no storage, no gateway. app.ts reads the feed and the clock, keeps the view, and wires the clicks
// through the data-tasks-* attributes.

import {
  subjectBadgeHtml,
  subjectCounts,
  subjectCountWords,
  subjectLookOf,
  subjectTexture,
  type SubjectLook,
} from "./subject-groups.js";

type Escape = (s: string) => string;

// ── the feed (DESIGN.md section 4) ──

/** The Daa tick's label; the prompt it sends names it in its tap marker (FORK 2026-12-13, src/shared/tap-marker.ts). */
export const DAA_TAP_LABEL = "Daa · Jarvis, you decide";

export type TaskLink = {
  kind: "doc" | "page" | "app" | "picture" | "draft" | "answer";
  label: string;
  href: string;
};
/** What the butler says a card or step comes to (v1, optional). Each maps onto one board section. */
export type TaskOutcome = "decision" | "blocked" | "review" | "running" | "verified";
export type TaskStep = {
  id: string;
  label: string;
  ask: string;
  askedAt: number;
  asked: number;
  state: "todo" | "going" | "claimed" | "needs-you" | "parked" | "done";
  dropped: { quietMs: number; level: "amber" | "red" } | null;
  waitsFor: string | null;
  until: number | null;
  need: string | null;
  ticket: { key: string; title: string } | null;
  proof: string | null;
  changedAt: number;
  outcome?: TaskOutcome | null;
  reason?: string | null;
};
export type TaskCard = {
  id: string;
  area: string;
  title: string;
  state: "needs-you" | "dropped" | "going" | "parked" | "done";
  line: string;
  lineAt: number | null;
  link: TaskLink | null;
  family: string | null;
  createdAt: number;
  changedAt: number;
  doneAt: number | null;
  dismissedAt: number | null;
  new: boolean;
  unchecked: boolean;
  steps: TaskStep[];
  outcome?: TaskOutcome | null;
  reason?: string | null;
  /**
   * FORK 2026-12-17 (mega-chat subjects): the card is a subject of the mega-chat. Its icon (one emoji, "" for none) and
   * its colour (a hex colour). An older server sends neither; the page then draws the fallback (subject-groups.ts).
   */
  icon?: string;
  color?: string;
  /** FORK 2026-12-22 (docket clearing): what the clearing pass did to it; such a card is only in `feed.cleared`. */
  cleared?: TaskCleared;
};
/** FORK 2026-12-22 (docket clearing): a card closed on a dated proof, or joined into another card. */
export type TaskCleared = {
  outcome: "closed" | "joined";
  at: number;
  why: string;
  source: { kind: string; ref: string; at: number };
  into: string | null;
};
export type TasksFeed = {
  v: 1;
  now: number;
  seenAt: number;
  areas: { id: string; name: string }[];
  families: { id: string; name: string; color: string }[];
  cards: TaskCard[];
  /**
   * FORK 2026-12-18 (topic blocks) — per area, the backfill map of its mega-chat: the id of the row that opened an
   * exchange (`oc:<id>`) → the card it belongs to. Absent: nothing backfilled.
   */
  topics?: Record<string, Record<string, string>>;
  /**
   * FORK 2026-12-22 (docket clearing): the cards the clearing pass closed or joined, newest first. They are never in
   * `cards`, so no other view counts or draws them; the Docket lists them under "Cleared for you" with Undo.
   */
  cleared?: TaskCard[];
  /** A joined card's id → the card it went into: its old messages gather with the new card. */
  joined?: Record<string, string>;
};
export type TasksView = {
  filter: TaskCard["state"] | null;
  scope: "area" | "all";
  area: string;
  /** The card whose details are open. */
  openCard: string | null;
  /** Cards whose "✓ N done" fold is open. */
  openDone: string[];
  phone: boolean;
  now: number;
  /** The card he just dismissed: a "Dismissed · Undo" line stands where it was (DESIGN 10.3). */
  undo?: string | null;
  /** "Done earlier (N)" unfolded. */
  openEarlier?: boolean;
  /** "Dismissed (N)" unfolded. */
  openDismissed?: boolean;
  /** FORK 2026-12-22 (docket clearing): the folds of the opening view that are open ("other", "quiet", "cleared"). */
  openFolds?: string[];
  /** Sections whose "Show N more" was tapped. */
  openMore?: string[];
  /** Cards whose "+N more" open steps were tapped. */
  openSteps?: string[];
  /** Where each card was on the previous paint (`tasksCardSections`); a card now elsewhere slides in. */
  prevSections?: Record<string, string> | null;
  /** FORK 2026-12-18 (subjects weave): the page's subject looks by card id (app.ts subjectLooksNow), not rebuilt here. */
  looks?: ReadonlyMap<string, SubjectLook> | null;
  /** The subject in focus (app.ts subjectFocusNow): its entry is lit, the others dim. */
  focus?: string | null;
  /** Unread mega-chat messages per subject (app.ts subjectUnreadNow). */
  unread?: ReadonlyMap<string, number> | null;
};

const LINK_KINDS: ReadonlySet<string> = new Set([
  "doc",
  "page",
  "app",
  "picture",
  "draft",
  "answer",
]);
const STEP_STATES: ReadonlySet<string> = new Set([
  "todo",
  "going",
  "claimed",
  "needs-you",
  "parked",
  "done",
]);
const OUTCOMES: ReadonlySet<string> = new Set([
  "decision",
  "blocked",
  "review",
  "running",
  "verified",
]);
const outcomeOf = (v: unknown): TaskOutcome | null =>
  OUTCOMES.has(str(v)) ? (str(v) as TaskOutcome) : null;
const CARD_STATES = ["needs-you", "dropped", "going", "parked", "done"] as const;
const CARD_STATE_SET: ReadonlySet<string> = new Set(CARD_STATES);
const LIMITS = {
  title: 60,
  line: 140,
  label: 60,
  ask: 4000,
  proof: 300,
  waitsFor: 200,
  reason: 200,
  href: 1000,
};

/** Done cards stay in "Done" this long after they were done, even when seen. */
export const DONE_FRESH_MS = 24 * 3_600_000;
/** A section draws at most this many cards before "Show N more". */
export const SECTION_CARDS = 6;
/**
 * FORK 2026-12-22 (docket clearing; owner 09:19: the cards keep piling up): with no chip on, the Docket opens on
 * what needs him and what is moving, this many cards at most; everything else is a fold with a count.
 */
export const OPENING_CARDS = 7;
/** An open card with no change for this long folds into "N quiet topics". */
export const QUIET_MS = 3 * 86_400_000;
/** A subject's entry lists this many tasks (open first) before "N more tasks". */
export const SUBJECT_TASKS = 5;

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strOrNull = (v: unknown, n: number): string | null => {
  const s = str(v);
  return s ? clip(s, n) : null;
};
/** A family colour goes into a style attribute: only a plain hex colour is taken. */
const COLOR_RE = /^#[0-9a-f]{3,8}$/i;
/** What the store allows as an href: a web URL, a page-relative URL or an absolute file path. */
const HREF_RE = /^(https?:\/\/|\/|~\/)/i;

function parseLink(raw: unknown): TaskLink | null {
  if (!isObj(raw)) {
    return null;
  }
  const kind = str(raw.kind);
  const label = str(raw.label);
  const href = str(raw.href);
  if (
    !LINK_KINDS.has(kind) ||
    !label ||
    !href ||
    href.length > LIMITS.href ||
    !HREF_RE.test(href)
  ) {
    return null;
  }
  return { kind: kind as TaskLink["kind"], label: clip(label, LIMITS.label), href };
}

function parseStep(raw: unknown): TaskStep | null {
  if (!isObj(raw)) {
    return null;
  }
  const id = str(raw.id);
  const label = str(raw.label);
  const state = str(raw.state);
  if (!id || !label || !STEP_STATES.has(state)) {
    return null;
  }
  const d = raw.dropped;
  const dropped =
    isObj(d) && (d.level === "amber" || d.level === "red") && num(d.quietMs) !== null
      ? { quietMs: Math.max(0, num(d.quietMs) as number), level: d.level as "amber" | "red" }
      : null;
  const t = raw.ticket;
  const ticket = isObj(t) && str(t.key) ? { key: str(t.key), title: str(t.title) } : null;
  const asked = num(raw.asked);
  return {
    id,
    label: clip(label, LIMITS.label),
    ask: clip(str(raw.ask), LIMITS.ask),
    askedAt: num(raw.askedAt) ?? 0,
    asked: asked !== null && asked >= 1 ? Math.floor(asked) : 1,
    state: state as TaskStep["state"],
    dropped,
    waitsFor: strOrNull(raw.waitsFor, LIMITS.waitsFor),
    until: num(raw.until),
    need: strOrNull(raw.need, 200),
    ticket,
    proof: strOrNull(raw.proof, LIMITS.proof),
    changedAt: num(raw.changedAt) ?? 0,
    outcome: outcomeOf(raw.outcome),
    reason: strOrNull(raw.reason, LIMITS.reason),
  };
}

function parseCard(raw: unknown): TaskCard | null {
  if (!isObj(raw)) {
    return null;
  }
  const id = str(raw.id);
  const title = str(raw.title);
  const state = str(raw.state);
  if (!id || !title || !CARD_STATE_SET.has(state)) {
    return null;
  }
  const seen = new Set<string>();
  const steps: TaskStep[] = [];
  for (const s of Array.isArray(raw.steps) ? raw.steps : []) {
    const step = parseStep(s);
    if (step && !seen.has(step.id)) {
      seen.add(step.id);
      steps.push(step);
    }
  }
  return {
    id,
    area: str(raw.area),
    title: clip(title, LIMITS.title),
    state: state as TaskCard["state"],
    line: clip(str(raw.line), LIMITS.line),
    lineAt: num(raw.lineAt),
    link: parseLink(raw.link),
    family: str(raw.family) || null,
    createdAt: num(raw.createdAt) ?? 0,
    changedAt: num(raw.changedAt) ?? 0,
    doneAt: num(raw.doneAt),
    dismissedAt: num(raw.dismissedAt),
    new: raw.new === true,
    unchecked: raw.unchecked === true,
    steps,
    outcome: outcomeOf(raw.outcome),
    reason: strOrNull(raw.reason, LIMITS.reason),
    ...subjectLookFields(raw),
    ...clearedField(raw.cleared),
  };
}

function clearedField(raw: unknown): { cleared?: TaskCleared } {
  if (!isObj(raw) || (raw.outcome !== "closed" && raw.outcome !== "joined")) {
    return {};
  }
  const at = num(raw.at);
  const src = isObj(raw.source) ? raw.source : {};
  if (at === null) {
    return {};
  }
  return {
    cleared: {
      outcome: raw.outcome,
      at,
      why: clip(str(raw.why), LIMITS.reason),
      source: {
        kind: clip(str(src.kind), 40),
        ref: clip(str(src.ref), 300),
        at: num(src.at) ?? at,
      },
      into:
        raw.outcome === "joined" && /^t-[0-9a-z]{4,24}$/.test(str(raw.into)) ? str(raw.into) : null,
    },
  };
}

/** A card's icon and colour, when the feed carries good ones (FORK 2026-12-17, mega-chat subjects). */
function subjectLookFields(raw: Record<string, unknown>): { icon?: string; color?: string } {
  const icon = str(raw.icon).trim();
  const color = str(raw.color).trim();
  return {
    ...(icon && icon.length <= 16 && !/[<>⟦⟧\s]/.test(icon) ? { icon } : {}),
    ...(COLOR_RE.test(color) ? { color } : {}),
  };
}

/**
 * The body of GET /api/tasks. A card or step of a wrong shape is dropped, the rest kept in the feed's order. A bad
 * link reads as no link; a family whose colour is not a hex colour is left out (its cards draw the grey edge). Null
 * when the body itself is not a v1 feed. Never throws.
 */
export function parseTasksFeed(raw: unknown): TasksFeed | null {
  if (!isObj(raw) || raw.v !== 1 || !Array.isArray(raw.cards)) {
    return null;
  }
  const areas: TasksFeed["areas"] = [];
  for (const a of Array.isArray(raw.areas) ? raw.areas : []) {
    if (isObj(a) && str(a.id)) {
      areas.push({ id: str(a.id), name: str(a.name) || str(a.id) });
    }
  }
  const families: TasksFeed["families"] = [];
  for (const f of Array.isArray(raw.families) ? raw.families : []) {
    if (isObj(f) && str(f.id) && COLOR_RE.test(str(f.color))) {
      families.push({ id: str(f.id), name: str(f.name) || str(f.id), color: str(f.color) });
    }
  }
  const seen = new Set<string>();
  const cards: TaskCard[] = [];
  const cleared: TaskCard[] = [];
  const joined: Record<string, string> = {};
  for (const c of raw.cards) {
    const card = parseCard(c);
    if (card && !seen.has(card.id)) {
      seen.add(card.id);
      if (card.cleared) {
        cleared.push(card);
        if (card.cleared.into) {
          joined[card.id] = card.cleared.into;
        }
      } else {
        cards.push(card);
      }
    }
  }
  cleared.sort((a, b) => (b.cleared?.at ?? 0) - (a.cleared?.at ?? 0));
  const topics: Record<string, Record<string, string>> = {};
  if (isObj(raw.topics)) {
    for (const [area, map] of Object.entries(raw.topics)) {
      if (!isObj(map)) {
        continue;
      }
      const m: Record<string, string> = {};
      for (const [k, v] of Object.entries(map)) {
        if (/^oc:[\w-]{1,64}$/.test(k) && typeof v === "string" && /^t-[0-9a-z]{4,24}$/.test(v)) {
          m[k] = v;
        }
      }
      topics[area] = m;
    }
  }
  return {
    v: 1,
    now: num(raw.now) ?? 0,
    seenAt: num(raw.seenAt) ?? 0,
    areas,
    families,
    cards,
    ...(Object.keys(topics).length ? { topics } : {}),
    ...(cleared.length ? { cleared } : {}),
    ...(Object.keys(joined).length ? { joined } : {}),
  };
}

/**
 * The small count and dot on the Tasks button: total = the cards that need him; count = the new ones among them; the
 * dot is gold while one needs him, else null. Blocked, running and done cards show inside the Docket only. Dismissed
 * cards are off the board and count for nothing.
 */
export function tasksBadge(feed: TasksFeed | null): {
  count: number;
  dot: "red" | "gold" | null;
  total: number;
} {
  if (!feed) {
    return { count: 0, dot: null, total: 0 };
  }
  // FORK 2026-12-22 (docket round 2): the button counts only what needs him ("Your call"); every other card is
  // shown inside the Docket only. `count` = how many of those are new; the dot is gold while one waits for him.
  const mine = feed.cards.filter((c) => c.dismissedAt === null && cardSection(c) === "needs-you");
  const count = mine.filter((c) => c.new).length;
  return { count, dot: mine.length ? "gold" : null, total: mine.length };
}

/**
 * How the page opens the link. A path is opened through the gateway's file read; a URL in a new tab.
 * The rule: `~/…` is a path. A `/…` href is a page-relative URL when it starts with one of the page's own route
 * prefixes (`/tinker`, `/api`, `/zen`, `/biz`, `/pdf`, `/__openclaw__`, `/assets`) or is `//host`; every other `/…`
 * is an absolute file path (`/home/…`, `/tmp/…`). Anything else (http, https) is a URL.
 */
export function linkTarget(
  link: TaskLink,
): { open: "path"; path: string } | { open: "url"; url: string } {
  const href = link.href.trim();
  if (href.startsWith("~/")) {
    return { open: "path", path: href };
  }
  if (href.startsWith("/") && !href.startsWith("//") && !PAGE_ROUTE_RE.test(href)) {
    return { open: "path", path: href };
  }
  return { open: "url", url: href };
}
const PAGE_ROUTE_RE = /^\/(tinker|api|zen|biz|pdf|__openclaw__|assets)(\/|\?|#|$)/;

// ── the board ──

type Section = TaskCard["state"];
/** Section titles say the outcome first (2026-12-13). The section ids stay the v1 states, so filters and the badge hold. */
const SECTION_TITLE: Record<Section, string> = {
  "needs-you": "Your call",
  dropped: "Blocked",
  going: "Running",
  parked: "To check",
  done: "Verified",
};
const OUTCOME_LABEL: Record<TaskOutcome, string> = {
  decision: "Your call",
  blocked: "Blocked",
  review: "To check",
  running: "Running",
  verified: "Verified",
};
const OUTCOME_SECTION: Record<TaskOutcome, Section> = {
  decision: "needs-you",
  blocked: "dropped",
  review: "parked",
  running: "going",
  verified: "done",
};
const STATE_OUTCOME: Record<Section, TaskOutcome> = {
  "needs-you": "decision",
  dropped: "blocked",
  going: "running",
  parked: "review",
  done: "verified",
};
const OUTCOME_MARK: Record<TaskOutcome, string> = {
  decision: "?",
  blocked: "!",
  review: "◎",
  running: "▸",
  verified: "✓",
};
const STEP_MARK: Record<TaskStep["state"], string> = {
  todo: "○",
  going: "●",
  claimed: "●",
  "needs-you": "?",
  parked: "‖",
  done: "✓",
};

const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n: number): string => String(n).padStart(2, "0");
const hhmm = (d: Date): string => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

/** A duration as he would say it: "now", "12 min", "3 h", "2 d". */
export function quietWords(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) {
    return "now";
  }
  if (min < 60) {
    return `${min} min`;
  }
  const h = Math.floor(min / 60);
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} d`;
}

/**
 * The card's one time, as he would say it: under an hour "12 min"; the same day "since 14:05" (a done card "14:05");
 * this week "Tue"; older "3 Dec". Local time.
 */
export function cardTime(at: number, now: number, done: boolean): string {
  const ago = now - at;
  if (ago < 3_600_000) {
    return quietWords(Math.max(0, ago));
  }
  const d = new Date(at);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) {
    return done ? hhmm(d) : `since ${hhmm(d)}`;
  }
  if (ago < 6 * 86_400_000) {
    return WEEKDAY[d.getDay()];
  }
  return `${d.getDate()} ${MONTH[d.getMonth()]}`;
}

/** A step counts as proven when it is done and carries a proof. */
const proven = (s: TaskStep): boolean => s.state === "done" && !!s.proof;

/**
 * What a card comes to: its own `outcome` when it gives one, else the one its v1 state implies. Verified needs a
 * checked proof on every ask; without that it reads "To check", never Verified.
 */
export function cardOutcome(card: TaskCard): TaskOutcome {
  const o = card.outcome ?? STATE_OUTCOME[card.state];
  // A legacy card nobody checked (`unchecked`) is never Verified, whatever proofs its steps carry.
  if (
    o === "verified" &&
    (card.unchecked || !(card.steps.length > 0 && card.steps.every(proven)))
  ) {
    return "review";
  }
  return o;
}

/** The board section a card sits in, from its outcome. */
export function cardSection(card: TaskCard): Section {
  return OUTCOME_SECTION[cardOutcome(card)];
}

/** A step's own outcome, when it gives one; Verified only with its proof. */
function stepOutcome(step: TaskStep): TaskOutcome | null {
  const o = step.outcome ?? null;
  return o === "verified" && !proven(step) ? "review" : o;
}

/** Longest quiet of a card's dropped steps (0 when none). */
const cardQuiet = (c: TaskCard): number =>
  c.steps.reduce((m, s) => (s.dropped && s.dropped.quietMs > m ? s.dropped.quietMs : m), 0);

function sortSection(section: Section, cards: TaskCard[]): TaskCard[] {
  return [...cards].sort((a, b) => {
    if (a.new !== b.new) {
      return a.new ? -1 : 1;
    }
    if (section === "dropped") {
      const q = cardQuiet(b) - cardQuiet(a);
      if (q !== 0) {
        return q;
      }
    }
    return b.changedAt - a.changedAt;
  });
}

/** Done and fresh: not seen since it was done, or done less than 24 h ago. */
function doneFresh(c: TaskCard, seenAt: number, now: number): boolean {
  const at = c.doneAt ?? c.changedAt;
  return at > seenAt || now - at < DONE_FRESH_MS;
}

export type BoardParts = {
  sections: { state: Section; cards: TaskCard[] }[];
  earlier: TaskCard[];
  dismissed: TaskCard[];
};

/**
 * The board's parts, before drawing: each section's cards in their order (empty sections left out), the done cards
 * folded under "Done earlier", and the dismissed cards. The just-dismissed card (`view.undo`) stays in its section,
 * where its Undo line is drawn, and is not in the Dismissed fold.
 */
export function boardParts(feed: TasksFeed, view: Pick<TasksView, "now" | "undo">): BoardParts {
  const now = view.now;
  const undo = view.undo ?? null;
  const by: Record<Section, TaskCard[]> = {
    "needs-you": [],
    dropped: [],
    going: [],
    parked: [],
    done: [],
  };
  const earlier: TaskCard[] = [];
  const dismissed: TaskCard[] = [];
  for (const c of feed.cards) {
    if (c.dismissedAt !== null && c.id !== undo) {
      dismissed.push(c);
    } else if (cardSection(c) === "done" && !doneFresh(c, feed.seenAt, now)) {
      earlier.push(c);
    } else {
      by[cardSection(c)].push(c);
    }
  }
  return {
    sections: CARD_STATES.filter((s) => by[s].length).map((s) => ({
      state: s,
      cards: sortSection(s, by[s]),
    })),
    earlier: sortSection("done", earlier),
    dismissed: [...dismissed].sort((a, b) => (b.dismissedAt ?? 0) - (a.dismissedAt ?? 0)),
  };
}

/**
 * Where each card sits on the board: its section's state, "earlier" or "dismissed". The page keeps the result of one
 * paint and passes it back as `view.prevSections`, so a card that changed section carries `data-tasks-moved` once.
 */
export function tasksCardSections(
  feed: TasksFeed,
  view: Pick<TasksView, "now" | "undo">,
): Record<string, string> {
  const parts = boardParts(feed, view);
  const out: Record<string, string> = {};
  for (const s of parts.sections) {
    for (const c of s.cards) {
      out[c.id] = s.state;
    }
  }
  for (const c of parts.earlier) {
    out[c.id] = "earlier";
  }
  for (const c of parts.dismissed) {
    out[c.id] = "dismissed";
  }
  return out;
}

/** A card's last change: its own or any step's. */
export const lastChange = (c: TaskCard): number =>
  c.steps.reduce((m, s) => Math.max(m, s.changedAt), c.changedAt);

export type OpeningParts = {
  /** Needs him, then moving: at most OPENING_CARDS cards, in their sections. */
  sections: { state: Section; cards: TaskCard[]; more: number }[];
  /** Open, changed in the last QUIET_MS, neither his call nor moving. */
  other: TaskCard[];
  /** Open and untouched for QUIET_MS or more, neither his call nor moving. */
  quiet: TaskCard[];
  /** Done (fresh or earlier). */
  done: TaskCard[];
};

/**
 * FORK 2026-12-22 (docket clearing): the opening view, from the board's parts. Needs him ("Your call") and moving
 * ("Running") stay in view, his calls first, OPENING_CARDS at most; the rest of those two sections waits under its
 * section's "Show N more". Other open cards fold under "Other open topics", or "N quiet topics" when untouched for
 * QUIET_MS; done cards under "Done earlier". A section in `openMore` (a link to one of its cards) is drawn whole.
 * A chip still shows its whole section, as before.
 */
export function openingParts(
  parts: BoardParts,
  now: number,
  openMore: readonly string[] = [],
): OpeningParts {
  const sections: OpeningParts["sections"] = [];
  let room = OPENING_CARDS;
  for (const state of ["needs-you", "going"] as const) {
    const s = parts.sections.find((x) => x.state === state);
    if (!s) {
      continue;
    }
    const n = openMore.includes(state)
      ? s.cards.length
      : Math.min(s.cards.length, Math.max(room, 0));
    room -= n;
    sections.push({ state, cards: s.cards.slice(0, n), more: s.cards.length - n });
  }
  const other: TaskCard[] = [];
  const quiet: TaskCard[] = [];
  const done: TaskCard[] = [...parts.earlier];
  for (const s of parts.sections) {
    if (s.state === "needs-you" || s.state === "going") {
      continue;
    }
    // A section a link opened (`openMore`, tasks-actions.ts viewForStep) is drawn whole, after the two above.
    if (openMore.includes(s.state)) {
      sections.push({ state: s.state, cards: s.cards, more: 0 });
      continue;
    }
    if (s.state === "done") {
      done.unshift(...s.cards);
      continue;
    }
    for (const c of s.cards) {
      (now - lastChange(c) >= QUIET_MS ? quiet : other).push(c);
    }
  }
  quiet.sort((a, b) => lastChange(b) - lastChange(a));
  return { sections, other, quiet, done };
}

type NeedHtml = (needId: string) => string;

function stepExtras(card: TaskCard, step: TaskStep, esc: Escape, needHtml?: NeedHtml): string {
  let out = "";
  const o = stepOutcome(step);
  if (o && o !== "running") {
    out += `<span class="ts-out ts-out--${o}">${OUTCOME_LABEL[o]}</span>`;
  }
  if (step.asked >= 2) {
    out += `<span class="ts-asked">asked ${step.asked}×</span>`;
  }
  if (step.dropped) {
    const q = quietWords(step.dropped.quietMs);
    out +=
      `<span class="ts-drop ts-drop--${step.dropped.level}">` +
      (step.dropped.level === "red" ? `dropped · quiet ${q}` : `slow · quiet ${q}`) +
      `</span>`;
  }
  if (step.state === "parked" && step.waitsFor) {
    out += `<span class="ts-waits">waits for ${esc(step.waitsFor)}</span>`;
  }
  let need = "";
  if (step.state === "needs-you" && step.need && needHtml) {
    const html = needHtml(step.need);
    if (html) {
      // Daa: he hands this one decision back to the butler. Not a permission grant; app.ts sends the ask.
      need =
        `<div class="ts-need">${html}` +
        `<label class="ts-daa"><input type="checkbox" data-tasks-daa="${esc(step.need)}"` +
        ` data-card-id="${esc(card.id)}" data-step-id="${esc(step.id)}">` +
        `<span>${esc(DAA_TAP_LABEL)}</span></label></div>`;
    }
  }
  const note =
    step.state === "done"
      ? ""
      : `<button type="button" class="ts-note" data-tasks-note="${esc(card.id)}" data-step-id="${esc(step.id)}"` +
        ` aria-label="Auto-remind note for ${esc(step.label)}" title="Auto-remind note">⏰</button>`;
  return (out ? `<span class="ts-extra">${out}</span>` : "") + note + need;
}

function stepRow(card: TaskCard, step: TaskStep, esc: Escape, needHtml?: NeedHtml): string {
  const o = stepOutcome(step);
  // FORK 2026-12-18 (subjects weave): a task carries its proof and its worker on its own row.
  const proof =
    step.state === "done" && step.proof ? `<span class="ts-proof">✓ ${esc(step.proof)}</span>` : "";
  const worker = step.ticket
    ? `<span class="ts-worker" title="Worker">${esc(workerName(step.ticket))}</span>`
    : "";
  return (
    `<li class="ts ts--${step.state}${step.dropped ? ` ts--drop-${step.dropped.level}` : ""}${o ? ` ts--o-${o}` : ""}"` +
    ` data-tasks-step="${esc(step.id)}" data-card-id="${esc(card.id)}">` +
    `<span class="ts-mark" aria-hidden="true">${STEP_MARK[step.state]}</span>` +
    `<span class="ts-label">${esc(step.label)}</span>` +
    proof +
    worker +
    stepExtras(card, step, esc, needHtml) +
    `</li>`
  );
}

/** More than one ask on the card, or one asked again: the blocker box names the next one. */
const repeated = (card: TaskCard): boolean =>
  card.steps.length > 1 || card.steps.some((s) => s.asked >= 2);

/**
 * ALL the subject's tasks: open ones first in their order, then the done ones (dim). More than SUBJECT_TASKS fold
 * into "N more tasks"; the same button folds them back.
 */
function stepsHtml(card: TaskCard, view: TasksView, esc: Escape, needHtml?: NeedHtml): string {
  const all = [
    ...card.steps.filter((s) => s.state !== "done"),
    ...card.steps.filter((s) => s.state === "done"),
  ];
  if (!all.length) {
    return "";
  }
  const unfolded = (view.openSteps ?? []).includes(card.id);
  const shown = unfolded ? all : all.slice(0, SUBJECT_TASKS);
  const rest = all.length - shown.length;
  let out = `<ul class="tc-steps">${shown.map((s) => stepRow(card, s, esc, needHtml)).join("")}`;
  if (rest > 0) {
    out +=
      `<li class="ts-more"><button type="button" class="tc-fold" data-tasks-steps-more="${esc(card.id)}"` +
      ` aria-expanded="false">${rest} more task${rest === 1 ? "" : "s"}</button></li>`;
  } else if (unfolded && all.length > SUBJECT_TASKS) {
    out +=
      `<li class="ts-more"><button type="button" class="tc-fold" data-tasks-steps-more="${esc(card.id)}"` +
      ` aria-expanded="true">Fewer tasks</button></li>`;
  }
  return `${out}</ul>`;
}

/** The subject's tasks by state as one thin stacked bar: done, going, parked, needs you. */
function stackHtml(card: TaskCard): string {
  const n = subjectCounts(card.steps);
  const parts = (
    [
      ["done", n.done, "done"],
      ["going", n.going, "going"],
      ["parked", n.parked, "parked"],
      ["needs", n.needsYou, "needs you"],
    ] as const
  ).filter((p) => p[1] > 0);
  if (!parts.length) {
    return "";
  }
  return (
    `<div class="tc-stack" role="img" aria-label="${parts.map((p) => `${p[1]} ${p[2]}`).join(", ")}">` +
    parts.map((p) => `<span class="tc-stack-${p[0]}" style="flex-grow: ${p[1]}"></span>`).join("") +
    `</div>`
  );
}

/**
 * FORK 2026-12-18 (subjects weave F7): a worker as the owner reads it: its title, or "worker <id>" when the store has
 * no title or only the session key ("agent:main:tinker:mxojvler" → "worker mxojvler").
 */
export function workerName(t: { key: string; title: string }): string {
  const title = t.title.trim();
  if (title && !title.startsWith("agent:")) return title;
  return `worker ${(title || t.key).split(":").pop() || t.key}`;
}

/** The ticket key of the newest step that has a ticket (Full answer), or null. */
function fullKey(card: TaskCard): string | null {
  let best: TaskStep | null = null;
  for (const s of card.steps) {
    if (s.ticket && (!best || s.changedAt >= best.changedAt)) {
      best = s;
    }
  }
  return best?.ticket?.key ?? null;
}

function detailsHtml(card: TaskCard, view: TasksView, esc: Escape): string {
  const rows = card.steps
    .map((s) => {
      const asked = s.askedAt ? cardTime(s.askedAt, view.now, true) : "";
      return (
        `<li class="td-step td-step--${s.state}">` +
        `<div class="td-head"><span class="ts-mark" aria-hidden="true">${STEP_MARK[s.state]}</span>` +
        `<span class="ts-label">${esc(s.label)}</span>` +
        (asked ? `<span class="td-when">${esc(asked)}</span>` : "") +
        `</div>` +
        (s.ask ? `<blockquote class="td-ask">${esc(s.ask)}</blockquote>` : "") +
        (s.reason ? `<div class="td-reason">${esc(s.reason)}</div>` : "") +
        (s.ticket ? `<div class="td-ticket">${esc(workerName(s.ticket))}</div>` : "") +
        (s.state === "done" && s.proof ? `<div class="td-proof">✓ ${esc(s.proof)}</div>` : "") +
        `<button type="button" class="tc-btn tc-discuss td-discuss" data-tasks-discuss-step="${esc(`${card.id}:${s.id}`)}"` +
        ` aria-label="Discuss ${esc(s.label)}">Discuss</button>` +
        `</li>`
      );
    })
    .join("");
  const key = fullKey(card);
  return (
    `<div class="tc-details">` +
    (rows ? `<ol class="td-steps">${rows}</ol>` : "") +
    (key
      ? `<button type="button" class="tc-btn tc-btn--quiet" data-tasks-full="${esc(key)}">Full answer</button>`
      : "") +
    `</div>`
  );
}

function linkHtml(card: TaskCard, esc: Escape): string {
  if (!card.link) {
    return "";
  }
  return (
    `<button type="button" class="tc-link tc-link--${card.link.kind}" data-tasks-link="${esc(card.id)}"` +
    ` title="${esc(card.link.href)}">${esc(card.link.label)}</button>`
  );
}

const newest = (steps: TaskStep[]): TaskStep | null =>
  steps.reduce<TaskStep | null>((m, s) => (!m || s.changedAt > m.changedAt ? s : m), null);

/**
 * The card's one sentence. When the butler's line is blank, or older than the newest step change, the specific step
 * says where things are: the newest unfinished step (with its reason), else the newest done step's proof.
 */
function summaryHtml(card: TaskCard, esc: Escape, blocker = false): string {
  const latest = newest(card.steps);
  const stale = !!latest && card.lineAt !== null && latest.changedAt > card.lineAt;
  if (card.line && !stale) {
    return `<p class="tc-line">${esc(card.line)}</p>`;
  }
  const open = newest(card.steps.filter((s) => s.state !== "done"));
  const done = newest(card.steps.filter((s) => s.state === "done"));
  let text = "";
  if (open) {
    text = open.reason ? `${open.label}: ${open.reason}` : open.label;
  } else if (done) {
    text = done.proof ? `${done.label}: ${done.proof}` : done.label;
  }
  if (!text || blocker) {
    // The blocker box already names the stuck step and its reason; the step sentence would say it twice.
    return card.line && !blocker ? `<p class="tc-line">${esc(card.line)}</p>` : "";
  }
  return `<p class="tc-line tc-line--step">${esc(text)}</p>`;
}

/** Blocked or waiting on him: what stops it, and the next action. */
function blockerHtml(card: TaskCard, outcome: TaskOutcome, esc: Escape): string {
  if (outcome !== "blocked" && outcome !== "decision") {
    return "";
  }
  const open = card.steps.filter((s) => s.state !== "done");
  const stuck =
    open.find((s) => stepOutcome(s) === outcome) ??
    open.find((s) => s.state === (outcome === "blocked" ? "parked" : "needs-you")) ??
    open.find((s) => s.dropped) ??
    null;
  let why = card.reason ?? stuck?.reason ?? stuck?.waitsFor ?? null;
  // A single-ask card draws that ask as its one step row right below: "Next" would only repeat it.
  let next = repeated(card) ? (stuck ?? open[0] ?? null) : null;
  // FORK 2026-12-22 (docket round 2): the card's reason starts with the stuck step's label ("<label>: <reason>"),
  // which "Next" names again: Why keeps the reason only, and a Next that says what Why says goes.
  if (why && next) {
    const label = next.label.trim();
    if (why.startsWith(`${label}: `)) {
      why = why.slice(label.length + 2);
    }
    if (why.trim() === label) {
      next = null;
    }
  }
  if (!why && !next) {
    return "";
  }
  return (
    `<dl class="tc-block">` +
    (why
      ? `<div><dt>${outcome === "blocked" ? "Blocked by" : "Why"}</dt><dd>${esc(why)}</dd></div>`
      : "") +
    (next ? `<div><dt>Next</dt><dd>${esc(next.label)}</dd></div>` : "") +
    `</dl>`
  );
}

function verifiedHtml(card: TaskCard): string {
  const n = card.unchecked ? 0 : card.steps.filter(proven).length;
  if (!n) {
    return "";
  }
  return `<span class="tc-verified">✓ ${n} of ${card.steps.length} verified</span>`;
}

/** The subject's look: the page's (colour and texture kept apart across subjects), else the card's own. */
function lookOf(card: TaskCard, view: TasksView): SubjectLook {
  return view.looks?.get(card.id) ?? subjectLookOf(card);
}

function cardHtml(
  card: TaskCard,
  view: TasksView,
  esc: Escape,
  needHtml?: NeedHtml,
  moved = false,
): string {
  const id = esc(card.id);
  const open = view.openCard === card.id;
  const outcome = cardOutcome(card);
  const section = OUTCOME_SECTION[outcome];
  const done = section === "done";
  const at = done && card.doneAt !== null ? card.doneAt : card.changedAt;
  const time = cardTime(at, view.now, done);
  const lit = !!view.focus && view.focus === card.id;
  const dim = !!view.focus && !lit;
  const cls =
    `tc tc--${section} tc--o-${outcome}${card.new ? " tc--new" : ""}${open ? " tc--open" : ""}` +
    `${lit ? " tc--focus" : ""}${dim ? " tc--dim" : ""}`;
  const look = lookOf(card, view);
  const color = COLOR_RE.test(look.color) ? look.color : "";
  const attrs =
    `data-tasks-card="${id}"${moved ? " data-tasks-moved" : ""} data-tasks-outcome="${outcome}"` +
    ` data-texture="${look.texture ?? subjectTexture(card.id)}"${color ? ` style="--subject: ${color}"` : ""}`;
  const block = blockerHtml(card, outcome, esc);
  const pill =
    `<span class="tc-out"><span class="tc-mark" aria-hidden="true">${OUTCOME_MARK[outcome]}</span>` +
    `${OUTCOME_LABEL[outcome]}</span>`;
  const newMark = card.new ? `<span class="tc-new">new</span>` : "";
  const dismiss =
    `<button type="button" class="tc-btn tc-dismiss" data-tasks-dismiss="${id}"` +
    ` aria-label="Dismiss ${esc(card.title)}">Dismiss</button>`;
  const badge = subjectBadgeHtml(look, esc, {
    count: subjectCountWords(subjectCounts(card.steps)),
    unread: view.unread?.get(card.id) ?? 0,
    focus: lit,
  });
  return (
    `<article class="${cls}" ${attrs}>` +
    `<span class="tc-band" aria-hidden="true"></span>` +
    `<div class="tc-top">${pill}${newMark}<span class="tc-time" data-at="${Number(at)}">${esc(time)}</span>${dismiss}</div>` +
    `<h3 class="tc-title tc-subject">${badge}</h3>` +
    block +
    summaryHtml(card, esc, block !== "") +
    stackHtml(card) +
    linkHtml(card, esc) +
    stepsHtml(card, view, esc, needHtml) +
    (open ? detailsHtml(card, view, esc) : "") +
    `<div class="tc-acts">${verifiedHtml(card)}` +
    `<button type="button" class="tc-btn tc-btn--quiet tc-go" data-tasks-chat="${id}"` +
    ` aria-label="Show ${esc(card.title)} in the chat">Chat</button>` +
    `<button type="button" class="tc-btn tc-btn--quiet tc-go" data-tasks-gantt="${id}"` +
    ` aria-label="Show ${esc(card.title)} on the Gantt">Gantt</button>` +
    `<button type="button" class="tc-btn tc-discuss" data-tasks-discuss="${id}"` +
    ` aria-label="Discuss ${esc(card.title)}">Discuss</button></div>` +
    `</article>`
  );
}

function undoHtml(card: TaskCard, esc: Escape): string {
  return (
    `<div class="tc-undo" role="status"><span class="tc-undo-what">Dismissed</span> · ` +
    `<button type="button" class="tc-btn tc-btn--quiet" data-tasks-undo="${esc(card.id)}">Undo</button></div>`
  );
}

function dismissedRow(card: TaskCard, esc: Escape): string {
  return (
    `<div class="tc-gone"><span class="tc-gone-title">${esc(card.title)}</span>` +
    `<button type="button" class="tc-btn tc-btn--quiet" data-tasks-restore="${esc(card.id)}">Restore</button></div>`
  );
}

/** FORK 2026-12-22 (docket clearing): one line of "Cleared for you": what, why, from which dated source, Undo. */
function clearedRow(card: TaskCard, now: number, esc: Escape, intoTitle: string | null): string {
  const cl = card.cleared;
  if (!cl) {
    return "";
  }
  const when = cardTime(cl.source.at, now, true);
  const kind =
    { ticket: "its worker", merge: "develop", board: "the Docket", butler: "your butler" }[
      cl.source.kind
    ] ?? cl.source.kind;
  const what =
    cl.outcome === "joined"
      ? `Joined into ${intoTitle ? `“${esc(intoTitle)}”` : "another topic"}`
      : "Closed";
  return (
    `<div class="tc-gone tc-cleared" data-tasks-cleared="${esc(card.id)}">` +
    `<span class="tc-gone-title">${esc(card.title)}</span>` +
    `<span class="tc-cleared-why">${what} · ${esc(cl.why)}</span>` +
    `<span class="tc-cleared-src" title="${esc(cl.source.ref)}">${esc(kind)}, ${esc(when)}: ${esc(clip(cl.source.ref, 120))}</span>` +
    `<button type="button" class="tc-btn tc-btn--quiet" data-tasks-undo-clear="${esc(card.id)}">Undo</button></div>`
  );
}

/** The focus as the board draws it: the id when one of its cards is that subject, else null. */
function focusOn(feed: TasksFeed, focus: string | null | undefined): string | null {
  return focus && feed.cards.some((c) => c.id === focus) ? focus : null;
}

/**
 * FORK 2026-12-18 (subjects weave §3): the switch at the top of the pane, on both faces. The face on screen is pressed;
 * a press on the other face asks app.ts to swap them (`data-pane-face`).
 */
export function paneFacesHtml(face: "docket" | "gantt"): string {
  const opt = (f: "docket" | "gantt", label: string) =>
    `<button type="button" class="pane-face${face === f ? " pane-face--on" : ""}" data-pane-face="${f}"` +
    ` aria-pressed="${face === f ? "true" : "false"}">${label}</button>`;
  return (
    `<div class="pane-faces" role="group" aria-label="Docket or Gantt">` +
    opt("docket", "Docket") +
    opt("gantt", "Gantt") +
    `</div>`
  );
}

/**
 * The whole board as HTML. `needHtml(needId)` returns the pending item's option buttons for a needs-you step (the
 * page draws them with the pending panel's code); empty means none. Every text of the feed goes through `esc`.
 */
export function tasksPanelHtml(
  feed: TasksFeed,
  viewIn: TasksView,
  esc: Escape,
  needHtml?: (needId: string) => string,
): string {
  // A subject in focus that this board does not hold dims nothing.
  const view: TasksView = { ...viewIn, focus: focusOn(feed, viewIn.focus) };
  const parts = boardParts(feed, view);
  const prev = view.prevSections ?? null;
  const draw =
    (where: string) =>
    (c: TaskCard): string =>
      c.id === view.undo
        ? undoHtml(c, esc)
        : cardHtml(c, view, esc, needHtml, !!prev && !!prev[c.id] && prev[c.id] !== where);

  const chips = parts.sections
    .map((s) => {
      const on = view.filter === s.state;
      const n = s.cards.filter((c) => c.id !== view.undo).length;
      return (
        `<button type="button" class="tp-chip tp-chip--${s.state}${on ? " tp-chip--on" : ""}"` +
        ` data-tasks-filter="${on ? "" : s.state}" aria-pressed="${on ? "true" : "false"}">` +
        `${SECTION_TITLE[s.state]} <span class="tp-n">${n}</span></button>`
      );
    })
    .join("");
  const scope = (["area", "all"] as const)
    .map(
      (s) =>
        `<button type="button" class="tp-scope-opt${view.scope === s ? " tp-scope-opt--on" : ""}"` +
        ` data-tasks-scope="${s}" aria-pressed="${view.scope === s ? "true" : "false"}">` +
        `${s === "area" ? "This area" : "All areas"}</button>`,
    )
    .join("");
  const head =
    `<div class="tp-top">` +
    paneFacesHtml("docket") +
    `<button type="button" class="tc-btn tp-back" data-tasks-back>Back to chat</button>` +
    `<div class="tp-chips">${chips}</div>` +
    `<div class="tp-scope" role="group" aria-label="Which areas">${scope}</div>` +
    `</div>`;

  const empty =
    !parts.sections.length &&
    !parts.earlier.length &&
    !parts.dismissed.length &&
    !(feed.cleared ?? []).length;
  const calm = !parts.sections.some((s) => s.state === "needs-you" || s.state === "dropped");
  const calmLine = empty
    ? `<p class="tp-calm">Nothing on the Docket.</p>`
    : calm
      ? `<p class="tp-calm">Nothing waits for you.</p>`
      : "";

  const sectionHtml = (state: Section, shown: TaskCard[], more: number): string =>
    `<section class="tp-sec tp-sec--${state}" data-tasks-section="${state}">` +
    `<h2 class="tp-sec-title">${SECTION_TITLE[state]}</h2>` +
    `<div class="tp-grid">${shown.map(draw(state)).join("")}</div>` +
    (more > 0
      ? `<button type="button" class="tc-btn tc-btn--quiet tp-more" data-tasks-more="${state}">Show ${more} more</button>`
      : "") +
    `</section>`;
  // FORK 2026-12-22 (docket clearing): no chip on = the opening view (needs him and moving, OPENING_CARDS at most);
  // a chip on = that whole section, as before.
  const opening = view.filter === null ? openingParts(parts, view.now, view.openMore ?? []) : null;
  const sections = opening
    ? opening.sections
        .filter((s) => s.cards.length || s.more)
        .map((s) => sectionHtml(s.state, s.cards, s.more))
        .join("")
    : parts.sections
        .filter((s) => view.filter === s.state)
        .map((s) => {
          const all = (view.openMore ?? []).includes(s.state);
          const shown = all ? s.cards : s.cards.slice(0, SECTION_CARDS);
          return sectionHtml(s.state, shown, s.cards.length - shown.length);
        })
        .join("");

  const folds = view.openFolds ?? [];
  const fold = (key: string, label: string, body: () => string): string => {
    const open = folds.includes(key);
    return (
      `<section class="tp-fold tp-fold--${key}">` +
      `<button type="button" class="tp-fold-head" data-tasks-fold="${key}" aria-expanded="${open ? "true" : "false"}">` +
      `${label}</button>` +
      (open ? body() : "") +
      `</section>`
    );
  };
  const grid = (cards: TaskCard[], where: string) => () =>
    `<div class="tp-grid">${cards.map(draw(where)).join("")}</div>`;

  let foot = "";
  if (opening) {
    if (opening.other.length) {
      foot += fold(
        "other",
        `Other open topics (${opening.other.length})`,
        grid(opening.other, "other"),
      );
    }
    if (opening.quiet.length) {
      const n = opening.quiet.length;
      foot += fold("quiet", `${n} quiet topic${n === 1 ? "" : "s"}`, grid(opening.quiet, "quiet"));
    }
  }
  const doneCards = opening ? opening.done : view.filter === "done" ? parts.earlier : [];
  if (doneCards.length) {
    const open = view.openEarlier === true;
    foot +=
      `<section class="tp-fold tp-fold--earlier">` +
      `<button type="button" class="tp-fold-head" data-tasks-earlier aria-expanded="${open ? "true" : "false"}">` +
      `Done earlier (${doneCards.length})</button>` +
      (open ? `<div class="tp-grid">${doneCards.map(draw("earlier")).join("")}</div>` : "") +
      `</section>`;
  }
  const cleared = feed.cleared ?? [];
  if (opening && cleared.length) {
    const titleOf = (id: string | null) =>
      (id && (feed.cards.find((c) => c.id === id) ?? cleared.find((c) => c.id === id))?.title) ||
      null;
    foot += fold(
      "cleared",
      `Cleared for you (${cleared.length})`,
      () =>
        `<div class="tp-gone-list">${cleared
          .map((c) => clearedRow(c, view.now, esc, titleOf(c.cleared?.into ?? null)))
          .join("")}</div>`,
    );
  }
  if (view.filter === null && parts.dismissed.length) {
    const open = view.openDismissed === true;
    foot +=
      `<section class="tp-fold tp-fold--dismissed">` +
      `<button type="button" class="tp-fold-head" data-tasks-dismissed-open aria-expanded="${open ? "true" : "false"}">` +
      `Dismissed (${parts.dismissed.length})</button>` +
      (open
        ? `<div class="tp-gone-list">${parts.dismissed.map((c) => dismissedRow(c, esc)).join("")}</div>`
        : "") +
      `</section>`;
  }

  return (
    `<div class="tasks-board${view.phone ? " tasks-board--phone" : ""}">` +
    head +
    calmLine +
    sections +
    foot +
    `</div>`
  );
}
