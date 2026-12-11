import { type Area, type AreaStatus, areaLine } from "./areas.js";
// FORK 2026-12-05 (mega-chat phase 2, bible §5.88; tinker-ui.md §5.8BE): the PROJECTS panel, the slave rows and the
// slave strip.
//
// With the area switch on, the side panel that listed sessions lists AREAS: one fold per area with its open chats (tab
// order) and a "Closed" fold (newest first). A chained pair is one unit: the slave's row sits under its master's,
// in the master's area and section, whatever the book says for the slave. The chat head's middle slot shows the
// slave of the chat on screen (or its master) with its state, its last line and the buttons that steer it.
//
// Pure: no DOM, no storage, no clock. app.ts gathers the sessions, the tabs, the area book and the run state, and binds
// the clicks.
import type { TrailEntry } from "./job-trail.js";

type Escape = (s: string) => string;
type KeyMatch = (a: string, b: string) => boolean;

/** A chained pair as the panel needs it: both ends' session keys and the pair's metal colour (tab-chains.ts). */
export type PanelPair = { masterKey?: string; slaveKey?: string; color: string };

export type ProjectRow<T> = {
  item: T;
  key: string;
  /** The chat has an open tab. */
  open: boolean;
  /** A row of a chained pair: which end it is. */
  role: "master" | "slave" | null;
  /**
   * The second row of a pair is listed where its master is. When its own state differs from that section's, it says
   * so: "(closed)" under the open chats, "(open)" under the closed ones.
   */
  note: "open" | "closed" | null;
  /** FORK 2026-12-05 (lane root, §5.8BI): the area's root chat, its mega-chat: listed first and marked. */
  root?: boolean;
};

/** One row, or a pair (master row then slave row) with its colour. */
export type ProjectUnit<T> = { rows: ProjectRow<T>[]; color: string | null };

export type AreaRows<T> = {
  areaId: string;
  open: ProjectUnit<T>[];
  closed: ProjectUnit<T>[];
};

export type ProjectsInput<T> = {
  /** In the book's order; the first is Main, where a chat in an unknown area goes. */
  areaIds: readonly string[];
  /** The person's chats (the panel's own group), any order. */
  chats: readonly T[];
  keyOf: (chat: T) => string;
  /** ms of the chat's last change, for the newest-first closed list. */
  updatedAtOf: (chat: T) => number;
  /** Place of the chat's open tab in the tab list, -1 when it has none. */
  tabIndexOf: (key: string) => number;
  /** The chat's area: its tab's for an open chat, the book's session entry for a closed one, else Main. */
  areaOf: (key: string) => string;
  pairs: readonly PanelPair[];
  match: KeyMatch;
  /** Admin view: false for another user's chat; a closed one goes under "Other users". Default: every chat is own. */
  isOwn?: (chat: T) => boolean;
  /** The chat is its area's root (§5.8BI): its row comes first in the area and is marked. Default: none is. */
  isRoot?: (key: string) => boolean;
};

export type ProjectsGroups<T> = {
  areas: AreaRows<T>[];
  /** Closed chats of other users (admin view), pairs kept together, in input order. */
  others: T[];
  /** The person's chats in the areas, open and closed: the panel head's count. */
  count: number;
};

type Unit<T> = {
  rows: ProjectRow<T>[];
  color: string | null;
  area: string;
  open: boolean;
  tabIndex: number;
  newest: number;
  own: boolean;
  first: number;
};

