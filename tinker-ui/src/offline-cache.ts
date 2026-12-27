// FORK 2026-12-24 (ticket phone-offline): with no Tailscale link the phone app must still open and show
// as much of the chat as it can, from a cache on the phone.
//
// ONE offline cache for the phone app, in IndexedDB on the page's own origin (the app's local door,
// http://127.0.0.1:18795, app-private WebView storage). It holds what the page ALREADY received; it
// never asks the gateway for anything (the gateway's memory is the scarce thing, 2026-12-22).
//
// - chats: per session key, the last CHAT_ROWS rows that carry a server identity, with the time
//   saved. Client-only bubbles and optimistic prompts are not kept: the outbox redraws pending
//   prompts by itself, and a row with no identity could not be matched to the server copy later.
// - Painted only on a BLANK page, each row marked OFFLINE_ROW_FLAG. The first real history read
//   removes the marked rows before it merges, so the online path is exactly what it was.
//
// Measured 2026-12-24: the 9 mega-chats' last 100 rows are 1.3 MB raw in all; MAX_CHATS chats of
// typical size stay under 10 MB. Design: keep/phone-offline-1224/DESIGN.md.

import { historyRowIdentity } from "./history-reconcile.ts";

export const OFFLINE_DB = "tinker-offline";
export const OFFLINE_ROW_FLAG = "_offlineCache";
export const CHAT_ROWS = 100;
export const MAX_CHATS = 60;
const CHATS = "chats";

export interface CachedChat {
  key: string;
  messages: unknown[];
  savedAt: number;
  build: string | null;
}

/** The rows worth keeping: server-identity rows only, the last `limit`, without our own marker. */
export function rowsToKeep(messages: readonly unknown[], limit = CHAT_ROWS): unknown[] {
  const kept: unknown[] = [];
  for (const m of messages) {
    if (historyRowIdentity(m) === null) {
      continue;
    }
    if (m && typeof m === "object" && OFFLINE_ROW_FLAG in m) {
      const { [OFFLINE_ROW_FLAG]: _drop, ...rest } = m as Record<string, unknown>;
      kept.push(rest);
    } else {
      kept.push(m);
    }
  }
  // Plain data only: a page row may carry values IndexedDB cannot clone (a Set, a function).
  return kept.slice(-limit).map((m) => JSON.parse(JSON.stringify(m)) as unknown);
}

/** Cached rows ready to paint: copies, each marked with the time the copy was saved. */
export function markCachedRows(rows: readonly unknown[], savedAt: number): unknown[] {
  return rows.map((m) =>
    m && typeof m === "object" ? { ...(m as object), [OFFLINE_ROW_FLAG]: savedAt } : m,
  );
}

export function isCachedRow(m: unknown): boolean {
  return (
    !!m &&
    typeof m === "object" &&
    typeof (m as Record<string, unknown>)[OFFLINE_ROW_FLAG] === "number"
  );
}

/** When the saved copy on `page` was saved; null when the page shows none. Cached rows are painted first. */
export function cachedCopyTime(page: readonly unknown[]): number | null {
  const m = page[0];
  return isCachedRow(m) ? ((m as Record<string, unknown>)[OFFLINE_ROW_FLAG] as number) : null;
}

/** Removes the cache's rows from `page` in place; returns how many went. */
export function stripCachedRows(page: unknown[]): number {
  let w = 0;
  for (const m of page) {
    if (!isCachedRow(m)) {
      page[w++] = m;
    }
  }
  const removed = page.length - w;
  page.length = w;
  return removed;
}

/** True when the page holds a real (non-cache) row the server knows. */
export function pageHasLiveServerRows(page: readonly unknown[]): boolean {
  return page.some((m) => !isCachedRow(m) && historyRowIdentity(m) !== null);
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(idb: IDBFactory = globalThis.indexedDB): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = idb.open(OFFLINE_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(CHATS)) {
          db.createObjectStore(CHATS, { keyPath: "key" }).createIndex("savedAt", "savedAt");
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    });
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Saves a chat's last rows, then keeps only the MAX_CHATS most recently saved chats. */
export async function saveCachedChat(
  key: string,
  messages: readonly unknown[],
  build: string | null,
  now = Date.now(),
): Promise<void> {
  const rows = rowsToKeep(messages);
  if (rows.length === 0) {
    return;
  }
  const db = await openDb();
  const tx = db.transaction(CHATS, "readwrite");
  const store = tx.objectStore(CHATS);
  store.put({ key, messages: rows, savedAt: now, build } satisfies CachedChat);
  const keys: { key: string; savedAt: number }[] = [];
  const cursorReq = store.index("savedAt").openCursor(null, "prev");
  cursorReq.onsuccess = () => {
    const c = cursorReq.result;
    if (!c) {
      for (const old of keys.slice(MAX_CHATS)) {
        store.delete(old.key);
      }
      return;
    }
    const v = c.value as CachedChat;
    keys.push({ key: v.key, savedAt: v.savedAt });
    c.continue();
  };
  await done(tx);
}

