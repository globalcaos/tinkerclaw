// FORK 2026-12-06 (report acts) — Dismiss and Discuss under a report in the mega-chat (tinker-ui.md §5.8BM).
//
// The owner reads only the area's mega-chat, where the butler's reports on the tickets pile up. A REPORT is an
// exchange there opened by a prompt: his own, an agent's `⟦AGENT…⟧` row (a ticket's wake, a long job) or a `[System]`
// row (chat-units.ts opensAnswerWithActs). Until 2026-12-11 only the last two counted, so half the answers had no
// buttons; the chat carries several subjects at once, and Discuss and Dismiss serve each answer whoever opened it. Its complete
// answer gets two buttons: Dismiss (its mark is still called read) folds the whole exchange to one pale line (a mark
// kept by the page server, the same on every page; the butler may set one too, with a reason), Discuss types its
// title and topics into his composer for him to fill in. A ticket's wake may carry a `⟦TASK⟧` line: its gist.
//
// The pure half, all here: the message key, the `points` block, the title and the topics, the Discuss text, the
// markup, the read map, and when Read marks make a chat seen. app.ts owns the taps and the POST; chat-units.ts
// draws the buttons and the fold in the feed.
import { isCommandLikeChoice, POINTS_LANG } from "./choices-block.js";
import { discussDraft, type DiscussDraft } from "./discuss-text.js";
import { historyRowTime } from "./history-reconcile.js";
import { detectAgentMessage, detectSystemNotice, stripRecallPack } from "./system-notice.js";
import { plainFirstLine } from "./tickets-rail.js";
import { hasFromLine, reportTask, reportTicketKey, TASK_MAX_CHARS } from "./wake-task.js";

export {
  agentRowBody,
  FROM_MARK,
  reportTask,
  reportTicketKey,
  stripTaskLine,
  TASK_MARK,
  TASK_MAX_CHARS,
  WAKE_LINE,
} from "./wake-task.js";

type Escape = (s: string) => string;

// ── The message key ──

/** What the page server accepts as a message key (scripts/pending-decisions.mjs setRead). */
export const REPORT_KEY_RE = /^[A-Za-z0-9:._-]{1,96}$/;

/** 32-bit FNV-1a over UTF-16 units, unsigned. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 32-bit djb2 (xor form), unsigned: a second, independent hash so two answers share a key only by a 64-bit fluke. */
function djb2(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h, 33) ^ s.charCodeAt(i);
  }
  return h >>> 0;
}

/**
 * A report's key: `rp:` and two hashes and the length of its answer's text with every whitespace character taken
 * out. Built from the answer's words alone, because those are the one thing a live-written answer and its copy from
 * chat.history share: the transcript id (`__openclaw.id`) exists only on rows served by chat.history, and a page that
 * watched the answer being written keeps its live rows for its whole life (history-reconcile.ts skips the served
 * copy), so the id would name the same report differently before and after a reload. Whitespace is dropped so that an
 * answer streamed as one bubble and read back as two rows (or the other way round) gives the same key. Null for an
 * answer with no words.
 */
export function reportKey(answerText: string): string | null {
  const t = answerText.replace(/\s+/g, "");
  if (!t) {
    return null;
  }
  return `rp:${fnv1a(t).toString(36)}.${djb2(t).toString(36)}.${t.length.toString(36)}`;
}

/** The words of one row, its text blocks joined, as chat.history and the live stream both carry them. */
export function rowText(row: unknown): string {
  const c = (row as { content?: unknown } | null)?.content;
  if (typeof c === "string") {
    return c;
  }
  if (!Array.isArray(c)) {
    return "";
  }
  return c
    .filter((b) => (b as { type?: unknown })?.type === "text")
    .map((b) => String((b as { text?: unknown }).text ?? ""))
    .join("\n");
}

// ── Reading the answer's source: fences, the `points` block, headings, bold lead-ins ──

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/;

