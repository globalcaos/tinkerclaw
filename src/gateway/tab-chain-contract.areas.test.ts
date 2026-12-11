import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkTabContract,
  isTicketOf,
  loadAreaView,
  loadChains,
  resolveAreaView,
  rootAreaOf,
} from "./tab-chain-contract.js";

// The shared vectors of "root and ticket: one definition" (the mega-chat plugin's butler-contract test uses the same ones).
const deskTabs = [
  { id: "t-root", sessionKey: "agent:main:tinker:root1", title: "Garden" },
  { id: "t-a", sessionKey: "tinker:tka", title: "Beds" },
  { id: "t-b", sessionKey: "agent:main:tinker:tkb", title: "Tools" },
  { id: "t-oth", sessionKey: "agent:main:tinker:oth", title: "Engine" },
  { id: "tab-main", sessionKey: "agent:main:main", title: "Home" },
  { id: "t-loose", sessionKey: "agent:main:tinker:loose", title: "Loose" },
  { id: "t-groot", sessionKey: "agent:main:tinker:groot", title: "Garage" },
];
const book = {
  v: 1,
  at: 1,
  on: true,
  areas: [
    { id: "main", name: "Main", icon: "H" },
    { id: "garden", name: "Garden", icon: "G" },
    { id: "garage", name: "Garage", icon: "W" },
  ],
  tabs: { "t-root": "garden", "t-a": "garden", "t-oth": "garage", "t-groot": "garage" },
  chats: {
    "agent:main:tinker:root1": "garden",
    "agent:main:tinker:tkb": "garden",
    "agent:main:tinker:asleep": "garden",
    "agent:main:tinker:oth": "garage",
    "agent:main:tinker:groot": "garage",
    "agent:main:tinker:gasleep": "garage",
  },
  roots: {
    garden: "agent:main:tinker:root1",
    garage: "tinker:groot",
    ghost: "agent:main:tinker:ghostroot",
  },
};
const requests = [
  {
    id: "aaaaaaaaaaaa",
    op: "ticket",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "agent:main:tinker:new1",
    title: "New",
  },
  {
    id: "bbbbbbbbbbbb",
    op: "ticket",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "agent:main:tinker:gasleep",
  },
  {
    id: "cccccccccccc",
    op: "ticket",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "agent:main:tinker:loose",
  },
  {
    id: "dddddddddddd",
    op: "ticket",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "agent:main:main",
  },
  {
    id: "eeeeeeeeeeee",
    op: "ticket",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "tinker:groot",
  },
  {
    id: "ffffffffffff",
    op: "ticket",
    masterKey: "agent:main:tinker:ghostroot",
    slaveKey: "agent:main:tinker:new2",
  },
  {
    id: "111111111111",
    op: "link",
    masterKey: "agent:main:tinker:root1",
    slaveKey: "agent:main:tinker:new3",
  },
];

const K = (s: string) => `agent:main:tinker:${s}`;
const HOME_CHAT = "agent:main:main";

const ALLOWED: Array<[string, string]> = [
  [K("root1"), K("tka")],
  [K("root1"), "tinker:tka"],
  [K("root1"), K("tkb")],
  [K("root1"), K("asleep")],
  [K("root1"), K("new1")],
  ["tinker:groot", K("oth")],
  [K("groot"), K("gasleep")],
];
const REFUSED: Array<[string, string]> = [
  [K("root1"), K("oth")],
  [K("root1"), K("gasleep")],
  [K("root1"), K("loose")],
  [K("root1"), HOME_CHAT],
  [K("root1"), K("groot")],
  [K("tka"), K("tkb")],
  [K("tka"), K("groot")],
  [K("ghostroot"), K("new2")],
  [K("root1"), K("new3")],
];

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

type DeskOpts = { bookChoice?: string; requests?: unknown | null; chains?: unknown[] };

