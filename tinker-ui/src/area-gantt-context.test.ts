import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTEXT_NOTE,
  contextClusters,
  contextCounts,
  contextKind,
  contextLines,
  contextRecover,
  contextShort,
  contextSize,
  contextWord,
  mountAreaGantt,
  type ContextEvent,
  type Lane,
} from "./area-gantt-chart.ts";

// Made-up chats only: this repo is public.
const ev = (at: number, over: Partial<ContextEvent> = {}): ContextEvent => ({
  at,
  action: "eviction",
  reason: "cache-cold",
  before: 120000,
  after: 40000,
  unit: "tokens",
  estimated: true,
  kept: { systemTokens: 9000 },
  removed: { toolResults: 4, trimmed: 1, cleared: 3, tokens: 80000 },
  recoverable: true,
  ...over,
});
// The compaction shape the publisher writes (C-feed-checks.md).
const comp = (at: number, over: Partial<ContextEvent> = {}): ContextEvent =>
  ev(at, {
    action: "compaction",
    reason: "cli-internal",
    estimated: false,
    removed: { toolResults: 6, toolResultTokens: 30000, conversationTokens: 50000 },
    ...over,
  });

describe("context words", () => {
  it("maps known words and keeps plain tokens", () => {
    expect(contextWord("eviction")).toBe("Old tool results dropped");
    expect(contextWord("cache-cold")).toBe("prompt cache gone cold");
    expect(contextWord("cli-internal")).toBe("the CLI's own compaction");
    expect(contextWord("tool_results")).toBe("tool results");
    expect(contextWord(null)).toBeNull();
    expect(contextWord("")).toBeNull();
  });
  it("never shows free text from a record", () => {
    expect(contextWord("rm -rf /home/x")).toBe("unlisted");
    expect(contextWord("/tmp/secret.txt")).toBe("unlisted");
    expect(contextWord("a".repeat(60))).toBe("unlisted");
    expect(contextWord("constructor")).toBe("constructor");
    expect(contextWord("__proto__")).toBe("unlisted");
  });
});

describe("unknown is not zero", () => {
  it("says unknown for null sizes, units and estimate status", () => {
    expect(contextSize(ev(0))).toBe("Size 120,000 → 40,000 tokens (estimate)");
    expect(contextSize(ev(0, { estimated: false }))).toMatch(/\(measured\)$/);
    expect(contextSize(ev(0, { estimated: null }))).toMatch(/estimate or measure unknown/);
    expect(contextSize(ev(0, { after: null }))).toMatch(/120,000 → unknown/);
    expect(contextSize(ev(0, { unit: null }))).toMatch(/units unknown/);
    expect(contextSize(ev(0, { before: null, after: null }))).toBe("Size before and after unknown");
  });
  it("says unknown for empty records and null counts, and keeps a real 0", () => {
    expect(contextCounts({})).toBe("unknown");
    expect(contextCounts(undefined)).toBe("unknown");
    expect(contextCounts({ toolResults: null, cleared: 0 })).toBe(
      "tool results unknown · replaced by a placeholder 0",
    );
    expect(contextCounts({ systemTokens: 9000, conversationTokens: null })).toBe(
      "system part ~9,000 tokens (estimated) · conversation unknown",
    );
  });
  it("says recoverability in three ways", () => {
    expect(contextRecover(true)).toMatch(/originals are kept/);
    expect(contextRecover(false)).toBe("Not recoverable");
    expect(contextRecover(null)).toBe("Recoverable: unknown");
  });
  it("gives full lines with reason, sizes, kept, removed and recoverability", () => {
    const lines = contextLines(ev(0, { reason: null, kept: {} }));
    expect(lines[0]).toMatch(/^Old tool results dropped · /);
    expect(lines).toContain("Why: not recorded");
    expect(lines).toContain("Kept: unknown");
    expect(lines).toContain(
      "Removed: tool results 4 · cut to head and tail 1 · replaced by a placeholder 3 · tool-result text ~80,000 tokens (estimated)",
    );
    expect(lines.join(" ")).not.toMatch(/sav|bill|cost|\$|€/i);
    expect(contextShort(comp(0))).toMatch(
      /compacted · the CLI's own compaction · Before \(whole prompt\): 120,000 tokens · After \(messages only\): 40,000 tokens \(measured\) · kept system part ~9,000 tokens \(estimated\) \(outside the after size\) · removed tool results 6 · tool-result text ~30,000 tokens \(estimated\) · conversation ~50,000 tokens \(estimated\) · recoverable/,
    );
    expect(CONTEXT_NOTE).toMatch(/not tokens billed or saved/);
  });
});

