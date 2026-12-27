import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { createPlanRpcs } from "./plan-rpcs.js";
import { PlanStore } from "./plan-store.js";

describe("plan-rpcs", () => {
  let dir: string;
  let store: PlanStore;
  let emitted: Array<{ event: string; payload: unknown }>;
  let rpcs: ReturnType<typeof createPlanRpcs>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-plan-rpc-"));
    emitted = [];
    store = new PlanStore({
      rootDir: dir,
      onMutation: (sessionKey, plan) => {
        emitted.push({ event: "prefrontal-plan-state", payload: { sessionKey, plan } });
      },
    });
    rpcs = createPlanRpcs({ store });
    // a recipe installed in the home folder of whoever runs this would be found first
    vi.stubEnv("OPENCLAW_HOME", path.join(dir, "no-overlay"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("finds, marks and closes the plan of a tab by the tab's own key", async () => {
    // the page sends the key of its tab, the gateway gives the turn the full key
    const TAB = "tinker:mxyy2nmz";
    const TURN = `agent:main:${TAB}`;
    await store.set({ sessionKey: TURN, intent: "i", runId: "r1", steps: [{ title: "One" }] });
    await rpcs["prefrontal.plan.step"]({ sessionKey: TAB, stepIndex: 0, status: "in_progress" });
    const { plan } = await rpcs["prefrontal.plan.get"]({ sessionKey: TAB });
    expect(plan?.steps[0].status).toBe("in_progress");
    await rpcs["prefrontal.plan.close"]({ sessionKey: TAB, status: "aborted" });
    expect(await store.get(TURN)).toBeNull();
  });

  it("prefrontal.plan.set creates the plan and emits a WS event", async () => {
    const res = await rpcs["prefrontal.plan.set"]({
      sessionKey: "agent:main:main",
      intent: "Add foo",
      runId: "r1",
      steps: [{ title: "A" }, { title: "B" }],
    });
    expect(res.path).toContain("agent__main__main.md");
    expect(emitted).toHaveLength(1);
    expect(emitted[0].event).toBe("prefrontal-plan-state");
  });

  it("prefrontal.plan.set rejects invalid params via schema", async () => {
    await expect(
      rpcs["prefrontal.plan.set"]({ sessionKey: "", intent: "x", runId: "r", steps: [] } as never),
    ).rejects.toThrow(/sessionKey|steps/);
  });

  it("plan.set with kitRef seeds steps from the kit body", async () => {
    const ownKits = fs.mkdtempSync(path.join(os.tmpdir(), "kits-"));
    fs.mkdirSync(path.join(ownKits, "feature"), { recursive: true });
    fs.writeFileSync(
      path.join(ownKits, "feature", "kit.md"),
      "---\nschema: kit/1.0\nslug: feature\n---\n## Steps\n\n1. Explore\n2. Design\n3. Implement\n",
      "utf-8",
    );

    // Build fresh store + rpcs scoped to this test's temp dir
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "pf-plan-kr-"));
    const store2 = new PlanStore({ rootDir: dir2 });
    const rpcs2 = createPlanRpcs({ store: store2, ownRecipesDir: ownKits });

    const res = await rpcs2["prefrontal.plan.set"]({
      sessionKey: "agent:main:main",
      intent: "Build foo",
      runId: "r1",
      kitRef: "globalcaos/feature",
      steps: [],
    });
    expect(res.path).toContain("agent__main__main.md");
    const plan = await store2.get("agent:main:main");
    expect(plan!.steps.map((s) => s.title)).toEqual(["Explore", "Design", "Implement"]);
    expect(plan!.kitRef).toBe("globalcaos/feature");

    fs.rmSync(ownKits, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  describe("plan.set seeded from a recipe", () => {
    const seed = async (kitRef: unknown) => {
      const seeded = createPlanRpcs({ store, ownRecipesDir: dir });
      await seeded["prefrontal.plan.set"]({
        sessionKey: "agent:main:main",
        intent: "x",
        runId: "r",
        kitRef,
        steps: [],
      });
      return (await store.get("agent:main:main"))!.steps.map((s) => s.title);
    };
    const recipe = (file: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), `---\nslug: demo\n---\n${body}`);
    };

    it("takes the numbered headings only, not the lists inside a step", async () => {
      recipe(
        "demo/kit.md",
        "### 1. Prepare\n1. open the file\n2. read it\n\n### 2. Write\n1. save\n",
      );
      expect(await seed("globalcaos/demo")).toEqual(["Prepare", "Write"]);
    });

    it("finds a recipe in every layout the library has", async () => {
      recipe("coding/demo.md", "### 1. Explore\nbody\n");
      expect(await seed("globalcaos/demo")).toEqual(["Explore"]);
    });

    it("says what is wrong with a kitRef it cannot use", async () => {
      for (const ref of ["demo", "owner/", "../../etc", "a/b/c"]) {
        await expect(seed(ref)).rejects.toThrow(/kitRef: .*must match pattern/);
      }
      await expect(seed(7)).rejects.toThrow(/kitRef: .*must be string/);
      await expect(seed("globalcaos/missing")).rejects.toThrow(/globalcaos\/missing not found/);
    });
  });

  const planFrom = async (kitRef: unknown, ownRecipesDir: string) => {
    const fromRecipe = createPlanRpcs({ store, ownRecipesDir });
    await fromRecipe["prefrontal.plan.set"]({
      sessionKey: "agent:main:main",
      intent: "i",
      runId: "r1",
      kitRef,
      steps: [],
    });
    return (await store.get("agent:main:main"))?.steps.map((step) => step.title);
  };

  it.each([
    ["recipes/verification-gate/recipe.md", "recipes", "verification-gate"],
    ["recipes/write-clawhub-readme/recipe.md", "recipes", "write-clawhub-readme"],
    // in a category folder
    ["recipes/coding/feature.md", "recipes", "feature"],
    // the last step holds a numbered list
    ["recipes/analysis/dependency-analysis.md", "recipes", "dependency-analysis"],
    ["kits/dependency-analysis/kit.md", "kits", "dependency-analysis"],
  ])(
    "plan.set with kitRef takes the step headings of the shipped %s",
    async (file, library, slug) => {
      const shipped = path.dirname(fileURLToPath(import.meta.url));
      const headings = fs
        .readFileSync(path.join(shipped, file), "utf-8")
        .split("\n")
        .flatMap((line) => /^#+ +\d+\. +(.+)$/.exec(line)?.[1].trim() ?? []);
      expect(headings.length).toBeGreaterThan(1);
      expect(await planFrom(`globalcaos/${slug}`, path.join(shipped, library))).toEqual(headings);
    },
  );

  it.each(["owner/..", "../..", "owner/../recipes", "owner/", "/slug", "owner\\..", 42])(
    "plan.set refuses the kitRef %j before it looks for a file",
    async (kitRef) => {
      const recipes = path.join(dir, "recipes");
      fs.mkdirSync(recipes);
      for (const place of [recipes, dir]) {
        fs.writeFileSync(path.join(place, "kit.md"), "### 1. Read from outside\n");
      }
      await expect(planFrom(kitRef, recipes)).rejects.toThrow(/kitRef: invalid/);
      expect(await store.get("agent:main:main")).toBeNull();
    },
  );

  describe("seeding from a recipe", () => {
    const setFrom = (kitRef: unknown) =>
      createPlanRpcs({ store, ownRecipesDir: path.join(dir, "recipes") })["prefrontal.plan.set"]({
        sessionKey: "agent:main:main",
        intent: "Build foo",
        kitRef,
        steps: [],
      });

    it("reads recipe.md, one step per heading and none from the lists inside a step", async () => {
      const recipe = path.join(dir, "recipes", "feature");
      fs.mkdirSync(recipe, { recursive: true });
      fs.writeFileSync(
        path.join(recipe, "recipe.md"),
        "---\nslug: feature\n---\n\n### 1. Explore\n\n1. Read the code\n2. List the callers\n\n### 2. Build\n\nWrite it.\n",
      );

      await setFrom("globalcaos/feature");
      const plan = await store.get("agent:main:main");
      expect(plan!.steps.map((s) => s.title)).toEqual(["Explore", "Build"]);
    });

    it("makes no step of a number without a text in a recipe without headings", async () => {
      const recipe = path.join(dir, "recipes", "feature");
      fs.mkdirSync(recipe, { recursive: true });
      fs.writeFileSync(path.join(recipe, "recipe.md"), "1. Explore\n2.\n\nA note.\n3. Build\n");

      await setFrom("globalcaos/feature");
      const plan = await store.get("agent:main:main");
      expect(plan!.steps.map((s) => s.title)).toEqual(["Explore", "Build"]);
    });

    it.each(["globalcaos/..", "feature", 7])(
      "refuses kitRef %j before reading any file",
      async (kitRef) => {
        fs.mkdirSync(path.join(dir, "recipes"), { recursive: true });
        fs.writeFileSync(path.join(dir, "kit.md"), "1. A step from outside the recipe folder\n");

        await expect(setFrom(kitRef)).rejects.toThrow(/kitRef: invalid/);
        expect(await store.get("agent:main:main")).toBeNull();
      },
    );
  });
});
