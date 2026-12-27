/** What a step or a sub-recipe gets, what it gives, and what the steps, the recipe and the caller behind it get of it. */
import type { SkillLibrary } from "openclaw/plugin-sdk/fork-recipe-engine";
import { describe, expect, it, vi } from "vitest";
import type { RecipeRunOptions } from "../recipe-runner.js";
import { breakOff, json, recipeBench } from "./recipe.test-harness.js";

const LIST = 'out: {"type":"array"}';
const TEXT = 'out: {"type":"string"}';
const SIZE = 'out: {"type":"object","required":["size"],"properties":{"size":{"type":"number"}}}';

describe("the report of a step", () => {
  const bench = recipeBench();
  /** What was done first, the result at the end, and longer than the digest on the row. */
  const REPORT = [
    "I read the request and the code around it before I wrote anything.",
    "",
    ...Array.from(
      { length: 9 },
      (_, i) => `The export is called from place ${i + 1}, and it passes a list.`,
    ),
    "",
    "Result: the plan is in docs/plans/export.md.",
  ].join("\n");
  /** The same text under an item of a list. */
  const UNDER_AN_ITEM = REPORT.replace(/\n(?=.)/g, "\n  ");

  it("reaches the next step whole", async () => {
    bench.recipe("sample", ["write a plan", "build what the plan says"]);
    await bench.run((label) => (label.endsWith("step-0") ? REPORT : "built"));
    expect(bench.tasks[1]).toContain(`- Step 1 (Step 1): ${UNDER_AN_ITEM}\n\n---\n`);
  });

  it("reaches the next step with its end when it is longer than a note, and nothing stands behind that", async () => {
    bench.recipe("sample", ["write a plan", "build what the plan says"]);
    const long = `I begin.\n${"I read one more page.\n".repeat(300)}${REPORT}`;
    await bench.run((label) => (label.endsWith("step-0") ? long : "built"));
    const [reports] = bench.tasks[1].split("\n\n---\n\n");
    expect(reports).toMatch(/Result: the plan is in docs\/plans\/export\.md\.$/);
    expect(reports).not.toContain("I begin.");
  });

  it("reaches the next step whole when it ended a sub-recipe", async () => {
    bench.recipe("sample", ["uses: globalcaos/part", "build what the plan says"]);
    bench.recipe("part", ["read", "write a plan"]);
    await bench.run((label) => (label === "globalcaos/part:step-1" ? REPORT : "ok"));
    expect(bench.tasks.at(-1)).toContain(
      `composed globalcaos/part (2 sub-steps): ${UNDER_AN_ITEM}`,
    );
  });

  it("reaches the next step whole when it ended a loop", async () => {
    bench.recipe("sample", ["loop: count 2\nlook", "publish"]);
    await bench.run((label) => (label.endsWith("step-0") ? REPORT : "published"));
    expect(bench.tasks.at(-1)).toContain(`looped 2× (count); last: ${UNDER_AN_ITEM}`);
  });

  it("has what came of every item when it is about a list, for the next step and in the answer", async () => {
    bench.recipe("sample", [
      `${LIST}\nlist them`,
      "map: steps.1.out\nuses: globalcaos/part",
      "write it down",
    ]);
    bench.recipe("part", ["measure the {{item}}"]);
    const result = await bench.run((label, task) =>
      label === "globalcaos/sample:step-0"
        ? json(["pier", "quay"])
        : `The ${/measure the (\w+)/.exec(task)?.[1]} is deep.\nI used a line.`,
    );
    const list = "- The pier is deep.\n  I used a line.\n- The quay is deep.\n  I used a line.";
    expect(result.results?.[1].note).toBe(`mapped globalcaos/part over 2 → 2:\n${list}`);
    expect(bench.tasks.at(-1)).toContain("The quay is deep.");
  });

  it("says how many items a list has, also when there is no room for all of them", async () => {
    bench.recipe("sample", [`${LIST}\nlist them`, "filter: steps.1.out\nkeep: {{index}} >= 0"]);
    const items = Array.from({ length: 50 }, (_, i) => `${"deep ".repeat(20)}at place ${i}`);
    const result = await bench.run(() => json(items));
    const note = result.results?.[1].note;
    expect(note).toHaveLength(4_000);
    expect(note).toMatch(/^filtered over 50 → 50:…[^]*\n- (?:deep )+at place 49$/);
  });
});

