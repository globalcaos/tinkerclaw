// FORK 2026-12-05 — the area book (areas.ts): which area each chat belongs to.
import { describe, expect, it } from "vitest";
import {
  AREA_BOOK_CHOICE,
  addArea,
  areaGroups,
  areaById,
  areaLine,
  areaOfSession,
  areaOfTab,
  areaRootKey,
  areaSlug,
  areaStatus,
  assignChat,
  canonSessionKey,
  emptyAreaBook,
  isButlerTicket,
  isRootSession,
  keepNewerStoredBook,
  MAIN_AREA_ID,
  moveArea,
  newerBook,
  ownerReviewIds,
  markRootCleared,
  parseAreaBook,
  rootClearedAt,
  placeArea,
  pruneTabs,
  removeArea,
  renameArea,
  rootAreaOf,
  rootFirst,
  serializeAreaBook,
  setAreaRoot,
  splitAreaLabel,
  switchAreas,
  tabsInArea,
  tryParseAreaBook,
  type AreaBook,
} from "./areas.js";

const T = 1_793_100_000_000;

function book(over: Partial<AreaBook> = {}): AreaBook {
  return {
    v: 1,
    at: T,
    on: true,
    areas: [
      { id: "main", name: "Main", icon: "🏠" },
      { id: "work", name: "Work", icon: "🏭" },
      { id: "family", name: "Family", icon: "👪" },
    ],
    tabs: { "tab-a": "work" },
    chats: { "agent:main:tinker:b": "family" },
    roots: {},
    fixed: [],
    ...over,
  };
}

describe("the names it shares with the page", () => {
  it("keeps one desk-file choice for the book", () => {
    expect(AREA_BOOK_CHOICE).toBe("areas:book");
    expect(MAIN_AREA_ID).toBe("main");
  });
});

describe("parseAreaBook", () => {
  it("gives Main alone, switched off, for no book or a broken one", () => {
    const empty = emptyAreaBook();
    expect(empty).toEqual({
      v: 1,
      at: 0,
      on: false,
      areas: [{ id: "main", name: "Main", icon: "🏠" }],
      tabs: {},
      chats: {},
      roots: {},
      fixed: [],
    });
    for (const raw of [
      undefined,
      null,
      "",
      "   ",
      "{not json",
      "[]",
      "42",
      '"a string"',
      '{"v":2,"on":true}',
      { v: "1" },
      [],
    ]) {
      expect(parseAreaBook(raw)).toEqual(empty);
      expect(tryParseAreaBook(raw)).toBeNull();
    }
  });

  it("round-trips a good book through its string", () => {
    const b = book();
    expect(parseAreaBook(serializeAreaBook(b))).toEqual(b);
    expect(parseAreaBook(b)).toEqual(b);
  });

  it("keeps Main first and frozen, whatever a writer put in its place", () => {
    const b = parseAreaBook({
      v: 1,
      at: T,
      on: true,
      areas: [
        { id: "work", name: "Work", icon: "🏭" },
        { id: "main", name: "Renamed", icon: "🚀" },
      ],
    });
    expect(b.areas).toEqual([
      { id: "main", name: "Main", icon: "🏠" },
      { id: "work", name: "Work", icon: "🏭" },
    ]);
  });

  it("drops broken areas and duplicate ids, and gives an area without an icon the folder", () => {
    const b = parseAreaBook({
      v: 1,
      at: T,
      areas: [
        null,
        "work",
        { id: "", name: "No id" },
        { id: "x", name: "" },
        { id: "work", name: "Work" },
        { id: "work", name: "Work again", icon: "🏭" },
      ],
    });
    expect(b.areas.map((a) => [a.id, a.name, a.icon])).toEqual([
      ["main", "Main", "🏠"],
      ["work", "Work", "📁"],
    ]);
    expect(b.on).toBe(false);
  });

  it("sends a chat whose area is unknown to Main, and keys chats by the canonical session key", () => {
    const b = parseAreaBook({
      v: 1,
      at: T,
      areas: [{ id: "work", name: "Work", icon: "🏭" }],
      tabs: { "tab-a": "work", "tab-b": "gone", "tab-c": 7 },
      chats: { "tinker:x": "work", "agent:main:tinker:y": "gone" },
    });
    expect(b.tabs).toEqual({ "tab-a": "work", "tab-b": "main" });
    expect(b.chats).toEqual({ "agent:main:tinker:x": "work", "agent:main:tinker:y": "main" });
  });

  it("reads a broken or negative stamp as no stamp", () => {
    expect(parseAreaBook({ v: 1, at: -5 }).at).toBe(0);
    expect(parseAreaBook({ v: 1, at: "soon" }).at).toBe(0);
    expect(parseAreaBook({ v: 1, at: Number.NaN }).at).toBe(0);
  });
});

