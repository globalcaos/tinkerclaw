/** What the runner does about a reply in the wrong form and about a failure: nothing that a worker did is done twice. */
import { describe, expect, it, vi } from "vitest";
import { breakOff, json, KEY, recipeBench } from "./recipe.test-harness.js";

const ID = 'out: {"type":"object","required":["id"],"properties":{"id":{"type":"number"}}}';
const LIST = 'out: {"type":"array"}';
const TEXT = 'out: {"type":"string"}';
const isCorrection = (task: string) => task.includes("--- BEGIN REPLY ---");
const isFinishing = (task: string) => task.includes("has already run for this step");

describe("a run that fails", () => {
  const bench = recipeBench();

  it("names every step that failed, and why", async () => {
    bench.recipe("sample", ["look", "build", "test"], ["parallelism:", "  groups: [[0], [1, 2]]"]);
    const result = await bench.run((label) =>
      label.endsWith("step-0") ? "ok" : breakOff(`no room for ${label.slice(-6)}`),
    );
    expect(result.errorMessage).toBe(
      "recipe-runner: step 2 (Step 2) failed: step ended in error: no room for step-1; " +
        "step 3 (Step 3) failed: step ended in error: no room for step-2; plan aborted",
    );
  });

  it("leaves no plan that looks as if it was running, whatever broke", async () => {
    bench.recipe("sample", ["uses: globalcaos/part"]);
    bench.recipe("part", ["look"]);
    const _spawnStep = () => {
      throw new Error("no such thing");
    };
    await expect(bench.run(() => "ok", { _spawnStep })).rejects.toThrow("no such thing");
    expect(bench.livePlans()).toEqual([]);
    expect(bench.archived().map((plan) => plan.status)).toEqual(["aborted", "aborted"]);
  });
});

describe("what went wrong in a sub-recipe", () => {
  const bench = recipeBench();

  it("is in the trail, and the note of the step says that something was lost", async () => {
    bench.recipe("sample", ["uses: globalcaos/part"]);
    bench.recipe("part", ["onError: continue-partial\ncheck the pier", `${LIST}\nlist the boats`]);
    const result = await bench.run((label, task) => {
      if (label.endsWith("step-0")) {
        return breakOff();
      }
      return isCorrection(task) ? json(["Alma"]) : "The Alma.";
    });
    expect(result.results?.[0].note).toMatch(
      /^composed \S+ \(2 sub-steps, 1 not whole\): The Alma/,
    );
    expect(bench.trail.map(({ kind, label }) => `${label} ${kind}`)).toEqual([
      "globalcaos/part:step-0 partial-completion",
      "globalcaos/part:step-1 schema-mismatch",
    ]);
  });
});

describe("what went wrong in the recipes of a list", () => {
  const bench = recipeBench();

  it("counts in the note of its step", async () => {
    bench.recipe("sample", [
      `${LIST}\nlist the places`,
      "onError: continue-partial\nmap: steps.1.out\nuses: globalcaos/part",
    ]);
    bench.recipe("part", ["onError: continue-partial\nmeasure the {{item}}", "draw the {{item}}"]);
    const result = await bench.run((label, task) => {
      if (label === "globalcaos/sample:step-0") {
        return json(["pier", "quay", "mole", "lock"]);
      }
      const isLost = /measure the (?:pier|quay)$|draw the mole$/m.test(task);
      return isLost ? breakOff() : "It is done.";
    });
    expect(result.results?.[1].note).toMatch(
      /^mapped \S+ over 4 → 3 \(dropped 1, 2 not whole\):\n/,
    );
  });
});

