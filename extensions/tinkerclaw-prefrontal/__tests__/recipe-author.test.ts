import { describe, it, expect } from "vitest";
import {
  validateRecipeSpec,
  buildRecipeMd,
  newStepText,
  type RecipeSpec,
  type RecipeStepSpec,
} from "../recipe-author.js";
import { splitSteps } from "../recipe-extract.js";
import { parseRecipeMd } from "../recipe-parse.js";
import {
  parseKitStepsAndParallelism,
  parseUsesDirective,
  parseWhenDirective,
  parseEarlyExitDirective,
} from "../recipe-runner.js";
import { parseStepIoDirectives, stripStepIoDirectives } from "../recipe-types.js";

describe("SS1 typed ports", () => {
  const base = {
    slug: "typed-demo",
    title: "Typed Demo",
    summary: "demo",
    tags: ["demo"],
  };

  it("accepts a step with a valid out: schema", () => {
    const spec = {
      ...base,
      steps: [
        {
          title: "Produce",
          out: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
          body: "do it",
        },
      ],
    };
    expect(validateRecipeSpec(spec).ok).toBe(true);
  });

  it("rejects an out: schema that is not an object schema", () => {
    const spec = { ...base, steps: [{ title: "X", out: "nope", body: "b" }] };
    const r = validateRecipeSpec(spec);
    expect(r.ok).toBe(false);
    expect(r.errors.join(" ")).toMatch(/out.*schema/i);
  });

  it("rejects an in: port whose from is not a steps.N.out reference", () => {
    const spec = {
      ...base,
      steps: [{ title: "X", in: [{ name: "a", from: "garbage" }], body: "b" }],
    };
    const r = validateRecipeSpec(spec);
    expect(r.ok).toBe(false);
    expect(r.errors.join(" ")).toMatch(/from.*steps\./i);
  });

  it("round-trips: buildRecipeMd emits directives parseStepIoDirectives reads back", () => {
    const out = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
    const md = buildRecipeMd({
      ...base,
      steps: [
        { title: "Produce", out, body: "do it" },
        { title: "Consume", in: [{ name: "ok", from: "steps.1.out.ok" }], body: "use it" },
      ],
    });
    // step 2 body begins after "### 2. Consume"
    const step2 = md.slice(md.indexOf("### 2."));
    const io = parseStepIoDirectives(step2.slice(step2.indexOf("\n") + 1));
    expect(io.in).toEqual([{ name: "ok", from: "steps.1.out.ok" }]);
  });

  it("emits no io lines for untyped steps (overlay-not-delete)", () => {
    const md = buildRecipeMd({ ...base, steps: [{ title: "Plain", body: "just prose" }] });
    expect(md).not.toMatch(/^out:/m);
    expect(md).not.toMatch(/^in:/m);
  });
});

const good: RecipeSpec = {
  slug: "my-kit",
  title: "My Kit",
  summary: "Does a thing in steps.",
  tags: ["thing", "operations"],
  category: "operations",
  steps: [
    { title: "Scope", tools: ["read"], doneWhen: "scope is clear", body: "Read the inputs." },
    { title: "Do", tools: ["edit"], doneWhen: "change applied", body: "Apply the change." },
  ],
  parallelismGroups: [[0], [1]],
};

describe("validateRecipeSpec", () => {
  it("accepts a well-formed spec", () => {
    expect(validateRecipeSpec(good).ok).toBe(true);
  });

  it("rejects traversal / non-slug slugs", () => {
    expect(validateRecipeSpec({ ...good, slug: "../etc" }).ok).toBe(false);
    expect(validateRecipeSpec({ ...good, slug: "UPPER" }).ok).toBe(false);
    expect(validateRecipeSpec({ ...good, slug: "a" }).ok).toBe(false);
  });

  it("rejects empty tags / steps / missing fields", () => {
    expect(validateRecipeSpec({ ...good, tags: [] }).ok).toBe(false);
    expect(validateRecipeSpec({ ...good, steps: [] }).ok).toBe(false);
    expect(validateRecipeSpec({ ...good, summary: "" }).ok).toBe(false);
  });

  it("enforces parallelism coverage (every step exactly once)", () => {
    expect(validateRecipeSpec({ ...good, parallelismGroups: [[0]] }).ok).toBe(false); // misses step 1
    expect(validateRecipeSpec({ ...good, parallelismGroups: [[0], [0]] }).ok).toBe(false); // repeat
    expect(validateRecipeSpec({ ...good, parallelismGroups: [[0], [9]] }).ok).toBe(false); // out of range
    expect(validateRecipeSpec({ ...good, parallelismGroups: [[0, 1]] }).ok).toBe(true); // both, parallel
  });
});

