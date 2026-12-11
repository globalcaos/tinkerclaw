import { describe, expect, it } from "vitest";
import {
  closingOf,
  DISMISS_WORDS,
  dismissBody,
  dismissOutcome,
  entryId,
  guardItemOf,
  hiddenGuardIds,
  linksAnsweredBy,
  optionKey,
  panelEntries,
  panelHtml,
  panelShape,
  parseDismissals,
  parseDismissalsJson,
  parseDiscussLinks,
  parsePending,
  parsePendingJson,
  pendingDiscussDraft,
  sentWords,
  shortKey,
  TAP_SETTLE_MS,
  tapSettled,
  undoLabel,
  undoOutcome,
  undoRequest,
  waitsOf,
  type DiscussLink,
  type GuardItem,
  type PanelView,
  type PendingItem,
} from "./pending-panel.js";

// FORK 2026-12-06 (pending decisions; tinker-ui.md §5.8BK): the pure half of the panel at the top of the mega-chat.

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function raw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "p1",
    area: "one",
    ticket: "agent:main:tinker:t1",
    title: "the parts list",
    why: "Two suppliers quoted; one is faster, one is cheaper.",
    options: [
      { label: "Faster", text: "Take the faster supplier" },
      { label: "Cheaper", text: "Cheaper" },
    ],
    recommended: 0,
    before: null,
    by: "the butler",
    at: "2026-12-06T09:00:00.000Z",
    state: "open",
    ...over,
  };
}

function item(over: Record<string, unknown> = {}): PendingItem {
  const parsed = parsePending({ areas: { one: [raw(over)] } });
  const it = parsed?.one?.[0];
  if (!it) {
    throw new Error("fixture did not parse");
  }
  return it;
}

const guard = (over: Partial<GuardItem> = {}): GuardItem => ({
  id: "iv1",
  ticket: "agent:main:tinker:t2",
  kind: "hold",
  title: "the shelf labels",
  why: "Allow publishing to the web?",
  allow: true,
  ...over,
});

function view(over: Partial<PanelView> = {}): PanelView {
  return {
    entries: [],
    folded: false,
    now: new Date(2026, 11, 8, 10, 0).getTime(), // a Tuesday, 10:00 in the page's own zone
    look: (key) => ({ iconHtml: "🎫", name: key === "agent:main:tinker:t1" ? "Parts" : "Labels" }),
    errors: new Map(),
    sent: null,
    ...over,
  };
}

describe("parsePending", () => {
  it("keeps the store's order and drops every bad shape without throwing", () => {
    const body = {
      areas: {
        one: [
          raw({ id: "a" }),
          raw({ id: "b", options: [{ label: "Only one", text: "x" }] }),
          raw({ id: "c", state: "answered" }),
          raw({ id: "", title: "no id" }),
          raw({ id: "d", ticket: 7 }),
          null,
          "text",
          raw({ id: "e", options: [{ label: "A" }, { label: "" }] }),
          raw({ id: "f", options: [{ label: "A" }, { label: "B", text: "Bee" }] }),
          raw({ id: "a" }),
        ],
        two: "not a list",
        three: [],
      },
    };
    const out = parsePending(body);
    expect(Object.keys(out ?? {})).toEqual(["one"]);
    expect(out?.one?.map((i) => i.id)).toEqual(["a", "f"]);
    // A missing text sends the label.
    expect(out?.one?.[1]?.options).toEqual([
      { label: "A", text: "A" },
      { label: "B", text: "Bee" },
    ]);
  });

  it("returns null for a body that is not { areas: {} }, and never throws", () => {
    for (const bad of [null, undefined, 3, "x", [], {}, { areas: [] }, { areas: "x" }]) {
      expect(() => parsePending(bad)).not.toThrow();
      expect(parsePending(bad)).toBeNull();
    }
    expect(parsePendingJson("{not json")).toBeNull();
    expect(parsePendingJson('{"areas":{}}')).toEqual({});
  });

  it("checks the recommended index and the closing time", () => {
    expect(item({ recommended: 5 }).recommended).toBeNull();
    expect(item({ recommended: 1 }).recommended).toBe(1);
    expect(item({ recommended: "0" }).recommended).toBeNull();
    expect(item({ before: "not a date" }).before).toBeNull();
    expect(item({ before: "2026-12-08T14:00:00.000Z" }).before).toBe("2026-12-08T14:00:00.000Z");
    expect(item({ area: undefined }).area).toBe("one");
  });
});

