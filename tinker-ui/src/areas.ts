// FORK 2026-12-05 (mega-chat phase 2, bible §5.88): AREAS of focus over the open chats.
//
// The top tabs become areas (work, family, this fork…) and a chat lives inside one. Areas are a VIEW: the tab list,
// the active tab and every per-chat feature stay as they are; this module only says which area each chat belongs to.
// It is written in one document, the AREA BOOK, kept as one ui-state choice (panels/ui-state.ts getChoice/setChoice),
// so it travels between devices with the desk file and another writer can sort the chats by writing a newer book.
//
// Pure: no DOM, no storage. Every function returns a new book and leaves its argument alone.

export type Area = { id: string; name: string; icon: string };

export type AreaBook = {
  v: 1;
  /** ms of the last change on any device; between two books the newer one wins. */
  at: number;
  /** true: the tab bar shows areas; false: one tab per chat, as before. */
  on: boolean;
  /** In tab-bar order; always starts with the Main area. */
  areas: Area[];
  /** An open chat: tab id → area id. */
  tabs: Record<string, string>;
  /** Any chat, open or closed: canonical session key → area id. */
  chats: Record<string, string>;
  /**
   * FORK 2026-12-05 (lane root, tinker-ui.md §5.8BI): each area's ROOT chat, the mega-chat an area tab opens: area id →
   * canonical session key. Optional in the stored document (an older book reads as {}). Never holds Main, whose root is
   * the home chat by rule; an entry for an area the book does not list is dropped when the book is read.
   */
  roots: Record<string, string>;
  /**
   * FORK 2026-12-17 (permanent mega-chats): ids of the areas that stay for good, like Main: never deleted, renamed or
   * moved, their mega-chat tab always open and never closed. They sit right after Main, in this order. Main is permanent
   * by rule and never listed. A top-level field on purpose: the page server puts it back when an older page's write
   * lacks it (keepMissingBookFields).
   */
  fixed: string[];
  /**
   * FORK 2026-12-17 (/clear in a mega-chat): root's canonical session key → when the owner last `/clear`-ed it (ms,
   * the gateway's reset instant once known). The floor below which the page never pages the reset archive back in,
   * on every device and after the root's tab is closed and opened again (the tab's own `cleared` stamp is lost
   * then). Only current roots are kept. Optional in the stored document; absent = none.
   */
  cleared?: Record<string, number>;
};

/** One desk-file choice holds the whole book. */
export const AREA_BOOK_CHOICE = "areas:book";
export const MAIN_AREA_ID = "main";
/** First, never deleted, never moved, never renamed. */
export const MAIN_AREA: Readonly<Area> = Object.freeze({
  id: MAIN_AREA_ID,
  name: "Main",
  icon: "🏠",
});
/** The icon of an area created without one. */
export const DEFAULT_AREA_ICON = "📁";

/** No book yet: Main alone, switched off. A fresh install looks exactly as before. */
export function emptyAreaBook(): AreaBook {
  return {
    v: 1,
    at: 0,
    on: false,
    areas: [{ ...MAIN_AREA }],
    tabs: {},
    chats: {},
    roots: {},
    fixed: [],
  };
}

/**
 * `tinker:x` and `agent:main:tinker:x` are one session (the app's sessionKeyMatches already treats them so); the book
 * keys every chat by the `agent:main:` form. A key of another agent is already canonical.
 */
export function canonSessionKey(key: string): string {
  const k = key.trim();
  if (!k || k.startsWith("agent:")) {
    return k;
  }
  return `agent:main:${k}`;
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

function cleanArea(raw: unknown): Area | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const icon = typeof raw.icon === "string" ? raw.icon.trim() : "";
  if (!id || !name) {
    return null;
  }
  return { id, name, icon: icon || DEFAULT_AREA_ICON };
}

function cleanMap(
  raw: unknown,
  known: ReadonlySet<string>,
  keyOf: (k: string) => string,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(raw)) {
    return out;
  }
  for (const [k, v] of Object.entries(raw)) {
    const key = keyOf(k);
    if (!key || typeof v !== "string") {
      continue;
    }
    out[key] = known.has(v) ? v : MAIN_AREA_ID;
  }
  return out;
}