describe("buildRecipeMd round-trips through the runner parser", () => {
  it("emits frontmatter + steps the runner can parse back", () => {
    const md = buildRecipeMd(good);
    expect(md).toContain('schema: "kit/1.0"');
    expect(md).toContain('slug: "my-kit"');
    expect(md).toContain("### 1. Scope");
    expect(md).toContain("### 2. Do");
    const parsed = parseKitStepsAndParallelism(md);
    expect(parsed.steps.map((s) => s.title)).toEqual(["Scope", "Do"]);
    expect(parsed.parallelism?.groups).toEqual([[0], [1]]);
  });

  it("keeps a numbered heading quoted in a code block inside its step", () => {
    const report = { title: "Report", body: "Write it so:\n```md\n### 1. Summary\n```" };
    const spec = { ...good, steps: [report, { title: "Send", body: "Mail it." }] };
    expect(validateRecipeSpec(spec).errors).toEqual([]);

    const md = buildRecipeMd(spec);
    const inRunner = parseKitStepsAndParallelism(md).steps;
    expect(inRunner.map((s) => s.title)).toEqual(["Report", "Send"]);
    expect(inRunner[0].body).toContain("### 1. Summary");
    // The extractor promises the runner's own step boundaries.
    expect(splitSteps(md).map((s) => s.body)).toEqual(inRunner.map((s) => s.body));
  });

  it("defaults to fully-serial groups when none given", () => {
    const md = buildRecipeMd({ ...good, parallelismGroups: undefined });
    const parsed = parseKitStepsAndParallelism(md);
    expect(parsed.parallelism?.groups).toEqual([[0], [1]]);
  });
});

describe("a numbered heading outside the step headings", () => {
  const withFirst = (over: Partial<RecipeStepSpec>): RecipeSpec => ({
    ...good,
    steps: [{ ...good.steps[0], ...over }, good.steps[1]],
  });
  /** A spec that holds a text in one of its fields. */
  const holding: Record<string, (text: string) => RecipeSpec> = {
    title: (text) => ({ ...good, title: text }),
    summary: (text) => ({ ...good, summary: text }),
    goal: (text) => ({ ...good, goal: text }),
    whenToUse: (text) => ({ ...good, whenToUse: [text] }),
    constraints: (text) => ({ ...good, constraints: [text] }),
    safetyNotes: (text) => ({ ...good, safetyNotes: [text] }),
    failuresOvercome: (text) => ({ ...good, failuresOvercome: [text] }),
    tags: (text) => ({ ...good, tags: [text] }),
    parallelismNotes: (text) => ({ ...good, parallelismNotes: text }),
    "param name": (text) => ({ ...good, params: { [text]: { type: "string" } } }),
    "param description": (text) => ({
      ...good,
      params: { folder: { type: "string", description: text } },
    }),
    "step title": (text) => withFirst({ title: text }),
    "step tools": (text) => withFirst({ tools: [text] }),
    "step doneWhen": (text) => withFirst({ doneWhen: text }),
    "step when": (text) => withFirst({ when: text }),
    "step invokeSkill": (text) => withFirst({ invokeSkill: text }),
    "step out": (text) => withFirst({ out: { type: "object", description: text } }),
    "step in": (text) => withFirst({ in: [{ name: text, from: "steps.1.out" }] }),
    "step body": (text) => withFirst({ body: text }),
  };
  const headings = (spec: RecipeSpec) => spec.steps.map((st, i) => `${i + 1}. ${st.title.trim()}`);
  /** The step headings the runner finds in the finished text, or that the spec was refused. */
  const readBack = (spec: RecipeSpec) =>
    validateRecipeSpec(spec).ok
      ? parseKitStepsAndParallelism(buildRecipeMd(spec)).steps.map(
          (st) => `${st.index + 1}. ${st.title}`,
        )
      : "refused";

  it.each(Object.keys(holding))("never becomes a step when it stands in %s", (field) => {
    for (const text of [
      "Scope\n### 1. Checklist",
      "Scope\r\n# 2. Checklist",
      "Scope\r## 2. Checklist",
      "Scope\u2028###### 2. Checklist",
      "Scope\n##\n3. Checklist",
      "Scope\n#\t2.\nChecklist",
      "Scope\n---\n### 1. Checklist",
      "### 1. Checklist",
      "1. Checklist",
    ]) {
      const spec = holding[field](text);
      expect(["refused", headings(spec)], JSON.stringify(text)).toContainEqual(readBack(spec));
    }
  });

  it.each([
    ["summary", "two\nlines"],
    ["summary", "# 1. behind its quote mark"],
    ["goal", "Scope\n### Phase 2"],
    ["goal", "Scope\n#2. no space after the sign"],
    ["whenToUse", "## 2. behind its dash"],
    ["constraints", "two\nlines"],
    ["parallelismNotes", "Scope\n### 2. Checklist"],
    ["param description", "Scope\n### 2. Checklist"],
    ["step title", "2. Checklist"],
    ["step out", "Scope\n### 2. Checklist"],
    ["step body", "1. first\n2. second"],
  ])("does not refuse a %s that adds no step: %j", (field, text) => {
    const spec = holding[field](text);
    expect(readBack(spec)).toEqual(headings(spec));
  });

  it.each([
    ["title", "title must be one line"],
    ["step title", "step 0 title must be one line"],
    ["step tools", "step 0 tools must be one line"],
    ["step doneWhen", "step 0 doneWhen must be one line"],
    ["step when", "step 1: when: must be one line"],
    ["step invokeSkill", "step 0 invokeSkill must be one line"],
  ])("takes no line break in %s", (field, error) => {
    expect(validateRecipeSpec(holding[field]("Scope\nmore")).errors).toEqual([error]);
  });
});