describe("what a run is for", () => {
  const bench = recipeBench();

  it("stands in the task of every worker, also in a recipe that a step uses", async () => {
    bench.recipe("sample", ["look", "uses: globalcaos/part"]);
    bench.recipe("part", ["write it"]);
    await bench.run(() => "ok", { intent: "a page with the tides of {{harbor}}" });
    expect(bench.tasks).toHaveLength(2);
    for (const task of bench.tasks) {
      expect(task).toContain(
        "\nThe run is for this request: a page with the tides of {{harbor}}\nStep 1/",
      );
    }
  });
});

describe("a parameter that nobody gave a value", () => {
  const bench = recipeBench();

  it("is named as not given where a worker would read its value", async () => {
    bench.recipe(
      "sample",
      ["publish it with {{tool}}, in {{ language }}", "report"],
      ["params:", "  tool: { type: string }", "  language: { type: string }"],
    );
    await bench.run(() => "ok", { parameters: { language: "Catalan" } });
    expect(bench.tasks[0]).toContain("publish it with (not given: tool), in Catalan");
    await bench.run(() => "ok", { parameters: { tool: "", language: "Catalan" } });
    expect(bench.tasks[2]).toBe(bench.tasks[0]);
  });
});

describe("the parameters of a sub-recipe", () => {
  const bench = recipeBench();
  const params = (...lines: string[]) => ["params:", ...lines.map((line) => `  ${line}`)];
  const ROUNDS = 'rounds: { type: "integer", default: 3, min: 1 }';
  /** The values saved for `part`. */
  const saved =
    (values: Record<string, string>): RecipeRunOptions["savedValues"] =>
    (kitRef, asked) =>
      Object.fromEntries(
        Object.entries(values).filter(([name]) => kitRef === "globalcaos/part" && name in asked),
      );
  /** Runs `sample`, whose steps get the recipe `part`, and gives the last task of `part`. */
  const taskOfPart = async (steps: string[], over: Parameters<typeof bench.run>[1] = {}) => {
    bench.recipe("sample", steps);
    bench.recipe(
      "part",
      ["max-tokens: {{most}}\ntry {{rounds}} times"],
      [...params(ROUNDS, 'most: { type: "string", default: "8k" }')],
    );
    const result = await bench.run((label) => {
      if (label !== "globalcaos/part:step-0") {
        return label.endsWith("step-0") ? json(["a"]) : breakOff();
      }
      return "ok";
    }, over);
    expect(result).toMatchObject({ ok: true });
    return bench.tasks[bench.spawned.lastIndexOf("globalcaos/part:step-0")];
  };

  it.each([
    ["does a step", ["uses: globalcaos/part"]],
    [
      "does an element of a list",
      [`${LIST}\nlist them`, "map: steps.1.out\nuses: globalcaos/part"],
    ],
    ["stands in for a step", [`${LIST}\nlook`, "onError: fallback kit:globalcaos/part\npublish"]],
  ])("have their defaults when it %s", async (_, steps) => {
    expect(await taskOfPart(steps)).toContain("try 3 times");
    expect(bench.limits.at(-1)).toMatchObject({ maxTokens: 8000 });
  });

  it("have what the recipe above gives rather than a saved value, and that rather than a default", async () => {
    const savedValues = saved({ rounds: "7", most: "9k" });
    const over = { savedValues, parameters: { rounds: "5", most: "" } };
    expect(await taskOfPart(["uses: globalcaos/part"], over)).toContain("try 5 times");
    expect(bench.limits).toMatchObject([{ maxTokens: 9000 }]);
  });

  it("stop it before its first step when a saved value does not fit, and do not repeat that value", async () => {
    bench.recipe("sample", ["uses: globalcaos/part"]);
    bench.recipe("part", ["try {{rounds}} times"], params(ROUNDS));
    const result = await bench.run(() => "ok", { savedValues: saved({ rounds: "secret-0" }) });
    expect(result.results?.[0].note).toMatch(
      /globalcaos\/part cannot be used:\n - parameter "rounds"/,
    );
    expect(JSON.stringify(result)).not.toContain("secret-0");
    expect(bench.spawned).toEqual([]);
  });
});

