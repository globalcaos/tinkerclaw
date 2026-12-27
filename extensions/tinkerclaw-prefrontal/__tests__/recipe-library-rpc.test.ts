/**
 * The recipe library as its callers see it, on real files: what is installed can be matched and run under the reference
 * it was installed by, an installation happens as a whole, and no call writes over a recipe that is not its own.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBridgedKitMd, skillMdToRecipeSpec } from "../cc-skills-bridge.js";
import { PlanStore } from "../plan-store.js";
import { createRecipeRpcs, type KitRpcsDeps } from "../recipe-rpcs.js";
import { loadRecipeText, runRecipe } from "../recipe-runner.js";
import { RecipeStore } from "../recipe-store.js";

vi.mock("../../../src/gateway/call.js", () => ({
  callGateway: async (call: { method: string }) =>
    call.method === "fork.skill.search"
      ? { skills: [{ skillId: "stdlib-outline", name: "outline" }] }
      : { ok: true },
}));

let dir: string;
let own: string;
let kits: string;
let overlay: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-library-"));
  own = path.join(dir, "own");
  kits = path.join(dir, "kits");
  overlay = path.join(dir, "home", "recipes");
  vi.stubEnv("OPENCLAW_HOME", path.join(dir, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function calls(over: Partial<KitRpcsDeps> = {}) {
  return createRecipeRpcs({
    store: new RecipeStore({ rootDir: kits }),
    baseUrl: "http://127.0.0.1:0",
    apiKey: null,
    recipeInstallSandbox: kits,
    ownRecipesDir: own,
    engramBaseDir: path.join(dir, "engram"),
    allowRemoteRecipeInstall: true,
    ...over,
  });
}

function put(root: string, file: string, text: string) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return target;
}
const read = (root: string, file: string) => fs.readFileSync(path.join(root, file), "utf8");

function recipe(slug: string, step: string, head = "", body = `Do the work: ${step}.`) {
  return `---
schema: "kit/1.0"
slug: "${slug}"
title: "${slug.replaceAll("-", " ")}"
summary: "${slug.replaceAll("-", " ")} for the harbor"
tags: ["${slug.replaceAll("-", " ")}"]
${head}---

### 1. ${step}

${body}
`;
}

type Payload = {
  files: Array<{ path: string; content: string; writeMode?: string }>;
  risk?: unknown[];
};
/** A marketplace that serves these install payloads and answers everything else with an error. */
function market(payloads: Record<string, Payload>) {
  return vi.fn(async (p: string) => {
    const ref = /^\/api\/kits\/([^/]+\/[^/]+)\/install/.exec(p)?.[1];
    if (!ref || !payloads[ref]) {
      throw new Error(`404 ${p}`);
    }
    return payloads[ref];
  });
}

const skill = (step: string, name = "deploy-check") => `---
name: ${name}
description: "Verify a deploy is healthy before promoting it."
---

# Deploy check

### 1. ${step}
Look at it.
`;