describe("serializeAreaBook", () => {
  it("writes the same string for the same book, whatever order its maps were filled in", () => {
    const a = book({
      tabs: { z: "work", a: "family" },
      chats: { "agent:main:b": "work", "agent:main:a": "main" },
    });
    const b = book({
      tabs: { a: "family", z: "work" },
      chats: { "agent:main:a": "main", "agent:main:b": "work" },
    });
    expect(serializeAreaBook(a)).toBe(serializeAreaBook(b));
    expect(serializeAreaBook(a).startsWith('{"v":1,"at":')).toBe(true);
  });
});

describe("newerBook", () => {
  it("takes the file's book when it is newer", () => {
    const local = book({ at: T });
    const file = book({ at: T + 1, on: false });
    expect(newerBook(local, serializeAreaBook(file))).toEqual(file);
  });

  it("keeps the local book when it is newer or as new, and returns the very same object", () => {
    const local = book({ at: T });
    expect(newerBook(local, serializeAreaBook(book({ at: T - 1 })))).toBe(local);
    expect(newerBook(local, serializeAreaBook(book({ at: T, on: false })))).toBe(local);
  });

  it("never lets a missing or unparsable file book replace a local one", () => {
    const local = emptyAreaBook();
    for (const file of [undefined, null, "", "{", '{"v":9,"at":99999999999999}']) {
      expect(newerBook(local, file)).toBe(local);
    }
  });
});

describe("canonSessionKey", () => {
  it("writes both spellings of one session the agent:main way", () => {
    expect(canonSessionKey("tinker:x")).toBe("agent:main:tinker:x");
    expect(canonSessionKey("agent:main:tinker:x")).toBe("agent:main:tinker:x");
    expect(canonSessionKey("agent:other:tinker:x")).toBe("agent:other:tinker:x");
    expect(canonSessionKey("  tinker:x ")).toBe("agent:main:tinker:x");
    expect(canonSessionKey("")).toBe("");
  });
});

describe("areaOfTab and areaOfSession", () => {
  it("looks at the tab first, then the session, then Main", () => {
    const b = book({
      tabs: { "tab-a": "work" },
      chats: { "agent:main:tinker:a": "family", "agent:main:tinker:b": "family" },
    });
    expect(areaOfTab(b, { id: "tab-a", sessionKey: "tinker:a" })).toBe("work");
    expect(areaOfTab(b, { id: "tab-b", sessionKey: "tinker:b" })).toBe("family");
    expect(areaOfTab(b, { id: "tab-b", sessionKey: "agent:main:tinker:b" })).toBe("family");
    expect(areaOfTab(b, { id: "tab-c", sessionKey: "tinker:c" })).toBe("main");
    expect(areaOfTab(b, { id: "tab-d", sessionKey: null })).toBe("main");
    expect(areaOfSession(b, "tinker:b")).toBe("family");
    expect(areaOfSession(b, "tinker:nope")).toBe("main");
    expect(areaOfSession(b, undefined)).toBe("main");
  });

  it("does not trust an entry whose area is gone", () => {
    const b = { ...book(), tabs: { "tab-a": "gone" }, chats: { "agent:main:tinker:a": "family" } };
    expect(areaOfTab(b, { id: "tab-a", sessionKey: "tinker:a" })).toBe("family");
  });

  it("finds an area by id, Main for an unknown one", () => {
    expect(areaById(book(), "work").name).toBe("Work");
    expect(areaById(book(), "nope").id).toBe("main");
  });
});

