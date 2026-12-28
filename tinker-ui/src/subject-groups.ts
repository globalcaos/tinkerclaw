// FORK 2026-12-17 (mega-chat subjects, tinker-ui.md §5.8CA) — the page half of the subjects.
//
// The owner reads only the area's mega-chat. One ask of his brings several messages from the butler: it took the work
// on, a worker sent it back for rework, and at last the result. By then the result is lost among the lines before it
// (his words, 2026-12-17 21:41). A SUBJECT is a Tasks board card (`t-…`); the butler ends each answer in the mega-chat
// with one marker on its very last line, `⟦subject:<card id>⟧`, or `⟦subject:<card id> final⟧` on the answer that
// brings the result (butler contract 6c-bis). On the page:
//   1. the marker is never shown: every assistant row is drawn, keyed (reportKey) and titled without it;
//   2. a tagged answer, and the row that opened its exchange, carry a small chip: the card's icon and name, its colour;
//   3. when a FINAL answer of a subject lands, the cycle of that subject (its tagged exchanges since its previous final)
//      is drawn at the final's place as: the cycle's first prompt of his, ONE folded bar with everything else of the
//      cycle, then the final answer with its usual buttons;
//   4. when he dismisses that final answer, the whole group becomes one faint line, so the message above it reads as
//      the last thing; one tap opens it again (the folded report's own `data-report-open`).
//
// Pure: no DOM, no storage. chat-units.ts strips the marker and records each exchange's span of units; this module
// regroups the units. app.ts hands over the board's cards as looks (name, icon, colour).

import { joinFolded } from "./repeat-fold.js";

/** A unit as chat-units.ts builds it (kept local: chat-units.ts imports this module). */
type Unit = { key: string; html: string };
type Escape = (s: string) => string;

// ── The marker ──

/** A card id as the board writes it. */
export const SUBJECT_ID_RE = /^t-[0-9a-z]{4,24}$/;
/** The whole last line: `⟦subject:<card id>⟧` or `⟦subject:<card id> final⟧` (blanks around it already trimmed). */
const MARK_LINE_RE = /^⟦subject:(t-[0-9a-z]{4,24})(\s+final)?⟧$/;
/**
 * A last line that is the start of a marker still being written (the live answer streams it a few characters at a
 * time): `⟦`, `⟦subj`, `⟦subject:t-ab`, `⟦subject:t-abcd fin`. Taken off too, so the page never shows half a marker.
 */
