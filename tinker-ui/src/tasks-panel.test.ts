import { describe, expect, it } from "vitest";
import {
  boardParts,
  cardOutcome,
  cardSection,
  cardTime,
  DONE_FRESH_MS,
  linkTarget,
  parseTasksFeed,
  tasksBadge,
  tasksCardSections,
  tasksPanelHtml,
  type TaskCard,
  type TaskStep,
  type TasksFeed,
  type TasksView,
} from "./tasks-panel.js";

// FORK 2026-12-11 (tasks panel): the pure half of the Tasks board. Invented cards only.

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const NOW = new Date(2026, 11, 11, 18, 0).getTime();
const MIN = 60_000;
const H = 3_600_000;

function step(over: Partial<TaskStep> = {}): TaskStep {
  return {
    id: "s1",
    label: "Draft the outline",
    ask: "Please draft an outline for the garden plan",
    askedAt: NOW - 2 * H,
    asked: 1,
    state: "going",
    dropped: null,
    waitsFor: null,
    until: null,
    need: null,
    ticket: { key: "agent:main:t-alpha", title: "Garden plan" },
    proof: null,
    changedAt: NOW - H,
    ...over,
  };
}

function card(over: Partial<TaskCard> = {}): TaskCard {
  return {
    id: "t-1",
    area: "home",
    title: "Garden plan",
    state: "going",
    line: "The outline is half written.",
    lineAt: NOW - H,
    link: null,
    family: null,
    createdAt: NOW - 3 * H,
    changedAt: NOW - H,
    doneAt: null,
    dismissedAt: null,
    new: false,
    unchecked: false,
    steps: [step()],
    ...over,
  };
}

function feed(cards: TaskCard[], over: Partial<TasksFeed> = {}): TasksFeed {
  return {
    v: 1,
    now: NOW,
    seenAt: NOW - 30 * MIN,
    areas: [{ id: "home", name: "Home" }],
    families: [{ id: "garden", name: "Garden", color: "#2e8b57" }],
    cards,
    ...over,
  };
}

function view(over: Partial<TasksView> = {}): TasksView {
  return {
    filter: null,
    scope: "area",
    area: "home",
    openCard: null,
    openDone: [],
    phone: false,
    now: NOW,
    ...over,
  };
}

const html = (f: TasksFeed, v: Partial<TasksView> = {}, need?: (id: string) => string) =>
  tasksPanelHtml(f, view(v), esc, need);
const count = (s: string, sub: string) => s.split(sub).length - 1;

describe("parseTasksFeed", () => {
  it("is null for a body that is not a v1 feed", () => {
    expect(parseTasksFeed(null)).toBeNull();
    expect(parseTasksFeed([])).toBeNull();
    expect(parseTasksFeed({ v: 2, cards: [] })).toBeNull();
    expect(parseTasksFeed({ v: 1 })).toBeNull();
  });

  it("drops bad cards and bad steps, keeps the good ones in order", () => {
    const good = card({ id: "t-good" });
    const raw = {
      v: 1,
      now: NOW,
      seenAt: 5,
      areas: [{ id: "home", name: "Home" }, { name: "no id" }],
      families: [
        { id: "garden", name: "Garden", color: "#2e8b57" },
        { id: "evil", name: "Evil", color: "red;background:url(x)" },
      ],
      cards: [
        {
          ...good,
          steps: [
            step(),
            { id: "s2", label: "", state: "going" },
            { id: "s3", label: "x", state: "flying" },
          ],
        },
        { id: "t-nostate", title: "x" },
        { id: "", title: "x", state: "going" },
        { id: "t-notitle", title: "  ", state: "going" },
        "junk",
        { ...good, title: "duplicate id" },
        card({ id: "t-2", state: "done", steps: "not a list" as unknown as TaskStep[] }),
      ],
    };
    const f = parseTasksFeed(raw);
    expect(f).not.toBeNull();
    expect(f!.cards.map((c) => c.id)).toEqual(["t-good", "t-2"]);
    expect(f!.cards[0].steps.map((s) => s.id)).toEqual(["s1"]);
    expect(f!.cards[1].steps).toEqual([]);
    expect(f!.areas).toEqual([{ id: "home", name: "Home" }]);
    expect(f!.families.map((x) => x.id)).toEqual(["garden"]);
    expect(f!.seenAt).toBe(5);
  });

  it("reads a bad link as no link and clips long text", () => {
    const f = parseTasksFeed({
      v: 1,
      cards: [
        { ...card({ id: "a" }), link: { kind: "doc", label: "x", href: "javascript:alert(1)" } },
        { ...card({ id: "b" }), link: { kind: "nope", label: "x", href: "https://example.test" } },
        {
          ...card({ id: "c", title: "T".repeat(90), line: "L".repeat(300) }),
          link: { kind: "doc", label: "Open", href: "~/notes/plan.md" },
        },
      ],
    })!;
    expect(f.cards[0].link).toBeNull();
    expect(f.cards[1].link).toBeNull();
    expect(f.cards[2].link).toEqual({ kind: "doc", label: "Open", href: "~/notes/plan.md" });
    expect(f.cards[2].title.length).toBe(60);
    expect(f.cards[2].line.length).toBe(140);
  });
});

