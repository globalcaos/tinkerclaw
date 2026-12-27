/**
 * FORK 2026-09-02: recipe-locate — the ONE owner of "which files in the library
 * are recipes, and what slug does each carry".
 *
 * Three call sites used to answer that question independently, and each one
 * stopped at a different depth: the matcher's scanner (one level, fixed
 * 2026-08-22 to two), the runner's `loadRecipeText` (`<dir>/<slug>/recipe.md`
 * only) and the `prefrontal.recipe.read` RPC (same). The library, meanwhile,
 * holds three layouts — `<slug>/recipe.md`, `<category>/<name>.md` and
 * `<category>/<subdivision>/<name>.md` — so a recipe could be listed by the tab,
 * matched by the scanner, and then fail to LOAD when a `uses:` step named it.
 * A leaf module (no imports from recipe-runner / recipe-matcher, so it can never
 * close an import cycle) that every resolver goes through is the structural fix.
 *
 * Slug derivation (unchanged from the scanner, now shared):
 *   `<dir>/<name>/recipe.md|kit.md`  → slug `<name>`
 *   `<dir>/…/compose.recipe.md`      → slug `compose`
 *   `<dir>/…/debug.md`               → slug `debug`
 * Frontmatter `slug:` / `id:` still overrides when present (the index honours it;
 * `findRecipeFile` checks both the derived and the declared slug).
 */
import { readdirSync } from "node:fs";
import fs from "node:fs/promises";
import { join } from "node:path";
import { normalizeRecipeText, splitFrontmatter } from "./recipe-text.js";

/** Canonical first, legacy second — the dual-read of the 2026-06-02 rename. */
export const RECIPE_FILENAMES = ["recipe.md", "kit.md"] as const;

/** `<root>/<category>/<subdivision>/<name>.md` is depth 3. Deeper is not a recipe. */
export const SCAN_MAX_DEPTH = 3;

/** Files that live in the library root but are documentation, never recipes. */
const NON_RECIPE_MD = new Set(["CATALOG.md", "AUTHORING.md", "README.md"]);

export interface RecipeFileTarget {
  /** Slug derived from the path (dir name or file stem). */
  slug: string;
  /** Candidate files in preference order; the first readable one is the recipe. */
  candidates: string[];
}

/** The targets of one directory's entries, and the directories one level down that may hold more. */
function targetsOf(base: string, entries: string[], depth: number) {
  const targets: RecipeFileTarget[] = [];
  const below: string[] = [];
  for (const entry of entries) {
    const entryPath = join(base, entry);
    if (entry.endsWith(".md")) {
      if (depth === 1 && NON_RECIPE_MD.has(entry)) {
        continue;
      }
      if ((RECIPE_FILENAMES as readonly string[]).includes(entry)) {
        continue; // covered by the dir target
      }
      targets.push({
        slug: entry.replace(/\.recipe\.md$/, "").replace(/\.md$/, ""),
        candidates: [entryPath],
      });
      continue;
    }
    if (entry.startsWith(".")) {
      continue;
    }
    targets.push({ slug: entry, candidates: RECIPE_FILENAMES.map((f) => join(entryPath, f)) });
    if (depth < SCAN_MAX_DEPTH) {
      below.push(entryPath);
    }
  }
  return { targets, below };
}

/**
 * Walk a recipe library and return every place a recipe could live, in scan
 * order: level by level, so a top-level `<slug>/recipe.md` is seen before a
 * same-slug file nested in any category (first-slug-wins callers keep the
 * curated kit). Missing / unreadable dirs contribute nothing; never throws.
 */
export async function collectRecipeTargets(dir: string): Promise<RecipeFileTarget[]> {
  const out: RecipeFileTarget[] = [];
  let level = [dir];
  for (let depth = 1; level.length > 0; depth++) {
    const next: string[] = [];
    for (const base of level) {
      // An unreadable entry is an absent library, or a plain file whose candidates above still apply.
      const { targets, below } = targetsOf(base, await fs.readdir(base).catch(() => []), depth);
      out.push(...targets);
      next.push(...below);
    }
    level = next;
  }
  return out;
}

/**
 * FORK 2026-11-29: `collectRecipeTargets` with synchronous reads, for the matcher's per-prompt cache check. The async
 * walk awaited one `readdir` per directory in sequence, one event-loop round trip each, on every prompt (69 ms on the
 * Spark for a 308-recipe library with nothing changed). Same walk, same order: a test holds the two to each other.
 */
export function collectRecipeTargetsSync(dir: string): RecipeFileTarget[] {
  const list = (base: string): string[] => {
    try {
      return readdirSync(base);
    } catch {
      return [];
    }
  };
  const out: RecipeFileTarget[] = [];
  let level = [dir];
  for (let depth = 1; level.length > 0; depth++) {
    const next: string[] = [];
    for (const base of level) {
      const { targets, below } = targetsOf(base, list(base), depth);
      out.push(...targets);
      next.push(...below);
    }
    level = next;
  }
  return out;
}