describe("the limits of a step", () => {
  const bench = recipeBench();

  it("hold for every worker of the recipe that does it", async () => {
    bench.recipe("sample", ["allow-tools: Read, Grep\nmax-tokens: 8000\nuses: globalcaos/part"]);
    bench.recipe("part", [
      "look",
      "allow-tools: exec, grep\nmax-tokens: 9000\nmax-tool-calls: 3\nlook again",
      "max-tokens: 900\nuses: globalcaos/low",
    ]);
    bench.recipe("low", ["look closer"]);
    expect(await bench.run(() => "ok")).toMatchObject({ ok: true });
    expect(bench.limits).toMatchObject([
      { allowTools: ["Read", "Grep"], maxTokens: 8000, maxToolCalls: undefined },
      { allowTools: ["grep"], maxTokens: 8000, maxToolCalls: 3 },
      { allowTools: ["Read", "Grep"], maxTokens: 900 },
    ]);
  });

  it("refuse a recipe that can use none of the tools they allow", async () => {
    bench.recipe("sample", ["allow-tools: read\nuses: globalcaos/part"]);
    bench.recipe("part", ["look", "allow-tools: exec, write\ndo it"]);
    const result = await bench.run(() => "ok");
    expect(result.errorMessage).toContain(
      "step 2 allow-tools: the step that runs this recipe allows none of exec, write",
    );
    expect(bench.spawned).toEqual([]);
  });

  it("do not hold for the recipe that stands in for it, only those from above do", async () => {
    bench.recipe("sample", ["max-tokens: 8000\nuses: globalcaos/part"]);
    bench.recipe("part", [
      "max-tokens: 900\nallow-tools: read\nonError: fallback kit:long-way\nsum up the report",
    ]);
    bench.recipe("long-way", ["allow-tools: exec\nread the report to its end and sum it up"]);
    const result = await bench.run((label) =>
      label === "globalcaos/part:step-0" ? breakOff("cut off by its token limit") : "the sum",
    );
    expect(result).toMatchObject({ ok: true });
    expect(bench.limits.at(-1)).toMatchObject({ allowTools: ["exec"], maxTokens: 8000 });
  });
});

describe("a skill in a sub-recipe", () => {
  const bench = recipeBench();

  it("is found, and its outcome counts", async () => {
    bench.recipe("sample", ["uses: globalcaos/part"]);
    bench.recipe("part", ["invoke skill:tidy\ntidy up"]);
    const skillLibrary = { read: () => ({ steps: ["fold it"] }) } as unknown as SkillLibrary;
    const onSkillOutcome = vi.fn();
    const result = await bench.run(() => "ok", { skillLibrary, onSkillOutcome });
    expect(result).toMatchObject({ ok: true });
    expect(bench.tasks[0]).toContain("Skill tidy procedure:\nfold it");
    expect(onSkillOutcome.mock.calls).toEqual([["tidy", true]]);
  });
});