/** The source's lines outside every fence, and the bodies of its closed `points` fences, in order. */
function scan(source: string) {
  let onlyPoints = true;
  const lines: string[] = [];
  const points: string[] = [];
  let open: { mark: string; info: string; body: string[] } | null = null;
  for (const line of source.split("\n")) {
    if (open) {
      const close = FENCE_CLOSE_RE.exec(line);
      if (close && close[1][0] === open.mark[0] && close[1].length >= open.mark.length) {
        if (open.info === POINTS_LANG) {
          points.push(open.body.join("\n"));
        }
        open = null;
      } else {
        open.body.push(line);
      }
      continue;
    }
    const start = FENCE_OPEN_RE.exec(line);
    if (start && !(start[1][0] === "`" && start[2].includes("`"))) {
      if (start[2].trim() !== POINTS_LANG) onlyPoints = false;
      open = { mark: start[1], info: start[2].trim(), body: [] };
      continue;
    }
    lines.push(line);
  }
  return { lines, points, onlyPoints: onlyPoints && !open }; // a fence still open (the answer streams) gives nothing
}

/** A bridge can keep the tool titles in the answer. Never guess which prose was narration,
 * and never suppress a choice, render, other payload or incomplete fence. */
export function silentReport(source: string, purposes: readonly string[]): boolean {
  const { lines, onlyPoints } = scan(source);
  if (!onlyPoints) return false;
  const norm = (s: string) => s.trim().replace(/\s+/g, " ");
  const titles = purposes.map(norm);
  const words = lines
    .join("\n")
    .trim()
    .split(/\n\s*\n/);
  return (
    words.pop()?.trim() === "NO_REPLY" &&
    words.every((p) => {
      const text = norm(p);
      return titles.some(
        (title) => title === text || (text.length >= 30 && title.startsWith(text)),
      );
    })
  );
}

/** Compare the failure itself, not the envelope id, clock or request duration. */
export function limitNoticeKey(source: string): string | null {
  const text = source.trim();
  if (
    /^⚠️? Agent failed before reply: [^\n]*quota (?:is )?exhausted[^\n]*(?:\nLogs: [^\n]*)?$/i.test(
      text,
    )
  )
    return text;
  const prefix = "__ERR_ENV__:";
  if (!text.startsWith(prefix)) return null;
  try {
    const env = JSON.parse(text.slice(prefix.length));
    if (
      env?.category !== "rate_limit" ||
      !/weekly (?:usage )?limit|quota (?:is )?exhausted/i.test(`${env.explanation} ${env.raw}`)
    )
      return null;
    delete env.id;
    delete env.timestamp;
    if (env.llm) delete env.llm.durationMs;
    return JSON.stringify(env);
  } catch {
    return null;
  }
}

/** Longer lines are cut here, in the title and in every topic. */
export const POINT_MAX_CHARS = 160;
/** At most this many topics are read from one answer. */
export const POINT_MAX_TOPICS = 12;

export type Topic = { text: string; item?: string };
export type Points = { title: string; topics: Topic[] };

/** A panel item's id at the end of a topic: `[n-…]`. */
const ITEM_RE = /\s*\[(n-[A-Za-z0-9_.:-]{1,80})\]\s*$/;

function cut(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > POINT_MAX_CHARS ? t.slice(0, POINT_MAX_CHARS).trimEnd() : t;
}

/** One `points` block's body: the first non-empty line is the title, each next one a topic. Null when empty. */
export function parsePoints(body: string): Points | null {
  const lines = body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (lines.length === 0) {
    return null;
  }
  const title = cut(lines[0].replace(ITEM_RE, ""));
  const topics: Topic[] = [];
  for (const line of lines.slice(1)) {
    if (topics.length >= POINT_MAX_TOPICS) {
      break;
    }
    const m = ITEM_RE.exec(line);
    const text = cut(m ? line.slice(0, m.index) : line);
    if (text) {
      topics.push(m ? { text, item: m[1] } : { text });
    }
  }
  return title ? { title, topics } : null;
}

