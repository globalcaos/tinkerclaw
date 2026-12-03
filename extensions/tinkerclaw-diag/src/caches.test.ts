import { describe, expect, it } from "vitest";
import { cachesReport, type CacheRow } from "./caches.js";

describe("diag.caches", () => {
  it("sorts the largest cache first, sums the bytes and reports a throwing reporter", () => {
    const report = cachesReport(
      new Map<string, () => Omit<CacheRow, "name">>([
        ["small", () => ({ entries: 1, bytes: 10, limitBytes: null })],
        ["large", () => ({ entries: 2, bytes: 1000, limitBytes: 2048, evictions: 4 })],
        [
          "broken",
          () => {
            throw new Error("nope");
          },
        ],
      ]),
    );
    expect(report.caches.map((row) => row.name)).toEqual(["large", "small", "broken"]);
    expect(report.caches[2]).toMatchObject({ entries: 0, bytes: 0, error: "nope" });
    expect(report.total_bytes).toBe(1010);
    expect(report.memory.rss).toBeGreaterThan(0);
  });

  it("reads the table the core publishes on globalThis", () => {
    const key = Symbol.for("openclaw.cacheAccounting");
    const g = globalThis as Record<symbol, { reporters: Map<string, unknown> } | undefined>;
    const had = g[key];
    g[key] = {
      reporters: new Map([["core.one", () => ({ entries: 3, bytes: 7, limitBytes: 9 })]]),
    };
    try {
      expect(cachesReport().caches).toEqual([
        { name: "core.one", entries: 3, bytes: 7, limitBytes: 9 },
      ]);
    } finally {
      g[key] = had;
    }
  });
});
