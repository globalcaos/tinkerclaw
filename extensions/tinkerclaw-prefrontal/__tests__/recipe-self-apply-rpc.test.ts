/**
 * The writes behind prefrontal.recipe.author and prefrontal.recipe.optimize, on real files: what may be overwritten,
 * and what an overwrite keeps. The model's answer comes through a fake gateway.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanStore } from "../plan-store.js";
import { createRecipeRpcs } from "../recipe-rpcs.js";
import { RecipeStore } from "../recipe-store.js";

const gateway = vi.hoisted(() => ({ answer: "" }));
vi.mock("../../../src/gateway/call.js", () => ({
  callGateway: async ({ method }: { method: string }) => {
    if (method === "fork.subagents.spawn") {
      return { ok: true, childSessionKey: "agent:main:sub", runId: "sub-1" };
    }
    if (method === "agent.wait") {
      return { status: "ok" };
    }
    if (method === "chat.history") {
      return { messages: [{ role: "assistant", content: gateway.answer }] };
    }
    return { ok: true };
  },
}));

const SPEC = {
  slug: "trip-report",
  title: "Trip report",
  summary: "Write a trip report.",
  tags: ["trip"],
  steps: [{ title: "Write", body: "Write the report." }],
};

let root: string;
let recipes: string;
let plans: PlanStore;
let rpcs: ReturnType<typeof createRecipeRpcs>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-self-apply-"));
  recipes = path.join(root, "recipes");
  plans = new PlanStore({ rootDir: path.join(root, "plans") });
  rpcs = createRecipeRpcs({
    store: new RecipeStore({ rootDir: path.join(root, "kits") }),
    baseUrl: "https://recipes.invalid",
    apiKey: null,
    recipeInstallSandbox: path.join(root, "kits"),
    ownRecipesDir: recipes,
    planStore: plans,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const fileOf = (slug: string) => path.join(recipes, slug, "recipe.md");
function save(slug: string, text: string): void {
  fs.mkdirSync(path.dirname(fileOf(slug)), { recursive: true });
  fs.writeFileSync(fileOf(slug), text);
}

describe("prefrontal.recipe.author with overwrite", () => {
  it("does not replace a curated recipe whose text shows the author field as an example", async () => {
    const curated = `---
slug: "trip-report"
title: "Trip report"
version: "1.4.0"
---

# Trip report

Recipes written by the assistant carry this line:

\`\`\`yaml
authoredBy: "jarvis-on-the-fly"
\`\`\`

### 1. Write

By hand.
`;
    save("trip-report", curated);
    await expect(rpcs["prefrontal.recipe.author"]({ ...SPEC, overwrite: true })).rejects.toThrow(
      /curated/,
    );
    expect(fs.readFileSync(fileOf("trip-report"), "utf-8")).toBe(curated);
  });

  it("keeps the version of the recipe it replaces", async () => {
    await rpcs["prefrontal.recipe.author"](SPEC);
    const first = fs.readFileSync(fileOf("trip-report"), "utf-8");
    expect(first).toContain('version: "1.0.0"');
    save("trip-report", first.replace('version: "1.0.0"', 'version: "1.4.0"'));
    await rpcs["prefrontal.recipe.author"]({ ...SPEC, title: "Longer report", overwrite: true });
    const second = fs.readFileSync(fileOf("trip-report"), "utf-8");
    expect(second).toContain('title: "Longer report"');
    expect(second).toContain('version: "1.4.0"');
  });
});

describe("prefrontal.recipe.optimize with the apply switch on", () => {
  it("changes the failing step's text and the patch version, and nothing else", async () => {
    vi.stubEnv("RECIPE_AUTOAPPLY_ENABLED", "true");
    const text = `---
schema: "kit/1.0"
slug: "trip-report"
title: "Trip report"
summary: "Write a trip report."
version: "2.3.4"
owner: "globalcaos"
category: "writing"
tags: [trip]
authoredBy: "jarvis-on-the-fly"
testedHarnesses: ["OpenClaw"]
---

# Trip report

A word on when to use it.

### 1. Collect

uses: collect-receipts

**Done when:** every receipt is in the folder

### 2. Write

allow-tools: read, write
max-tokens: 3000

**Done when:** the report is saved

Write the report.

## Constraints

- Leave the receipts where they are.
`;
    save("trip-report", text);
    for (let i = 0; i < 4; i++) {
      const sessionKey = `s${i}`;
      await plans.set({
        sessionKey,
        runId: `r${i}`,
        intent: "report",
        kitRef: "trip-report",
        steps: [{ title: "Collect" }, { title: "Write" }],
      });
      await plans.step({ sessionKey, stepIndex: 0, status: "done" });
      await plans.step({ sessionKey, stepIndex: 1, status: "error" });
      await plans.close({ sessionKey, status: "aborted" });
    }

    gateway.answer = "Write the report. Save it after every section.";
    const res = await rpcs["prefrontal.recipe.optimize"]({ kitRef: "trip-report" });
    expect(res.applied).toMatchObject([{ applied: true, reason: "applied" }]);
    expect(fs.readFileSync(fileOf("trip-report"), "utf-8")).toBe(
      text
        .replace('version: "2.3.4"', 'version: "2.3.5"')
        .replace("Write the report.\n\n## C", `${gateway.answer}\n\n## C`),
    );
    expect(fs.readFileSync(res.snapshots[0], "utf-8")).toBe(text);
  });
});