/**
 * The roots of a stored book: an area the book lists (not Main) → a canonical key. A session named the root of two
 * areas stays the root of the first one in the book's area order.
 */
function cleanRoots(raw: unknown, areaIds: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(raw)) {
    return out;
  }
  const taken = new Set<string>();
  for (const id of areaIds) {
    const v = raw[id];
    const key = id !== MAIN_AREA_ID && typeof v === "string" ? canonSessionKey(v) : "";
    if (key && !taken.has(key)) {
      taken.add(key);
      out[id] = key;
    }
  }
  return out;
}

/** The permanent areas of a stored book: ids the book lists (not Main), each once. */
function cleanFixed(raw: unknown, areaIds: ReadonlySet<string>): string[] {
  const list = Array.isArray(raw) ? raw : [];
  return [
    ...new Set(
      list.filter(
        (id): id is string => typeof id === "string" && id !== MAIN_AREA_ID && areaIds.has(id),
      ),
    ),
  ];
}

/** The clear stamps of a stored book: only for a current root, only a positive finite time. */
function cleanCleared(raw: unknown, roots: Record<string, string>): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(raw)) {
    return out;
  }
  const rootKeys = new Set(Object.values(roots));
  for (const [k, v] of Object.entries(raw)) {
    const key = canonSessionKey(k);
    if (rootKeys.has(key) && typeof v === "number" && Number.isFinite(v) && v > 0) {
      out[key] = v;
    }
  }
  return out;
}

/** The book in `raw` (a JSON string or an object), or null when it is not a book at all. */
export function tryParseAreaBook(raw: unknown): AreaBook | null {
  let data: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) {
      return null;
    }
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(data) || data.v !== 1) {
    return null;
  }
  const areas: Area[] = [{ ...MAIN_AREA }];
  const ids = new Set<string>([MAIN_AREA_ID]);
  for (const a of Array.isArray(data.areas) ? data.areas : []) {
    const area = cleanArea(a);
    // Main is always the frozen first one, whatever a writer put in its place.
    if (area && !ids.has(area.id)) {
      ids.add(area.id);
      areas.push(area);
    }
  }
  const at = typeof data.at === "number" && Number.isFinite(data.at) && data.at > 0 ? data.at : 0;
  const fixed = cleanFixed(data.fixed, ids);
  // Main first, then the permanent areas, then the rest in their stored order.
  const place = (a: Area) =>
    a.id === MAIN_AREA_ID ? -1 : fixed.includes(a.id) ? fixed.indexOf(a.id) : fixed.length;
  areas.sort((a, b) => place(a) - place(b));
  const roots = cleanRoots(
    data.roots,
    areas.map((a) => a.id),
  );
  const cleared = cleanCleared(data.cleared, roots);
  return {
    v: 1,
    at,
    on: data.on === true,
    areas,
    tabs: cleanMap(data.tabs, ids, (k) => k.trim()),
    chats: cleanMap(data.chats, ids, canonSessionKey),
    roots,
    ...(Object.keys(cleared).length > 0 ? { cleared } : {}),
    fixed,
  };
}

/** Tolerant: anything broken gives a valid book with Main alone and `on:false`. */
export function parseAreaBook(raw: unknown): AreaBook {
  return tryParseAreaBook(raw) ?? emptyAreaBook();
}

