// node --test scripts/phone-door/phone-badge.test.mjs
// The icon's number follows tab-attention.ts: unread ⇔ the last final (endedAt, or the page's own `f`) is after
// the seen stamp; a chat never seen is not unread; one chat open in two tabs counts once.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { awayLine, keyMatches, unreadTabs } from "./phone-badge.mjs";

const state = (tabs, seen) => ({ tabs, choices: { "tab:seen": JSON.stringify(seen) } });

describe("unreadTabs", () => {
  it("counts a chat whose turn ended after it was last seen", () => {
    const s = state(
      [
        { sessionKey: "agent:main:a", title: "A" },
        { sessionKey: "agent:main:b", title: "B" },
      ],
      { "agent:main:a": { s: 100 }, "agent:main:b": { s: 300 } },
    );
    const ended = { "agent:main:a": 200, "agent:main:b": 250 };
    assert.deepEqual(
      unreadTabs(s, (k) => ended[k]),
      [{ key: "agent:main:a", title: "A" }],
    );
  });

  it("uses the page's own final when it is newer (a reflection answering in the chat)", () => {
    const s = state([{ sessionKey: "k", title: "K" }], { k: { s: 100, f: 150 } });
    assert.equal(unreadTabs(s, () => 90).length, 1);
    assert.equal(unreadTabs(s, () => undefined).length, 1);
  });

  it("is quiet for a chat never seen, a tab with no session, a repeated session and broken state", () => {
    const s = state(
      [
        { sessionKey: "new", title: "N" },
        { title: "no session" },
        { sessionKey: "x", title: "X1" },
        { sessionKey: "x", title: "X2" },
      ],
      { x: { s: 1 } },
    );
    assert.deepEqual(
      unreadTabs(s, () => 5),
      [{ key: "x", title: "X1" }],
    );
    assert.deepEqual(
      unreadTabs({ tabs: "nope", choices: { "tab:seen": "{bad" } }, () => 5),
      [],
    );
    assert.deepEqual(
      unreadTabs(null, () => 5),
      [],
    );
  });

  it("matches session keys the way the page does", () => {
    assert.ok(keyMatches("agent:main:main", "main"));
    assert.ok(keyMatches("main", "agent:main:main"));
    assert.ok(!keyMatches("agent:main:tinker:ab", "agent:main:tinker:abc"));
  });
});

// 2026-11-12: the buzz and the spoken line at the END of a turn, for a prompt sent from the phone.
const { answersDue, spokenLine } = await import("./phone-badge.mjs");
{
  const now = 1_000_000;
  const rows = [
    { key: "agent:main:tinker:aaa", status: "done", endedAt: now - 2_000, startedAt: now - 90_000 },
    {
      key: "agent:main:tinker:bbb",
      status: "running",
      run: { live: true },
      endedAt: now - 500_000,
    },
    { key: "agent:main:tinker:ccc", status: "done", endedAt: now - 300_000 },
    { key: "agent:main:tinker:ddd", status: "done", endedAt: now - 1_000 },
  ];
  const due = answersDue(
    [
      { tail: "aaa", lastSeen: now - 60_000 }, // locked a minute ago, the turn ended 2 s ago
      { tail: "bbb", lastSeen: now - 60_000 }, // still running
      { tail: "ccc", lastSeen: now - 60_000 }, // its last end is from before the prompt
      { tail: "ddd", lastSeen: now - 3_000 }, // ended 1 s ago and the page was alive 3 s ago
      { tail: "zzz", lastSeen: now - 60_000 }, // no such chat
      { tail: "aaa2", lastSeen: 0 }, // a consumed marker
    ],
    rows,
    now,
  );
  assert.deepEqual(
    due.map((d) => [d.tail, d.away]),
    [
      ["aaa", true],
      ["ddd", false],
    ],
  );
  assert.equal(due[0].key, "agent:main:tinker:aaa");
  assert.equal(due[0].startedAt, now - 90_000);

  assert.equal(
    spokenLine("**Jarvis:** *The reader is on the phone.*\n\nBody text."),
    "The reader is on the phone.",
  );
  assert.equal(spokenLine("Intro\n\n**Jarvis:** *Two jokes, one line.*\n"), "Two jokes, one line.");
  assert.equal(spokenLine("**Jarvis:** not italic, so not spoken"), "");
  assert.equal(spokenLine("No line here."), "");

  console.log("turn-end answer: ok");
}