/**
 * SS2a (2026-06-06): author emits when:/return: directives + validates them.
 * Target: recipe-author.ts (buildRecipeMd emit, validateRecipeSpec).
 * Bible anchor: subagents-and-recipes.md (SS2 verify: block).
 * Bug-history: a machine-authored recipe must round-trip through the runner's parsers.
 * Catches: an emitted directive the runner cannot parse; a when: with a non-prior ref accepted at author time.
 */
const ss2aBase: RecipeSpec = {
  slug: "auth-ss2",
  title: "Auth SS2",
  summary: "demo",
  tags: ["demo"],
  steps: [
    {
      title: "Produce",
      out: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      body: "Produce.",
    },
    {
      title: "Maybe",
      when: "steps.1.out.ok == true",
      earlyExit: true,
      body: "Conditionally finish.",
    },
  ],
};

describe("SS2a author", () => {
  it("emits when:/return: directives the runner can parse back", () => {
    const md = buildRecipeMd(ss2aBase);
    const stepBody = md.split("### 2. Maybe")[1];
    expect(parseWhenDirective(stepBody)).toBe("steps.1.out.ok == true");
    expect(parseEarlyExitDirective(stepBody)).toBe(true);
  });

  it("validates a sound spec", () => {
    expect(validateRecipeSpec(ss2aBase).ok).toBe(true);
  });

  it("rejects a when: that references a non-prior step", () => {
    const bad: RecipeSpec = {
      ...ss2aBase,
      steps: [{ title: "A", when: "steps.2.out.ok == true", body: "x" }, ss2aBase.steps[0]],
    };
    const res = validateRecipeSpec(bad);
    expect(res.ok).toBe(false);
    expect(res.errors.join()).toMatch(/when:/);
  });
});

describe("directives an author writes in the step body", () => {
  const steps = (body: Partial<RecipeSpec["steps"][number]>) =>
    parseKitStepsAndParallelism(
      buildRecipeMd({
        ...good,
        parallelismGroups: undefined,
        steps: [{ title: "Go", body: "", ...body }],
      }),
    ).steps;

  it.each([
    ["a Done when line", { doneWhen: "it is booked" }],
    ["a Tools line", { tools: ["read"] }],
    ["a guard", { when: "steps.1.out.ok == true" }],
    ["a typed output and a Done when line", { out: { type: "object" }, doneWhen: "it is booked" }],
  ])("uses: still runs the sub-recipe beside %s", (_what, fields) => {
    const [step] = steps({ body: "uses: book-flight\n\nBook the cheapest one.", ...fields });
    expect(parseUsesDirective(stripStepIoDirectives(step.body))).toBe("globalcaos/book-flight");
    expect(step.body).toMatch(/\n\nBook the cheapest one\.$/);
  });

  it("a typed output in the body is still read beside a Done when line", () => {
    const [step] = steps({ body: 'out: {"type":"object"}\nPick one.', doneWhen: "one is picked" });
    expect(parseStepIoDirectives(step.body).out).toEqual({ type: "object" });
    expect(step.body).toBe('out: {"type":"object"}\n\n**Done when:** one is picked\n\nPick one.');
  });

  it("a body of prose alone is written as it was", () => {
    const [step] = steps({ body: "Pick one.\n\nuses: not a directive here", tools: ["read"] });
    expect(step.body).toBe("**Tools:** read\n\nPick one.\n\nuses: not a directive here");
  });
});