const sortedMap = (m: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(m).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Fixed key order and sorted maps, so one book is always the same string. */
export function serializeAreaBook(book: AreaBook): string {
  return JSON.stringify({
    v: 1,
    at: book.at,
    on: book.on,
    areas: book.areas.map((a) => ({ id: a.id, name: a.name, icon: a.icon })),
    tabs: sortedMap(book.tabs),
    chats: sortedMap(book.chats),
    roots: sortedMap(book.roots),
    // Written only when there is one, so a book that never saw a /clear is the same string as before.
    ...(book.cleared && Object.keys(book.cleared).length > 0
      ? {
          cleared: Object.fromEntries(
            Object.entries(book.cleared).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ),
        }
      : {}),
    ...(book.fixed.length > 0 ? { fixed: book.fixed } : {}),
  });
}

/** When the owner last `/clear`-ed this root (ms); null for a session that is no root or was never cleared. */
export function rootClearedAt(book: AreaBook, key: string | null | undefined): number | null {
  if (!key) {
    return null;
  }
  const at = book.cleared?.[canonSessionKey(key)];
  return typeof at === "number" ? at : null;
}

/**
 * Stamp a `/clear` of a root chat, a change stamped like any other. The page stamps its click, then the gateway's
 * reset instant (which may be earlier: another clock), so the newest call wins. Not a root, or the same stamp:
 * `book` itself (so `!==` says "store it").
 */
export function markRootCleared(
  book: AreaBook,
  key: string,
  clearedAt: number,
  now: number,
): AreaBook {
  const ck = canonSessionKey(key);
  if (!ck || !Object.values(book.roots).includes(ck) || rootClearedAt(book, ck) === clearedAt) {
    return book;
  }
  return { ...book, at: bumped(book, now), cleared: { ...book.cleared, [ck]: clearedAt } };
}

/**
 * Between the page's book and the desk file's, the higher `at` wins; a tie keeps the local one. A missing or
 * unparsable file book never replaces a local one. Returns `local` itself when it wins, so `!==` says "adopt".
 */
export function newerBook(local: AreaBook, file: unknown): AreaBook {
  const other = file === undefined || file === null ? null : tryParseAreaBook(file);
  return other && other.at > local.at ? other : local;
}

/**
 * FORK 2026-12-19 (Zen: with the area tabs on, the tab strip filled for seconds with chats she had closed) — the page
 * reads its book from the stored choice on every call, and the store is shared by every window of the site and
 * rewritten wholesale by a boot hydrate. A window that hydrated an older desk file (or one with no book: the gateway
 * plugin's endpoint dropped it until today) put an older or empty book under a running page. parseAreaBook took it, so
 * `on` read false, the bar drew one tab per open chat, and the next re-sync brought the newer book back.
 * The same rule as newerBook: the stored book is taken when it is at least as new as the page's; an older, missing or
 * broken one never replaces a book the page holds, and `stale` tells the caller to write its own back.
 */
export function keepNewerStoredBook(
  held: AreaBook,
  storedRaw: string,
): { book: AreaBook; stale: boolean } {
  const stored = tryParseAreaBook(storedRaw);
  if (stored && stored.at >= held.at) {
    return { book: stored, stale: false };
  }
  if (held.at > 0) {
    return { book: held, stale: true };
  }
  return { book: stored ?? emptyAreaBook(), stale: false };
}

/** A local change: always newer than the book it was made from, even on a device whose clock is behind. */
function bumped(book: AreaBook, now: number): number {
  return Math.max(now, book.at + 1);
}

/** The Area tabs switch: a change like any other, newer than the book it came from. */
export function switchAreas(book: AreaBook, on: boolean, now: number): AreaBook {
  return book.on === on ? book : { ...book, on, at: bumped(book, now) };
}

const hasArea = (book: AreaBook, id: string | undefined): id is string =>
  !!id && book.areas.some((a) => a.id === id);

/** Main and the areas the book keeps for good: none of them is deleted, renamed or moved. */
export function isFixedArea(book: AreaBook, id: string): boolean {
  return id === MAIN_AREA_ID || book.fixed.includes(id);
}

/** The first place in the bar an area can move to: after Main and the permanent areas. */
export function firstMovableArea(book: AreaBook): number {
  return 1 + book.fixed.length;
}

export function areaById(book: AreaBook, id: string): Area {
  return book.areas.find((a) => a.id === id) ?? book.areas[0] ?? { ...MAIN_AREA };
}

/** The area of a chat in a session: its `chats` entry, else Main. */
export function areaOfSession(book: AreaBook, key: string | null | undefined): string {
  const area = key ? book.chats[canonSessionKey(key)] : undefined;
  return hasArea(book, area) ? area : MAIN_AREA_ID;
}

/** The area of an open chat: its tab's entry, then its session's, then Main. */
export function areaOfTab(book: AreaBook, tab: { id: string; sessionKey?: string | null }): string {
  const byTab = book.tabs[tab.id];
  if (hasArea(book, byTab)) {
    return byTab;
  }
  return areaOfSession(book, tab.sessionKey);
}

/** Put a chat in an area: the tab entry when the tab is known, the session entry when the key is. */
export function assignChat(
  book: AreaBook,
  chat: { tabId?: string | null; sessionKey?: string | null },
  areaId: string,
  now: number,
): AreaBook {
  const area = hasArea(book, areaId) ? areaId : MAIN_AREA_ID;
  const tabs = { ...book.tabs };
  const chats = { ...book.chats };
  if (chat.tabId) {
    tabs[chat.tabId] = area;
  }
  if (chat.sessionKey) {
    const key = canonSessionKey(chat.sessionKey);
    if (key) {
      chats[key] = area;
    }
  }
  return { ...book, at: bumped(book, now), tabs, chats };
}

/** A short slug of the name; it never changes on rename. */
export function areaSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
  return slug || "area";
}