describe("assignChat", () => {
  it("writes both maps where it has the key and bumps the stamp", () => {
    const b = assignChat(book(), { tabId: "tab-n", sessionKey: "tinker:n" }, "family", T + 50);
    expect(b.tabs["tab-n"]).toBe("family");
    expect(b.chats["agent:main:tinker:n"]).toBe("family");
    expect(b.at).toBe(T + 50);
  });

  it("writes only the session for a closed chat, and only the tab for a tab without a session", () => {
    const closed = assignChat(book(), { sessionKey: "tinker:n" }, "work", T + 1);
    expect(closed.tabs).toEqual(book().tabs);
    expect(closed.chats["agent:main:tinker:n"]).toBe("work");
    const bare = assignChat(book(), { tabId: "tab-n", sessionKey: null }, "work", T + 1);
    expect(bare.tabs["tab-n"]).toBe("work");
    expect(bare.chats).toEqual(book().chats);
  });

  it("sends an unknown area to Main and leaves the old book alone", () => {
    const old = book();
    const b = assignChat(old, { tabId: "tab-n" }, "gone", T + 1);
    expect(b.tabs["tab-n"]).toBe("main");
    expect(old.tabs["tab-n"]).toBeUndefined();
  });

  it("stays newer than the book it came from on a device whose clock is behind", () => {
    const b = assignChat(book({ at: T }), { tabId: "x" }, "work", T - 60_000);
    expect(b.at).toBe(T + 1);
  });
});

describe("areas: add, rename, remove, move", () => {
  it("makes the id from the name, with a suffix when it is taken", () => {
    expect(areaSlug("Work")).toBe("work");
    expect(areaSlug("  Família & Casa!! ")).toBe("familia-casa");
    expect(areaSlug("🏭")).toBe("area");
    expect(areaSlug("a".repeat(40))).toHaveLength(24);
    const one = addArea(book(), { name: "Work", icon: "🧰" }, T + 1);
    expect(one.id).toBe("work-2");
    const two = addArea(one.book, { name: "Work" }, T + 2);
    expect(two.id).toBe("work-3");
    expect(two.book.areas.at(-1)).toEqual({ id: "work-3", name: "Work", icon: "📁" });
    expect(addArea(book(), { name: "Main" }, T + 1).id).toBe("main-2");
    expect(addArea(book(), { name: "  " }, T + 1).book.areas.at(-1)?.name).toBe("Area");
    expect(two.book.at).toBe(T + 2);
  });

  it("renames name and icon but never the id, and never Main", () => {
    const b = renameArea(book(), "work", { name: "Plant", icon: "⚙️" }, T + 1);
    expect(areaById(b, "work")).toEqual({ id: "work", name: "Plant", icon: "⚙️" });
    expect(renameArea(book(), "work", { name: "  ", icon: "" }, T + 1).areas[1]).toEqual(
      book().areas[1],
    );
    const main = book();
    expect(renameArea(main, "main", { name: "Home" }, T + 1)).toBe(main);
    expect(renameArea(main, "nope", { name: "X" }, T + 1)).toBe(main);
  });

  it("moves a deleted area's chats, open and closed, to Main; Main itself stays", () => {
    const b = removeArea(
      book({
        tabs: { "tab-a": "work", "tab-z": "family" },
        chats: { "agent:main:tinker:a": "work" },
      }),
      "work",
      T + 1,
    );
    expect(b.areas.map((a) => a.id)).toEqual(["main", "family"]);
    expect(b.tabs).toEqual({ "tab-a": "main", "tab-z": "family" });
    expect(b.chats).toEqual({ "agent:main:tinker:a": "main" });
    const old = book();
    expect(removeArea(old, "main", T + 1)).toBe(old);
    expect(removeArea(old, "nope", T + 1)).toBe(old);
  });

  it("moves one step at a time; Main never moves and nothing passes it", () => {
    const right = moveArea(book(), "work", 1, T + 1);
    expect(right.areas.map((a) => a.id)).toEqual(["main", "family", "work"]);
    expect(right.at).toBe(T + 1);
    const old = book();
    expect(moveArea(old, "work", -1, T + 1)).toBe(old);
    expect(moveArea(old, "family", 1, T + 1)).toBe(old);
    expect(moveArea(old, "main", 1, T + 1)).toBe(old);
    expect(moveArea(old, "nope", 1, T + 1)).toBe(old);
  });
});

