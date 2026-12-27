import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, vi } from "vitest";
/**
 * A bench for whole recipes: the real runner on the real plan store in a temp folder, with invented workers that only say
 * something at their end. The runner's waits between two looks at the plan are shortened.
 */
import { parsePlanMd, PlanStore } from "../plan-store.js";
import {
  runRecipe,
  type RecipeRunOptions,
  type RecipeRunResult,
  type SpawnOpts,
  type StepWorker,
  type TrailEvent,
} from "../recipe-runner.js";

export const SHIPPED = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "recipes");
export const KEY = "agent:main:main";
const RUNNER_WAITS_MS = new Set([3_000, 500]);

/** What the worker with this label and task says at its end; it fails with what this throws. */
export type Say = (label: string, task: string, nth: number) => string | Promise<string>;

/** A value the way a worker gives it. */
export const json = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

/** A worker breaks off with this error. */
export function breakOff(why = "the worker broke off"): never {
  throw new Error(why);
}

export function recipeBench() {
  let busy = 0;
  const bench = {
    home: "",
    recipes: "",
    store: undefined as unknown as PlanStore,
    /** The label, the task and the limits of every worker started, in order. */
    spawned: [] as string[],
    tasks: [] as string[],
    limits: [] as (SpawnOpts | undefined)[],
    trail: [] as TrailEvent[],
    /** How many workers may run at once: the gateway refuses the next one. The tasks it was asked to start, refused or not. */
    room: Infinity,
    asked: [] as string[],

    /** Write a recipe with these step bodies. */
    recipe(slug: string, steps: string[], frontmatter: string[] = []) {
      fs.mkdirSync(path.join(bench.recipes, slug), { recursive: true });
      fs.writeFileSync(
        path.join(bench.recipes, slug, "recipe.md"),
        [
          "---",
          `slug: "${slug}"`,
          `title: "${slug}"`,
          ...frontmatter,
          "---",
          ...steps.map((body, i) => `### ${i + 1}. Step ${i + 1}\n${body}`),
        ].join("\n"),
      );
    },

    run(say: Say, over: Partial<RecipeRunOptions> = {}): Promise<RecipeRunResult> {
      const replies = new Map<string, Promise<string>>();
      return runRecipe({
        kitRef: "globalcaos/sample",
        sessionKey: KEY,
        intent: "i",
        planStore: bench.store,
        ownRecipesDir: bench.recipes,
        recipeInstallSandbox: path.join(bench.home, "sandbox"),
        onTrail: (event) => bench.trail.push(event),
        _spawnStep: async (task, label, limits) => {
          bench.asked.push(task);
          if (busy >= bench.room) {
            const error = `sessions_spawn has reached max active children for this session (${busy}/${bench.room})`;
            return { ok: false, error };
          }
          busy++;
          bench.spawned.push(label);
          bench.tasks.push(task);
          bench.limits.push(limits);
          const nth = bench.spawned.length;
          const reply = (async () => say(label, task, nth))().finally(() => busy--);
          reply.catch(() => {});
          replies.set(`run-${nth}`, reply);
          return { ok: true, runId: `run-${nth}`, childSessionKey: `agent:main:subagent:${nth}` };
        },
        workerReply: ({ runId }: StepWorker) => replies.get(runId)!,
        ...over,
      });
    },

    /** How often each label was started. */
    counts() {
      const counts: Record<string, number> = {};
      for (const label of bench.spawned) {
        counts[label] = (counts[label] ?? 0) + 1;
      }
      return counts;
    },

    livePlans(store?: PlanStore) {
      return plansIn((store ?? bench.store).rootDirPublic(), false);
    },
    archived(store?: PlanStore) {
      return plansIn(path.join((store ?? bench.store).rootDirPublic(), "archive"), true);
    },
  };

  beforeEach(() => {
    bench.home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-bench-"));
    bench.recipes = path.join(bench.home, "recipes");
    bench.store = new PlanStore({ rootDir: path.join(bench.home, "plans") });
    for (const list of [bench.spawned, bench.tasks, bench.limits, bench.trail, bench.asked]) {
      list.length = 0;
    }
    bench.room = Infinity;
    busy = 0;
    vi.stubEnv("OPENCLAW_HOME", path.join(bench.home, "no-overlay"));
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      realSetTimeout(fn, RUNNER_WAITS_MS.has(ms ?? 0) ? 10 : ms)) as typeof setTimeout);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(bench.home, { recursive: true, force: true });
  });
  return bench;
}

function plansIn(folder: string, recursive: boolean) {
  if (!fs.existsSync(folder)) {
    return [];
  }
  return fs
    .readdirSync(folder, { recursive, encoding: "utf-8" })
    .filter((file) => file.endsWith(".md"))
    .toSorted()
    .map((file) => parsePlanMd(fs.readFileSync(path.join(folder, file), "utf-8")));
}