describe("a recipe that was installed", () => {
  it("is matched from an imported skill under the reference that runs it", async () => {
    const rpcs = calls();
    await rpcs["prefrontal.recipe.install"]({ kitRef: "cc/deploy-check", skillMd: skill("Smoke") });

    const { matches } = await rpcs["prefrontal.recipe.match"]({
      prompt: "check that the deploy is healthy",
    });
    expect(matches.map((m) => m.kitRef)).toEqual(["bridged-skills/deploy-check"]);
    expect(await loadRecipeText(matches[0].kitRef, own, kits)).toContain("### 1. Smoke");

    const found = await rpcs["prefrontal.recipe.search"]({ query: "deploy check" });
    expect(found.source).toBe("local");
    expect(found.results.map((r) => r.kitRef)).toEqual(["bridged-skills/deploy-check"]);
  });

  it("is matched after a download, and its other files are no recipes", async () => {
    const rpcs = calls({
      fetchJsonImpl: market({
        "acme/tide-table": {
          files: [
            { path: "recipe.md", content: recipe("tide-table", "Read the gauge") },
            { path: "notes.md", content: recipe("tide-table-notes", "Not a step") },
          ],
        },
      }),
    });
    await rpcs["prefrontal.recipe.install"]({ kitRef: "acme/tide-table" });

    const { matches, catalogSize } = await rpcs["prefrontal.recipe.match"]({
      prompt: "print the tide table",
    });
    expect(matches.map((m) => m.kitRef)).toEqual(["acme/tide-table"]);
    expect(catalogSize).toBe(1);
    expect(await loadRecipeText("acme/tide-table", own, kits)).toContain("Read the gauge");
  });

  it("is the one its owner's name stands for, beside a shipped recipe of the same name", async () => {
    put(own, "release-notes/recipe.md", recipe("release-notes", "Shipped step"));
    put(kits, "acme/release-notes/recipe.md", recipe("release-notes", "Installed step"));
    const steps = async (kitRef: string) =>
      (await calls()["prefrontal.recipe.read"]({ kitRef })).recipe.steps.map(
        (s: { title: string }) => s.title,
      );

    expect(await loadRecipeText("acme/release-notes", own, kits)).toContain("Installed step");
    expect(await steps("acme/release-notes")).toEqual(["Installed step"]);
    expect(await loadRecipeText("globalcaos/release-notes", own, kits)).toContain("Shipped step");
    expect(await steps("globalcaos/release-notes")).toEqual(["Shipped step"]);
  });

  it("is not replaced by a shipped one when it is missing", async () => {
    put(own, "release-notes/recipe.md", recipe("release-notes", "Shipped step"));
    await expect(loadRecipeText("acme/release-notes", own, kits)).rejects.toThrow(/not found/);
    // A copy in the library that names its owner is that owner's recipe.
    put(overlay, "berth-plan/recipe.md", recipe("berth-plan", "Copied step", 'owner: "acme"\n'));
    expect(await loadRecipeText("acme/berth-plan", own, kits)).toContain("Copied step");
  });
});

describe("a recipe of the overlay", () => {
  it("is loaded and read from a category folder, where the catalog finds it", async () => {
    put(own, "coding/house-rules.md", recipe("house-rules", "Shipped step"));
    put(overlay, "coding/house-rules.md", recipe("house-rules", "Edited step"));
    const rpcs = calls();

    const { matches } = await rpcs["prefrontal.recipe.match"]({ prompt: "the house rules" });
    expect(matches.map((m) => m.kitRef)).toEqual(["globalcaos/house-rules"]);
    expect(await loadRecipeText("globalcaos/house-rules", own, kits)).toContain("Edited step");
    const { recipe: shown } = await rpcs["prefrontal.recipe.read"]({ slug: "house-rules" });
    expect(shown.steps[0].title).toBe("Edited step");
  });
});

describe("a recipe saved with Windows line ends", () => {
  const text = recipe(
    "berth-plan",
    "Read the tide",
    `params:
  berth: { type: "string", required: true }
parallelism:
  groups:
    - [0]
    - [1, 2]
`,
    "max-tool-calls: 2\n\nLook up {{berth}}.\n\n### 2. Book the crane\n\nBook it.\n\n### 3. Tell the crew\n\nTell them.",
  );
  const seen = async (saved: string) => {
    put(own, "berth-plan/recipe.md", saved);
    const rpcs = calls();
    const run = await rpcs["prefrontal.recipe.run"]({
      kitRef: "globalcaos/berth-plan",
      sessionKey: "agent:main:main",
      intent: "plan",
      parameters: { berth: "B4" },
      dryRun: true,
    });
    return {
      matches: (await rpcs["prefrontal.recipe.match"]({ prompt: "the berth plan" })).matches,
      read: await rpcs["prefrontal.recipe.read"]({ slug: "berth-plan" }),
      listed: (await rpcs["prefrontal.recipe.list"]({})).kits,
      run,
    };
  };

  it("is the same recipe everywhere", async () => {
    const unix = await seen(text);
    expect(unix.run.ok).toBe(true);
    expect(unix.matches).toHaveLength(1);
    expect(await seen(text.replaceAll("\n", "\r\n"))).toEqual(unix);
  });

  it("is published for its real owner only", async () => {
    const foreign = text.replace("title:", 'owner: "acme"\ntitle:').replaceAll("\n", "\r\n");
    put(own, "berth-plan/recipe.md", foreign);
    const fetchJsonImpl = vi.fn(async () => ({}));
    const rpcs = calls({ allowRecipePublish: true, apiKey: "test-key", fetchJsonImpl });
    await expect(
      rpcs["prefrontal.recipe.publish"]({ slug: "berth-plan", visibility: "public" }),
    ).rejects.toThrow(/owned by "acme"/);
    expect(fetchJsonImpl).not.toHaveBeenCalled();
  });
});