describe("a worker that the gateway has no room for", () => {
  const bench = recipeBench();
  /** Its worker ends once the gateway has been asked `times` times. */
  const endsAfter = (times: number) => async () => {
    await vi.waitFor(() => expect(bench.asked.length).toBeGreaterThanOrEqual(times));
    return "ok";
  };

  it("starts when a worker of another recipe has ended", async () => {
    bench.room = 1;
    bench.recipe("sample", ["look"]);
    const results = await Promise.all([
      bench.run(endsAfter(2)),
      bench.run(endsAfter(2), { sessionKey: "agent:main:other" }),
    ]);
    expect(results).toMatchObject([{ ok: true }, { ok: true }]);
    expect(bench.spawned).toHaveLength(2);
    expect(bench.trail).toMatchObject([
      { kind: "waits-for-room", label: "globalcaos/sample:step-0" },
    ]);
  });

  it("waits in line: only the first one asks, and nobody who comes later gets its place", async () => {
    bench.room = 1;
    bench.recipe("sample", ["loop: count 3\nlook at the pier"]);
    const inLine = (count: number) =>
      vi.waitFor(() => expect(bench.trail.length).toBeGreaterThanOrEqual(count));
    // The next round of the loop would start at once when its first worker ends.
    const runs = [bench.run(() => inLine(2).then(() => "ok"))];
    await vi.waitFor(() => expect(bench.spawned).toHaveLength(1));
    for (const [i, place] of ["quay", "mole"].entries()) {
      bench.recipe(place, [`look at the ${place}`]);
      runs.push(
        bench.run(() => "ok", {
          kitRef: `globalcaos/${place}`,
          sessionKey: `agent:main:${place}`,
        }),
      );
      await inLine(i + 1);
    }
    expect(await Promise.all(runs)).toMatchObject([{ ok: true }, { ok: true }, { ok: true }]);
    const places = (tasks: string[]) =>
      tasks
        .map((task) => /look at the (\w+)/.exec(task)?.[1])
        .filter((place, i, all) => place !== all[i - 1]);
    expect(places(bench.asked)).toEqual(["pier", "quay", "mole", "pier"]);
    expect(places(bench.tasks)).toEqual(["pier", "quay", "mole", "pier"]);
  });

  it("does not start when somebody else settles its step", async () => {
    bench.room = 0;
    bench.recipe("sample", ["send the letters", "file the copies"]);
    const run = bench.run(() => "ok");
    await vi.waitFor(() => expect(bench.asked).toHaveLength(1));
    const note = "I sent them myself.";
    await bench.store.step({ sessionKey: KEY, stepIndex: 0, status: "done", note });
    bench.room = 1;
    expect(await run).toMatchObject({ ok: true, results: [{ note }, { note: "ok" }] });
    expect(bench.spawned).toEqual(["globalcaos/sample:step-1"]);
  });

  it("does not start any more when somebody closes the plan", async () => {
    bench.room = 0;
    bench.recipe("sample", ["look"]);
    const run = bench.run(() => "ok");
    await vi.waitFor(() => expect(bench.asked).toHaveLength(1));
    await bench.store.close({ sessionKey: KEY, status: "aborted" });
    bench.room = 1;
    expect((await run).errorMessage).toContain("was closed; this run stopped");
    expect(bench.spawned).toEqual([]);
  });

  it("says that it is alive, and fails when there was none for as long as a worker may take", async () => {
    bench.room = 0;
    bench.recipe("sample", ["look"]);
    const now = Date.now.bind(Date);
    let passed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now() + passed);
    const onCheckpoint = vi.fn();
    const run = bench.run(() => "ok", { onCheckpoint });
    await vi.waitFor(() => expect(bench.asked.length).toBeGreaterThan(1));
    passed = 300_000;
    await vi.waitFor(() => expect(onCheckpoint).toHaveBeenCalledOnce());
    // One that comes later has its own time.
    const other = bench.run(() => "ok", { sessionKey: "agent:main:other" });
    await vi.waitFor(() => expect(bench.trail).toHaveLength(2));
    passed = 600_000;
    expect((await run).errorMessage).toContain(
      "spawn failed: sessions_spawn has reached max active",
    );
    bench.room = 1;
    expect(await other).toMatchObject({ ok: true });
  });
});

