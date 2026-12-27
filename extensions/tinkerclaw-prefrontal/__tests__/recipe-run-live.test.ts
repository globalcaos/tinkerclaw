/**
 * prefrontal.recipe.run the whole way, with the real runner, the real plan store and the real start of a process for every
 * worker. Only the gateway is invented, and the process is a tiny script in place of the one that talks to a gateway.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanStore } from "../plan-store.js";
import { createRecipeRpcs } from "../recipe-rpcs.js";
import { RecipeStore } from "../recipe-store.js";
import { createVarStore } from "../recipe-var-store.js";

const { callGateway, starts } = vi.hoisted(() => ({
  callGateway: vi.fn(),
  /** Where the tasks go, how many processes were started, and what the next start throws. */
  starts: { folder: "", count: 0, error: undefined as Error | undefined },
}));
vi.mock("../../../src/gateway/call.js", () => ({
  callGateway: (...args: unknown[]) => callGateway(...args),
}));
/** Saves its task as `<n>` and says that worker n runs. */
const STARTER = `
  const fs = require("node:fs");
  const [file] = process.argv.slice(1);
  fs.writeFileSync(file, fs.readFileSync(0));
  const n = file.split("/").at(-1);
  console.log(JSON.stringify({ ok: true, runId: "run-" + n, childSessionKey: "worker-" + n }));`;
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (
      node: string,
      [, ...args]: string[],
      options: import("node:child_process").SpawnOptions,
    ) => {
      const { error } = starts;
      starts.error = undefined;
      if (error) {
        throw error;
      }
      const file = `${starts.folder}/${++starts.count}`;
      return real.spawn(node, ["-e", STARTER, "--", file, ...args], options);
    },
  };
});

const KEY = "agent:main:main";
const WAITS_MS = new Set([3_000, 2_000, 500]);

describe("prefrontal.recipe.run", () => {
  let home: string;
  let store: PlanStore;
  /** What the worker with this task says at its end. */
  let say: (task: string, n: number) => string;
  /** What the next looks at the chat of a worker end with. */
  let badLooks: Error[];

  const recipe = (slug: string, steps: string[], params: string[] = []) => {
    fs.mkdirSync(path.join(home, "recipes", slug), { recursive: true });
    fs.writeFileSync(
      path.join(home, "recipes", slug, "recipe.md"),
      [
        "---",
        `slug: "${slug}"`,
        ...(params.length > 0 ? ["params:", ...params.map((line) => `  ${line}`)] : []),
        "---",
        ...steps.map((body, i) => `### ${i + 1}. Step ${i + 1}\n${body}`),
      ].join("\n"),
    );
  };
  const run = (over: Record<string, unknown> = {}) =>
    createRecipeRpcs({
      store: new RecipeStore({ rootDir: path.join(home, "sandbox") }),
      baseUrl: "https://example.invalid",
      apiKey: null,
      recipeInstallSandbox: path.join(home, "sandbox"),
      ownRecipesDir: path.join(home, "recipes"),
      engramBaseDir: path.join(home, "engram"),
      planStore: store,
    })["prefrontal.recipe.run"]({
      kitRef: "globalcaos/sample",
      sessionKey: KEY,
      intent: "i",
      ...over,
    });

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-run-live-"));
    store = new PlanStore({ rootDir: path.join(home, "plans") });
    starts.folder = path.join(home, "tasks");
    starts.count = 0;
    starts.error = undefined;
    badLooks = [];
    fs.mkdirSync(starts.folder);
    vi.stubEnv("OPENCLAW_HOME", path.join(home, "state"));
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      realSetTimeout(fn, WAITS_MS.has(ms ?? 0) ? 10 : ms)) as typeof setTimeout);
    callGateway.mockImplementation(
      async ({ method, params }: { method: string; params: Record<string, unknown> }) => {
        if (method === "agent.wait") {
          return { status: "ok", endedAt: 1 };
        }
        const n = Number(/^worker-(\d+)$/.exec(String(params.sessionKey))?.[1]);
        if (method !== "chat.history" || !n) {
          return { messages: [] };
        }
        const bad = badLooks.shift();
        if (bad) {
          throw bad;
        }
        const task = fs.readFileSync(path.join(starts.folder, String(n)), "utf-8");
        return { messages: [{ role: "assistant", stopReason: "stop", content: say(task, n) }] };
      },
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("answers with the report of every step and the value of the recipe", async () => {
    recipe("sample", ["look", 'out: {"type":"array"}\nlist the pages']);
    say = (task) => (task.includes("list the pages") ? '["a","b"]' : "seen");
    expect(await run()).toMatchObject({
      ok: true,
      results: [{ note: "seen" }, { note: '["a","b"]' }],
      returnValue: ["a", "b"],
    });
    expect(await store.get(KEY)).toBeNull();
  });

  it("gives a worker its task however long it is", async () => {
    recipe("sample", ['out: {"type":"array"}\nlist the pages', "sum up {{steps.1.out}}"]);
    const pages = Array.from({ length: 60 }, (_, i) => `page ${i}: ${"a long line. ".repeat(250)}`);
    say = (task, n) => (n === 1 ? JSON.stringify(pages) : String(task.includes(pages.at(-1)!)));
    expect(await run()).toMatchObject({ ok: true, results: [{}, { note: "true" }] });
  });

  it("does not lose the work of a worker when one look at its answer fails", async () => {
    recipe("sample", ["onError: retry 2\npay the invoice", "file it"]);
    say = (_task, n) => `said ${n}`;
    badLooks = [new Error("gateway timeout after 10000ms")];
    expect(await run()).toMatchObject({
      ok: true,
      results: [{ note: "said 1" }, { note: "said 2" }],
    });
  });

  it("ends, names the step and closes the plan when no process can start for it", async () => {
    recipe("sample", ["look", "publish"]);
    say = () => {
      starts.error = new Error("spawn ENOMEM");
      return "seen";
    };
    const result = await run();
    expect(result).toMatchObject({ ok: false, results: [{ note: "seen" }, { status: "error" }] });
    expect(result.errorMessage).toMatch(/step 2 \(Step 2\) failed: .*ENOMEM.*plan aborted/);
    expect(await store.get(KEY)).toBeNull();
  });

  it("gives a sub-recipe the values that are saved for it", async () => {
    recipe("sample", ["uses: globalcaos/part"]);
    recipe("part", ["write to {{team}}"], ['team: { type: "string", required: true }']);
    createVarStore(process.env.OPENCLAW_HOME!).set("globalcaos/part", "team", "the harbor team");
    say = (task) => task;
    expect((await run()).results?.[0].note).toContain("write to the harbor team");
  });
});
