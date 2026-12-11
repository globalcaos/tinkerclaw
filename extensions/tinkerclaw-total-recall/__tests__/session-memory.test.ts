import { describe, expect, it } from "vitest";
import {
  createSessionMemoryCache,
  sessionMemoryBudgetBytes,
  sessionMemoryBytes,
  type CachedPack,
} from "../index.js";

/**
 * FORK 2026-12-09 (gateway-memory lane BOUNDS): total-recall's per-chat memory (store, pipeline,
 * pack) is one entry keyed by last use: dropped when idle past the window, and least recently used
 * first while the entries together exceed the byte budget. The chat being served is never dropped.
 */
const MIN = 60_000;

function harness(budget = 1_000) {
  let now = 0;
  const logs: string[] = [];
  const cache = createSessionMemoryCache({
    idleMs: 30 * MIN,
    budgetBytes: () => budget,
    // One "byte" per char of the pack: the test sets the sizes it wants.
    sizeOf: (mem) => mem.pack?.pack.length ?? 0,
    now: () => now,
    log: (m) => logs.push(m),
  });
  const pack = (chars: number): CachedPack => ({
    pack: "x".repeat(chars),
    eventCount: 0,
    ccEventCount: 0,
    builtAtMs: 0,
  });
  return {
    cache,
    logs,
    pack,
    at(ms: number) {
      now = ms;
    },
  };
}

describe("total-recall session memory", () => {
  it("drops a chat idle past the window, keeps the active ones, and logs the drop", () => {
    const h = harness();
    h.cache.use("root", (m) => {
      m.pack = h.pack(10);
    });
    h.cache.use("side", (m) => {
      m.pack = h.pack(10);
    });
    h.at(20 * MIN);
    h.cache.use("root", () => undefined); // the root is active again
    h.at(31 * MIN);
    h.cache.sweep();
    expect(h.cache.peek("side")).toBeUndefined();
    expect(h.cache.peek("root")?.pack?.pack.length).toBe(10);
    expect(h.logs.join("\n")).toMatch(/dropped 1 idle>30m=\[side\]/);
    expect(h.cache.report().evictions).toBe(1);
  });

  it("over the byte budget drops the least recently used first, never the chat being served", () => {
    const h = harness(1_000);
    h.cache.use("a", (m) => {
      m.pack = h.pack(400);
    });
    h.at(1);
    h.cache.use("b", (m) => {
      m.pack = h.pack(400);
    });
    h.at(2);
    h.cache.use("c", (m) => {
      m.pack = h.pack(400);
    }); // 1,200 > 1,000: "a" goes
    expect(h.cache.peek("a")).toBeUndefined();
    expect(h.cache.size).toBe(2);
    h.at(3);
    h.cache.use("huge", (m) => {
      m.pack = h.pack(5_000);
    }); // alone over budget: kept, others go
    expect(h.cache.peek("huge")).toBeDefined();
    expect(h.cache.size).toBe(1);
    expect(h.logs.at(-1)).toMatch(/over-budget=\[b,c\]/);
  });

  it("peek is not a use: a chat only peeked at still goes idle", () => {
    const h = harness();
    h.cache.use("s", (m) => {
      m.pack = h.pack(1);
    });
    h.at(29 * MIN);
    h.cache.peek("s");
    h.at(31 * MIN);
    h.cache.sweep();
    expect(h.cache.peek("s")).toBeUndefined();
  });

  it("a forget clears everything at once", () => {
    const h = harness();
    h.cache.use("s", (m) => {
      m.pack = h.pack(1);
    });
    h.cache.clear("forget rewrote files");
    expect(h.cache.size).toBe(0);
    expect(h.logs.at(-1)).toMatch(/cleared 1 \(forget rewrote files\)/);
  });

  it("counts a store by its own estimate, once when the pipeline shares it", () => {
    const store = { heldBytes: () => 4_000 } as never;
    expect(sessionMemoryBytes({ store })).toBe(4_000);
    expect(sessionMemoryBytes({ store, pipeline: { eventStore: store } as never })).toBe(4_000);
    const pack: CachedPack = { pack: "abc", eventCount: 0, ccEventCount: 0, builtAtMs: 0 };
    expect(sessionMemoryBytes({ pack })).toBe(6 + 256);
    expect(sessionMemoryBytes({ store: {} as never })).toBe(0); // a stand-in without an estimate
  });

  it("the budget is derived from the heap limit, under a ceiling", () => {
    const budget = sessionMemoryBudgetBytes();
    expect(budget).toBeGreaterThan(0);
    expect(budget).toBeLessThanOrEqual(128 * 1024 * 1024);
  });
});