/** The answer's `points` block, read from its source (the last closed one: the butler writes it last). */
export function pointsOf(source: string): Points | null {
  const bodies = scan(source).points;
  for (let i = bodies.length - 1; i >= 0; i--) {
    const p = parsePoints(bodies[i]);
    if (p) {
      return p;
    }
  }
  return null;
}

const HEADING_RE = /^ {0,3}(#{1,6})\s+\S/;
const LEAD_RE = /^ {0,3}(?:[-*+]\s+|\d+[.)]\s+)?\*\*([^*\n]+?)\*\*/;
/** A bold speaker mark at the head of a reply (`**Name:**`): the tickets rail's cut (tickets-rail.ts plainFirstLine). */
const SPEAKER_RE = /^ {0,3}(\*\*|__)[^*_\n]{1,40}?(?::\1|\1:)/;

/** The answer's headings outside its fences, `deepest` levels at most, as plain text. */
function headingsOf(lines: readonly string[], deepest: number): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const m = HEADING_RE.exec(line);
    if (m && m[1].length <= deepest) {
      const t = cut(plainFirstLine(line.replace(/\s#+\s*$/, "")));
      if (t) {
        out.push(t);
      }
    }
  }
  return out;
}

/** Paragraphs and list items that open with `**…**`, the bold words as plain text; a leading speaker mark is not one. */
function leadInsOf(lines: readonly string[]): string[] {
  const out: string[] = [];
  let prevBlank = true;
  let first = true;
  for (const line of lines) {
    const blank = line.trim() === "";
    const m = blank ? null : LEAD_RE.exec(line);
    const listItem = /^ {0,3}(?:[-*+]\s+|\d+[.)]\s+)/.test(line);
    if (m && (prevBlank || listItem) && !(first && SPEAKER_RE.test(line))) {
      const t = cut(plainFirstLine(m[1]).replace(/[:.\s]+$/, ""));
      if (t) {
        out.push(t);
      }
    }
    if (!blank) {
      first = false;
    }
    prevBlank = blank;
  }
  return out;
}

/**
 * The report's title: its `points` block's first line; else its first heading; else its first line of text, the
 * markdown and the speaker mark taken off (the tickets rail's cut). "" when the answer has no words.
 */
export function reportTitle(source: string): string {
  const p = pointsOf(source);
  if (p) {
    return p.title;
  }
  const { lines } = scan(source);
  return headingsOf(lines, 6)[0] ?? cut(plainFirstLine(lines.join("\n")));
}

/**
 * The topics Discuss lists: the `points` block's; else the answer's headings (`#`, `##`, `###`) when it has two or
 * more; else its bold lead-ins when it has two or more; else none. Twelve at most.
 */
export function reportTopics(source: string): Topic[] {
  const p = pointsOf(source);
  if (p) {
    return p.topics;
  }
  const { lines } = scan(source);
  const heads = headingsOf(lines, 3);
  const list = heads.length >= 2 ? heads : leadInsOf(lines);
  return list.length >= 2 ? list.slice(0, POINT_MAX_TOPICS).map((text) => ({ text })) : [];
}

/**
 * What a report's Discuss types into the composer (discuss-text.ts, the pending panel's builder). The title: the
 * `points` block's, else the wake's task line (`task`), else reportTitle. It lands in HIS
 * prompt and he may send it without reading every word, so: a title that reads as a command becomes "this answer"; a
 * topic that reads as one is left out; a topic whose panel item is no longer open (`openItems`: answered or dropped,
 * the panel settled it) is left out. One topic or none left: the one-line form.
 */
export function reportDiscuss(
  source: string,
  openItems: ReadonlySet<string>,
  draft: string,
  task = "",
): DiscussDraft {
  // FORK 2026-12-06 (report acts, round 2): a wake's task line (reportTask) is the title when no `points` block names
  // one: it is what he asked for, in his words.
  const title = task && !pointsOf(source) ? task : reportTitle(source);
  const subject = !title || isCommandLikeChoice(title) ? "this answer" : title;
  const topics = reportTopics(source)
    .filter((t) => !isCommandLikeChoice(t.text) && (t.item === undefined || openItems.has(t.item)))
    .map((t) => t.text);
  return discussDraft(subject, topics, draft);
}

