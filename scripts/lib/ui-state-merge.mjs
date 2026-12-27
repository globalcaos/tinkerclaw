// FORK 2026-12-19 — the desk file's WRITE RULES, in one place for every server that keeps it.
//
// The Tinker page posts its whole ui-state snapshot (tinker-ui/src/panels/ui-state.ts). Taken verbatim, a whole
// snapshot is last-writer-wins, and several sections must not be: a closed tab's tombstone, the file's tab list when a
// POST leaves it out, the unread glow's seen stamps, and the area book. Until today these rules lived only inside
// scripts/tinker-prod-ui.mjs. A hosted install with no prod-ui server (Zen's, on Oyster) talks to the gateway
// plugin's /tinker/api/ui-state (extensions/tinkerclaw-tinker/index.ts), which wrote the body as it came: its desk
// file lost its `tabs` key (a POST omits `tabs` when the page's list is unchanged), its tombstones stopped at whatever
// the last page held, and an older area book could replace a newer one. Both servers now call mergeUiStatePost.
//
// Pure: no fs, no logging. The callers read the file, call this, log what they like, and write the result.

export const MAX_TABS = 200;

export function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function pickTyped(src, kind) {
  const out = Object.create(null);
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === kind) out[k] = v;
  }
  return out;
}

export function pickTabs(v) {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) return [];
  return v.filter(isPlainObject).slice(0, MAX_TABS);
}

// FORK 2026-09-21 — closed-tab tombstones (tab id → closedAt ms). The one section that is
// UNIONED instead of replaced: tab ids are never reused, so a tombstone is always right, and
// union is what stops a stale writer (second window, old bundle, lost debounce) from
// resurrecting a closed tab. Mirrors unionClosedTabs in tinker-ui/src/panels/ui-state.ts.
export const MAX_CLOSED_TABS = 500;
export function unionClosedTabs(...maps) {
  const all = Object.create(null);
  for (const map of maps) {
    if (!isPlainObject(map)) continue;
    for (const [id, at] of Object.entries(map)) {
      if (typeof at === "number" && Number.isFinite(at)) all[id] = Math.max(all[id] ?? 0, at);
    }
  }
  const newest = Object.entries(all)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CLOSED_TABS);
  return Object.fromEntries(newest);
}
export function withoutClosedTabs(tabs, closed) {
  return tabs.filter(
    (t) => typeof t.id !== "string" || t.id === "tab-main" || typeof closed[t.id] !== "number",
  );
}

// FORK 2026-11-14 — the unread glow's SEEN stamps (tinker-ui/src/tab-attention.ts; ui-state choice
// "tab:seen": chat session key → { s: seen up to, f?: a final the page recorded itself }).
// the architect: a chat opened on the phone stayed green on the laptop, and the other way round. Both
// devices write this one desk file, but each page sent its whole snapshot, so the file took the
// last writer's stamps (a page that had not seen the chat could even lower one), and an open page
// never learnt what the other had seen. Now the stamps are MERGED like the tombstones above (per
// chat the later `s` and the later `f`; both only ever rise), and a write that raises one is pushed
// to every open page of the desk (pushTabSeen). Mirrors parseSeenMap and mergeSeenMaps in
// tinker-ui/src/tab-attention.ts.
export const TAB_SEEN_CHOICE = "tab:seen";
const MAX_SEEN = 200;
function seenStamp(x) {
  return typeof x === "number" && Number.isFinite(x) && x > 0 ? x : undefined;
}
export function parseSeenMap(raw) {
  const out = Object.create(null);
  let parsed;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : null;
  } catch {
    return out;
  }
  if (!isPlainObject(parsed)) return out;
  for (const [key, v] of Object.entries(parsed)) {
    const s = seenStamp(v?.s);
    if (!key || s === undefined) continue;
    const f = seenStamp(v?.f);
    out[key] = f === undefined ? { s } : { s, f };
  }
  return out;
}
/** Per chat the later stamps, for the MAX_SEEN chats seen last (a page keeps only its open tabs). */
export function mergeSeenMaps(...maps) {
  const all = Object.create(null);
  for (const map of maps) {
    for (const [key, rec] of Object.entries(map)) {
      const s = Math.max(all[key]?.s ?? 0, rec.s);
      const f = Math.max(all[key]?.f ?? 0, rec.f ?? 0);
      all[key] = f > 0 ? { s, f } : { s };
    }
  }
  const out = Object.create(null);
  const newest = Object.entries(all)
    .sort((a, b) => b[1].s - a[1].s)
    .slice(0, MAX_SEEN);
  for (const [key, rec] of newest) out[key] = rec;
  return out;
}
/** The chats whose stamps `after` raised over `before` (a chat new to the file counts). */
export function seenRaised(before, after) {
  return Object.keys(after).filter(
    (key) =>
      !before[key] || after[key].s > before[key].s || (after[key].f ?? 0) > (before[key].f ?? 0),
  );
}
/** As the page stores it (serializeSeenMap): keys sorted, so equal maps are equal strings. */
export function serializeSeenMap(map) {
  const out = Object.create(null);
  for (const key of Object.keys(map).sort()) out[key] = map[key];
  return JSON.stringify(out);
}

