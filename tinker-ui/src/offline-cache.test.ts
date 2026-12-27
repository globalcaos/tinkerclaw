import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CHAT_ROWS,
  MAX_CHATS,
  OFFLINE_ROW_FLAG,
  cachedCopyTime,
  isCachedRow,
  loadCachedChat,
  markCachedRows,
  newestCachedKey,
  pageHasLiveServerRows,
  resetOfflineCacheForTests,
  rowsToKeep,
  saveCachedChat,
  SAVED_HEADER,
  savedCopyTime,
  savedGanttDoc,
  showSavedNote,
  stripCachedRows,
  takeCopiesShown,
  wipeOfflineCache,
} from "./offline-cache.ts";

const row = (id: string, text = id) => ({ role: "assistant", content: text, __openclaw: { id } });
const bubble = (text: string) => ({ role: "assistant", content: text, _clientOnly: true });

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetOfflineCacheForTests();
});

describe("rowsToKeep", () => {
  it("keeps only rows the server knows, the last CHAT_ROWS", () => {
    const page = [bubble("warn"), ...Array.from({ length: CHAT_ROWS + 5 }, (_, i) => row(`r${i}`))];
    const kept = rowsToKeep(page);
    expect(kept).toHaveLength(CHAT_ROWS);
    expect((kept[0] as { __openclaw: { id: string } }).__openclaw.id).toBe("r5");
    expect(kept.some((m) => (m as { _clientOnly?: boolean })._clientOnly)).toBe(false);
  });

  it("keeps import rows (externalId) and drops the cache marker", () => {
    const imp = { role: "user", content: "hi", __openclaw: { externalId: "u-1" } };
    const kept = rowsToKeep(markCachedRows([imp], 5));
    expect(kept).toEqual([imp]);
    expect(OFFLINE_ROW_FLAG in (kept[0] as object)).toBe(false);
  });
});

describe("marking and stripping", () => {
  it("strips only the cache's rows, in place, and keeps live rows in order", () => {
    const page: unknown[] = [...markCachedRows([row("a"), row("b")], 7), bubble("live")];
    expect(pageHasLiveServerRows(page)).toBe(false);
    expect(stripCachedRows(page)).toBe(2);
    expect(page).toEqual([bubble("live")]);
  });

  it("a real server row counts as live, a cached one does not", () => {
    expect(pageHasLiveServerRows([row("x")])).toBe(true);
    expect(pageHasLiveServerRows(markCachedRows([row("x")], 9))).toBe(false);
    expect(isCachedRow(markCachedRows([row("x")], 9)[0])).toBe(true);
  });

  it("the copy's time is read off the page's first row", () => {
    expect(cachedCopyTime([...markCachedRows([row("a")], 1234), row("b")])).toBe(1234);
    expect(cachedCopyTime([row("b")])).toBeNull();
    expect(cachedCopyTime([])).toBeNull();
  });

  it("marking copies: the saved rows are not changed", () => {
    const src = [row("a")];
    markCachedRows(src, 1);
    expect(OFFLINE_ROW_FLAG in src[0]).toBe(false);
  });
});

describe("IndexedDB store", () => {
  it("saves and loads a chat with its time and build", async () => {
    await saveCachedChat("agent:main:tinker:a", [row("1"), bubble("x"), row("2")], "b1", 1000);
    const c = await loadCachedChat("agent:main:tinker:a");
    expect(c?.savedAt).toBe(1000);
    expect(c?.build).toBe("b1");
    expect(c?.messages).toEqual([row("1"), row("2")]);
    expect(await loadCachedChat("agent:main:tinker:none")).toBeNull();
  });

  it("a page with no server rows writes nothing", async () => {
    await saveCachedChat("k", [bubble("only")], null);
    expect(await loadCachedChat("k")).toBeNull();
  });

  it("keeps only the MAX_CHATS most recently saved chats", async () => {
    for (let i = 0; i < MAX_CHATS + 3; i++) {
      await saveCachedChat(`k${i}`, [row(`r${i}`)], null, 1000 + i);
    }
    expect(await loadCachedChat("k0")).toBeNull();
    expect(await loadCachedChat("k2")).toBeNull();
    expect(await loadCachedChat("k3")).not.toBeNull();
    expect(await loadCachedChat(`k${MAX_CHATS + 2}`)).not.toBeNull();
  });

  it("wipe empties it", async () => {
    await saveCachedChat("k", [row("1")], null);
    await wipeOfflineCache();
    expect(await loadCachedChat("k")).toBeNull();
  });
});

describe("saved answers of the board, panel and Gantt reads", () => {
  const res = (h: Record<string, string>) => ({ headers: new Headers(h) });

  it("a fresh answer has no time and does not count as a copy shown", () => {
    takeCopiesShown();
    expect(savedCopyTime(res({}))).toBeNull();
    expect(savedCopyTime(res({ [SAVED_HEADER]: "junk" }))).toBeNull();
    expect(takeCopiesShown()).toBe(false);
  });

  it("the worker's copy gives its time, and the reconnect read is asked for once", () => {
    takeCopiesShown();
    expect(savedCopyTime(res({ [SAVED_HEADER]: "1766563200000" }))).toBe(1766563200000);
    expect(takeCopiesShown()).toBe(true);
    expect(takeCopiesShown()).toBe(false);
  });

  it("the note goes on top of the view, is updated in place, and goes away on a fresh answer", () => {
    const host = document.createElement("div");
    host.innerHTML = "<p>board</p>";
    showSavedNote(host, Date.now());
    expect(host.firstElementChild?.className).toBe("offline-note");
    expect(host.firstElementChild?.textContent).toMatch(/^📴 Offline · saved copy from /);
    showSavedNote(host, Date.now());
    expect(host.querySelectorAll(".offline-note")).toHaveLength(1);
    showSavedNote(host, null);
    expect(host.querySelector(".offline-note")).toBeNull();
    expect(host.textContent).toBe("board");
  });

  it("the saved Gantt page gets its line right after <body>", () => {
    const doc = savedGanttDoc("<html><body class=x><main>chart</main></body></html>", Date.now());
    expect(doc).toMatch(
      /<body class=x><div role="status"[^>]*>📴 Offline · saved copy from [^<]+<\/div><main>/,
    );
    expect(savedGanttDoc("<main>c</main>", Date.now())).toMatch(/^<div role="status"/);
  });
});

describe("newestCachedKey", () => {
  it("names the tab whose chat was saved last, among the keys asked", async () => {
    await saveCachedChat("a", [row("1")], null, 1000);
    await saveCachedChat("b", [row("2")], null, 3000);
    await saveCachedChat("c", [row("3")], null, 2000);
    expect(await newestCachedKey(["a", "b", "c"])).toBe("b");
    expect(await newestCachedKey(["a", "c"])).toBe("c");
    expect(await newestCachedKey(["zzz"])).toBeNull();
  });
});