// ── Where the report came from, and when ──

const STAMP_RE = /^\s*\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} [^\]]*\]\s*/;
/** app.ts AGENT_MARKER_RE: the label is the NAME of the agent or tab that wrote the row. */
const AGENT_MARK_RE = /^⟦AGENT(?::([^⟧]{1,60}))?⟧/;

/** The label inside the opening row's `⟦AGENT:…⟧` ("Agent" for a bare mark); null when the row carries none. */
function agentLabel(openerText: string): string | null {
  const t = stripRecallPack(openerText).replace(STAMP_RE, "").trimStart();
  const agent = AGENT_MARK_RE.exec(t);
  return agent ? (agent[1] ?? "").trim() || "Agent" : null;
}

/**
 * Who opened the exchange, as the page's badge names that row: the label inside `⟦AGENT:…⟧` (with the robot in front
 * when it carries no icon of its own, app.ts renderMsg), the Overseer, a `[System]` row's sender, another session's
 * agent. "" when the text names none.
 */
export function reportFrom(openerText: string): string {
  const label = agentLabel(openerText);
  if (label !== null) {
    return /^\p{Extended_Pictographic}/u.test(label) ? label : `🤖 ${label}`;
  }
  const t = stripRecallPack(openerText).replace(STAMP_RE, "").trimStart();
  if (t.startsWith("⟦OVERSEER⟧")) {
    return "🔭 Overseer";
  }
  return detectSystemNotice(t)?.who ?? detectAgentMessage(t)?.who ?? "";
}

/** The report's time on its folded line, in the page's clock: `11:05`. "" when unknown. */
export function reportTime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    return "";
  }
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// ── Which ticket's chat holds the whole answer (FORK 2026-12-06, report open, round 3) ──

/** One ticket of the area on screen, as the tickets rail lists it: its session key and its title. */
export type AreaTicket = { key: string; title: string };