export interface RecipeFile {
  path: string;
  text: string;
}

/** The text of a recipe file. Whoever parses a recipe looks for "\n"; an editor on Windows saves "\r\n". */
export async function readRecipeText(file: string): Promise<string> {
  return normalizeRecipeText(await fs.readFile(file, "utf8"));
}

/** The first readable candidate of a target, with its text — or null. */
export async function readFirstCandidate(target: RecipeFileTarget): Promise<RecipeFile | null> {
  for (const candidate of target.candidates) {
    try {
      return { path: candidate, text: await readRecipeText(candidate) };
    } catch {
      // try next filename
    }
  }
  return null;
}

/**
 * FORK 2026-12-22: the recipes installed under `root`, each in the folder its reference names: `<owner>/<slug>/recipe.md`
 * or `kit.md`. The other files of such a folder belong to that recipe and are no recipes of their own.
 */
export function collectInstalledTargetsSync(
  root: string,
): Array<RecipeFileTarget & { owner: string }> {
  const folders = (base: string): string[] => {
    try {
      return readdirSync(base).filter((name) => !name.startsWith("."));
    } catch {
      return [];
    }
  };
  return folders(root).flatMap((owner) =>
    folders(join(root, owner)).map((slug) => ({
      owner,
      slug,
      candidates: RECIPE_FILENAMES.map((name) => join(root, owner, slug, name)),
    })),
  );
}

/** Frontmatter `slug:`, else `id:` (either quoting style), or undefined. The catalog and the loader both ask here. */
export function declaredSlug(text: string): string | undefined {
  const { yaml } = splitFrontmatter(text);
  if (yaml === null) {
    return undefined;
  }
  for (const key of ["slug", "id"]) {
    const value = `(["']?)([a-z0-9][\\w.-]*)\\1`;
    const m = new RegExp(`^${key}:[ \\t]*${value}[ \\t]*(?:[ \\t]#.*)?$`, "im").exec(yaml);
    if (m) {
      return m[2];
    }
  }
  return undefined;
}

/**
 * Find the recipe file for `slug` anywhere in the library layout, or null.
 * The file is the one the catalog lists under that slug: the first in scan order
 * whose declared `slug:`/`id:` is it, or whose name is it when it declares none.
 * A file that declares another slug, or has no frontmatter and so is not in the catalog, is found by its name only if
 * nothing else has it.
 */
export async function findRecipeFile(dir: string, slug: string): Promise<string | null> {
  return (await findRecipe(dir, slug))?.path ?? null;
}

/** `findRecipeFile` with the text of the file. */
export async function findRecipe(dir: string, slug: string): Promise<RecipeFile | null> {
  let byName: RecipeFile | null = null;
  for (const t of await collectRecipeTargets(dir)) {
    const hit = await readFirstCandidate(t);
    if (!hit) {
      continue;
    }
    const listed = splitFrontmatter(hit.text).yaml !== null; // the catalog skips the others
    if (listed && (declaredSlug(hit.text) ?? t.slug) === slug) {
      return hit;
    }
    if (t.slug === slug) {
      byName ??= hit;
    }
  }
  return byName;
}

/** The owner of the overlay and of the shipped recipes; a bare slug means a recipe of this owner. */
export const LOCAL_OWNER = "globalcaos";

/** Frontmatter `owner:` (either quoting style), or undefined. */
function declaredOwner(text: string): string | undefined {
  const { yaml } = splitFrontmatter(text);
  return yaml === null ? undefined : /^owner:\s*["']?([\w-]+)["']?\s*$/m.exec(yaml)?.[1];
}

export interface RecipeRoots {
  /** Edited copies; one of them wins over the shipped recipe of its slug. */
  overlay: string;
  shipped: string;
  /** `<owner>/<slug>/` for every download and every imported skill; left out, only the library is asked. */
  installed?: string;
}

/**
 * FORK 2026-12-22: the recipe a reference stands for, for the runner and for `recipe.read` alike. Another owner's recipe
 * is the installed one, or a copy in the library that names that owner; a shipped recipe never answers in its place.
 */
export async function locateRecipe(ref: string, roots: RecipeRoots): Promise<RecipeFile | null> {
  const [owner, slug] = ref.includes("/") ? ref.split("/") : [LOCAL_OWNER, ref];
  const local = async (): Promise<RecipeFile | null> => {
    for (const dir of [roots.overlay, roots.shipped]) {
      const hit = await findRecipe(dir, slug);
      if (hit && (owner === LOCAL_OWNER || declaredOwner(hit.text) === owner)) {
        return hit;
      }
    }
    return null;
  };
  const { installed: root } = roots;
  const installed = async (): Promise<RecipeFile | null> =>
    root === undefined
      ? null
      : readFirstCandidate({
          slug,
          candidates: RECIPE_FILENAMES.map((name) => join(root, owner, slug, name)),
        });
  return owner === LOCAL_OWNER
    ? ((await local()) ?? (await installed()))
    : ((await installed()) ?? (await local()));
}
