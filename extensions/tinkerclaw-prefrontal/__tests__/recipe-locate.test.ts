/**
 * recipe-locate (2026-09-02): the single owner of the library layout rule.
 * Three layouts must all resolve — `<slug>/recipe.md`, `<category>/<name>.md`,
 * `<category>/<subdivision>/<name>.md` — and root documentation files must not.
 */
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  collectRecipeTargets,
  collectRecipeTargetsSync,
  declaredSlug,
  findRecipeFile,
} from "../recipe-locate.js";
import { invalidateRecipeIndexCache, loadRecipeIndex } from "../recipe-matcher.js";
import { loadRecipeText } from "../recipe-runner.js";

let dir: string;

const kit = (slug: string) =>
  `---\nschema: "kit/1.0"\nslug: "${slug}"\ntitle: "${slug}"\nsummary: "s"\ntags: ["${slug}"]\n---\n### 1. One\nbody\n`;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "recipe-locate-"));
  await writeFile(join(dir, "CATALOG.md"), "# not a recipe\n");
  await mkdir(join(dir, "top"), { recursive: true });
  await writeFile(join(dir, "top", "recipe.md"), kit("top"));
  await mkdir(join(dir, "coding"), { recursive: true });
  await writeFile(join(dir, "coding", "feature.md"), kit("feature"));
  await mkdir(join(dir, "writing", "papers"), { recursive: true });
  await writeFile(join(dir, "writing", "papers", "write-paper.md"), kit("write-paper"));
  // declared slug differs from the file stem
  await writeFile(join(dir, "coding", "old-name.md"), kit("renamed"));
  // too deep to be a recipe
  await mkdir(join(dir, "a", "b", "c"), { recursive: true });
  await writeFile(join(dir, "a", "b", "c", "deep.md"), kit("deep"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("collectRecipeTargets", () => {
  it("yields all three layouts, parents before children, and skips root docs", async () => {
    const targets = await collectRecipeTargets(dir);
    const slugs = targets.map((t) => t.slug);
    expect(slugs).toContain("top");
    expect(slugs).toContain("feature");
    expect(slugs).toContain("write-paper");
    expect(slugs).not.toContain("CATALOG");
    expect(slugs.indexOf("coding")).toBeLessThan(slugs.indexOf("feature")); // parent first
  });

  it("stops at SCAN_MAX_DEPTH — a file four levels down is not a recipe", async () => {
    const targets = await collectRecipeTargets(dir);
    expect(targets.map((t) => t.slug)).not.toContain("deep");
  });

  it("an absent dir contributes nothing and does not throw", async () => {
    expect(await collectRecipeTargets(join(dir, "does-not-exist"))).toEqual([]);
  });
});

describe("findRecipeFile", () => {
  it("resolves a top-level kit dir", async () => {
    expect(await findRecipeFile(dir, "top")).toBe(join(dir, "top", "recipe.md"));
  });
  it("resolves a category-folder playbook by file stem", async () => {
    expect(await findRecipeFile(dir, "feature")).toBe(join(dir, "coding", "feature.md"));
  });
  it("resolves a subdivision-folder kit", async () => {
    expect(await findRecipeFile(dir, "write-paper")).toBe(
      join(dir, "writing", "papers", "write-paper.md"),
    );
  });
  it("falls back to the declared frontmatter slug when the file stem differs", async () => {
    expect(await findRecipeFile(dir, "renamed")).toBe(join(dir, "coding", "old-name.md"));
  });
  it("returns null for an unknown slug", async () => {
    expect(await findRecipeFile(dir, "nope")).toBeNull();
  });
});

describe("two files with a claim to one slug", () => {
  /** The files that the index, the locator and the runner's loader take for `slug`. */
  async function resolve(files: Record<string, string>, slug: string) {
    const root = await mkdtemp(join(tmpdir(), "recipe-twice-"));
    try {
      for (const [file, text] of Object.entries(files)) {
        await mkdir(join(root, file, ".."), { recursive: true });
        await writeFile(join(root, file), text);
      }
      invalidateRecipeIndexCache();
      const index = await loadRecipeIndex(root);
      const loaded = await loadRecipeText(`globalcaos/${slug}`, root, join(root, "installed"));
      return {
        index: index.filter((e) => e.slug === slug).map((e) => e.path.slice(root.length + 1)),
        found: (await findRecipeFile(root, slug))?.slice(root.length + 1),
        loaded: Object.keys(files).filter((f) => files[f] === loaded),
      };
    } finally {
      invalidateRecipeIndexCache();
      await rm(root, { recursive: true, force: true });
    }
  }
  const all = (file: string) => ({ index: [file], found: file, loaded: [file] });

  it("the declared slug beats a file that only has the name", async () => {
    const files = { "coding/debug.md": kit("debug-code"), "ops/night.md": kit("debug") };
    expect(await resolve(files, "debug")).toEqual(all("ops/night.md"));
    const folder = { "debug/recipe.md": kit("debug-code"), "ops/night.md": kit("debug") };
    expect(await resolve(folder, "debug")).toEqual(all("ops/night.md"));
    const byId = {
      "coding/debug.md": "---\nid: debug-code\n---\n### 1. One\n",
      "ops/night.md": "---\nid: debug\ntitle: n\n---\n### 1. One\n",
    };
    expect(await resolve(byId, "debug")).toEqual(all("ops/night.md"));
  });

  it("a file without frontmatter is not the recipe when there is one", async () => {
    const files = { "coding/debug.md": "# notes\n", "ops/debug.md": kit("debug") };
    expect(await resolve(files, "debug")).toEqual(all("ops/debug.md"));
  });

  it("the file closest to the library root wins over one in a category", async () => {
    const files = {
      "coding/web/debug.md": `${kit("debug")}deepest\n`,
      "coding/debug.md": `${kit("debug")}deeper\n`,
      "debug/recipe.md": `${kit("debug")}top\n`,
    };
    expect(await resolve(files, "debug")).toEqual(all("debug/recipe.md"));
  });

  it("a file is still found by its name when nothing carries that slug", async () => {
    const files = { "coding/debug.md": kit("debug-code") };
    expect((await resolve(files, "debug")).loaded).toEqual(["coding/debug.md"]);
    const folder = { "debug/recipe.md": kit("debug-code") };
    expect((await resolve(folder, "debug")).loaded).toEqual(["debug/recipe.md"]);
  });
});

describe("declaredSlug", () => {
  it("prefers slug: over id:, and reads a value with a comment or an underscore", () => {
    expect(declaredSlug("---\nid: other\nslug: feature\n---\n")).toBe("feature");
    expect(declaredSlug("---\nslug: 'my_recipe' # renamed\n---\n")).toBe("my_recipe");
    expect(declaredSlug('---\nslug: "a b"\n---\n')).toBeUndefined();
  });
  it("reads slug: or id:, quoted or bare", () => {
    expect(declaredSlug('---\nslug: "a-b"\n---\n')).toBe("a-b");
    expect(declaredSlug("---\nid: feature\ntitle: x\n---\n")).toBe("feature");
    expect(declaredSlug("no frontmatter")).toBeUndefined();
  });

  it("takes slug: before id:, whichever line comes first", () => {
    expect(declaredSlug("---\nid: by-id\nslug: by-slug\n---\n")).toBe("by-slug");
    expect(declaredSlug("---\nslug: by-slug\nid: by-id\n---\n")).toBe("by-slug");
    expect(declaredSlug('---\nslug: ""\nid: by-id\n---\n')).toBe("by-id");
  });
});

describe("one slug, two files", () => {
  let lib: string;
  const put = async (rel: string, text: string) => {
    await mkdir(join(lib, rel, ".."), { recursive: true });
    await writeFile(join(lib, rel), text);
  };
  beforeEach(async () => {
    lib = await mkdtemp(join(tmpdir(), "recipe-locate-two-"));
  });
  afterEach(async () => {
    await rm(lib, { recursive: true, force: true });
  });

  it("the recipe folder at the top wins over a file inside a category, whatever their names", async () => {
    await put("coding/debug.md", kit("debug"));
    await put("debug/recipe.md", kit("debug"));
    expect(await findRecipeFile(lib, "debug")).toBe(join(lib, "debug", "recipe.md"));
    const listed = (await collectRecipeTargets(lib)).find((t) => t.slug === "debug");
    expect(listed?.candidates[0]).toBe(join(lib, "debug", "recipe.md"));
    expect(collectRecipeTargetsSync(lib)).toEqual(await collectRecipeTargets(lib));
  });

  it("a file nearer the top wins over a deeper one", async () => {
    await put("coding/web/tidy.md", kit("tidy"));
    await put("writing/tidy.md", kit("tidy"));
    expect(await findRecipeFile(lib, "tidy")).toBe(join(lib, "writing", "tidy.md"));
  });

  it("finds the file the catalog lists: the first one that carries the slug, declared or by its name", async () => {
    await put("aaa.md", kit("tidy"));
    await put("tidy.md", "---\ntitle: Tidy\n---\n### 1. One\nbody\n");
    expect(await findRecipeFile(lib, "tidy")).toBe(join(lib, "aaa.md"));
  });

  it("still finds a file by its name when it declares another slug and nobody else has the name", async () => {
    await put("coding/tidy.md", kit("cleanup"));
    expect(await findRecipeFile(lib, "tidy")).toBe(join(lib, "coding", "tidy.md"));
  });
});