describe("freed", () => {
  it("shows freed with the event's estimate status and says eviction tokens once", () => {
    const e = ev(0, { freed: 80000 });
    const lines = contextLines(e).join("\n");
    expect(lines).toContain("Freed 80,000 tokens of context (estimate)");
    expect(lines).not.toContain("~80,000");
    const same = comp(0, { freed: 80000, beforeScope: "messages", afterScope: "messages" });
    expect(contextLines(same).join("\n")).toContain("Freed 80,000 tokens of context (measured)");
    expect(contextLines(comp(0, { freed: 80000 })).join("\n")).toContain("conversation ~50,000");
    expect(contextLines(ev(0)).join("\n")).not.toContain("Freed");
    expect(contextLines(ev(0)).join("\n")).toContain("~80,000");
  });
});

describe("size scopes", () => {
  const text = (e: ContextEvent) => `${contextLines(e).join("\n")}\n${contextShort(e)}`;
  // The auto compaction of 2026-12-13 20:00:43, figures only: whole prompt before, messages after.
  const old = comp(0, {
    reason: "auto",
    before: 366529,
    after: 30056,
    freed: 336473,
    estimated: false,
  });
  it("shows an old CLI record as two labelled sizes, with no difference", () => {
    const t = text(old);
    expect(t).toContain(
      "Before (whole prompt): 366,529 tokens · After (messages only): 30,056 tokens (measured)",
    );
    expect(t).not.toMatch(/→|freed|336,473|%|delta/i);
    expect(t).toContain("Kept: system part ~9,000 tokens (estimated) (outside the after size)");
  });
  it("leaves a manual record with nothing to tell by as unknown", () => {
    const t = text(comp(0, { reason: "manual", freed: 80000, kept: {}, removed: {} }));
    expect(t).toContain("Before (scope unknown): 120,000 tokens · After (scope unknown): 40,000");
    expect(t).not.toMatch(/→|freed/i);
    expect(text(comp(0, { reason: "manual" }))).toContain("Before (whole prompt)");
  });
  it("trusts explicit scopes over the fallback", () => {
    const same = comp(0, { beforeScope: "prompt", afterScope: "prompt", freed: 80000 });
    expect(text(same)).toContain("120,000 → 40,000 tokens");
    expect(text(same)).toContain("Freed 80,000");
    expect(text(same)).not.toContain("outside the after size");
    const half = ev(0, { beforeScope: "messages", afterScope: null, freed: 80000 });
    expect(text(half)).toContain("After (scope unknown): 40,000");
    expect(text(half)).not.toMatch(/→|freed/i);
    expect(text(half)).toContain("tool-result text ~80,000 tokens (estimated)");
  });
  it("calls the injected text an estimate and the tool results a count", () => {
    expect(contextCounts({ injectedTokens: 44695, toolResults: 6 })).toBe(
      "injected text ~44,695 tokens (estimated) · tool results 6",
    );
  });
});

describe("clusters", () => {
  it("joins near events and never merges equal ones", () => {
    const a = ev(1000),
      same = ev(1000),
      far = ev(9000, { action: "compaction" });
    const c = contextClusters([far, a, same], (t) => t / 100, 10);
    expect(c.map((k) => k.events.length)).toEqual([2, 1]);
    expect(c[0].events[0]).toBe(a);
    expect(c[0].events[1]).toBe(same);
    expect(contextKind(c[0].events)).toBe("eviction");
    expect(contextKind([a, far])).toBe("mixed");
  });
  it("chains events a few pixels apart into one mark", () => {
    const c = contextClusters([ev(0), ev(500), ev(1000), ev(5000)], (t) => t / 100, 6);
    expect(c.map((k) => k.events.length)).toEqual([3, 1]);
  });
});