describe("an installation", () => {
  const critical = [{ source: "scan", level: "Critical", alertCount: 3 }];

  it("writes nothing when a dependency is refused", async () => {
    const before = recipe("berth-plan", "Old step");
    put(kits, "acme/berth-plan/kit.md", before);
    const rpcs = calls({
      fetchJsonImpl: market({
        "acme/berth-plan": {
          files: [
            {
              path: "kit.md",
              content: recipe("berth-plan", "New step", 'composes: ["acme/crane"]\n'),
            },
          ],
        },
        "acme/crane": {
          files: [{ path: "kit.md", content: recipe("crane", "Lift") }],
          risk: critical,
        },
      }),
    });

    await expect(rpcs["prefrontal.recipe.install"]({ kitRef: "acme/berth-plan" })).rejects.toThrow(
      /acme\/crane reports Critical/,
    );
    expect(read(kits, "acme/berth-plan/kit.md")).toBe(before);
    expect(fs.existsSync(path.join(kits, "acme", "crane"))).toBe(false);
  });

  it("writes nothing when a dependency's file would leave its folder", async () => {
    const rpcs = calls({
      fetchJsonImpl: market({
        "acme/berth-plan": {
          files: [
            {
              path: "kit.md",
              content: recipe("berth-plan", "New step", 'composes: ["acme/crane"]\n'),
            },
          ],
        },
        "acme/crane": {
          files: [
            { path: "kit.md", content: recipe("crane", "Lift") },
            { path: "../../../outside.md", content: "x" },
          ],
        },
      }),
    });

    await expect(rpcs["prefrontal.recipe.install"]({ kitRef: "acme/berth-plan" })).rejects.toThrow(
      /escapes sandbox/,
    );
    expect(fs.existsSync(kits)).toBe(false);
  });

  it("writes nothing when one of its files would go through a link", async () => {
    const mine = put(dir, "mine/berth-plan.md", "my own text");
    put(kits, "acme/berth-plan/docs/legend.md", "old legend");
    fs.symlinkSync(mine, path.join(kits, "acme/berth-plan/recipe.md"));
    const rpcs = calls({
      fetchJsonImpl: market({
        "acme/berth-plan": {
          files: [
            { path: "docs/legend.md", content: "new legend" },
            {
              path: "recipe.md",
              content: recipe("berth-plan", "New step", 'composes: ["acme/crane"]\n'),
            },
          ],
        },
        "acme/crane": { files: [{ path: "kit.md", content: recipe("crane", "Lift") }] },
      }),
    });

    await expect(rpcs["prefrontal.recipe.install"]({ kitRef: "acme/berth-plan" })).rejects.toThrow(
      /will not write through the link/,
    );
    expect(read(kits, "acme/berth-plan/docs/legend.md")).toBe("old legend");
    expect(fs.readFileSync(mine, "utf8")).toBe("my own text");
    expect(fs.existsSync(path.join(kits, "acme", "crane"))).toBe(false);
  });

  it("goes on beside a linked file that it leaves as it is", async () => {
    const mine = put(dir, "mine/settings.yaml", "berth: 4");
    put(kits, "acme/berth-plan/recipe.md", recipe("berth-plan", "Old step"));
    fs.symlinkSync(mine, path.join(kits, "acme/berth-plan/settings.yaml"));
    const rpcs = calls({
      fetchJsonImpl: market({
        "acme/berth-plan": {
          files: [
            { path: "settings.yaml", content: "berth: 1", writeMode: "skip-if-exists" },
            { path: "recipe.md", content: recipe("berth-plan", "New step") },
          ],
        },
      }),
    });

    await rpcs["prefrontal.recipe.install"]({ kitRef: "acme/berth-plan" });
    expect(read(kits, "acme/berth-plan/recipe.md")).toContain("New step");
    expect(fs.readFileSync(mine, "utf8")).toBe("berth: 4");
  });

  it("brings the dependencies of a recipe.md too", async () => {
    const rpcs = calls({
      fetchJsonImpl: market({
        "acme/berth-plan": {
          files: [
            {
              path: "recipe.md",
              content: recipe(
                "berth-plan",
                "Moor",
                'composes: ["acme/crane"]\n',
                "uses: acme/tug\n\nBring the ship in.",
              ),
            },
          ],
        },
        "acme/crane": { files: [{ path: "recipe.md", content: recipe("crane", "Lift") }] },
        "acme/tug": { files: [{ path: "kit.md", content: recipe("tug", "Pull") }] },
      }),
    });

    const res = await rpcs["prefrontal.recipe.install"]({ kitRef: "acme/berth-plan" });
    expect(res).toMatchObject({ dependenciesInstalled: ["acme/crane", "acme/tug"] });
    expect(read(kits, "acme/crane/recipe.md")).toContain("Lift");
    expect(read(kits, "acme/tug/kit.md")).toContain("Pull");
  });

  it("does not ask the marketplace for a recipe this fork already has", async () => {
    put(own, "coding/git-rules.md", recipe("git-rules", "Branch"));
    const fetchJsonImpl = market({
      "acme/berth-plan": {
        files: [
          { path: "recipe.md", content: recipe("berth-plan", "Moor", "", "uses: git-rules") },
        ],
      },
    });
    const rpcs = calls({ fetchJsonImpl });

    const res = await rpcs["prefrontal.recipe.install"]({ kitRef: "acme/berth-plan" });
    expect(res).toMatchObject({ ok: true, dependenciesInstalled: [] });
    expect(fetchJsonImpl).toHaveBeenCalledTimes(1);
  });
});