describe("a reply in the wrong form", () => {
  const bench = recipeBench();

  it("is put right from the reply, and the work is not done again", async () => {
    bench.recipe("sample", [
      `${ID}\nmax-tokens: 900\nsend the invitation and give its id`,
      "publish {{steps.1.out.id}}",
    ]);
    let sent = 0;
    const result = await bench.run((label, task) => {
      if (label.endsWith("step-1")) {
        return "published";
      }
      if (isCorrection(task)) {
        return json({ id: Number(/its id is (\d+)/.exec(task)![1]) });
      }
      return `The invitation is out, its id is ${16 + ++sent}.`;
    });
    expect(result).toMatchObject({ ok: true });
    expect(sent).toBe(1);
    expect(bench.tasks[1]).not.toContain("send the invitation");
    expect(bench.limits[1]).toMatchObject({ maxTokens: 900 });
    expect(bench.tasks[2]).toContain("publish 17");
  });

  it("keeps what its worker reported, for the next step and in the answer", async () => {
    bench.recipe("sample", [`${ID}\nmove the table and give its id`, "clean up"]);
    const report = "The table is moved, and the old one has to go by hand. The id is 17.";
    const result = await bench.run((label, task) =>
      label.endsWith("step-1") ? "clean" : isCorrection(task) ? json({ id: 17 }) : report,
    );
    expect(result).toMatchObject({
      ok: true,
      results: [{ note: `${report}\n\n${json({ id: 17 })}` }, {}],
    });
    expect(bench.tasks.at(-1)).toContain("the old one has to go by hand");
  });

  it("is asked for once more when the correction breaks off", async () => {
    const pair = '{"type":"object","required":["a","b"]}'; // two required fields earn two corrections
    bench.recipe("sample", [`out: ${pair}\nlook`]);
    const result = await bench.run((_label, _task, nth) =>
      nth === 1 ? "a is 1, b is 2" : nth === 2 ? breakOff() : json({ a: 1, b: 2 }),
    );
    expect(result).toMatchObject({ ok: true, returnValue: { a: 1, b: 2 } });
    expect(bench.tasks.map(isCorrection)).toEqual([false, true, true]);
    expect(bench.tasks[2]).toContain("a is 1, b is 2");
  });

  it.each([
    ["gives no value", "make the place"],
    ["returns another one", 'return:\nout: {"type":"string"}\nmake the place'],
  ])("of a recipe that %s: a worker of the step ends it", async (_what, last) => {
    bench.recipe("sample", [
      `uses: globalcaos/part\n${ID}\nregister the place and give its id`,
      "work at {{steps.1.out.id}}",
    ]);
    bench.recipe("part", ["send the invitation", last]);
    const result = await bench.run((label, task) => {
      if (isFinishing(task)) {
        return `It is registered.\n${json({ id: 4 })}`;
      }
      return label === "globalcaos/part:step-1" ? json("The place is ready.") : "The mail is out.";
    });
    expect(result).toMatchObject({ ok: true });
    expect(bench.spawned).toEqual([
      "globalcaos/part:step-0",
      "globalcaos/part:step-1",
      "globalcaos/sample:step-0",
      "globalcaos/sample:step-1",
    ]);
    const finishing = bench.tasks[2];
    expect(finishing).toContain("globalcaos/part, step 1 (Step 1): The mail is out.");
    expect(finishing).toContain("The place is ready.");
    expect(finishing).toContain("register the place and give its id");
    expect(bench.tasks[3]).toContain("work at 4");
    // what the recipe reported, and what the worker did after it
    expect(bench.tasks[3]).toMatch(/The place is ready\.[^]*It is registered\./);
  });

  it("of a list fails at once: the runner made it, so nobody is asked", async () => {
    bench.recipe("sample", [
      `${LIST}\nlist them`,
      'out: {"type":"array","items":{"type":"number"}}\nonError: retry 2\nmap: steps.1.out\nuses: globalcaos/part',
    ]);
    bench.recipe("part", [`${TEXT}\nreturn:\ncount {{item}}`]);
    const result = await bench.run((label) =>
      json(label === "globalcaos/sample:step-0" ? ["a", "b"] : "one"),
    );
    expect(result).toMatchObject({
      ok: false,
      results: [{}, { note: expect.stringContaining("/0 must be number") }],
    });
    expect(bench.counts()).toEqual({ "globalcaos/sample:step-0": 1, "globalcaos/part:step-0": 2 });
  });
});