/** A new area at the end of the bar. Its id is the name's slug, with `-2`, `-3`… when taken. */
export function addArea(
  book: AreaBook,
  area: { name: string; icon?: string },
  now: number,
): { book: AreaBook; id: string } {
  const name = area.name.trim() || "Area";
  const base = areaSlug(name);
  const taken = new Set(book.areas.map((a) => a.id));
  let id = base;
  for (let n = 2; taken.has(id); n++) {
    id = `${base}-${n}`;
  }
  const icon = area.icon?.trim() || DEFAULT_AREA_ICON;
  return {
    id,
    book: { ...book, at: bumped(book, now), areas: [...book.areas, { id, name, icon }] },
  };
}

/** New name and/or icon. Main and a permanent area keep both; an empty name keeps the old one. */
export function renameArea(
  book: AreaBook,
  id: string,
  change: { name?: string; icon?: string },
  now: number,
): AreaBook {
  if (isFixedArea(book, id) || !hasArea(book, id)) {
    return book;
  }
  const areas = book.areas.map((a) =>
    a.id === id
      ? { ...a, name: change.name?.trim() || a.name, icon: change.icon?.trim() || a.icon }
      : a,
  );
  return { ...book, at: bumped(book, now), areas };
}

/** Delete an area; its chats, open and closed, move to Main. Main and a permanent area cannot be deleted. */
export function removeArea(book: AreaBook, id: string, now: number): AreaBook {
  if (isFixedArea(book, id) || !hasArea(book, id)) {
    return book;
  }
  const toMain = (m: Record<string, string>) =>
    Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v === id ? MAIN_AREA_ID : v]));
  // Its root chat goes with the rest, as an ordinary chat of Main.
  const roots = { ...book.roots };
  delete roots[id];
  return {
    ...book,
    at: bumped(book, now),
    areas: book.areas.filter((a) => a.id !== id),
    tabs: toMain(book.tabs),
    chats: toMain(book.chats),
    roots,
  };
}

/** One step left (-1) or right (+1). Main and the permanent areas never move and nothing moves before them. */
export function moveArea(book: AreaBook, id: string, dir: -1 | 1, now: number): AreaBook {
  const i = book.areas.findIndex((a) => a.id === id);
  const j = i + dir;
  const first = firstMovableArea(book);
  if (i < first || j < first || j >= book.areas.length) {
    return book;
  }
  const areas = [...book.areas];
  [areas[i], areas[j]] = [areas[j], areas[i]];
  return { ...book, at: bumped(book, now), areas };
}

/**
 * An area dropped by a drag of its tab: it goes right before `beforeId`, or last when `beforeId` is null. Main and the
 * permanent areas never move and nothing lands before them (such a drop lands right after them). An unknown id, an
 * unknown `beforeId` or a drop on its own place returns `book` itself, so `!==` says "store it".
 */
export function placeArea(
  book: AreaBook,
  id: string,
  beforeId: string | null,
  now: number,
): AreaBook {
  const from = book.areas.findIndex((a) => a.id === id);
  const first = firstMovableArea(book);
  if (from < first || beforeId === id) {
    return book;
  }
  const rest = book.areas.filter((a) => a.id !== id);
  let to = rest.length;
  if (beforeId !== null) {
    to = rest.findIndex((a) => a.id === beforeId);
    if (to < 0) {
      return book;
    }
  }
  const areas = [...rest];
  areas.splice(Math.max(first, to), 0, book.areas[from]);
  if (areas.every((a, i) => a.id === book.areas[i].id)) {
    return book;
  }
  return { ...book, at: bumped(book, now), areas };
}