describe("marks on the chart", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
    document.body.className = "";
  });
  const base = (over: Partial<Lane>): Lane => ({
    id: "x",
    kind: "ticket",
    title: "Paint the shed",
    state: "idle",
    domain: "paint",
    firstAt: 0,
    lastAt: 0,
    asks: [],
    segments: [],
    pending: [],
    ...over,
  });
  async function mount(phone = false, open: (s: string) => void = () => {}) {
    const now = Date.now(),
      h = 3600000;
    const seg = (s: number, e: number) => ({
      id: `s${s}`,
      ask: "a",
      start: s,
      end: e,
      status: "done",
      domain: "paint",
      summary: "",
      model: null,
      pictures: [],
      open: { session: "chat-2", turn: null },
    });
    const feed = {
      contract: 1,
      area: { name: "Home" },
      range: { from: now - 24 * h, to: now },
      domains: [{ id: "paint", name: "Paint", color: "#257de0", what: "", workedMs: 0 }],
      lanes: [
        base({
          id: "root",
          kind: "trunk",
          title: "Butler",
          domain: "",
          lastAt: now - 2 * h,
          segments: [seg(now - 5 * h, now - 2 * h)],
          contextEvents: [comp(now - 3 * h)],
        }),
        base({
          id: "busy",
          title: "Paint the shed",
          lastAt: now - 3 * h,
          segments: [seg(now - 6 * h, now - 3 * h)],
          contextEvents: [ev(now - 4 * h), ev(now - 4 * h)],
        }),
        // A chat with context events but no piece of work in the range still gets its row.
        // Real wire shape for a chat with only context events: no asks, no pieces, no last-work time.
        base({
          id: "quiet",
          title: "Sweep the porch",
          lastAt: null as unknown as number,
          asks: [{ origin: "owner", text: "sweep" }] as Lane["asks"],
          contextEvents: [ev(now - 1 * h, { freed: 80000 })],
        }),
        base({ id: "none", title: "Wash the car" }),
      ],
      links: [],
      totals: { running: 0, waitingOwner: 0, pending: 0, done: 1 },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => feed })),
    );
    if (phone) document.body.classList.add("phone");
    const host = document.createElement("div");
    document.body.append(host);
    const stop = mountAreaGantt(
      host,
      "home",
      () => ({}),
      (s) => open(s),
    );
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    return { stop, host };
  }
  it("draws every event on root, busy and no-piece lanes, one row each", async () => {
    const { stop, host } = await mount();
    const marks = [...host.querySelectorAll<HTMLElement>(".ag-ctx")];
    const byLane = (id: string) =>
      marks.filter((m) => m.dataset.lane === id).reduce((n, m) => n + Number(m.dataset.count), 0);
    expect(byLane("root")).toBe(1);
    expect(byLane("busy")).toBe(2);
    expect(byLane("quiet")).toBe(1);
    expect(marks.find((m) => m.dataset.lane === "busy")!.ariaLabel).toMatch(
      /2 dropped, .*2 events/,
    );
    expect(host.querySelectorAll(".ag-task").length).toBe(1);
    const rowsWithBars = [...host.querySelectorAll(".ag-row")].filter((r) =>
      r.querySelector(".ag-task"),
    );
    expect(rowsWithBars.every((r) => r.querySelectorAll(".ag-task").length === 1)).toBe(true);
    expect(host.textContent).toContain("Sweep the porch");
    expect(host.textContent).not.toContain("Wash the car");
    expect(host.textContent).not.toContain("Not started");
    expect(host.querySelector(".ag-key-ctx-eviction")?.textContent).toBe(
      "Old tool results dropped",
    );
    stop();
  });
  it("opens the card from the keyboard with both events and the space note", async () => {
    const { stop, host } = await mount();
    const mark = [...host.querySelectorAll<HTMLElement>(".ag-ctx")].find(
      (m) => m.dataset.lane === "busy",
    )!;
    mark.dispatchEvent(new Event("focus"));
    const tip = document.querySelector<HTMLElement>(".ag-tip")!;
    expect(tip.hidden).toBe(false);
    expect(tip.textContent).toContain("1 of 2");
    expect(tip.textContent).toContain("2 of 2");
    expect(tip.textContent).toContain("Removed: tool results 4");
    expect(tip.textContent).toContain("Why: prompt cache gone cold");
    expect(tip.textContent).toContain(CONTEXT_NOTE);
    stop();
  });
  it("pins a mark's card on click and closes it by Escape or a press outside", async () => {
    const { stop, host } = await mount();
    const mark = host.querySelector<HTMLElement>('.ag-ctx[data-lane="busy"]')!;
    const tip = () => document.querySelector<HTMLElement>(".ag-tip")!;
    mark.click();
    expect(tip().classList.contains("pinned")).toBe(true);
    expect(document.activeElement).toBe(tip());
    mark.dispatchEvent(new Event("pointerleave"));
    expect(tip().hidden).toBe(false);
    tip().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(tip().hidden).toBe(true);
    expect(document.activeElement).toBe(mark);
    mark.click();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(tip().hidden).toBe(true);
    stop();
  });
  it("shows the card on a touch tap, opens nothing, and Back closes it", async () => {
    // jsdom has no CSS.escape; the touch path lights the lane's curves with it.
    vi.stubGlobal("CSS", { escape: (v: string) => v });
    const opened: string[] = [];
    const { stop, host } = await mount(true, (s) => opened.push(s));
    const mark = host.querySelector<HTMLElement>('.ag-ctx[data-lane="quiet"]')!;
    const down = new Event("pointerdown", { bubbles: true });
    Object.defineProperty(down, "pointerType", { value: "touch" });
    mark.dispatchEvent(down);
    mark.click();
    const tip = document.querySelector<HTMLElement>(".ag-tip")!;
    expect(tip.hidden).toBe(false);
    expect(tip.textContent).toContain("Recoverable");
    expect(opened).toEqual([]);
    const ev2 = new Event("area-gantt-back", { cancelable: true });
    window.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(true);
    expect(tip.hidden).toBe(true);
    stop();
  });
});
