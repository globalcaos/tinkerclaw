/**
 * One step of a run against the real plan store: the "subagent" writes its row, the runner polls it.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanStore } from "../plan-store.js";
import { runRecipe } from "../recipe-runner.js";

const KEY = "agent:main:main";
let dir: string;
let store: PlanStore;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "runner-steps-"));
  store = new PlanStore({ rootDir: path.join(dir, "plans") });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

async function run(steps: string, onSpawn: () => void = () => {}) {
  await fs.mkdir(path.join(dir, "recipes", "demo"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "recipes", "demo", "recipe.md"),
    `---\nslug: demo\n---\n${steps}`,
  );
  const state = { settled: false };
  const result = runRecipe({
    kitRef: "globalcaos/demo",
    sessionKey: KEY,
    intent: "demo",
    planStore: store,
    ownRecipesDir: path.join(dir, "recipes"),
    recipeInstallSandbox: path.join(dir, "installed"),
    _spawnStep: async (task) => {
      const stepIndex = Number(/^Step (\d+)\//m.exec(task)![1]) - 1;
      const note = '```json\n{"n": 1}\n```';
      await store.step({ sessionKey: KEY, stepIndex, status: "done", note });
      onSpawn();
      return { ok: true, runId: "r" };
    },
  }).finally(() => (state.settled = true));
  while (!state.settled) {
    await vi.advanceTimersByTimeAsync(500);
    await new Promise((r) => setImmediate(r)); // the file reads and writes are real
  }
  return result;
}

describe("a recipe step", () => {
  it("validates against a schema with an $id in every run of the recipe", async () => {
    const steps =
      '### 1. Count\nout: {"$id":"count","type":"object","properties":{"n":{"type":"number"}},"required":["n"]}\n\nCount.\n';
    expect((await run(steps)).errorMessage).toBeUndefined();
    expect((await run(steps)).errorMessage).toBeUndefined();
  });

  it("survives a plan file that cannot be read for a moment", async () => {
    const realRead = fs.readFile;
    let failNext = false;
    vi.spyOn(fs, "readFile").mockImplementation((async (...args: Parameters<typeof realRead>) => {
      if (failNext && args[0] === store.filePathPublic(KEY)) {
        failNext = false;
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      }
      return realRead.apply(fs, args);
    }) as never);
    const result = await run("### 1. Work\nDo it.\n", () => (failNext = true));
    expect(failNext).toBe(false);
    expect(result.ok).toBe(true);
  });
});