describe("tasksBadge", () => {
  it("is empty without a feed", () => {
    expect(tasksBadge(null)).toEqual({ count: 0, dot: null, total: 0 });
    expect(tasksBadge(feed([card()]))).toEqual({ count: 0, dot: null, total: 1 });
  });

  it("counts new cards; red wins over gold", () => {
    const f = feed([
      card({ id: "a", new: true, state: "needs-you" }),
      card({ id: "b", new: true }),
      card({ id: "c" }),
    ]);
    expect(tasksBadge(f)).toEqual({ count: 2, dot: "gold", total: 3 });
    f.cards.push(card({ id: "d", state: "dropped" }));
    expect(tasksBadge(f)).toEqual({ count: 2, dot: "red", total: 4 });
  });

  it("leaves dismissed cards out", () => {
    expect(
      tasksBadge(feed([card({ new: true, state: "dropped", dismissedAt: NOW - MIN })])),
    ).toEqual({
      count: 0,
      dot: null,
      total: 0,
    });
  });
});

describe("sections", () => {
  it("draws sections in order and leaves empty ones out", () => {
    const out = html(
      feed([
        card({
          id: "d",
          state: "done",
          doneAt: NOW - MIN,
          steps: [step({ state: "done", proof: "sent" })],
        }),
        card({ id: "p", state: "parked" }),
        card({ id: "n", state: "needs-you" }),
      ]),
    );
    const order = [...out.matchAll(/data-tasks-section="([a-z-]+)"/g)].map((m) => m[1]);
    expect(order).toEqual(["needs-you", "parked", "done"]);
    expect(out).toContain('data-tasks-filter="needs-you"');
    expect(out).not.toContain('data-tasks-filter="going"');
    expect(out).not.toContain("Nothing waits for you.");
  });

  it("says nothing waits when nothing needs him and nothing is dropped", () => {
    expect(html(feed([card()]))).toContain("Nothing waits for you.");
    expect(html(feed([card({ state: "dropped" })]))).not.toContain("Nothing waits for you.");
  });

  it("draws six cards and Show N more", () => {
    const cards = Array.from({ length: 9 }, (_, i) =>
      card({ id: `g${i}`, changedAt: NOW - i * MIN }),
    );
    const out = html(feed(cards));
    expect(count(out, "data-tasks-card=")).toBe(6);
    expect(out).toContain('data-tasks-more="going">Show 3 more');
    const all = html(feed(cards), { openMore: ["going"] });
    expect(count(all, "data-tasks-card=")).toBe(9);
    expect(all).not.toContain("data-tasks-more");
  });

  it("puts new cards first, then the newest change; dropped by longest quiet", () => {
    const parts = boardParts(
      feed([
        card({ id: "old", changedAt: NOW - 3 * H }),
        card({ id: "fresh", changedAt: NOW - MIN }),
        card({ id: "newone", changedAt: NOW - 5 * H, new: true }),
        card({
          id: "d1",
          state: "dropped",
          steps: [step({ dropped: { quietMs: 40 * MIN, level: "amber" } })],
        }),
        card({
          id: "d2",
          state: "dropped",
          changedAt: NOW - 9 * H,
          steps: [step({ dropped: { quietMs: 5 * H, level: "red" } })],
        }),
      ]),
      { now: NOW },
    );
    expect(parts.sections.map((s) => [s.state, s.cards.map((c) => c.id)])).toEqual([
      ["dropped", ["d2", "d1"]],
      ["going", ["newone", "fresh", "old"]],
    ]);
  });

  it("filters to one section; the on chip clears the filter", () => {
    const out = html(feed([card({ id: "g" }), card({ id: "n", state: "needs-you" })]), {
      filter: "going",
    });
    expect(out).not.toContain('data-tasks-section="needs-you"');
    expect(out).toContain('data-tasks-section="going"');
    expect(out).toMatch(/tp-chip--on"[^>]*data-tasks-filter=""/);
  });
});

describe("done and done earlier", () => {
  const doneCard = (doneAt: number) =>
    card({
      id: "d",
      state: "done",
      doneAt,
      changedAt: doneAt,
      steps: [step({ state: "done", proof: "ok" })],
    });
  const where = (f: TasksFeed) => {
    const p = boardParts(f, { now: NOW });
    return p.earlier.length
      ? "earlier"
      : p.sections.some((s) => s.state === "done")
        ? "done"
        : "none";
  };

  it("stays in Done while not seen, even when old", () => {
    expect(
      where(feed([doneCard(NOW - 3 * DONE_FRESH_MS)], { seenAt: NOW - 4 * DONE_FRESH_MS })),
    ).toBe("done");
  });

  it("stays in Done for 24 h after it was done, even when seen", () => {
    expect(where(feed([doneCard(NOW - DONE_FRESH_MS + MIN)], { seenAt: NOW }))).toBe("done");
  });

  it("folds into Done earlier once seen and 24 h old", () => {
    const f = feed([doneCard(NOW - DONE_FRESH_MS)], { seenAt: NOW - DONE_FRESH_MS });
    expect(where(f)).toBe("earlier");
    const out = html(f);
    expect(out).toContain("data-tasks-earlier");
    expect(out).toContain("Done earlier (1)");
    expect(out).not.toContain('data-tasks-card="d"');
    expect(html(f, { openEarlier: true })).toContain('data-tasks-card="d"');
  });
});

describe("dismissed", () => {
  it("is only in its fold, with Restore", () => {
    const f = feed([
      card({ id: "x", state: "needs-you", dismissedAt: NOW - MIN }),
      card({ id: "g" }),
    ]);
    const out = html(f);
    expect(out).not.toContain('data-tasks-card="x"');
    expect(out).not.toContain('data-tasks-section="needs-you"');
    expect(out).toContain("Dismissed (1)");
    expect(out).toContain("data-tasks-dismissed-open");
    expect(out).not.toContain("data-tasks-restore");
    expect(html(f, { openDismissed: true })).toContain('data-tasks-restore="x"');
  });

  it("leaves an Undo line where a just-dismissed card was", () => {
    const f = feed([
      card({ id: "a", changedAt: NOW - MIN }),
      card({ id: "x", dismissedAt: NOW }),
      card({ id: "b", changedAt: NOW - H }),
    ]);
    const out = html(f, { undo: "x" });
    expect(out).toContain('data-tasks-undo="x"');
    expect(out).toContain("Dismissed");
    expect(out).not.toContain("Dismissed (");
    expect(out.indexOf('data-tasks-card="a"')).toBeLessThan(out.indexOf('data-tasks-undo="x"'));
    expect(out.indexOf('data-tasks-undo="x"')).toBeLessThan(out.indexOf('data-tasks-card="b"'));
  });
});

describe("steps", () => {
  it("shows three open steps then +N more", () => {
    const steps = Array.from({ length: 5 }, (_, i) =>
      step({ id: `s${i + 1}`, label: `Step ${i + 1}` }),
    );
    const out = html(feed([card({ steps })]));
    expect(count(out, 'class="ts ts--going')).toBe(3);
    expect(out).toContain('data-tasks-steps-more="t-1">+2 more');
    expect(
      count(html(feed([card({ steps })]), { openSteps: ["t-1"] }), 'class="ts ts--going'),
    ).toBe(5);
  });

  it("shows a repeat ask as a completed / remaining checklist by default", () => {
    const steps = [
      step({ id: "s1", state: "done", label: "Old one" }),
      step({ id: "s2", state: "done" }),
      step({ id: "s3", label: "Still open" }),
    ];
    const out = html(feed([card({ steps })]));
    expect(out).toContain("2/3");
    expect(out).toContain("Remaining");
    expect(out).toContain("Completed");
    expect(out).toContain("Old one");
    expect(out.indexOf("Still open")).toBeLessThan(out.indexOf("Old one"));
    expect(out).not.toContain("data-tasks-done-open");
  });

  it("folds completed steps past three behind +N more done", () => {
    const steps = [
      ...Array.from({ length: 5 }, (_, i) =>
        step({ id: `d${i}`, state: "done", label: `Done ${i}` }),
      ),
      step({ id: "o" }),
    ];
    const out = html(feed([card({ steps })]));
    expect(out).toContain('data-tasks-done-open="t-1"');
    expect(out).toContain("✓ 2 more done");
    expect(out).not.toContain("Done 4");
    expect(html(feed([card({ steps })]), { openDone: ["t-1"] })).toContain("Done 4");
  });

  it("keeps a single result minimal: no checklist, its row only while unfinished", () => {
    const going = html(feed([card()]));
    expect(going).not.toContain("tc-check");
    expect(count(going, 'class="ts ts--going')).toBe(1);
    const proved = html(
      feed([
        card({
          state: "done",
          doneAt: NOW - MIN,
          steps: [step({ state: "done", proof: "Sent to the printer" })],
        }),
      ]),
    );
    expect(proved).not.toContain("tc-steps");
    expect(proved).toContain("✓ 1 of 1 verified");
  });

  it("puts an Auto-remind note button on each unfinished step only", () => {
    const out = html(
      feed([
        card({
          steps: [
            step({ id: "s1" }),
            step({ id: "s2", state: "done", proof: "ok" }),
            step({ id: "s3", state: "parked", waitsFor: "Ana" }),
          ],
        }),
      ]),
    );
    expect(count(out, "data-tasks-note=")).toBe(2);
    expect(out).toContain('data-tasks-note="t-1" data-step-id="s1"');
    expect(out).toContain('data-tasks-note="t-1" data-step-id="s3"');
    expect(out).not.toContain('data-step-id="s2"');
    // Reminder links (tasks-actions.ts) open a card and step: every step row is a target.
    expect(out).toContain('data-tasks-step="s1" data-card-id="t-1"');
    expect(out).toMatch(
      /<button type="button" class="ts-note"[^>]*aria-label="Auto-remind note for [^"]+"/,
    );
  });

  it("adds the Daa checkbox next to a real inline decision only", () => {
    const need = (id: string) => (id === "p-1" ? `<button class="choice-btn">Yes</button>` : "");
    const c = card({
      id: "c9",
      state: "needs-you",
      steps: [
        step({ id: "s1", state: "needs-you", need: "p-1" }),
        step({ id: "s2", state: "needs-you", need: "p-2" }),
      ],
    });
    const out = html(feed([c]), {}, need);
    expect(count(out, "data-tasks-daa=")).toBe(1);
    expect(out).toMatch(
      /<label class="ts-daa"><input type="checkbox" data-tasks-daa="p-1" data-card-id="c9" data-step-id="s1"><span>Daa · Jarvis, you decide<\/span><\/label>/,
    );
    expect(html(feed([c]))).not.toContain("data-tasks-daa");
  });

  it("says asked 2× and the dropped level", () => {
    const out = html(
      feed([
        card({
          state: "dropped",
          steps: [
            step({ id: "s1", asked: 2 }),
            step({ id: "s2", dropped: { quietMs: 40 * MIN, level: "amber" } }),
            step({ id: "s3", dropped: { quietMs: 3 * H, level: "red" } }),
          ],
        }),
      ]),
    );
    expect(out).toContain("asked 2×");
    expect(out).toContain('ts-drop--amber">slow · quiet 40 min');
    expect(out).toContain('ts-drop--red">dropped · quiet 3 h');
    expect(html(feed([card()]))).not.toContain("asked 1×");
  });

  it("uses needHtml only for a needs-you step", () => {
    const seen: string[] = [];
    const need = (id: string) => {
      seen.push(id);
      return id === "p-1" ? `<button class="choice-btn">Yes</button>` : "";
    };
    const out = html(
      feed([
        card({
          state: "needs-you",
          steps: [
            step({ id: "s1", state: "needs-you", need: "p-1" }),
            step({ id: "s2", state: "going", need: "p-2" }),
            step({ id: "s3", state: "needs-you", need: "p-3" }),
          ],
        }),
      ]),
      {},
      need,
    );
    expect(seen).toEqual(["p-1", "p-3"]);
    expect(count(out, "ts-need")).toBe(1);
    expect(out).toContain(`<button class="choice-btn">Yes</button>`);
  });
});

