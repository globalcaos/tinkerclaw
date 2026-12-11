// FORK 2026-12-06 (pending decisions; tinker-ui.md §5.8BK): the panel at the top of an area's mega-chat that lists
// every decision waiting for the owner. The store (GET /api/pending and the stream's `pending` event) gives the open
// decisions of each area; the guard gives the open holds, proofs and asks of the area's tickets. Each one is a small card: its
// title, why it waits, and its acts. A tap on an option sends that option's text into the TICKET's chat as his prompt,
// never into the mega-chat; Discuss puts a sentence naming the decision in the mega-chat's composer.
//
// Pure: no DOM, no storage, no gateway. app.ts reads the list, the clock and the tickets' names, and wires the clicks.
import { isCommandLikeChoice, sameAnswer } from "./choices-block.js";
import type { DiscussDraft } from "./discuss-text.js";

type Escape = (s: string) => string;

// ── the store's items (the contract with the store lane) ──

export type PendingOption = { label: string; text: string };

export type PendingItem = {
  id: string;
  area: string;
  /** The session key of the ticket's chat: the option's text goes there. */
  ticket: string;
  title: string;
  why: string;
  options: PendingOption[];
  /** The option drawn filled, or null. */
  recommended: number | null;
  /** The closing time (ISO), or null. */
  before: string | null;
  by: string;
  at: string;
  state: "open";
  /** FORK 2026-12-06 (need dismiss): why a ticket filed a dismissed question again; present only when it did. */
  again?: string;
  /** FORK 2026-12-08 (needs undo): how often he undid an answer of it (0 when never); it renews the send key. */
  round: number;
};

/** Area id → its open items, in the store's order. */
export type PendingAreas = Record<string, PendingItem[]>;

/** More options than this is not a decision the panel can draw calmly; the store sends 2 to 4. */
const MAX_OPTIONS = 6;

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function parseOption(raw: unknown): PendingOption | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const o = raw as Record<string, unknown>;
  const label = str(o.label);
  const text = str(o.text) || label;
  return label ? { label, text } : null;
}

function parseItem(raw: unknown, areaKey: string): PendingItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  const ticket = str(r.ticket);
  const title = str(r.title);
  if (!id || !ticket || !title || r.state !== "open" || !Array.isArray(r.options)) {
    return null;
  }
  const options = r.options.map(parseOption);
  if (options.length < 2 || options.length > MAX_OPTIONS || options.some((o) => o === null)) {
    return null;
  }
  const rec = r.recommended;
  const recommended =
    typeof rec === "number" && Number.isInteger(rec) && rec >= 0 && rec < options.length
      ? rec
      : null;
  const before = str(r.before);
  const again = str(r.again).replace(/\s+/g, " ");
  const round =
    typeof r.round === "number" && Number.isInteger(r.round) && r.round > 0 ? r.round : 0;
  return {
    id,
    area: str(r.area) || areaKey,
    ticket,
    title,
    why: str(r.why),
    options: options as PendingOption[],
    recommended,
    before: before && Number.isFinite(Date.parse(before)) ? before : null,
    by: str(r.by),
    at: str(r.at),
    state: "open",
    ...(again ? { again } : {}),
    round,
  };
}

/**
 * The body of GET /api/pending and of the stream's `pending` event: `{ areas: { <areaId>: [item, …] } }`. An item of a
 * wrong shape is dropped, the rest kept in the store's order. Null when the body itself is not that shape (the caller
 * keeps what it has). Never throws.
 */
export function parsePending(raw: unknown): PendingAreas | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const areas = (raw as { areas?: unknown }).areas;
  if (!areas || typeof areas !== "object" || Array.isArray(areas)) {
    return null;
  }
  const out: PendingAreas = {};
  for (const [areaId, list] of Object.entries(areas)) {
    if (!areaId || !Array.isArray(list)) {
      continue;
    }
    const seen = new Set<string>();
    const items: PendingItem[] = [];
    for (const raw of list) {
      const item = parseItem(raw, areaId);
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
    if (items.length) {
      out[areaId] = items;
    }
  }
  return out;
}