/** The person's chats sorted into their areas, open and closed, each chained pair kept as one unit. */
export function groupProjects<T>(input: ProjectsInput<T>): ProjectsGroups<T> {
  const main = input.areaIds[0] ?? "main";
  const known = new Set(input.areaIds);
  const rows: ProjectRow<T>[] = input.chats.map((item) => {
    const key = input.keyOf(item);
    const row: ProjectRow<T> = {
      item,
      key,
      open: input.tabIndexOf(key) >= 0,
      role: null,
      note: null,
    };
    if (input.isRoot?.(key)) {
      row.root = true;
    }
    return row;
  });
  const taken = new Set<number>();
  const units: Unit<T>[] = [];
  const unitOf = (members: number[], color: string | null): Unit<T> => {
    const lead = rows[members[0]];
    const area = input.areaOf(lead.key);
    return {
      rows: members.map((i) => rows[i]),
      color,
      area: known.has(area) ? area : main,
      open: lead.open,
      tabIndex: input.tabIndexOf(lead.key),
      newest: Math.max(...members.map((i) => input.updatedAtOf(rows[i].item) || 0)),
      own: lead.open || (input.isOwn ? input.isOwn(lead.item) : true),
      first: Math.min(...members),
    };
  };
  for (const p of input.pairs) {
    if (!p.masterKey || !p.slaveKey) {
      continue;
    }
    const mi = rows.findIndex((r, i) => !taken.has(i) && input.match(r.key, p.masterKey!));
    const si = rows.findIndex(
      (r, i) => !taken.has(i) && i !== mi && input.match(r.key, p.slaveKey!),
    );
    if (mi < 0 || si < 0) {
      continue;
    }
    taken.add(mi);
    taken.add(si);
    const master = rows[mi];
    const slave = rows[si];
    master.role = "master";
    slave.role = "slave";
    slave.note = slave.open === master.open ? null : slave.open ? "open" : "closed";
    units.push(unitOf([mi, si], p.color));
  }
  rows.forEach((_, i) => {
    if (!taken.has(i)) {
      units.push(unitOf([i], null));
    }
  });
  units.sort((a, b) => a.first - b.first);

  const byArea = new Map<string, AreaRows<T>>(
    input.areaIds.map((id) => [id, { areaId: id, open: [], closed: [] }]),
  );
  const others: T[] = [];
  let count = 0;
  for (const u of units) {
    if (!u.own) {
      others.push(...u.rows.map((r) => r.item));
      continue;
    }
    const target = byArea.get(u.area) ?? byArea.get(main);
    if (!target) {
      continue;
    }
    count += u.rows.length;
    (u.open ? target.open : target.closed).push(u as Unit<T>);
  }
  const rootRank = (u: Unit<T>) => (u.rows[0]?.root ? 0 : 1);
  for (const a of byArea.values()) {
    (a.open as Unit<T>[]).sort(
      (x, y) => rootRank(x) - rootRank(y) || x.tabIndex - y.tabIndex || x.first - y.first,
    );
    (a.closed as Unit<T>[]).sort((x, y) => y.newest - x.newest || x.first - y.first);
    a.open = a.open.map(publicUnit);
    a.closed = a.closed.map(publicUnit);
  }
  return { areas: [...byArea.values()], others, count };
}

function publicUnit<T>(u: ProjectUnit<T>): ProjectUnit<T> {
  return { rows: u.rows, color: u.color };
}

/** An area starts unfolded when it has an open chat, folded when not; after that the reader's fold is kept. */
export function areaStartsFolded(rows: Pick<AreaRows<unknown>, "open">): boolean {
  return rows.open.length === 0;
}

/** The fold keys of the panel, in the existing collapsedGroups store (presence = folded). */
export const PROJECT_FOLD = {
  area: (id: string) => `area:${id}`,
  closed: (id: string) => `area:${id}:closed`,
  others: "area-others",
  system: "area-system",
} as const;

/** One desk-file choice keeps the folds the person chose, so they survive a reload (FORK 2026-12-05, lane drag). */
export const PROJECT_FOLDS_CHOICE = "projects:folds";

const PROJECT_FOLD_KEY_RE = /^area:[^:]+(?::closed)?$/;

/** A key of the panel's own folds: `area:<id>`, `area:<id>:closed`, `area-others`, `area-system`. */
export function isProjectFoldKey(key: string): boolean {
  return (
    key === PROJECT_FOLD.others || key === PROJECT_FOLD.system || PROJECT_FOLD_KEY_RE.test(key)
  );
}

/** The kept folds (key → folded). Broken text, other keys and non-boolean values are left out. */
export function parseProjectFolds(raw: string): Record<string, boolean> {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return {};
  }
  const out: Record<string, boolean> = {};
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return out;
  }
  for (const [key, folded] of Object.entries(data)) {
    if (isProjectFoldKey(key) && typeof folded === "boolean") {
      out[key] = folded;
    }
  }
  return out;
}