describe("card", () => {
  it("draws a parked card as one line until tapped", () => {
    const c = card({
      state: "parked",
      steps: [step({ state: "parked", waitsFor: "the plumber's quote" })],
    });
    const out = html(feed([c]));
    expect(out).toContain("tc--line");
    expect(out).toContain("waits for the plumber's quote");
    expect(out).not.toContain("data-tasks-dismiss");
    expect(html(feed([c]), { openCard: "t-1" })).toContain("data-tasks-dismiss");
  });

  it("opens details: words, ticket, proof, step Discuss, Full answer of the newest ticket", () => {
    const c = card({
      steps: [
        step({ id: "s1", state: "done", proof: "Outline saved", changedAt: NOW - 2 * H }),
        step({
          id: "s2",
          ticket: { key: "agent:main:t-beta", title: "Seeds" },
          changedAt: NOW - MIN,
        }),
        step({ id: "s3", ticket: null, changedAt: NOW }),
      ],
    });
    expect(html(feed([c]))).not.toContain("data-tasks-full");
    const out = html(feed([c]), { openCard: "t-1" });
    expect(out).toContain("Please draft an outline");
    expect(out).toContain("Outline saved");
    expect(out).toContain('data-tasks-discuss-step="t-1:s2"');
    expect(out).toContain('data-tasks-full="agent:main:t-beta"');
    expect(
      html(feed([card({ steps: [step({ ticket: null })] })]), { openCard: "t-1" }),
    ).not.toContain("data-tasks-full");
  });

  it("has the face, link, dismiss and discuss attributes and the family edge", () => {
    const out = html(
      feed([
        card({
          family: "garden",
          new: true,
          link: { kind: "doc", label: "Open the plan", href: "/home/x/plan.pdf" },
        }),
      ]),
    );
    for (const a of [
      'data-tasks-card="t-1"',
      'data-tasks-link="t-1"',
      'data-tasks-dismiss="t-1"',
      'data-tasks-discuss="t-1"',
    ]) {
      expect(out).toContain(a);
    }
    expect(out).toContain("--family: #2e8b57");
    expect(out).toContain('class="tc-new"');
    expect(out).toContain("data-tasks-back");
    expect(out).toContain('data-tasks-scope="all"');
  });

  it("says the time once, as he would", () => {
    expect(cardTime(NOW - 12 * MIN, NOW, false)).toBe("12 min");
    expect(cardTime(new Date(2026, 11, 11, 14, 5).getTime(), NOW, false)).toBe("since 14:05");
    expect(cardTime(new Date(2026, 11, 11, 14, 5).getTime(), NOW, true)).toBe("14:05");
    expect(cardTime(new Date(2026, 11, 8, 9, 0).getTime(), NOW, false)).toBe("Tue");
    expect(cardTime(new Date(2026, 10, 2, 9, 0).getTime(), NOW, false)).toBe("2 Nov");
  });
});

