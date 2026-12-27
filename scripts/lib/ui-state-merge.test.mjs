// The desk file's write rules (ui-state-merge.mjs), on a desk shaped like the one where closed tabs flashed back
// (2026-12-19): 20 areas, 37 open tabs, more than 50 tombstones. Run: node --test scripts/lib/ui-state-merge.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AREA_BOOK_CHOICE,
  mergeUiStatePost,
  sanitize,
  uiStatePostError,
} from "./ui-state-merge.mjs";

const T0 = 1_797_000_000_000;

function desk() {
  const areas = [{ id: "main", name: "Main", icon: "🏠" }];
  for (let i = 1; i < 20; i++) areas.push({ id: `area-${i}`, name: `Area ${i}`, icon: "📁" });
  const open = [{ id: "tab-main", sessionKey: "agent:main:main", title: "🏠 Main" }];
  const bookTabs = {};
  for (let i = 0; i < 36; i++) {
    const id = `tab-open-${i}`;
    open.push({ id, sessionKey: `agent:main:tinker:open${i}`, title: `chat ${i}` });
    bookTabs[id] = areas[1 + (i % 19)].id;
  }
  const closedTabs = {};
  for (let i = 0; i < 55; i++) closedTabs[`tab-closed-${i}`] = T0 + i;
  const book = { v: 1, at: T0 + 1000, on: true, areas, tabs: bookTabs, chats: {}, roots: {} };
  return { open, closedTabs, book };
}

function stored(d, extra = {}) {
  return sanitize({
    collapsed: {},
    flags: {},
    choices: { [AREA_BOOK_CHOICE]: JSON.stringify(d.book) },
    tabs: d.open,
    closedTabs: d.closedTabs,
    ...extra,
  });
}

test("a POST without tabs keeps the file's list (the key the plugin dropped)", () => {
  const d = desk();
  const { snapshot } = mergeUiStatePost(stored(d), {
    collapsed: {},
    flags: {},
    choices: { [AREA_BOOK_CHOICE]: JSON.stringify(d.book) },
    closedTabs: d.closedTabs,
  });
  assert.equal(snapshot.tabs.length, 37);
  assert.deepEqual(
    snapshot.tabs.map((t) => t.id),
    d.open.map((t) => t.id),
  );
});

test("a stale page cannot drop tombstones or write a closed tab back", () => {
  const d = desk();
  // Another page closed five more tabs; the file has their tombstones.
  const closedNow = { ...d.closedTabs };
  for (let i = 0; i < 5; i++) closedNow[`tab-open-${i}`] = T0 + 5000 + i;
  const file = stored(d, {
    closedTabs: closedNow,
    tabs: d.open.slice(0, 1).concat(d.open.slice(6)),
  });
  // The stale page still holds all 37 tabs and only the 55 old tombstones.
  const { snapshot } = mergeUiStatePost(file, {
    collapsed: {},
    flags: {},
    choices: { [AREA_BOOK_CHOICE]: JSON.stringify(d.book) },
    tabs: d.open,
    closedTabs: d.closedTabs,
  });
  assert.equal(Object.keys(snapshot.closedTabs).length, 60);
  const ids = snapshot.tabs.map((t) => t.id);
  for (let i = 0; i < 5; i++) assert.ok(!ids.includes(`tab-open-${i}`), `tab-open-${i} came back`);
  assert.ok(ids.includes("tab-main"));
  assert.equal(ids.length, 32);
});

test("an older book, or none, never replaces the newer one", () => {
  const d = desk();
  const older = { ...d.book, at: d.book.at - 1, on: false };
  const a = mergeUiStatePost(stored(d), {
    choices: { [AREA_BOOK_CHOICE]: JSON.stringify(older) },
  }).snapshot;
  assert.equal(JSON.parse(a.choices[AREA_BOOK_CHOICE]).on, true);
  assert.equal(JSON.parse(a.choices[AREA_BOOK_CHOICE]).areas.length, 20);
  const b = mergeUiStatePost(stored(d), { choices: {} }).snapshot;
  assert.equal(JSON.parse(b.choices[AREA_BOOK_CHOICE]).at, d.book.at);
  // A newer book, even one that switches the area tabs off, is taken: that is the owner's own switch.
  const newer = { ...d.book, at: d.book.at + 1, on: false };
  const c = mergeUiStatePost(stored(d), {
    choices: { [AREA_BOOK_CHOICE]: JSON.stringify(newer) },
  }).snapshot;
  assert.equal(JSON.parse(c.choices[AREA_BOOK_CHOICE]).on, false);
});

