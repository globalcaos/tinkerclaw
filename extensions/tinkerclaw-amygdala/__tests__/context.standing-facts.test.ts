import { existsSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { TurnContexts } from "../src/context.js";
import { AmygdalaStore } from "../src/store.js";

// The file goes away between the look and the read (another process replaces it): it still "exists" when asked.
const GONE = "/nowhere/amy-ctx/standing-facts.json";
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, existsSync: (p: string) => p === GONE || fs.existsSync(p) };
});

it("a standing-facts file that is gone when it is read means no facts, not a failed decision", () => {
  expect(existsSync(GONE)).toBe(true);
  const ctx = new TurnContexts({
    store: new AmygdalaStore(":memory:"),
    standingFactsPath: GONE,
  });
  expect(ctx.standingFacts()).toEqual([]);
});
