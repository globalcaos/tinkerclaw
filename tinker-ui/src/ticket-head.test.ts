import { describe, expect, it } from "vitest";
import {
  dayMonth,
  NO_PLAN_TO_CHART,
  parsePlanFolds,
  PLAN_ROWS_MAX,
  planBlockHtml,
  planBlockView,
  planCount,
  planFoldedByDefault,
  planIsOpen,
  planRows,
  serializePlanFolds,
  SLEEP_HINT,
  ticketBarHtml,
  type TicketBarInputs,
  ticketBarState,
  ticketCompactView,
  type TicketPlan,
  type TicketPlanStep,
  ticketSubHtml,
  ticketSubWords,
  type TicketSubFacts,
  TICKET_PLAN_FOLDS_CHOICE,
  withPlanFold,
} from "./ticket-head.js";
import { gaugeOf } from "./tickets-rail.js";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Noon, so the day is the same in every clock zone the tests run in.
const NOV_30 = new Date(2026, 10, 30, 12, 0, 0).getTime();

const facts = (over: Partial<TicketSubFacts> = {}): TicketSubFacts => ({
  areaName: "Work",
  openedAt: NOV_30,
  model: "Opus 4.5",
  ctx: 0.613,
  ...over,
});

describe("the subtitle", () => {
  it("says every fact it knows, in order, joined by a middle dot", () => {
    expect(ticketSubWords(facts())).toEqual([
      "Work",
      "open since 30 Nov",
      "Opus 4.5",
      "context 61 %",
    ]);
    expect(ticketSubHtml(facts(), esc)).toBe("Work · open since 30 Nov · Opus 4.5 · context 61 %");
  });

  it("is empty when nothing is known", () => {
    const none = { areaName: null, openedAt: null, model: null, ctx: null };
    expect(ticketSubWords(none)).toEqual([]);
    expect(ticketSubHtml(none, esc)).toBe("");
  });

  it("leaves out each fact that is unknown", () => {
    expect(ticketSubWords(facts({ areaName: null }))).toEqual([
      "open since 30 Nov",
      "Opus 4.5",
      "context 61 %",
    ]);
    expect(ticketSubWords(facts({ areaName: "  " }))[0]).toBe("open since 30 Nov");
    expect(ticketSubWords(facts({ openedAt: null }))).toEqual(["Work", "Opus 4.5", "context 61 %"]);
    expect(ticketSubWords(facts({ openedAt: 0 }))).toEqual(["Work", "Opus 4.5", "context 61 %"]);
    expect(ticketSubWords(facts({ openedAt: Number.NaN }))).toEqual([
      "Work",
      "Opus 4.5",
      "context 61 %",
    ]);
    expect(ticketSubWords(facts({ model: null }))).toEqual([
      "Work",
      "open since 30 Nov",
      "context 61 %",
    ]);
    expect(ticketSubWords(facts({ ctx: null }))).toEqual(["Work", "open since 30 Nov", "Opus 4.5"]);
  });

  it("gives the same context number as the rail's gauge", () => {
    for (const ctx of [0, 0.004, 0.5, 0.995, 1.4]) {
      expect(ticketSubWords(facts({ ctx })).at(-1)).toBe(`context ${gaugeOf(ctx)} %`);
    }
    expect(ticketSubWords(facts({ ctx: 1.4 })).at(-1)).toBe("context 100 %");
  });

  it("writes the day and the short month", () => {
    expect(dayMonth(new Date(2026, 0, 4, 12).getTime())).toBe("4 Jan");
    expect(dayMonth(NOV_30)).toBe("30 Nov");
  });

  it("escapes an area name that holds HTML", () => {
    expect(ticketSubHtml(facts({ areaName: "<b>Work</b>" }), esc)).toContain(
      "&lt;b&gt;Work&lt;/b&gt;",
    );
  });
});

const bar = (over: Partial<TicketBarInputs> = {}): TicketBarInputs => ({
  chain: null,
  gantt: { available: true, open: false },
  compact: { disabled: false, title: "Summarise the conversation.", armed: false },
  canSleep: true,
  ...over,
});