export async function loadCachedChat(key: string): Promise<CachedChat | null> {
  const db = await openDb();
  const tx = db.transaction(CHATS, "readonly");
  const req = tx.objectStore(CHATS).get(key);
  await done(tx);
  return (req.result as CachedChat | undefined) ?? null;
}

/** Of `keys`, the one saved last: the chat the phone read last. null when none of them is saved. */
export async function newestCachedKey(keys: readonly string[]): Promise<string | null> {
  const want = new Set(keys);
  const db = await openDb();
  const tx = db.transaction(CHATS, "readonly");
  let found: string | null = null;
  const cursorReq = tx.objectStore(CHATS).index("savedAt").openCursor(null, "prev");
  cursorReq.onsuccess = () => {
    const c = cursorReq.result;
    if (!c) {
      return;
    }
    const key = (c.value as CachedChat).key;
    if (want.has(key)) {
      found = key;
      return;
    }
    c.continue();
  };
  await done(tx);
  return found;
}

/** Empties the cache (sign-out: the door refused this device). */
export async function wipeOfflineCache(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(CHATS, "readwrite");
  tx.objectStore(CHATS).clear();
  await done(tx);
}

/** Test hook: forget the open connection (fake-indexeddb is reset between tests). */
export function resetOfflineCacheForTests(): void {
  dbPromise = null;
}

// ─── Saved answers of the board, panel and Gantt reads (slice b) ───
// The service worker (public/tinker-sw.js, DATA_PATHS) keeps the last good answer of those reads and,
// with no door, serves it with SAVED_HEADER: the time it was saved. A fresh answer has no such header.

export const SAVED_HEADER = "x-tinker-saved";
let copiesShown = false;

/** When the answer is the worker's saved copy: its time. null for a fresh answer from the door. */
export function savedCopyTime(res: Pick<Response, "headers">): number | null {
  const t = Number(res.headers?.get(SAVED_HEADER)); // test doubles of fetch may carry no headers
  if (!Number.isFinite(t) || t <= 0) {
    return null;
  }
  copiesShown = true;
  return t;
}

/** True once if a saved copy was shown since the last call: the page then reads everything again online. */
export function takeCopiesShown(): boolean {
  const was = copiesShown;
  copiesShown = false;
  return was;
}

/** "08:59", or "23 Dec, 08:59" when the copy is from another day. */
export function savedTimeLabel(savedAt: number, now = new Date()): string {
  const d = new Date(savedAt);
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** The line on top of a view drawn from a saved copy; `savedAt` null takes it away. */
export function showSavedNote(host: Element | null, savedAt: number | null): void {
  if (!host) {
    return;
  }
  let note = host.querySelector(":scope > .offline-note");
  if (savedAt === null) {
    note?.remove();
    return;
  }
  if (!note) {
    note = host.ownerDocument.createElement("div");
    note.className = "offline-note";
    note.setAttribute("role", "status");
    (note as HTMLElement).style.cssText =
      "margin:4px 8px;padding:4px 10px;border-radius:6px;font-size:12px;text-align:center;" +
      "background:rgba(232,184,109,0.18);border:1px solid rgba(232,184,109,0.5)";
  }
  if (host.firstChild !== note) {
    host.prepend(note);
  }
  note.textContent = `📴 Offline · saved copy from ${savedTimeLabel(savedAt)}`;
}

/** The saved Gantt page as an iframe srcdoc: its own address is gone there, so it gets a line saying how old it is. */
export function savedGanttDoc(html: string, savedAt: number): string {
  const line =
    `<div role="status" style="margin:4px 8px;padding:4px 10px;border-radius:6px;font:12px sans-serif;` +
    `text-align:center;background:rgba(232,184,109,0.18);border:1px solid rgba(232,184,109,0.5)">` +
    `📴 Offline · saved copy from ${savedTimeLabel(savedAt)}</div>`;
  const at = html.search(/<body[^>]*>/i);
  if (at < 0) {
    return line + html;
  }
  const end = html.indexOf(">", at) + 1;
  return html.slice(0, end) + line + html.slice(end);
}