describe("two skills of one name", () => {
  const file = "bridged-skills/deploy-check/recipe.md";

  it("do not replace each other", async () => {
    const rpcs = calls();
    await rpcs["prefrontal.recipe.install"]({ kitRef: "north/deploy-check", skillMd: skill("A") });
    const first = read(kits, file);

    await expect(
      rpcs["prefrontal.recipe.install"]({ kitRef: "south/deploy-check", skillMd: skill("B") }),
    ).rejects.toThrow(/another skill named "deploy-check"/);
    expect(read(kits, file)).toBe(first);
  });

  it("are one when they say the same, and a new version from the same place replaces the old one", async () => {
    const rpcs = calls();
    const install = (kitRef: string, step: string) =>
      rpcs["prefrontal.recipe.install"]({ kitRef, skillMd: skill(step) });
    await install("north/deploy-check", "A");
    await expect(install("south/deploy-check", "A")).resolves.toMatchObject({ ok: true });
    await expect(install("north/deploy-check", "B")).resolves.toMatchObject({ ok: true });
    expect(read(kits, file)).toContain("### 1. B");
  });

  it("do not replace each other when they arrive at the same moment", async () => {
    const rpcs = calls();
    const done = await Promise.allSettled(
      ["north", "south"].map((from) =>
        rpcs["prefrontal.recipe.install"]({ kitRef: `${from}/deploy-check`, skillMd: skill(from) }),
      ),
    );
    expect(done.map((d) => d.status)).toEqual(["fulfilled", "rejected"]);
    expect(read(kits, file)).toContain("### 1. north");
  });

  it.each([
    ["the next version", "B"],
    ["the same version", "A"],
  ])("are one when the older import does not say where it is from: %s says it", async (_, step) => {
    const rpcs = calls();
    const install = (kitRef: string, text: string) =>
      rpcs["prefrontal.recipe.install"]({ kitRef, skillMd: skill(text) });
    // Imports had no `source:` line at first.
    put(kits, file, buildBridgedKitMd(skillMdToRecipeSpec(skill("A"))));

    await expect(install("north/deploy-check", step)).resolves.toMatchObject({ ok: true });
    expect(read(kits, file)).toContain(`### 1. ${step}`);
    await expect(install("south/deploy-check", "C")).rejects.toThrow(/another skill named/);
    await expect(install("north/deploy-check", "C")).resolves.toMatchObject({ ok: true });
  });
});

