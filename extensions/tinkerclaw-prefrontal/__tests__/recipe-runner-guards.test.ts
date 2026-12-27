/** What decides whether a step runs, which elements of a list stay, and how often a step runs again. */
import { describe, expect, it } from "vitest";
import { breakOff, json, recipeBench } from "./recipe.test-harness.js";

const LIST = 'out: {"type":"array"}';
const MEASURE =
  'out: {"type":"object","properties":{"go":{"type":"boolean"},"size":{"type":"number"}}}\nmeasure';
const params = (...lines: string[]) => ["params:", ...lines.map((line) => `  ${line}`)];
const step = (n: number) => `globalcaos/sample:step-${n - 1}`;
const NO_OPERAND = "an operand is neither a steps.<n>.out ref nor a JSON literal";

describe("a `when:` guard", () => {
  const bench = recipeBench();

  it.each([
    ["steps.2.out.go == true", false],
    ["steps.2.out.size > 3", false],
    ["not steps.2.out.go", true],
    ["steps.2.out == null", true],
  ])("reads a step that its own guard left out as null: %s", async (guard, runs) => {
    bench.recipe("sample", [
      MEASURE,
      `when: steps.1.out.go == true\n${MEASURE}`,
      `when: ${guard}\npublish`,
      "report",
    ]);
    const result = await bench.run((label) => (label === step(1) ? json({ go: false }) : "ok"));
    expect(result).toMatchObject({ ok: true });
    expect(bench.spawned).toEqual([step(1), ...(runs ? [step(3)] : []), step(4)]);
  });

  it("is false when it compares with a field that the step did not give", async () => {
    bench.recipe("sample", [MEASURE, "when: steps.1.out.size > 3\npublish"]);
    expect(await bench.run(() => json({ go: true }))).toMatchObject({ ok: true });
    expect(bench.spawned).toEqual([step(1)]);
  });

  it.each([
    '{{ steps.1.out.size }} >= 5 and not {{steps.1.out.go}} and "{{mode}}" == "fast"',
    '"{{steps.1.out.size}}" == 5',
    '"{{steps.1.out.size}}" == "5" and "false" == "{{steps.1.out.go}}"',
  ])("reads the value of a step in braces too, like every other line: %s", async (guard) => {
    const mode = params('mode: { type: "string", default: "fast" }');
    bench.recipe("sample", [MEASURE, `when: ${guard}\npublish`], mode);
    expect(await bench.run(() => json({ size: 5, go: false }))).toMatchObject({ ok: true });
    expect(bench.spawned).toEqual([step(1), step(2)]);
  });

  it.each([
    ['mode: { type: "string" }', '{{mode}} == "fast"', "fast", "slow"],
    ['mode: { type: "string" }', '"{{ mode }} run" == "fast run"', "fast", "slow"],
    ['mode: { type: "string" }', '{{mode}} == "say \\"go\\""', 'say "go"', "say go"],
    ['mode: { type: "enum", enum: ["a", "b"] }', '"a" == {{mode}}', "a", "b"],
    ['mode: { type: "integer" }', "steps.1.out.size >= {{mode}}", "5", "6"],
    ['mode: { type: "boolean" }', "{{mode}}", "true", "false"],
    ['mode: { type: "list<string>" }', '{{mode}} == ["a","b"]', "a,b", "a"],
    ['mode: { type: "string" }', '{{mode}} != ""', "any", undefined],
    ['mode: { type: "integer" }', "steps.1.out.size >= {{mode}}", "5", undefined],
  ])("compares with the value of a parameter: %s, %s", async (declared, guard, yes, no) => {
    bench.recipe("sample", [MEASURE, `when: ${guard}\npublish`], params(declared));
    for (const mode of [yes, no]) {
      const parameters: Record<string, string> = mode === undefined ? {} : { mode };
      const result = await bench.run(() => json({ size: 5 }), { parameters });
      expect(result).toMatchObject({ ok: true });
    }
    expect(bench.spawned).toEqual([step(1), step(2), step(1)]);
  });

  it("looks at the element of the list its recipe works on", async () => {
    bench.recipe("sample", [`${LIST}\nlist them`, "map: steps.1.out\nuses: globalcaos/part"]);
    bench.recipe("part", [
      "when: {{item}} > 5\nuses: globalcaos/inner",
      "when: {{index}} == 0\nopen",
    ]);
    bench.recipe("inner", ["when: {{item}} == 9\ntake {{item}}"]);
    const result = await bench.run((label) => (label === step(1) ? json([3, 7, 9]) : "ok"));
    expect(result).toMatchObject({ ok: true });
    expect(bench.spawned.slice(1)).toEqual(["globalcaos/part:step-1", "globalcaos/inner:step-0"]);
    expect(bench.tasks.at(-1)).toContain("take 9");
  });

  it("stops the run before its first step when nobody gives it a value", async () => {
    bench.recipe(
      "sample",
      ["look", 'when: {{mod}} == "fast"\npublish'],
      params('mode: { type: "string" }'),
    );
    const result = await bench.run(() => "ok", { parameters: { mode: "fast" } });
    expect(result.errorMessage).toContain("step 2 when: {{mod}} is not a declared parameter");
    expect(bench.spawned).toEqual([]);
  });

  it.each([
    ["{{mode}} is fast", NO_OPERAND],
    ["ready", NO_OPERAND],
    ["steps.1.out.go == true or {{mode}} > 3", "> requires two numbers or two strings"],
  ])("stops the run before its first step when it cannot be read: %s", async (guard, why) => {
    bench.recipe(
      "sample",
      [MEASURE, `when: ${guard}\npublish`],
      params('mode: { type: "string", secret: true }'),
    );
    const parameters = { mode: "invented-7" };
    const result = await bench.run(() => json({ go: true }), { parameters });
    expect(result.errorMessage).toContain(`step 2 when: ${why}, in "${guard}"`);
    expect(result.errorMessage).not.toContain("invented-7");
    expect(bench.spawned).toEqual([]);
  });
});