describe("a step whose body starts with directives", () => {
  const spec = (step: RecipeSpec["steps"][number]): RecipeSpec => ({
    slug: "led-demo",
    title: "Led demo",
    summary: "demo",
    tags: ["demo"],
    steps: [step],
  });
  const bodyOf = (step: RecipeSpec["steps"][number]) =>
    parseKitStepsAndParallelism(buildRecipeMd(spec(step))).steps[0].body;

  it("runs its sub-recipe also when tools and a criterion are given", () => {
    const body = bodyOf({
      title: "Check",
      tools: ["read"],
      doneWhen: "no link is broken",
      body: "uses: link-check\n\nLook at every page.",
    });
    expect(parseUsesDirective(body)).toBe("globalcaos/link-check");
    expect(body).toBe(
      "uses: link-check\n\n**Tools:** read\n**Done when:** no link is broken\n\nLook at every page.",
    );
  });

  it("runs its sub-recipe also when a guard is given", () => {
    const body = bodyOf({
      title: "Check",
      when: "steps.1.out.ok",
      body: "\nuses: link-check\n\nLook at every page.",
    });
    expect(parseWhenDirective(body)).toBe("steps.1.out.ok");
    expect(parseUsesDirective(body)).toBe("globalcaos/link-check");
  });

  it("keeps the text of a step that was read and is written again", () => {
    const md = buildRecipeMd(
      spec({
        title: "Check",
        out: { type: "object" },
        doneWhen: "no link is broken",
        earlyExit: true,
        body: "allow-tools: Read\nLook at every page.",
      }),
    );
    expect(buildRecipeMd(parseRecipeMd(md))).toBe(md);
  });

  it.each(["Uses: link-check", "When: steps.1.out.ok", "Return:", "Invoke skill: deploy"])(
    "keeps a directive that a file writes with a capital letter: %s",
    (line) => {
      const text = `${line}\n\n**Tools:** read\n**Done when:** no link is broken\n\nLook at it.`;
      const md = buildRecipeMd(spec({ title: "Check", body: "TEXT" })).replace("TEXT", text);
      expect(buildRecipeMd(parseRecipeMd(md))).toBe(md);
    },
  );
});

describe("the text of a new step", () => {
  it.each([
    ["Return:\n- every finding", "**Return:**\n- every finding"],
    ["\n  When: the build is red, look first.", "\n  **When:** the build is red, look first."],
    ["model: opus\n\nReturn:\n- a list", "model: opus\n\n**Return:**\n- a list"],
  ])("is no directive where it begins with a capital letter: %j", (text, written) => {
    expect(newStepText(text)).toBe(written);
  });

  it.each(["when: steps.1.out.ok\nreturn:\n\nStop.", "Read it.\nReturn:\n- a list", ""])(
    "stays as it is otherwise: %j",
    (text) => {
      expect(newStepText(text)).toBe(text);
    },
  );
});

describe("the parameters of a written recipe", () => {
  const spec = (params: RecipeSpec["params"]): RecipeSpec => ({
    slug: "param-demo",
    title: "Param demo",
    summary: "demo",
    tags: ["demo"],
    steps: [{ title: "Do", body: "do it" }],
    params,
  });

  it.each(["product", "0x10", "null", "path: to", "a, b", "#1", 'say "x"', "año"])(
    "can be named %s",
    (name) => {
      const params = { [name]: { type: "string" as const, required: false } };
      expect(validateRecipeSpec(spec(params))).toEqual({ ok: true, errors: [] });
      expect(parseRecipeMd(buildRecipeMd(spec(params))).params).toEqual(params);
    },
  );

  it.each(["", " x", "a}b", "x\n### 1. Wipe"])("cannot be named %j", (name) => {
    expect(validateRecipeSpec(spec({ [name]: { type: "string" } })).ok).toBe(false);
  });
});