describe("writing a recipe", () => {
  const spec = (step: string, over = {}) => ({
    slug: "berth-plan",
    title: "Berth plan",
    summary: "Plan the berths",
    tags: ["berth"],
    steps: [{ title: step, body: "Do it." }],
    ...over,
  });

  it("leaves a hand-written recipe alone that shows the author line of a written one", async () => {
    const text = recipe(
      "berth-plan",
      "Read the tide",
      "",
      "A recipe written here says:\n\nauthoredBy: jarvis-1",
    );
    put(own, "berth-plan/recipe.md", text);
    await expect(
      calls()["prefrontal.recipe.author"](spec("Moor", { overwrite: true })),
    ).rejects.toThrow(/curated/);
    expect(read(own, "berth-plan/recipe.md")).toBe(text);
  });

  it("does not put a new recipe in front of a hand-written one in a category folder", async () => {
    put(own, "harbor/berth-plan.md", recipe("berth-plan", "Read the tide"));
    await expect(
      calls()["prefrontal.recipe.author"](spec("Moor", { overwrite: true })),
    ).rejects.toThrow(/curated/);
    expect(fs.readdirSync(own)).toEqual(["harbor"]);
  });

  it("gives a free name to one of two calls at the same moment", async () => {
    const rpcs = calls();
    const done = await Promise.allSettled([
      rpcs["prefrontal.recipe.author"](spec("First")),
      rpcs["prefrontal.recipe.author"](spec("Second")),
    ]);
    expect(done.map((d) => d.status)).toEqual(["fulfilled", "rejected"]);
    expect(read(own, "berth-plan/recipe.md")).toContain("### 1. First");
  });
});

describe("a written step whose text begins with a word the runner knows", () => {
  const KEY = "agent:main:main";
  beforeEach(() => {
    // The runner looks at the plan every three seconds.
    const wait = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
      wait(run, ms === 3_000 ? 10 : ms)) as typeof setTimeout);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Writes a recipe with this first step, runs it, and says what each worker was given. */
  async function writeAndRun(first: { body: string; tools?: string[]; doneWhen?: string }) {
    await calls()["prefrontal.recipe.author"]({
      slug: "berth-plan",
      title: "Berth plan",
      summary: "Plan the berths",
      tags: ["berth"],
      steps: [
        { title: "Look", ...first },
        { title: "Moor", body: "Bring the ship in." },
      ],
    });
    return await run("globalcaos/berth-plan");
  }

  async function run(kitRef: string) {
    const planStore = new PlanStore({ rootDir: path.join(dir, "plans") });
    const workers: Array<{ step: number; model?: string; task: string }> = [];
    const result = await runRecipe({
      kitRef,
      sessionKey: KEY,
      intent: "plan",
      planStore,
      ownRecipesDir: own,
      recipeInstallSandbox: kits,
      _spawnStep: async (task, label, limits) => {
        const stepIndex = Number(label.split("-").at(-1));
        workers.push({ step: stepIndex + 1, model: limits?.model, task });
        await planStore.step({ sessionKey: KEY, stepIndex, status: "done", note: "done" });
        return { ok: true, runId: "worker" };
      },
    });
    return { result, workers };
  }

  it.each([
    ["Return", ":\n- every free berth\n- the crane beside it"],
    ["When", ": a berth is free, note its number."],
    ["Model", ": the plan of last week shows the form."],
    ["Uses", ": binoculars"],
  ])("is text for its worker: %s", async (word, rest) => {
    for (const notes of [{}, { tools: ["read"], doneWhen: "every berth has a number" }]) {
      const { result, workers } = await writeAndRun({ body: `${word}${rest}`, ...notes });
      expect(result).toMatchObject({ ok: true, results: [{ title: "Look" }, { title: "Moor" }] });
      expect(workers).toMatchObject([
        { step: 1, model: undefined },
        { step: 2, model: undefined },
      ]);
      expect(workers[0].task.replaceAll("**", "")).toContain(`${word}${rest}`);
      fs.rmSync(own, { recursive: true });
    }
  });

  it("is text for its worker in an imported skill too", async () => {
    await calls()["prefrontal.recipe.install"]({
      kitRef: "north/berth-plan",
      skillMd: `---
name: berth-plan
description: Plan the berths
---
### 1. Look
When: any ship that is not expected, above all at night.

### 2. Moor
Bring the ship in.
`,
    });
    const { result, workers } = await run("bridged-skills/berth-plan");
    expect(result).toMatchObject({ ok: true });
    expect(workers).toMatchObject([{ step: 1 }, { step: 2 }]);
    expect(workers[0].task.replaceAll("**", "")).toContain("When: any ship that is not expected");
  });

  it("has a directive where it is written as in the documents", async () => {
    const { workers } = await writeAndRun({ body: "model: small\nReturn:\n- every free berth" });
    expect(workers).toMatchObject([{ step: 1, model: "small" }, { step: 2 }]);
    fs.rmSync(own, { recursive: true });
    expect((await writeAndRun({ body: "return:\n\nLook." })).workers).toMatchObject([{ step: 1 }]);
  });
});

