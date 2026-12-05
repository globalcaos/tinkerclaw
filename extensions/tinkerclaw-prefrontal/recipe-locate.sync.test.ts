// FORK 2026-11-29: the matcher's cache check walks the library with collectRecipeTargetsSync. It must find the same
// targets, in the same order, as collectRecipeTargets, for every layout the library holds.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectRecipeTargets, collectRecipeTargetsSync } from "./recipe-locate.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) {
    rmSync(r, { recursive: true, force: true });
  }
});

function tree(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "recipe-locate-"));
  roots.push(root);
  for (const f of files) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), "---\nslug: x\n---\n");
  }
  return root;
}

describe("collectRecipeTargetsSync", () => {
  it("walks every layout exactly as the async walk does", async () => {
    const root = tree([
      "alpha/recipe.md",
      "beta/kit.md",
      "coding/feature.md",
      "coding/compose.recipe.md",
      "coding/web/deep.md",
      "coding/web/deeper/too-deep.md",
      "README.md",
      "CATALOG.md",
      "top.md",
      ".hidden/recipe.md",
      "skill-1/recipe.md",
      "skill-1/references/notes.md",
      "plainfile",
    ]);
    expect(collectRecipeTargetsSync(root)).toEqual(await collectRecipeTargets(root));
  });

  it("a missing library is empty for both", async () => {
    const missing = join(tmpdir(), "recipe-locate-missing-x9");
    expect(collectRecipeTargetsSync(missing)).toEqual([]);
    expect(await collectRecipeTargets(missing)).toEqual([]);
  });
});
