import { describe, expect, it } from "vitest";
import { validateRecipeSpec } from "../recipe-author.js";
import { collectRecipeTargets, readFirstCandidate } from "../recipe-locate.js";
import {
  isDynamicUsesRef,
  parseKitStepsAndParallelism,
  parseParamsFromText,
  parseUsesDirective,
  validateParams,
} from "../recipe-runner.js";
import { stripStepIoDirectives, type JsonSchema } from "../recipe-types.js";
import { json, recipeBench, SHIPPED, type Say } from "./recipe.test-harness.js";

/** The shipped recipes, each with its text. */
async function shippedRecipes(): Promise<Array<{ slug: string; text: string }>> {
  const targets = await collectRecipeTargets(new URL("../recipes", import.meta.url).pathname);
  return Promise.all(
    targets.map(async (target) => ({
      slug: target.slug,
      text: (await readFirstCandidate(target))?.text ?? "",
    })),
  );
}

it("declares the parameters of a shipped recipe in a way that the runner checks", async () => {
  const wrong: string[] = [];
  let declared = 0;
  for (const { slug, text } of await shippedRecipes()) {
    const params = parseParamsFromText(text);
    if (!params) {
      continue;
    }
    declared++;
    const { errors } = validateRecipeSpec({
      slug: "sample",
      title: "Sample",
      summary: "sample",
      tags: ["sample"],
      steps: [{ title: "One", body: "work" }],
      params,
    });
    wrong.push(...errors.map((error) => `${slug}: ${error}`));
  }
  expect(declared).toBeGreaterThan(10);
  expect(wrong).toEqual([]);
});

it("holds every step exactly once in the schedule of a shipped recipe", async () => {
  const wrong: string[] = [];
  let scheduled = 0;
  for (const { slug, text } of await shippedRecipes()) {
    const { steps, parallelism } = parseKitStepsAndParallelism(text);
    if (steps.length === 0 || !parallelism) {
      continue;
    }
    scheduled++;
    const held = parallelism.groups.flat().toSorted((a, b) => a - b);
    if (held.join(",") !== steps.map((_, position) => position).join(",")) {
      wrong.push(`${slug}: ${steps.length} steps, schedule ${held.join(",")}`);
    }
  }
  expect(scheduled).toBeGreaterThan(20);
  expect(wrong).toEqual([]);
});

describe("a shipped recipe that runs others", () => {
  const bench = recipeBench();

  /** A value that fits a simple schema. */
  const fitting = (schema: JsonSchema): unknown => {
    const { type, items, properties } = schema as { type?: string } & Record<
      "items" | "properties",
      JsonSchema | undefined
    >;
    if (Array.isArray(schema.enum)) {
      return schema.enum[0];
    }
    switch (type) {
      case "object":
        return Object.fromEntries(
          Object.entries(properties ?? {}).map(([name, sub]) => [name, fitting(sub as JsonSchema)]),
        );
      case "array":
        return [fitting(items ?? {})];
      case "boolean":
        return true;
      case "integer":
      case "number":
        return 1;
      default:
        return "some text";
    }
  };
  /** A worker that has done its work, and gives what its task asks for. */
  const good: Say = (label, task) => {
    const asked = /validates against this JSON-Schema[^\n]*\n```json\n([\s\S]*?)\n```/.exec(
      task,
    )?.[1];
    return asked ? json(fitting(JSON.parse(asked) as JsonSchema)) : `done by ${label}`;
  };

  it("comes to its end with the values it declares, and leaves no place open in a task", async () => {
    const wrong: string[] = [];
    const ran: string[] = [];
    for (const { slug, text } of await shippedRecipes()) {
      const others = parseKitStepsAndParallelism(text).steps.map((step) =>
        parseUsesDirective(stripStepIoDirectives(step.body)),
      );
      if (!others.some((ref) => ref && !isDynamicUsesRef(ref))) {
        continue;
      }
      ran.push(slug);
      bench.tasks.length = 0;
      const result = await bench.run(good, {
        kitRef: `globalcaos/${slug}`,
        ownRecipesDir: SHIPPED,
        parameters: validateParams(parseParamsFromText(text), {}).values,
      });
      const open = bench.tasks.flatMap((task) => task.match(/\{\{[^}]+\}\}/g) ?? []);
      wrong.push(...[result.errorMessage ?? [], open].flat().map((what) => `${slug}: ${what}`));
    }
    expect(ran.length).toBeGreaterThan(3);
    expect(wrong).toEqual([]);
  });

  it.each([
    ["implementation-plan", "globalcaos/implementation-plan:step-2"],
    ["refactor", "globalcaos/refactor:step-2"],
  ])("gives the work of its own step in %s to a worker", async (slug, worker) => {
    await bench.run(good, { kitRef: `globalcaos/${slug}`, ownRecipesDir: SHIPPED });
    expect(bench.spawned).toContain(worker);
  });
});