describe("the `keep:` of a filter", () => {
  const bench = recipeBench();
  const filter = async (items: unknown[], ...lines: string[]) => {
    bench.recipe("sample", [
      `${LIST}\nlist them`,
      ["filter: steps.1.out", ...lines].join("\n"),
      "publish {{steps.2.out}}",
    ]);
    bench.recipe("same", ["return:\nis {{item}} good?"]);
    return bench.run((label) => (label === step(1) ? json(items) : "yes"));
  };

  it("compares numbers as numbers", async () => {
    await filter([5, 7, 9], "keep: {{item}} >= 7", "uses: globalcaos/same");
    expect(bench.tasks.at(-1)).toContain("publish [7,9]");
    expect(bench.spawned.filter((label) => label.startsWith("globalcaos/same"))).toHaveLength(2);
  });

  it("filters by itself when the step names no recipe", async () => {
    expect(await filter(["a", "b", "c"], 'keep: {{item}} != "b" and {{index}} < 2')).toMatchObject({
      ok: true,
      results: [{}, { note: "filtered over 3 → 1:\n- a" }, {}],
    });
    expect(bench.spawned).toEqual([step(1), step(3)]);
    expect(bench.tasks.at(-1)).toContain('publish ["a"]');
  });

  it("needs no room for one more recipe when the step names none", async () => {
    bench.recipe("sample", ["uses: globalcaos/a"]);
    bench.recipe("a", ["uses: globalcaos/b"]);
    bench.recipe("b", ["uses: globalcaos/c"]);
    bench.recipe("c", [`${LIST}\nlist them`, "filter: steps.1.out\nkeep: {{item}} > 1"]);
    expect(await bench.run(() => json([1, 2]))).toMatchObject({ ok: true, returnValue: [2] });
  });

  it("compares with a parameter", async () => {
    bench.recipe(
      "sample",
      [`${LIST}\nlist them`, `${LIST}\nfilter: steps.1.out\nkeep: {{item}} >= {{least}}`],
      params('least: { type: "integer", default: 8 }'),
    );
    const result = await bench.run(() => json([7, 8, 9]));
    expect(result).toMatchObject({ ok: true, returnValue: [8, 9] });
  });

  it("fails the step when it cannot be read for an element, instead of leaving that one out", async () => {
    const result = await filter([5, "many", 9], "keep: {{item}} >= 7");
    expect(result).toMatchObject({ ok: false });
    expect(result.results?.[1].note).toMatch(
      /filter element 1: keep: .*two numbers or two strings/,
    );
  });

  it("leaves out such an element when the step may lose one", async () => {
    await filter([5, "many", 9], "onError: continue-partial", "keep: {{item}} >= 7");
    expect(bench.tasks.at(-1)).toContain("publish [9]");
    expect(bench.trail).toMatchObject([{ kind: "partial-completion" }]);
  });

  it.each([
    ["{{item}} is good", NO_OPERAND],
    ["{{item}} > steps.1.out.0", "step 1 has no value to read here"],
  ])("stops the run before its first step when it cannot be read: %s", async (keep, why) => {
    const result = await filter([5, 7], `keep: ${keep}`);
    expect(result.errorMessage).toContain(`step 2 keep: ${why}, in "${keep}"`);
    expect(bench.spawned).toEqual([]);
  });
});

describe("the list of a `map:` or a `filter:`", () => {
  const bench = recipeBench();
  const run = async (line: string) => {
    bench.recipe("part", ["measure the {{item}}"]);
    bench.recipe(
      "sample",
      [`${LIST}\nlist the places`, `${line}\nuses: globalcaos/part`],
      params('places: { type: "list<string>", default: "pier" }'),
    );
    return bench.run((label) => (label === step(1) ? json(["pier", "quay"]) : "3 m"));
  };

  it("may stand in braces, like every other reference", async () => {
    expect(await run("map: {{steps.1.out}}")).toMatchObject({ ok: true });
    expect(bench.tasks.slice(1)).toEqual([
      expect.stringContaining("measure the pier"),
      expect.stringContaining("measure the quay"),
    ]);
  });

  it.each(["map: {{places}}", "filter: steps.1"])(
    "stops the run before its first step when no step gives it: %s",
    async (line) => {
      expect((await run(line)).errorMessage).toContain(`step 2 "${line}" cannot be read`);
      expect(bench.spawned).toEqual([]);
    },
  );

  it.each([
    ["there is no such step", "map: steps.7.out", [`${LIST}\nlist the places`]],
    ["the step comes after it", "filter: steps.3.out", ["look", `${LIST}\nlist the places`]],
    ["the step gives no value", "map: steps.1.out", ["list the places"]],
  ])("stops the run before its first step when %s", async (_why, line, [before, behind = "go"]) => {
    bench.recipe("sample", [before, `${line}\nuses: globalcaos/part`, behind]);
    const { errorMessage } = await bench.run(() => json(["pier"]));
    expect(errorMessage).toContain(`step 2 goes over ${line.split(" ")[1]}, which no step before`);
    expect(bench.spawned).toEqual([]);
  });

  it("is read by the worker of the step when the step names no recipe", async () => {
    bench.recipe("sample", ["list the pages", "map: steps.1.out\nwrite a line about each"]);
    expect(await bench.run(() => "the pier and the quay")).toMatchObject({ ok: true });
    expect(bench.tasks[1]).toContain("the pier and the quay");
  });

  it.each([
    ["is put into form", "", ["The quay is new.", json(["quay"])], ["quay"]],
    [
      "is joined with the others of a loop",
      "loop: until-dry\n",
      [json(["quay"]), json(["mole"]), "Nothing new."],
      ["quay", "mole"],
    ],
  ])("leaves the reply of that one worker its own, which %s", async (_what, loop, said, value) => {
    bench.recipe("sample", [`${LIST}\nlist the pages`, `${LIST}\n${loop}map: steps.1.out\nlook`]);
    const result = await bench.run((_label, _task, nth) => [json(["pier"]), ...said][nth - 1]);
    expect(result).toMatchObject({ ok: true, returnValue: value });
  });

  it("may come from a step that goes over a list itself, or that another recipe does", async () => {
    bench.recipe("sample", [
      "uses: globalcaos/places",
      "map: steps.1.out\nuses: globalcaos/part",
      "filter: steps.2.out\nkeep: {{index}} == 0",
    ]);
    bench.recipe("places", [`${LIST}\nreturn:\nlist the places`]);
    bench.recipe("part", ["return:\nmeasure the {{item}}"]);
    const result = await bench.run((_label, task) =>
      task.includes("list the places") ? json(["pier", "quay"]) : "3 m",
    );
    expect(result).toMatchObject({ ok: true, returnValue: ["3 m"] });
  });
});