describe("placeArea (an area tab dropped by a drag)", () => {
  const four = () =>
    book({
      areas: [
        { id: "main", name: "Main", icon: "🏠" },
        { id: "work", name: "Work", icon: "🏭" },
        { id: "family", name: "Family", icon: "👪" },
        { id: "garden", name: "Garden", icon: "🌱" },
      ],
    });
  const ids = (b: AreaBook) => b.areas.map((a) => a.id).join(",");

  it("puts the area right before the one it was dropped on, or last on null", () => {
    const b = placeArea(four(), "garden", "work", T + 5);
    expect(ids(b)).toBe("main,garden,work,family");
    expect(b.at).toBe(T + 5);
    expect(ids(placeArea(four(), "work", null, T + 5))).toBe("main,family,garden,work");
    expect(ids(placeArea(four(), "work", "garden", T + 5))).toBe("main,family,work,garden");
  });

  it("keeps Main first: a drop before Main lands right after it, and Main itself never moves", () => {
    expect(ids(placeArea(four(), "garden", "main", T + 5))).toBe("main,garden,work,family");
    const old = four();
    expect(placeArea(old, "main", null, T + 5)).toBe(old);
    expect(placeArea(old, "main", "garden", T + 5)).toBe(old);
  });

  it("returns the book itself for an unknown id, an unknown target or a drop on its own place", () => {
    const old = four();
    expect(placeArea(old, "nope", "work", T + 5)).toBe(old);
    expect(placeArea(old, "work", "nope", T + 5)).toBe(old);
    expect(placeArea(old, "work", "work", T + 5)).toBe(old);
    // Before its right-hand neighbour is where it already is; so is "last" for the last one.
    expect(placeArea(old, "work", "family", T + 5)).toBe(old);
    expect(placeArea(old, "garden", null, T + 5)).toBe(old);
    // Before Main, for the area right after Main, is its own place too.
    expect(placeArea(old, "work", "main", T + 5)).toBe(old);
  });

  it("moves `at` only on a real change, always past the book's own `at`", () => {
    const old = four();
    expect(placeArea(old, "garden", null, T + 99).at).toBe(T);
    const behind = placeArea(old, "garden", "work", T - 1000);
    expect(behind.at).toBe(T + 1);
    expect(old.areas.map((a) => a.id).join(",")).toBe("main,work,family,garden");
  });
});

describe("switchAreas", () => {
  it("flips the switch as a change, and leaves a book already in that state alone", () => {
    const off = book({ on: false });
    const on = switchAreas(off, true, T + 9);
    expect(on.on).toBe(true);
    expect(on.at).toBe(T + 9);
    expect(switchAreas(on, true, T + 20)).toBe(on);
    expect(switchAreas(emptyAreaBook(), true, T).at).toBe(T);
  });
});

describe("pruneTabs", () => {
  it("drops the entries of tabs that are gone, keeps chats and the stamp", () => {
    const old = book({ tabs: { "tab-a": "work", "tab-gone": "family" } });
    const b = pruneTabs(old, ["tab-a", "tab-main"]);
    expect(b.tabs).toEqual({ "tab-a": "work" });
    expect(b.chats).toBe(old.chats);
    expect(b.at).toBe(old.at);
  });

  it("returns the same book when nothing is gone", () => {
    const old = book();
    expect(pruneTabs(old, new Set(["tab-a"]))).toBe(old);
  });
});

describe("the chats of an area", () => {
  const b = book({ tabs: { t1: "work", t3: "work" }, chats: {} });
  const tabs = [
    { id: "tab-main", sessionKey: "agent:main:main" },
    { id: "t1", sessionKey: "tinker:1" },
    { id: "t2", sessionKey: "tinker:2" },
    { id: "t3", sessionKey: "tinker:3" },
  ];

  it("lists them in tab order", () => {
    expect(tabsInArea(b, tabs, "work").map((t) => t.id)).toEqual(["t1", "t3"]);
    expect(tabsInArea(b, tabs, "main").map((t) => t.id)).toEqual(["tab-main", "t2"]);
    expect(tabsInArea(b, tabs, "family")).toEqual([]);
  });
});