/** The folds to keep, sorted; an area that is gone drops its two keys. "{}" when nothing is kept. */
export function serializeProjectFolds(
  folds: Record<string, boolean>,
  areaIds: readonly string[],
): string {
  const known = new Set(areaIds);
  const kept = Object.entries(folds)
    .filter(([key]) => {
      if (!isProjectFoldKey(key)) {
        return false;
      }
      return !key.startsWith("area:") || known.has(key.split(":")[1]);
    })
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(Object.fromEntries(kept));
}

// ─── dragging a row (FORK 2026-12-05, lane drag) ───

/** An open unit of an area's list (a lone row, or a pair's box) by its lead chat's tab, with its box on screen. */
export type RowBox = { tabId: string; top: number; bottom: number };

/**
 * Where a dragged row lands in an area's open list, from the pointer's height: before the first unit whose middle is
 * below the pointer, null after the last. `boxes` are in list order and leave the dragged unit out.
 */
export function rowDropBefore(boxes: readonly RowBox[], y: number): string | null {
  for (const b of boxes) {
    if (y < (b.top + b.bottom) / 2) {
      return b.tabId;
    }
  }
  return null;
}

/**
 * Where an open chat dropped in an area's list goes in the tab list, which holds every area's chats. Dropped above a
 * row: before that row's tab. Dropped below the last row: right after the area's last open chat. Into an area with no
 * other open chat: it keeps its place (only its area changes). `allTabIds` and `areaTabIds` (the target area's open
 * chats, tab order) leave the dragged chat and its slave out.
 */
export function tabDropPlace(
  allTabIds: readonly string[],
  areaTabIds: readonly string[],
  beforeTabId: string | null,
): { move: false } | { move: true; beforeId: string | null } {
  if (beforeTabId !== null && allTabIds.includes(beforeTabId)) {
    return { move: true, beforeId: beforeTabId };
  }
  const i = allTabIds.indexOf(areaTabIds.at(-1) ?? "");
  if (i < 0) {
    return { move: false };
  }
  return { move: true, beforeId: allTabIds[i + 1] ?? null };
}

// ─── the panel's own rows ───

function pillsHtml(status: AreaStatus, runColor: string | null, esc: Escape): string {
  return areaLine(status)
    .parts.map((p) => {
      if (p.kind === "review") {
        return `<span class="proj-pill proj-pill--review"><span class="proj-dot" aria-hidden="true"></span>${p.n} ${esc(p.words)}</span>`;
      }
      if (p.kind === "thinking") {
        const style = runColor ? ` style="--proj-think:${esc(runColor)}"` : "";
        return `<span class="proj-pill proj-pill--thinking"${style}><span class="proj-dot" aria-hidden="true"></span>${p.n} ${esc(p.words)}</span>`;
      }
      return `<span class="proj-pill proj-pill--quiet">${p.kind === "empty" ? esc(p.words) : `${p.n} ${esc(p.words)}`}</span>`;
    })
    .join("");
}

export type AreaHeadView = {
  area: Area;
  /** The area's icon, already safe HTML (an emoji, or the Zen Mail drawing). */
  iconHtml: string;
  status: AreaStatus;
  runColor: string | null;
  /** The area of the chat on screen. */
  active: boolean;
  folded: boolean;
};

/** An area's head: caret (folds), icon and name (goes to the area), and the area tab's second line at the right. */
export function areaHeadHtml(v: AreaHeadView, esc: Escape): string {
  const id = esc(v.area.id);
  const cls = `proj-area-head${v.active ? " proj-area-active" : ""}${v.folded ? " proj-folded" : ""}`;
  return (
    `<div class="${cls}" data-proj-area-head="${id}">` +
    `<button type="button" class="proj-caret" data-proj-fold="${esc(PROJECT_FOLD.area(v.area.id))}" aria-expanded="${!v.folded}" aria-label="${v.folded ? "Unfold" : "Fold"} ${esc(v.area.name)}">${v.folded ? "▸" : "▾"}</button>` +
    `<span class="proj-area-go" data-proj-go="${id}" data-hint="Go to ${esc(v.area.name)}"><span class="proj-area-icon">${v.iconHtml}</span><span class="proj-area-name">${esc(v.area.name)}</span></span>` +
    `<span class="proj-area-line">${pillsHtml(v.status, v.runColor, esc)}</span>` +
    `</div>`
  );
}