/**
 * Drop the `tabs` entries of tabs that are gone. Housekeeping, not a change of mind: `at` stays, and `chats` (where a
 * closed chat keeps its area) is never touched. Returns `book` itself when nothing was dropped.
 */
export function pruneTabs(book: AreaBook, liveTabIds: Iterable<string>): AreaBook {
  const live = new Set(liveTabIds);
  const kept = Object.entries(book.tabs).filter(([id]) => live.has(id));
  if (kept.length === Object.keys(book.tabs).length) {
    return book;
  }
  return { ...book, tabs: Object.fromEntries(kept) };
}

/** The open tabs of one area, in tab order. */
export function tabsInArea<T extends { id: string; sessionKey?: string | null }>(
  book: AreaBook,
  tabs: readonly T[],
  areaId: string,
): T[] {
  return tabs.filter((t) => areaOfTab(book, t) === areaId);
}

/**
 * Every area of the book, in area order, each with its open chats in tab order (the phone's grouped list). An area with
 * no open chat is listed too, with no chats: the desktop's area bar shows every area, and the phone's menu must list the
 * same ones (2026-12-24: three mega-chats were missing from his phone because none of their tabs was open).
 */
export function areaGroups<T extends { id: string; sessionKey?: string | null }>(
  book: AreaBook,
  tabs: readonly T[],
): Array<Area & { tabIds: string[] }> {
  return book.areas.map((a) => ({ ...a, tabIds: tabsInArea(book, tabs, a.id).map((t) => t.id) }));
}

// ─── root chats (FORK 2026-12-05, lane root, tinker-ui.md §5.8BI) ───
// Every area has a ROOT chat, its mega-chat: an area tab opens it, and the area's other chats are its tickets. Main's
// root is the home chat by rule (the page knows it by its tab), so the book names the root of every other area.

type KeyMatch = (a: string, b: string) => boolean;
const sameKey: KeyMatch = (a, b) => canonSessionKey(a) === canonSessionKey(b);

/** The root chat's canonical session key; null for Main (the home chat) and for an area that has none yet. */
export function areaRootKey(book: AreaBook, areaId: string): string | null {
  return (areaId !== MAIN_AREA_ID && hasArea(book, areaId) && book.roots[areaId]) || null;
}

/** The area whose root this session is; null when it is no area's root. `match` compares two keys. */
export function rootAreaOf(
  book: AreaBook,
  key: string | null | undefined,
  match: KeyMatch = sameKey,
): string | null {
  if (!key) {
    return null;
  }
  for (const a of book.areas) {
    const root = areaRootKey(book, a.id);
    if (root && match(key, root)) {
      return a.id;
    }
  }
  return null;
}

export function isRootSession(
  book: AreaBook,
  key: string | null | undefined,
  match: KeyMatch = sameKey,
): boolean {
  return rootAreaOf(book, key, match) !== null;
}

/**
 * Make a session the root of an area, a change stamped like any other. Main, an area the book does not list, an empty
 * key, or a session that is already the root of another area: `book` itself (so `!==` says "store it").
 */
export function setAreaRoot(book: AreaBook, areaId: string, key: string, now: number): AreaBook {
  const ck = canonSessionKey(key);
  if (areaId === MAIN_AREA_ID || !hasArea(book, areaId) || !ck || book.roots[areaId] === ck) {
    return book;
  }
  const other = rootAreaOf(book, ck);
  if (other && other !== areaId) {
    return book;
  }
  return { ...book, at: bumped(book, now), roots: { ...book.roots, [areaId]: ck } };
}

/** A list of an area's chats with its root first; the others keep their order. */
export function rootFirst<T extends { id: string }>(
  list: readonly T[],
  rootId: string | null,
): T[] {
  const root = rootId ? list.find((t) => t.id === rootId) : undefined;
  return root ? [root, ...list.filter((t) => t !== root)] : list.slice();
}

