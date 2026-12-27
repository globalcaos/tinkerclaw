import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isFreshPath } from "../src/session-tracker.js";

/** How many folder entries the code under test has read. */
const read = vi.hoisted(() => ({ names: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: (p: string) => {
      const names = fs.readdirSync(p);
      read.names += names.length;
      return names;
    },
    opendirSync: (p: string) => {
      const dir = fs.opendirSync(p);
      const next = dir.readSync.bind(dir);
      dir.readSync = () => {
        const entry = next();
        if (entry) read.names += 1;
        return entry;
      };
      return dir;
    },
  };
});

describe("isFreshPath on a large new folder", () => {
  it("stops at the first entry past the cap instead of reading the whole folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "amy-fresh-big-"));
    try {
      const fill = (name: string, n: number) => {
        const box = join(dir, name);
        mkdirSync(box);
        for (let i = 0; i < n; i++) writeFileSync(join(box, `f${i}`), "");
        return box;
      };
      const small = fill("small", 64);
      const big = fill("big", 300);
      read.names = 0;
      expect(isFreshPath(small, Date.now())).toBe(true);
      expect(read.names).toBe(64);
      read.names = 0;
      expect(isFreshPath(big, Date.now())).toBe(false);
      expect(read.names).toBe(65);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
