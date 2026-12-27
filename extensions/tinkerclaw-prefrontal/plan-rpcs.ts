import Ajv from "ajv";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import {
  PrefrontalKitRunParamsSchema,
  PrefrontalPlanSetParamsSchema,
  PrefrontalPlanStepParamsSchema,
  PrefrontalPlanGetParamsSchema,
  PrefrontalPlanCloseParamsSchema,
  type PrefrontalPlanSetParams,
  type PrefrontalPlanStepParams,
  type PrefrontalPlanGetParams,
  type PrefrontalPlanCloseParams,
} from "openclaw/plugin-sdk/fork-prefrontal-schema";
import { PlanStore } from "./plan-store.js";
import { loadRecipeText, parseKitStepsAndParallelism } from "./recipe-runner.js";
import { splitFrontmatter } from "./recipe-text.js";
import { fullSessionKey } from "./session-key.js";

// ajv-formats is not a project dependency; the input param schemas (set/step/get/close)
// do not use date-time format (that only appears on the output Plan type), so no addFormats needed.
const ajv = new Ajv({ allErrors: true });

const vSet = ajv.compile(PrefrontalPlanSetParamsSchema);
const vStep = ajv.compile(PrefrontalPlanStepParamsSchema);
const vGet = ajv.compile(PrefrontalPlanGetParamsSchema);
const vClose = ajv.compile(PrefrontalPlanCloseParamsSchema);
// FORK 2026-12-22: the plan schema leaves kitRef open; one that names a file to read must have the shape
// prefrontal.recipe.run asks for.
const vKitRef = ajv.compile(PrefrontalKitRunParamsSchema.properties.kitRef);

type Validator = ReturnType<typeof ajv.compile>;

function validateOrThrow<T>(validator: Validator, params: unknown, name: string): T {
  if (!validator(params)) {
    const msg = (validator.errors ?? [])
      .map((e) => `${e.instancePath || "(root)"} ${e.message}`)
      .join("; ");
    throw new Error(`${name}: invalid params: ${msg}`);
  }
  return params as T;
}

export interface PlanRpcsDeps {
  store: PlanStore;
  ownRecipesDir?: string;
  recipeInstallSandbox?: string;
  config?: OpenClawConfig;
}

export function createPlanRpcs(deps: PlanRpcsDeps) {
  const withFullKey = <T extends { sessionKey: string }>(params: T): T => ({
    ...params,
    sessionKey: fullSessionKey(params.sessionKey, deps.config),
  });
  return {
    "prefrontal.plan.set": async (raw: unknown) => {
      // Pre-validate kitRef-only shape: allow empty steps[] when kitRef is provided.
      // Do this BEFORE running the schema validator (which requires minItems:1).
      const rawObj = raw as any; // oxlint-disable-line typescript-eslint/no-explicit-any
      if (
        rawObj &&
        typeof rawObj === "object" &&
        rawObj.kitRef &&
        Array.isArray(rawObj.steps) &&
        rawObj.steps.length === 0
      ) {
        const kitRef = validateOrThrow<string>(
          vKitRef,
          rawObj.kitRef,
          "prefrontal.plan.set: kitRef",
        );
        const seeded = await readStepsFromRecipe(kitRef, deps);
        if (seeded.length === 0) {
          throw new Error(`prefrontal.plan.set: kit ${kitRef} has no parsable steps in body`);
        }
        rawObj.steps = seeded;
      }
      const p = withFullKey(
        validateOrThrow<PrefrontalPlanSetParams>(vSet, raw, "prefrontal.plan.set"),
      );
      const plan = await deps.store.set({
        sessionKey: p.sessionKey,
        intent: p.intent,
        runId: p.runId ?? cryptoRandomId(),
        recipe: p.recipe,
        kitRef: p.kitRef,
        steps: p.steps,
      });
      return { planId: plan.runId, path: deps.store.filePathPublic(p.sessionKey) };
    },
    "prefrontal.plan.step": async (raw: unknown) => {
      const p = withFullKey(
        validateOrThrow<PrefrontalPlanStepParams>(vStep, raw, "prefrontal.plan.step"),
      );
      await deps.store.step(p);
      return { ok: true } as const;
    },
    "prefrontal.plan.get": async (raw: unknown) => {
      const p = withFullKey(
        validateOrThrow<PrefrontalPlanGetParams>(vGet, raw, "prefrontal.plan.get"),
      );
      const plan = await deps.store.get(p.sessionKey);
      return { plan };
    },
    "prefrontal.plan.close": async (raw: unknown) => {
      const p = withFullKey(
        validateOrThrow<PrefrontalPlanCloseParams>(vClose, raw, "prefrontal.plan.close"),
      );
      return await deps.store.close(p);
    },
  };
}

function cryptoRandomId(): string {
  return `run-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
}

/** The step titles of a recipe, found and parsed the way prefrontal.recipe.run does it. */
async function readStepsFromRecipe(
  kitRef: string,
  deps: PlanRpcsDeps,
): Promise<Array<{ title: string }>> {
  const text = await loadRecipeText(
    kitRef,
    deps.ownRecipesDir ?? "",
    deps.recipeInstallSandbox ?? "",
  );
  const { steps } = parseKitStepsAndParallelism(text);
  if (steps.length > 0) {
    return steps.map(({ title }) => ({ title }));
  }
  // Without step headings a plain numbered list is the steps; beside them it is part of a step's text.
  const { body } = splitFrontmatter(text);
  return Array.from(body.matchAll(/^[ \t]*\d+\.[ \t]+(\S.*)$/gm), (m) => ({ title: m[1].trim() }));
}
