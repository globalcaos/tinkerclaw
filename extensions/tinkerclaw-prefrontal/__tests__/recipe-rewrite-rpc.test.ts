/**
 * The two calls that let a model change a recipe, on real files: the one thing the model may change lands in the file,
 * and everything else keeps its bytes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanStore } from "../plan-store.js";
import { createRecipeRpcs } from "../recipe-rpcs.js";
import {
  parseAllowToolsDirective,
  parseKitStepsAndParallelism,
  parseMaxToolCallsDirective,
  parseUsesDirective,
} from "../recipe-runner.js";
import { RecipeStore } from "../recipe-store.js";

const model = vi.hoisted(() => ({
  tasks: [] as string[],
  reply: (_task: string): string | Promise<string> => "",
}));
vi.mock("../../../src/gateway/call.js", () => ({
  callGateway: async (call: { method: string; params: Record<string, string> }) => {
    if (call.method === "fork.subagents.spawn") {
      const n = model.tasks.push(call.params.task);
      return { ok: true, childSessionKey: `agent:main:subagent:${n - 1}`, runId: `run-${n}` };
    }
    if (call.method === "chat.history") {
      const task = model.tasks[Number(call.params.sessionKey.split(":").at(-1))];
      return { messages: [{ role: "assistant", content: await model.reply(task) }] };
    }
    return { ok: true, status: "ok" };
  },
}));

const RECIPE = `---
schema: "kit/1.0"
slug: "release-notes"
title: "Release notes"
summary: "Write the notes of a release"
version: "1.4.2"
owner: "globalcaos"
category: "writing"
tags: ["release notes"]
authoredBy: "jarvis-on-the-fly"
parallelism:
  groups:
    - [0]
    - [1, 2]
    - [3]
params:
  product: { type: "string", required: true, description: "The product" }
---

# Release notes

> Write the notes of a release

## Goal

Readers of {{product}} know what changed.

## Steps

### 1. Collect the changes

out: {"type":"object","properties":{"changes":{"type":"array"}}}
allow-tools: Read
max-tool-calls: 1

**Tools:** read
**Done when:** every change since the last release is listed,
with its author.

List the changes of {{product}}.

#### What counts

A change a user can notice.

### 2. Check the links

uses: link-check

**Done when:** no link is broken

### 3. Write the text

when: steps.1.out.changes
in: [{"name":"changes","from":"steps.1.out.changes"}]

Write one line for each of {{steps.1.out.changes}}.

### 4. Publish a draft

Put the text where the reviewers read it.

**Done when:** the reviewers have the link

## Constraints

- No promise about dates.
`;

let dir: string;
let file: string;
let plans: PlanStore;
let rpcs: ReturnType<typeof createRecipeRpcs>;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-rewrite-"));
  file = path.join(dir, "recipes", "release-notes", "recipe.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, RECIPE);
  plans = new PlanStore({ rootDir: path.join(dir, "plans") });
  rpcs = createRecipeRpcs({
    store: new RecipeStore({ rootDir: path.join(dir, "kits") }),
    baseUrl: "http://127.0.0.1:0",
    apiKey: null,
    recipeInstallSandbox: path.join(dir, "kits"),
    ownRecipesDir: path.join(dir, "recipes"),
    planStore: plans,
    engramBaseDir: path.join(dir, "engram"),
  });
  model.tasks.length = 0;
  vi.stubEnv("RECIPE_AUTOAPPLY_ENABLED", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const TITLES = [
  "Collect the changes",
  "Check the links",
  "Write the text",
  "Publish a draft",
] as const;

/** Ten runs: the first step timed out in eight of them, the other two went through. */
async function failingRuns(titles: readonly string[]) {
  for (let i = 0; i < 10; i++) {
    const sessionKey = `agent:main:${titles[0]}:${i}`;
    await plans.set({
      sessionKey,
      runId: `run-${i}`,
      intent: "notes",
      kitRef: "release-notes",
      steps: titles.map((title) => ({ title })),
    });
    if (i < 8) {
      const error = { kind: "timeout", message: "too slow", recoverable: true };
      await plans.step({ sessionKey, stepIndex: 0, status: "error", error });
    } else {
      for (const stepIndex of titles.keys()) {
        await plans.step({ sessionKey, stepIndex, status: "done" });
      }
    }
    await plans.close({ sessionKey, status: i < 8 ? "aborted" : "done" });
  }
}

const stepBody = (n: number) =>
  parseKitStepsAndParallelism(fs.readFileSync(file, "utf-8")).steps[n - 1].body;