/** A title's words for comparing: a leading icon (the tab's own, or the robot the page adds) and extra blanks off. */
function titleWords(s: string): string {
  return s
    .replace(/^(?:[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{200D}]+\s*)+/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Agent rows that are not a ticket's wake: a long job, the guard's wake, a Fractal pass. */
const NOT_A_TICKET_RE = /^(?:⏳\s*Longjob|🧠\s*Amygdala|🌿\s*Fractal)\b/u;

/**
 * The session key of the ticket whose chat holds this report's whole answer, or "" (no Full answer button). Only a
 * ticket's wake (an `⟦AGENT:…⟧` row) names one, and only among `tickets`, the area's own: (1) the row's `⟦FROM⟧` key
 * when it is one of them; (2) for a row with no `⟦FROM⟧` line, the one ticket whose title is the wake's label (none,
 * or two, gives ""). A key from the row's text that is not one of the area's tickets is never returned: text in a
 * chat must not put a foreign chat on his screen. The key returned is the listed ticket's own.
 */
export function reportTicketOf(
  openerText: string,
  tickets: readonly AreaTicket[],
  matches: (a: string, b: string) => boolean,
): string {
  const label = agentLabel(openerText);
  if (label === null || NOT_A_TICKET_RE.test(label)) {
    return "";
  }
  if (hasFromLine(openerText)) {
    const from = reportTicketKey(openerText);
    return (from && tickets.find((t) => matches(t.key, from))?.key) || "";
  }
  const want = titleWords(label);
  const hits = want ? tickets.filter((t) => titleWords(t.title) === want) : [];
  return hits.length === 1 ? hits[0].key : "";
}

// ── The task line on a ticket's wake: wake-task.ts (a module of its own, so child-trail.ts can strip it) ──

function cutTo(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max).trimEnd() : t;
}

// ── The markup (a contract with the screenshot lane: keep the class and attribute names) ──

function errHtml(err: string | undefined, esc: Escape): string {
  return err ? `<div class="report-err" role="alert">${esc(err)}</div>` : "";
}

// ── His receipts: unseen, glimpsed, read (FORK 2026-12-13, response receipts) ──

/** What he has done with a report: nothing yet, looked at its head (the page's glimpse rule), or read it (his tick). */
export type Receipt = "unseen" | "glimpsed" | "read";
const RECEIPT_RANK: Record<Receipt, number> = { unseen: 0, glimpsed: 1, read: 2 };

/** Session key → report key → his receipt (GET /api/pending and `event: pending`, field `receipts`). */
export type Receipts = Record<string, Record<string, { state: "glimpsed" | "read"; at: number }>>;

/** The `receipts` field of a pending body; null when the body has none (an older server). Bad entries are left out. */
export function parseReceipts(body: unknown): Receipts | null {
  const r = (body as { receipts?: unknown } | null)?.receipts;
  if (!r || typeof r !== "object" || Array.isArray(r)) {
    return null;
  }
  const out: Receipts = {};
  for (const [session, byKey] of Object.entries(r as Record<string, unknown>)) {
    if (
      !session ||
      session.length > 300 ||
      !byKey ||
      typeof byKey !== "object" ||
      Array.isArray(byKey)
    ) {
      continue;
    }
    const one: Receipts[string] = {};
    for (const [key, v] of Object.entries(byKey as Record<string, unknown>)) {
      const o = v as { state?: unknown; at?: unknown } | null;
      if (
        REPORT_KEY_RE.test(key) &&
        o &&
        (o.state === "glimpsed" || o.state === "read") &&
        typeof o.at === "number" &&
        Number.isFinite(o.at)
      ) {
        one[key] = { state: o.state, at: o.at };
      }
    }
    if (Object.keys(one).length > 0) {
      out[session] = one;
    }
  }
  return out;
}

/** The higher of two receipts. */
export function higherReceipt(a: Receipt, b: Receipt): Receipt {
  return RECEIPT_RANK[a] >= RECEIPT_RANK[b] ? a : b;
}

/** The receipts of one chat, by report key, the highest when two key forms of the chat both hold one. */
export function receiptsFor(
  receipts: Receipts,
  sessionKey: string,
  matches: (a: string, b: string) => boolean,
): Map<string, Receipt> {
  const out = new Map<string, Receipt>();
  for (const [session, byKey] of Object.entries(receipts)) {
    if (matches(session, sessionKey)) {
      for (const [k, v] of Object.entries(byKey)) {
        out.set(k, higherReceipt(out.get(k) ?? "unseen", v.state));
      }
    }
  }
  return out;
}

/** FORK 2026-12-25: the report keys of one chat he glimpsed or read before `cutoff` (subject-groups REST_CUTOFF). */
export function receiptsBefore(
  receipts: Receipts,
  sessionKey: string,
  matches: (a: string, b: string) => boolean,
  cutoff: number,
): Set<string> {
  const out = new Set<string>();
  for (const [session, byKey] of Object.entries(receipts)) {
    if (!matches(session, sessionKey)) continue;
    for (const [k, v] of Object.entries(byKey)) if (v.at < cutoff) out.add(k);
  }
  return out;
}

/**
 * The receipt a report shows. A Dismiss of his from before receipts existed (an owner's fold mark and no receipt) was
 * his reading: read. A butler's fold is never his reading.
 */
export function shownReceipt(receipt: Receipt | undefined, mark: MarkInfo | undefined): Receipt {
  const r = receipt ?? "unseen";
  return r === "unseen" && mark?.by === "owner" ? "read" : r;
}

/** The small hint under a report and on its folded line. One per report node, drawn from the map alone. */
export function receiptHintHtml(receipt: Receipt, butlerFolded: boolean): string {
  // The icon and the word apart: a narrow row with Full answer shows the icon alone (report-acts.css).
  const icon = receipt === "read" ? "✓" : receipt === "glimpsed" ? "👁" : "○";
  const word =
    receipt === "read"
      ? "read"
      : butlerFolded
        ? receipt === "glimpsed"
          ? "glimpsed, not read by you"
          : "not read by you"
        : receipt === "glimpsed"
          ? "glimpsed"
          : "unseen";
  const tip =
    receipt === "read"
      ? "You marked this read"
      : receipt === "glimpsed"
        ? "You looked at this, but have not marked it read"
        : "You have not looked at this yet";
  return (
    `<span class="report-receipt" data-receipt="${receipt}" title="${tip}">` +
    `<span class="report-receipt-icon">${icon}</span> <span class="report-receipt-word">${word}</span></span>`
  );
}

/**
 * The buttons under a complete report, in their own unit after the answer: his receipt, the Read tick, Dismiss,
 * Discuss and, when the page can name the ticket's chat (`ticket`, reportTicketOf; "" for none), Full answer, which
 * shows that answer over the mega-chat. One row: on the phone it stays compact.
 */
export function reportActsHtml(
  key: string,
  err: string | undefined,
  esc: Escape,
  ticket = "",
  receipt: Receipt = "unseen",
): string {
  // FORK 2026-12-06 (report open, round 3): the whole answer is in the ticket's own chat; the key rides only here.
  const full = ticket
    ? `<button type="button" class="report-full" data-report-full="${esc(ticket)}" title="Show the whole answer here, over the mega-chat">Full answer</button>`
    : "";
  // FORK 2026-12-13 (response receipts): the Read tick is his reading; it does not fold.
  // FORK 2026-12-18 (topic blocks, owner 17:01): no Dismiss under each answer; a topic's one Dismiss is at the foot of
  // its block, only when the topic is closed (subject-groups.ts topicFootUnit).
  const ticked = receipt === "read" ? " checked" : "";
  return (
    `<div class="report-end" data-report-key="${esc(key)}">` +
    `<div class="report-acts">` +
    `<label class="report-tick" title="Mark read, on every device; it stays in view">` +
    `<input type="checkbox" data-report-tick${ticked}>Read</label>` +
    `<button type="button" class="report-discuss" data-report-discuss>Discuss</button>${full}` +
    `${receiptHintHtml(receipt, false)}</div>` +
    `${errHtml(err, esc)}</div>`
  );
}

/** What the folded line shows: the gist, who opened the report, its time; a butler's reason and note when it folded it. */
export type FoldedLine = {
  title: string;
  from: string;
  time: string;
  why?: MarkWhy;
  note?: string;
  /** FORK 2026-12-13 (response receipts): his receipt; absent draws no hint (as before). */
  receipt?: Receipt;
};

/**
 * The one line a folded report shows. Every string is escaped as text. A report the butler folded shows its reason as
 * one dim word after the title (`report-folded-why`) and its note as the line's tooltip.
 */
export function reportFoldedHtml(r: FoldedLine, esc: Escape): string {
  const tip = r.note ? ` title="${esc(r.note)}"` : "";
  const why = r.why ? `<span class="report-folded-why">${esc(r.why)}</span>` : "";
  const hint = r.receipt ? receiptHintHtml(r.receipt, !!r.why) : "";
  return (
    `<button type="button" class="report-folded" data-report-open aria-expanded="false"${tip}>` +
    `<span class="report-folded-title">${esc(r.title || "Report")}</span>${why}` +
    `<span class="report-folded-from">${esc(r.from)}</span>${hint}` +
    `<span class="report-folded-time">${esc(r.time)}</span></button>`
  );
}

/**
 * A folded report's one unit: the line, then everything the exchange drew, kept in the page but hidden (as a closed
 * Reasoning group keeps its rows: the chat is paper, nothing written leaves it).
 */
export function reportFoldHtml(
  key: string,
  line: FoldedLine,
  inner: string,
  err: string | undefined,
  esc: Escape,
): string {
  return (
    `<div class="report-fold" data-report-key="${esc(key)}">${reportFoldedHtml(line, esc)}` +
    `${errHtml(err, esc)}<div class="report-body" hidden>${inner}</div></div>`
  );
}

// ── The read map (GET /api/pending and `event: pending`, field `read`) ──

/** Session key → the keys of the reports he marked Read in it. */
export type ReadMarks = Record<string, string[]>;

/** The `read` field of a pending body. Null when the body has none (an older server): nothing is marked there. */
export function parseReadMarks(body: unknown): ReadMarks | null {
  const read = (body as { read?: unknown } | null)?.read;
  if (!read || typeof read !== "object" || Array.isArray(read)) {
    return null;
  }
  const out: ReadMarks = {};
  for (const [session, keys] of Object.entries(read as Record<string, unknown>)) {
    if (!session || session.length > 300 || !Array.isArray(keys)) {
      continue;
    }
    const good = keys.filter((k): k is string => typeof k === "string" && REPORT_KEY_RE.test(k));
    if (good.length > 0) {
      out[session] = good;
    }
  }
  return out;
}

/** The read keys of one chat; `matches` is the page's session-key comparison (`tinker:x` = `agent:main:tinker:x`). */
export function readKeysFor(
  marks: ReadMarks,
  sessionKey: string,
  matches: (a: string, b: string) => boolean,
): Set<string> {
  const out = new Set<string>();
  for (const [session, keys] of Object.entries(marks)) {
    if (matches(session, sessionKey)) {
      for (const k of keys) {
        out.add(k);
      }
    }
  }
  return out;
}

// ── Who folded a report, and why (`marks` beside `read`; FORK 2026-12-06, report acts round 2) ──

/** Why the butler folded a report. */
export type MarkWhy = "obsolete" | "answered" | "overtaken";
const MARK_WHYS: readonly string[] = ["obsolete", "answered", "overtaken"];

/** One mark as the page server keeps it (scripts/pending-decisions.mjs readMarkInfo). */
export type MarkInfo = {
  at: number;
  by: "owner" | "butler";
  why?: MarkWhy;
  note?: string;
  title?: string;
  task?: string;
};

/** Session key → report key → its mark. */
export type MarkInfos = Record<string, Record<string, MarkInfo>>;

function markText(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") {
    return undefined;
  }
  const t = cutTo(v, max);
  return t || undefined;
}

