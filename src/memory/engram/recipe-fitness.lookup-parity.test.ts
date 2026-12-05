// FORK 2026-11-29: makeFitnessLookup reads the archive index once per lookup instead of once per recipe. Its answers
// must equal loadRecipeFitness's, which still reads the index on each call.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { laplace, loadRecipeFitness, makeFitnessLookup } from "./recipe-fitness.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function archive(entries: Record<string, { versions: number[]; rates: Record<number, unknown> }>) {
  const base = mkdtempSync(join(tmpdir(), "fitness-parity-"));
  dirs.push(base);
  const root = join(base, "recipe-archive");
  mkdirSync(root, { recursive: true });
  const index: Record<string, { recipeId: string; versions: number[] }> = {};
  for (const [id, e] of Object.entries(entries)) {
    index[id] = { recipeId: id, versions: e.versions };
    const vdir = join(root, id.replace(/[^a-zA-Z0-9._-]+/g, "_"));
    mkdirSync(vdir, { recursive: true });
    for (const [v, rate] of Object.entries(e.rates)) {
      writeFileSync(join(vdir, `v${v}.json`), JSON.stringify({ fitness: { successRate: rate } }));
    }
  }
  writeFileSync(join(root, "index.json"), JSON.stringify(index));
  return { base, root };
}

const neutralAsUndefined = (r: number) => (r === laplace(0, 0) ? undefined : r);

describe("makeFitnessLookup parity with loadRecipeFitness", () => {
  const slugs = [
    "globalcaos/a",
    "a",
    "b",
    "globalcaos/b",
    "other/c",
    "c",
    "missing",
    "globalcaos/d",
    "e",
  ];

  it("answers every slug as loadRecipeFitness does, then again after the archive changed", () => {
    const { base, root } = archive({
      "globalcaos/a": { versions: [1, 2], rates: { 1: 0.2, 2: 0.9 } },
      "globalcaos/b": { versions: [1], rates: { 1: "bad" } },
      "other/c": { versions: [3], rates: { 3: 0.7 } },
      "globalcaos/d": { versions: [2], rates: {} },
      "globalcaos/e": { versions: [], rates: {} },
    });
    const first = makeFitnessLookup(base);
    for (const s of slugs) {
      expect(first(s)).toBe(neutralAsUndefined(loadRecipeFitness(base, s).successRate));
    }
    // A new version lands: a new lookup (the next prompt) sees it.
    writeFileSync(
      join(root, "index.json"),
      JSON.stringify({ "globalcaos/a": { recipeId: "globalcaos/a", versions: [1, 2, 3] } }),
    );
    writeFileSync(
      join(root, "globalcaos_a", "v3.json"),
      JSON.stringify({ fitness: { successRate: 0.6 } }),
    );
    const next = makeFitnessLookup(base);
    for (const s of slugs) {
      expect(next(s)).toBe(neutralAsUndefined(loadRecipeFitness(base, s).successRate));
    }
    expect(next("globalcaos/a")).toBe(0.6);
  });

  it("an absent or malformed index is neutral for every slug, as before", () => {
    const { base, root } = archive({});
    rmSync(join(root, "index.json"));
    expect(slugs.map(makeFitnessLookup(base))).toEqual(slugs.map(() => undefined));
    writeFileSync(join(root, "index.json"), "{not json");
    expect(slugs.map(makeFitnessLookup(base))).toEqual(slugs.map(() => undefined));
    expect(loadRecipeFitness(base, "a").successRate).toBe(laplace(0, 0));
  });
});