/** A desk file (and its chain-requests.json, unless `requests` is null) in a fresh temp folder. */
function writeDesk(opts: DeskOpts = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tab-areas-"));
  dirs.push(dir);
  const choices: Record<string, string> = {
    "areas:book": opts.bookChoice ?? JSON.stringify(book),
  };
  if (opts.chains) {
    choices["loop:chains"] = JSON.stringify(opts.chains);
  }
  const desk = path.join(dir, "tinker-ui-state.json");
  fs.writeFileSync(desk, JSON.stringify({ tabs: deskTabs, choices }));
  if (opts.requests !== null) {
    const body = opts.requests === undefined ? { requests } : opts.requests;
    fs.writeFileSync(
      path.join(dir, "chain-requests.json"),
      typeof body === "string" ? body : JSON.stringify(body),
    );
  }
  return desk;
}

function verdict(desk: string, from: string, to: string) {
  return checkTabContract({
    fromKey: from,
    toKey: to,
    chains: loadChains(desk),
    areas: loadAreaView(desk),
  });
}

const bothWays = (pairs: Array<[string, string]>) =>
  pairs.flatMap(([a, b]) => [
    [a, b],
    [b, a],
  ]);

describe("tab contract: an area's root chat and its own tickets", () => {
  const desk = writeDesk();

  it("finds each area's root; a root an unlisted area names counts for nothing", () => {
    const view = loadAreaView(desk);
    expect(view).not.toBeNull();
    expect(rootAreaOf(view!, K("root1"))).toBe("garden");
    expect(rootAreaOf(view!, "tinker:root1")).toBe("garden");
    expect(rootAreaOf(view!, K("groot"))).toBe("garage");
    expect(rootAreaOf(view!, K("ghostroot"))).toBeNull();
    expect(rootAreaOf(view!, HOME_CHAT)).toBeNull();
  });

  it("files exactly root1's four tickets and groot's two", () => {
    const view = loadAreaView(desk);
    const candidates = [
      "tka",
      "tkb",
      "asleep",
      "new1",
      "oth",
      "gasleep",
      "loose",
      "groot",
      "root1",
      "new2",
      "new3",
      "ghostroot",
    ].map(K);
    candidates.push(HOME_CHAT);
    expect(candidates.filter((k) => isTicketOf(view, k, K("root1")))).toEqual(
      ["tka", "tkb", "asleep", "new1"].map(K),
    );
    expect(candidates.filter((k) => isTicketOf(view, k, "tinker:groot"))).toEqual(
      ["oth", "gasleep"].map(K),
    );
  });

  it.each(bothWays(ALLOWED))("lets %s talk into %s", (from, to) => {
    expect(verdict(desk, from, to)).toEqual({ ok: true });
  });

  it.each(bothWays(REFUSED))("refuses %s into %s", (from, to) => {
    expect(verdict(desk, from, to).ok).toBe(false);
  });

  it("refuses a request whose chat the book files in another area", () => {
    // Request bbbb names gasleep, which the book files in the garage.
    expect(verdict(desk, K("root1"), K("gasleep")).ok).toBe(false);
  });

  it("refuses a request naming an open chat the book does not file", () => {
    // Request cccc names loose, open in a tab and in no area.
    expect(verdict(desk, K("root1"), K("loose")).ok).toBe(false);
  });

  it("refuses the home chat, even when a request names it", () => {
    expect(verdict(desk, K("root1"), HOME_CHAT).ok).toBe(false);
    expect(verdict(desk, HOME_CHAT, K("root1")).ok).toBe(false);
  });

  it("refuses the home chat with its tab closed too, when a request names it", () => {
    const state = {
      tabs: deskTabs.filter((t) => t.sessionKey !== HOME_CHAT),
      choices: { "areas:book": JSON.stringify(book) },
    };
    const reqs = {
      requests: [{ id: "h", op: "ticket", masterKey: K("root1"), slaveKey: HOME_CHAT }],
    };
    const view = resolveAreaView(state, reqs);
    expect(isTicketOf(view, HOME_CHAT, K("root1"))).toBe(false);
  });

  it("drops a ticket request older than a day; one with no time, or a fresh one, still counts", () => {
    const state = { tabs: deskTabs, choices: { "areas:book": JSON.stringify(book) } };
    const now = Date.parse("2026-12-05T12:00:00Z");
    const req = (slave: string, at?: string | number) => ({
      id: slave,
      op: "ticket",
      masterKey: K("root1"),
      slaveKey: K(slave),
      ...(at === undefined ? {} : { at }),
    });
    const view = resolveAreaView(
      state,
      {
        requests: [
          req("old", "2026-12-04T11:59:00Z"),
          req("oldn", now - 25 * 3_600_000),
          req("fresh", "2026-12-05T11:00:00Z"),
          req("untimed"),
        ],
      },
      now,
    );
    expect(isTicketOf(view, K("old"), K("root1"))).toBe(false);
    expect(isTicketOf(view, K("oldn"), K("root1"))).toBe(false);
    expect(isTicketOf(view, K("fresh"), K("root1"))).toBe(true);
    expect(isTicketOf(view, K("untimed"), K("root1"))).toBe(true);
  });

  it("tells a root the fix when the target is not its ticket", () => {
    const v = verdict(desk, K("root1"), K("oth"));
    expect(v.ok).toBe(false);
    const reason = v.ok ? "" : v.reason;
    expect(reason).toContain("Move the chat into that area on the page");
    expect(reason).toContain("scripts/openclaw-ticket.mjs");
  });

  it("keeps the chain rule's refusal text for a sender that is no root", () => {
    const v = verdict(desk, K("tka"), K("tkb"));
    const plain = checkTabContract({ fromKey: K("tka"), toKey: K("tkb"), chains: [] });
    expect(v).toEqual(plain);
  });

  it("still refuses an anonymous sender", () => {
    expect(verdict(desk, undefined as unknown as string, K("tka")).ok).toBe(false);
  });
});