/** "Closed · n", folded by default; the same header box as the panel's other groups. */
export function closedHeadHtml(areaId: string, n: number, folded: boolean, esc: Escape): string {
  return (
    `<div class="session-group-header proj-closed-head" data-group="${esc(PROJECT_FOLD.closed(areaId))}">` +
    `<span class="session-group-arrow">${folded ? "▸" : "▾"}</span>` +
    `<span class="session-group-label">Closed</span><span class="session-group-count">${n}</span></div>`
  );
}

/** A fold of the panel's tail: "Other users · n" (admin) or "System · n". */
export function tailFoldHtml(
  key: string,
  label: string,
  n: number,
  folded: boolean,
  esc: Escape,
): string {
  return (
    `<div class="session-group-header proj-tail-head" data-group="${esc(key)}">` +
    `<span class="session-group-arrow">${folded ? "▸" : "▾"}</span>` +
    `<span class="session-group-label">${esc(label)}</span><span class="session-group-count">${n}</span></div>`
  );
}

export function newChatRowHtml(areaId: string, esc: Escape): string {
  return `<button type="button" class="proj-add" data-proj-new-chat="${esc(areaId)}">+ New chat</button>`;
}

export function newAreaRowHtml(): string {
  return `<button type="button" class="proj-add proj-add-area" data-proj-new-area="1">+ New area…</button>`;
}

export const NO_CHATS_HTML = `<div class="proj-empty">No chats yet</div>`;

/** The mark of an area's root chat in every list of the area's chats (§5.8BI). */
export const MEGA_TAG_HTML = `<span class="proj-mega-tag" data-hint="The chat of the whole area">mega-chat</span>`;

/** What a pair's row adds to the session row: the slave's tag in front, the other end's state behind. */
export function pairRowParts(
  row: Pick<ProjectRow<unknown>, "role" | "note" | "root">,
  esc: Escape,
): { cls: string; tagHtml: string; noteHtml: string } {
  if (row.root) {
    // The area's mega-chat (§5.8BI): marked, never a pair.
    return { cls: " proj-root", tagHtml: MEGA_TAG_HTML, noteHtml: "" };
  }
  if (!row.role) {
    return { cls: "", tagHtml: "", noteHtml: "" };
  }
  return {
    cls: row.role === "master" ? " proj-master" : " proj-slave",
    tagHtml: row.role === "slave" ? `<span class="proj-slave-tag">slave</span>` : "",
    noteHtml: row.note ? ` <span class="proj-note">(${esc(row.note)})</span>` : "",
  };
}

/** A pair's two rows in one box carrying the pair's colour; a lone row as it is. */
export function unitHtml(color: string | null, rowsHtml: string[], esc: Escape): string {
  if (!color) {
    return rowsHtml.join("");
  }
  return `<div class="proj-pair" style="--pair-color:${esc(color)}">${rowsHtml.join("")}</div>`;
}

// ─── the slave strip ───

export type SlaveRunState =
  | { kind: "thinking"; color: string }
  | { kind: "job" }
  | { kind: "stopped" }
  | { kind: "review" }
  | { kind: "idle" };

/** A Stop pressed from the strip: `landed` once the slave was seen not running after it. */
export type StopMark = { landed: boolean };

/**
 * The slave's state from what the page already knows (the run state the tab glow and the session row use, and the
 * unread mark). A Stop pressed from the strip reads "stopped" at once and until the slave runs again after the stop
 * has landed. Returns the stop mark to keep (null: forget it).
 */