describe("areaGroups", () => {
  it("lists every area in area order, each with its open chats in tab order, an area with none too", () => {
    const b = book({ tabs: { t1: "family", t3: "work" }, chats: {} });
    const tabs = [
      { id: "tab-main", sessionKey: "agent:main:main" },
      { id: "t1", sessionKey: "tinker:1" },
      { id: "t3", sessionKey: "tinker:3" },
      { id: "t2", sessionKey: "tinker:2" },
    ];
    expect(areaGroups(b, tabs).map((g) => [g.id, g.name, g.tabIds])).toEqual([
      ["main", "Main", ["tab-main", "t2"]],
      ["work", "Work", ["t3"]],
      ["family", "Family", ["t1"]],
    ]);
    expect(
      areaGroups(book({ tabs: {}, chats: {} }), [{ id: "t9" }]).map((g) => [g.id, g.tabIds]),
    ).toEqual([
      ["main", ["t9"]],
      ["work", []],
      ["family", []],
    ]);
  });
});

describe("areaStatus and areaLine", () => {
  const tabs = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("counts what waits to be reviewed and what thinks; the chat on screen is never to review", () => {
    const s = areaStatus(tabs, {
      running: new Map([["c", {}]]),
      unread: new Set(["a", "b"]),
      activeTabId: "b",
    });
    expect(s).toEqual({ chats: 3, review: ["a"], thinking: ["c"] });
    expect(areaLine(s)).toEqual({
      parts: [
        { kind: "review", n: 1, words: "to review" },
        { kind: "thinking", n: 1, words: "thinking" },
      ],
      text: "1 to review · 1 thinking",
    });
  });

  it("says how many chats a quiet area holds, and 'empty' for none", () => {
    const quiet = areaStatus(tabs, { running: new Set(), unread: new Set(), activeTabId: "" });
    expect(areaLine(quiet).text).toBe("3 chats");
    const one = areaStatus([{ id: "a" }], {
      running: new Set(),
      unread: new Set(),
      activeTabId: "",
    });
    expect(areaLine(one).text).toBe("1 chat");
    const none = areaStatus([], { running: new Set(), unread: new Set(), activeTabId: "" });
    expect(areaLine(none)).toEqual({
      parts: [{ kind: "empty", n: 0, words: "empty" }],
      text: "empty",
    });
  });

  it("puts two to review in the plural count", () => {
    const s = areaStatus(tabs, {
      running: new Set(),
      unread: new Set(["a", "c"]),
      activeTabId: "b",
    });
    expect(areaLine(s).text).toBe("2 to review");
  });
});

describe("splitAreaLabel", () => {
  it("takes a leading emoji as the icon and the rest as the name", () => {
    expect(splitAreaLabel("🏭 Work")).toEqual({ icon: "🏭", name: "Work" });
    expect(splitAreaLabel("👨‍👩‍👧 Family ")).toEqual({ icon: "👨‍👩‍👧", name: "Family" });
    expect(splitAreaLabel("Work")).toEqual({ icon: "", name: "Work" });
    expect(splitAreaLabel("")).toEqual({ icon: "", name: "" });
  });
});

