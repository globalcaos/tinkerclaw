import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Plan } from "openclaw/plugin-sdk/fork-prefrontal-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
/**
 * runRecipe on the real plan store in a temp folder. Most workers here are stubs that mark their own plan row, as somebody
 * may do by hand; those of a gateway only say something at their end ("the last message of its worker"). The wait between
 * two looks at the plan is shortened.
 */
import { parsePlanMd, PlanStore } from "../plan-store.js";
import { extractSection } from "../recipe-extract.js";
import {
  runRecipe,
  type RecipeRunOptions,
  type RecipeRunResult,
  type TrailEvent,
} from "../recipe-runner.js";

const KEY = "agent:main:main";
const RUNNER_WAITS_MS = new Set([3_000, 500]);
const tooManyFiles = () =>
  Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });

describe("runRecipe on the real plan store", () => {
  let home: string;
  let recipes: string;
  let store: PlanStore;
  /** The label of every worker started, in order, and the task it got. */
  let spawned: string[];
  let tasks: string[];

  const recipe = (slug: string, steps: string[], frontmatter: string[] = [], first = 1) => {
    fs.mkdirSync(path.join(recipes, slug), { recursive: true });
    fs.writeFileSync(
      path.join(recipes, slug, "recipe.md"),
      [
        "---",
        `slug: "${slug}"`,
        `title: "${slug}"`,
        ...frontmatter,
        "---",
        ...steps.map((body, i) => `### ${first + i}. Step ${first + i}\n${body}`),
      ].join("\n"),
    );
  };
  type Worker = (label: string) => Promise<unknown>;
  const run = (worker: Worker, over: Partial<RecipeRunOptions> = {}): Promise<RecipeRunResult> =>
    runRecipe({
      kitRef: "globalcaos/sample",
      sessionKey: KEY,
      intent: "i",
      planStore: store,
      ownRecipesDir: recipes,
      recipeInstallSandbox: path.join(home, "sandbox"),
      _spawnStep: async (task, label) => {
        spawned.push(label);
        tasks.push(task);
        await worker(label);
        return { ok: true, runId: "worker" };
      },
      ...over,
    });
  const stepOf = (label: string) => Number(label.split("-").at(-1));
  const markDone = (stepIndex: number, note: string, sessionKey = KEY) =>
    store.step({ sessionKey, stepIndex, status: "done", note });
  const archived = () => {
    const root = path.join(store.rootDirPublic(), "archive");
    return fs
      .readdirSync(root, { recursive: true, encoding: "utf-8" })
      .filter((file) => file.endsWith(".md"))
      .map((file) => parsePlanMd(fs.readFileSync(path.join(root, file), "utf-8")))
      .map((plan) => `${plan.sessionKey} ${plan.kitRef} ${plan.status}`)
      .toSorted();
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-runner-store-"));
    recipes = path.join(home, "recipes");
    store = new PlanStore({ rootDir: path.join(home, "plans") });
    spawned = [];
    tasks = [];
    vi.stubEnv("OPENCLAW_HOME", path.join(home, "no-overlay"));
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      realSetTimeout(fn, RUNNER_WAITS_MS.has(ms ?? 0) ? 10 : ms)) as typeof setTimeout);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  describe("the schedule", () => {
    it.each([
      ["runs a step twice and leaves one out", "[[0], [0]]"],
      ["leaves a step out", "[[0]]"],
      ["names a step that does not exist", "[[0], [1], [2]]"],
      ["names half a step", "[[0.5], [1]]"],
      ["is no list of groups", "[0, 1]"],
    ])("runs every step once, in order, when the block %s", async (_what, groups) => {
      recipe("sample", ["one", "two"], ["parallelism:", `  groups: ${groups}`]);
      const trail: TrailEvent[] = [];
      const result = await run((label) => markDone(stepOf(label), "done"), {
        onTrail: (event) => trail.push(event),
      });
      expect(result).toMatchObject({ ok: true, results: [{ stepIndex: 0 }, { stepIndex: 1 }] });
      expect(spawned.map(stepOf)).toEqual([0, 1]);
      expect(trail).toMatchObject([{ kind: "schedule-ignored", label: "globalcaos/sample" }]);
    });

    it("runs a recipe whose steps are numbered from 0", async () => {
      recipe("sample", ["one", "two"], [], 0);
      const trail: TrailEvent[] = [];
      const result = await run((label) => markDone(stepOf(label), "done"), {
        onTrail: (event) => trail.push(event),
      });
      expect(result).toMatchObject({
        ok: true,
        results: [{ title: "Step 0" }, { title: "Step 1" }],
      });
      expect(trail).toEqual([]);
    });

    it.each([
      ["guard", "when: steps.1.out.go\ndo it"],
      ["input", 'in: [{"name":"go","from":"steps.1.out.go"}]\ndo it'],
      ["recipe", "uses: {{steps.1.out.go}}"],
      ["list", "map: steps.1.out.go\nuses: globalcaos/part"],
      ["list for its one worker", "map: steps.1.out.go\ndo it"],
    ])("refuses a %s that comes from a step of the same group", async (_what, step) => {
      recipe(
        "sample",
        ['out: {"type":"object","properties":{"go":{}}}\nlook', step],
        ["parallelism:", "  groups: [[0, 1]]"],
      );
      const result = await run((label) => markDone(stepOf(label), "done"));
      expect(result).toMatchObject({
        ok: false,
        errorMessage: expect.stringContaining("step 1 must be in an earlier group"),
      });
      expect(spawned).toEqual([]);
      expect(await store.get(KEY)).toBeNull();
    });
  });

  describe("when the plan cannot be read for a moment", () => {
    /** Fail the next `times` reads of the plan file. */
    const failReads = (times: number) => {
      const file = store.filePathPublic(KEY);
      const real = fsp.readFile;
      let left = times;
      vi.spyOn(fsp, "readFile").mockImplementation((async (...args: Parameters<typeof real>) => {
        if (args[0] === file && left-- > 0) {
          throw tooManyFiles();
        }
        return real(...args);
      }) as typeof real);
    };

    it("goes on waiting for the step", async () => {
      recipe("sample", ["do it"]);
      const result = await run(async () => {
        await markDone(0, "found it");
        failReads(1);
      });
      expect(result).toMatchObject({
        ok: true,
        results: [{ stepIndex: 0, status: "done", note: "found it" }],
      });
    });

    it("ends the same although every look at the plan fails the first time", async () => {
      recipe("sample", [
        'out: {"type":"object","properties":{"go":{"type":"boolean"},"items":{"type":"array"},"worker":{"type":"string"}}}\nlist the parts',
        "when: steps.1.out.go\nonly if there is something to do",
        "map: steps.1.out.items\nuses: globalcaos/part",
        "uses: {{steps.1.out.worker}}",
        "sum up",
      ]);
      recipe("part", ["do one part"]);
      const typed = '```json\n{"go":true,"items":["a","b"],"worker":"globalcaos/part"}\n```';
      const subPlans = [`${KEY}::map::2::0`, `${KEY}::map::2::1`, `${KEY}::uses::3`];
      const get = store.get.bind(store);
      const failedLast = new Map<string, boolean>();
      vi.spyOn(store, "get").mockImplementation(async (...args) => {
        const fails = !failedLast.get(args[0]);
        failedLast.set(args[0], fails);
        if (fails) {
          throw tooManyFiles();
        }
        return get(...args);
      });
      const result = await run((label) =>
        label.startsWith("globalcaos/part")
          ? markDone(0, "part done", subPlans.shift())
          : markDone(stepOf(label), typed),
      );
      expect(result.errorMessage).toBeUndefined();
      expect(spawned).toEqual([
        "globalcaos/sample:step-0",
        "globalcaos/sample:step-1",
        "globalcaos/part:step-0",
        "globalcaos/part:step-0",
        "globalcaos/part:step-0",
        "globalcaos/sample:step-4",
      ]);
      expect(result.ok).toBe(true);
      expect(result.results?.map((r) => r.status)).toEqual(Array(5).fill("done"));
    });

    it("starts no worker without what the steps before it gave", async () => {
      recipe("sample", ['out: {"type":"array"}\nlist them', "repair {{steps.1.out}}"]);
      const get = store.get.bind(store);
      vi.spyOn(store, "get").mockImplementation(async (...args) => {
        const plan = await get(...args);
        if (plan?.steps[1].status === "in_progress") {
          throw tooManyFiles();
        }
        return plan;
      });
      const result = await run(() => markDone(0, '```json\n["a"]\n```'));
      expect(result).toMatchObject({
        ok: false,
        errorMessage: expect.stringMatching(/cannot be read \(.*EMFILE/),
      });
      expect(spawned).toEqual(["globalcaos/sample:step-0"]);
    });

    it("does not start over when asked to resume", async () => {
      recipe("sample", ["do one", "do two"]);
      await store.set({
        sessionKey: KEY,
        intent: "i",
        runId: "interrupted",
        kitRef: "globalcaos/sample",
        steps: [{ title: "Step 1" }, { title: "Step 2" }],
      });
      await markDone(0, "worth keeping");
      failReads(100);
      const result = await run(async () => {}, { resume: true });
      vi.restoreAllMocks();
      expect(result.ok).toBe(false);
      expect(result.errorMessage).toMatch(/could not read the plan to resume.*EMFILE/);
      expect(spawned).toEqual([]);
      const plan = await store.get(KEY);
      expect(plan?.runId).toBe("interrupted");
      expect(plan?.steps[0]).toMatchObject({ status: "done", note: "worth keeping" });
    });
  });

  describe("when the gateway stops in the middle of a recipe", () => {
    const FIND =
      'out: {"type":"object","properties":{"city":{"type":"string"},"go":{"type":"boolean"}},"required":["city"]}\nfind the city';
    const FOUND = 'I looked.\n```json\n{"city":"Oslo","go":true}\n```';
    /** Run the recipe; from then on the store holds what a gateway leaves behind that stops when `stop` is called. */
    const interrupt = async (worker: (label: string, stop: () => void) => Promise<unknown>) => {
      const left = path.join(home, "left");
      await run((label) =>
        worker(label, () => {
          if (!fs.existsSync(left)) {
            fs.cpSync(path.join(home, "plans"), left, { recursive: true });
          }
        }),
      );
      store = new PlanStore({ rootDir: left });
      spawned = [];
      tasks = [];
    };
    /** The gateway stops when this step is marked done, before the runner has looked at the row, and the ones behind it are not. */
    const interruptAfter = (last: number, ...notes: string[]) => {
      let goOn = () => {};
      const stopped = new Promise<void>((resolve) => (goOn = resolve));
      return interrupt(async (label, stop) => {
        if (stepOf(label) > last) {
          await stopped;
        }
        await markDone(stepOf(label), notes[stepOf(label)] ?? "ok");
        if (stepOf(label) === last) {
          stop();
          goOn();
        }
      });
    };
    const resume = (note = "after the stop") =>
      run((label) => markDone(stepOf(label), note), { resume: true });

    it("saves the value of the finished step for the next one", async () => {
      recipe("sample", [FIND, "when: steps.1.out.go\nwrite to {{steps.1.out.city}}"]);
      await interruptAfter(0, FOUND);
      expect(await resume()).toMatchObject({ ok: true, results: [{ note: FOUND }, {}] });
      expect(spawned.map(stepOf)).toEqual([1]);
      expect(tasks[0]).toContain("write to Oslo");
    });

    it("asks again when the value does not fit", async () => {
      recipe("sample", [FIND, "write to {{steps.1.out.city}}"]);
      await interruptAfter(0, "It is Oslo.").catch(() => {});
      expect(await resume(FOUND)).toMatchObject({ ok: true });
      expect(spawned.map(stepOf)).toEqual([0, 1]);
      expect(tasks[0]).toContain("no fenced ```json output block was found");
      expect(tasks[1]).toContain("write to Oslo");
    });

    it("saves the value of one step of a group and runs the others", async () => {
      recipe(
        "sample",
        [FIND, "look at the map", "write to {{steps.1.out.city}}"],
        ["parallelism:", "  groups: [[0, 1], [2]]"],
      );
      await interruptAfter(0, FOUND);
      expect(await resume()).toMatchObject({ ok: true });
      expect(spawned.map(stepOf)).toEqual([1, 2]);
      expect(tasks[1]).toContain("write to Oslo");
    });

    it("goes on with a loop after the round that was done", async () => {
      recipe("sample", ["loop: count 3\nimprove the text", "send it"]);
      await interruptAfter(0);
      expect(await resume()).toMatchObject({
        ok: true,
        results: [{ note: expect.stringContaining("looped 3×") }, {}],
      });
      expect(spawned.map(stepOf)).toEqual([0, 0, 1]);
    });

    it("leaves a loop alone that had come to its end", async () => {
      recipe("sample", ["loop: count 2\nimprove the text", "send it"]);
      await interruptAfter(1);
      expect(await resume()).toMatchObject({ ok: true });
      expect(spawned).toEqual([]);
    });

    it.each([
      ["a step that ends it", "return:\nreport", "nothing new", "nothing new"],
      [
        "a typed step that ends it",
        'out: {"type":"object"}\nreturn:\nreport',
        '```json\n{"changed":false}\n```',
        { changed: false },
      ],
    ])("ends the recipe at %s", async (_what, step, note, returnValue) => {
      recipe("sample", ["look", step, "publish"]);
      await interruptAfter(1, "ok", note);
      expect(await resume()).toMatchObject({ ok: true, returnValue });
      expect(spawned).toEqual([]);
      expect(archived()).toEqual([`${KEY} globalcaos/sample done`]);
    });

    it("goes on behind the steps that a guard had left out", async () => {
      recipe("sample", [
        "when: 1 == 2\nreturn:\nreport",
        'out: {"type":"object"}\nwhen: 1 == 2\ncount',
        "publish",
      ]);
      await interrupt(async (label, stop) => {
        stop();
        await markDone(stepOf(label), "ok");
      });
      expect(await resume()).toMatchObject({ ok: true, results: [{}, {}, {}] });
      expect(spawned.map(stepOf)).toEqual([2]);
    });

    describe("while a recipe runs for every item of a list", () => {
      const itemOf = (task: string) => /^do (\w)$/m.exec(task)?.[1];
      /** One worker lists a, b and c. The others say which one they did; the one that gets `bad` fails. */
      const work = (how: string, bad: string) => (label: string) => {
        const item = itemOf(tasks.at(-1)!);
        return item
          ? store.step({
              sessionKey: `${KEY}::${how}::1::${"abc".indexOf(item)}`,
              stepIndex: 0,
              status: item === bad ? "error" : "done",
              note: `\`\`\`json\n"${item}!"\n\`\`\``,
            })
          : markDone(stepOf(label), '```json\n{"items":["a","b","c"]}\n```');
      };
      const lists = (step: string) =>
        recipe("sample", [
          'out: {"type":"object","properties":{"items":{"type":"array"}}}\nlist them',
          step,
          "write about {{steps.2.out}}",
        ]);
      const worked = () => tasks.map(itemOf).filter(Boolean);

      beforeEach(() => {
        recipe("part", ['out: {"type":"string"}\nreturn:\ndo {{item}}']);
      });

      it.each([
        ["the value of every item", "map", "", ["a!", "b!", "c!"]],
        ["the items that pass", "filter", "", ["a", "b", "c"]],
        ["what is left when one failed", "map", "a", ["b!", "c!"]],
      ])("goes on behind the last finished item, and keeps %s", async (_what, how, bad, list) => {
        const policy = bad ? "onError: continue-partial\n" : "";
        lists(`${how}: steps.1.out.items\n${policy}uses: globalcaos/part`);
        await interrupt(async (label, stop) => {
          if (itemOf(tasks.at(-1)!) === "c") {
            stop();
          }
          await work(how, bad)(label);
        });
        expect(await run(work(how, bad), { resume: true })).toMatchObject({ ok: true });
        expect(worked()).toEqual(["c"]);
        expect(tasks.at(-1)).toContain(`write about ${JSON.stringify(list)}`);
      });

      it("takes the whole list in every round of a loop", async () => {
        lists("map: steps.1.out.items\nloop: count 2\nuses: globalcaos/part");
        expect(await run(work("map", ""))).toMatchObject({ ok: true });
        expect(worked()).toEqual(["a", "b", "c", "a", "b", "c"]);
        expect(tasks.at(-1)).toContain('write about ["a!","b!","c!"]');
      });
    });

    describe("while a sub-recipe runs", () => {
      const PART = `${KEY}::uses::0`;
      const work = (label: string) =>
        markDone(stepOf(label), "ok", label.startsWith("globalcaos/part") ? PART : KEY);

      it("does not run the finished steps of the sub-recipe again", async () => {
        recipe("sample", ["uses: globalcaos/part", "sum up"]);
        recipe("part", ["pay the invoice", "file the invoice"]);
        await interrupt(async (label, stop) => {
          if (label === "globalcaos/part:step-1") {
            stop();
          }
          await work(label);
        });
        expect(await run(work, { resume: true })).toMatchObject({ ok: true });
        expect(spawned).toEqual(["globalcaos/part:step-1", "globalcaos/sample:step-1"]);
      });

      it("starts the sub-recipe anew when its plan is from an earlier run", async () => {
        recipe("sample", ["uses: globalcaos/part"]);
        recipe("part", ["pay the invoice", "file the invoice"]);
        await store.set({
          sessionKey: PART,
          intent: "i",
          runId: "earlier",
          kitRef: "globalcaos/part",
          steps: [{ title: "Step 1" }, { title: "Step 2" }],
        });
        await markDone(0, "ok", PART);
        await new Promise((resolve) => setTimeout(resolve, 5)); // the plans carry the time in milliseconds
        await store.set({
          sessionKey: KEY,
          intent: "i",
          runId: "interrupted",
          kitRef: "globalcaos/sample",
          steps: [{ title: "Step 1" }],
        });
        expect(await run(work, { resume: true })).toMatchObject({ ok: true });
        expect(spawned).toEqual(["globalcaos/part:step-0", "globalcaos/part:step-1"]);
      });
    });
  });

  describe("the last message of its worker", () => {
    /** Run with workers that mark no row: `say` gives the last message of each one, or rejects. */
    const live = (
      say: (label: string, task: string) => Promise<string>,
      over: Partial<RecipeRunOptions> = {},
    ) => {
      const replies = new Map<string, Promise<string>>();
      return run(async () => {}, {
        _spawnStep: async (task, label) => {
          spawned.push(label);
          tasks.push(task);
          const runId = `run-${spawned.length}`;
          replies.set(runId, say(label, task));
          return { ok: true, runId, childSessionKey: `agent:main:subagent:${runId}` };
        },
        workerReply: ({ runId }) => replies.get(runId)!,
        ...over,
      });
    };
    const CITY =
      'out: {"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}\nfind the city';
    const never = new Promise<string>(() => {});

    it("ends its step and reaches the next one", async () => {
      recipe("sample", [CITY, "write to {{steps.1.out.city}}"]);
      const found = 'I looked.\n\n```json\n{"city":"Oslo"}\n```';
      const result = await live(async (label) => (stepOf(label) === 0 ? found : "written"));
      expect(result).toMatchObject({ ok: true, results: [{ note: found }, { note: "written" }] });
      expect(tasks[1]).toContain("write to Oslo");
    });

    it.each([
      ["does a step", "uses: globalcaos/part"],
      ["runs for every item", "map: steps.1.out.items\nuses: globalcaos/part"],
      [
        "stands in for a failed step",
        "onError: fallback kit:globalcaos/part\nuses: globalcaos/not-there",
      ],
    ])("counts in a sub-recipe too that %s", async (_what, step) => {
      recipe("sample", ['out: {"type":"object"}\nlook', step]);
      recipe("part", ["return:\ndo it"]);
      const items = '```json\n{"items":["a"]}\n```';
      const say = async (label: string) =>
        label.startsWith("globalcaos/sample") ? items : "part done";
      expect(await live(say)).toMatchObject({ ok: true });
      expect(spawned).toEqual(["globalcaos/sample:step-0", "globalcaos/part:step-0"]);
    });

    it("counts for its own round of a loop", async () => {
      recipe("sample", ["loop: until-dry max 5\nlook for one more"]);
      const said = ["found one", "found two", "nothing new"];
      expect(await live(async () => said.shift()!)).toMatchObject({ ok: true });
      expect(spawned).toHaveLength(3);
    });

    it("says why the step failed when there is none", async () => {
      recipe("sample", ["do it", "publish"]);
      const result = await live(async () => {
        throw new Error("the run was cut off before its end");
      });
      expect(result).toMatchObject({
        ok: false,
        results: [
          { status: "error", note: "step ended in error: the run was cut off before its end" },
        ],
      });
      expect(spawned).toHaveLength(1);
    });

    it("does not count for a newer run in the same chat", async () => {
      recipe(
        "letter",
        ["write to {{name}}", "send the draft"],
        ["params:", "  name: { type: string }"],
      );
      let sayLate = (_text: string) => {};
      const late = new Promise<string>((resolve) => (sayLate = resolve));
      const letter = (name: string, say: Parameters<typeof live>[0]) =>
        live(say, { kitRef: "globalcaos/letter", parameters: { name } });
      const older = letter("Anna", () => late);
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      const newer = await letter("Berta", async (_label, task) => {
        sayLate("draft for Anna");
        await older;
        return task.includes("write to Berta") ? "draft for Berta" : "sent";
      });
      expect(newer).toMatchObject({
        ok: true,
        results: [{ note: "draft for Berta" }, { note: "sent" }],
      });
      expect(await older).toMatchObject({ ok: false });
      expect(spawned.map(stepOf)).toEqual([0, 0, 1]);
    });

    it("does not count for the next try when it comes after the time of its own", async () => {
      recipe("sample", ["onError: retry 1\ndo it"]);
      const now = Date.now.bind(Date);
      let passed = 0;
      vi.spyOn(Date, "now").mockImplementation(() => now() + passed);
      let sayLate = (_text: string) => {};
      const result = await live(async () => {
        if (spawned.length === 1) {
          setTimeout(() => (passed = 601_000), 20);
          return new Promise<string>((resolve) => (sayLate = resolve));
        }
        sayLate("the first one, late");
        await new Promise((resolve) => setTimeout(resolve, 50));
        return "the second one";
      });
      expect(result).toMatchObject({ ok: true, results: [{ note: "the second one" }] });
      expect(tasks[1]).toContain("step timed out after 10 minutes");
    });

    it("is checked in full, and its end is kept when it is long", async () => {
      recipe("sample", [CITY]);
      const city = "x".repeat(9_000);
      const said = `${"I looked. ".repeat(900)}\n\`\`\`json\n{"city":"${city}"}\n\`\`\``;
      const result = await live(async () => said, {});
      expect(result.ok).toBe(true);
      const note = result.results![0].note!;
      expect(note).toHaveLength(4_000);
      expect(said.endsWith(note.slice(1))).toBe(true);
    });

    it("is not waited for when somebody marks the row", async () => {
      recipe("sample", ["do it"]);
      const result = live(() => never);
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      await markDone(0, "settled by hand");
      expect(await result).toMatchObject({ ok: true, results: [{ note: "settled by hand" }] });
    });
  });

  describe("when somebody closes its plan", () => {
    const closed = { ok: false, errorMessage: expect.stringMatching(/was closed; this run stop/) };

    it.each([
      ["a plain step", "one", KEY],
      ["a step with a retry", "onError: retry 3\none", KEY],
      ["a step with a fallback", "onError: fallback kit: globalcaos/part\none", KEY],
      ["a loop", "loop: count 3\none", KEY],
      ["a sub-recipe", "uses: globalcaos/part", `${KEY}::uses::0`],
      ["a sub-recipe with a retry", "onError: retry 3\nuses: globalcaos/part", `${KEY}::uses::0`],
    ])("starts nothing more behind %s", async (_at, step, plan) => {
      recipe("sample", [step, "next"]);
      recipe("part", ["one part", "another part"]);
      const result = await run(async (label) => {
        await store.close({ sessionKey: KEY, status: "aborted" });
        // the worker does not know it and still reports
        await markDone(stepOf(label), "done", plan).catch(() => {});
      });
      expect(result).toMatchObject(closed);
      expect(spawned).toHaveLength(1);
      expect(archived()).toEqual([
        `${KEY} globalcaos/sample aborted`,
        ...(plan === KEY ? [] : [`${plan} globalcaos/part aborted`]),
      ]);
    });

    it("does not start when its question is answered after that", async () => {
      recipe(
        "sample",
        ["write about {{topic}}"],
        ["params:", '  topic: { type: "string", required: true, description: "the topic" }'],
      );
      const result = await run(async (label) => markDone(stepOf(label), "written"), {
        interactiveMode: true,
        onAskVar: () => {},
        _askResolver: async () => {
          await store.close({ sessionKey: KEY, status: "aborted" });
          return { topic: "tea" };
        },
      });
      expect(result).toMatchObject(closed);
      expect(spawned).toEqual([]);
    });
  });

  describe("when the plan cannot be written", () => {
    /** The next writes of a plan fail; after them it works again. */
    const failWrites = (count: number) => {
      const real = fsp.writeFile;
      vi.spyOn(fsp, "writeFile").mockImplementation((async (...args: Parameters<typeof real>) => {
        const [file] = args;
        const isPlan = typeof file === "string" && file.startsWith(store.rootDirPublic());
        if (isPlan && count-- > 0) {
          throw tooManyFiles();
        }
        return real(...args);
      }) as typeof real);
    };
    /** A worker as it is in life: the start returns at once, the work ends later. */
    const inBackground = (work: (n: number) => Promise<unknown>) => async () => {
      const n = spawned.length;
      events.push(`start ${n}`);
      void (async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        events.push(`end ${n}`);
        await work(n);
      })();
    };
    let events: string[];
    beforeEach(() => {
      events = [];
    });

    it.each([
      ["the next round of a loop", "loop: count 2\nimprove it", "done"],
      ["a retry", "onError: retry 3\nupload it", "error"],
    ] as const)(
      "waits for the worker of %s when its mark failed once",
      async (_of, step, first) => {
        recipe("sample", [step, "next"]);
        const result = await run(
          inBackground(async (n) => {
            const stepIndex = n === 3 ? 1 : 0;
            const status = n === 1 ? first : "done";
            await store.step({ sessionKey: KEY, stepIndex, status, note: `by worker ${n}` });
            if (n === 1) {
              failWrites(1);
            }
          }),
        );
        expect(result.ok).toBe(true);
        expect(events).toEqual(["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
      },
    );

    it("starts no worker for a round it cannot mark, and says why", async () => {
      recipe("sample", ["loop: count 2\nimprove it", "next"]);
      const result = await run(async (label) => {
        await markDone(stepOf(label), "round 1");
        failWrites(Infinity);
      });
      expect(result).toMatchObject({
        ok: false,
        errorMessage: expect.stringMatching(/cannot be written \(Error: EMFILE.*this run stopped/),
      });
      expect(spawned).toHaveLength(1);
    });

    it("hands on the value of a step when saving it failed once", async () => {
      recipe("sample", [
        'out: {"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}\nlook',
        "write to {{steps.1.out.city}}",
      ]);
      await run(async (label) => {
        await markDone(stepOf(label), '```json\n{"city":"Oslo"}\n```');
        if (spawned.length === 1) {
          failWrites(1);
        }
      });
      expect(tasks[1]).toContain("write to Oslo");
    });

    it("closes the plan of a finished run although that failed once", async () => {
      recipe("sample", ["one"]);
      vi.spyOn(store, "close").mockRejectedValueOnce(tooManyFiles());
      const result = await run((label) => markDone(stepOf(label), "done"));
      expect(result).toMatchObject({ ok: true, results: [{ note: "done" }] });
      expect(result.errorMessage).toBeUndefined();
      expect(archived()).toEqual([`${KEY} globalcaos/sample done`]);
    });

    it.each([
      ["done", true, /^recipe-runner: the plan of run .* cannot be written \(Error: EMFILE/],
      [
        "error",
        false,
        /step 1 \(Step 1\) failed: .*the report; the plan of run .* cannot be written/,
      ],
    ] as const)("says when a run that ends as %s cannot close its plan", async (end, ok, said) => {
      recipe("sample", ["one"]);
      vi.spyOn(store, "close").mockRejectedValue(tooManyFiles());
      const result = await run(() =>
        store.step({ sessionKey: KEY, stepIndex: 0, status: end, note: "the report" }),
      );
      expect(result).toMatchObject({ ok, results: [{ status: end }] });
      expect(result.errorMessage).toMatch(said);
    });
  });

  describe("when it has to ask for a value", () => {
    const usable = { topic: "tea" };
    const unusable: Array<[string, Record<string, string> | null]> = [
      ["nobody answers", null],
      ["the answer leaves the value out", {}],
      ["the answer is not allowed", { topic: "mud" }],
    ];
    const ask = (
      resolver: RecipeRunOptions["_askResolver"],
      over: Partial<RecipeRunOptions> = {},
    ): Promise<RecipeRunResult> =>
      run((label) => markDone(stepOf(label), "new"), {
        interactiveMode: true,
        onAskVar: () => {},
        _askResolver: resolver,
        ...over,
      });
    /** What a stopped gateway leaves behind: a plan with one step done. */
    const interrupted = async (status: Plan["status"]) => {
      await store.set({
        sessionKey: KEY,
        intent: "i",
        runId: "interrupted",
        kitRef: "globalcaos/sample",
        steps: [{ title: "Step 1" }, { title: "Step 2" }],
      });
      await markDone(0, "worth keeping");
      await store.setStatus(KEY, status);
    };

    beforeEach(() => {
      recipe(
        "sample",
        ["do one", "write about {{topic}}"],
        ["params:", '  topic: { type: "enum", enum: ["tea", "wine"], required: true }'],
      );
    });

    it.each(unusable)("closes the plan of the question when %s", async (_when, answers) => {
      const result = await ask(async () => answers);
      expect(result).toMatchObject({ ok: false, errorMessage: expect.stringContaining("topic") });
      expect(spawned).toEqual([]);
      expect(await store.get(KEY)).toBeNull();
      expect(archived()).toEqual([`${KEY} globalcaos/sample aborted`]);
    });

    it("closes the plan of the question when the answer is no limit a step can have", async () => {
      recipe(
        "sample",
        ["max-tokens: {{limit}}\nwrite"],
        ["params:", '  limit: { type: "string", required: true }'],
      );
      const result = await ask(async () => ({ limit: "plenty" }));
      expect(result).toMatchObject({
        ok: false,
        errorMessage: expect.stringContaining('step 1 max-tokens: "{{limit}}"'),
      });
      expect(result.errorMessage).not.toContain("plenty");
      expect(spawned).toEqual([]);
      expect(archived()).toEqual([`${KEY} globalcaos/sample aborted`]);
    });

    it.each(["in_progress", "blocked-awaiting-input"] as const)(
      "asks on the plan it resumes and goes on from there (%s)",
      async (left) => {
        await interrupted(left);
        let asking: Plan | null = null;
        const result = await ask(
          async () => {
            asking = await store.get(KEY);
            return usable;
          },
          { resume: true },
        );
        expect(asking).toMatchObject({
          runId: "interrupted",
          status: "blocked-awaiting-input",
          steps: [{ note: "worth keeping" }, { status: "pending" }],
        });
        expect(spawned.map(stepOf)).toEqual([1]);
        expect(result).toMatchObject({
          ok: true,
          planId: "interrupted",
          results: [{ note: "worth keeping" }, { note: "new" }],
        });
      },
    );

    it.each(unusable)("leaves the plan it should resume when %s", async (_when, answers) => {
      await interrupted("in_progress");
      const result = await ask(async () => answers, { resume: true });
      expect(result.ok).toBe(false);
      expect(await store.get(KEY)).toMatchObject({
        runId: "interrupted",
        status: "in_progress",
        steps: [{ status: "done", note: "worth keeping" }, { status: "pending" }],
      });
    });

    it("does not ask when the plan to resume cannot be read", async () => {
      await interrupted("in_progress");
      const get = vi.spyOn(store, "get").mockRejectedValue(tooManyFiles());
      const resolver = vi.fn(async () => usable);
      const result = await ask(resolver, { resume: true });
      get.mockRestore();
      expect(result.errorMessage).toMatch(/could not read the plan to resume.*EMFILE/);
      expect(resolver).not.toHaveBeenCalled();
      expect(await store.get(KEY)).toMatchObject({
        runId: "interrupted",
        status: "in_progress",
        steps: [{ note: "worth keeping" }, { status: "pending" }],
      });
    });

    it("resumes a plan that was left waiting once the value is given", async () => {
      await interrupted("blocked-awaiting-input");
      let working: Plan | null = null;
      const result = await run(
        async (label) => {
          working = await store.get(KEY);
          await markDone(stepOf(label), "new");
        },
        { resume: true, parameters: usable },
      );
      expect(spawned.map(stepOf)).toEqual([1]);
      expect(working).toMatchObject({ runId: "interrupted", status: "in_progress" });
      expect(result).toMatchObject({ ok: true, planId: "interrupted" });
    });
  });

  describe("the values of a recipe in a task", () => {
    const params = (...names: string[]) => [
      "params:",
      ...names.map((name) => `  ${name}: { type: "string" }`),
    ];

    it.each([
      ["a dollar sign twice", "cash $$"],
      ["what stands for the match", "$& and $`"],
      ["the name of another value", "{{other}}"],
    ])("gives a value that holds %s as it is", async (_what, topic) => {
      recipe("sample", ["write about {{topic}}, for {{other}}"], params("topic", "other"));
      await run((label) => markDone(stepOf(label), "done"), {
        parameters: { topic, other: "tea" },
      });
      expect(tasks[0]).toContain(`write about ${topic}, for tea`);
    });

    it("fills in a name with blanks inside the braces", async () => {
      recipe("sample", ["write about {{ topic }}"], params("topic"));
      await run((label) => markDone(stepOf(label), "done"), { parameters: { topic: "tea" } });
      expect(tasks[0]).toContain("write about tea");
    });

    it("compares the item of a filter as it is", async () => {
      recipe("sample", [
        'out: {"type":"array"}\nlist them',
        'out: {"type":"array"}\nfilter: steps.1.out\nkeep: {{item}} == "$&"\nuses: globalcaos/part',
      ]);
      recipe("part", ["return:\ndo one part"]);
      const result = await run((label) =>
        label.startsWith("globalcaos/part")
          ? markDone(0, "kept", `${KEY}::filter::1::1`)
          : markDone(0, '```json\n["a","$&"]\n```'),
      );
      expect(result.errorMessage).toBeUndefined();
      expect(result.results?.[1].note).toBe("filtered globalcaos/part over 2 → 1:\n- $&");
    });
  });

  describe("the schema of a step", () => {
    it("stops the run before any work when it is no schema", async () => {
      recipe("sample", ["do it", 'out: {"type":"object","required":42}\nsend it']);
      const result = await run((label) => markDone(stepOf(label), "{}"));
      expect(result).toMatchObject({
        ok: false,
        errorMessage: expect.stringMatching(/step 2 out:.*data\/required must be array/),
      });
      expect(spawned).toEqual([]);
      expect(await store.get(KEY)).toBeNull();
    });

    it("may carry the same id in two steps and in two runs", async () => {
      const out = 'out: {"$id":"urn:example:reply","type":"object","required":["id"]}';
      recipe("sample", [`${out}\nask`, `${out}\nask again`]);
      for (let i = 0; i < 2; i++) {
        const result = await run((label) => markDone(stepOf(label), '{"id":1}'));
        expect(result).toMatchObject({ ok: true, results: [{ note: '{"id":1}' }, {}] });
      }
      expect(spawned).toHaveLength(4);
    });

    describe("in a loop", () => {
      const ID = 'out: {"type":"object","properties":{"id":{"type":"number"}},"required":["id"]}';
      /** Every worker gives the next of these replies, and "ok" when none is left. */
      const answer = (...replies: string[]) =>
        run((label) => markDone(stepOf(label), replies.shift() ?? "ok"));

      it("gives the next step the last value that fits", async () => {
        recipe("sample", [`${ID}\nloop: until-dry max 5\nlook on`, "use {{steps.1.out.id}}"]);
        const result = await answer('{"id":1}', '{"id":2}', "nothing new");
        expect(result).toMatchObject({
          ok: true,
          results: [{ note: expect.stringContaining("looped 3×") }, {}],
        });
        expect(spawned.map(stepOf)).toEqual([0, 0, 0, 1]);
        expect(tasks.at(-1)).toContain("use 2");
      });

      it("asks again when no round gave a value that fits", async () => {
        recipe("sample", [`${ID}\nloop: count 2\nlook on`, "use {{steps.1.out.id}}"]);
        expect(await answer('{"wrong":1}', '{"wrong":2}', '{"id":3}')).toMatchObject({ ok: true });
        expect(spawned.map(stepOf)).toEqual([0, 0, 0, 1]);
        expect(tasks[2]).toContain("must have required property 'id'");
        expect(tasks[3]).toContain("use 3");
      });

      it("fails when no value ever fits", async () => {
        recipe("sample", [`${ID}\nloop: count 2\nlook on`, "go on"]);
        const result = await run((label) => markDone(stepOf(label), '{"wrong":1}'));
        expect(result).toMatchObject({
          ok: false,
          results: [{ status: "error", note: expect.stringContaining("never satisfied") }],
        });
        expect(spawned.map(stepOf)).not.toContain(1);
      });

      it("returns the value when the step ends the recipe", async () => {
        recipe("sample", [`${ID}\nloop: count 2\nreturn:\nlook on`, "go on"]);
        const result = await answer('{"id":1}', '{"id":2}');
        expect(result).toMatchObject({ ok: true, returnValue: { id: 2 } });
      });
    });
  });

  describe("a sub-recipe", () => {
    /** Workers that report these notes one after the other, each on the plan its recipe runs on. */
    const report = (notes: string[], subPlan: string) => (label: string) =>
      markDone(
        stepOf(label),
        notes.shift() ?? "ok",
        label.startsWith("globalcaos/sample") ? KEY : subPlan,
      );

    it.each([
      ["that does a step", "uses: globalcaos/part", "uses::1"],
      [
        "that stands in for a failed step",
        "onError: fallback kit:globalcaos/part\nuses: globalcaos/not-there",
        "fallback::1",
      ],
      ["for every item of a list", "map: steps.1.out.items\nuses: globalcaos/part", "map::1::0"],
    ])("%s gets the inputs of the step by name", async (_what, step, subPlan) => {
      recipe(
        "sample",
        [
          'out: {"type":"object","properties":{"topic":{},"size":{},"items":{}}}\nlook',
          `in: [{"name":"topic","from":"steps.1.out.topic"},{"name":"size","from":"steps.1.out.size"}]\n${step}`,
        ],
        ["params:", '  topic: { type: "string" }', '  lang: { type: "string" }'],
      );
      recipe(
        "part",
        ["write about {{topic}} in {{lang}}, {{size}}"],
        [
          "params:",
          ...["topic", "lang", "size"].map(
            (name) => `  ${name}: { type: "string", required: true }`,
          ),
        ],
      );
      const found = '{"topic":"tea","size":{"pages":2},"items":["a"]}';
      const result = await run(report([found], `${KEY}::${subPlan}`), {
        parameters: { topic: "wine", lang: "French" },
      });
      expect(result.errorMessage).toBeUndefined();
      expect(tasks[1]).toContain('write about tea in French, {"pages":2}');
    });

    it("reads what the steps before it gave, and gives what its last step reports", async () => {
      recipe("sample", ["find the file", "uses: globalcaos/part", "sum up"]);
      recipe("part", ["process the file found above", "check it", "when: 1 == 2\nrepair it"]);
      const notes = ["it is a.txt", "it has 3 lines", "all lines are right"];
      expect(await run(report(notes, `${KEY}::uses::1`))).toMatchObject({ ok: true });
      expect(tasks[1]).toContain("- globalcaos/sample, step 1 (Step 1): it is a.txt\n");
      expect(tasks[2]).toContain(
        "- globalcaos/sample, step 1 (Step 1): it is a.txt\n- Step 1 (Step 1): it has 3 lines\n",
      );
      expect(tasks[3]).toContain(
        "- Step 2 (Step 2): composed globalcaos/part (3 sub-steps): all lines are right\n",
      );
    });

    it("that was lifted out of a recipe works like the step it was", async () => {
      recipe("sample", ["find the file", "process the file found above", "sum up"]);
      /** For each worker, which reports of earlier ones are in its task. */
      const seen = async () => {
        const reports = ["it is a.txt", "it has 3 lines", "all is well"];
        spawned = [];
        tasks = [];
        await run(report([...reports], `${KEY}::uses::1`));
        return tasks.map((task) => reports.filter((text) => task.includes(text)));
      };
      const before = await seen();
      expect(before).toEqual([[], ["it is a.txt"], ["it is a.txt", "it has 3 lines"]]);
      const what = { from: "sample", section: "2", slug: "process-file", title: "Process a file" };
      expect(await extractSection([recipes], what)).toMatchObject({ ok: true });
      expect(await seen()).toEqual(before);
      expect(spawned[1]).toBe("globalcaos/process-file:step-0");
    });

    it("in a loop ends it when its last step has nothing new", async () => {
      recipe("sample", ["loop: until-dry max 5\nuses: globalcaos/part"]);
      recipe("part", ["look for one more"]);
      await run(report(["found one", "nothing new"], `${KEY}::uses::0`));
      expect(spawned).toHaveLength(2);
    });
  });

  describe("when a newer run takes the session", () => {
    const replaced = { ok: false, errorMessage: expect.stringMatching(/replaced by a newer run/) };

    const signal = () => {
      let give!: () => void;
      const given = new Promise<void>((resolve) => {
        give = resolve;
      });
      return { give, given };
    };
    /** How a run ended, or that it goes on long after it should have stopped. */
    const endOf = (result: Promise<RecipeRunResult>) => {
      let timer: NodeJS.Timeout | undefined;
      const tooLong = new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("still running"), 10_000);
      });
      return Promise.race([result, tooLong]).finally(() => clearTimeout(timer));
    };
    /** Start a run whose workers never report back; go on once its first group is out. */
    const startStuck = async (over: Partial<RecipeRunOptions>, groupSize = 1) => {
      const out = signal();
      const result = run(async () => {
        if (spawned.length === groupSize) {
          out.give();
        }
      }, over);
      await out.given;
      return { result };
    };
    /** A run whose second worker is still busy while the older run has time to notice. */
    const runNewer = (older: Promise<RecipeRunResult>, over: Partial<RecipeRunOptions>) =>
      run(async (label) => {
        if (stepOf(label) === 1) {
          await endOf(older);
        }
        await markDone(stepOf(label), `by ${label}`);
      }, over);

    it.each([
      ["a plain step", ["wait", "next"], [], 1],
      ["a step that is retried after an error", ["onError: retry 3\nwait", "next"], [], 1],
      ["a loop", ["loop: count 3\nwait", "next"], [], 1],
      ["a skill step", ["invoke skill: demo\nwait", "next"], [], 1],
      [
        "a parallel group",
        ["wait", "wait", "next"],
        ["parallelism:", "  groups:", "    - [0, 1]", "    - [2]"],
        2,
      ],
    ])("stops at %s and leaves the newer plan alone", async (_at, steps, frontmatter, group) => {
      recipe("older", steps, frontmatter);
      recipe("newer", ["one", "two"]);
      const skillOutcomes: boolean[] = [];
      const older = await startStuck(
        {
          kitRef: "globalcaos/older",
          skillLibrary: { read: () => ({ steps: ["do it"] }) } as never,
          onSkillOutcome: (_skill, success) => skillOutcomes.push(success),
        },
        group,
      );
      const started = [...spawned];
      const newer = await runNewer(older.result, { kitRef: "globalcaos/newer" });
      expect(await endOf(older.result)).toMatchObject(replaced);
      expect(newer).toMatchObject({
        ok: true,
        results: [{ note: "by globalcaos/newer:step-0" }, { note: "by globalcaos/newer:step-1" }],
      });
      expect(spawned).toEqual([...started, "globalcaos/newer:step-0", "globalcaos/newer:step-1"]);
      expect(archived()).toEqual([`${KEY} globalcaos/newer done`]);
      expect(skillOutcomes).toEqual([]);
    });

    it("stops although the newer run has already ended when it looks", async () => {
      recipe("older", ["onError: retry 3\nwait", "next"]);
      recipe("newer", ["one"]);
      const olderOut = signal();
      const newerEnded = signal();
      const older = run(
        async () => {
          olderOut.give();
          await newerEnded.given;
        },
        { kitRef: "globalcaos/older" },
      );
      await olderOut.given;
      await run((label) => markDone(stepOf(label), "done"), { kitRef: "globalcaos/newer" });
      newerEnded.give();
      expect(await endOf(older)).toMatchObject(replaced);
      expect(spawned).toEqual(["globalcaos/older:step-0", "globalcaos/newer:step-0"]);
      expect(archived()).toEqual([`${KEY} globalcaos/newer done`]);
    });

    it("stops when a plan is set by hand in place of its own", async () => {
      recipe("sample", ["one", "two"]);
      const older = await startStuck({});
      await store.set({
        sessionKey: KEY,
        intent: "i",
        runId: "by-hand",
        steps: [{ title: "One" }, { title: "Two" }],
      });
      await markDone(0, "by hand");
      expect(await endOf(older.result)).toMatchObject(replaced);
      expect(spawned.map(stepOf)).toEqual([0]);
      expect(await store.get(KEY)).toMatchObject({
        runId: "by-hand",
        status: "in_progress",
        steps: [{ note: "by hand" }, { status: "pending" }],
      });
    });

    it("stops when a resumed run goes on with its plan", async () => {
      recipe("sample", ["one", "two"]);
      const older = await startStuck({});
      const resumed = await runNewer(older.result, { resume: true });
      const stopped = await endOf(older.result);
      expect(stopped).toMatchObject(replaced);
      expect(resumed).toMatchObject({ ok: true, planId: (stopped as RecipeRunResult).planId });
      expect(spawned.map(stepOf)).toEqual([0, 0, 1]);
      expect(archived()).toEqual([`${KEY} globalcaos/sample done`]);
    });

    it("stops the sub-recipe it waits for, and starts no fallback for it", async () => {
      recipe("older", ["onError: fallback kit: globalcaos/spare\nuses: globalcaos/part", "next"]);
      recipe("part", ["one", "two"]);
      recipe("spare", ["instead"]);
      recipe("newer", ["one", "two"]);
      const older = await startStuck({ kitRef: "globalcaos/older" });
      await runNewer(older.result, { kitRef: "globalcaos/newer" });
      expect(await endOf(older.result)).toMatchObject(replaced);
      expect(spawned).toEqual([
        "globalcaos/part:step-0",
        "globalcaos/newer:step-0",
        "globalcaos/newer:step-1",
      ]);
      expect(archived()).toEqual([
        `${KEY} globalcaos/newer done`,
        `${KEY}::uses::0 globalcaos/part aborted`,
      ]);
    });

    it("does not write over the plans of the newer run's sub-recipes", async () => {
      recipe("sample", [
        'out: {"type":"array"}\nlist the parts',
        "onError: continue-partial\nmap: steps.1.out\nuses: globalcaos/part",
      ]);
      recipe("part", ["do one part"]);
      const parts = '```json\n["a","b"]\n```';
      const olderAtPart = signal();
      const newerAtLastPart = signal();
      const older = run(async (label) => {
        if (label === "globalcaos/sample:step-0") {
          return markDone(0, parts);
        }
        olderAtPart.give();
        return newerAtLastPart.given;
      });
      await olderAtPart.given;
      const partPlans = [`${KEY}::map::1::0`, `${KEY}::map::1::1`];
      const newer = await run(async (label) => {
        if (label === "globalcaos/sample:step-0") {
          return markDone(0, parts);
        }
        const plan = partPlans.shift();
        if (partPlans.length === 0) {
          newerAtLastPart.give();
          await endOf(older);
        }
        return markDone(0, "part done", plan);
      });
      expect(newer).toMatchObject({
        ok: true,
        results: [
          { status: "done" },
          { note: "mapped globalcaos/part over 2 → 2:\n- part done\n- part done" },
        ],
      });
      expect(await endOf(older)).toMatchObject(replaced);
    });

    it("does not use the newer plan when its own question is answered at last", async () => {
      recipe(
        "older",
        ["write about {{topic}}", "next"],
        ["params:", '  topic: { type: "string", required: true, description: "the topic" }'],
      );
      const asked = signal();
      const answered = signal();
      const older = run(async (label) => markDone(stepOf(label), "by the older run"), {
        kitRef: "globalcaos/older",
        interactiveMode: true,
        onAskVar: asked.give,
        _askResolver: async () => {
          await answered.given;
          return { topic: "tea" };
        },
      });
      await asked.given;
      // the newer plan has a question of its own
      await store.set({ sessionKey: KEY, intent: "i", runId: "newer", steps: [{ title: "One" }] });
      await store.setStatus(KEY, "blocked-awaiting-input");
      answered.give();
      expect(await endOf(older)).toMatchObject(replaced);
      expect(spawned).toEqual([]);
      expect(await store.get(KEY)).toMatchObject({
        runId: "newer",
        status: "blocked-awaiting-input",
        steps: [{ status: "pending" }],
      });
    });
  });
});