describe("buttons and the moved mark", () => {
  it("draws Dismiss, Discuss and each step's Discuss as real buttons with their data", () => {
    const c = card({ steps: [step({ id: "s1" }), step({ id: "s2", label: "Order the seeds" })] });
    const face = html(feed([c]));
    expect(face).toMatch(
      /<button type="button" class="tc-btn tc-dismiss" data-tasks-dismiss="t-1" aria-label="Dismiss [^"]+">Dismiss<\/button>/,
    );
    expect(face).toMatch(
      /<button type="button" class="tc-btn tc-discuss" data-tasks-discuss="t-1" aria-label="Discuss [^"]+">Discuss<\/button>/,
    );
    expect(face).not.toContain("data-tasks-discuss-step");
    const open = html(feed([c]), { openCard: "t-1" });
    for (const id of ["s1", "s2"]) {
      expect(open).toContain(
        `<button type="button" class="tc-btn tc-discuss td-discuss" data-tasks-discuss-step="t-1:${id}"`,
      );
    }
    expect(open).toContain('aria-label="Discuss Order the seeds"');
  });

  it("knows where each card sits: section, done earlier, dismissed", () => {
    const f = feed([
      card({ id: "a", state: "needs-you" }),
      card({
        id: "b",
        state: "done",
        doneAt: NOW - 3 * 86_400_000,
        changedAt: NOW - 3 * 86_400_000,
        steps: [step({ state: "done", proof: "ok" })],
      }),
      card({ id: "c", dismissedAt: NOW - MIN }),
    ]);
    expect(tasksCardSections(f, { now: NOW })).toEqual({
      a: "needs-you",
      b: "earlier",
      c: "dismissed",
    });
  });

  it("marks a card whose section changed since the last paint, once", () => {
    const f = feed([card({ id: "a", state: "going" }), card({ id: "b", state: "going" })]);
    const moved = html(f, { prevSections: { a: "needs-you", b: "going" } });
    expect(count(moved, "data-tasks-moved")).toBe(1);
    expect(moved).toMatch(/data-tasks-card="a" data-tasks-moved/);
    const again = html(f, { prevSections: tasksCardSections(f, { now: NOW }) });
    expect(again).not.toContain("data-tasks-moved");
    expect(html(f)).not.toContain("data-tasks-moved");
    expect(html(f, { prevSections: {} })).not.toContain("data-tasks-moved");
  });
});