describe("prefrontal.recipe.optimize", () => {
  const optimize = () => rpcs["prefrontal.recipe.optimize"]({ kitRef: "release-notes" });

  beforeEach(() => {
    model.reply = () => "Read the log first, then list the changes of {{product}} in one go.";
  });

  it("sharpens a step and keeps its tool limits", async () => {
    await failingRuns(TITLES);
    expect(await optimize()).toMatchObject({ applied: [{ applied: true, reason: "applied" }] });
    expect(stepBody(1)).toContain("Read the log first");
    expect(parseAllowToolsDirective(stepBody(1).split("\n").slice(1).join("\n"))).toEqual(["Read"]);
    expect(parseMaxToolCallsDirective(stepBody(1).split("\n").slice(1).join("\n"))).toBe("1");
  });

  it("sharpens a step and leaves the sub-recipe of another step in place", async () => {
    await failingRuns(TITLES);
    expect(await optimize()).toMatchObject({ applied: [{ applied: true }] });
    expect(parseUsesDirective(stepBody(2))).toBe("globalcaos/link-check");
  });

  it("changes the words of that step and the version, and no other byte", async () => {
    await failingRuns(TITLES);
    expect(await optimize()).toMatchObject({ applied: [{ applied: true }] });
    expect(fs.readFileSync(file, "utf-8")).toBe(
      RECIPE.replace('version: "1.4.2"', 'version: "1.4.3"').replace(
        /List the changes[^]*can notice\./,
        "Read the log first, then list the changes of {{product}} in one go.",
      ),
    );
  });

  it("sharpens a recipe that was saved with Windows line ends", async () => {
    fs.writeFileSync(file, RECIPE.replaceAll("\n", "\r\n"));
    await failingRuns(TITLES);
    expect(await optimize()).toMatchObject({ applied: [{ applied: true }] });
    expect(stepBody(1)).toContain("Read the log first");
    expect(stepBody(4)).toContain("Put the text where the reviewers read it.");
  });

  it("shows the model the words of the step alone", async () => {
    await failingRuns(TITLES);
    await optimize();
    const shown = model.tasks[0].split("--- BEGIN STEP BODY ---\n")[1];
    expect(shown.split("\n--- END STEP BODY ---")[0]).toBe(
      "List the changes of {{product}}.\n\n#### What counts\n\nA change a user can notice.",
    );
  });

  it("learns nothing about today's steps from runs of an older recipe", async () => {
    await failingRuns(["Ask for the release", ...TITLES]);
    expect(await optimize()).toMatchObject({ proposed: [], applied: [] });
    expect(fs.readFileSync(file, "utf-8")).toBe(RECIPE);
  });
});

describe("prefrontal.recipe.applyProposal", () => {
  const apply = (op: string) =>
    rpcs["prefrontal.recipe.applyProposal"]({
      recipeId: "release-notes",
      op,
      intent: "add a guard",
      rationale: "fails too often",
    });
  const GUARD = { title: "Check the log", body: "Stop when the log has no entry." };

  it("keeps every step when the model answers with the new step alone", async () => {
    model.reply = () =>
      JSON.stringify({
        slug: "release-notes",
        title: "Release notes",
        summary: "Write the notes",
        tags: ["release notes"],
        steps: [GUARD],
      });
    expect(await apply("add_step")).toMatchObject({ applied: false, reason: "rewrite-invalid" });
    expect(fs.readFileSync(file, "utf-8")).toBe(RECIPE);
  });

  it("adds a step in front of another one and moves the numbers that point past it", async () => {
    model.reply = () =>
      JSON.stringify({ before: 1, ...GUARD, tools: ["read"], doneWhen: "it has" });
    expect(await apply("add_step")).toMatchObject({ applied: true, reason: "applied" });
    expect(fs.readFileSync(file, "utf-8")).toBe(
      RECIPE.replace('version: "1.4.2"', 'version: "1.4.3"')
        .replace(
          "    - [0]\n    - [1, 2]\n    - [3]\n",
          "    - [0]\n    - [1]\n    - [2, 3]\n    - [4]\n",
        )
        .replaceAll("steps.1.out", "steps.2.out")
        .replace("### 4. Pub", "### 5. Pub")
        .replace("### 3. Wri", "### 4. Wri")
        .replace("### 2. Che", "### 3. Che")
        .replace(
          "### 1. Col",
          "### 1. Check the log\n\n**Tools:** read\n**Done when:** it has\n\nStop when the log has no entry.\n\n### 2. Col",
        ),
    );
  });

  it("adds a last step in front of the sections that follow the steps", async () => {
    model.reply = () => `Here it is:\n\`\`\`json\n${JSON.stringify(GUARD)}\n\`\`\``;
    expect(await apply("add_step")).toMatchObject({ applied: true });
    expect(fs.readFileSync(file, "utf-8")).toBe(
      RECIPE.replace('version: "1.4.2"', 'version: "1.4.3"')
        .replace("    - [3]\n", "    - [3]\n    - [4]\n")
        .replace(
          "## Constraints",
          "### 5. Check the log\n\nStop when the log has no entry.\n\n## Constraints",
        ),
    );
  });

  it("tightens the criterion of one step and no other byte", async () => {
    model.reply = () =>
      JSON.stringify({ step: 1, doneWhen: "every change has a link\nand an author" });
    expect(await apply("tighten_criteria")).toMatchObject({ applied: true });
    expect(fs.readFileSync(file, "utf-8")).toBe(
      RECIPE.replace('version: "1.4.2"', 'version: "1.4.3"').replace(
        "every change since the last release is listed,\nwith its author.",
        "every change has a link and an author",
      ),
    );
  });

  it("keeps both changes when two proposals for one recipe come at the same moment", async () => {
    model.reply = (task) =>
      JSON.stringify(task.includes("add_step") ? GUARD : { step: 3, doneWhen: "one line each" });
    const results = await Promise.all([apply("tighten_criteria"), apply("add_step")]);
    expect(results).toMatchObject([{ applied: true }, { applied: true }]);
    const text = fs.readFileSync(file, "utf-8");
    expect(text).toContain("**Done when:** one line each");
    expect(text).toContain("### 5. Check the log");
  });

  it("does not write over a change someone made while the model was at work", async () => {
    const edited = RECIPE.replace("No promise about dates.", "No promise about dates or prices.");
    model.reply = () => {
      fs.writeFileSync(file, edited);
      return JSON.stringify(GUARD);
    };
    expect(await apply("add_step")).toMatchObject({ applied: false, reason: "author-rejected" });
    expect(fs.readFileSync(file, "utf-8")).toBe(edited);
  });
});