// FORK 2026-12-05 (mega-chat phase 2) — the AREA BOOK (tinker-ui/src/areas.ts): which area of focus each chat belongs
// to, one choice holding a whole document stamped `at`. A page posts its whole snapshot, so a page that has not re-read
// the file yet would overwrite a newer book another device (or a writer sorting the chats) put there, and a page with
// no book at all would delete it. Between the file's and a POST's book the higher `at` stays; the page adopts it on
// its next re-read (newerBook in areas.ts, the same rule).
export const AREA_BOOK_CHOICE = "areas:book";
export function parseBook(raw) {
  if (typeof raw !== "string") return null;
  try {
    const book = JSON.parse(raw);
    return isPlainObject(book) && book.v === 1 ? book : null;
  } catch {
    return null;
  }
}
/** The posted book with every top-level field of the stored book it lacks put back, or null when it lacks none. */
export function keepMissingBookFields(beforeRaw, afterRaw) {
  const before = parseBook(beforeRaw);
  const after = parseBook(afterRaw);
  if (!before || !after || beforeRaw === afterRaw) return null;
  const fields = Object.keys(before).filter((k) => !(k in after));
  if (fields.length === 0) return null;
  const merged = { ...after };
  for (const k of fields) merged[k] = before[k];
  return { raw: JSON.stringify(merged), fields };
}
/**
 * FORK 2026-12-22 (butler 19:55: two tickets a butler opened fell back to Main) — the CHATS a posted book lacks.
 * The page never deletes a `chats` entry: moving a chat out of an area writes the new area ("main" included),
 * and removing an area rewrites its chats to Main. So an entry the stored book has and the posted one lacks is one
 * that page never knew: a page that loaded before a ticket was filed, then made any change, stamped its older book
 * newer and the whole-book rule wiped the entry. Such entries are put back when their area is still in the book, and
 * the book's `at` moves one past both, so every open page adopts the merged book (newerBook needs a strictly newer
 * one). Returns null when nothing was missing.
 */
export function keepMissingChats(beforeRaw, afterRaw) {
  const before = parseBook(beforeRaw);
  const after = parseBook(afterRaw);
  if (!before || !after || beforeRaw === afterRaw) return null;
  const was = isPlainObject(before.chats) ? before.chats : {};
  const now = isPlainObject(after.chats) ? after.chats : {};
  const areas = new Set(
    (Array.isArray(after.areas) ? after.areas : [])
      .filter((a) => isPlainObject(a) && typeof a.id === "string")
      .map((a) => a.id),
  );
  const keys = Object.keys(was).filter(
    (k) => !(k in now) && typeof was[k] === "string" && areas.has(was[k]),
  );
  if (keys.length === 0) return null;
  const chats = { ...now };
  for (const k of keys) chats[k] = was[k];
  const at = Math.max(
    typeof before.at === "number" ? before.at : 0,
    typeof after.at === "number" ? after.at : 0,
  );
  return { raw: JSON.stringify({ ...after, at: at + 1, chats }), keys };
}
export function areaBookAt(raw) {
  if (typeof raw !== "string") return -1;
  try {
    const book = JSON.parse(raw);
    return isPlainObject(book) &&
      book.v === 1 &&
      typeof book.at === "number" &&
      Number.isFinite(book.at)
      ? book.at
      : -1;
  } catch {
    return -1;
  }
}