describe("tab contract: no book, no ticket; the chain rule as before", () => {
  // A chain the owner drew between two chats outside any area; it must work exactly as before in every case.
  const chains = [{ master: "t-loose", slave: "tab-main", color: 0 }];
  const pairs = [
    ...bothWays(ALLOWED),
    ...bothWays(REFUSED),
    ...bothWays([[K("loose"), HOME_CHAT]]),
  ];

  const cases: Array<[string, () => string]> = [
    [
      "the switch is off",
      () => writeDesk({ bookChoice: JSON.stringify({ ...book, on: false }), chains }),
    ],
    ["the book is corrupt", () => writeDesk({ bookChoice: "{not json", chains })],
    [
      "the book has no areas",
      () => writeDesk({ bookChoice: JSON.stringify({ ...book, areas: undefined }), chains }),
    ],
    ["there is no book", () => writeDesk({ bookChoice: "", chains })],
  ];

  it.each(cases)("when %s, nothing widens and every verdict is the chain rule's", (_name, make) => {
    const desk = make();
    expect(loadAreaView(desk)).toBeNull();
    for (const [from, to] of pairs) {
      const chainOnly = checkTabContract({ fromKey: from, toKey: to, chains: loadChains(desk) });
      expect(verdict(desk, from, to)).toEqual(chainOnly);
    }
    expect(verdict(desk, K("loose"), HOME_CHAT)).toEqual({ ok: true });
    for (const [from, to] of bothWays(ALLOWED)) {
      expect(verdict(desk, from, to).ok).toBe(false);
    }
  });

  it("when the desk file is missing, everything is refused as today", () => {
    const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tab-areas-")), "none.json");
    dirs.push(path.dirname(missing));
    expect(loadAreaView(missing)).toBeNull();
    for (const [from, to] of [...bothWays(ALLOWED), ...bothWays([[K("loose"), HOME_CHAT]])]) {
      expect(verdict(missing, from, to).ok).toBe(false);
    }
  });

  it.each([
    ["missing", null],
    ["corrupt", "{not json"],
    ["not a list", { requests: "x" }],
  ] as const)(
    "when the requests file is %s, no request counts; the book still files its chats",
    (_n, body) => {
      const desk = writeDesk({ requests: body, chains });
      expect(verdict(desk, K("root1"), K("new1")).ok).toBe(false);
      expect(verdict(desk, K("new1"), K("root1")).ok).toBe(false);
      expect(verdict(desk, K("root1"), K("tka"))).toEqual({ ok: true });
      expect(verdict(desk, K("asleep"), K("root1"))).toEqual({ ok: true });
      expect(verdict(desk, K("loose"), HOME_CHAT)).toEqual({ ok: true });
    },
  );
});