/**
 * FORK 2026-12-06 (§5.8BI): a BUTLER TICKET. With the area switch on, a chat of an area that has a root, and that is
 * not a root itself (of its own area or of any other): the area's butler, its root chat, reads its answers, and the
 * owner reads the butler. Main never has a root, so none of its chats is one; neither is a chat of an area with no root
 * yet, nor any chat while the switch is off. `match` compares two session keys.
 */
export function isButlerTicket(
  book: AreaBook,
  tab: { id: string; sessionKey?: string | null },
  match: KeyMatch = sameKey,
): boolean {
  if (!book.on || areaRootKey(book, areaOfTab(book, tab)) === null) {
    return false;
  }
  return rootAreaOf(book, tab.sessionKey, match) === null;
}

/**
 * The unread chats that wait for the OWNER: `unreadIds` without the butler tickets, in the same order. An id with no
 * tab in `tabs` stays. Every count of "chats to review" reads this set; the per-chat marks keep the plain unread set.
 */
export function ownerReviewIds(
  book: AreaBook,
  tabs: readonly { id: string; sessionKey?: string | null }[],
  unreadIds: readonly string[],
  match: KeyMatch = sameKey,
): string[] {
  if (!book.on) {
    return unreadIds.slice();
  }
  return unreadIds.filter((id) => {
    const tab = tabs.find((t) => t.id === id);
    return !tab || !isButlerTicket(book, tab, match);
  });
}

export type AreaStatus = {
  /** Open chats in the area. */
  chats: number;
  /**
   * Tab ids of the set the caller passes as `unread`; the chat on screen is never one. The page passes the chats that
   * wait for the owner (ownerReviewIds): an unread answer of a butler ticket is not his to review.
   */
  review: string[];
  /** Tab ids running a turn or a job. */
  thinking: string[];
};

type Has = { has(id: string): boolean };

export function areaStatus(
  tabsOfArea: readonly { id: string }[],
  live: { running: Has; unread: Has; activeTabId: string },
): AreaStatus {
  const review: string[] = [];
  const thinking: string[] = [];
  for (const t of tabsOfArea) {
    if (live.unread.has(t.id) && t.id !== live.activeTabId) {
      review.push(t.id);
    }
    if (live.running.has(t.id)) {
      thinking.push(t.id);
    }
  }
  return { chats: tabsOfArea.length, review, thinking };
}

export type AreaLinePart = {
  kind: "review" | "thinking" | "quiet" | "empty";
  /** The number shown before the words (0 for an empty area, which shows the word alone). */
  n: number;
  words: string;
};

/**
 * The second line of an area tab: what waits to be reviewed and what is thinking, side by side; when neither, how many
 * chats the area holds, or "empty". `text` is the same line as plain words.
 */
export function areaLine(status: AreaStatus): { parts: AreaLinePart[]; text: string } {
  const parts: AreaLinePart[] = [];
  if (status.review.length > 0) {
    parts.push({ kind: "review", n: status.review.length, words: "to review" });
  }
  if (status.thinking.length > 0) {
    parts.push({ kind: "thinking", n: status.thinking.length, words: "thinking" });
  }
  if (parts.length === 0) {
    parts.push(
      status.chats > 0
        ? { kind: "quiet", n: status.chats, words: status.chats === 1 ? "chat" : "chats" }
        : { kind: "empty", n: 0, words: "empty" },
    );
  }
  const text = parts.map((p) => (p.kind === "empty" ? p.words : `${p.n} ${p.words}`)).join(" · ");
  return { parts, text };
}

const LEADING_EMOJI_RE = /^(\p{Extended_Pictographic}️?(?:‍\p{Extended_Pictographic}️?)*)/u;

/** "🏭 Work" → icon and name, as typed in the rename box. No leading emoji: the icon is empty (keep the old one). */
export function splitAreaLabel(text: string): { icon: string; name: string } {
  const t = text.trim();
  const m = t.match(LEADING_EMOJI_RE);
  return m ? { icon: m[1], name: t.slice(m[1].length).trim() } : { icon: "", name: t };
}