describe("a `loop:`", () => {
  const bench = recipeBench();

  it.each([
    ["count {{rounds}}", 3],
    ["until-dry max {{rounds}}", 3],
    ["until READY max {{ rounds }}", 3],
  ])("takes its number from a parameter: %s", async (loop, times) => {
    bench.recipe("sample", [`loop: ${loop}\nimprove it`], params('rounds: { type: "integer" }'));
    await bench.run(() => "one more", { parameters: { rounds: "3" } });
    expect(bench.spawned).toHaveLength(times);
  });

  it.each([
    "count {{rounds}}",
    "count many",
    "count {{rounds}} times",
    "3 times",
    "{{ rounds }}",
    "{{rounds}} times",
    "until-dry max many",
    "until READY max {{rounds}}",
    "until {{rounds}}",
  ])("stops the run before its first step when it cannot be read: %s", async (loop) => {
    bench.recipe(
      "sample",
      ["look", `loop: ${loop}\nimprove it`],
      params('rounds: { type: "string" }'),
    );
    const result = await bench.run(() => "ok", { parameters: { rounds: "a few" } });
    expect(result.errorMessage).toContain(`step 2 "loop: ${loop}" cannot be read`);
    expect(bench.spawned).toEqual([]);
  });

  it.each([
    "Loop: until all links work, repair one and look again.",
    "Loop: count the broken links and repair one, until the max is 0.",
    "Loop: 3 rounds over all pages, and in each repair the first broken link.",
    "Loop: {{places}} one after the other.",
    "Map: {{places}} to the coast they lie on.",
    "Filter: {{places}}",
    "OnError: tell the person what broke.",
  ])("is a sentence for the worker when it begins like one: %s", async (sentence) => {
    bench.recipe("sample", [sentence], params('places: { type: "string" }'));
    const parameters = { places: "pier and quay" };
    expect(await bench.run(() => "It is done.", { parameters })).toMatchObject({ ok: true });
    expect(bench.tasks).toEqual([
      expect.stringContaining(sentence.replace("{{places}}", "pier and quay")),
    ]);
  });

  it("goes on until every item of its list has said the word", async () => {
    bench.recipe("sample", [
      `${LIST}\nlist them`,
      "loop: until READY max 5\nmap: steps.1.out\nuses: globalcaos/part",
    ]);
    bench.recipe("part", ["repair {{item}}"]);
    const said = [json(["a", "b"]), "It is ready.", "Not yet."];
    await bench.run((_label, _task, nth) => said[nth - 1] ?? "It is ready.");
    expect(bench.counts()["globalcaos/part:step-0"]).toBe(4);
  });

  it.each([
    ["an object", { state: "OPEN" }, { state: "READY" }],
    ["a list", ["The pier is open."], ["The pier is repaired.", "READY"]],
  ])("goes on until every item has %s with the word, whatever it reports", async (_what, ...of) => {
    bench.recipe("sample", [
      `${LIST}\nlist them`,
      "loop: until READY max 5\nmap: steps.1.out\nuses: globalcaos/part",
    ]);
    bench.recipe("part", ["out: {}\nrepair the next fault of {{item}}"]);
    const said = [json(["tides"]), `It is not ready.\n${json(of[0])}`];
    const last = `That was the last one.\n${json(of[1])}`;
    await bench.run((_label, _task, nth) => said[nth - 1] ?? last);
    expect(bench.counts()["globalcaos/part:step-0"]).toBe(2);
  });

  it("goes on until every page of every chapter has said the word", async () => {
    bench.recipe("sample", [
      `${LIST}\nlist the chapters`,
      "loop: until READY max 5\nmap: steps.1.out\nuses: globalcaos/mid",
    ]);
    bench.recipe("mid", [`${LIST}\nlist the pages`, "map: steps.1.out\nuses: globalcaos/part"]);
    bench.recipe("part", ["repair {{item}}"]);
    const said = ["It is ready.", "Not yet."];
    await bench.run((label) =>
      label.startsWith("globalcaos/part")
        ? (said.shift() ?? "It is ready.")
        : json(label === step(1) ? ["one"] : ["a", "b"]),
    );
    expect(bench.counts()["globalcaos/part:step-0"]).toBe(4);
  });

  it("does not take the name of its recipe for the word", async () => {
    bench.recipe("sample", ["loop: until READY max 3\nuses: globalcaos/get-ready"]);
    bench.recipe("get-ready", ["repair one link"]);
    await bench.run(() => "One more is left.");
    expect(bench.spawned).toHaveLength(3);
  });

  it("goes on until a round brings nothing new, not until one is done", async () => {
    bench.recipe("sample", ["loop: until-dry max 5\nlook for one more and repair it"]);
    const said = [
      "I found two broken links and repaired both. The work of this round is done.",
      "I repaired one more. The menu is complete and no more than one link was wrong.",
      "Nothing new.",
    ];
    await bench.run((_label, _task, nth) => said[nth - 1]);
    expect(bench.spawned).toHaveLength(3);
    expect(bench.tasks[2]).toMatch(/loop 3\/5 · until-dry\n.*say only: nothing new/);
  });

  describe("until nothing is new", () => {
    const LOOP = "loop: until-dry max 5\n";
    const TIDES = "The link to the tides is broken.";
    const PIER = "The link to the pier is broken.";
    const SEEN = "I looked at every page once more: nothing new.";
    /** Two workers find something, and those behind them say `end`. */
    const finds = (end: string) => (_label: string, _task: string, nth: number) =>
      [TIDES, PIER][nth - 1] ?? end;

    it.each([
      ["its worker", "look for one more"],
      ["the last worker of a recipe", "uses: globalcaos/part"],
      ["that of a recipe in a recipe", "uses: globalcaos/mid"],
    ])("ends with the word of %s, who knows what to say", async (_who, body) => {
      bench.recipe("sample", [LOOP + body]);
      bench.recipe("mid", ["uses: globalcaos/part"]);
      bench.recipe("part", ["look for one more"]);
      await bench.run(finds("All done."));
      expect(bench.spawned).toHaveLength(3);
      for (const task of bench.tasks) {
        expect(task).toMatch(/say only: nothing new\.$/);
      }
    });

    it.each([
      `${LIST}\n${LOOP}look`,
      `${LOOP}look`,
      `${LOOP}uses: globalcaos/part`,
      `${LOOP}map: steps.1.out\nuses: globalcaos/part`,
    ])("goes on when a round says only that it is done beside what it found: %s", async (body) => {
      bench.recipe("sample", [`${LIST}\nlist them`, body]);
      bench.recipe("part", [`${LIST}\nlook`]);
      const said = [["a"], ["tides"], ["pier"]].map((found) => `Done.\n${json(found)}`);
      await bench.run((_label, _task, nth) => said[nth - 1] ?? `Nothing new.\n${json([])}`);
      expect(bench.spawned).toHaveLength(4);
    });

    it.each([
      ["brings something", () => "Nothing new.", () => PIER],
      ["is lost", () => "Nothing new.", () => breakOff()],
      [
        "brings something and the note has no room for it",
        () => PIER,
        () => `${"I looked at it. ".repeat(300)}Nothing new.`,
      ],
    ])("goes on while one item of its list %s", async (_what, ofA, ofB) => {
      bench.recipe("sample", [
        `${LIST}\nlist them`,
        `onError: continue-partial\n${LOOP}map: steps.1.out\nuses: globalcaos/part`,
      ]);
      bench.recipe("part", ["look at {{item}}"]);
      const result = await bench.run((label, _task, nth) =>
        label === step(1) ? json(["a", "b"]) : ([ofA, ofB][nth - 2]?.() ?? "Nothing new."),
      );
      expect(result).toMatchObject({ ok: true });
      expect(bench.counts()["globalcaos/part:step-0"]).toBe(4);
    });

    it.each([
      ["a loop", "look for one more"],
      ["a loop over a list", "map: steps.1.out\nuses: globalcaos/inner"],
    ])("ends with the last word of %s in its recipe", async (_what, body) => {
      bench.recipe("sample", [`${LOOP}uses: globalcaos/part`]);
      bench.recipe("part", [`${LIST}\nlist them`, `loop: count 2\n${body}`]);
      bench.recipe("inner", ["look for one more"]);
      const said = [json(["a"]), TIDES, PIER, json(["a"])];
      await bench.run((_label, _task, nth) => said[nth - 1] ?? "Nothing new.");
      expect(bench.spawned).toHaveLength(6);
    });

    it.each([
      ["before its last round", "part", ""],
      ["and its note has no room for all of it", "part", "I followed every link. ".repeat(200)],
      ["for an item of its last list", "mid", ""],
    ])("goes on when a loop in its recipe found something %s", async (_when, uses, long) => {
      bench.recipe("sample", [`${LOOP}uses: globalcaos/${uses}`]);
      bench.recipe("mid", [`${LIST}\nlist them`, "map: steps.1.out\nuses: globalcaos/part"]);
      bench.recipe("part", [`${LOOP}repair the links of the next chapter`]);
      const said = [TIDES, long + SEEN, PIER, long + SEEN];
      await bench.run((label) =>
        label.startsWith("globalcaos/mid") ? json(["a"]) : (said.shift() ?? "Nothing new."),
      );
      // two chapters, and one look that finds nothing
      expect(bench.counts()["globalcaos/part:step-0"]).toBe(5);
    });

    it.each([
      ["in words", "", TIDES, "Nothing new."],
      [
        "beside its value",
        "out: {}\n",
        json({ link: "tides" }),
        `Nothing new.\n${json({ link: null })}`,
      ],
    ])("knows which items of a list in its recipe have news: %s", async (_how, out, find, none) => {
      bench.recipe("sample", [`${LIST}\n${LOOP}uses: globalcaos/mid`]);
      bench.recipe("mid", [`${LIST}\nlist them`, "map: steps.1.out\nuses: globalcaos/part"]);
      bench.recipe("part", [`${out}look at {{item}}`]);
      const said = [find, none, none, find.replace("tides", "pier")];
      const result = await bench.run((label) =>
        label.startsWith("globalcaos/mid") ? json(["a", "b"]) : (said.shift() ?? none),
      );
      const news = out ? [{ link: "tides" }, { link: "pier" }] : [TIDES, PIER];
      expect(result.returnValue).toEqual(news);
      // two rounds with a find, and one without
      expect(bench.counts()["globalcaos/part:step-0"]).toBe(6);
    });

    /** What a loop hands on over a recipe that looks at two pages, and in how many rounds, when the workers say this. */
    const overPages = async (look: string, said: string[], end: string) => {
      bench.recipe("sample", [`${LOOP}uses: globalcaos/mid`]);
      bench.recipe("mid", [`${LIST}\nlist the pages`, "map: steps.1.out\nuses: globalcaos/part"]);
      bench.recipe("part", [look]);
      const result = await bench.run((label) =>
        label.startsWith("globalcaos/mid") ? json(["a", "b"]) : (said.shift() ?? end),
      );
      return { value: result.returnValue, rounds: bench.counts()["globalcaos/mid:step-0"] };
    };

    it.each([
      ["with other words beside it", "look at {{item}}", "I looked at the menu. Nothing new."],
      ["in a recipe of its own", "uses: globalcaos/inner", "Nothing new."],
    ])("leaves out a page that has nothing new %s", async (_how, look, none) => {
      bench.recipe("inner", ["look at {{item}}"]);
      const { value, rounds } = await overPages(look, [TIDES], none);
      expect(value).toEqual([expect.stringContaining(TIDES)]);
      expect(rounds).toBe(2);
    });

    it("hands on what a page gives as it is, and goes on when that is `false`", async () => {
      const pages = [{ done: false }, [["pier", null, 404]]];
      const none = `Nothing new.\n${json([])}`;
      const { value, rounds } = await overPages("out: {}\nlook", pages.map(json), none);
      expect(value).toEqual(pages);
      expect(rounds).toBe(2);
    });

    it("leaves out a page and a chapter that have nothing new", async () => {
      bench.recipe("sample", [
        `${LIST}\nlist the chapters`,
        `${LOOP}map: steps.1.out\nuses: globalcaos/mid`,
      ]);
      bench.recipe("mid", [`${LIST}\nlist the pages`, "map: steps.1.out\nuses: globalcaos/part"]);
      bench.recipe("part", ["look at {{item}}"]);
      const said = [TIDES];
      const result = await bench.run((label) =>
        label.startsWith("globalcaos/part") ? (said.shift() ?? "Nothing new.") : json(["a", "b"]),
      );
      expect(result.returnValue).toEqual([[TIDES]]);
    });

    it.each(["uses: globalcaos/part", "map: steps.1.out\nuses: globalcaos/part"])(
      "keeps what a recipe repaired when its last look finds nothing to repair: %s",
      async (body) => {
        bench.recipe("sample", [`${LIST}\nlist them`, LOOP + body]);
        bench.recipe("part", [
          `out: {"properties":{"broken":{}}}\nlook`,
          "when: steps.1.out.broken == true\nout: {}\nrepair it",
        ]);
        const rounds = [json({ broken: true }), json({ repaired: "tides" })];
        const last = `I looked again: nothing new.\n${json({ broken: false, seen: 2 })}`;
        const said = [json(["a"]), ...rounds, last];
        const result = await bench.run((_label, _task, nth) => said[nth - 1]);
        expect([result.returnValue].flat()).toEqual([{ repaired: "tides" }]);
        expect(bench.spawned).toHaveLength(said.length);
      },
    );

    it("tells each round what the ones before it found, and hands on all of it", async () => {
      bench.recipe("sample", [`${LOOP}find broken links`, "repair the links"]);
      const result = await bench.run(finds("Nothing new."));
      expect(result.results?.[0].note).toBe(`looped 3× (until-dry): ${TIDES}\n\n${PIER}`);
      expect(bench.tasks).toEqual([
        expect.not.stringContaining("rounds so far"),
        expect.stringContaining(`- Step 1 (Step 1, rounds so far): ${TIDES}\n\n---\n`),
        expect.stringMatching(/rounds so far\): .*tides is broken\.\s+.*pier is broken\.\n/),
        expect.stringMatching(/\(until-dry\): .*tides is broken\.\s+.*pier is broken\.\n/),
      ]);
    });

    it("keeps its finds in the note when its last round needs many words for none", async () => {
      bench.recipe("sample", [`${LOOP}find broken links`]);
      const long = "I followed every link of this page. ".repeat(110);
      const result = await bench.run(finds(`${long}Nothing new.`));
      expect(result.results?.[0].note).toMatch(/tides is broken\.[^]*pier is broken\./);
    });

    it.each(["sample", "part"])(
      "tells the next step what a long last report says at its beginning, in the recipe %s",
      async (name) => {
        bench.recipe("sample", ["uses: globalcaos/part"]);
        bench.recipe(name, [`${LOOP}find broken links`, "write them down"]);
        const long = "I followed every link of this page. ".repeat(20);
        await bench.run(finds(`Nothing new on the menu, but the map has a dead link. ${long}`));
        expect(bench.spawned).toHaveLength(4);
        expect(bench.tasks[3]).toMatch(/pier is broken\.[^]*map has a dead link\./);
      },
    );

    it("leaves the finds of all items in the note of a list whose recipe is such a loop", async () => {
      bench.recipe("sample", [`${LIST}\nlist them`, "map: steps.1.out\nuses: globalcaos/part"]);
      bench.recipe("part", [`${LOOP}look at {{item}}`]);
      const pages = ["a", "b", "c", "d", "e"];
      const none = `${"I followed every link of this page. ".repeat(40)}Nothing new.`;
      const result = await bench.run((_label, _task, nth) =>
        nth === 1 ? json(pages) : nth % 2 === 0 ? `Link ${nth / 2} is dead.` : none,
      );
      expect(bench.spawned).toHaveLength(11);
      for (const nth of [1, 2, 3, 4, 5]) {
        expect(result.results?.[1].note).toContain(`Link ${nth} is dead.`);
      }
    });

    it("tells a round all that was found, also when the reports are long", async () => {
      bench.recipe("sample", [`${LOOP}find broken links`]);
      const long = "I followed every link of this page. ".repeat(80);
      await bench.run((label, task, nth) => finds("Nothing new.")(label, task, nth) + long);
      expect(bench.tasks[2]).toMatch(/tides is broken\.[^]*pier is broken\./);
    });

    it.each(["uses: globalcaos/part", "map: steps.1.out\nuses: globalcaos/part"])(
      "tells a recipe that does a round what the ones before it found: %s",
      async (body) => {
        bench.recipe("sample", [`${LIST}\nlist them`, LOOP + body]);
        bench.recipe("part", ["look for one more"]);
        await bench.run((_label, _task, nth) => [json(["a"]), TIDES][nth - 1] ?? "Nothing new.");
        expect(bench.tasks).toHaveLength(3);
        expect(bench.tasks[2]).toContain(TIDES);
      },
    );

    it.each(["look for one more", "uses: globalcaos/part"])(
      "hands on what its last round did, although that one says too that nothing is left: %s",
      async (body) => {
        bench.recipe("sample", [LOOP + body, "write it down"]);
        bench.recipe("part", ["look for one more"]);
        const last = "I repaired the link to the quay. Nothing else is broken.";
        const result = await bench.run(finds(last));
        expect(bench.spawned).toHaveLength(4);
        expect(bench.tasks[3]).toContain(last);
        expect(result.results?.[0].note).toMatch(
          /pier is broken\.\s+.*I repaired the link to the quay/,
        );
      },
    );

    it("does not take a find for the words of a round, also when the report is cut in it", async () => {
      bench.recipe("sample", [`${LIST}\n${LOOP}uses: globalcaos/part`]);
      bench.recipe("part", [`${LIST}\nlook`]);
      const many = Array.from({ length: 200 }, (_, nth) => `there is no new link on page ${nth}`);
      const said = [many, ["quay"], []].map(json);
      const result = await bench.run((_label, _task, nth) => said[nth - 1]);
      expect(result.returnValue).toEqual([...many, "quay"]);
    });

    it("keeps the report of a round that shows its find in another block than its value", async () => {
      bench.recipe("sample", [`${LIST}\n${LOOP}repair one, and list what is still broken`]);
      const said = [json(["quay"]), `Done.\n\`\`\`diff\n-tide\n+tides\n\`\`\`\n${json([])}`];
      const result = await bench.run((_label, _task, nth) => said[nth - 1] ?? "Nothing new.");
      expect(result.results?.[0].note).toContain("+tides");
      expect(bench.spawned).toHaveLength(3);
    });

    describe("in a typed step", () => {
      /** What the step gives when its workers answer with these, one after the other. */
      const value = async (schema: object, ...said: string[]) => {
        bench.recipe("sample", [`out: ${JSON.stringify(schema)}\n${LOOP}look`]);
        const result = await bench.run((_label, _task, nth) => said[nth - 1]);
        expect(result.errorMessage).toBeUndefined();
        expect(bench.spawned).toHaveLength(said.length);
        return result.returnValue;
      };
      const LISTS = { type: "array" };
      const ANY = {};
      const NOTHING = `Nothing new.\n${json([])}`;

      it("gives what all rounds found, once each, whether a round repeats it or not", async () => {
        const all = ["tides", "pier", "quay"];
        expect(await value(LISTS, json(["tides", "pier"]), json(["quay"]), NOTHING)).toEqual(all);
        bench.spawned.length = 0;
        expect(bench.tasks[0]).toMatch(
          /block only what is new.*say before the block: nothing new\.$/,
        );
      });

      it.each([
        ["repeats all of it", "The quay too, there are no more."],
        ["says that there was nothing", "Nothing else."],
        ["had nothing new in one place", "Nothing new on the menu, but the map has a dead link."],
      ])("takes what its last round found, although that one %s", async (_what, words) => {
        const all = ["tides", "pier", "quay"];
        const last = `${words}\n${json(all)}`;
        expect(await value(LISTS, json(["tides", "pier"]), last)).toEqual(all);
      });

      it.each([
        ["one more item of a list", { ok: false, links: ["pier"] }, ["tides", "pier"]],
        ["its fields in another order", { links: [], ok: false }, ["tides"]],
        ["one list less", { ok: false }, ["tides"]],
      ])("asks nobody when its last round has %s in an object", async (_what, last, links) => {
        const first = json({ ok: false, links: ["tides"] });
        const all = { ok: false, links };
        expect(await value(ANY, first, `Nothing else is broken.\n${json(last)}`)).toEqual(all);
      });

      it("knows a reply that is only the value, without a block", async () => {
        const said = [JSON.stringify(["no new link works"]), json(["quay"]), JSON.stringify([])];
        expect(await value(LISTS, ...said)).toEqual(["no new link works", "quay"]);
      });

      it.each([
        ["reads like a word for none", ["open", "done", "none"]],
        ["has a word for the end in its text", ["no new link works", "the list is exhausted"]],
      ])("keeps a find that %s", async (_what, finds) => {
        const rounds = finds.map((find) => json([find]));
        expect(await value(LISTS, ...rounds, NOTHING)).toEqual(finds);
      });

      it.each([
        ["a list", ["tides"], undefined],
        ["an object", { found: true, links: ["tides"] }, { found: false, links: [] }],
        ["a text", "tides", "none"],
        ["a number", 3, 0],
      ])("keeps %s when its last round has nothing new", async (_what, found, none) => {
        const last = none === undefined ? SEEN : `${SEEN}\n${json(none)}`;
        expect(await value(ANY, json(found), last)).toEqual(found);
      });

      it.each([
        [
          { broken: "tides", seen: ["menu"] },
          { broken: null, seen: ["map"] },
        ],
        [
          { broken: ["tides"], text: "One is broken." },
          { broken: [], text: "I saw two pages." },
        ],
        [[{ page: "menu", broken: ["tides"] }], [{ page: "map", broken: [] }]],
      ])("adds nothing from a round that says no more than that: %j, %j", async (found, seen) => {
        expect(await value(ANY, json(found), `Nothing new.\n${json(seen)}`)).toEqual(found);
      });

      it.each([
        ["null in a field", { left: "pier" }, { left: null }],
        ["an empty text", "pier", ""],
      ])("takes %s from a round that found something", async (_what, before, none) => {
        const rounds = [json(before), `I repaired that one too.\n${json(none)}`];
        expect(await value(ANY, ...rounds, `Nothing new.\n${json(none)}`)).toEqual(none);
      });

      it.each([
        ["repaired one more", { open: 1 }, "That was the last one.", { open: 0 }, { open: 0 }],
        ["found none", { ok: false }, "No more faults.", { ok: true, seen: 2 }, { ok: false }],
        ["found none", { page: "a", fault: "pier" }, "All good, nothing else.", { page: "a" }, {}],
        ["found none", ["tides"], "Nothing left.", { broken: false }, ["tides"]],
        ["found none", { fault: "pier" }, "Nothing new.", ["the menu"], { fault: "pier" }],
      ])(
        "asks one worker what the value is when its last round %s: %j, %s",
        async (_what, before, words, last, whole) => {
          const end = `${words} Nothing else is broken.\n${json(last)}`;
          expect(await value(ANY, json(before), end, json(whole))).toEqual(whole);
          expect(bench.tasks.at(-1)).toMatch(/one value with all of it/);
          expect(bench.tasks.at(-1)).toContain(words);
        },
      );

      it.each([
        ["with no value", "Finished."],
        ["as its value", json("nothing new")],
        ["with an empty list", `Done.\n${json([])}`],
        ["with nothing in its fields", `All done.\n${json({ link: null, pages: [] })}`],
      ])("keeps what it has when its last round says %s that it has none", async (_how, last) => {
        const found = { link: "tides" };
        expect(await value(ANY, json(found), last)).toEqual(found);
      });

      it("takes the state of its last round when a list there has one more", async () => {
        const last = `I repaired it.\n${json({ open: 0, links: ["pier"] })}`;
        const all = { open: 0, links: ["tides", "pier"] };
        const first = json({ open: 1, links: ["tides"] });
        expect(await value(ANY, first, last, "Nothing new.")).toEqual(all);
      });

      it("takes one thing for one more item of its list", async () => {
        const rounds = [json(["tides"]), json("pier"), `Nothing new.\n${json("none")}`];
        expect(await value(ANY, ...rounds)).toEqual(["tides", "pier"]);
      });

      it("knows a find again whose fields stand in another order", async () => {
        const [tides, pier] = [
          { link: "tides", page: 3 },
          { link: "pier", page: 5 },
        ];
        const more = json([{ page: 3, link: "tides" }, pier]);
        expect(await value(LISTS, json([tides]), more, NOTHING)).toEqual([tides, pier]);
      });

      it("does not make one find out of two", async () => {
        const last = { link: "pier" };
        const rounds = [json({ link: "tides", better: "low tides" }), json(last)];
        expect(await value(ANY, ...rounds, `Nothing new.\n${json(last)}`)).toEqual(last);
      });

      it("joins what they found field by field", async () => {
        const rounds = [
          { broken: ["tides"], pages: 3 },
          { broken: ["pier"], pages: 5 },
        ];
        const none = `Nothing new.\n${json({ broken: [], pages: 0 })}`;
        expect(await value({ type: "object" }, ...rounds.map(json), none)).toEqual({
          broken: ["tides", "pier"],
          pages: 5,
        });
      });

      it.each([
        ["leaves out", {}],
        ["gives as `null`", { menu: null }],
      ])("keeps what it found in a group that a later round %s", async (_how, none) => {
        const [menu, map] = [{ links: ["tides"] }, { links: ["pier"] }];
        const rounds = [json({ menu }), json({ ...none, map }), `Nothing new.\n${json({})}`];
        expect(await value(ANY, ...rounds)).toEqual({ menu, map });
      });

      it.each([
        ["a round had no value that fits", LISTS, TIDES, "Nothing new."],
        ["its last find has no value", LISTS, json(["tides"]), "The quay too, nothing else is."],
        ["all of it does not fit", { type: "array", maxItems: 1 }, json(["tides"]), "Nothing new."],
      ])("asks for the whole when %s", async (_why, schema, first, last) => {
        const whole = ["the tides and the pier"];
        const said = [first, json(["pier"]), last, json(whole)];
        expect(await value(schema, ...said)).toEqual(whole);
        expect(bench.tasks.at(-1)).toContain(first);
        expect(bench.tasks.at(-1)).toContain("one value with all of it");
      });

      it("asks for the whole when a recipe gave a value of another kind", async () => {
        const whole = { links: ["tides", "pier"] };
        bench.recipe("sample", [`out: {"type":"object"}\n${LOOP}uses: globalcaos/part`]);
        bench.recipe("part", ["out: {}\nlook for one more"]);
        const found = [["tides"], { links: ["the pier"] }].map(json);
        const said = [...found, `${SEEN}\n${json({ links: [] })}`, json(whole)];
        const result = await bench.run((_label, _task, nth) => said[nth - 1]);
        expect(result.returnValue).toEqual(whole);
        expect(bench.tasks[3]).toMatch(/tides[^]*the pier[^]*one value with all of it/);
      });

      const TWO = [TIDES, json(["pier"]), "Nothing new."];
      it.each([
        ["asks for it once more", "retry 1", TWO, ["tides", "pier"]],
        ["asks for it once more, also after one round,", "retry 1", ["Nothing new."], []],
        ["goes on with what it has", "continue-partial", TWO, ["pier"]],
      ])(
        "%s when nobody gives the whole, and does no more rounds",
        async (_what, how, said, all) => {
          bench.recipe("sample", [`onError: ${how}\n${LIST}\n${LOOP}look`]);
          const isNewTry = () => bench.trail.some(({ kind }) => kind === "recovery-retry");
          const whole = () => (isNewTry() ? json(all) : breakOff());
          const result = await bench.run((_label, _task, nth) => said[nth - 1] ?? whole());
          expect(result).toMatchObject({ ok: true, returnValue: all });
          const rounds = bench.tasks.filter((task) => !task.includes("BEGIN REPLY"));
          expect(rounds).toHaveLength(said.length);
        },
      );

      it("goes on with the value of its last round when nobody says whether that has a find", async () => {
        bench.recipe("sample", [`out: {}\n${LOOP}look`]);
        const said = [json({ open: 1 }), `Repaired, nothing else is open.\n${json({ open: 0 })}`];
        const result = await bench.run((_label, _task, nth) => said[nth - 1] ?? breakOff());
        expect(result).toMatchObject({ ok: true, returnValue: { open: 0 } });
        expect(bench.tasks.at(-1)).toContain("one value with all of it");
      });

      it("goes on with the last value that fits when nobody gives the whole", async () => {
        const own = 'onError: continue-partial\nout: {"type":"array","maxItems":1}\n';
        bench.recipe("sample", [`${own}${LOOP}look`]);
        const said = [json(["tides"]), json(["pier"]), "Nothing new."];
        const result = await bench.run((_label, _task, nth) => said[nth - 1] ?? breakOff());
        expect(result).toMatchObject({ ok: true, returnValue: ["tides"] });
      });

      it("asks a stand-in for the whole, not only for what is new", async () => {
        bench.recipe("sample", [`onError: fallback kit:globalcaos/spare\n${LIST}\n${LOOP}look`]);
        bench.recipe("spare", [`${LIST}\nlook at all of them`]);
        const said = [...TWO, undefined, json(["tides", "pier"])];
        const result = await bench.run((_label, _task, nth) => said[nth - 1] ?? breakOff());
        expect(result.returnValue).toEqual(["tides", "pier"]);
        expect(bench.tasks.at(-1)).toContain(TIDES);
        expect(bench.tasks.at(-1)).not.toContain("only what is new");
      });
    });

    /** A loop over a list with these items, whose recipe does this; `own` stands above the loop. */
    const overList = (items: string[], look: string, own = `${LIST}\n`) => {
      bench.recipe("sample", [
        `${LIST}\nlist them`,
        `${own}${LOOP}map: steps.1.out\nuses: globalcaos/part`,
      ]);
      bench.recipe("part", [look]);
      return (said: (string | undefined)[]) =>
        bench.run((_label, _task, nth) =>
          nth === 1 ? json(items) : nth - 2 < said.length ? (said[nth - 2] ?? breakOff()) : SEEN,
        );
    };

    it("hands on the list of all that was found about its items", async () => {
      const run = overList(["a", "b"], 'out: {"type":"object"}\nlook at {{item}}');
      const nothing = `${SEEN}\n${json({ link: null })}`;
      const [tides, pier, quay] = ["tides", "pier", "quay"].map((link) => ({ link }));
      const last = `That was the last one, nothing else is broken.\n${json(quay)}`;
      const result = await run([json(tides), nothing, nothing, json(pier), last, nothing]);
      expect(result.returnValue).toEqual([tides, pier, quay]);
      expect(bench.spawned).toHaveLength(7);
    });

    it.each([
      ["with", "Nothing new.\n"],
      ["without", ""],
    ])("hands on a find once that its item repeats %s the words for none", async (_how, words) => {
      const [tides, nothing] = [json(["tides"]), `${SEEN}\n${json([])}`];
      const run = overList(["a", "b"], `${LIST}\nlook`);
      const result = await run([tides, json(["pier"]), words + tides, ...Array(3).fill(nothing)]);
      expect(result.returnValue).toEqual([["tides"], ["pier"]]);
    });

    it("keeps the find of an item that had nothing new in one place only", async () => {
      const find = `Nothing new on the menu, but the map has a dead link.\n${json(["pier"])}`;
      const nothing = `${SEEN}\n${json([])}`;
      const run = overList(["a", "b"], `${LIST}\nlook`);
      const result = await run([json(["tides"]), find, nothing, nothing]);
      expect(result.returnValue).toEqual([["tides"], ["pier"]]);
    });

    /** What an item without news says that needs many words for it. */
    const none = `${"I followed every link of this page. ".repeat(12)}Nothing new.`;
    const half = "Nothing new on the menu, but the map has a dead link.";

    it.each([
      ["its last round", [TIDES, none, none, none, half]],
      ["a round with news", [half, none, none, TIDES]],
    ])("has in its note what an item said in %s beside nothing new", async (_round, said) => {
      const run = overList(["a", "b", "c", "d"], "look at {{item}}");
      const result = await run([...said, ...Array(8 - said.length).fill(none)]);
      expect(result.returnValue).toEqual([TIDES]);
      expect(result.results?.[1].note).toMatch(/tides is broken\.[^]*map has a dead link\./);
    });

    it("keeps the finds of its items in the note beside many words of the others", async () => {
      const pages = Array.from({ length: 10 }, (_, nth) => `page ${nth}`);
      const moved = "It leads to a page that was moved. ".repeat(5).trim();
      const found = Array.from(
        { length: 13 },
        (_, nth) => `The link to quay ${nth} is dead. ${moved}`,
      );
      // each page has one in the first round, the first page also in the next three
      const said: string[] = Array(50).fill(none);
      for (const [nth, find] of found.entries()) {
        said[nth < 10 ? nth : (nth - 9) * 10] = find;
      }
      const result = await overList(pages, "look at {{item}}")(said);
      expect(result.returnValue).toEqual(found);
      for (const nth of found.keys()) {
        expect(result.results?.[1].note).toContain(`to quay ${nth} is dead`);
      }
    });

    it("adds nothing for items that found nothing, in whatever words", async () => {
      const nothing = `${SEEN}\n${json([])}`;
      const none = `Every link works.\n${json([])}`;
      const run = overList(["a", "b"], `${LIST}\nlook`);
      const result = await run([json(["tides"]), json(["pier"]), none, none, nothing, nothing]);
      expect(result.returnValue).toEqual([["tides"], ["pier"]]);
    });

    it("keeps what was found about an item that is lost in a later round", async () => {
      const run = overList(["a", "b"], "look at {{item}}", `onError: continue-partial\n${LIST}\n`);
      const result = await run([TIDES, "Nothing new.", undefined, PIER]);
      expect(result).toMatchObject({ ok: true, returnValue: [TIDES, PIER] });
      expect(bench.spawned).toHaveLength(7);
    });

    it("says in its note that an item was lost in a round where the others had nothing new", async () => {
      const run = overList(["a", "b"], "look at {{item}}", `onError: continue-partial\n${LIST}\n`);
      const result = await run([TIDES, "Nothing new.", undefined, "Nothing new."]);
      expect(result).toMatchObject({ ok: true, returnValue: [TIDES] });
      expect(result.results?.[1].note).toMatch(/tides is broken\.[^]*dropped 1, nothing new/);
      expect(bench.spawned).toHaveLength(7);
    });

    it.each([
      ["with its last step", "look at {{item}}"],
      ["at a `return:`", "return:\nlook at {{item}}"],
    ])("puts together what a recipe that ends %s reported about its items", async (_end, look) => {
      const quay = "I repaired the link to the quay. Nothing else is broken.";
      const said = [TIDES, "Nothing new.", "All done.", PIER, quay, "Nothing new."];
      const result = await overList(["a", "b"], look)(said);
      expect(bench.spawned).toHaveLength(7);
      expect(result.returnValue).toEqual([TIDES, PIER, quay]);
      for (const report of [TIDES, PIER, quay]) {
        expect(result.results?.[1].note?.split(report)).toHaveLength(2);
      }
    });

    it("hands on the last report with news of a recipe that gives no value", async () => {
      bench.recipe("sample", [`${LOOP}uses: globalcaos/part`, "repair this: {{steps.1.out}}"]);
      bench.recipe("part", ["return:\nlook at the pages"]);
      const said = [TIDES, PIER, "Nothing left."];
      await bench.run((_label, _task, nth) => said[nth - 1] ?? "Repaired.");
      expect(bench.spawned).toHaveLength(4);
      expect(bench.tasks[3]).toContain(`repair this: ${PIER}`);
      expect(bench.tasks[3]).toMatch(/\(until-dry\): .*tides is broken\.\s+.*pier is broken\./);
    });

    it.each([
      ["an empty list", `${LIST}\n`, `${SEEN}\n${json([])}`],
      ["the words for nothing", "return:\n", SEEN],
    ])("does not hand on %s for finds that came without a value", async (_what, own, last) => {
      bench.recipe("sample", [
        `onError: fallback kit:globalcaos/spare\n${LOOP}uses: globalcaos/part`,
      ]);
      bench.recipe("part", [`${own}look at the pages`]);
      bench.recipe("spare", ["look at all of them"]);
      const said = [undefined, PIER, last];
      const result = await bench.run((_label, _task, nth) => said[nth - 1] ?? breakOff());
      expect(result.ok).toBe(true);
      expect(result.returnValue).toBeUndefined();
      expect(result.results?.[0].note).toContain(PIER);
      expect(bench.spawned).toHaveLength(3);
    });

    describe("of a list, when a stand-in did one round of it", () => {
      /** The items say this in turn, and `undefined` breaks off; the stand-in says the reply behind that. */
      const run = (spare: string, said: (string | undefined)[]) => {
        bench.recipe("spare", [`${spare}look at all of them`]);
        const own = `onError: fallback kit:globalcaos/spare\n${LIST}\n`;
        return overList(["a", "b"], "look at {{item}}", own)(said);
      };

      it.each([
        ["the stand-in first", [undefined, json([PIER]), TIDES], [PIER, TIDES]],
        ["the list first", [TIDES, SEEN, undefined, json([PIER])], [TIDES, PIER]],
      ])("puts together what both found, %s", async (_who, said, all) => {
        expect((await run(`${LIST}\n`, said)).returnValue).toEqual(all);
        expect(bench.counts()["globalcaos/spare:step-0"]).toBe(1);
      });

      it("does not ask the stand-in for all of it when nobody gives the whole", async () => {
        const said = [undefined, PIER, TIDES, SEEN, SEEN, SEEN, ...Array(9).fill(undefined)];
        expect(await run("", said)).toMatchObject({ ok: false });
        expect(bench.tasks.at(-1)).toContain("one value with all of it");
        expect(bench.counts()["globalcaos/spare:step-0"]).toBe(1);
      });
    });

    it("ends when every item of its list says so, whatever values they give", async () => {
      bench.recipe("sample", [
        `${LIST}\nlist them`,
        `${LOOP}map: steps.1.out\nuses: globalcaos/part`,
      ]);
      bench.recipe("part", ['out: {"type":"object"}\nlook at {{item}}']);
      await bench.run((label) =>
        label === step(1) ? json(["a", "b"]) : `Nothing new.\n${json({ broken: [] })}`,
      );
      expect(bench.counts()["globalcaos/part:step-0"]).toBe(2);
    });

    it("tells the worker what to say behind which every step can be left out", async () => {
      bench.recipe("sample", [`${LOOP}uses: globalcaos/part`]);
      bench.recipe("part", ["count the links", MEASURE, "when: steps.2.out.go == true\nrepair it"]);
      await bench.run((_label, _task, nth) => json({ go: nth < 3 }));
      const told = bench.tasks.slice(0, 3).map((task) => task.includes("nothing new."));
      expect(told).toEqual([false, true, true]);
      // The guard behind it needs its whole value, also when a recipe does the step. That of the last step is for the loop.
      const measured = MEASURE.replace(/measure$/, "uses: globalcaos/inner");
      bench.recipe("part", [measured, "when: steps.1.out.go == true\nrepair it"]);
      bench.recipe("inner", [MEASURE]);
      await bench.run(() => `Nothing new.\n${json({ go: false })}`);
      expect(bench.tasks.at(-1)).toContain("nothing new.");
      expect(bench.tasks.join("\n")).not.toContain("only what is new");
      bench.recipe("part", [MEASURE]);
      await bench.run(() => `Nothing new.\n${json({ go: false })}`);
      expect(bench.tasks.at(-1)).toContain("only what is new");
    });

    it("does not say of a list in the middle of its recipe that there was nothing new", async () => {
      bench.recipe("sample", [`${LOOP}uses: globalcaos/mid`]);
      const list = "map: steps.1.out\nuses: globalcaos/part";
      bench.recipe("mid", [`${LIST}\nlist them`, list, "say what was repaired"]);
      bench.recipe("part", ["repair {{item}}"]);
      const said = [json(["a"]), "Done."];
      await bench.run((_label, _task, nth) => said[nth - 1] ?? "Nothing new.");
      expect(bench.tasks[2]).toMatch(/over 1 → 1:\s+- Done\./);
    });

    it("tells an item what the rounds before found, when its list ends the recipe of the loop", async () => {
      bench.recipe("sample", [`${LOOP}uses: globalcaos/mid`]);
      bench.recipe("mid", [`${LIST}\nlist them`, "map: steps.1.out\nuses: globalcaos/part"]);
      bench.recipe("part", ["look for one more"]);
      const list = json(["a"]);
      await bench.run((_label, _task, nth) => [list, TIDES, list][nth - 1] ?? "Nothing new.");
      expect(bench.tasks).toHaveLength(4);
      expect(bench.tasks[3]).toContain(TIDES);
      expect(bench.tasks[3]).not.toContain(list);
    });
  });
});