describe("`onError:`", () => {
  const bench = recipeBench();
  const planB = () => bench.recipe("plan-b", [`return:\n${ID}\nlook elsewhere`]);

  it.each([
    "onError: retry",
    "onError: fallback globalcaos/plan-b",
    "onError: continue",
    "onError:",
  ])("stops the run before its first step when it cannot be read: %s", async (line) => {
    bench.recipe("sample", ["look", `${line}\npublish`]);
    const result = await bench.run(() => "ok");
    expect(result.errorMessage).toContain(`step 2 "${line}" cannot be read`);
    expect(bench.spawned).toEqual([]);
  });

  it.each(["2 times", ""])("tries again when its number comes as text: %j", async (tries) => {
    bench.recipe(
      "sample",
      ["onError: retry {{tries}}\nlook"],
      ["params:", "  tries: { type: string }"],
    );
    const say = (_label: string, _task: string, nth: number) => (nth === 1 ? breakOff() : "ok");
    expect(await bench.run(say, { parameters: { tries } })).toMatchObject({ ok: true });
    expect(bench.spawned).toHaveLength(2);
  });

  it("may take its number and its recipe from a value in braces, like every other line", async () => {
    bench.recipe(
      "sample",
      [
        'out: {"type":"object","properties":{"kit":{"type":"string"}}}\nchoose a recipe',
        "onError: fallback kit:{{ steps.1.out.kit }}\npublish",
        "onError: retry {{ tries }}\nreport",
      ],
      ["params:", "  tries: { type: integer, default: 1 }"],
    );
    planB();
    const result = await bench.run((label, _task, nth) => {
      if (nth === 1) {
        return json({ kit: "plan-b" });
      }
      return label === "globalcaos/plan-b:step-0" ? json({ id: 5 }) : breakOff();
    });
    expect(result.errorMessage).toContain("recovery exhausted after 1 retry");
    expect(bench.counts()).toMatchObject({
      "globalcaos/plan-b:step-0": 1,
      "globalcaos/sample:step-2": 2,
    });
  });

  describe("covers a reply that never gets its form", () => {
    const step = (policy: string) =>
      bench.recipe("sample", [`onError: ${policy}\n${ID}\nlook`, "use {{steps.1.out.id}}"]);

    it("with a new try", async () => {
      step("retry 2");
      const result = await bench.run((label, _task, nth) => {
        if (label.endsWith("step-1")) {
          return "used";
        }
        return nth <= 2 ? "sorry, no form" : json({ id: 3 });
      });
      expect(result).toMatchObject({ ok: true });
      expect(bench.tasks[2]).toContain(
        "Previous attempt failed: typed step output never satisfied",
      );
      expect(bench.tasks.at(-1)).toContain("use 3");
    });

    it("with a stand-in, whose words get their form without the limits of the step", async () => {
      bench.recipe("sample", [`onError: fallback kit:plan-b\nmax-tokens: 900\n${ID}\nlook`]);
      bench.recipe("plan-b", ["look elsewhere"]);
      const result = await bench.run((_label, task, nth) => {
        if (bench.limits[nth - 1]?.maxTokens) {
          return breakOff("it came to its limit");
        }
        return isFinishing(task) ? json({ id: 5 }) : "its id is 5";
      });
      expect(result).toMatchObject({ ok: true, returnValue: { id: 5 } });
    });

    it("with a stand-in", async () => {
      step("fallback kit:globalcaos/plan-b");
      planB();
      const result = await bench.run((label) =>
        label === "globalcaos/plan-b:step-0" ? json({ id: 5 }) : "sorry, no form",
      );
      expect(result).toMatchObject({ ok: true });
      expect(bench.tasks.at(-1)).toContain("use 5");
    });

    it("by going on without it", async () => {
      step("continue-partial");
      const result = await bench.run((_label, task) =>
        isCorrection(task) ? "it names no id" : "I looked, and found no id",
      );
      expect(result).toMatchObject({
        ok: true,
        results: [{ note: "I looked, and found no id" }, {}],
      });
      expect(bench.spawned.at(-1)).toBe("globalcaos/sample:step-1");
      expect(bench.archived()[0].steps[0]).toMatchObject({
        status: "done",
        error: { kind: "schema-mismatch" },
      });
      expect(bench.trail.at(-1)).toMatchObject({ kind: "partial-completion" });
    });
  });

  it("does not run the failed step again when its stand-in gives no value", async () => {
    bench.recipe("sample", [
      `onError: fallback kit:globalcaos/plan-b\n${ID}\npay the invoice`,
      "use {{steps.1.out.id}}",
    ]);
    bench.recipe("plan-b", ["pay it by hand"]);
    const result = await bench.run((label, task) => {
      if (isFinishing(task)) {
        return json({ id: 8 });
      }
      return label === "globalcaos/sample:step-0" ? breakOff() : "paid, the id is 8";
    });
    expect(result).toMatchObject({ ok: true });
    expect(bench.tasks.filter((task) => !isFinishing(task))).toHaveLength(3);
    expect(bench.tasks.find(isFinishing)).toContain("paid, the id is 8");
    expect(bench.tasks.at(-1)).toContain("use 8");
  });

  describe("on a step that a sub-recipe does", () => {
    const letters = (policy: string) => {
      bench.recipe("sample", [
        `onError: ${policy}\n${ID}\nuses: globalcaos/part\nfile the copies and give their id`,
        "use {{steps.1.out.id}}",
      ]);
      bench.recipe("part", ["write the letters", "send the letters"]);
    };

    it("runs the sub-recipe again when it failed", async () => {
      letters("retry 2");
      const result = await bench.run((label, task, nth) => {
        if (nth === 2) {
          breakOff();
        }
        return isFinishing(task) ? json({ id: 5 }) : `${label} is done`;
      });
      expect(result).toMatchObject({ ok: true });
      expect(bench.counts()).toMatchObject({ "globalcaos/part:step-1": 2 });
      expect(bench.tasks.at(-1)).toContain("use 5");
    });

    it("does not run it again when only the worker behind it failed", async () => {
      letters("retry 2");
      const result = await bench.run((label, task, nth) => {
        if (nth === 3) {
          breakOff();
        }
        return isFinishing(task) ? json({ id: 5 }) : `${label} is done`;
      });
      expect(result).toMatchObject({ ok: true });
      expect(bench.counts()).toMatchObject({ "globalcaos/part:step-1": 1 });
      expect(bench.tasks.at(-1)).toContain("use 5");
    });

    it("does not run it again when the worker behind it does not come to the form", async () => {
      letters("retry 2");
      const result = await bench.run((label, task) =>
        isFinishing(task) && task.includes("globalcaos/sample:step-0 is done")
          ? json({ id: 5 })
          : `${label} is done`,
      );
      expect(result).toMatchObject({ ok: true });
      expect(bench.counts()).toMatchObject({ "globalcaos/part:step-1": 1 });
      expect(bench.tasks.filter(isFinishing)).toHaveLength(2);
      expect(bench.tasks.at(-1)).toContain("use 5");
    });

    it("keeps what it reported when the worker behind it failed", async () => {
      letters("continue-partial");
      const result = await bench.run((label, task) =>
        isFinishing(task) ? breakOff() : `${label} is done`,
      );
      expect(result).toMatchObject({
        ok: true,
        results: [{ note: expect.stringContaining("globalcaos/part:step-1 is done") }, {}],
      });
    });
  });

  describe("covers a round of a loop", () => {
    const loop = (policy: string) =>
      bench.recipe("sample", [`loop: count 3\nonError: ${policy}\nlook`, "publish"]);
    const secondBreaksOff = (label: string, _task: string, nth: number) =>
      label === "globalcaos/sample:step-0" && nth === 2 ? breakOff() : `said by worker ${nth}`;

    it("with a new try", async () => {
      loop("retry 2");
      expect(await bench.run(secondBreaksOff)).toMatchObject({ ok: true });
      expect(bench.counts()).toEqual({
        "globalcaos/sample:step-0": 4,
        "globalcaos/sample:step-1": 1,
      });
    });

    it("with a stand-in", async () => {
      loop("fallback kit:globalcaos/plan-b");
      bench.recipe("plan-b", ["look elsewhere"]);
      expect(await bench.run(secondBreaksOff)).toMatchObject({ ok: true });
      expect(bench.spawned).toEqual([
        "globalcaos/sample:step-0",
        "globalcaos/sample:step-0",
        "globalcaos/plan-b:step-0",
        "globalcaos/sample:step-0",
        "globalcaos/sample:step-1",
      ]);
    });

    it("by going on with the next one", async () => {
      loop("continue-partial");
      const result = await bench.run(secondBreaksOff);
      expect(result).toMatchObject({
        ok: true,
        results: [{ note: "looped 3× (count); last: said by worker 3" }, {}],
      });
      expect(bench.archived()[0].steps[0].error).toMatchObject({ kind: "execution-error" });
    });

    it("also when no round gave anything", async () => {
      loop("continue-partial");
      const result = await bench.run((label) =>
        label === "globalcaos/sample:step-0" ? breakOff() : "published",
      );
      expect(result).toMatchObject({
        ok: true,
        results: [{ note: expect.stringContaining("the worker broke off") }, { note: "published" }],
      });
    });
  });

  describe("on a list", () => {
    /** A recipe that pays every item of its list; the account of `b` does not answer the first `failures` times. */
    const payAll = (policy: string, failures: number, behind: string[] = []) => {
      bench.recipe("sample", [`${LIST}\nuses: globalcaos/pay-all`, "publish {{steps.1.out}}"]);
      bench.recipe("pay-all", [
        `${LIST}\nlist them`,
        `${LIST}\nreturn:\nonError: ${policy}\nmap: steps.1.out\nuses: globalcaos/part`,
        ...behind,
      ]);
      bench.recipe("part", [`${TEXT}\nreturn:\npay {{item}}`]);
      const paid: string[] = [];
      let left = failures;
      const result = bench.run((label, task) => {
        if (label === "globalcaos/pay-all:step-0") {
          return json(["a", "b", "c"]);
        }
        if (label !== "globalcaos/part:step-0") {
          return "published";
        }
        const item = /pay (\w)/.exec(task)![1];
        if (item === "b" && left-- > 0) {
          breakOff();
        }
        paid.push(item);
        return json(`${item} is paid`);
      });
      return { paid, result };
    };

    it("tries the item again that failed, and no other", async () => {
      const { paid, result } = payAll("retry 2", 1);
      expect(await result).toMatchObject({ ok: true });
      expect(paid).toEqual(["a", "b", "c"]);
      expect(bench.tasks.at(-1)).toContain('publish ["a is paid","b is paid","c is paid"]');
    });

    it("has a stand-in's words put into the form of the list", async () => {
      bench.recipe("sample", [
        `${LIST}\nlist them`,
        `onError: fallback kit:globalcaos/plan-b\n${LIST}\nmap: steps.1.out\nuses: globalcaos/part`,
        "publish {{steps.2.out}}",
      ]);
      bench.recipe("part", ["measure {{item}}"]);
      bench.recipe("plan-b", ["measure them all"]);
      const result = await bench.run((label, task) => {
        if (label === "globalcaos/sample:step-0" || isFinishing(task)) {
          return json(["a"]);
        }
        return label === "globalcaos/part:step-0" ? breakOff() : "only a is there";
      });
      expect(result).toMatchObject({ ok: true });
      expect(bench.tasks.at(-1)).toContain('publish ["a"]');
    });

    it("returns the list without the item it lost, and ends the recipe there", async () => {
      const { paid, result } = payAll("continue-partial", 9, ["never reach this"]);
      expect(await result).toMatchObject({ ok: true });
      expect(paid).toEqual(["a", "c"]);
      expect(bench.spawned).not.toContain("globalcaos/pay-all:step-2");
      expect(bench.tasks.at(-1)).toContain('publish ["a is paid","c is paid"]');
    });
  });
});
