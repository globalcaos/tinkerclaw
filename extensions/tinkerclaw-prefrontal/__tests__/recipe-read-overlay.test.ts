/**
 * Overlay read-precedence for prefrontal.recipe.read (Seam B): an edited copy under
 * ~/.openclaw/recipes/<slug>/ shadows the git-tracked recipe with the same slug.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecipeRpcs } from "../recipe-rpcs.js";
import { resolveRecipeOverlayDir } from "../recipe-runner.js";
import { RecipeStore } from "../recipe-store.js";

let home: string;
let shipped: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-overlay-home-"));
  shipped = path.join(home, "shipped");
  vi.stubEnv("OPENCLAW_HOME", home);
  put(shipped, "demo/recipe.md", "shipped");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function put(dir: string, file: string, title: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  const text = `---\nslug: demo\ntitle: ${title}\n---\n\n### 1. Do it\nNow.\n`;
  fs.writeFileSync(path.join(dir, file), text);
}

/** The title of the recipe that the real call returns for the slug `demo`. */
async function readTitle(): Promise<string> {
  const sandbox = path.join(home, "installed");
  const rpcs = createRecipeRpcs({
    store: new RecipeStore({ rootDir: sandbox }),
    baseUrl: "https://example.invalid",
    apiKey: "none",
    recipeInstallSandbox: sandbox,
    ownRecipesDir: shipped,
  });
  const reply = await rpcs["prefrontal.recipe.read"]({ slug: "demo" });
  return (reply as { recipe: { title: string } }).recipe.title;
}

describe("recipe.read overlay precedence (Seam B)", () => {
  it("resolveRecipeOverlayDir() points at <OPENCLAW_HOME>/recipes", () => {
    expect(resolveRecipeOverlayDir()).toBe(path.join(home, "recipes"));
  });

  it("reads the shipped recipe when there is no edited copy", async () => {
    expect(await readTitle()).toBe("shipped");
  });

  it("reads the edited copy instead of the shipped one", async () => {
    put(resolveRecipeOverlayDir(), "demo/recipe.md", "edited");
    expect(await readTitle()).toBe("edited");
  });

  it("prefers recipe.md over kit.md in the overlay", async () => {
    put(resolveRecipeOverlayDir(), "demo/kit.md", "edited, old name");
    expect(await readTitle()).toBe("edited, old name");
    put(resolveRecipeOverlayDir(), "demo/recipe.md", "edited");
    expect(await readTitle()).toBe("edited");
  });
});