describe("the closing time in words", () => {
  const now = new Date(2026, 11, 8, 10, 0).getTime(); // Tue 8 Dec, 10:00
  const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).toISOString();

  it("today: the time alone; another day: the weekday; far: the date", () => {
    expect(closingOf(at(8, 15), now)).toMatchObject({ words: "before 15:00", tone: "calm" });
    expect(closingOf(at(9, 15), now)).toMatchObject({ words: "before Wed 15:00", tone: "calm" });
    expect(closingOf(at(20, 9, 5), now)).toMatchObject({ words: "before 20 Dec 09:05" });
    expect(closingOf(null, now)).toBeNull();
  });

  it("under two hours away it turns amber; past it, it is late", () => {
    expect(closingOf(at(8, 11, 30), now)?.tone).toBe("soon");
    expect(closingOf(at(8, 12, 0), now)?.tone).toBe("calm");
    expect(closingOf(at(8, 9, 0), now)).toMatchObject({ words: "was due 09:00", tone: "late" });
    expect(closingOf(at(7, 15, 0), now)).toMatchObject({ words: "was due Mon 15:00" });
  });
});

describe("panelHtml", () => {
  it("draws one item: title, ticket, why, the options as choice buttons and Discuss", () => {
    const html = panelHtml(view({ entries: [{ kind: "store", item: item() }] }), esc);
    expect(html).toContain('<button type="button" class="pd-head" aria-expanded="true">');
    expect(html).toContain(
      '<span class="pd-title">Needs you</span><span class="pd-count">1</span>',
    );
    expect(html).toContain('<article class="pd-item" data-pending-id="p1">');
    expect(html).toContain('<span class="pd-item-title">the parts list</span>');
    expect(html).toContain('data-pending-open="agent:main:tinker:t1"');
    expect(html).toContain('<span class="pd-ticket-name">Parts</span>');
    expect(html).toContain(
      '<p class="pd-why">Two suppliers quoted; one is faster, one is cheaper.</p>',
    );
    // The recommended one filled; the text under the label only when it differs.
    expect(html).toContain(
      '<button type="button" class="choice-btn choice-btn--rec pd-opt" data-pending-option="0">Faster<span class="choice-send">Take the faster supplier</span></button>',
    );
    expect(html).toContain(
      '<button type="button" class="choice-btn pd-opt" data-pending-option="1">Cheaper</button>',
    );
    expect(html).toContain(
      '<button type="button" class="pd-discuss" data-pending-discuss>Discuss</button>',
    );
    expect(html).not.toContain("pd-before");
    expect(html).not.toContain("pd-next");
  });

  it("escapes every string from an item as text", () => {
    const evil = '<img src=x onerror="alert(1)">';
    const html = panelHtml(
      view({
        entries: [
          {
            kind: "store",
            item: item({
              id: 'p"1',
              title: evil,
              why: evil,
              options: [
                { label: evil, text: evil },
                { label: "B", text: evil },
              ],
            }),
          },
        ],
        look: () => ({ iconHtml: "", name: evil }),
      }),
      esc,
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain('data-pending-id="p&quot;1"');
  });

  it("hides fully blocked cards and keeps the original index of a mixed card's safe option", () => {
    const mixed = item({
      id: "mixed",
      options: [
        { label: "Continue", text: "allow JEV-AB12CD" },
        { label: "Stop", text: "Stop here" },
      ],
    });
    const blocked = item({
      id: "blocked",
      options: [
        { label: "Clear", text: "/clear" },
        { label: "Continue", text: "allow JEV-AB12CD" },
      ],
    });
    const entries = panelEntries([blocked, mixed], [guard()]);
    expect(entries.map(entryId)).toEqual(["mixed", "guard:iv1"]);
    expect(waitsOf(entries)).toEqual({ blocked: 1, asks: 0, pending: 1 });
    const html = panelHtml(view({ entries }), esc);
    expect(html).toContain('<span class="pd-count">2</span>');
    expect(html).toContain('data-pending-option="1"');
    expect(html).not.toContain('data-pending-option="0"');
    expect(html).not.toContain('data-pending-id="blocked"');
    expect(html).toContain("Stop here");
    expect(html).toContain("data-pending-discuss");
    expect(html).toContain("data-pending-allow");
    expect(blocked.options).toHaveLength(2);
  });

  it("the closing time: on the item and the soonest in the head; amber and late", () => {
    const now = new Date(2026, 11, 8, 10, 0).getTime();
    const later = item({ id: "a", before: new Date(2026, 11, 9, 15, 0).toISOString() });
    const soon = item({ id: "b", before: new Date(2026, 11, 8, 11, 0).toISOString() });
    const late = item({ id: "c", before: new Date(2026, 11, 8, 9, 0).toISOString() });
    let html = panelHtml(
      view({
        now,
        entries: [
          { kind: "store", item: later },
          { kind: "store", item: soon },
        ],
      }),
      esc,
    );
    expect(html).toContain('<span class="pd-before">before Wed 15:00</span>');
    expect(html).toContain('<span class="pd-before pd-before--soon">before 11:00</span>');
    expect(html).toContain('<span class="pd-next pd-next--soon">answer before 11:00</span>');
    html = panelHtml(view({ now, entries: [{ kind: "store", item: late }] }), esc);
    expect(html).toContain('<article class="pd-item pd-item--late" data-pending-id="c">');
    expect(html).toContain('<span class="pd-before pd-before--late">was due 09:00</span>');
    expect(html).toContain('<span class="pd-next pd-next--late">was due 09:00</span>');
  });

  it("folded: the head says so, the count and the next time stay in it", () => {
    const it1 = item({ before: new Date(2026, 11, 9, 15, 0).toISOString() });
    const html = panelHtml(view({ folded: true, entries: [{ kind: "store", item: it1 }] }), esc);
    expect(html).toContain('class="pd-head" aria-expanded="false"');
    const head = html.slice(0, html.indexOf("</button>"));
    expect(head).toContain('<span class="pd-count">1</span>');
    expect(head).toContain("answer before Wed 15:00");
  });

  it("the last tap's confirmation stands in the head", () => {
    const html = panelHtml(
      view({ entries: [{ kind: "store", item: item() }], sent: sentWords("Parts", "Cheaper") }),
      esc,
    );
    expect(html).toContain(
      '<span class="pd-sent" role="status" title="Sent to Parts: Cheaper">Sent to Parts: Cheaper</span>',
    );
    expect(panelHtml(view(), esc)).toContain('<span class="pd-sent" role="status"></span>');
  });

  it("a guard item: the ticket's title, the guard's question, its Allow, and the way to the ticket", () => {
    const html = panelHtml(view({ entries: [{ kind: "guard", guard: guard() }] }), esc);
    expect(html).toContain(
      '<article class="pd-item pd-item--guard" data-pending-id="guard:iv1" data-guard-kind="hold">',
    );
    expect(html).toContain('<span class="pd-item-title">the shelf labels</span>');
    expect(html).toContain('<span class="pd-ticket-name">Open the ticket</span>');
    expect(html).toContain('<p class="pd-why">Allow publishing to the web?</p>');
    expect(html).toContain(
      '<button type="button" class="choice-btn choice-btn--rec pd-opt" data-pending-allow>Allow</button>',
    );
    expect(html).not.toContain("data-pending-option");
    // A kind with no one-click act: the ticket and Discuss only.
    const ask = panelHtml(
      view({ entries: [{ kind: "guard", guard: guard({ kind: "ask", allow: false }) }] }),
      esc,
    );
    expect(ask).not.toContain("data-pending-allow");
    expect(ask).toContain("data-pending-open=");
    expect(ask).toContain("data-pending-discuss");
  });

  it("an error line rides on its item", () => {
    const html = panelHtml(
      view({
        entries: [{ kind: "store", item: item() }],
        errors: new Map([["p1", "Not sent: the gateway is not connected."]]),
      }),
      esc,
    );
    expect(html).toContain(
      '<p class="pd-err" role="alert">Not sent: the gateway is not connected.</p>',
    );
  });
});

describe("the panel's shape", () => {
  it("hidden when not shown or empty; a note while the last tap's line shows", () => {
    expect(panelShape(false, 3, null)).toBe("hidden");
    expect(panelShape(true, 0, null)).toBe("hidden");
    expect(panelShape(true, 2, null)).toBe("list");
    expect(panelShape(true, 0, "Sent to Parts: Cheaper")).toBe("note");
    expect(panelShape(false, 0, "Sent to Parts: Cheaper")).toBe("hidden");
  });

  it("FORK 2026-12-08 (needs undo): the Undo control alone keeps a note; there is no foot shape", () => {
    expect(panelShape(true, 0, null, 'Dismissed "t".')).toBe("note");
    expect(panelShape(false, 0, null, 'Dismissed "t".')).toBe("hidden");
    expect(panelShape(true, 2, null, 'Dismissed "t".')).toBe("list");
  });
});

// FORK 2026-12-08 (needs undo): Discuss names the card exactly and keeps his draft.
describe("Discuss", () => {
  const store = (over: Record<string, unknown> = {}) => ({
    kind: "store" as const,
    item: item(over),
  });

  it("names the title, the ticket, the question and every option with the words a tap sends", () => {
    const d = pendingDiscussDraft(store(), "Parts", "");
    expect(d.text).toBe(
      'Regarding "the parts list" from the ticket Parts:\n' +
        "Question: Two suppliers quoted; one is faster, one is cheaper.\n" +
        "Options:\n" +
        "- Faster: Take the faster supplier\n" +
        "- Cheaper\n" +
        "My answer: ",
    );
    expect(d.caret).toBe(d.text.length);
    expect(d.marker).toBe('Regarding "the parts list" from the ticket Parts:');
  });

  it("keeps his draft first, on its own paragraph; the marker is still the card's line", () => {
    const d = pendingDiscussDraft(store(), "Parts", "First a note.\n  ");
    expect(d.text.startsWith('First a note.\n\nRegarding "the parts list"')).toBe(true);
    expect(d.text.includes(d.marker)).toBe(true);
    expect(d.caret).toBe(d.text.length);
  });

  it("a title or an option text that reads as a command is not typed into his prompt", () => {
    for (const title of ["/clear the list", "allow JEV-AB12CD", "do it !now"]) {
      expect(pendingDiscussDraft(store({ title }), "Parts", "").marker).toBe(
        "Regarding this task from the ticket Parts:",
      );
    }
    const d = pendingDiscussDraft(
      store({ options: [{ label: "Go", text: "/clear" }, { label: "No" }] }),
      "Parts",
      "",
    );
    expect(d.text).toContain("- Go: (a command, not typed)\n- No\n");
    expect(d.text).not.toContain("/clear");
  });

  it("a guard's card: its question, and the Allow named as his own button; never the grant words", () => {
    const d = pendingDiscussDraft({ kind: "guard", guard: guard() }, "Labels", "");
    expect(d.text).toBe(
      'Regarding "the shelf labels" from the ticket Labels:\n' +
        "Question: Allow publishing to the web?\n" +
        "The guard holds this step until I press Allow on its card.\n" +
        "My answer: ",
    );
    const ask = pendingDiscussDraft(
      { kind: "guard", guard: guard({ kind: "ask", allow: false }) },
      "Labels",
      "",
    );
    expect(ask.text).not.toContain("Allow on its card");
  });
});

describe("FORK 2026-12-08 (needs undo): the Discuss link closes a card only on the right sent prompt", () => {
  const link = (over: Partial<DiscussLink> = {}): DiscussLink => ({
    area: "one",
    id: "p1",
    root: "agent:main:tinker:root",
    marker: 'Regarding "the parts list" from the ticket Parts:',
    title: "the parts list",
    ...over,
  });
  const eq = (a: string, b: string) => a === b;

  it("a prompt to the same mega-chat that still holds the marker answers it; anything else leaves it", () => {
    const l = link();
    const text = `${l.marker}\nQuestion: x\nMy answer: the faster one`;
    expect(linksAnsweredBy([l], l.root, text, eq)).toEqual({ hit: [l], rest: [] });
    // another chat
    expect(linksAnsweredBy([l], "agent:main:tinker:other", text, eq).hit).toEqual([]);
    // he rewrote the draft: the marker is gone
    expect(linksAnsweredBy([l], l.root, "the faster one", eq).hit).toEqual([]);
    // two links, one hit
    const m = link({ id: "p2", marker: 'Regarding "beds" from the ticket Parts:' });
    expect(linksAnsweredBy([l, m], l.root, text, eq)).toEqual({ hit: [l], rest: [m] });
  });

  it("the stored links read back of a good shape only, never throwing", () => {
    expect(parseDiscussLinks(JSON.stringify([link(), { id: "x" }, 3, null]))).toEqual([link()]);
    for (const bad of [null, "", "{", "{}", "7"]) {
      expect(parseDiscussLinks(bad)).toEqual([]);
    }
  });
});

describe("FORK 2026-12-08 (needs undo): Undo", () => {
  it("each act is undone through the route that made it, conditional on that act's time", () => {
    expect(undoRequest({ kind: "dismiss", area: "one", id: "n-1", at: "T1", title: "t" })).toEqual({
      url: "/api/pending/dismiss",
      body: { area: "one", id: "n-1", dismissed: false, at: "T1" },
    });
    expect(undoRequest({ kind: "hide", area: "one", guard: "aegis-7", title: "t" })).toEqual({
      url: "/api/pending/dismiss",
      body: { area: "one", guard: "aegis-7", dismissed: false },
    });
    expect(
      undoRequest({ kind: "answer", area: "one", id: "n-1", at: "T2", title: "t", sent: true }),
    ).toEqual({
      url: "/api/pending/answer",
      body: { area: "one", id: "n-1", undo: true, at: "T2" },
    });
  });

  it("the line says a sent message stays sent", () => {
    expect(
      undoLabel({ kind: "answer", area: "a", id: "i", at: "t", title: "beds", sent: true }),
    ).toBe('Answered "beds". Undo reopens the card; the message already sent stays in the ticket.');
    expect(
      undoLabel({ kind: "answer", area: "a", id: "i", at: "t", title: "beds", sent: false }),
    ).toBe('Answered "beds" in the chat. Undo reopens the card.');
    expect(undoLabel({ kind: "hide", area: "a", guard: "g", title: "Allow it?" })).toBe(
      'Dismissed "Allow it?".',
    );
  });

  it("the answer: 200 holds; full, stale and failed each say so", () => {
    expect(undoOutcome(200, undefined)).toBe("ok");
    expect(undoOutcome(409, "full")).toBe(DISMISS_WORDS.full);
    for (const why of ["stale", "replaced", "not-answered", "not-dismissed"]) {
      expect(undoOutcome(409, why)).toBe(DISMISS_WORDS.undoStale);
    }
    expect(undoOutcome(404, "no-such")).toBe(DISMISS_WORDS.undoStale);
    for (const status of [0, 400, 500, 503]) {
      expect(undoOutcome(status, undefined)).toBe(DISMISS_WORDS.undoFailed);
    }
  });

  it("the control is drawn under the head, escaped, only with something to undo", () => {
    const evil = '<img src=x onerror="alert(1)">';
    const html = panelHtml(view({ undo: evil, entries: [{ kind: "store", item: item() }] }), esc);
    expect(html).toContain(
      '</button><div class="pd-undo-row"><span class="pd-undo-what">&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</span><button type="button" class="pd-undo" data-pending-undo>Undo</button></div><div class="pd-list">',
    );
    expect(panelHtml(view({ entries: [{ kind: "store", item: item() }] }), esc)).not.toContain(
      "pd-undo",
    );
  });

  it("a tap's send key is the same on a retry and new after an Undo reopened the card", () => {
    expect(optionKey(item({ id: "n-1" }), 1)).toBe("pending-n-1-1");
    expect(optionKey(item({ id: "n-1", round: 2 }), 1)).toBe("pending-n-1-1-r2");
    for (const bad of [0, -1, 1.5, "3", null]) {
      expect(item({ round: bad }).round).toBe(0);
    }
  });
});

describe("the one list and its counts", () => {
  it("store items first, in their order, then the guard's; a tapped one is left out", () => {
    const a = item({ id: "a" });
    const b = item({ id: "b" });
    const list = panelEntries([a, b], [guard()]);
    expect(list.map(entryId)).toEqual(["a", "b", "guard:iv1"]);
    expect(panelEntries([a, b], [guard()], new Set(["a", "guard:iv1"])).map(entryId)).toEqual([
      "b",
    ]);
  });

  it("counts each entry once: store items wait, a guard ask waits, any other guard kind blocks", () => {
    const t1 = "agent:main:tinker:t1";
    const t2 = "agent:main:tinker:t2";
    // Two decisions on ONE ticket count two, so the fold's numbers add up to the panel's count.
    const list = panelEntries(
      [item({ id: "a", ticket: t1 }), item({ id: "b", ticket: t1 })],
      [guard({ id: "g1", ticket: t1, kind: "ask" }), guard({ id: "g2", ticket: t2 })],
    );
    const w = waitsOf(list);
    expect(w).toEqual({ blocked: 1, asks: 1, pending: 2 });
    expect(w.blocked + w.asks + w.pending).toBe(list.length);
    expect(waitsOf(panelEntries([item({ id: "a" })], [], new Set(["a"])))).toEqual({
      blocked: 0,
      asks: 0,
      pending: 0,
    });
  });

  it("guardItemOf lists holds, proofs and asks, and offers Allow only for a hold or proof with a code", () => {
    const of = (kind: string, grant?: string) =>
      guardItemOf({ id: "i", kind, ...(grant ? { grant } : {}) }, "k", "T", "Q?");
    expect(of("note", "c")).toBeNull();
    expect(of("hold", "JEV-1")?.allow).toBe(true);
    expect(of("proof", "JEV-1")?.allow).toBe(true);
    expect(of("hold")?.allow).toBe(false);
    expect(of("ask", "JEV-1")?.allow).toBe(false);
    expect(of("refusal")).toBeNull();
    expect(of("send-back")).toBeNull();
    expect(of("This looks like a refusal" as string)).toBeNull();
  });
});

describe("shortKey", () => {
  it("names a ticket by the last part of its key", () => {
    expect(shortKey("agent:main:tinker:mf3k2")).toBe("mf3k2");
    expect(shortKey("agent:main:tinker:abcdefghijklmnopqrst")).toBe("abcdefghijklmno…");
  });
});

describe("a tap that took a card off", () => {
  it("leaves the panel deaf for a moment, so a double tap cannot answer the card that moved up", () => {
    expect(tapSettled(1000, Number.NEGATIVE_INFINITY)).toBe(true);
    expect(tapSettled(1050, 1000)).toBe(false);
    expect(tapSettled(1000 + TAP_SETTLE_MS - 1, 1000)).toBe(false);
    expect(tapSettled(1000 + TAP_SETTLE_MS, 1000)).toBe(true);
    // A clock that went back (another time origin) never locks the panel.
    expect(tapSettled(500, 1000)).toBe(true);
  });
});

// FORK 2026-12-06 (need dismiss; tinker-ui.md §5.8BK round 4): Dismiss on a card, the foot line, a card that is back.
describe("need dismiss: the server's dismissals (contract C8)", () => {
  const dismissedRaw = (over: Record<string, unknown> = {}) =>
    raw({ state: "dismissed", dismissed: { at: "2026-12-06T10:00:00.000Z" }, ...over });

  it("reads the hidden guard cards; a bad entry is left out", () => {
    const d = parseDismissals({
      areas: {},
      dismissed: {
        one: [
          dismissedRaw({ id: "old", dismissed: { at: "2026-12-06T09:00:00.000Z" } }),
          dismissedRaw({ id: "new", dismissed: { at: "2026-12-06T11:00:00.000Z" } }),
          dismissedRaw({ id: "open", state: "open" }),
          dismissedRaw({ id: "nodate", dismissed: "x" }),
          dismissedRaw({ id: "", title: "no id" }),
          dismissedRaw({ id: "new" }),
          null,
          7,
        ],
        two: "not a list",
        three: [],
      },
      hidden: {
        one: {
          "aegis-1": { at: "2026-12-06T10:30:00.000Z", ticket: "k", title: "A held step" },
          bad: 3,
        },
        two: "x",
        three: {},
      },
    });
    // FORK 2026-12-08 (needs undo): the page draws no list of dismissed items, so it keeps none.
    expect(Object.keys(d ?? {})).toEqual(["hidden"]);
    expect(d?.hidden).toEqual({
      one: {
        "aegis-1": {
          at: Date.parse("2026-12-06T10:30:00.000Z"),
          ticket: "k",
          title: "A held step",
        },
      },
    });
    expect(hiddenGuardIds(d, "one")).toEqual(new Set(["aegis-1"]));
    expect(hiddenGuardIds(d, "two").size).toBe(0);
    expect(hiddenGuardIds(null, "one").size).toBe(0);
    // A key that would reach an object's prototype is left out (a body is JSON, so it can name one).
    const proto = parseDismissals(
      JSON.parse(
        `{"dismissed":{"__proto__":[${JSON.stringify(dismissedRaw({ id: "p" }))}]},"hidden":{"__proto__":{"g":{}},"one":{"__proto__":{}}}}`,
      ),
    );
    expect(proto).toEqual({ hidden: {} });
    expect(Object.getPrototypeOf(proto?.hidden)).toBe(Object.prototype);
  });

  it("no `dismissed` key at all is an older server: null; a wrong shape reads as empty; never throws", () => {
    for (const old of [null, undefined, 3, "x", [], {}, { areas: {} }, { areas: {}, hidden: {} }]) {
      expect(() => parseDismissals(old)).not.toThrow();
      expect(parseDismissals(old)).toBeNull();
    }
    for (const bad of [null, "x", 3, [], { one: "x" }]) {
      expect(parseDismissals({ areas: {}, dismissed: bad, hidden: bad })).toEqual({ hidden: {} });
    }
    expect(parseDismissalsJson("{not json")).toBeNull();
    expect(parseDismissalsJson('{"areas":{},"dismissed":{}}')).toEqual({ hidden: {} });
  });

  it("an item's `again` is kept as one line, and is absent without the field", () => {
    expect(item({ again: "  The supplier\n closes its list on Friday. " }).again).toBe(
      "The supplier closes its list on Friday.",
    );
    expect("again" in item()).toBe(false);
    expect("again" in item({ again: 7 })).toBe(false);
    expect("again" in item({ again: "  " })).toBe(false);
  });
});

describe("need dismiss: the list leaves a dismissed card out, and every count follows", () => {
  it("a guard card the server hid is left out of the list, of waitsOf and of the count", () => {
    const guards = [guard({ id: "g1" }), guard({ id: "g2", kind: "ask", allow: false })];
    const all = panelEntries([item({ id: "a" })], guards);
    expect(waitsOf(all)).toEqual({ blocked: 1, asks: 1, pending: 1 });
    const left = panelEntries([item({ id: "a" })], guards, new Set(), new Set(["g2"]));
    expect(left.map(entryId)).toEqual(["a", "guard:g1"]);
    expect(waitsOf(left)).toEqual({ blocked: 1, asks: 0, pending: 1 });
    const html = panelHtml(view({ entries: left, canDismiss: true }), esc);
    expect(html).toContain('<span class="pd-count">2</span>');
    expect(html).not.toContain("guard:g2");
    // A store id in the server's guard set hides nothing: the two kinds never mix.
    expect(panelEntries([item({ id: "g1" })], [], new Set(), new Set(["g1"])).length).toBe(1);
  });
});

describe("need dismiss: the markup", () => {
  const DISMISS =
    '<button type="button" class="pd-discuss" data-pending-discuss>Discuss</button><button type="button" class="pd-dismiss" data-pending-dismiss title="Close this card. Nothing is sent to the ticket. Undo puts it back.">Dismiss</button></div></article>';

  it("every store card ends with Dismiss after Discuss, a card with a closing time and a refused one too", () => {
    const now = new Date(2026, 11, 8, 10, 0).getTime();
    for (const it of [
      item(),
      item({ before: new Date(2026, 11, 9, 15, 0).toISOString() }),
      item({ options: [{ label: "Go", text: "/clear" }, { label: "No" }] }),
    ]) {
      const html = panelHtml(
        view({ now, canDismiss: true, entries: [{ kind: "store", item: it }] }),
        esc,
      );
      expect(html).toContain(DISMISS);
      expect(html.match(/data-pending-dismiss\b/g)?.length).toBe(1);
      // Last button of the card: nothing after it but the card's end.
      expect(html.indexOf("data-pending-dismiss")).toBeGreaterThan(
        html.lastIndexOf("data-pending-option"),
      );
    }
  });

  it("a guard's card gets the same button, an Allow card included; it is after Allow and Discuss", () => {
    for (const g of [guard(), guard({ kind: "ask", allow: false })]) {
      const html = panelHtml(
        view({ canDismiss: true, entries: [{ kind: "guard", guard: g }] }),
        esc,
      );
      expect(html).toContain(DISMISS);
    }
    const allow = panelHtml(
      view({ canDismiss: true, entries: [{ kind: "guard", guard: guard() }] }),
      esc,
    );
    expect(allow.indexOf("data-pending-allow")).toBeLessThan(allow.indexOf("data-pending-dismiss"));
  });

  it("an older server: no Dismiss, every card byte for byte as before", () => {
    const entries = [
      { kind: "store" as const, item: item() },
      { kind: "guard" as const, guard: guard() },
    ];
    const before = panelHtml(view({ entries }), esc);
    expect(before).not.toContain("pd-dismiss");
    expect(panelHtml(view({ entries, canDismiss: false }), esc)).toBe(before);
    // The whole card as it was drawn before round 4.
    expect(before).toContain(
      '<article class="pd-item" data-pending-id="p1"><div class="pd-item-head"><span class="pd-item-title">the parts list</span>',
    );
    expect(before).toContain(
      '</div><p class="pd-why">Two suppliers quoted; one is faster, one is cheaper.</p><div class="pd-acts">',
    );
    expect(before).toMatch(/data-pending-discuss>Discuss<\/button><\/div><\/article>/);
  });

  it("FORK 2026-12-08 (needs undo): no count and no list of dismissed cards is ever drawn", () => {
    const html = panelHtml(
      view({ canDismiss: true, entries: [{ kind: "store", item: item() }] }),
      esc,
    );
    for (const gone of ["pd-foot", "pd-dismissed", "data-pending-restore", "dismissed:"]) {
      expect(html).not.toContain(gone);
    }
  });

  it("a card that is back says why, escaped, under its head line and above its text", () => {
    const html = panelHtml(
      view({
        entries: [{ kind: "store", item: item({ again: "Closes <b>Friday</b> & cannot wait" }) }],
      }),
      esc,
    );
    expect(html).toContain(
      '</div><div class="pd-again">Back: Closes &lt;b&gt;Friday&lt;/b&gt; &amp; cannot wait</div><p class="pd-why">',
    );
    expect(panelHtml(view({ entries: [{ kind: "store", item: item() }] }), esc)).not.toContain(
      "pd-again",
    );
  });
});

describe("need dismiss: what a tap posts, and what its answer means", () => {
  it("a store item: area, id, dismissed; a guard card: area, guard id, and with true its ticket and question", () => {
    expect(dismissBody("one", { kind: "store", item: item({ id: "n-1" }) })).toEqual({
      area: "one",
      id: "n-1",
      dismissed: true,
    });
    const g = guard({ id: "aegis-7", why: "Allow publishing to the web?" });
    expect(dismissBody("one", { kind: "guard", guard: g })).toEqual({
      area: "one",
      guard: "aegis-7",
      dismissed: true,
      ticket: "agent:main:tinker:t2",
      title: "Allow publishing to the web?",
    });
    // The body carries no grant, no option and no text for the ticket: only these keys.
    expect(Object.keys(dismissBody("one", { kind: "guard", guard: g })).toSorted()).toEqual([
      "area",
      "dismissed",
      "guard",
      "ticket",
      "title",
    ]);
  });

  it("Dismiss: 200, 404 and 409 not-open hold; anything else (no answer = 0) is the failure line", () => {
    expect(dismissOutcome(200, undefined)).toBe("ok");
    expect(dismissOutcome(404, "no-such")).toBe("ok");
    expect(dismissOutcome(409, "not-open")).toBe("ok");
    for (const [status, why] of [
      [409, "busy"],
      [400, "bad-body"],
      [500, "unreadable"],
      [503, "busy"],
      [0, undefined],
    ] as const) {
      expect(dismissOutcome(status, why)).toBe("could not dismiss; try again");
    }
  });
});