describe("awayLine (2026-12-01)", () => {
  const rows = [
    { id: "1000.wav", session: "agent:main:tinker:a" },
    { id: "2000.wav", session: "agent:main:tinker:a" },
    { id: "2500.wav", session: "agent:main:tinker:b" },
    { id: "3000.wav", session: "agent:main:tinker:a" },
  ];
  it("picks the newest line of that chat made during the turn", () => {
    assert.equal(awayLine(rows, new Set(), "a", 1500)?.id, "3000.wav");
  });
  it("skips heard lines, other chats and lines from before the turn", () => {
    assert.equal(awayLine(rows, new Set(["3000.wav"]), "a", 1500)?.id, "2000.wav");
    assert.equal(awayLine(rows, new Set(["3000.wav", "2000.wav"]), "a", 1500), null);
    assert.equal(awayLine(rows, new Set(), "c", 0), null);
  });
});

// 2026-12-06 (tinker-ui.md §5.8BI): with the area switch on, a chat of an area that has a root (its butler) is a
// TICKET; the butler reads its answer, so the icon's number leaves it out. The same vectors as tinker-ui areas.test.ts.
describe("unreadTabs and the butler tickets (2026-12-06)", () => {
  const ROOT = "agent:main:tinker:root-a";
  const TABS = [
    { id: "t-root", sessionKey: ROOT, title: "Root A" }, // 1
    { id: "t-ticket", sessionKey: "agent:main:tinker:chat-1", title: "Chat 1" }, // 2
    { id: "tab-main", sessionKey: "agent:main:main", title: "Home" }, // 3
    { id: "t-main2", sessionKey: "agent:main:tinker:chat-2", title: "Chat 2" }, // 4
    { id: "t-b", sessionKey: "agent:main:tinker:chat-3", title: "Chat 3" }, // 5
    { id: "t-filed", sessionKey: "agent:main:tinker:filed", title: "Chat 4" }, // 7
    { id: "t-short", sessionKey: "tinker:x", title: "Chat 5" }, // 8
  ];
  const bookOf = (over = {}) => ({
    v: 1,
    at: 1,
    on: true,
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
  // every chat seen at 100 and answered at 200: all unread
  const withBook = (book, tabs = TABS) => ({
    tabs,
    choices: {
      "tab:seen": JSON.stringify(Object.fromEntries(tabs.map((t) => [t.sessionKey, { s: 100 }]))),
      ...(book === undefined
        ? {}
        : { "areas:book": typeof book === "string" ? book : JSON.stringify(book) }),
    },
  });
  const titles = (state) => unreadTabs(state, () => 200).map((u) => u.title);
  const ALL = TABS.map((t) => t.title);

  it("counts the root, Main and a rootless area; leaves out the tickets, by tab, by session or short key (1-5, 7, 8)", () => {
    assert.deepEqual(titles(withBook(bookOf())), ["Root A", "Home", "Chat 2", "Chat 3"]);
  });

  it("6. the switch off: every chat counts", () => {
    assert.deepEqual(titles(withBook(bookOf({ on: false }))), ALL);
  });

  it("fails open: no book, a corrupt book, a book with no areas list", () => {
    assert.deepEqual(titles(withBook(undefined)), ALL);
    assert.deepEqual(titles(withBook("{not json")), ALL);
    assert.deepEqual(titles(withBook({ on: true, areas: "nope" })), ALL);
  });

  it("a root open under the short key is still the root", () => {
    const tabs = [{ id: "t-root", sessionKey: "tinker:root-a", title: "Root A" }];
    assert.deepEqual(titles(withBook(bookOf(), tabs)), ["Root A"]);
  });

  it("Main never has a root; a key named root of two areas is the first one's", () => {
    const main = bookOf({ roots: { main: "agent:main:main" } });
    assert.deepEqual(titles(withBook(main)), ALL);
    const twice = bookOf({ roots: { "area-a": ROOT, "area-b": ROOT } });
    // area B has no root of its own, so its chat counts; area A's tickets still do not
    assert.deepEqual(titles(withBook(twice)), ["Root A", "Home", "Chat 2", "Chat 3"]);
  });

  it("never drops the root of another area filed in a rooted one", () => {
    const two = bookOf({ roots: { "area-a": ROOT, "area-b": "agent:main:tinker:chat-1" } });
    assert.deepEqual(titles(withBook(two)), ["Root A", "Chat 1", "Home", "Chat 2"]);
  });
});
