import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { PlanStore, type StoredPlan } from "../plan-store.js";
import type { RecipeRunResult } from "../recipe-runner.js";
import { breakOff, json, KEY, recipeBench, type Say } from "./recipe.test-harness.js";

/**
 * The gateway can stop after any write of a plan. Every recipe here runs once as a whole, and the plans folder is copied
 * after each write; then a resumed run goes on from each copy. It has to come to the same end, no worker whose reply was
 * saved by then may do its work again, and no plan may stay behind. A step that had just failed gets a new try.
 */
describe("a recipe that goes on after a stop", () => {
  const bench = recipeBench();
  const SAMPLE = "globalcaos/sample:step-0";
  const LIST = 'out: {"type":"array"}\n';
  const NUMBER = 'out: {"type":"object","required":["n"]}\n';
  const said: Say = (label) => `said by ${label}`;

  /** A worker signs what it says, so that a copy shows whose replies it holds. */
  const signed =
    (say: Say): Say =>
    async (label, task, nth) => {
      const by = `\n(worker ${nth})`;
      try {
        return (await say(label, task, nth)) + by;
      } catch (err) {
        throw new Error((err as Error).message + by, { cause: err });
      }
    };
  const unsigned = (value: unknown) =>
    JSON.stringify(value)?.replace(/(?:\\n|\s)*\(worker \d+\)/g, "");
  const seen = ({ ok, errorMessage, results, returnValue }: RecipeRunResult) => ({
    end: unsigned({ ok, errorMessage, results, returnValue }),
    workers: bench.counts(),
    lastTask: unsigned(bench.tasks.at(-1)),
    leftBehind: [] as string[],
  });

  /** A store on the bench's folder that shows a copy of it to `look` after every write, with the plans in it. */
  const copying = (look: (copy: PlanStore, plans: StoredPlan[]) => void) => {
    let copies = 0;
    const store = new PlanStore({
      rootDir: bench.store.rootDirPublic(),
      onMutation: () => {
        const rootDir = path.join(bench.home, "copies", String(copies++));
        fs.cpSync(store.rootDirPublic(), rootDir, {
          recursive: true,
          filter: (file) => !file.endsWith(".lock"),
        });
        const copy = new PlanStore({ rootDir });
        look(copy, bench.livePlans(copy));
      },
    });
    return store;
  };
  const failing = (plans: StoredPlan[]) =>
    plans.some((plan) => plan.steps.some((step) => step.status === "error"));

  async function goesOnFromEveryStop(say: Say) {
    const stops: { copy: PlanStore; saved: number[]; rows: string[] }[] = [];
    const saved = new Set<number>();
    const planStore = copying((copy, plans) => {
      const all = JSON.stringify([...plans, ...bench.archived(copy)]);
      for (const [, nth] of all.matchAll(/\(worker (\d+)\)/g)) {
        saved.add(Number(nth));
      }
      if (plans.some((plan) => plan.sessionKey === KEY) && !failing(plans)) {
        const rows = plans.flatMap((plan) =>
          plan.steps.map((s, i) => `${plan.kitRef} ${i + 1}: ${s.status} ${s.note ?? ""}`),
        );
        stops.push({ copy, saved: [...saved], rows });
      }
    });
    const want = seen(await bench.run(signed(say), { planStore }));
    const labels = [...bench.spawned];
    expect(want.end).toContain('"ok":true');
    expect(stops.length).toBeGreaterThan(3);

    const wrong: unknown[] = [];
    for (const stop of stops) {
      bench.spawned.length = 0;
      bench.tasks.length = 0;
      const got = seen(await bench.run(signed(say), { planStore: stop.copy, resume: true }));
      for (const nth of stop.saved) {
        const label = labels[nth - 1];
        got.workers[label] = (got.workers[label] ?? 0) + 1;
      }
      got.lastTask ??= want.lastTask;
      got.leftBehind = bench.livePlans(stop.copy).map((plan) => plan.sessionKey);
      if (!isDeepStrictEqual(got, want)) {
        wrong.push({ stop: stop.rows, got, want });
      }
    }
    expect(wrong).toEqual([]);
  }

  it("keeps what the recipes of a group gave", async () => {
    bench.recipe(
      "sample",
      [
        `${LIST}list them`,
        "uses: globalcaos/left",
        `${NUMBER}uses: globalcaos/right`,
        "publish {{steps.3.out.n}}",
      ],
      ["parallelism:", "  groups: [[0], [1, 2], [3]]"],
    );
    bench.recipe("left", ["left one", "left two"]);
    bench.recipe("right", ["right one", `${NUMBER}return:\nright two`, "never"]);
    await goesOnFromEveryStop((label, task, nth) => {
      if (label === SAMPLE) {
        return json(["a"]);
      }
      return label === "globalcaos/right:step-1" ? json({ n: 5 }) : said(label, task, nth);
    });
  });

  it("goes on with a recipe in a recipe in a recipe", async () => {
    bench.recipe("sample", ["one", "uses: globalcaos/mid", "publish"]);
    bench.recipe("mid", ["mid one", "uses: globalcaos/low", "mid three"]);
    bench.recipe("low", ["low one", "low two"]);
    await goesOnFromEveryStop(said);
  });

  it("knows what its guards decided", async () => {
    bench.recipe("sample", [
      'out: {"type":"object","required":["go"],"properties":{"go":{"type":"boolean"}}}\nlook',
      "when: steps.1.out.go == true\ndo it",
      "when: steps.1.out.go == false\nleave it",
      "publish",
    ]);
    await goesOnFromEveryStop((label, task, nth) =>
      label === SAMPLE ? json({ go: true }) : said(label, task, nth),
    );
  });

  it("leaves out what a guard had left out, although it reads differently now", async () => {
    const steps = (guard: string) => ["look", `when: ${guard}\n${NUMBER}count`, "publish"];
    bench.recipe("sample", steps("1 == 2"));
    const stops: PlanStore[] = [];
    const planStore = copying(
      (copy, plans) => plans[0]?.steps[2].status === "in_progress" && stops.push(copy),
    );
    await bench.run(said, { planStore });
    bench.recipe("sample", steps("1 == 1"));
    bench.spawned.length = 0;
    expect(await bench.run(said, { planStore: stops[0], resume: true })).toMatchObject({
      ok: true,
    });
    expect(bench.spawned).toEqual(["globalcaos/sample:step-2"]);
  });

  it("is still for the request it was started with, whatever the call says that resumes it", async () => {
    bench.recipe("sample", ["look", "uses: globalcaos/part"]);
    bench.recipe("part", ["repair it"]);
    const stops: PlanStore[] = [];
    const planStore = copying(
      (copy, plans) => plans[0]?.steps[1].status === "in_progress" && stops.push(copy),
    );
    await bench.run(said, { planStore, intent: "a page with the tides" });
    bench.tasks.length = 0;
    await bench.run(said, { planStore: stops[0], resume: true, intent: "go on" });
    expect(bench.tasks).toEqual([
      expect.stringContaining("\nThe run is for this request: a page with the tides\n"),
    ]);
  });

  it("does not count a failure before the stop as a loss when the step went well after it", async () => {
    bench.recipe("sample", ["look", "count"], ["parallelism:", "  groups: [[0, 1]]"]);
    const stops: PlanStore[] = [];
    const planStore = copying(
      (copy, plans) => failing(plans) && plans[0].steps[1].status !== "error" && stops.push(copy),
    );
    await bench.run((label) => (label === SAMPLE ? breakOff() : "ok"), { planStore });
    const { results } = await bench.run(() => "ok", { planStore: stops[0], resume: true });
    expect(results).toMatchObject([{ status: "done" }, { status: "done" }]);
    expect(results?.[0]).not.toHaveProperty("lost");
  });

  it.each([
    ["a worker starts", ["look", "repair it"], KEY],
    ["a guard is judged", [`${LIST}look`, "when: steps.1.out\nrepair it"], KEY],
    ["a recipe in it goes on", ["uses: globalcaos/part"], `${KEY}::uses::0`],
  ])("goes on when its plan could not be read just before %s", async (_when, steps, key) => {
    const say = () => json(["a"]);
    bench.recipe("sample", steps);
    bench.recipe("part", ["look", "repair it"]);
    const get = bench.store.get.bind(bench.store);
    const broken = vi.spyOn(bench.store, "get").mockImplementation(async (...args) => {
      const plan = await get(...args);
      if (args[0] === key && plan?.steps[1].status === "in_progress") {
        throw new Error("EMFILE: too many open files");
      }
      return plan;
    });
    const stopped = await bench.run(say);
    expect(stopped.errorMessage).toMatch(/cannot be read \(.*EMFILE.*resume: true/);
    expect(bench.spawned).toHaveLength(1);
    broken.mockRestore();
    expect(await bench.run(say, { resume: true })).toMatchObject({ ok: true });
    expect(bench.spawned).toHaveLength(2);
    expect(bench.livePlans()).toEqual([]);
  });

  it("does nothing twice that a recipe did beside the one whose plan could not be read", async () => {
    bench.recipe(
      "sample",
      ["uses: globalcaos/left", "uses: globalcaos/right"],
      ["parallelism:", "  groups: [[0, 1]]"],
    );
    bench.recipe("left", ["look", "repair it"]);
    bench.recipe("right", ["send the letters", "file the copies"]);
    const get = bench.store.get.bind(bench.store);
    let isAsked = false;
    const broken = vi.spyOn(bench.store, "get").mockImplementation(async (...args) => {
      const plan = await get(...args);
      if (args[0] === `${KEY}::uses::0` && plan?.steps[1].status === "in_progress") {
        isAsked = true;
        throw new Error("EMFILE: too many open files");
      }
      return plan;
    });
    // The letters are out when the plan of the other recipe breaks.
    const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000 });
    const stopped = await bench.run(async (label) => {
      if (label === "globalcaos/left:step-0") {
        await until(() => expect(bench.spawned).toContain("globalcaos/right:step-1"));
      }
      if (label === "globalcaos/right:step-1") {
        await until(() => expect(isAsked).toBe(true));
      }
      return "ok";
    });
    expect(stopped.errorMessage).toMatch(/cannot be read \(.*EMFILE.*resume: true/);
    broken.mockRestore();
    expect(await bench.run(said, { resume: true })).toMatchObject({ ok: true });
    expect(Object.values(bench.counts())).toEqual([1, 1, 1, 1]);
  });

  it("hands on long replies as they were", async () => {
    const lines = Array.from({ length: 900 }, (_, i) => `line ${i}`);
    bench.recipe("sample", [
      `${LIST}list them`,
      "uses: globalcaos/part",
      "publish {{steps.1.out}} and {{steps.2.out}}",
    ]);
    bench.recipe("part", ["look", "return:\nwrite it all"]);
    await goesOnFromEveryStop((label, task, nth) => {
      if (label === SAMPLE) {
        return json(lines);
      }
      return label === "globalcaos/part:step-1" ? lines.join("\n") : said(label, task, nth);
    });
  });

  describe("in a loop", () => {
    it("keeps the rounds that were done", async () => {
      bench.recipe("sample", ["loop: count 3\nlook", "publish"]);
      await goesOnFromEveryStop(said);
    });

    it.each([
      ["fewer", "2", 0],
      ["more", "4", 2],
    ])("has %s rounds when its recipe asks for that now", async (_what, rounds, left) => {
      const params = ["params:", '  rounds: { type: "integer" }'];
      bench.recipe("sample", ["loop: count {{rounds}}\nlook"], params);
      const stops: PlanStore[] = [];
      const planStore = copying(
        (copy, plans) => plans[0]?.steps[0].note?.startsWith("loop 3/5") && stops.push(copy),
      );
      await bench.run(said, { planStore, parameters: { rounds: "5" } });
      bench.spawned.length = 0;
      const over = { planStore: stops[0], resume: true, parameters: { rounds } };
      expect(await bench.run(said, over)).toMatchObject({ ok: true });
      expect(bench.spawned).toHaveLength(left);
    });

    it("counts a round whose reply was there, although its recipe asks for fewer now", async () => {
      const recipe = (max: number) =>
        bench.recipe("sample", [`loop: until-dry max ${max}\nuses: globalcaos/part`]);
      recipe(3);
      bench.recipe("part", ["look"]);
      const stops: PlanStore[] = [];
      const planStore = copying((copy, plans) => {
        const parent = plans.find((plan) => plan.sessionKey === KEY);
        const came = JSON.stringify(parent?.steps[0].progress ?? {});
        if (came.includes('"rounds":1') && came.includes('"reply":')) {
          stops.push(copy);
        }
      });
      await bench.run((_label, _task, nth) => `link ${nth} is broken`, { planStore });
      recipe(1);
      bench.spawned.length = 0;
      const result = await bench.run(said, { planStore: stops[0], resume: true });
      expect(result.results?.[0].note).toMatch(
        /^looped 2× .*link 1 is broken\s+.*link 2 is broken$/,
      );
      expect(bench.spawned).toEqual([]);
    });

    it("keeps what its rounds found", async () => {
      bench.recipe("sample", ["loop: until-dry\nuses: globalcaos/part", "publish"]);
      bench.recipe("part", ["one", "two"]);
      await goesOnFromEveryStop((label, task, nth) =>
        label === "globalcaos/part:step-1" && task.split("said by").length > 3
          ? "nothing new"
          : said(label, task, nth),
      );
    });

    it.each([
      ["as values", json(["link 2"])],
      ["also when one of them gave no value", "link 2 is broken"],
    ])("keeps what its rounds found, %s", async (_how, second) => {
      bench.recipe("sample", [`${LIST}loop: until-dry max 4\nlook`, "repair {{steps.1.out}}"]);
      const rounds = ["", json(["link 1"]), second, `nothing new\n${json([])}`];
      await goesOnFromEveryStop((label, task, nth) => {
        if (label !== SAMPLE) {
          return said(label, task, nth);
        }
        const round = Number(/loop (\d)\/4/.exec(task)?.[1]);
        return rounds[round] ?? json(["link 1", "link 2"]);
      });
    });

    it("keeps the rounds that a recipe did", async () => {
      bench.recipe("sample", ["loop: count 3\nuses: globalcaos/part", "publish"]);
      bench.recipe("part", ["one", "two"]);
      await goesOnFromEveryStop(said);
    });

    it("keeps the items of a list that were done in its round", async () => {
      bench.recipe("sample", [
        `${LIST}list them`,
        `${LIST}map: steps.1.out\nloop: count 2\nuses: globalcaos/part`,
        "publish {{steps.2.out}}",
      ]);
      bench.recipe("part", ["do {{item}}"]);
      await goesOnFromEveryStop((label, task, nth) =>
        label === SAMPLE ? json(["a", "b"]) : said(label, task, nth),
      );
    });

    it("keeps what the items of a list found, and what they said beside nothing new", async () => {
      bench.recipe("sample", [
        `${LIST}list them`,
        "map: steps.1.out\nloop: until-dry max 4\nuses: globalcaos/part",
        "publish",
      ]);
      bench.recipe("part", ["look at {{item}}"]);
      let published = "";
      await goesOnFromEveryStop((label, task) => {
        if (label === SAMPLE) {
          return json(["a", "b"]);
        }
        if (label !== "globalcaos/part:step-0") {
          published = task;
          return "published";
        }
        // "a" has a find in the first round, "b" in the second one
        const [, item] = /look at (\w)$/m.exec(task) ?? [];
        if (!task.includes("link a is broken")) {
          return item === "a" ? "link a is broken" : "nothing new here, but the map is old";
        }
        return item === "a" || task.includes("link b is broken")
          ? "nothing new"
          : "link b is broken";
      });
      expect(published).toMatch(/link a is broken[^]*link b is broken[^]*but the map is old/);
    });

    it("keeps the end of the loop while the form of its last reply is put right", async () => {
      bench.recipe("sample", [
        `${NUMBER}loop: until READY max 4\nlook`,
        "publish {{steps.1.out.n}}",
      ]);
      await goesOnFromEveryStop((label, task, nth) => {
        if (label !== SAMPLE) {
          return said(label, task, nth);
        }
        const round = /loop (\d)\/4/.exec(task)?.[1];
        return round ? (round === "1" ? "found one" : "READY") : json({ n: 5 });
      });
    });

    it("keeps that its last round had nothing new, although the note has no word of it", async () => {
      bench.recipe("sample", [`${NUMBER}loop: until-dry max 4\nlook`]);
      const say: Say = (_label, task) => {
        const round = /loop (\d)\/4/.exec(task)?.[1];
        return round ? (round === "1" ? "found one" : "nothing new") : json({ n: 5 });
      };
      const stops: PlanStore[] = [];
      const planStore = copying(
        (copy, plans) => plans[0]?.steps[0].note?.startsWith("correcting") && stops.push(copy),
      );
      const { results } = await bench.run(say, { planStore });
      expect(bench.spawned).toHaveLength(3);
      bench.spawned.length = 0;
      const goesOn = await bench.run(say, { planStore: stops[0], resume: true });
      expect(goesOn).toMatchObject({ ok: true, results });
      expect(bench.spawned).toHaveLength(1);
    });

    it("returns the last reply of one that ends a recipe", async () => {
      bench.recipe("sample", ["uses: globalcaos/part", "publish {{steps.1.out}}"]);
      bench.recipe("part", ["return:\nloop: count 2\nlook"]);
      await goesOnFromEveryStop(said);
    });
  });

  describe("in a list", () => {
    it("keeps the items that were done", async () => {
      bench.recipe("sample", [
        `${LIST}list them`,
        `${LIST}map: steps.1.out\nuses: globalcaos/part`,
        "publish {{steps.2.out}}",
      ]);
      bench.recipe("part", ["one {{item}}", 'out: {"type":"string"}\nreturn:\nupper {{item}}']);
      await goesOnFromEveryStop((label, task, nth) => {
        if (label === SAMPLE) {
          return json(["a", "b"]);
        }
        const item = /upper (\w)$/m.exec(task)?.[1];
        return item ? json(item.toUpperCase()) : said(label, task, nth);
      });
    });

    it("knows which items it left out and which one it lost", async () => {
      bench.recipe("sample", [
        `${LIST}list them`,
        `${LIST}filter: steps.1.out\nkeep: {{item}} != "a"\nonError: continue-partial\nuses: globalcaos/part`,
        "publish {{steps.2.out}}",
      ]);
      bench.recipe("part", ['out: {"type":"boolean"}\nreturn:\ntest {{item}}']);
      await goesOnFromEveryStop((label, task, nth) => {
        if (label === SAMPLE) {
          return json(["a", "b", "c", "d"]);
        }
        const item = /test (\w)$/m.exec(task)?.[1];
        return item ? (item === "c" ? breakOff() : json(true)) : said(label, task, nth);
      });
    });
  });

  describe("in a step that did not go well", () => {
    it("gives it a new try when it had failed", async () => {
      bench.recipe("sample", ["one", "two"]);
      const stops: PlanStore[] = [];
      const planStore = copying((copy, plans) => failing(plans) && stops.push(copy));
      const second = "globalcaos/sample:step-1";
      await bench.run((label) => (label === second ? breakOff() : "ok"), { planStore });
      expect(stops).toHaveLength(1);
      bench.spawned.length = 0;
      expect(await bench.run(said, { planStore: stops[0], resume: true })).toMatchObject({
        ok: true,
      });
      expect(bench.spawned).toEqual([second]);
    });

    it("tells the next try why the one before failed", async () => {
      bench.recipe("sample", ["onError: retry 1\nlook", "publish"]);
      await goesOnFromEveryStop((label, task, nth) =>
        label === SAMPLE && !task.includes("Previous attempt failed")
          ? breakOff("the page is down")
          : said(label, task, nth),
      );
    });

    it("goes on with the stand-in", async () => {
      bench.recipe("sample", [
        `onError: fallback kit:globalcaos/plan-b\n${NUMBER}look`,
        "publish {{steps.1.out.n}}",
      ]);
      bench.recipe("plan-b", ["one", `${NUMBER}return:\ntwo`]);
      await goesOnFromEveryStop((label, task, nth) => {
        if (label === SAMPLE) {
          return breakOff("the page is down");
        }
        return label === "globalcaos/plan-b:step-1" ? json({ n: 5 }) : said(label, task, nth);
      });
    });

    it("puts the form of the reply right, and does the work no second time", async () => {
      bench.recipe("sample", [`${NUMBER}add them up`, "publish {{steps.1.out.n}}"]);
      await goesOnFromEveryStop((label, task, nth) => {
        if (label !== SAMPLE) {
          return said(label, task, nth);
        }
        return task.includes("the sum is 5") ? json({ n: 5 }) : "the sum is 5";
      });
    });

    it("puts what a stand-in said into the form of the list", async () => {
      bench.recipe("sample", [
        'out: {"type":"object"}\nlist them',
        `onError: fallback kit:globalcaos/plan-b\n${LIST}map: steps.1.out.all\nuses: globalcaos/part`,
        "publish {{steps.2.out}}",
      ]);
      bench.recipe("plan-b", ["measure them all"]);
      await goesOnFromEveryStop((label, task, nth) => {
        if (label === SAMPLE) {
          return json({ none: true }); // so there is no list to go over
        }
        if (label === "globalcaos/sample:step-1") {
          return task.includes("a is 4 m deep") ? json(["4 m"]) : "a is 4 m deep";
        }
        return said(label, task, nth);
      });
    });

    it.each([
      ["a recipe", "onError: retry 1\nuses: globalcaos/part"],
      ["a stand-in", "onError: fallback kit:globalcaos/part"],
    ])("does not run %s again whose words do not come to the form", async (_what, directives) => {
      bench.recipe("sample", [`${NUMBER}${directives}\ncount them`]);
      bench.recipe("part", ["count"]);
      const say: Say = (label, task, nth) =>
        label === SAMPLE && !task.includes("said by") ? breakOff() : said(label, task, nth);
      const stops: PlanStore[] = [];
      const planStore = copying(
        (copy, plans) => plans[0]?.steps[0].note?.startsWith("correcting") && stops.push(copy),
      );
      await bench.run(say, { planStore });
      expect(bench.counts()).toMatchObject({ "globalcaos/part:step-0": 1 });
      bench.spawned.length = 0;
      const goesOn = await bench.run(say, { planStore: stops[0], resume: true });
      expect(goesOn.errorMessage).toContain("never satisfied its schema");
      expect(Object.keys(bench.counts())).toEqual([SAMPLE]);
    });

    it("does not run the recipe again that a worker only had to finish", async () => {
      bench.recipe("sample", [
        `${NUMBER}uses: globalcaos/part\nadd them up`,
        "publish {{steps.1.out.n}}",
      ]);
      bench.recipe("part", ["one", "two"]);
      await goesOnFromEveryStop((label, task, nth) => {
        if (label !== SAMPLE) {
          return said(label, task, nth);
        }
        return task.includes("the sum is 5") ? json({ n: 5 }) : "the sum is 5";
      });
    });
  });
});