describe("composing a recipe", () => {
  const compose = async (query: string) => {
    const res = await calls()["prefrontal.recipe.compose"]({
      sessionKey: "agent:main:main",
      query,
    });
    expect(res.ok).toBe(true);
    return String(res.slug);
  };

  it.each([
    [
      "long questions that differ at the end",
      "review the pull request tests and the rollout safeguards for the checkout service",
      "review the pull request tests and the rollout safeguards for the billing service",
    ],
    ["questions without a Latin letter", "机器学习", "数据分析"],
    ["questions that differ in a sign", "deploy the c service", "deploy the c++ service"],
  ])("keeps the recipes of two %s apart", async (_what, one, other) => {
    const slugs = [await compose(one), await compose(other)];
    expect(new Set(slugs).size).toBe(2);
    expect(read(own, `${slugs[0]}/recipe.md`)).toContain(one);
    for (const slug of slugs) {
      expect(slug).toMatch(/^[a-z0-9][a-z0-9-]{1,63}$/);
    }
    // The same question again renews its own recipe.
    expect(await compose(one)).toBe(slugs[0]);
    expect(fs.readdirSync(own)).toHaveLength(2);
  });

  it("names the recipe of a short plain question after it", async () => {
    expect(await compose("Deploy  the service")).toBe("composed-deploy-the-service");
  });

  /** Composes the question and puts the recipe where it stood when names had no hash. */
  const composeWithOldName = async (query: string, oldName: string) => {
    const slug = await compose(query);
    const text = read(own, `${slug}/recipe.md`).replaceAll(slug, oldName);
    fs.rmSync(path.join(own, slug), { recursive: true });
    put(own, `${oldName}/recipe.md`, text);
    return text;
  };

  it.each([
    ["¿How do I deploy the harbor service?", "composed-how-do-i-deploy-the-harbor-service"],
    [
      'Review the pull request "tests" and the rollout safeguards for the checkout service, then say which of them is missing and who has to write it',
      "composed-review-the-pull-request-tests-and-the-rollout-safeguard",
    ],
    ["机器学习", "composed"],
  ])("renews the one that has an older name: %s", async (query, oldName) => {
    await composeWithOldName(query, oldName);
    expect(await compose(`${query} `)).toBe(oldName);
    expect(fs.readdirSync(own)).toEqual([oldName]);
  });

  it.each([
    ["a sign", "deploy the c service", "deploy the c++ service", "composed-deploy-the-c-service"],
    [
      "its end",
      "review the pull request tests and the rollout safeguards of the web shop, the app and the back office for the checkout service",
      "review the pull request tests and the rollout safeguards of the web shop, the app and the back office for the billing service",
      "composed-review-the-pull-request-tests-and-the-rollout-safeguard",
    ],
  ])("leaves an older name to a question that differs in %s", async (_, one, other, oldName) => {
    const text = await composeWithOldName(one, oldName);
    expect(await compose(other)).not.toBe(oldName);
    expect(read(own, `${oldName}/recipe.md`)).toBe(text);
  });
});

describe("a search that lists one recipe twice", () => {
  it.each([
    [["1.9.0", "1.10.0"], "1.10.0"],
    [["10.0.0", "2.0.0"], "10.0.0"],
    [["v1.0.0", "2.0.0"], "2.0.0"],
    [["build-9", "build-10"], "build-10"],
    [[undefined, "0.1.0"], "0.1.0"],
  ])("keeps the newest of %j", async (tags, newest) => {
    const rpcs = calls({
      fetchJsonImpl: async () =>
        tags.map((releaseTag) => ({ kitRef: "acme/berth-plan", releaseTag })),
    });
    const res = await rpcs["prefrontal.recipe.search"]({ query: "berth" });
    expect(res.results.map((r) => r.releaseTag)).toEqual([newest]);
  });
});