describe("root chats (§5.8BI)", () => {
  const W = "agent:main:tinker:root-w";

  it("reads an older book with no roots as none, and writes them back in a fixed order", () => {
    const old = JSON.parse(serializeAreaBook(book()));
    delete old.roots;
    expect(parseAreaBook(old).roots).toEqual({});
    expect(parseAreaBook(JSON.stringify(old)).v).toBe(1);
    const b = book({ roots: { work: W, family: "agent:main:tinker:root-f" } });
    expect(parseAreaBook(serializeAreaBook(b))).toEqual(b);
    expect(
      serializeAreaBook(b).endsWith(`"roots":{"family":"agent:main:tinker:root-f","work":"${W}"}}`),
    ).toBe(true);
  });

  it("drops a root of an area the book does not list, a root for Main, and keys the rest canonically", () => {
    const b = parseAreaBook({
      ...book(),
      roots: { gone: "tinker:x", main: "tinker:m", work: "tinker:root-w", family: 7 },
    });
    expect(b.roots).toEqual({ work: W });
  });

  it("keeps one session the root of one area only: the first in the book's order", () => {
    const b = parseAreaBook({ ...book(), roots: { family: W, work: W } });
    expect(b.roots).toEqual({ work: W });
  });

  it("carries the roots through the newer-book rule", () => {
    const local = book({ at: T });
    const file = book({ at: T + 5, roots: { work: W } });
    expect(newerBook(local, serializeAreaBook(file)).roots).toEqual({ work: W });
  });

  it("names the root of an area, Main's being the home chat by rule", () => {
    const b = book({ roots: { work: W } });
    expect(areaRootKey(b, "work")).toBe(W);
    expect(areaRootKey(b, "family")).toBeNull();
    expect(areaRootKey(b, "main")).toBeNull();
    expect(areaRootKey(b, "gone")).toBeNull();
  });

  it("says which area a session is the root of, with any key form", () => {
    const b = book({ roots: { work: W } });
    expect(rootAreaOf(b, "tinker:root-w")).toBe("work");
    expect(rootAreaOf(b, W)).toBe("work");
    expect(rootAreaOf(b, "tinker:other")).toBeNull();
    expect(rootAreaOf(b, "")).toBeNull();
    expect(isRootSession(b, "tinker:root-w")).toBe(true);
    expect(isRootSession(b, "tinker:b")).toBe(false);
    const loose = (a: string, k: string) => a === k || k.endsWith(`:${a}`);
    expect(rootAreaOf(b, "root-w", loose)).toBe("work");
  });

  it("sets a root as a stamped change, never for Main, an unknown area or another area's root", () => {
    const b = book();
    const next = setAreaRoot(b, "work", "tinker:root-w", T + 10);
    expect(next.roots).toEqual({ work: W });
    expect(next.at).toBe(T + 10);
    expect(b.roots).toEqual({});
    expect(setAreaRoot(next, "work", W, T + 20)).toBe(next);
    expect(setAreaRoot(b, "main", W, T + 10)).toBe(b);
    expect(setAreaRoot(b, "gone", W, T + 10)).toBe(b);
    expect(setAreaRoot(b, "work", "  ", T + 10)).toBe(b);
    expect(setAreaRoot(next, "family", W, T + 30)).toBe(next);
    // A clock behind the book still makes the change newer.
    expect(setAreaRoot(b, "family", "tinker:f", T - 99).at).toBe(T + 1);
  });

  it("drops an area's root with the area; the chat goes to Main with the rest", () => {
    const b = book({
      roots: { work: W, family: "agent:main:tinker:root-f" },
      chats: { [W]: "work" },
    });
    const next = removeArea(b, "work", T + 10);
    expect(next.roots).toEqual({ family: "agent:main:tinker:root-f" });
    expect(next.chats[W]).toBe("main");
    expect(b.roots.work).toBe(W);
  });

  it("puts the root first in a list of an area's chats and keeps the rest in order", () => {
    const list = [{ id: "a" }, { id: "b" }, { id: "r" }, { id: "c" }];
    expect(rootFirst(list, "r").map((t) => t.id)).toEqual(["r", "a", "b", "c"]);
    expect(rootFirst(list, "x").map((t) => t.id)).toEqual(["a", "b", "r", "c"]);
    expect(rootFirst(list, null)).not.toBe(list);
  });
});