export function slaveState(i: {
  running: boolean;
  pending: boolean;
  job: boolean;
  unread: boolean;
  stop: StopMark | null;
  /** The running model's colour (the pending colour while no model is named yet). */
  color: string;
}): { state: SlaveRunState; stop: StopMark | null } {
  const busy = i.running || i.pending;
  let stop = i.stop;
  if (stop && busy && stop.landed) {
    stop = null; // a new run after the stop
  } else if (stop && !busy && !stop.landed) {
    stop = { landed: true };
  }
  if (stop) {
    return { state: { kind: "stopped" }, stop };
  }
  if (busy) {
    return { state: { kind: "thinking", color: i.color }, stop };
  }
  if (i.job) {
    return { state: { kind: "job" }, stop };
  }
  return { state: i.unread ? { kind: "review" } : { kind: "idle" }, stop };
}

export function slaveStateWords(s: SlaveRunState): string {
  switch (s.kind) {
    case "thinking":
      return "thinking";
    case "job":
      return "job running";
    case "stopped":
      return "stopped";
    case "review":
      return "result to review";
    case "idle":
      return "idle";
  }
  return "";
}

/** A title cut to `max` characters, with an ellipsis when cut. */
export function cutTitle(s: string, max: number): string {
  const chars = Array.from(s.trim());
  return chars.length > max ? `${chars.slice(0, max).join("").trimEnd()}…` : chars.join("");
}

