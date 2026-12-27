import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
/**
 * Seeding a plan at the start of a turn, on the real plan store: a seed is a convenience, so it never takes the place of
 * a plan somebody works on or waits for.
 */
import { PlanStore } from "../plan-store.js";
import { invalidateRecipeIndexCache, seedPlanFromPrompt } from "../recipe-matcher.js";

const KEY = "agent:main:main";

describe("seedPlanFromPrompt on the real plan store", () => {
  let home: string;
  let store: PlanStore;

  const seedFromPrompt = (whileMatching?: () => void) =>
    seedPlanFromPrompt({
      prompt: "debug the crash error",
      sessionKey: KEY,
      runId: "seed",
      ownRecipesDir: path.join(home, "recipes"),
      planStore: store,
      // asked after the first look at the session's plan and before the write
      allowSeed: () => {
        whileMatching?.();
        return true;
      },
    });
  const setPlan = (runId: string) =>
    store.set({ sessionKey: KEY, intent: "hand made", runId, steps: [{ title: "By hand" }] });
  const refused = { seeded: false, noMatch: false, skipped: "plan-in-progress" };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-seed-store-"));
    fs.mkdirSync(path.join(home, "recipes", "debug"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "recipes", "debug", "recipe.md"),
      '---\nslug: "debug"\ntitle: "Debug & Fix"\nsummary: "reproduce diagnose fix verify"\ntags: ["debug", "bug", "crash", "error"]\n---\n### 1. Reproduce\nbody\n',
    );
    store = new PlanStore({ rootDir: path.join(home, "plans") });
    invalidateRecipeIndexCache();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    invalidateRecipeIndexCache();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("seeds a session without a plan, and one whose plan is finished", async () => {
    expect(await seedFromPrompt()).toMatchObject({ seeded: true, kitRefs: ["debug"] });
    expect(await store.get(KEY)).toMatchObject({ runId: "seed", steps: [{ title: "Reproduce" }] });
    await setPlan("finished");
    await store.setStatus(KEY, "done");
    expect(await seedFromPrompt()).toMatchObject({ seeded: true });
    expect((await store.get(KEY))?.runId).toBe("seed");
  });

  it("keeps a plan that is set while the matcher is still matching", async () => {
    let byHand: Promise<unknown> | undefined;
    const outcome = await seedFromPrompt(() => {
      byHand = setPlan("by-hand");
    });
    await byHand;
    expect((await store.get(KEY))?.runId).toBe("by-hand");
    expect(outcome).toMatchObject(refused);
  });

  it("keeps a plan that waits for an answer", async () => {
    await setPlan("paused");
    await store.setStatus(KEY, "blocked-awaiting-input");
    const outcome = await seedFromPrompt();
    expect(await store.get(KEY)).toMatchObject({
      runId: "paused",
      status: "blocked-awaiting-input",
    });
    expect(outcome).toMatchObject(refused);
  });

  it("keeps a plan its first look could not read", async () => {
    await setPlan("by-hand");
    const file = store.filePathPublic(KEY);
    const real = fsp.readFile;
    let failed = false;
    vi.spyOn(fsp, "readFile").mockImplementation((async (...args: Parameters<typeof real>) => {
      if (args[0] === file && !failed) {
        failed = true;
        throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
      }
      return real(...args);
    }) as typeof real);
    const outcome = await seedFromPrompt();
    expect(failed).toBe(true);
    expect((await store.get(KEY))?.runId).toBe("by-hand");
    expect(outcome).toMatchObject(refused);
  });
});