/** One mark's value; null when it is not one. */
function markInfoOf(v: unknown): MarkInfo | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    return null;
  }
  const o = v as Record<string, unknown>;
  const at = typeof o.at === "number" && Number.isFinite(o.at) ? o.at : 0;
  if (o.by !== "butler") {
    const info: MarkInfo = { at, by: "owner" };
    const title = markText(o.title, 120);
    const task = markText(o.task, TASK_MAX_CHARS);
    return { ...info, ...(title ? { title } : {}), ...(task ? { task } : {}) };
  }
  if (typeof o.why !== "string" || !MARK_WHYS.includes(o.why)) {
    return null;
  }
  const note = markText(o.note, 200);
  const title = markText(o.title, 120);
  const task = markText(o.task, TASK_MAX_CHARS);
  return {
    at,
    by: "butler",
    why: o.why as MarkWhy,
    ...(note ? { note } : {}),
    ...(title ? { title } : {}),
    ...(task ? { task } : {}),
  };
}

/**
 * The `marks` field of a pending body: who set each mark and why. A body without it (an older page server) is still
 * good: every key in `read` is then the owner's. Bad entries are left out; never a throw. Null when the body has
 * neither field.
 */
export function parseMarkInfos(body: unknown): MarkInfos | null {
  const marks = (body as { marks?: unknown } | null)?.marks;
  if (marks && typeof marks === "object" && !Array.isArray(marks)) {
    const out: MarkInfos = {};
    for (const [session, byKey] of Object.entries(marks as Record<string, unknown>)) {
      if (!session || session.length > 300 || !byKey || typeof byKey !== "object") {
        continue;
      }
      if (Array.isArray(byKey)) {
        continue;
      }
      const one: Record<string, MarkInfo> = {};
      for (const [key, v] of Object.entries(byKey as Record<string, unknown>)) {
        const info = REPORT_KEY_RE.test(key) ? markInfoOf(v) : null;
        if (info) {
          one[key] = info;
        }
      }
      if (Object.keys(one).length > 0) {
        out[session] = one;
      }
    }
    return out;
  }
  const read = parseReadMarks(body);
  if (!read) {
    return null;
  }
  const out: MarkInfos = {};
  for (const [session, keys] of Object.entries(read)) {
    out[session] = Object.fromEntries(keys.map((k) => [k, { at: 0, by: "owner" } as MarkInfo]));
  }
  return out;
}