const MD_MARKS_RE = /(\*\*|__|`+|^#+\s*|^>\s*)/gm;

/** The first `max` characters of the newest assistant reply in history rows, on one line ("" when none). */
export function lastReplyLine(rows: readonly unknown[], max = 80): string {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i] as { role?: unknown; content?: unknown } | null;
    if (!row || String(row.role ?? "").toLowerCase() !== "assistant") {
      continue;
    }
    const c = row.content;
    const text =
      typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c
              .filter((b) => (b as { type?: unknown })?.type === "text")
              .map((b) => String((b as { text?: unknown }).text ?? ""))
              .join(" ")
          : "";
    const line = text.replace(MD_MARKS_RE, "").replace(/\s+/g, " ").trim();
    if (line) {
      return cutTitle(line, max);
    }
  }
  return "";
}

/** A sender's mark at the head of a task, such as the master's `⟦AGENT:<tab>⟧`; the chat draws it as a badge. */
const SENDER_MARK_RE = /^⟦[^⟧]{1,80}⟧\s*/;

/**
 * The entries of the present turn: from the newest task (prompt) on, its sender's mark taken off;
 * all of them when no task is in reach.
 */
export function presentTurn(entries: readonly TrailEntry[]): TrailEntry[] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const task = entries[i];
    if (task.t === "prompt") {
      return [
        { ...task, text: (task.text ?? "").replace(SENDER_MARK_RE, "") },
        ...entries.slice(i + 1),
      ];
    }
  }
  return entries.slice();
}

export const SLAVE_TITLE_MAX = 18;
export const SLAVE_LINE_MAX = 80;

export type SlaveStripView =
  | {
      role: "master";
      color: string;
      /** The slave's icon, already safe HTML. */
      iconHtml: string;
      /** The slave's title words (cut here). */
      title: string;
      state: SlaveRunState;
      lastLine: string;
      watching: boolean;
    }
  | { role: "slave"; color: string; iconHtml: string; title: string };

function stripBtn(act: string, icon: string, words: string, hint: string, extra = ""): string {
  return `<button type="button" class="slave-btn" data-strip-act="${act}" data-hint="${hint}" aria-label="${words}"${extra}><span class="slave-btn-i" aria-hidden="true">${icon}</span><span class="slave-btn-w">${words}</span></button>`;
}

/** The pill in the chat head's middle slot, in the pair's colour. Nothing for a chat with no chain. */
export function slaveStripHtml(v: SlaveStripView | null, esc: Escape): string {
  if (!v) {
    return "";
  }
  const title = `<span class="slave-who"><span class="slave-icon">${v.iconHtml}</span><span class="slave-title">${esc(cutTitle(v.title, SLAVE_TITLE_MAX))}</span></span>`;
  if (v.role === "slave") {
    return (
      `<div class="slave-strip slave-strip--of" style="--pair-color:${esc(v.color)}" data-hint="${esc(`Slave of ${v.title}`)}">` +
      `<span class="slave-tag">slave of</span>${title}` +
      `<span class="slave-btns">${stripBtn("open-master", "↗", "Open master", "Go to the master chat")}${stripBtn("release", "🔓", "Release", "Release the chain")}</span>` +
      `</div>`
    );
  }
  const s = v.state;
  const dot =
    s.kind === "thinking"
      ? `<span class="slave-dot slave-dot--think" style="--slave-think:${esc(s.color)}" aria-hidden="true"></span>`
      : s.kind === "review"
        ? `<span class="slave-dot slave-dot--review" aria-hidden="true"></span>`
        : s.kind === "job"
          ? `<span class="slave-gear" aria-hidden="true">⚙</span>`
          : "";
  const line = v.lastLine ? `<span class="slave-last">${esc(v.lastLine)}</span>` : "";
  return (
    `<div class="slave-strip slave-strip--${s.kind}" style="--pair-color:${esc(v.color)}" data-hint="${esc(`Slave: ${v.title}`)}">` +
    `<span class="slave-tag">slave</span>${title}` +
    `<span class="slave-state">${dot}${esc(slaveStateWords(s))}</span>` +
    line +
    `<span class="slave-btns">` +
    stripBtn(
      "watch",
      "👁",
      "Watch",
      v.watching ? "Hide what the slave is doing" : "Watch what the slave is doing now",
      ` aria-pressed="${v.watching}"`,
    ) +
    (s.kind === "thinking" ? stripBtn("stop", "⏹", "Stop", "Stop the slave's turn") : "") +
    stripBtn("open", "↗", "Open", "Go to the slave chat") +
    stripBtn("release", "🔓", "Release", "Release the chain") +
    `</span></div>`
  );
}

// ─── the chooser of the area's chats (chat head ▾) ───

export type ChooserChat = {
  tabId: string;
  /** Icon and words, already safe HTML. */
  titleHtml: string;
  current: boolean;
  review: boolean;
  /** The running model's colour while it thinks, else null. */
  thinking: string | null;
  /** The area's root chat (§5.8BI): listed first, marked as the mega-chat. */
  root?: boolean;
};

export function chooserHtml(
  area: Area,
  open: readonly ChooserChat[],
  closedCount: number,
  esc: Escape,
): string {
  const rows = [...open.filter((c) => c.root), ...open.filter((c) => !c.root)]
    .map((c) => {
      const marks =
        (c.review
          ? `<span class="proj-dot proj-dot--review" aria-label="result to review"></span>`
          : "") +
        (c.thinking
          ? `<span class="proj-dot proj-dot--think" style="--proj-think:${esc(c.thinking)}" aria-label="thinking"></span>`
          : "") +
        (c.root ? MEGA_TAG_HTML : "");
      return c.current
        ? `<button type="button" class="exec-context-item chooser-item" disabled aria-current="true">✓ ${c.titleHtml}${marks}</button>`
        : `<button type="button" class="exec-context-item chooser-item" data-choose-tab="${esc(c.tabId)}">${c.titleHtml}${marks}</button>`;
    })
    .join("");
  return (
    `<div class="exec-context-head">${esc(area.icon)} ${esc(area.name)}</div>` +
    rows +
    `<div class="exec-context-sep"></div>` +
    `<button type="button" class="exec-context-item" data-choose-closed="1"${closedCount ? "" : " disabled"}>Closed${closedCount ? ` · ${closedCount}` : ""} ▸</button>` +
    `<button type="button" class="exec-context-item" data-choose-new="1">＋ New chat here</button>`
  );
}

export const CHOOSER_CLOSED_MAX = 8;

export function chooserClosedHtml(
  closed: readonly { key: string; title: string }[],
  esc: Escape,
): string {
  return (
    `<div class="exec-context-head">Closed</div>` +
    closed
      .slice(0, CHOOSER_CLOSED_MAX)
      .map(
        (c) =>
          `<button type="button" class="exec-context-item" data-choose-key="${esc(c.key)}">${esc(c.title)}</button>`,
      )
      .join("") +
    `<div class="exec-context-sep"></div>` +
    `<button type="button" class="exec-context-item" data-choose-all="1">All in Projects…</button>`
  );
}
