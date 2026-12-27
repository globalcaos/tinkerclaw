/**
 * prefrontal.recipe.run on the real value store in a temp folder: a value the store or the recipe calls secret shows
 * neither in the trail nor in what the call returns. A dry run is enough, it goes through the same steps and starts
 * nothing.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecipeRpcs } from "../recipe-rpcs.js";
import { RecipeStore } from "../recipe-store.js";
import { createVarStore, SECRET_MASK, type VarStore } from "../recipe-var-store.js";

const { callGateway } = vi.hoisted(() => ({ callGateway: vi.fn() }));
vi.mock("../../../src/gateway/call.js", () => ({
  callGateway: (...args: unknown[]) => callGateway(...args),
}));

const KIT = "globalcaos/sample";
const RAW = "invented-folder-1";

describe("prefrontal.recipe.run with a secret value", () => {
  let home: string;
  let vars: VarStore;
  let trail: Array<{ kind: string; message: string }>;

  const preview = (folder: string) => {
    fs.mkdirSync(path.join(home, "recipes", "sample"), { recursive: true });
    fs.writeFileSync(
      path.join(home, "recipes", "sample", "recipe.md"),
      `---\nslug: "sample"\nparams:\n  folder: ${folder}\n---\n### 1. Step 1\nwrite to {{folder}}.`,
    );
    return createRecipeRpcs({
      store: new RecipeStore({ rootDir: path.join(home, "sandbox") }),
      baseUrl: "https://example.invalid",
      apiKey: null,
      recipeInstallSandbox: path.join(home, "sandbox"),
      ownRecipesDir: path.join(home, "recipes"),
      engramBaseDir: path.join(home, "engram"),
    })["prefrontal.recipe.run"]({ kitRef: KIT, sessionKey: "s", intent: "i", dryRun: true });
  };
  const taskWith = (value: string) => ({
    ok: true,
    dryRunPlan: { groups: [[{ task: expect.stringContaining(`write to ${value}.`) }]] },
  });

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-run-secrets-"));
    vars = createVarStore(home);
    trail = [];
    vi.stubEnv("OPENCLAW_HOME", home);
    callGateway.mockImplementation(async ({ params }: { params: (typeof trail)[number] }) => {
      trail.push(params);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const secrets: Array<[who: string, scope: string, flagged: boolean, declaration: string]> = [
    ["the store keeps secret for all recipes", "global", true, '{ type: "string" }'],
    ["the store keeps secret for this recipe", KIT, true, '{ type: "string" }'],
    ["the recipe declares secret", "global", false, '{ type: "string", secret: true }'],
  ];

  it.each(secrets)("masks in the trail what %s", async (_who, scope, flagged, declaration) => {
    vars.set(scope, "folder", RAW, flagged);
    await preview(declaration);
    expect(trail).toMatchObject([
      { kind: "recipe-params", message: expect.stringContaining(SECRET_MASK) },
    ]);
    expect(JSON.stringify(trail)).not.toContain(RAW);
  });

  it.each(secrets)("masks in the preview what %s", async (_who, scope, flagged, declaration) => {
    vars.set(scope, "folder", RAW, flagged);
    const result = await preview(declaration);
    expect(result).toMatchObject(taskWith(SECRET_MASK));
    expect(JSON.stringify(result)).not.toContain(RAW);
  });

  it("shows any other value", async () => {
    vars.set("global", "folder", RAW);
    expect(await preview('{ type: "string" }')).toMatchObject(taskWith(RAW));
    expect(trail).toMatchObject([{ message: expect.stringContaining(RAW) }]);
  });

  it.each([
    ["number", '{ type: "number" }'],
    ["boolean", '{ type: "boolean" }'],
    ["enum", '{ type: "enum", enum: ["a", "b"] }'],
    ["string", '{ type: "string", pattern: "^[A-Z]" }'],
  ])("does not repeat a secret that does not fit its type %s", async (_type, declaration) => {
    vars.set("global", "folder", RAW, true);
    const result = await preview(declaration);
    expect(result).toMatchObject({ ok: false, errorMessage: expect.stringContaining('"folder"') });
    expect(JSON.stringify([result, trail])).not.toContain(RAW);
  });
});