describe("the value of a recipe", () => {
  const bench = recipeBench();

  it("goes through a recipe that only passes it on to the step that asked", async () => {
    bench.recipe("sample", [`${SIZE}\nuses: globalcaos/outer`, "publish {{steps.1.out.size}}"]);
    bench.recipe("outer", ["return:\nuses: globalcaos/inner"]);
    bench.recipe("inner", [`${SIZE}\nreturn:\nmeasure`]);
    const result = await bench.run((label) =>
      label === "globalcaos/inner:step-0" ? json({ size: 4 }) : "published",
    );
    expect(result).toMatchObject({ ok: true });
    expect(bench.spawned).toEqual(["globalcaos/inner:step-0", "globalcaos/sample:step-1"]);
    expect(bench.tasks.at(-1)).toContain("publish 4");
  });

  it("decides in a filter, also when the predicate is made of another recipe", async () => {
    bench.recipe("sample", [
      `${LIST}\nlist them`,
      `${LIST}\nfilter: steps.1.out\nuses: globalcaos/outer`,
      "publish {{steps.2.out}}",
    ]);
    bench.recipe("outer", ["return:\nuses: globalcaos/inner"]);
    bench.recipe("inner", ['out: {"type":"boolean"}\nreturn:\nis {{item}} good?']);
    await bench.run((label, task) => {
      if (label === "globalcaos/sample:step-0") {
        return json(["good", "bad"]);
      }
      return label === "globalcaos/inner:step-0"
        ? json(task.includes("is good good?"))
        : "published";
    });
    expect(bench.tasks.at(-1)).toContain('publish ["good"]');
  });

  it("is the list when a `map:` step returns", async () => {
    bench.recipe("sample", [`${LIST}\nuses: globalcaos/outer`, "publish {{steps.1.out}}"]);
    bench.recipe("outer", [
      `${LIST}\nlist them`,
      "return:\nmap: steps.1.out\nuses: globalcaos/part",
    ]);
    bench.recipe("part", [`${TEXT}\nreturn:\nupper {{item}}`]);
    const result = await bench.run((label, task) => {
      if (label === "globalcaos/outer:step-0") {
        return json(["a", "b"]);
      }
      return label === "globalcaos/part:step-0"
        ? json(/upper (\w)/.exec(task)![1].toUpperCase())
        : "published";
    });
    expect(result).toMatchObject({ ok: true });
    expect(bench.tasks.at(-1)).toContain('publish ["A","B"]');
  });

  it("is what its last step gave when no `return:` says otherwise, however long that is", async () => {
    const list = Array.from({ length: 400 }, (_, i) => `item number ${i}`);
    bench.recipe("sample", [`${LIST}\nuses: globalcaos/part`, "publish {{steps.1.out}}"]);
    bench.recipe("part", [`${LIST}\nlist them`]);
    const result = await bench.run((label) =>
      label === "globalcaos/part:step-0" ? json(list) : "published",
    );
    expect(result).toMatchObject({ ok: true });
    expect(bench.spawned).toEqual(["globalcaos/part:step-0", "globalcaos/sample:step-1"]);
    expect(bench.tasks.at(-1)).toContain(`publish ${JSON.stringify(list)}`);
  });

  it("comes from the branch that ran, not from the one its guard left out", async () => {
    const go = 'out: {"type":"object","properties":{"go":{"type":"boolean"}}}';
    bench.recipe("sample", [`${SIZE}\nuses: globalcaos/branch`]);
    bench.recipe("branch", [
      `${go}\nlook`,
      `when: steps.1.out.go == true\n${SIZE}\nmeasure`,
      `when: steps.1.out.go == false\n${SIZE}\nguess`,
    ]);
    const result = await bench.run((label) =>
      json(label === "globalcaos/branch:step-0" ? { go: true } : { size: 3 }),
    );
    expect(result).toMatchObject({ ok: true, returnValue: { size: 3 } });
    expect(bench.spawned).toEqual(["globalcaos/branch:step-0", "globalcaos/branch:step-1"]);
  });

  it("is in a list as the report of its last step when it has no other", async () => {
    bench.recipe("sample", [
      `${LIST}\nlist them`,
      "map: steps.1.out\nuses: globalcaos/part",
      "publish {{steps.2.out}}",
    ]);
    bench.recipe("part", ["look at {{item}}", "sum up {{item}}"]);
    await bench.run((label, task) => {
      if (label === "globalcaos/sample:step-0") {
        return json(["a", "b"]);
      }
      return label === "globalcaos/part:step-1"
        ? `the sum of ${/sum up (\w)/.exec(task)![1]}`
        : "seen";
    });
    expect(bench.tasks.at(-1)).toContain('publish ["the sum of a","the sum of b"]');
  });

  it("is in the answer of the run", async () => {
    bench.recipe("sample", [
      `${LIST}\nlist them`,
      `${LIST}\nmap: steps.1.out\nuses: globalcaos/part`,
    ]);
    bench.recipe("part", [`${TEXT}\nreturn:\nupper {{item}}`]);
    const result = await bench.run((label, task) =>
      json(
        label === "globalcaos/sample:step-0"
          ? ["a", "b"]
          : /upper (\w)/.exec(task)![1].toUpperCase(),
      ),
    );
    expect(result).toMatchObject({ ok: true, returnValue: ["A", "B"] });
  });
});