describe("the bar", () => {
  it("Slave is on for the master of a chain", () => {
    const s = ticketBarState(bar({ chain: { role: "master" } }));
    expect(s.slave).toMatchObject({ on: true, disabled: false });
    expect(s.slaveOf).toBeNull();
    expect(ticketBarHtml(s, esc)).toContain('data-th-act="slave"');
    expect(ticketBarHtml(s, esc)).toMatch(
      /role="switch" aria-checked="true"[^>]*data-th-act="slave"/,
    );
  });

  it("a slave gets no switch, a muted line naming its master instead", () => {
    const s = ticketBarState(bar({ chain: { role: "slave", masterTitle: "Test runner" } }));
    expect(s.slave).toBeNull();
    expect(s.slaveOf).toBe("Test runner");
    const html = ticketBarHtml(s, esc);
    expect(html).not.toContain('data-th-act="slave"');
    expect(html).toContain('<span class="th-slave-of">slave of <b>Test runner</b></span>');
  });

  it("Slave is off for a chat in no chain", () => {
    const s = ticketBarState(bar());
    expect(s.slave).toMatchObject({ on: false, disabled: false });
    expect(ticketBarHtml(s, esc)).toMatch(/aria-checked="false"[^>]*data-th-act="slave"/);
  });

  it("Gantt is disabled with its hint when there is nothing to chart", () => {
    const s = ticketBarState(bar({ gantt: { available: false, open: false } }));
    expect(s.gantt).toEqual({ on: false, disabled: true, hint: NO_PLAN_TO_CHART });
    expect(NO_PLAN_TO_CHART).toBe("No plan to chart yet");
    expect(ticketBarHtml(s, esc)).toMatch(
      /aria-disabled="true" data-th-act="gantt" data-hint="No plan to chart yet"/,
    );
  });

  it("Gantt follows its chart: on while it covers the chat", () => {
    expect(ticketBarState(bar({ gantt: { available: true, open: true } })).gantt).toMatchObject({
      on: true,
      disabled: false,
      hint: "Back to the chat",
    });
    expect(ticketBarState(bar()).gantt).toMatchObject({ on: false, disabled: false });
  });

  it("Compact passes the context panel's disabled reason through as its hint", () => {
    const s = ticketBarState(
      bar({
        compact: {
          disabled: true,
          reason: "a compaction is already running on this session",
          title: "whatever",
          armed: false,
        },
      }),
    );
    expect(s.compact).toEqual({
      disabled: true,
      label: "Compact",
      hint: "Unavailable: a compaction is already running on this session.",
    });
    expect(ticketBarHtml(s, esc)).toContain(
      `data-th-act="compact" aria-disabled="true" data-hint="Unavailable: a compaction is already running on this session."`,
    );
  });

  it("Compact's repaint and the bar give the same view", () => {
    const c = {
      disabled: true,
      reason: "no session is attached to this tab",
      title: "t",
      armed: false,
    };
    expect(ticketCompactView(c)).toEqual(ticketBarState(bar({ compact: c })).compact);
    expect(ticketCompactView({ disabled: true, title: "only a title", armed: false }).hint).toBe(
      "only a title",
    );
  });

  it("Compact enabled says what it does, and asks once when armed", () => {
    expect(ticketBarState(bar()).compact).toEqual({
      disabled: false,
      label: "Compact",
      hint: "Summarise the conversation.",
    });
    expect(
      ticketBarState(bar({ compact: { disabled: false, title: "t", armed: true } })).compact.label,
    ).toBe("Sure?");
  });

  it("Sleep closes the tab, never on Main's own chat", () => {
    const s = ticketBarState(bar());
    expect(s.sleep?.hint).toBe(SLEEP_HINT);
    expect(SLEEP_HINT).toBe("Close the tab. The chat is kept; a click in Asleep wakes it.");
    expect(ticketBarHtml(s, esc)).toContain('data-th-act="sleep"');
    const main = ticketBarState(bar({ canSleep: false }));
    expect(main.sleep).toBeNull();
    expect(ticketBarHtml(main, esc)).not.toContain('data-th-act="sleep"');
  });

  it("escapes a master's title that holds HTML", () => {
    const html = ticketBarHtml(
      ticketBarState(bar({ chain: { role: "slave", masterTitle: '<img src=x onerror="1">' } })),
      esc,
    );
    expect(html).toContain("&lt;img src=x onerror=&quot;1&quot;&gt;");
    expect(html).not.toContain("<img");
  });
});

const step = (status: TicketPlanStep["status"], title = "step", note?: string): TicketPlanStep => ({
  status,
  title,
  ...(note === undefined ? {} : { note }),
});
const plan = (
  steps: TicketPlanStep[],
  status: TicketPlan["status"] = "in_progress",
): TicketPlan => ({
  status,
  steps,
});

