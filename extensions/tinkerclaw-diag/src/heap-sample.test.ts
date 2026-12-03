import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { summarizeHeapProfile, takeHeapSample, type SamplingHeapProfile } from "./heap-sample.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diag-heap-sample-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const frame = (functionName: string, url = "", lineNumber = 0) => ({
  functionName,
  url,
  lineNumber,
  columnNumber: 0,
});

describe("summarizeHeapProfile", () => {
  it("adds self sizes by function and by file, largest first", () => {
    const profile: SamplingHeapProfile = {
      head: {
        callFrame: frame("(root)"),
        selfSize: 0,
        id: 1,
        children: [
          {
            callFrame: frame("loadSessionStore", "file:///x/dist/store-load-abc.js", 9),
            selfSize: 3 * 1048576,
            id: 2,
            children: [
              {
                callFrame: frame("parse", "file:///x/dist/store-load-abc.js", 20),
                selfSize: 1048576,
                id: 3,
                children: [],
              },
            ],
          },
          {
            callFrame: frame("loadSessionStore", "file:///x/dist/store-load-abc.js", 9),
            selfSize: 1048576,
            id: 4,
            children: [],
          },
        ],
      },
    };
    const s = summarizeHeapProfile(profile, {
      seconds: 5,
      intervalBytes: 32768,
      includeCollected: false,
    });
    expect(s.sampled_mb).toBe(5);
    expect(s.top_functions[0]).toEqual({
      name: "loadSessionStore",
      where: "dist/store-load-abc.js:10",
      self_mb: 4,
      self_pct: 80,
    });
    expect(s.top_files).toEqual([{ file: "dist/store-load-abc.js", self_mb: 5, self_pct: 100 }]);
  });
});

describe("takeHeapSample", () => {
  it("samples this process without a snapshot and names a function that keeps memory", async () => {
    const kept: string[][] = [];
    function holdOnToStrings() {
      for (let i = 0; i < 2000; i++) {
        kept.push(Array.from({ length: 50 }, (_, j) => `v${i}-${j}-x`.repeat(4)));
      }
    }
    const done = takeHeapSample({ seconds: 1, intervalBytes: 4096, dir, top: 50 });
    await new Promise((r) => setTimeout(r, 100));
    holdOnToStrings();
    const r = await done;
    expect(kept.length).toBe(2000);
    expect(fs.existsSync(r.file)).toBe(true);
    expect(r.sampled_mb).toBeGreaterThan(0);
    expect(
      r.top_functions.some(
        (f) => f.name.includes("holdOnToStrings") || f.where.includes("heap-sample.test"),
      ),
    ).toBe(true);
    await expect(
      Promise.all([takeHeapSample({ seconds: 1, dir }), takeHeapSample({ seconds: 1, dir })]),
    ).rejects.toThrow(/already running/);
  });
});