// FORK 2026-12-06 (§5.8BI): with the switch on, an area that has a root is read by its butler; a ticket's unread answer
// is the butler's to read, so the owner's counts (area tab, window title, phone header dot) leave it out.
describe("butler tickets and the owner's review set", () => {
  const ROOT = "agent:main:tinker:root-a";
  const b = (over: Partial<AreaBook> = {}): AreaBook =>
    book({
      areas: [
        { id: "main", name: "Main", icon: "🏠" },
        { id: "area-a", name: "Area A", icon: "📁" },
        { id: "area-b", name: "Area B", icon: "📁" },
      ],
      tabs: { "t-root": "area-a", "t-ticket": "area-a", "t-b": "area-b", "t-main2": "main" },
      chats: { "agent:main:tinker:filed": "area-a", "agent:main:tinker:x": "area-a" },
      roots: { "area-a": ROOT },
      ...over,
    });
  const tab = {
    root: { id: "t-root", sessionKey: ROOT },
    ticket: { id: "t-ticket", sessionKey: "agent:main:tinker:chat-1" },
    home: { id: "tab-main", sessionKey: "agent:main:main" },
    main2: { id: "t-main2", sessionKey: "agent:main:tinker:chat-2" },
    inB: { id: "t-b", sessionKey: "agent:main:tinker:chat-3" },
    filed: { id: "t-filed", sessionKey: "agent:main:tinker:filed" },
    short: { id: "t-short", sessionKey: "tinker:x" },
  };
  const all = Object.values(tab);
  const allIds = all.map((t) => t.id);

  it("1. the root's own unread answer waits for the owner", () => {
    expect(isButlerTicket(b(), tab.root)).toBe(false);
  });
  it("2. a ticket of an area with a root does not", () => {
    expect(isButlerTicket(b(), tab.ticket)).toBe(true);
  });
  it("3-4. Main has no root: the home chat and every other Main chat count", () => {
    expect(isButlerTicket(b(), tab.home)).toBe(false);
    expect(isButlerTicket(b(), tab.main2)).toBe(false);
  });
  it("5. an area with no root yet: every chat counts", () => {
    expect(isButlerTicket(b(), tab.inB)).toBe(false);
  });
  it("6. the switch off: nothing is a ticket", () => {
    expect(isButlerTicket(b({ on: false }), tab.ticket)).toBe(false);
  });
  it("7. a ticket filed by its session entry only (no tab entry)", () => {
    expect(isButlerTicket(b(), tab.filed)).toBe(true);
  });
  it("8. a ticket whose key is the short form of the book's", () => {
    expect(isButlerTicket(b(), tab.short)).toBe(true);
    // and a root open under the short form is still the root
    expect(isButlerTicket(b(), { id: "t-root2", sessionKey: "tinker:root-a" })).toBe(false);
  });

  it("never treats a root of another area as a ticket, and takes the page's key rule", () => {
    const two = b({ roots: { "area-a": ROOT, "area-b": "agent:main:tinker:chat-3" } });
    // chat-3 sits in area B and is B's root; filed in A by its tab, it is still a root, not A's ticket
    expect(isButlerTicket(two, { id: "t-ticket", sessionKey: "agent:main:tinker:chat-3" })).toBe(
      false,
    );
    const loose = (a: string, k: string) => a === k || k.endsWith(`:${a}`) || a.endsWith(`:${k}`);
    expect(isButlerTicket(b(), { id: "t-root", sessionKey: "root-a" }, loose)).toBe(false);
  });

  it("keeps only the unread chats that wait for the owner, in the order given", () => {
    const unread = [
      "t-short",
      "t-b",
      "t-root",
      "t-ticket",
      "tab-main",
      "t-filed",
      "t-main2",
      "gone",
    ];
    expect(ownerReviewIds(b(), all, unread)).toEqual([
      "t-b",
      "t-root",
      "tab-main",
      "t-main2",
      "gone",
    ]);
    expect(ownerReviewIds(b({ on: false }), all, unread)).toEqual(unread);
    expect(ownerReviewIds(b({ roots: {} }), all, allIds)).toEqual(allIds);
  });

  it("fed to areaStatus, the area tab says 1 to review: the root's answer, not its tickets'", () => {
    const bk = b();
    const review = new Set(ownerReviewIds(bk, all, allIds));
    const s = areaStatus(tabsInArea(bk, all, "area-a"), {
      running: new Set(),
      unread: review,
      activeTabId: "",
    });
    expect(s.review).toEqual(["t-root"]);
    expect(s.chats).toBe(4);
    expect(areaLine(s).text).toBe("1 to review");
  });
});

describe("permanent areas (FORK 2026-12-17)", () => {
  // `family` is permanent in a book that stored it last.
  const kept = () => parseAreaBook(serializeAreaBook(book({ fixed: ["family"] })));
  const ids = (b: AreaBook) => b.areas.map((a) => a.id);

  it("puts a permanent area right after Main and keeps the list through a write", () => {
    expect(ids(kept())).toEqual(["main", "family", "work"]);
    expect(kept().fixed).toEqual(["family"]);
    expect(
      parseAreaBook(serializeAreaBook(book({ fixed: ["main", "gone", "work", "work"] }))).fixed,
    ).toEqual(["work"]);
  });

  it("is never deleted, renamed or moved, and nothing goes before it", () => {
    const b = kept();
    expect(removeArea(b, "family", T + 1)).toBe(b);
    expect(renameArea(b, "family", { name: "Home" }, T + 1)).toBe(b);
    expect(moveArea(b, "family", 1, T + 1)).toBe(b);
    expect(moveArea(b, "work", -1, T + 1)).toBe(b);
    expect(placeArea(b, "family", null, T + 1)).toBe(b);
    expect(placeArea(b, "work", "family", T + 1)).toBe(b);
  });

  it("leaves the other areas as they were", () => {
    expect(ids(removeArea(kept(), "work", T + 1))).toEqual(["main", "family"]);
  });
});