describe("escaping", () => {
  it("keeps the feed's text as text", () => {
    const bad = "<script>alert(1)</script>";
    const c = card({
      id: 'x"><img src=1>',
      title: bad,
      line: bad,
      link: { kind: "doc", label: bad, href: `https://example.test/"><script>` },
      steps: [step({ label: bad, ask: bad, state: "needs-you", proof: bad, waitsFor: bad })],
    });
    const out = html(feed([c]), { openCard: c.id });
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("never writes an href attribute", () => {
    const out = html(
      feed([card({ link: { kind: "page", label: "Open", href: "https://example.test" } })]),
    );
    expect(out).not.toMatch(/\shref=/);
  });
});

describe("outcomes", () => {
  it("reads outcome and reason from the feed and drops unknown outcomes", () => {
    const f = parseTasksFeed({
      v: 1,
      cards: [
        { ...card({ id: "a" }), outcome: "blocked", reason: "No key for the printer" },
        { ...card({ id: "b" }), outcome: "flying" },
        {
          ...card({ id: "c" }),
          steps: [{ ...step(), outcome: "decision", reason: "Two quotes" }],
        },
      ],
    })!;
    expect(f.cards[0].outcome).toBe("blocked");
    expect(f.cards[0].reason).toBe("No key for the printer");
    expect(f.cards[1].outcome).toBeNull();
    expect(f.cards[2].steps[0].outcome).toBe("decision");
    expect(f.cards[2].steps[0].reason).toBe("Two quotes");
  });

  it("maps each outcome to its section, label and the badge", () => {
    const pairs = [
      ["decision", "needs-you", "Your call"],
      ["blocked", "dropped", "Blocked"],
      ["review", "parked", "To check"],
      ["running", "going", "Running"],
    ] as const;
    for (const [o, sec, label] of pairs) {
      const c = card({ id: o, outcome: o });
      expect(cardSection(c)).toBe(sec);
      const out = html(feed([c]));
      expect(out).toContain(`data-tasks-section="${sec}"`);
      expect(out).toContain(`data-tasks-outcome="${o}"`);
      expect(out).toContain(`</span>${label}</span>`);
    }
    expect(tasksBadge(feed([card({ outcome: "blocked" })])).dot).toBe("red");
    expect(tasksBadge(feed([card({ outcome: "decision" })])).dot).toBe("gold");
    expect(tasksBadge(feed([card({ state: "needs-you", outcome: "running" })])).dot).toBeNull();
  });

  it("never says Verified without a checked proof on every ask", () => {
    const one = step({ id: "s1", state: "done", proof: "Printed" });
    const two = step({ id: "s2", state: "done", proof: null });
    const half = card({ outcome: "verified", steps: [one, two] });
    expect(cardOutcome(half)).toBe("review");
    expect(cardSection(half)).toBe("parked");
    const out = html(feed([half]));
    expect(out).not.toContain(`data-tasks-outcome="verified"`);
    expect(out).toContain("✓ 1 of 2 verified");
    expect(cardOutcome(card({ outcome: "verified", steps: [] }))).toBe("review");
    expect(cardOutcome(card({ state: "done", steps: [two] }))).toBe("review");
    const full = card({ outcome: "verified", doneAt: NOW - MIN, steps: [one] });
    expect(cardOutcome(full)).toBe("verified");
    expect(html(feed([full]))).toContain(`data-tasks-outcome="verified"`);
    const s = html(feed([card({ steps: [step({ outcome: "verified" }), step({ id: "s2" })] })]));
    expect(s).toContain("ts-out--review");
    expect(s).not.toContain("ts-out--verified");
  });

  it("shows the blocker and the next action first on a blocked card", () => {
    const out = html(
      feed([
        card({
          outcome: "blocked",
          reason: "The plotter is offline",
          steps: [
            step({ id: "s1", state: "done", proof: "ok", label: "Draw it" }),
            step({ id: "s2", label: "Print the plan" }),
          ],
        }),
      ]),
    );
    expect(out).toContain("<dt>Blocked by</dt><dd>The plotter is offline</dd>");
    expect(out).toContain("<dt>Next</dt><dd>Print the plan</dd>");
    expect(out.indexOf("tc-block")).toBeLessThan(out.indexOf("tc-line"));
    const fromStep = html(
      feed([
        card({
          outcome: "blocked",
          steps: [step({ outcome: "blocked", reason: "Waiting on the key", label: "Log in" })],
        }),
      ]),
    );
    expect(fromStep).toContain("<dd>Waiting on the key</dd>");
    // One ask: its step row says it, so no "Next" row and no step sentence repeat it.
    expect(fromStep).not.toContain("<dt>Next</dt>");
    expect(count(fromStep, ">Log in<")).toBe(1);
    expect(fromStep).not.toContain("tc-line--step");
  });

  it("falls back to the specific step when the line is blank or stale", () => {
    const blank = html(feed([card({ line: "", steps: [step({ label: "Sketch the beds" })] })]));
    expect(blank).toContain('tc-line tc-line--step">Sketch the beds');
    const stale = html(
      feed([
        card({
          line: "Old news",
          lineAt: NOW - 5 * H,
          steps: [step({ label: "Order seeds", reason: "shop opens 9:00", changedAt: NOW - MIN })],
        }),
      ]),
    );
    expect(stale).not.toContain("Old news");
    expect(stale).toContain("Order seeds: shop opens 9:00");
    const fresh = html(feed([card()]));
    expect(fresh).toContain('<p class="tc-line">The outline is half written.</p>');
  });

  it("escapes reasons and the ids in the new attributes", () => {
    const bad = "<script>x</script>";
    const out = html(
      feed([
        card({
          id: 'c"><b>',
          outcome: "decision",
          reason: bad,
          line: "",
          steps: [step({ id: 's"<i>', state: "needs-you", need: 'n"<u>', reason: bad })],
        }),
      ]),
      { openCard: 'c"><b>' },
      () => "<button>Ok</button>",
    );
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("<b>");
    expect(out).not.toContain("<i>");
    expect(out).not.toContain("<u>");
    expect(out).toContain('data-tasks-daa="n&quot;&lt;u&gt;"');
  });
});

describe("linkTarget", () => {
  const t = (href: string) => linkTarget({ kind: "doc", label: "x", href });
  it("tells a path from a URL", () => {
    expect(t("/home/someone/notes/plan.pdf")).toEqual({
      open: "path",
      path: "/home/someone/notes/plan.pdf",
    });
    expect(t("~/notes/plan.md")).toEqual({ open: "path", path: "~/notes/plan.md" });
    expect(t("/tmp/out.png")).toEqual({ open: "path", path: "/tmp/out.png" });
    expect(t("https://example.test/a")).toEqual({ open: "url", url: "https://example.test/a" });
    expect(t("http://example.test")).toEqual({ open: "url", url: "http://example.test" });
    expect(t("/tinker/apps/sketch")).toEqual({ open: "url", url: "/tinker/apps/sketch" });
    expect(t("/api/files?x=1")).toEqual({ open: "url", url: "/api/files?x=1" });
    expect(t("/tinkerbell/x")).toEqual({ open: "path", path: "/tinkerbell/x" });
  });
});

describe("phone", () => {
  it("marks the board one column on the phone", () => {
    expect(html(feed([card()]), { phone: true })).toContain(
      'class="tasks-board tasks-board--phone"',
    );
    expect(html(feed([card()]))).toContain('class="tasks-board"');
  });
});

describe("layout correction 2026-12-13", () => {
  const proved = (id: string) => step({ id, state: "done", proof: "shot", need: null });
  it("never calls an unchecked legacy card Verified or counts its proofs", () => {
    const c = card({ state: "done", unchecked: true, steps: [proved("s1"), proved("s2")] });
    expect(cardOutcome(c)).toBe("review");
    expect(cardSection(c)).toBe("parked");
    const out = html(feed([c]), {});
    expect(out).not.toContain("tc--o-verified");
    expect(out).not.toContain("verified</span>");
    const checked = card({ state: "done", unchecked: false, steps: [proved("s1"), proved("s2")] });
    expect(cardOutcome(checked)).toBe("verified");
  });
  it("draws every filter chip on the phone, To check and Verified included", () => {
    const cards = [
      card({ id: "a", state: "needs-you" }),
      card({ id: "b", state: "dropped" }),
      card({ id: "c", state: "going" }),
      card({ id: "d", state: "parked", steps: [step({ state: "parked" })] }),
      card({ id: "e", state: "done", doneAt: NOW - MIN, steps: [proved("s1")] }),
    ];
    const out = html(feed(cards), { phone: true });
    for (const s of ["needs-you", "dropped", "going", "parked", "done"]) {
      expect(out).toContain(`tp-chip--${s}`);
    }
    expect(out).toContain("To check <span");
    expect(out).toContain("Verified <span");
  });
  it("shows no raw need id in the board's visible text", () => {
    const c = card({ state: "needs-you", steps: [step({ state: "needs-you", need: "p-4242" })] });
    const out = html(feed([c]), {}, () => `<button>Yes</button>`);
    const text = out.replace(/<[^>]*>/g, " ");
    expect(text).not.toContain("p-4242");
  });
});