describe("the plan block", () => {
  it("one row per step: mark, title, note when it has one", () => {
    const rows = planRows([
      step("done", "Read the price list", "three suppliers"),
      step("in_progress", "Draft the offer"),
      step("pending", "Send it", "   "),
      step("error", "Check freight", "the carrier did not answer"),
    ]);
    expect(rows).toEqual([
      { mark: "done", title: "Read the price list", note: "three suppliers" },
      { mark: "doing", title: "Draft the offer", note: null },
      { mark: "todo", title: "Send it", note: null },
      { mark: "error", title: "Check freight", note: "the carrier did not answer" },
    ]);
    const html = planBlockHtml(planBlockView(plan([step("done", "A", "note A")]), false)!, esc);
    expect(html).toContain('<span class="th-step-note" data-hint="note A">note A</span>');
  });

  it("counts the done steps", () => {
    expect(planCount([step("done"), step("done"), step("in_progress"), step("pending")])).toEqual({
      done: 2,
      total: 4,
    });
    const v = planBlockView(plan([step("done"), step("in_progress"), step("pending")]), undefined)!;
    expect(planBlockHtml(v, esc)).toContain('<span class="th-count">1 of 3 done</span>');
  });

  it(`shows ${PLAN_ROWS_MAX} rows at most, then the list scrolls inside the block`, () => {
    const eight = Array.from({ length: PLAN_ROWS_MAX }, () => step("pending"));
    expect(planBlockView(plan(eight), undefined)!.scrolls).toBe(false);
    const twelve = Array.from({ length: 12 }, () => step("pending"));
    const v = planBlockView(plan(twelve), undefined)!;
    expect(v.scrolls).toBe(true);
    expect(v.rows).toHaveLength(12);
    const html = planBlockHtml(v, esc);
    expect(html).toContain('class="th-steps th-steps--scroll"');
    expect(html.match(/<li /g)).toHaveLength(12);
  });

  it("is open by default while a step is in progress, folded when every step is done", () => {
    expect(planFoldedByDefault([step("done"), step("in_progress")])).toBe(false);
    expect(planFoldedByDefault([step("pending"), step("pending")])).toBe(false);
    expect(planFoldedByDefault([step("done"), step("done")])).toBe(true);
    expect(planBlockView(plan([step("done"), step("in_progress")]), undefined)!.folded).toBe(false);
    const done = planBlockView(plan([step("done"), step("done")], "done"), undefined)!;
    expect(done.folded).toBe(true);
    const html = planBlockHtml(done, esc);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("▸");
    expect(html).not.toContain("<ol");
  });

  it("the person's fold wins over the default", () => {
    expect(planBlockView(plan([step("in_progress")]), true)!.folded).toBe(true);
    expect(planBlockView(plan([step("done")]), false)!.folded).toBe(false);
  });

  it("no plan, an aborted one or one with no steps: no block", () => {
    expect(planIsOpen(null)).toBe(false);
    expect(planIsOpen(undefined)).toBe(false);
    expect(planIsOpen(plan([step("done")], "aborted"))).toBe(false);
    expect(planIsOpen(plan([]))).toBe(false);
    expect(planBlockView(null, undefined)).toBeNull();
    expect(planBlockView(plan([]), true)).toBeNull();
    expect(planIsOpen(plan([step("done")], "done"))).toBe(true);
  });

  it("escapes a title and a note that hold HTML", () => {
    const html = planBlockHtml(
      planBlockView(plan([step("in_progress", "<script>x</script>", '"><img src=x>')]), undefined)!,
      esc,
    );
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(html).toContain('data-hint="&quot;&gt;&lt;img src=x&gt;"');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
  });
});

describe("the fold, kept per chat", () => {
  it("is a ui-state choice of its own", () => {
    expect(TICKET_PLAN_FOLDS_CHOICE).toBe("ticket:plan-folds");
  });

  it("reads only booleans from a JSON object", () => {
    expect(parsePlanFolds('{"a":true,"b":false,"c":1,"":true}')).toEqual({ a: true, b: false });
    expect(parsePlanFolds("[]")).toEqual({});
    expect(parsePlanFolds("not json")).toEqual({});
  });

  it("keeps a choice that differs from the default and drops one that agrees", () => {
    let folds = withPlanFold({}, "k1", true, false);
    expect(folds).toEqual({ k1: true });
    folds = withPlanFold(folds, "k1", false, false);
    expect(folds).toEqual({});
    expect(serializePlanFolds(folds)).toBe("{}");
    folds = withPlanFold(folds, "k2", false, true);
    expect(serializePlanFolds(folds)).toBe('{"k2":false}');
  });

  it("keeps the newest choices, the oldest go first", () => {
    let folds: Record<string, boolean> = {};
    for (const k of ["a", "b", "c", "d"]) {
      folds = withPlanFold(folds, k, true, false, 3);
    }
    expect(Object.keys(folds)).toEqual(["b", "c", "d"]);
    folds = withPlanFold(folds, "b", true, false, 3);
    expect(Object.keys(folds)).toEqual(["c", "d", "b"]);
  });
});

describe("the bar while the rail is on screen (§5.8BI)", () => {
  it("keeps Compact and leaves the switches and Sleep to the card", () => {
    const s = ticketBarState(bar({ chain: { role: "master" }, onCard: true }));
    expect(s.slave).toBeNull();
    expect(s.slaveOf).toBeNull();
    expect(s.gantt).toBeNull();
    expect(s.sleep).toBeNull();
    const html = ticketBarHtml(s, esc);
    expect(html).toContain('data-th-act="compact"');
    expect(html).not.toContain('data-th-act="slave"');
    expect(html).not.toContain('data-th-act="gantt"');
    expect(html).not.toContain('data-th-act="sleep"');
    expect(html).not.toContain("th-slave-of");
  });

  it("still names a slave's master: those are words, not a switch", () => {
    const s = ticketBarState(
      bar({ chain: { role: "slave", masterTitle: "Test runner" }, onCard: true }),
    );
    expect(ticketBarHtml(s, esc)).toContain("slave of <b>Test runner</b>");
  });

  it("is today's bar when the rail is not on screen", () => {
    const off = ticketBarState(bar({ chain: { role: "master" }, onCard: false }));
    const none = ticketBarState(bar({ chain: { role: "master" } }));
    expect(off).toEqual(none);
    expect(off.gantt).not.toBeNull();
  });
});