describe("mega-chat clear stamps (2026-12-17)", () => {
  const base = () =>
    parseAreaBook(
      JSON.stringify({
        v: 1,
        at: 10,
        on: true,
        areas: [
          { id: "main", name: "Main", icon: "🏠" },
          { id: "w", name: "W", icon: "📁" },
        ],
        tabs: {},
        chats: {},
        roots: { w: "agent:main:tinker:root1" },
      }),
    );

  it("a book that never saw a clear serializes as before, with no cleared field", () => {
    expect(serializeAreaBook(base())).not.toContain("cleared");
  });

  it("stamps a root, survives a round trip, and replaces the click stamp with the gateway's", () => {
    const b1 = markRootCleared(base(), "tinker:root1", 500, 1000);
    expect(b1.at).toBeGreaterThan(10);
    expect(rootClearedAt(b1, "agent:main:tinker:root1")).toBe(500);
    const b2 = markRootCleared(b1, "agent:main:tinker:root1", 480, 1001);
    expect(rootClearedAt(parseAreaBook(serializeAreaBook(b2)), "tinker:root1")).toBe(480);
    expect(markRootCleared(b2, "agent:main:tinker:root1", 480, 1002)).toBe(b2);
  });

  it("ignores a session that is no root, and drops stamps of keys that are no longer roots", () => {
    expect(markRootCleared(base(), "agent:main:tinker:other", 500, 1000)).toEqual(base());
    const raw = JSON.parse(serializeAreaBook(markRootCleared(base(), "tinker:root1", 500, 1000)));
    raw.roots = { w: "agent:main:tinker:root2" };
    expect(rootClearedAt(parseAreaBook(JSON.stringify(raw)), "tinker:root1")).toBeNull();
  });
});

// FORK 2026-12-19 (Zen: with the area tabs on, the strip filled for seconds with chats she had closed) — a window that
// hydrated an older desk file put an older or empty book in the shared store, and the page took it as "area tabs off".
describe("keepNewerStoredBook: an older or missing stored book never switches a page's areas off", () => {
  // Her desk in shape: 20 areas, 36 chats filed in them (37 tabs with Main).
  const desk = (): AreaBook => {
    let book = switchAreas(emptyAreaBook(), true, 1_000);
    for (let i = 1; i < 20; i++) {
      book = addArea(book, { name: `Area ${i}`, icon: "📁" }, 1_000 + i).book;
    }
    const ids = book.areas.map((a) => a.id).filter((id) => id !== MAIN_AREA_ID);
    for (let i = 0; i < 36; i++) {
      book = assignChat(
        book,
        { tabId: `tab-open-${i}`, sessionKey: `tinker:o${i}` },
        ids[i % ids.length],
        2_000 + i,
      );
    }
    return book;
  };

  it("keeps the page's book over an empty store, an older book and a broken one, and says to write it back", () => {
    const held = desk();
    expect(held.areas).toHaveLength(20);
    expect(Object.keys(held.tabs)).toHaveLength(36);
    const olderOff = serializeAreaBook({ ...held, at: held.at - 1, on: false });
    for (const raw of ["", olderOff, "{not json", serializeAreaBook(emptyAreaBook())]) {
      const next = keepNewerStoredBook(held, raw);
      expect(next.book).toBe(held);
      expect(next.book.on).toBe(true);
      expect(next.stale).toBe(true);
    }
  });

  it("takes a stored book at least as new, including the owner switching the area tabs off", () => {
    const held = desk();
    const off = switchAreas(held, false, held.at + 5);
    const next = keepNewerStoredBook(held, serializeAreaBook(off));
    expect(next).toEqual({ book: off, stale: false });
    expect(keepNewerStoredBook(held, serializeAreaBook(held)).stale).toBe(false);
  });

  it("a page with no book yet takes whatever is stored, and an empty store is the empty book", () => {
    const fresh = emptyAreaBook();
    const book = desk();
    expect(keepNewerStoredBook(fresh, serializeAreaBook(book))).toEqual({ book, stale: false });
    expect(keepNewerStoredBook(fresh, "")).toEqual({ book: emptyAreaBook(), stale: false });
  });
});