export function sanitize(src) {
  const tabs = pickTabs(src.tabs);
  return {
    ...(isPlainObject(src.closedTabs) ? { closedTabs: unionClosedTabs(src.closedTabs) } : {}),
    collapsed: pickTyped(isPlainObject(src.collapsed) ? src.collapsed : {}, "boolean"),
    flags: pickTyped(isPlainObject(src.flags) ? src.flags : {}, "boolean"),
    choices: pickTyped(isPlainObject(src.choices) ? src.choices : {}, "string"),
    ...(tabs === undefined ? {} : { tabs }),
  };
}

/** The type errors a POST body is refused for (400), or null when it is a snapshot. */
export function uiStatePostError(parsed) {
  if (!isPlainObject(parsed)) return "Snapshot must be an object";
  for (const key of ["collapsed", "flags", "choices"]) {
    if (parsed[key] !== undefined && !isPlainObject(parsed[key])) return `${key} must be an object`;
  }
  if (parsed.tabs !== undefined && !Array.isArray(parsed.tabs)) return "tabs must be an array";
  return null;
}

/**
 * The file a POST leaves behind: `current` is the stored state (already through sanitize), `parsed` the posted body
 * (already through uiStatePostError). Every rule above, in the order tinker-prod-ui applied them:
 *   1. a POST without `tabs` keeps the file's list (the page omits it when nothing changed);
 *   2. tombstones are the union of both, and the written list is filtered through it;
 *   3. seen stamps merge per chat, the later ones;
 *   4. the area book with the higher `at` stays, and a field the stored book has and the posted one lacks is kept;
 *   5. a chat's area entry the stored book has and the posted one lacks is kept (keepMissingChats).
 * `sentTabs` is the list before the tombstones filtered it, for the callers' trace lines.
 */
export function mergeUiStatePost(current, parsed) {
  const snapshot = sanitize(parsed);
  if (snapshot.tabs === undefined && current.tabs !== undefined) {
    snapshot.tabs = current.tabs;
  }
  const closedTabs = unionClosedTabs(current.closedTabs, snapshot.closedTabs);
  const sentTabs = snapshot.tabs;
  if (Object.keys(closedTabs).length > 0) {
    snapshot.closedTabs = closedTabs;
    if (snapshot.tabs !== undefined) snapshot.tabs = withoutClosedTabs(snapshot.tabs, closedTabs);
  }
  const seenBefore = parseSeenMap(current.choices?.[TAB_SEEN_CHOICE]);
  const seenAfter = mergeSeenMaps(seenBefore, parseSeenMap(snapshot.choices[TAB_SEEN_CHOICE]));
  if (Object.keys(seenAfter).length > 0) {
    snapshot.choices[TAB_SEEN_CHOICE] = serializeSeenMap(seenAfter);
  }
  const bookBefore = current.choices?.[AREA_BOOK_CHOICE];
  if (areaBookAt(bookBefore) > areaBookAt(snapshot.choices[AREA_BOOK_CHOICE])) {
    snapshot.choices[AREA_BOOK_CHOICE] = bookBefore;
  }
  const keptBook = keepMissingBookFields(bookBefore, snapshot.choices[AREA_BOOK_CHOICE]);
  if (keptBook) {
    snapshot.choices[AREA_BOOK_CHOICE] = keptBook.raw;
  }
  const keptChats = keepMissingChats(bookBefore, snapshot.choices[AREA_BOOK_CHOICE]);
  if (keptChats) {
    snapshot.choices[AREA_BOOK_CHOICE] = keptChats.raw;
  }
  return { snapshot, sentTabs, seenBefore, seenAfter, bookBefore, keptBook, keptChats };
}