/** The same from a JSON text (the event's data); null when it does not parse. */
export function parsePendingJson(text: string): PendingAreas | null {
  try {
    return parsePending(JSON.parse(text));
  } catch {
    return null;
  }
}

// ── dismissed cards (FORK 2026-12-06, need dismiss; the store lane's contract C8) ──
// Dismissed is seen, not answered: a store item he closed leaves `areas` and comes back in `dismissed` for 48 hours;
// a guard's card he closed is only hidden (`hidden`), its step still held. FORK 2026-12-08 (needs undo): the page no
// longer draws a count or a list of them (the "dismissed: n" foot line is gone); the store keeps them for the butler's
// sweep, and the page reads `hidden` only to leave those guard cards out. Undo puts back the last one.

/** A guard's card he hid: guard id → when (ms), the ticket's key and the title sent with it. */
export type HiddenGuard = { at: number; ticket: string; title: string };

export type PendingDismissals = {
  /** Area id → guard id → the hidden card. */
  hidden: Record<string, Record<string, HiddenGuard>>;
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
/** A key the body may name: not empty, and never one that would reach an object's prototype. */
const okKey = (k: string): boolean => !!k && k !== "__proto__";

function msOf(v: unknown): number {
  const at = typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(at) ? at : 0;
}

/**
 * `hidden` of the body. Null when the body has no `dismissed` key at all: an older server, so the panel draws no
 * Dismiss. A field of a wrong shape reads as empty; a bad entry is left out. Never throws.
 */
export function parseDismissals(raw: unknown): PendingDismissals | null {
  if (!isPlainObject(raw) || !("dismissed" in raw)) {
    return null;
  }
  const out: PendingDismissals = { hidden: {} };
  if (isPlainObject(raw.hidden)) {
    for (const [areaId, map] of Object.entries(raw.hidden)) {
      if (!okKey(areaId) || !isPlainObject(map)) {
        continue;
      }
      const cards: Record<string, HiddenGuard> = {};
      for (const [gid, v] of Object.entries(map)) {
        if (okKey(gid) && isPlainObject(v)) {
          cards[gid] = { at: msOf(v.at), ticket: str(v.ticket), title: str(v.title) };
        }
      }
      if (Object.keys(cards).length) {
        out.hidden[areaId] = cards;
      }
    }
  }
  return out;
}

/** The same from a JSON text (the event's data); null when it does not parse. */
export function parseDismissalsJson(text: string): PendingDismissals | null {
  try {
    return parseDismissals(JSON.parse(text));
  } catch {
    return null;
  }
}

/** The guard ids of an area whose cards he hid (the panel leaves them out); empty from an older server. */
export function hiddenGuardIds(d: PendingDismissals | null, areaId: string): Set<string> {
  return new Set(Object.keys(d?.hidden[areaId] ?? {}));
}

/**
 * The body of POST /api/pending/dismiss for a Dismiss. A store item: `{ area, id, dismissed: true }`. A guard's card:
 * `{ area, guard, dismissed: true, ticket, title }` (the butler's sweep names them). Only the panel's own entry is
 * read; nothing here can allow, refuse or answer a held step.
 */
export function dismissBody(areaId: string, target: PanelEntry): Record<string, string | boolean> {
  if (target.kind === "store") {
    return { area: target.item.area || areaId, id: target.item.id, dismissed: true };
  }
  const g = target.guard;
  return { area: areaId, guard: g.id, dismissed: true, ticket: g.ticket, title: g.why };
}

/** What `.pd-sent` says when a Dismiss or an Undo did not hold. */
export const DISMISS_WORDS = {
  failed: "could not dismiss; try again",
  full: "the panel is full: answer or dismiss a card first",
  undoFailed: "could not undo; try again",
  undoStale: "could not undo: the card changed since",
} as const;

/**
 * The answer to a Dismiss: "ok" when it holds, or someone else was faster (404, 409 not-open); else the words
 * `.pd-sent` shows. `status` 0 = no answer.
 */
export function dismissOutcome(status: number, why: unknown): "ok" | string {
  if (status === 200) {
    return "ok";
  }
  return status === 404 || (status === 409 && why === "not-open") ? "ok" : DISMISS_WORDS.failed;
}

// ── Undo (FORK 2026-12-08, needs undo): one small control that takes back his LAST Dismiss or accepted answer ──
// An accepted answer is a tap on an option (the text already went to the ticket) or his own reply from a Discuss
// draft. Undo never unsends a message and is never offered for a guard's Allow. It goes through the same routes as
// the act it undoes, conditional on that act's own time, so a later act (another page, the ticket filing the question
// again) is not overwritten.

export type UndoAction =
  /** A store item he dismissed; `at` = the dismissal's time from the server's answer. */
  | { kind: "dismiss"; area: string; id: string; at: string; title: string }
  /** A guard's card he hid. */
  | { kind: "hide"; area: string; guard: string; title: string }
  /** A store item answered by a tap (`sent`: the text that went to the ticket) or by his Discuss reply. */
  | { kind: "answer"; area: string; id: string; at: string; title: string; sent: boolean };

/** The route and body that undo it. */
export function undoRequest(u: UndoAction): { url: string; body: Record<string, unknown> } {
  if (u.kind === "dismiss") {
    return {
      url: "/api/pending/dismiss",
      body: { area: u.area, id: u.id, dismissed: false, at: u.at },
    };
  }
  if (u.kind === "hide") {
    return {
      url: "/api/pending/dismiss",
      body: { area: u.area, guard: u.guard, dismissed: false },
    };
  }
  return { url: "/api/pending/answer", body: { area: u.area, id: u.id, undo: true, at: u.at } };
}

/** The line beside Undo: what it would take back, and that a sent message stays sent. */
export function undoLabel(u: UndoAction): string {
  if (u.kind === "answer") {
    return u.sent
      ? `Answered "${u.title}". Undo reopens the card; the message already sent stays in the ticket.`
      : `Answered "${u.title}" in the chat. Undo reopens the card.`;
  }
  return `Dismissed "${u.title}".`;
}

/** The answer to an Undo: "ok", or the words `.pd-sent` shows. A guard card shown again is always "ok". */
export function undoOutcome(status: number, why: unknown): "ok" | string {
  if (status === 200) {
    return "ok";
  }
  if (status === 409 && why === "full") {
    return DISMISS_WORDS.full;
  }
  if (status === 404 || status === 409) {
    return DISMISS_WORDS.undoStale;
  }
  return DISMISS_WORDS.undoFailed;
}

/** How long the Undo control stays after the act. */
export const UNDO_MS = 2 * 60 * 1000;

/**
 * The idempotency key of a tap on an option. Round 0 keeps the key it always had, so a retry after a failed record
 * re-sends with the same key and the gateway drops the copy; after an Undo the round is higher and a new tap is a new
 * prompt.
 */
export function optionKey(item: PendingItem, option: number): string {
  const base = `pending-${item.id}-${option}`;
  return item.round > 0 ? `${base}-r${item.round}` : base;
}

/** Shared eligibility and rendering rule; the tap handler checks the original text again. */
function isSendableOption(option: PendingOption): boolean {
  return !isCommandLikeChoice(option.text);
}

// ── the guard's items: an open hold or ask of one of the area's tickets ──

/**
 * The kinds the panel lists: open interventions that wait for HIM. A hold or a proof holds a step until he allows
 * it; an ask is a question to him. FORK 2026-12-10: a refusal ("This looks like a refusal") and a send-back are
 * notices, not decisions. They stay in the ticket's own chat, its rail card and the internal record; they never enter
 * the mega-chat panel or its counts. A note never was listed. Filtering is by the intervention kind, not by title.
 */
export const GUARD_KINDS: ReadonlySet<string> = new Set(["hold", "proof", "ask"]);
/** The kinds whose card's one-click act is the Allow; an ask has no one-click Allow. */
const ALLOW_KINDS: ReadonlySet<string> = new Set(["hold", "proof"]);

export type GuardItem = {
  /** The intervention's id. */
  id: string;
  /** The ticket's session key. */
  ticket: string;
  kind: string;
  /** The ticket's title. */
  title: string;
  /** The guard's question (its ask, else its title, else its sentence: the rail's rule). */
  why: string;
  /** The card offers the guard's Allow: a hold or a proof that carries a release code. */
  allow: boolean;
};

/** One open intervention as the panel lists it; null for a kind it does not list. */
export function guardItemOf(
  iv: { id: string; kind: string; grant?: string },
  ticket: string,
  title: string,
  why: string,
): GuardItem | null {
  if (!GUARD_KINDS.has(iv.kind)) {
    return null;
  }
  return {
    id: iv.id,
    ticket,
    kind: iv.kind,
    title,
    why,
    allow: ALLOW_KINDS.has(iv.kind) && !!iv.grant?.trim(),
  };
}

// ── the one list: everything the panel draws for an area, and every number taken from it ──

export type PanelEntry = { kind: "store"; item: PendingItem } | { kind: "guard"; guard: GuardItem };

/** The id an entry carries on the page (data-pending-id), unique across both kinds. */
export function entryId(e: PanelEntry): string {
  return e.kind === "store" ? e.item.id : `guard:${e.guard.id}`;
}

/**
 * THE list for an area: the store's items in the store's order, then the guard's items. `hidden` holds the entries a
 * tap took off the panel while the store or the guard has not yet said so. Every count derives from this list.
 * FORK 2026-12-06 (need dismiss): `hiddenGuards` holds the guard ids the server says he hid (`hidden`): their steps
 * are still held, only the panel leaves their cards out.
 */
export function panelEntries(
  items: readonly PendingItem[],
  guards: readonly GuardItem[],
  hidden: ReadonlySet<string> = new Set(),
  hiddenGuards: ReadonlySet<string> = new Set(),
): PanelEntry[] {
  const out: PanelEntry[] = [];
  for (const item of items) {
    const e: PanelEntry = { kind: "store", item };
    if (item.options.some(isSendableOption) && !hidden.has(entryId(e))) {
      out.push(e);
    }
  }
  for (const guard of guards) {
    const e: PanelEntry = { kind: "guard", guard };
    if (!hidden.has(entryId(e)) && !hiddenGuards.has(guard.id)) {
      out.push(e);
    }
  }
  return out;
}

export type Waits = {
  /** The guard holds a step until he allows it (hold, proof). */
  blocked: number;
  /** The guard asks him a question. */
  asks: number;
  /** The store's open decisions. */
  pending: number;
};

/**
 * What waits in an area, counted from the panel's list: each entry once, so blocked + asks + pending is the panel's
 * count (two decisions on one ticket are two, not one chat).
 */
export function waitsOf(entries: readonly PanelEntry[]): Waits {
  const w: Waits = { blocked: 0, asks: 0, pending: 0 };
  for (const e of entries) {
    if (e.kind === "store") {
      w.pending += 1;
    } else if (e.guard.kind === "ask") {
      w.asks += 1;
    } else {
      w.blocked += 1;
    }
  }
  return w;
}

// ── the closing time, in words a person reads ──

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SOON_MS = 2 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type Closing = {
  /** "before Tue 15:00", "before 15:00" (today), "was due 15:00" (past). */
  words: string;
  /** The time alone, as the head's "answer before …" uses it. */
  when: string;
  tone: "calm" | "soon" | "late";
  at: number;
};

const two = (n: number): string => String(n).padStart(2, "0");

function startOfDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** The time in the page's clock zone: today "15:00", within six days "Tue 15:00", else "12 Dec 15:00". */
function whenWords(at: number, now: number): string {
  const d = new Date(at);
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY_MS);
  if (days === 0) {
    return hm;
  }
  if (Math.abs(days) <= 6) {
    return `${DAYS[d.getDay()]} ${hm}`;
  }
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${hm}`;
}

/** An item's closing time in words, and its tone: amber under two hours away, late once past. Null without one. */
export function closingOf(before: string | null, now: number): Closing | null {
  const at = before ? Date.parse(before) : Number.NaN;
  if (!Number.isFinite(at)) {
    return null;
  }
  const when = whenWords(at, now);
  if (at <= now) {
    return { words: `was due ${when}`, when, tone: "late", at };
  }
  return { words: `before ${when}`, when, tone: at - now < SOON_MS ? "soon" : "calm", at };
}

/** The head's line: the soonest closing time of the list. */
function nextOf(entries: readonly PanelEntry[], now: number): Closing | null {
  let best: Closing | null = null;
  for (const e of entries) {
    if (e.kind !== "store") {
      continue;
    }
    const c = closingOf(e.item.before, now);
    if (c && (!best || c.at < best.at)) {
      best = c;
    }
  }
  return best;
}

// ── Discuss: a draft for the mega-chat's composer ──

/** What Discuss puts in the composer, and the line that ties the sent prompt back to the card (its first line). */
export type PendingDiscussDraft = DiscussDraft & { marker: string };

/** A text a prompt must not carry as typed (a command, a guard grant) is named, not typed. */
const typedOr = (text: string, stand: string): string => (isCommandLikeChoice(text) ? stand : text);

/**
 * FORK 2026-12-08 (needs undo): what Discuss types for a card. It names the card exactly: its title, its ticket, its
 * question, and for a store item every option, the label and the words a tap would send. His draft already in the box
 * is kept, and the text starts a new paragraph after it; the caret goes after "My answer: ". Nothing is sent. A title
 * or an option text that reads as a command is not typed into his prompt: "this task", "(a command, not typed)".
 */
export function pendingDiscussDraft(
  e: PanelEntry,
  ticketName: string,
  draft: string,
): PendingDiscussDraft {
  const kept = draft.replace(/\s+$/, "");
  const head = kept ? `${kept}\n\n` : "";
  const title = entryTitle(e);
  const named = isCommandLikeChoice(title) ? "this task" : `"${title}"`;
  const marker = `Regarding ${named} from the ticket ${ticketName}:`;
  const lines = [marker];
  if (e.kind === "store") {
    if (e.item.why) {
      lines.push(`Question: ${typedOr(e.item.why, "(not typed: it reads as a command)")}`);
    }
    lines.push("Options:");
    for (const o of e.item.options) {
      const text = typedOr(o.text, "(a command, not typed)");
      lines.push(sameAnswer(o.label, o.text) ? `- ${o.label}` : `- ${o.label}: ${text}`);
    }
  } else {
    if (e.guard.why) {
      lines.push(`Question: ${typedOr(e.guard.why, "(not typed: it reads as a command)")}`);
    }
    if (e.guard.allow) {
      lines.push("The guard holds this step until I press Allow on its card.");
    }
  }
  lines.push("My answer: ");
  const text = head + lines.join("\n");
  return { text, caret: text.length, marker };
}

/**
 * FORK 2026-12-08 (needs undo): a Discuss draft tied to a store card. When he sends a prompt from the composer into
 * that mega-chat (`root`), and the gateway takes it (not queued, not failed), and the prompt still holds `marker`, the
 * card is answered. A guard's card never gets one: Discuss on it closes nothing.
 */
export type DiscussLink = { area: string; id: string; root: string; marker: string; title: string };

/**
 * The links a sent prompt answers, and the rest. `sentKey` is the chat it went to; `keyMatches` is the page's own
 * session-key comparison. A link to another chat, or a prompt without its marker, stays.
 */
export function linksAnsweredBy(
  links: readonly DiscussLink[],
  sentKey: string,
  text: string,
  keyMatches: (a: string, b: string) => boolean,
): { hit: DiscussLink[]; rest: DiscussLink[] } {
  const hit: DiscussLink[] = [];
  const rest: DiscussLink[] = [];
  for (const l of links) {
    (keyMatches(l.root, sentKey) && text.includes(l.marker) ? hit : rest).push(l);
  }
  return { hit, rest };
}

/** The links kept across a reload (sessionStorage), of a good shape only; never throws. */
export function parseDiscussLinks(raw: string | null): DiscussLink[] {
  try {
    const v: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(v)) {
      return [];
    }
    return v.flatMap((x): DiscussLink[] => {
      const o = isPlainObject(x) ? x : {};
      const l = {
        area: str(o.area),
        id: str(o.id),
        root: str(o.root),
        marker: str(o.marker),
        title: str(o.title),
      };
      return l.area && l.id && l.root && l.marker ? [l] : [];
    });
  } catch {
    return [];
  }
}

/** The title Discuss names for an entry. */
export function entryTitle(e: PanelEntry): string {
  return e.kind === "store" ? e.item.title : e.guard.title;
}

/** What `.pd-sent` says after a tap. */
export function sentWords(ticketTitle: string, text: string): string {
  return `Sent to ${ticketTitle}: ${text}`;
}

/** A session key's short form, when no tab or row names the ticket: its last part. */
export function shortKey(key: string): string {
  const last = key.split(":").filter(Boolean).pop() ?? key;
  return last.length > 16 ? `${last.slice(0, 15)}…` : last;
}

// ── the HTML ──

export type TicketLook = {
  /** The ticket's icon, already escaped and drawn by the page (its tab's or its row's). */
  iconHtml: string;
  /** The ticket's title, plain text. */
  name: string;
};

export type PanelView = {
  entries: readonly PanelEntry[];
  folded: boolean;
  now: number;
  look: (ticketKey: string) => TicketLook;
  /** Entry id → the one plain line of a failed act. */
  errors: ReadonlyMap<string, string>;
  /** The last tap's confirmation while it shows, else null. */
  sent: string | null;
  /**
   * FORK 2026-12-06 (need dismiss): the server keeps dismissals (contract C8). Absent or false (an older server): no
   * Dismiss button, the panel drawn byte for byte as before.
   */
  canDismiss?: boolean;
  /** FORK 2026-12-08 (needs undo): the line beside the Undo control (undoLabel), or null with nothing to undo. */
  undo?: string | null;
};

/** The last button of a card, after Discuss, so a slip from an option cannot land on it. */
const DISMISS_HTML = `<button type="button" class="pd-dismiss" data-pending-dismiss title="Close this card. Nothing is sent to the ticket. Undo puts it back.">Dismiss</button>`;

function ticketButton(key: string, look: TicketLook, words: string | null, esc: Escape): string {
  const name = words ?? look.name;
  return (
    `<button type="button" class="pd-ticket" data-pending-open="${esc(key)}" title="Open the ticket ${esc(look.name)}">` +
    (look.iconHtml
      ? `<span class="pd-ticket-icon" aria-hidden="true">${look.iconHtml}</span>`
      : "") +
    `<span class="pd-ticket-name">${esc(name)}</span></button>`
  );
}

function storeItemHtml(item: PendingItem, v: PanelView, esc: Escape): string {
  const closing = closingOf(item.before, v.now);
  const err = v.errors.get(item.id);
  const acts =
    `<div class="pd-acts">` +
    item.options
      .map((o, i) =>
        isSendableOption(o)
          ? `<button type="button" class="choice-btn${item.recommended === i ? " choice-btn--rec" : ""} pd-opt" data-pending-option="${i}">` +
            esc(o.label) +
            (sameAnswer(o.label, o.text) ? "" : `<span class="choice-send">${esc(o.text)}</span>`) +
            `</button>`
          : "",
      )
      .join("");
  return (
    `<article class="pd-item${closing?.tone === "late" ? " pd-item--late" : ""}" data-pending-id="${esc(item.id)}">` +
    `<div class="pd-item-head">` +
    `<span class="pd-item-title">${esc(item.title)}</span>` +
    ticketButton(item.ticket, v.look(item.ticket), null, esc) +
    (closing
      ? `<span class="pd-before${closing.tone === "calm" ? "" : ` pd-before--${closing.tone}`}">${esc(closing.words)}</span>`
      : "") +
    `</div>` +
    (item.again ? `<div class="pd-again">Back: ${esc(item.again)}</div>` : "") +
    (item.why ? `<p class="pd-why">${esc(item.why)}</p>` : "") +
    (err ? `<p class="pd-err" role="alert">${esc(err)}</p>` : "") +
    acts +
    `<button type="button" class="pd-discuss" data-pending-discuss>Discuss</button>` +
    (v.canDismiss ? DISMISS_HTML : "") +
    `</div></article>`
  );
}

function guardItemHtml(g: GuardItem, v: PanelView, esc: Escape): string {
  const id = `guard:${g.id}`;
  const err = v.errors.get(id);
  return (
    `<article class="pd-item pd-item--guard" data-pending-id="${esc(id)}" data-guard-kind="${esc(g.kind)}">` +
    `<div class="pd-item-head">` +
    `<span class="pd-mark" aria-hidden="true">${g.kind === "ask" ? "❓" : "✋"}</span>` +
    `<span class="pd-item-title">${esc(g.title)}</span>` +
    ticketButton(g.ticket, v.look(g.ticket), "Open the ticket", esc) +
    `</div>` +
    (g.why ? `<p class="pd-why">${esc(g.why)}</p>` : "") +
    (err ? `<p class="pd-err" role="alert">${esc(err)}</p>` : "") +
    `<div class="pd-acts">` +
    (g.allow
      ? `<button type="button" class="choice-btn choice-btn--rec pd-opt" data-pending-allow>Allow</button>`
      : "") +
    `<button type="button" class="pd-discuss" data-pending-discuss>Discuss</button>` +
    (v.canDismiss ? DISMISS_HTML : "") +
    `</div></article>`
  );
}

/** The small Undo control and what it would take back; empty with nothing to undo. */
export function undoHtml(v: PanelView, esc: Escape): string {
  if (!v.undo) {
    return "";
  }
  return (
    `<div class="pd-undo-row"><span class="pd-undo-what">${esc(v.undo)}</span>` +
    `<button type="button" class="pd-undo" data-pending-undo>Undo</button></div>`
  );
}

/** The panel's inner HTML: the head (the fold), then the list. */
export function panelHtml(v: PanelView, esc: Escape): string {
  const next = nextOf(v.entries, v.now);
  const nextWords = next ? (next.tone === "late" ? next.words : `answer before ${next.when}`) : "";
  const head =
    `<button type="button" class="pd-head" aria-expanded="${v.folded ? "false" : "true"}">` +
    `<span class="pd-caret" aria-hidden="true"></span><span class="pd-title">Needs you</span>` +
    `<span class="pd-count">${v.entries.length}</span>` +
    (next
      ? `<span class="pd-next${next.tone === "calm" ? "" : ` pd-next--${next.tone}`}">${esc(nextWords)}</span>`
      : "") +
    `<span class="pd-sent" role="status"${v.sent ? ` title="${esc(v.sent)}"` : ""}>${v.sent ? esc(v.sent) : ""}</span>` +
    `</button>`;
  const items = v.entries
    .map((e) =>
      e.kind === "store" ? storeItemHtml(e.item, v, esc) : guardItemHtml(e.guard, v, esc),
    )
    .join("");
  return `${head}${undoHtml(v, esc)}<div class="pd-list">${items}</div>`;
}

/**
 * How the section shows: hidden with nothing to draw; `note` when the list is empty but the last tap's confirmation
 * or the Undo control still shows (the section then lies over the top of the feed, so the feed moves once, when the
 * last card leaves). FORK 2026-12-08 (needs undo): no foot line, so no `foot` shape.
 */
export function panelShape(
  shown: boolean,
  entries: number,
  sent: string | null,
  undo: string | null = null,
): "hidden" | "list" | "note" {
  if (!shown) {
    return "hidden";
  }
  if (entries > 0) {
    return "list";
  }
  return sent || undo ? "note" : "hidden";
}

/**
 * After a tap takes a card off, the list closes up under the finger, and a phone's touch adjustment moves a quick
 * second tap onto the next card's button: it would answer a decision he never read. So for this long after a card
 * left, a click anywhere in the panel does nothing (found by the shots lane, 2026-12-06: a second tap 50 ms later
 * sent the next item's option into another ticket).
 */
export const TAP_SETTLE_MS = 600;

/** A click in the panel may act: no card left it in the last TAP_SETTLE_MS. Times in ms from one clock. */
export function tapSettled(now: number, cardLeftAt: number): boolean {
  return !(now - cardLeftAt < TAP_SETTLE_MS && now >= cardLeftAt);
}

/** ui-state choice: area id → folded, only where he folded it (open by default); ticket-head.ts's fold helpers. */
export const PENDING_FOLDS_CHOICE = "pending:folds";