/** The marks of one chat, by report key; `matches` is the page's session-key comparison. */
export function markInfosFor(
  infos: MarkInfos,
  sessionKey: string,
  matches: (a: string, b: string) => boolean,
): Map<string, MarkInfo> {
  const out = new Map<string, MarkInfo>();
  for (const [session, byKey] of Object.entries(infos)) {
    if (matches(session, sessionKey)) {
      for (const [k, v] of Object.entries(byKey)) {
        out.set(k, v);
      }
    }
  }
  return out;
}

/** "He asked: " and the first line of his prompt's words (stamp and recall pack off); "" when it has none. */
function ownerLine(openerText: string): string {
  const first = stripRecallPack(openerText)
    .replace(STAMP_RE, "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  return first ? `He asked: ${first}` : "";
}

/**
 * The two fields his Dismiss sends with the mark, for the butler's sweep (lane BACK's contract C1): `title`, who
 * opened the report (its `⟦AGENT:…⟧` label without the robot the page adds, else what reportFrom names), at most 120
 * characters; `task`, the wake's task line, else the report's title, at most 140. Plain text, one line each.
 */
export function dismissFields(openerText: string, source: string): { title: string; task: string } {
  const label = agentLabel(openerText);
  // FORK 2026-12-11 (acts on every answer): an exchange he opened names no agent; the butler's sweep reads his words.
  const title = cutTo(label ?? (reportFrom(openerText) || ownerLine(openerText)), 120);
  const task = cutTo(reportTask(openerText) || reportTitle(source), TASK_MAX_CHARS);
  return { title, task };
}

// ── Seen: what a Read mark does to the chat's unread state ──

/** One exchange of the chat as the feed drew it: a complete report (its key), or anything else (null). */
export type ExchangeMark = { report: string | null; at?: number };

/**
 * True when the chat may count as seen because of his Read marks: something came after `seenUpTo`, and every
 * exchange that may have (its time is later, or unknown) is a report he marked Read. A report still being written or
 * one he has not marked keeps the chat unread; since 2026-12-11 an answer to his own prompt is a report like any other.
 */
export function seenByReads(
  exchanges: readonly ExchangeMark[],
  read: ReadonlySet<string>,
  seenUpTo: number,
): boolean {
  const after = exchanges.filter((x) => x.at === undefined || x.at > seenUpTo);
  return after.length > 0 && after.every((x) => x.report !== null && read.has(x.report));
}

/** How many of a chat's last rows a page reads to apply the seen rule to a chat it does not show. */
export const READ_SEEN_ROWS = 80;

/**
 * True when `rows` (a chat's last rows, `limit` asked for) hold everything after `seenUpTo`: the chat has fewer rows
 * than that, or its first row is not later than the stamp. Otherwise an exchange after the stamp may lie before the
 * window, and the seen rule cannot say.
 */
export function rowsCoverStamp(rows: readonly unknown[], seenUpTo: number, limit: number): boolean {
  if (rows.length < limit) {
    return true;
  }
  const first = historyRowTime(rows[0]);
  return first !== null && first <= seenUpTo;
}