test("a body that is not a snapshot is refused", () => {
  assert.equal(uiStatePostError([]), "Snapshot must be an object");
  assert.equal(uiStatePostError({ choices: [] }), "choices must be an object");
  assert.equal(uiStatePostError({ tabs: {} }), "tabs must be an array");
  assert.equal(uiStatePostError({ tabs: [] }), null);
});

// 2026-12-22 19:55 (butler): two tickets a butler opened at 18:59 were filed in TinkerClaw at 19:02, then fell back to
// Main by 19:48. A page whose book predated the filing made a change, so its older book carried the newer stamp.
test("a page that never knew a ticket cannot wipe its area, and every page adopts the kept entry", () => {
  const d = desk();
  const filed = { ...d.book, at: T0 + 2000, chats: { "agent:main:tinker:ticket1": "area-5" } };
  const file = stored(d, { choices: { [AREA_BOOK_CHOICE]: JSON.stringify(filed) } });
  // The older page: its book from before the filing, with a change of its own stamped later (a new area).
  const older = {
    ...d.book,
    at: T0 + 3000,
    areas: [...d.book.areas, { id: "new-area", name: "New", icon: "📁" }],
  };
  const { snapshot, keptChats } = mergeUiStatePost(file, {
    choices: { [AREA_BOOK_CHOICE]: JSON.stringify(older) },
  });
  const book = JSON.parse(snapshot.choices[AREA_BOOK_CHOICE]);
  assert.equal(book.chats["agent:main:tinker:ticket1"], "area-5");
  assert.ok(
    book.areas.some((a) => a.id === "new-area"),
    "the older page's own change stays",
  );
  assert.deepEqual(keptChats.keys, ["agent:main:tinker:ticket1"]);
  assert.ok(book.at > T0 + 3000, "newer than both, so open pages adopt it");
});

test("his own move of a chat, to Main included, is never undone", () => {
  const d = desk();
  const filed = { ...d.book, at: T0 + 2000, chats: { "agent:main:tinker:ticket1": "area-5" } };
  const file = stored(d, { choices: { [AREA_BOOK_CHOICE]: JSON.stringify(filed) } });
  for (const to of ["main", "area-7"]) {
    const moved = { ...filed, at: T0 + 3000, chats: { "agent:main:tinker:ticket1": to } };
    const { snapshot, keptChats } = mergeUiStatePost(file, {
      choices: { [AREA_BOOK_CHOICE]: JSON.stringify(moved) },
    });
    assert.equal(
      JSON.parse(snapshot.choices[AREA_BOOK_CHOICE]).chats["agent:main:tinker:ticket1"],
      to,
    );
    assert.equal(keptChats, null);
  }
});

test("an entry whose area the posted book removed is not brought back", () => {
  const d = desk();
  const filed = { ...d.book, at: T0 + 2000, chats: { "agent:main:tinker:ticket1": "area-5" } };
  const file = stored(d, { choices: { [AREA_BOOK_CHOICE]: JSON.stringify(filed) } });
  const removed = {
    ...d.book,
    at: T0 + 3000,
    areas: d.book.areas.filter((a) => a.id !== "area-5"),
    chats: {},
  };
  const { snapshot, keptChats } = mergeUiStatePost(file, {
    choices: { [AREA_BOOK_CHOICE]: JSON.stringify(removed) },
  });
  assert.equal(
    JSON.parse(snapshot.choices[AREA_BOOK_CHOICE]).chats["agent:main:tinker:ticket1"],
    undefined,
  );
  assert.equal(keptChats, null);
});