const PARTIAL_RE =
  /^⟦(?:s(?:u(?:b(?:j(?:e(?:c(?:t(?::(?:t(?:-[0-9a-z]{0,24}(?:\s+(?:f(?:i(?:n(?:a(?:l)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/;

export type SubjectMark = { id: string; final: boolean };

/**
 * An answer's text without its subject marker, and the marker. Only the LAST non-empty line counts; a marker anywhere
 * else is plain text and stays. A marker still being written is taken off with no mark. The text before the marker
 * keeps its own words; the blanks that ended it go.
 */
export function splitSubjectMarker(text: string): { text: string; mark: SubjectMark | null } {
  const end = text.trimEnd();
  if (!end) {
    return { text, mark: null };
  }
  const nl = end.lastIndexOf("\n");
  const last = end.slice(nl + 1).trim();
  const m = MARK_LINE_RE.exec(last);
  if (!m && !PARTIAL_RE.test(last)) {
    return { text, mark: null };
  }
  const rest = nl < 0 ? "" : end.slice(0, nl).trimEnd();
  return { text: rest, mark: m ? { id: m[1], final: !!m[2] } : null };
}

/** The text with no subject marker on its last line (splitSubjectMarker's text). */
export function stripSubjectMarker(text: string): string {
  return splitSubjectMarker(text).text;
}

type Block = { type?: unknown; text?: unknown };

/** The index of a row's last text block with words in it, or -1. */
function lastTextBlock(content: readonly unknown[]): number {
  for (let k = content.length - 1; k >= 0; k--) {
    const b = content[k] as Block | null;
    if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
      return k;
    }
  }
  return -1;
}

function isAssistant(row: unknown): boolean {
  return String((row as { role?: unknown } | null)?.role ?? "").toLowerCase() === "assistant";
}

/** The subject marker an assistant row ends with, or null (any other row, or no marker). */
export function rowSubject(row: unknown): SubjectMark | null {
  if (!isAssistant(row)) {
    return null;
  }
  const c = (row as { content?: unknown }).content;
  if (typeof c === "string") {
    return splitSubjectMarker(c).mark;
  }
  if (!Array.isArray(c)) {
    return null;
  }
  const k = lastTextBlock(c);
  return k < 0 ? null : splitSubjectMarker(String((c[k] as Block).text)).mark;
}

/**
 * The row as the page draws and keys it: an assistant row whose last line is a subject marker (or the start of one)
 * comes back as a shallow copy without it; every other row comes back as itself. The copy keeps every other field
 * (`_uid`, the stamps), so it draws exactly as the row would; the row itself is never changed.
 */
export function rowWithoutSubject<T>(row: T): T {
  if (!isAssistant(row)) {
    return row;
  }
  const r = row as unknown as { content?: unknown };
  const c = r.content;
  if (typeof c === "string") {
    const { text } = splitSubjectMarker(c);
    return text === c ? row : ({ ...r, content: text } as T);
  }
  if (!Array.isArray(c)) {
    return row;
  }
  const k = lastTextBlock(c);
  if (k < 0) {
    return row;
  }
  const was = String((c[k] as Block).text);
  const { text } = splitSubjectMarker(was);
  if (text === was) {
    return row;
  }
  const content = c.slice();
  content[k] = { ...(c[k] as object), text };
  return { ...r, content } as T;
}

/** A line that is only a subject marker, anywhere in a text (a compaction summary quotes answers word for word). */
const QUOTED_MARK_LINE_RE = /^[ \t>]*⟦subject:t-[0-9a-z]{4,24}(?:\s+final)?⟧[ \t]*\r?\n?/gm;

/** A text without the lines that are only a subject marker; the same string when it has none. */
export function withoutQuotedMarks(text: string): string {
  if (!text.includes("⟦subject:")) {
    return text;
  }
  const out = text.replace(QUOTED_MARK_LINE_RE, "");
  return out === text ? text : out;
}

/**
 * FORK 2026-12-18 — a row that is NOT a butler answer (his prompt, a compaction summary, a system row) drawn without
 * the subject-marker lines it quotes. Seen live in IT 12-18: the "continued from a previous conversation" summary
 * quoted two answers with their marker lines and the page showed them raw. Drawing only: report keys never read it.
 */
export function rowWithoutQuotedMarks<T>(row: T): T {
  if (isAssistant(row)) {
    return row;
  }
  const r = row as unknown as { content?: unknown };
  const c = r.content;
  if (typeof c === "string") {
    const text = withoutQuotedMarks(c);
    return text === c ? row : ({ ...r, content: text } as T);
  }
  if (!Array.isArray(c)) {
    return row;
  }
  let changed = false;
  const content = c.map((b) => {
    const blk = b as Block;
    if (!blk || typeof blk.text !== "string") {
      return b;
    }
    const text = withoutQuotedMarks(blk.text);
    if (text === blk.text) {
      return b;
    }
    changed = true;
    return { ...(b as object), text };
  });
  return changed ? ({ ...r, content } as T) : row;
}

// ── The look of a subject ──

/** The board's fallback colours (extensions/tinkerclaw-megachat/lib/task-cards.mjs SUBJECT_PALETTE): keep them equal. */
export const SUBJECT_PALETTE: readonly string[] = [
  "#b5651d",
  "#2e7d6b",
  "#7b5ea7",
  "#c0392b",
  "#2f6fa3",
  "#8a7a1f",
  "#a3487a",
  "#3f8f3f",
  "#d07a2b",
  "#5a6b7d",
];

/** A card id's fallback colour, the board's own choice (FNV-1a over its code points): one colour on every page. */
export function subjectColor(id: string): string {
  let h = 0x811c9dc5;
  for (const ch of id) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return SUBJECT_PALETTE[h % SUBJECT_PALETTE.length];
}

/** The icon a card with none shows. */
export const SUBJECT_ICON = "🔖";
/** An emoji (with its modifiers and joined parts) at the start of a title, then a space. */
const LEAD_EMOJI =
  /^(\p{Extended_Pictographic}(?:\uFE0F|\p{EMod}|\u200D\p{Extended_Pictographic})*)\s+/u;
/** The name a card the page has not read shows (an older server, or the board not read yet). */
export const SUBJECT_NAME = "Topic";
const COLOR_RE = /^#[0-9a-f]{3,8}$/i;

/**
 * What a chip, a bar and a faint line show of a subject. `texture` (FORK 2026-12-18, subjects weave) is set by
 * subjectLooksOf, which keeps subjects of one colour apart; absent = the hash of the id (subjectTexture).
 */
export type SubjectLook = {
  id: string;
  name: string;
  icon: string;
  color: string;
  texture?: SubjectTexture;
  /** FORK 2026-12-18 (topic blocks): its card is done, so its block offers Dismiss even with no final answer. */
  done?: boolean;
  /**
   * FORK 2026-12-25 (owner 21:36): where its task stands on the board. finished = every step done; going = a step is
   * still open, parked, waiting for him or asked again. Absent (no card, a dropped card, a state not read): no mark.
   */
  progress?: "finished" | "going";
};

/** The mark of a card's progress, from its steps (or its own state when it has none). Never a guess: else undefined. */
export function subjectProgressOf(card: {
  state?: string;
  steps?: readonly { state?: string }[];
}): "finished" | "going" | undefined {
  if (card.state === "dropped") return undefined;
  const steps = card.steps ?? [];
  if (steps.length) {
    if (steps.some((st) => typeof st.state !== "string")) return undefined;
    return steps.every((st) => st.state === "done") ? "finished" : "going";
  }
  if (card.state === "done") return "finished";
  return card.state === "going" || card.state === "parked" || card.state === "needs-you"
    ? "going"
    : undefined;
}

/** The progress mark on a topic line: an icon and a word (the page's language switch translates the word). */
export function subjectProgressHtml(look: SubjectLook): string {
  if (!look.progress) return "";
  const done = look.progress === "finished";
  return (
    `<span class="topic-mark topic-mark--${look.progress}" data-topic-mark="${look.progress}">` +
    `<span class="topic-mark-icon" aria-hidden="true">${done ? "✓" : "↻"}</span>` +
    `<span class="topic-mark-word">${done ? "Finished" : "Keeps going"}</span></span>`
  );
}

/** One card of the board as a look: its title, its icon or the default, its colour or the fallback. */
export function subjectLookOf(card: {
  id: string;
  title?: string;
  icon?: string | null;
  color?: string | null;
  state?: string;
  steps?: readonly { state?: string }[];
}): SubjectLook {
  const own = (card.icon ?? "").trim();
  const color = (card.color ?? "").trim();
  let icon = own && !/[<>⟦⟧]/.test(own) && own.length <= 16 ? own : "";
  let name = (card.title ?? "").trim();
  // FORK 2026-12-18 (subjects weave F3): a title that starts with an emoji ("🧹 Tasks board triage") gives the icon
  // when the card has none (or the same one), so the badge never shows two icons in a row.
  const lead = LEAD_EMOJI.exec(name);
  if (lead && (!icon || icon === lead[1])) {
    icon = lead[1];
    name = name.slice(lead[0].length).trim();
  }
  return {
    id: card.id,
    name: name || SUBJECT_NAME,
    icon: icon || SUBJECT_ICON,
    color: COLOR_RE.test(color) ? color : subjectColor(card.id),
    ...(card.state === "done" ? { done: true } : {}),
    ...(card.state !== undefined || card.steps ? progressOf(card) : {}),
  };
}

function progressOf(card: { state?: string; steps?: readonly { state?: string }[] }) {
  const progress = subjectProgressOf(card);
  return progress ? { progress } : {};
}

/** The look of a subject from the page's cards, or the fallback look of a card it does not know. */
export function subjectLook(id: string, looks?: ReadonlyMap<string, SubjectLook>): SubjectLook {
  // FORK 2026-12-28 (unsorted wakes): the Auto-remind block has its own look, as Unsorted has (topicBlocks).
  return looks?.get(id) ?? (id === AUTOREMIND_ID ? AUTOREMIND_LOOK : subjectLookOf({ id }));
}

// ── Texture, counts, badge and joins (FORK 2026-12-18, subjects weave: tinker-ui/SUBJECTS-WEAVE.md) ──
//
// A subject keeps one look in the mega-chat, the Docket, the Gantt and the Workers rail: colour, icon, title and a
// texture. Several subjects share a family colour; the texture tells them apart. No texture is a diagonal stripe: the
// Gantt draws a running bar with moving diagonal stripes (report-acts.css draws every texture).

/** The textures, in the order subjectLooksOf hands them out inside one colour. */
export const SUBJECT_TEXTURES = [
  "solid",
  "dots",
  "rows",
  "cols",
  "grid",
  "checks",
  "zigzag",
] as const;
export type SubjectTexture = (typeof SUBJECT_TEXTURES)[number];

/** The texture of a subject the board does not know: a second hash of its id, so it stays put across pages. */
export function subjectTexture(id: string): SubjectTexture {
  let h = 0x01000193;
  for (const ch of id) {
    h = Math.imul(h ^ (ch.codePointAt(0) ?? 0), 0x5bd1e995) >>> 0;
  }
  return SUBJECT_TEXTURES[h % SUBJECT_TEXTURES.length];
}

/**
 * The board's cards as looks, by card id. Subjects of one colour get different textures, oldest card first (then by
 * id), so a new subject never changes the texture of an older one of its colour; the eighth one of a colour repeats.
 */
export function subjectLooksOf(
  cards: readonly {
    id: string;
    title?: string;
    icon?: string | null;
    color?: string | null;
    createdAt?: number;
    state?: string;
    steps?: readonly { state?: string }[];
  }[],
): Map<string, SubjectLook> {
  const looks = cards.map((c) => ({ look: subjectLookOf(c), at: c.createdAt ?? 0 }));
  const byColor = new Map<string, { look: SubjectLook; at: number }[]>();
  for (const l of looks) {
    const k = l.look.color.toLowerCase();
    byColor.set(k, [...(byColor.get(k) ?? []), l]);
  }
  for (const same of byColor.values()) {
    same.sort(
      (a, b) => a.at - b.at || (a.look.id < b.look.id ? -1 : a.look.id > b.look.id ? 1 : 0),
    );
    same.forEach((l, i) => {
      l.look.texture = SUBJECT_TEXTURES[i % SUBJECT_TEXTURES.length];
    });
  }
  return new Map(looks.map((l) => [l.look.id, l.look]));
}

/** A subject's tasks (the card's steps) by state. `open` = every task not done. */
export type SubjectCounts = {
  tasks: number;
  open: number;
  needsYou: number;
  going: number;
  parked: number;
  done: number;
};

export function subjectCounts(steps: readonly { state: string }[]): SubjectCounts {
  const n: SubjectCounts = {
    tasks: steps.length,
    open: 0,
    needsYou: 0,
    going: 0,
    parked: 0,
    done: 0,
  };
  for (const s of steps) {
    if (s.state === "done") {
      n.done++;
      continue;
    }
    n.open++;
    if (s.state === "needs-you") {
      n.needsYou++;
    } else if (s.state === "parked") {
      n.parked++;
    } else {
      n.going++;
    }
  }
  return n;
}

/** "6 tasks · 2 open · 1 needs you": the count a badge carries (parts that are zero are left out, but not tasks). */
export function subjectCountWords(n: SubjectCounts): string {
  const parts = [`${n.tasks} task${n.tasks === 1 ? "" : "s"}`];
  if (n.open && n.open !== n.tasks) {
    parts.push(`${n.open} open`);
  } else if (n.open && n.tasks > 0) {
    parts.push("all open");
  }
  if (n.needsYou) {
    parts.push(`${n.needsYou} needs you`);
  }
  return parts.join(" · ");
}

/**
 * The one way every view draws a subject: swatch (colour and texture), icon, title, an optional count and an
 * optional unread number. `data-subject-focus` is the page's one hook for the shared subject filter (app.ts): a tap
 * on any badge, in any view, focuses that subject. `focus` marks the badge of the subject in focus.
 */
export function subjectBadgeHtml(
  look: SubjectLook,
  esc: Escape,
  opts: { count?: string; unread?: number; focus?: boolean; title?: string } = {},
): string {
  const count = opts.count ? `<span class="subject-badge-count">${esc(opts.count)}</span>` : "";
  const unread =
    opts.unread && opts.unread > 0
      ? `<span class="subject-badge-unread" aria-label="${opts.unread} unread">${opts.unread}</span>`
      : "";
  return (
    `<button type="button" class="subject-badge${opts.focus ? " is-focus" : ""}" ${lookAttrs(look, esc)} ` +
    `data-subject-focus="${esc(look.id)}" aria-pressed="${opts.focus ? "true" : "false"}" ` +
    `title="${esc(opts.title ?? look.name)}">` +
    `<span class="subject-swatch" aria-hidden="true"></span>${iconAndName(look, esc)}${count}${unread}</button>`
  );
}

/** A card as the joins need it: its steps' worker (ticket key) and ask time. */
type JoinCard = {
  id: string;
  steps: readonly { ticket: { key: string } | null; askedAt: number }[];
};

/** The subjects a worker served, newest task first. */
export function subjectsOfWorker(cards: readonly JoinCard[], workerKey: string): string[] {
  const last = new Map<string, number>();
  for (const c of cards) {
    for (const s of c.steps) {
      if (s.ticket?.key === workerKey) {
        last.set(c.id, Math.max(last.get(c.id) ?? 0, s.askedAt));
      }
    }
  }
  return [...last.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

/** How far an ask may sit from a task's ask time and still be that task (the butler files the step as it sends). */
export const ASK_MATCH_MS = 30 * 60_000;

/**
 * The subject of one ask a worker got at `at` (a Gantt bar): the task of that worker whose ask time is nearest,
 * within ASK_MATCH_MS; else the worker's only subject; else null (drawn plain, never guessed).
 */
export function subjectOfAsk(
  cards: readonly JoinCard[],
  workerKey: string,
  at: number,
): string | null {
  let best: { id: string; d: number } | null = null;
  for (const c of cards) {
    for (const s of c.steps) {
      if (s.ticket?.key !== workerKey) {
        continue;
      }
      const d = Math.abs(s.askedAt - at);
      if (d <= ASK_MATCH_MS && (!best || d < best.d)) {
        best = { id: c.id, d };
      }
    }
  }
  if (best) {
    return best.id;
  }
  const all = subjectsOfWorker(cards, workerKey);
  return all.length === 1 ? all[0] : null;
}

// ── The markup (a contract with the screenshot lane: keep the class and attribute names) ──

function lookAttrs(look: SubjectLook, esc: Escape): string {
  const color = COLOR_RE.test(look.color) ? look.color : subjectColor(look.id);
  const texture = look.texture ?? subjectTexture(look.id);
  return `data-subject="${esc(look.id)}" data-texture="${texture}" style="--subject:${color}"`;
}

function iconAndName(look: SubjectLook, esc: Escape): string {
  return (
    `<span class="subject-icon" aria-hidden="true">${esc(look.icon)}</span>` +
    `<span class="subject-name">${esc(look.name)}</span>`
  );
}

/** FORK 2026-12-18 (subjects weave): the swatch (colour and texture) every chip, bar and faint line shows first. */
function swatchIconAndName(look: SubjectLook, esc: Escape): string {
  return `<span class="subject-swatch" aria-hidden="true"></span>${iconAndName(look, esc)}`;
}

/** What a chip shows besides the look (FORK 2026-12-18, subjects weave). */
export type SubjectChipOpts = {
  /** The subject is the one in focus: the chip reads as pressed. */
  focus?: boolean;
  /** The subject is open (its exchange is after its last final): the chip carries the fold caret. */
  open?: boolean;
  /** The row it sits on is unread: a small dot in the subject's colour. */
  unread?: boolean;
};

/**
 * The chip on a tagged prompt (`prompt`, right with his bubble) or on a tagged answer (`answer`). FORK 2026-12-18
 * (subjects weave): its body is a button with the page's `data-subject-focus` (a tap shows only this subject); an open
 * subject adds a caret, `data-subject-fold`, that folds the subject, and the chip `data-subject-hold`, the long press
 * that does the same on the phone.
 */
export function subjectChipHtml(
  look: SubjectLook,
  where: "prompt" | "answer",
  esc: Escape,
  opts: SubjectChipOpts = {},
): string {
  const id = esc(look.id);
  const dot = opts.unread
    ? `<span class="subject-chip-dot" role="img" aria-label="unread"></span>`
    : "";
  const fold = opts.open
    ? `<button type="button" class="subject-chip-fold" data-subject-fold="${id}" ` +
      `aria-label="Fold this topic" title="Fold this topic">▾</button>`
    : "";
  return (
    `<div class="subject-chip subject-chip--${where}${opts.unread ? " is-unread" : ""}` +
    `${opts.focus ? " is-focus" : ""}" ${lookAttrs(look, esc)}${opts.open ? ` data-subject-hold="${id}"` : ""} ` +
    `title="${esc(look.name)}">` +
    `<button type="button" class="subject-chip-focus" data-subject-focus="${id}" ` +
    `aria-pressed="${opts.focus ? "true" : "false"}" title="${esc(`Gather ${look.name} at the bottom`)}">` +
    `${swatchIconAndName(look, esc)}${dot}</button>${fold}</div>`
  );
}

/** The bar's words: "N earlier messages". */
export function earlierWords(n: number): string {
  return `${n} earlier message${n === 1 ? "" : "s"}`;
}

/** The words of an open subject's fold, which holds all its messages: "N messages". */
export function messagesWords(n: number): string {
  return `${n} message${n === 1 ? "" : "s"}`;
}

/** " · N unread" on a bar, or "" when none. */
function unreadWords(n: number | undefined): string {
  return n && n > 0 ? `<span class="subject-bar-unread">· ${n} unread</span>` : "";
}

/**
 * The folded bar of a cycle: one line ("▸ <icon> <name> · N earlier messages"), then everything it holds, kept in the
 * page and hidden while closed (the chat is paper: nothing written leaves it). `data-tid` makes it a fold like the
 * Reasoning group's: a tap toggles `groupId` in the page's expanded set and repaints in place (app.ts).
 */
export function subjectBarHtml(
  groupId: string,
  look: SubjectLook,
  count: number,
  open: boolean,
  inner: string,
  esc: Escape,
  opts: { unread?: number; fold?: boolean } = {},
): string {
  // FORK 2026-12-18 (subjects weave): `fold` = an OPEN subject he folded (no final yet). The bar holds all its messages,
  // is always closed, and a tap unfolds the subject (`data-subject-fold`, the chip caret's own toggle), not the bar.
  const hook = opts.fold
    ? `data-subject-fold="${esc(look.id)}" title="${esc(`Unfold ${look.name}`)}"`
    : `data-tid="${esc(groupId)}"`;
  const words = opts.fold ? messagesWords(count) : earlierWords(count);
  return (
    `<div class="subject-group${opts.fold ? " subject-group--folded" : ""}" ${lookAttrs(look, esc)}>` +
    `<button type="button" class="subject-bar" ${hook} aria-expanded="${open}">` +
    `<span class="subject-bar-caret" aria-hidden="true">${open ? "▾" : "▸"}</span>${swatchIconAndName(look, esc)}` +
    `<span class="subject-bar-count">· ${words}</span>${unreadWords(opts.unread)}</button>` +
    `<div class="subject-bar-body"${open ? "" : " hidden"}>${inner}</div></div>`
  );
}

/**
 * A dismissed cycle: one faint line, "<icon> <name> · <gist>", and the whole group kept hidden under it. The line is
 * the folded report's own Open (`data-report-open` in `[data-report-key]`), so a tap opens it as a folded report
 * opens, and the hidden body is a `.report-body`, whose buttons the page never acts on.
 */
export function subjectFaintHtml(
  key: string,
  look: SubjectLook,
  gist: string,
  time: string,
  inner: string,
  err: string | undefined,
  esc: Escape,
): string {
  const errHtml = err ? `<div class="report-err" role="alert">${esc(err)}</div>` : "";
  return (
    `<div class="subject-faint" data-report-key="${esc(key)}" ${lookAttrs(look, esc)}>` +
    `<button type="button" class="subject-faint-line" data-report-open aria-expanded="false" ` +
    `title="${esc(`${look.name}: ${gist || "dismissed"}. Tap to open`)}">` +
    `${swatchIconAndName(look, esc)}<span class="subject-faint-gist">${esc(gist)}</span>` +
    `<span class="subject-faint-time">${esc(time)}</span></button>` +
    `${errHtml}<div class="report-body" hidden>${inner}</div></div>`
  );
}

// ── The regrouping pass ──

/** The report of a final answer, as chat-units.ts found it (ReportFound): `openerUnit` is moved to the group's top. */
export type SubjectReport = {
  key: string;
  title: string;
  time: string;
  folded: boolean;
  receipt?: "unseen" | "glimpsed" | "read";
  openerUnit: string;
};

/** One exchange of the feed: its prompt (or wake) and the run that answers it, as a span of units. */
export type SubjectExchange = {
  /** Its units are `units[start..end)`; `units[start]` is its opening row when `opener` holds. */
  start: number;
  end: number;
  opener: boolean;
  /** The opening row is a prompt of his own. */
  owner: boolean;
  /** The marker its answer ends with, or null: untagged, it is never moved. */
  mark: SubjectMark | null;
  /** Its answer is complete (nothing streams in it, the turn is over): only then can a final close a cycle. */
  complete: boolean;
  /**
   * FORK 2026-12-21: its turn is over and wrote no answer (a wake with nothing to say, a prompt he stopped). It belongs to
   * a topic like any other, but it is never a topic's latest answer: it moves, opens and reopens nothing.
   */
  settled?: boolean;
  /** The topic the backfill gives a settled one, or null. */
  home?: string | null;
  /** Its answer rows: the bar counts them. */
  answers: number;
  /** Its complete report (chat-units.ts ReportFound), or null. */
  report: SubjectReport | null;
  /** FORK 2026-12-18 (subjects weave): when its last row was written; absent = not known (counts as new). */
  at?: number;
  /**
   * FORK 2026-12-18 (subjects weave): his receipt of its report (report-acts.ts shownReceipt; a report folded by a
   * Read is "read"). Absent: not a report, or the server keeps no receipts; such an exchange is never unread.
   */
  receipt?: "unseen" | "glimpsed" | "read";
  /** FORK 2026-12-28 (unsorted wakes): the ticket key on the opening row's first `⟦FROM⟧` line (a ticket's wake). */
  from?: string;
  /** FORK 2026-12-28 (unsorted wakes): the opening row is an Auto-remind fire (`⟦AGENT:⏰ Reminder⟧`). */
  reminder?: boolean;
};

/**
 * FORK 2026-12-28 (unsorted wakes: show which topic each wake spends its tokens on) — the topic a wake
 * serves when the butler wrote no `⟦subject:…⟧` line for it (a NO_REPLY can carry none; some answers forgot it).
 * Measured over the 7 days to 28 Dec: 2,156 of the 2,500 Unsorted exchanges were such ticket wakes. In order:
 *   1. the topic the butler gave the nearest other wake from the same ticket (the latest before it, else the first
 *      after it), so a ticket's silent wakes sit with its tagged ones;
 *   2. the ticket's one card on the board (`ticketTopics`: ticket key -> card id, only tickets with one card);
 *   3. an Auto-remind fire goes to the Auto-remind topic.
 * Never `final` (only the butler's own mark closes a topic). A settled exchange gets it as `home`, so it still moves,
 * opens and reopens nothing; a complete one as its mark, except into a topic whose latest mark so far was `final`
 * (by any exchange): a guess never reopens a closed topic, so that answer stays Unsorted, in view. A run still being written and his own prompts are left alone.
 */
export function inferWakeTopics(
  exchanges: readonly SubjectExchange[],
  ticketTopics?: ReadonlyMap<string, string>,
): SubjectExchange[] {
  const own = (e: SubjectExchange) => e.mark?.id ?? e.home ?? null;
  // Two passes, linear: each ticket's latest own topic before an exchange, and its first one after.
  const before: Array<string | null> = exchanges.map(() => null);
  const after: Array<string | null> = exchanges.map(() => null);
  const seen = new Map<string, string>();
  exchanges.forEach((e, i) => {
    if (!e.from) return;
    before[i] = seen.get(e.from) ?? null;
    const t = own(e);
    if (t) seen.set(e.from, t);
  });
  seen.clear();
  for (let i = exchanges.length - 1; i >= 0; i--) {
    const e = exchanges[i];
    if (!e.from) continue;
    after[i] = seen.get(e.from) ?? null;
    const t = own(e);
    if (t) seen.set(e.from, t);
  }
  // topic id -> closed by its latest own mark so far (`final`), whoever wrote it: no complete answer is guessed into a
  // closed topic (topicClosed reads the topic's last exchange)
  const closed = new Map<string, boolean>();
  return exchanges.map((e, i) => {
    const out = (() => {
      if (own(e) || e.owner || !(e.complete || e.settled) || !(e.from || e.reminder)) {
        return e;
      }
      const id =
        (e.from ? (before[i] ?? after[i] ?? ticketTopics?.get(e.from)) : undefined) ??
        (e.reminder ? AUTOREMIND_ID : undefined);
      if (!id || (!e.settled && closed.get(id))) {
        return e;
      }
      return e.settled ? { ...e, home: id } : { ...e, mark: { id, final: false } };
    })();
    if (out.mark) closed.set(out.mark.id, out.mark.final);
    return out;
  });
}

/**
 * FORK 2026-12-28 (unsorted wakes) — ticket session key -> the one card whose steps name it (a joined card counts as the
 * card it went into, `joined`). A ticket on two cards names neither: inferWakeTopics then leaves its wake alone.
 */
export function ticketTopicsOf(
  cards: readonly { id: string; steps?: readonly { ticket?: { key?: string } | null }[] }[],
  joined?: Readonly<Record<string, string>>,
): Map<string, string> {
  const seen = new Map<string, string | null>();
  for (const c of cards) {
    const id = joined?.[c.id] ?? c.id;
    for (const s of c.steps ?? []) {
      const key = s.ticket?.key;
      if (!key) continue;
      const had = seen.get(key);
      seen.set(key, had === undefined || had === id ? id : null);
    }
  }
  return new Map([...seen].filter((kv): kv is [string, string] => kv[1] !== null));
}

/** Each closed cycle by the index of its final, and each subject's exchanges after its last complete final. */
function cyclesOf(exchanges: readonly SubjectExchange[]): {
  cycles: Map<number, number[]>;
  pending: Map<string, number[]>;
  seen: Set<string>;
} {
  const cycles = new Map<number, number[]>();
  const pending = new Map<string, number[]>();
  const seen = new Set<string>();
  exchanges.forEach((e, i) => {
    if (!e.mark || e.end <= e.start) {
      return;
    }
    seen.add(e.mark.id);
    const list = pending.get(e.mark.id) ?? [];
    list.push(i);
    if (e.mark.final && e.complete) {
      pending.delete(e.mark.id);
      if (list.length > 1 || e.report?.folded) {
        cycles.set(i, list);
      }
    } else {
      pending.set(e.mark.id, list);
    }
  });
  return { cycles, pending, seen };
}

/**
 * FORK 2026-12-18 (subjects weave, never miss) — each exchange's unread messages: its answer rows when its report is
 * still `unseen` (the page's glimpse rule never saw its head in view, he never ticked Read) and it is newer than the
 * newest exchange of the same subject he did glimpse or read. Older unseen ones of that subject he has scrolled past,
 * as the chat's seen stamp would say. Per subject, so focusing one subject never marks another's messages seen; an
 * exchange of unknown time counts as new (report-acts.ts seenByReads does the same). Untagged exchanges: 0.
 */
export function exchangeUnread(exchanges: readonly SubjectExchange[]): number[] {
  const floor = new Map<string, number>();
  for (const e of exchanges) {
    if (e.mark && e.receipt && e.receipt !== "unseen" && typeof e.at === "number") {
      floor.set(e.mark.id, Math.max(floor.get(e.mark.id) ?? -Infinity, e.at));
    }
  }
  return exchanges.map((e) => {
    if (!e.mark || e.receipt !== "unseen" || e.end <= e.start) {
      return 0;
    }
    const f = floor.get(e.mark.id);
    return f !== undefined && typeof e.at === "number" && e.at <= f ? 0 : Math.max(e.answers, 1);
  });
}

/** What the page keeps of the feed's subjects after a paint (FORK 2026-12-18, subjects weave). */
export type SubjectStates = {
  /** Unread messages per subject (exchangeUnread, added up); a subject with none is absent. */
  unread: Map<string, number>;
  /** Subjects open in the feed: exchanges after their last complete final (or no final at all). */
  open: Set<string>;
  /** Subjects whose last exchange in the feed is a complete final: a fold kept for one of them is spent. */
  closed: Set<string>;
  /** Exchanges per subject. */
  messages: Map<string, number>;
  /** FORK 2026-12-18 (topic gather): per subject, when he last asked about it (a prompt of his, answered with its mark). */
  asked: Map<string, number>;
};

export function subjectStatesOf(exchanges: readonly SubjectExchange[]): SubjectStates {
  const { pending, seen } = cyclesOf(exchanges);
  const unread = new Map<string, number>();
  const messages = new Map<string, number>();
  const asked = new Map<string, number>();
  exchangeUnread(exchanges).forEach((n, i) => {
    const e = exchanges[i];
    const id = e.mark?.id;
    if (!id || e.end <= e.start) {
      return;
    }
    messages.set(id, (messages.get(id) ?? 0) + 1);
    if (e.owner && typeof e.at === "number") {
      asked.set(id, Math.max(asked.get(id) ?? 0, e.at));
    }
    if (n > 0) {
      unread.set(id, (unread.get(id) ?? 0) + n);
    }
  });
  const open = new Set(pending.keys());
  return {
    unread,
    open,
    closed: new Set([...seen].filter((id) => !open.has(id))),
    messages,
    asked,
  };
}

// ── The chips, filled in after the feed is built ──
//
// chat-units.ts puts a chip where it belongs (an answer's first row, before the rail wraps it; the row that opened the
// exchange) before it knows whether the subject is open, whether the row is unread, or what is in focus: those need the
// whole feed. So it leaves a slot, an HTML comment (a slot left unfilled draws nothing), and fillSubjectChips writes
// every chip once the feed is complete, inside bars and folded lines too.

const SLOT_RE = /<!--subject-chip:(\d+):(prompt|answer)-->/g;

/** The slot of exchange `n`'s chip on its prompt or its answer. */
export function subjectChipSlot(n: number, where: "prompt" | "answer"): string {
  return `<!--subject-chip:${n}:${where}-->`;
}

/** Every chip slot in `units`, written: the look, the focus, the caret of an open subject, the dot of an unread answer. */
export function fillSubjectChips(
  units: readonly Unit[],
  exchanges: readonly SubjectExchange[],
  looks: ReadonlyMap<string, SubjectLook> | undefined,
  esc: Escape,
  focus: string | null = null,
  /** FORK 2026-12-18 (topic blocks): false = no fold caret on the chips (every block is already folded). */
  fold = true,
): Unit[] {
  const { pending } = cyclesOf(exchanges);
  const open = new Set(fold ? [...pending.values()].flat() : []);
  const unread = exchangeUnread(exchanges);
  return units.map((u) => {
    if (!u.html.includes("<!--subject-chip:")) {
      return u;
    }
    const html = u.html.replace(SLOT_RE, (_all, n: string, where: "prompt" | "answer") => {
      const i = Number(n);
      const id = exchanges[i]?.mark?.id;
      // A fixed block (Unsorted, Auto-remind) is not a focus: its rows carry no chip, as Unsorted rows never did.
      if (!id || isFixedTopic(id)) {
        return "";
      }
      return subjectChipHtml(subjectLook(id, looks), where, esc, {
        focus: focus === id,
        open: open.has(i),
        unread: where === "answer" && unread[i] > 0,
      });
    });
    return { key: u.key, html };
  });
}

/**
 * FORK 2026-12-18 (subjects weave, gather) — the thin line at the top of the chat while a subject is gathered:
 * "<badge> gathered below · N unread · Put back". The badge and Show all both carry the page's `data-subject-focus` of the
 * subject in focus, so a tap on either clears it (the shared toggle). `messages` 0: the chat holds nothing of it.
 */
export function subjectFocusLineHtml(
  look: SubjectLook,
  unread: number,
  messages: number,
  esc: Escape,
): string {
  const state =
    messages > 0
      ? `<span class="subject-focus-unread${unread > 0 ? " has-unread" : ""}">· ${unread} unread</span>`
      : `<span class="subject-focus-none">· nothing of it in this chat yet</span>`;
  return (
    `<div class="subject-focus-line" role="status" ${lookAttrs(look, esc)}>` +
    subjectBadgeHtml(look, esc, { focus: true, title: "Put the topic back in place" }) +
    `<span class="subject-focus-only">gathered below</span>${state}` +
    `<button type="button" class="subject-focus-all" data-subject-focus="${esc(look.id)}">Put back</button></div>`
  );
}

/** What regroupSubjects does beyond today's fold under a final (FORK 2026-12-18, subjects weave). */
export type SubjectViewOpts = {
  /**
   * The subject GATHERED (owner, 2026-12-18 11:33): every exchange of it leaves its place and is drawn together at the
   * bottom, under one head line; everything else stays above, in its order. Nothing is hidden.
   */
  focus?: string | null;
  /** The OPEN subjects he folded: their complete exchanges after their last final become one bar. */
  folded?: ReadonlySet<string>;
  /** The subjects he DISMISSED, with when: each is one line at the place of its latest complete exchange. */
  dismissed?: ReadonlyMap<string, number>;
  reopened?: ReadonlyMap<string, number>;
  rememberOpenTopics?: (ids: readonly string[]) => void;
  pending?: ReadonlyMap<string, readonly number[]>;
  /**
   * FORK 2026-12-25 (owner 21:32): the unit keys on his screen as the page drew them last (frozen while the page is
   * hidden). No automatic fold touches them: an exchange he can see stays open and its topic does not rest. Only his
   * own tap (Dismiss, a gather) folds what he is looking at.
   */
  onScreen?: ReadonlySet<string>;
  /** Report keys he glimpsed or read before REST_CUTOFF (app.ts, from the server's receipt times). */
  restedBefore?: ReadonlySet<string>;
};

/**
 * The head of a gathered subject: its badge (a tap puts it back), its message count and unread, and Put back. Dismiss
 * is at the foot of every topic (owner 2026-12-18 17:50).
 */
export function subjectGatherHeadHtml(
  look: SubjectLook,
  messages: number,
  unread: number,
  esc: Escape,
): string {
  return (
    `<div class="subject-gather-head" role="group" aria-label="${esc(`${look.name}, gathered`)}" ${lookAttrs(look, esc)}>` +
    subjectBadgeHtml(look, esc, { focus: true, title: "Put the topic back in place" }) +
    `<span class="subject-gather-count">· ${esc(messagesWords(messages))}</span>${unreadWords(unread)}` +
    `<span class="subject-gather-acts">` +
    `<button type="button" class="subject-gather-back" data-subject-focus="${esc(look.id)}">Put back</button>` +
    `</span></div>`
  );
}

/**
 * A dismissed subject: one line, "▸ <swatch icon name> · dismissed · N messages · M unread", its messages kept closed
 * under it. A tap opens the subject again and gathers it (`data-subject-undismiss`, app.ts).
 */
export function subjectDismissedHtml(
  look: SubjectLook,
  count: number,
  unread: number,
  inner: string,
  esc: Escape,
  rested = false,
): string {
  return (
    `<div class="subject-group subject-group--dismissed" data-topic-closure="${rested ? "legacy" : "dismiss"}" ${lookAttrs(look, esc)}>` +
    `<button type="button" class="subject-bar" data-subject-undismiss="${esc(look.id)}" aria-expanded="false" ` +
    `title="${esc(`Open ${look.name} again`)}">` +
    `<span class="subject-bar-caret" aria-hidden="true">▸</span>${swatchIconAndName(look, esc)}` +
    `<span class="subject-bar-count">· ${rested ? "" : "dismissed · "}${messagesWords(count)}</span>${unreadWords(unread)}` +
    `${subjectProgressHtml(look)}</button>` +
    `<div class="subject-bar-body" hidden>${inner}</div></div>`
  );
}

/** A run of collapsed messages inside a gathered subject (interim answers, wake lines): "N interim messages". */
function interimBarHtml(
  groupId: string,
  look: SubjectLook,
  count: number,
  open: boolean,
  inner: string,
  unread: number,
  esc: Escape,
): string {
  const n = Math.max(count, 1);
  return (
    `<div class="subject-group subject-group--interim" ${lookAttrs(look, esc)}>` +
    `<button type="button" class="subject-bar" data-tid="${esc(groupId)}" aria-expanded="${open}">` +
    `<span class="subject-bar-caret" aria-hidden="true">${open ? "▾" : "▸"}</span>` +
    `<span class="subject-bar-count">${n} interim message${n === 1 ? "" : "s"}</span>${unreadWords(unread)}</button>` +
    `<div class="subject-bar-body"${open ? "" : " hidden"}>${inner}</div></div>`
  );
}

/**
 * The units regrouped by subject. Exchanges with no mark, and those of a subject whose final has not landed, keep
 * their place. At each complete final of a subject S, the cycle of S (every exchange tagged S after the previous final
 * of S, this final included) is drawn at the final's place: the cycle's first prompt of his (else its first opening
 * row), one bar holding every other unit of the cycle in order, then the final's own run. Dismissed (the final's
 * report folded), the whole cycle is one faint line instead. A cycle of one exchange is left as it is, unless
 * dismissed. Units no exchange holds keep their place. `expanded` is the page's set of open folds; `errors` the
 * report errors by key.
 *
 * FORK 2026-12-18 (subjects weave): an open subject in `opts.folded` has its complete exchanges after its last final
 * drawn as one closed bar at the place of the latest of them (a live one stays out, in view); a tap on it unfolds the
 * subject. The bars count unread messages (exchangeUnread).
 *
 * FORK 2026-12-18 (topic gather, owner 11:33): `opts.focus` GATHERS its subject: every exchange of it leaves its place
 * and is drawn at the bottom, after a head line, in order. Inside, his prompts and the final answers (and a run still
 * being written) stay open; the blue wake lines and the interim answers fold into "N interim messages" bars. Nothing
 * else moves and nothing is hidden. `opts.dismissed`: each subject he dismissed (not the gathered one) is one line at
 * the place of its latest complete exchange; its live exchange stays out, in view. Unread on that line counts only
 * what came after he dismissed it.
 */
export function regroupSubjects(
  units: readonly Unit[],
  exchanges: readonly SubjectExchange[],
  looks: ReadonlyMap<string, SubjectLook> | undefined,
  expanded: ReadonlySet<string>,
  esc: Escape,
  errors?: ReadonlyMap<string, string>,
  opts: SubjectViewOpts = {},
): Unit[] {
  const { cycles, pending } = cyclesOf(exchanges);
  const focus = opts.focus ?? null;
  const dismissedAt = (id: string | undefined) =>
    id && id !== focus ? opts.dismissed?.get(id) : undefined;
  // Each open fold, by the index of its latest complete exchange.
  const folds = new Map<number, { id: string; list: number[] }>();
  for (const [id, list] of pending) {
    if (!opts.folded?.has(id) || id === focus || dismissedAt(id) !== undefined) {
      continue;
    }
    const done = list.filter((i) => exchanges[i].complete);
    if (done.length > 0) {
      folds.set(done[done.length - 1], { id, list: done });
    }
  }
  // Each dismissed subject, by the index of its latest complete exchange; the rest of its complete ones are gone.
  const dismissLines = new Map<number, { id: string; list: number[] }>();
  const gone = new Set<number>();
  if (opts.dismissed?.size) {
    const byId = new Map<string, number[]>();
    exchanges.forEach((e, i) => {
      if (e.mark && e.complete && e.end > e.start && dismissedAt(e.mark.id) !== undefined) {
        byId.set(e.mark.id, [...(byId.get(e.mark.id) ?? []), i]);
      }
    });
    for (const [id, list] of byId) {
      dismissLines.set(list[list.length - 1], { id, list });
      for (const i of list.slice(0, -1)) {
        gone.add(i);
      }
    }
  }
  if (cycles.size === 0 && folds.size === 0 && !focus && dismissLines.size === 0) {
    return units.slice();
  }
  const unread = exchangeUnread(exchanges);
  const moved = new Set<number>();
  for (const [last, list] of [...cycles, ...[...folds].map(([k, f]) => [k, f.list] as const)]) {
    for (const i of list) {
      if (i !== last) {
        moved.add(i);
      }
    }
  }
  const at = (e: SubjectExchange) => units.slice(e.start, e.end);
  const groupOf = (fin: number, list: number[]): Unit[] => {
    const f = exchanges[fin];
    const look = subjectLook(f.mark!.id, looks);
    const top = units[f.start];
    if (f.report?.folded) {
      const inner = joinFolded(list.flatMap((i) => at(exchanges[i])));
      return [
        {
          key: `subject-faint:${top.key}`,
          html: subjectFaintHtml(
            f.report.key,
            look,
            f.report.title,
            f.report.time,
            inner,
            errors?.get(f.report.key),
            esc,
          ),
        },
      ];
    }
    const shown =
      list.find((i) => exchanges[i].opener && exchanges[i].owner) ??
      list.find((i) => exchanges[i].opener);
    const inBar: Unit[] = [];
    let count = 0;
    let barUnread = 0;
    for (const i of list) {
      const e = exchanges[i];
      const rest = at(e);
      if (i === fin) {
        if (e.opener && i !== shown) {
          inBar.push(rest[0]);
          count += 1;
        }
        continue; // its run is the answer under the bar
      }
      barUnread += unread[i];
      if (i === shown) {
        rest.shift(); // its prompt is drawn on top
        count += e.answers;
      } else {
        count += (e.opener ? 1 : 0) + e.answers;
      }
      inBar.push(...rest);
    }
    const out: Unit[] = [];
    if (shown !== undefined) {
      out.push(units[exchanges[shown].start]);
      if (f.report) {
        f.report.openerUnit = units[exchanges[shown].start].key; // opening the group lands on its prompt
      }
    }
    if (inBar.length > 0) {
      const groupId = `sg-${top.key}`;
      const open = expanded.has(groupId);
      out.push({
        key: `subject-bar:${top.key}`,
        html: subjectBarHtml(groupId, look, Math.max(count, 1), open, joinFolded(inBar), esc, {
          unread: barUnread,
        }),
      });
    }
    out.push(...units.slice(f.start + (f.opener ? 1 : 0), f.end));
    return out;
  };
  const foldOf = (id: string, list: number[]): Unit => {
    let count = 0;
    let n = 0;
    for (const i of list) {
      count += (exchanges[i].opener ? 1 : 0) + exchanges[i].answers;
      n += unread[i];
    }
    const inner = list
      .flatMap((i) => at(exchanges[i]))
      .map((u) => u.html)
      .join("");
    return {
      key: `subject-fold:${id}`,
      html: subjectBarHtml(
        `sf-${id}`,
        subjectLook(id, looks),
        Math.max(count, 1),
        false,
        inner,
        esc,
        {
          unread: n,
          fold: true,
        },
      ),
    };
  };
  const dismissedOf = (id: string, list: number[]): Unit => {
    const since = opts.dismissed?.get(id) ?? 0;
    let count = 0;
    let n = 0;
    for (const i of list) {
      const e = exchanges[i];
      count += (e.opener ? 1 : 0) + e.answers;
      if (typeof e.at === "number" && e.at > since) {
        n += unread[i];
      }
    }
    const inner = list
      .flatMap((i) => at(exchanges[i]))
      .map((u) => u.html)
      .join("");
    return {
      key: `subject-dismissed:${id}`,
      html: subjectDismissedHtml(subjectLook(id, looks), Math.max(count, 1), n, inner, esc),
    };
  };
  const gatherOf = (id: string): Unit[] => {
    const list = exchanges.flatMap((e, i) => (e.mark?.id === id && e.end > e.start ? [i] : []));
    return gatherUnits(
      id,
      list,
      list.at(-1) ?? -1,
      units,
      exchanges,
      looks,
      expanded,
      esc,
      errors,
      unread,
    );
  };
  const byStart = new Map<number, number>();
  exchanges.forEach((e, i) => {
    if (e.end > e.start) {
      byStart.set(e.start, i);
    }
  });
  const out: Unit[] = [];
  for (let u = 0; u < units.length; ) {
    const i = byStart.get(u);
    if (i === undefined) {
      out.push(units[u]);
      u++;
      continue;
    }
    const e = exchanges[i];
    u = e.end;
    if (focus && e.mark?.id === focus) {
      continue; // gathered at the bottom
    }
    const line = dismissLines.get(i);
    const list = cycles.get(i);
    const fold = folds.get(i);
    if (line) {
      out.push(dismissedOf(line.id, line.list));
    } else if (gone.has(i)) {
      continue;
    } else if (list) {
      out.push(...groupOf(i, list));
    } else if (fold) {
      out.push(foldOf(fold.id, fold.list));
    } else if (!moved.has(i)) {
      out.push(...at(e));
    }
  }
  if (focus) {
    out.push(...gatherOf(focus));
  }
  return out;
}

/**
 * A gathered subject (`opts.focus`): a head line, then every exchange of it in order, his prompts and the finals (and a
 * run still being written) open, the wake lines and interim answers folded into "N interim messages" bars.
 */
function gatherUnits(
  id: string,
  list: readonly number[],
  latest: number,
  units: readonly Unit[],
  exchanges: readonly SubjectExchange[],
  looks: ReadonlyMap<string, SubjectLook> | undefined,
  expanded: ReadonlySet<string>,
  esc: Escape,
  errors: ReadonlyMap<string, string> | undefined,
  unread: readonly number[],
): Unit[] {
  const at = (e: SubjectExchange) => units.slice(e.start, e.end);
  const look = subjectLook(id, looks);
  const body: Unit[] = [];
  let pend: Unit[] = [];
  let pendCount = 0;
  let pendUnread = 0;
  const flush = () => {
    if (pend.length === 0) {
      return;
    }
    const groupId = `sgx-${pend[0].key}`;
    body.push({
      key: `subject-interim:${pend[0].key}`,
      html: interimBarHtml(
        groupId,
        look,
        pendCount,
        expanded.has(groupId),
        joinFolded(pend),
        pendUnread,
        esc,
      ),
    });
    pend = [];
    pendCount = 0;
    pendUnread = 0;
  };
  let total = 0;
  let totalUnread = 0;
  for (const i of list) {
    const e = exchanges[i];
    const rest = at(e);
    total += (e.opener ? 1 : 0) + e.answers;
    totalUnread += unread[i];
    // A final (or a run still being written) stays open; any other answer is interim. FORK 2026-12-18 (topic blocks):
    // the topic's latest answer stays open too, final or not.
    const open = !!e.mark?.final || (!e.complete && !e.settled) || i === latest;
    if (open && e.complete && e.report?.folded) {
      flush(); // a final he dismissed by itself: its faint line, as in place
      body.push({
        key: `subject-faint:${rest[0].key}`,
        html: subjectFaintHtml(
          e.report.key,
          look,
          e.report.title,
          e.report.time,
          joinFolded(rest),
          errors?.get(e.report.key),
          esc,
        ),
      });
      continue;
    }
    if (e.opener) {
      if (e.owner) {
        flush();
        body.push(rest[0]); // his prompt: always open
      } else {
        pend.push(rest[0]); // a wake line: folds
        pendCount += 1;
      }
    }
    const run = rest.slice(e.opener ? 1 : 0);
    if (open) {
      flush();
      body.push(...run);
    } else if (run.length > 0) {
      pend.push(...run);
      pendCount += e.answers;
      pendUnread += unread[i];
    }
  }
  flush();
  const lastE = list.length ? exchanges[list[list.length - 1]] : undefined;
  return tintRows(
    [
      {
        key: `subject-gather-head:${id}`,
        html: subjectGatherHeadHtml(look, Math.max(total, 1), totalUnread, esc),
      },
      ...body,
      ...(lastE ? [topicFootUnit(look, esc)] : []),
    ],
    look,
  );
}

// ── Topic blocks (FORK 2026-12-18, owner 17:01) ──
//
// "Only the bare minimum of messages should be visible by default." The mega-chat is drawn as one block per topic,
// blocks in the order of their last activity (newest at the bottom), each on a faint wash of its colour: a head (the
// badge, its message count, unread), ONE closed bar with everything older, his latest prompt about it, and the latest
// answer (or the run being written). Dismiss is at the foot of EVERY block, finished or not, old or Unsorted (owner
// 2026-12-18 17:50/17:51: dismiss = out of his view; running work goes on). A dismissed topic that gets anything
// written after the dismissal (a new answer, not only a new prompt) opens again by itself, the new input at its end.
// Exchanges with no topic (no mark and no backfill) are the Unsorted block. A run still being written with no topic
// yet stays at the bottom, in view.

/** The block of the exchanges no topic claims. Its id passes SUBJECT_ID_RE; no card has it. */
export const UNSORTED_ID = "t-unsorted";
const UNSORTED_LOOK: SubjectLook = {
  id: UNSORTED_ID,
  name: "Unsorted",
  icon: "🗂️",
  color: "#8a8f98",
};
/**
 * FORK 2026-12-28 (unsorted wakes) — the block of the area's Auto-remind turns (its standing job and its stuck sweep)
 * that name no card (inferWakeTopics). Like Unsorted, no card has this id and it passes SUBJECT_ID_RE.
 */
export const AUTOREMIND_ID = "t-autoremind";
const AUTOREMIND_LOOK: SubjectLook = {
  id: AUTOREMIND_ID,
  name: "Auto-remind",
  icon: "⏰",
  color: "#a08a5c",
};
/** The two blocks no card owns: a plain badge, never a focus. */
export const isFixedTopic = (id: string): boolean => id === UNSORTED_ID || id === AUTOREMIND_ID;

/**
 * FORK 2026-12-21 — the topic each exchange stands in: its mark; Unsorted for a complete answer with none; null for a
 * run being written with no topic yet. One that ended with no answer used to count as being written, so it stayed at the
 * bottom of the chat for good, its TURN TIMING box with it. It takes its backfilled topic; else a prompt of his goes with
 * the next answer (null while there is none: his question stays in view) and any other row is Unsorted.
 */
function topicsOf(exchanges: readonly SubjectExchange[]): Array<string | null> {
  const out: Array<string | null> = exchanges.map(() => null);
  let next: string | null = null;
  for (let i = exchanges.length - 1; i >= 0; i--) {
    const e = exchanges[i];
    if (e.settled) {
      out[i] = e.home ?? (e.owner ? next : UNSORTED_ID);
    } else {
      out[i] = e.mark?.id ?? (e.complete ? UNSORTED_ID : null);
      next = out[i] ?? next;
    }
  }
  return out;
}

/** The topic is closed: its last exchange is complete and final, or its card is done. (Dismiss no longer waits for it.) */
export function topicClosed(last: SubjectExchange, look: SubjectLook): boolean {
  return last.complete && (!!last.mark?.final || !!look.done);
}

/** Every unit of a block on the wash of its colour; the first and last rows round the corners. */
function tintRows(rows: Unit[], look: SubjectLook): Unit[] {
  const color = COLOR_RE.test(look.color) ? look.color : subjectColor(look.id);
  return rows.map((u, i) => {
    const edge =
      rows.length === 1
        ? " topic-row--first topic-row--last"
        : i === 0
          ? " topic-row--first"
          : i === rows.length - 1
            ? " topic-row--last"
            : "";
    return {
      key: u.key,
      html: `<div class="topic-row${edge}" data-topic-row="${look.id}" style="--subject:${color}">${u.html}</div>`,
    };
  });
}

/** The foot of every topic block: its one Dismiss. */
function topicFootUnit(look: SubjectLook, esc: Escape): Unit {
  return {
    key: `topic-foot:${look.id}`,
    html:
      `<div class="topic-foot">` +
      `<button type="button" class="topic-dismiss" data-subject-dismiss="${esc(look.id)}" ` +
      `title="${esc(`Fold ${look.name} to one line`)}">Dismiss</button></div>`,
  };
}

/** The head of a block: the badge (a tap gathers the whole topic), its message count and unread. */
export function topicHeadHtml(
  look: SubjectLook,
  messages: number,
  unread: number,
  esc: Escape,
): string {
  const badge = isFixedTopic(look.id)
    ? `<span class="subject-badge topic-badge--plain"><span class="subject-swatch" aria-hidden="true"></span>${iconAndName(look, esc)}</span>`
    : subjectBadgeHtml(look, esc, { title: `Show all of ${look.name}` });
  return (
    `<div class="topic-head" role="group" aria-label="${esc(look.name)}">${badge}` +
    `<span class="topic-head-count">· ${esc(messagesWords(messages))}</span>${unreadWords(unread)}` +
    `${subjectProgressHtml(look)}</div>`
  );
}

// A final marker can be stale or wrong. A blocked card or step still needs attention,
// even before a guard or decision reaches the panel.
type TaskStatus = { state?: string; outcome?: string | null; changedAt?: number };
function needsAttention({ state, outcome }: TaskStatus): boolean {
  return (
    state === "parked" ||
    state === "needs-you" ||
    state === "dropped" ||
    outcome === "blocked" ||
    outcome === "decision"
  );
}

/** Decisions name a step's need or its worker ticket. Guards name the ticket only. */
export function pendingTopics(
  cards: readonly (TaskStatus & {
    id: string;
    steps: readonly (TaskStatus & { need: string | null; ticket: { key: string } | null })[];
  })[],
  entries: readonly { id: string; ticket: string }[],
  joined: Record<string, string>,
  match: (a: string, b: string) => boolean,
): Map<string, number[]> {
  const times = new Map<string, number[]>();
  for (const card of cards) {
    const id = joined[card.id] ?? card.id;
    const pending = card.steps.filter(
      (step) =>
        needsAttention(step) ||
        entries.some(
          (e) => e.id === step.need || (step.ticket && match(step.ticket.key, e.ticket)),
        ),
    );
    if (!pending.length && !needsAttention(card)) continue;
    const changes = pending.length ? pending.map((s) => s.changedAt ?? 0) : [card.changedAt ?? 0];
    times.set(id, [...(times.get(id) ?? []), ...changes]);
  }
  return times;
}

/**
 * FORK 2026-12-25 (owner request 21:36, butler decision 22:13): a topic line closes only by his Dismiss. The
 * automatic rest of 2026-12-24 (finished, then glimpsed, read or a day old) is gone; a topic it had already closed
 * before the cutoff stays closed (decided from the times of its answer and of his receipt, never from now), so no
 * old one opens on him and no new one closes by itself. Its line never says "dismissed".
 */
export const REST_CUTOFF = Date.parse("2026-12-25T22:15:00+01:00");
function restedBeforeCutoff(
  last: SubjectExchange,
  id: string,
  opts: SubjectViewOpts,
  cardDone = false,
): boolean {
  if (!last.complete || !(last.mark?.final || cardDone) || opts.pending?.has(id)) return false;
  if (last.at === undefined || last.at <= 0 || last.at >= REST_CUTOFF) return false;
  const opened = opts.reopened?.get(id);
  if (opened !== undefined && last.at <= opened) return false;
  const key = last.report?.key;
  return (!!key && !!opts.restedBefore?.has(key)) || REST_CUTOFF - last.at > 86_400_000;
}

/**
 * The feed as topic blocks (see above). `opts.focus` is gathered at the bottom as today (gatherUnits), on its wash;
 * Each rested or dismissed topic is its own collapsed line, in its place (owner 2026-12-25 21:36: no "rested topics"
 * button). What is on his screen never folds by itself (opts.onScreen). Live runs stay in view.
 * Units before the first exchange stay on top.
 */
export function topicBlocks(
  units: readonly Unit[],
  exchanges: readonly SubjectExchange[],
  looks: ReadonlyMap<string, SubjectLook> | undefined,
  expanded: ReadonlySet<string>,
  esc: Escape,
  errors?: ReadonlyMap<string, string>,
  opts: SubjectViewOpts = {},
): Unit[] {
  const focus = opts.focus ?? null;
  // Nothing in the feed has a topic (no mark, no backfill): the chat draws exactly as before.
  if (!focus && !exchanges.some((e) => e.mark || e.home)) {
    return units.slice();
  }
  const unread = exchangeUnread(exchanges);
  const at = (e: SubjectExchange) => units.slice(e.start, e.end);
  const lookOf = (id: string) => (id === UNSORTED_ID ? UNSORTED_LOOK : subjectLook(id, looks));
  const held = new Set<number>();
  const byTopic = new Map<string, number[]>();
  const loose: number[] = []; // a run being written with no topic yet: at the bottom
  const topics = topicsOf(exchanges);
  exchanges.forEach((e, i) => {
    if (e.end <= e.start) {
      return;
    }
    for (let u = e.start; u < e.end; u++) {
      held.add(u);
    }
    const id = topics[i];
    if (!id) {
      loose.push(i);
      return;
    }
    byTopic.set(id, [...(byTopic.get(id) ?? []), i]);
  });
  const out: Unit[] = units.filter((_, u) => !held.has(u));
  // A topic's last exchange that says something (-1: none does).
  const lastOf = (list: readonly number[]) => list.findLast((i) => !exchanges[i].settled) ?? -1;
  const order = [...byTopic].sort((a, b) => lastOf(a[1]) - lastOf(b[1]));
  const messagesOf = (e: SubjectExchange) => (e.opener ? 1 : 0) + e.answers;
  const onScreen = opts.onScreen;
  const seen = (i: number) => !!onScreen?.size && at(exchanges[i]).some((u) => onScreen.has(u.key));
  const tail: Unit[] = [];
  const keepOpen: string[] = [];
  for (const [id, list] of order) {
    if (id === focus) {
      continue;
    }
    const look = lookOf(id);
    const since = opts.dismissed?.get(id);
    // Written after the dismissal (an answer arrived, or a new prompt): the topic is open again, drawn as a block.
    const reopened =
      since !== undefined &&
      list.some((i) => {
        const { at, settled, owner } = exchanges[i];
        return typeof at === "number" && at > since && (!settled || owner);
      });
    const lastI = lastOf(list);
    const last = lastI >= 0 ? exchanges[lastI] : null;
    // A later wake is not an answer to a choice or a guard. The board changes
    // before the butler reports, so keep the first report of each open step too.
    const pinned = new Set<number>();
    for (const i of list) {
      const e = exchanges[i];
      if (e.report?.folded || (since !== undefined && (e.at ?? 0) <= since)) continue;
      if (
        at(e).some(
          (u) =>
            u.html.includes('class="choices choices--live"') ||
            u.html.includes('data-amy-act="answer"'),
        )
      )
        pinned.add(i);
    }
    for (const changed of opts.pending?.get(id) ?? []) {
      for (const i of list) {
        const e = exchanges[i];
        if (!e.complete || !e.answers || (since !== undefined && (e.at ?? 0) <= since)) continue;
        if (changed && e.at && e.at < changed) continue;
        if (!e.report?.folded && (changed || e.receipt !== "read")) pinned.add(i);
        if (changed && e.at) break;
      }
    }
    const rest =
      since === undefined &&
      last &&
      !pinned.size &&
      restedBeforeCutoff(last, id, opts, !!look.done) &&
      // History can be visible before the board assigns its first topic.
      !list.some(seen) &&
      !list.some((i) => i > lastI && exchanges[i].owner);
    if (rest || (since !== undefined && !reopened)) {
      const done = list.filter((i) => exchanges[i].complete || exchanges[i].settled);
      const live = list.filter((i) => !done.includes(i));
      if (done.length) {
        let n = 0;
        let count = 0;
        for (const i of done) {
          count += messagesOf(exchanges[i]);
          const e = exchanges[i];
          if (rest || (typeof e.at === "number" && since !== undefined && e.at > since)) {
            n += unread[i];
          }
        }
        const inner = joinFolded(done.flatMap((i) => at(exchanges[i])));
        out.push({
          key: `subject-dismissed:${id}`,
          html: subjectDismissedHtml(look, Math.max(count, 1), n, inner, esc, Boolean(rest)),
        });
      }
      for (const i of live) {
        out.push(...at(exchanges[i]));
      }
      continue;
    }
    if (!isFixedTopic(id) && (last?.at ?? 0) < REST_CUTOFF) keepOpen.push(id);
    let promptI: number | undefined;
    for (let k = list.length - 1; k >= 0; k--) {
      const e = exchanges[list[k]];
      if (e.opener && e.owner) {
        promptI = list[k];
        break;
      }
    }
    // Keep his latest prompt, pinned answers and every exchange on his screen in transcript order.
    const visible: Unit[] = [];
    let pinnedAnswers = 0;
    const kept = new Set(list.filter((i) => i !== lastI && seen(i)));
    for (const i of list) {
      if (i === lastI) continue;
      const e = exchanges[i];
      if (i === promptI) visible.push(units[e.start]);
      if (kept.has(i)) {
        visible.push(...at(e).slice(i === promptI ? 1 : 0));
        pinnedAnswers += messagesOf(e) - (i === promptI ? 1 : 0);
      } else if (pinned.has(i)) {
        visible.push(...at(e).slice(e.opener ? 1 : 0));
        pinnedAnswers += e.answers;
      }
    }
    const lastUnits = last ? at(last) : [];
    const lastWhole =
      !!last &&
      (promptI === lastI ||
        !last.complete ||
        !last.opener ||
        lastUnits.length < 2 ||
        !!onScreen?.has(lastUnits[0].key));
    visible.push(...(lastWhole ? lastUnits : lastUnits.slice(1)));
    const shownKeys = new Set(visible.map((u) => u.key));
    const hidden = list.flatMap((i) => at(exchanges[i])).filter((u) => !shownKeys.has(u.key));
    let total = 0;
    let totalUnread = 0;
    let barUnread = 0;
    for (const i of list) {
      total += messagesOf(exchanges[i]);
      totalUnread += unread[i];
      if (i !== lastI && !pinned.has(i) && !kept.has(i)) {
        barUnread += unread[i];
      }
    }
    const shownCount =
      pinnedAnswers +
      (promptI !== undefined && promptI !== lastI ? 1 : 0) +
      (last?.answers ?? 0) +
      (last?.opener && lastWhole ? 1 : 0);
    const rows: Unit[] = [
      { key: `topic-head:${id}`, html: topicHeadHtml(look, Math.max(total, 1), totalUnread, esc) },
    ];
    if (hidden.length) {
      const groupId = `tb-${id}`;
      rows.push({
        key: `topic-bar:${id}`,
        html: subjectBarHtml(
          groupId,
          look,
          Math.max(total - shownCount, 1),
          expanded.has(groupId),
          joinFolded(hidden),
          esc,
          { unread: barUnread },
        ),
      });
    }
    rows.push(...visible);
    rows.push(topicFootUnit(look, esc));
    out.push(...tintRows(rows, look));
  }
  if (focus) {
    const list = byTopic.get(focus) ?? [];
    tail.push(
      ...gatherUnits(
        focus,
        list,
        lastOf(list),
        units,
        exchanges,
        looks,
        expanded,
        esc,
        errors,
        unread,
      ),
    );
  }
  for (const i of loose) {
    tail.push(...at(exchanges[i]));
  }
  out.push(...tail);
  if (keepOpen.length) opts.rememberOpenTopics?.(keepOpen);
  return out;
}
