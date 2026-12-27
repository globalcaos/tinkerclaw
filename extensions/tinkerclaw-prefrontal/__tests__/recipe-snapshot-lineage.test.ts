/**
 * SS3 Task 6 — snapshot lineage in FRONTMATTER (review O2: not a sidecar).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { injectLineageFrontmatter, snapshotKit } from "../recipe-snapshot.js";

const KIT = `---
schema: "kit/1.0"
slug: "x"
title: "X"
---

# X

## Steps

### 1. Apply
invoke skill: stdlib-summarize-text

Apply the skill.
`;

describe("snapshotKit lineage (SS3 Task 6)", () => {
  let root: string;
  let ownRecipesDir: string;
  beforeEach(async () => {
    // ownRecipesDir is a SUBDIR of root so the sibling .recipe-archive is contained.
    root = await fs.mkdtemp(path.join(os.tmpdir(), "snap-lineage-"));
    ownRecipesDir = path.join(root, "kits");
    await fs.mkdir(ownRecipesDir, { recursive: true });
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("injects lineage into the snapshot frontmatter", async () => {
    const file = await snapshotKit(ownRecipesDir, "x", KIT, "2026-06-04T10:00:00.000Z", {
      composedFrom: "compose",
      sourceQuery: "summarize a document",
      composedSkills: ["stdlib-summarize-text", "stdlib-web-search-and-cite"],
    });
    const text = await fs.readFile(file, "utf-8");
    expect(text).toContain("lineage:");
    expect(text).toContain('composedFrom: "compose"');
    expect(text).toContain('sourceQuery: "summarize a document"');
    expect(text).toContain(
      'composedSkills: ["stdlib-summarize-text", "stdlib-web-search-and-cite"]',
    );
    // lineage sits INSIDE the frontmatter (before the closing ---).
    const closeIdx = text.indexOf("\n---", 4);
    expect(text.indexOf("lineage:")).toBeGreaterThan(0);
    expect(text.indexOf("lineage:")).toBeLessThan(closeIdx);
  });

  it("no lineage → snapshot text unchanged", async () => {
    const file = await snapshotKit(ownRecipesDir, "x", KIT, "2026-06-04T10:00:00.000Z");
    const text = await fs.readFile(file, "utf-8");
    expect(text).toBe(KIT);
    expect(text).not.toContain("lineage:");
  });

  it("keeps every snapshot, also two of one recipe in the same millisecond", async () => {
    const stamp = "2026-06-04T10:00:00.000Z";
    const first = await snapshotKit(ownRecipesDir, "x", "first text", stamp);
    const second = await snapshotKit(ownRecipesDir, "x", "second text", stamp);
    expect(second).not.toBe(first);
    expect(await fs.readFile(first, "utf-8")).toBe("first text");
    expect(await fs.readFile(second, "utf-8")).toBe("second text");
  });

  it.each([
    ["slug", "../../escaped", "2026-06-04T10:00:00.000Z"],
    ["slug", "a/b", "2026-06-04T10:00:00.000Z"],
    ["slug", "", "2026-06-04T10:00:00.000Z"],
    ["stamp", "x", "2026-06-04/../../../escaped"],
    ["stamp", "x", "../../esca"],
  ])("refuses a %s with path segments and writes nothing", async (_what, slug, stamp) => {
    await expect(snapshotKit(ownRecipesDir, slug, KIT, stamp)).rejects.toThrow(/recipe-snapshot/);
    expect(await fs.readdir(root)).toEqual(["kits"]);
  });

  it("injectLineageFrontmatter leaves a frontmatter-less doc unchanged", () => {
    expect(injectLineageFrontmatter("no frontmatter here", { composedFrom: "compose" })).toBe(
      "no frontmatter here",
    );
  });
});

describe("the snapshot archive", () => {
  let root: string;
  let ownRecipesDir: string;
  const STAMP = "2026-06-04T10:00:00.000Z";
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "snap-archive-"));
    ownRecipesDir = path.join(root, "kits");
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("keeps both snapshots of one recipe taken in the same millisecond", async () => {
    const first = await snapshotKit(ownRecipesDir, "x", "first", STAMP);
    const second = await snapshotKit(ownRecipesDir, "x", "second", STAMP);
    expect(second).not.toBe(first);
    expect(await fs.readFile(first, "utf-8")).toBe("first");
    expect(await fs.readFile(second, "utf-8")).toBe("second");
  });

  it.each([
    ["a slug", "../../outside", STAMP],
    ["a slug with a backslash", "..\\outside", STAMP],
    ["a stamp", "x", "../../out/2026-06-04T10:00:00.000Z"],
    ["the time part of a stamp", "x", "2026-06-04/../../../outside"],
  ])("refuses %s that leads out of the archive", async (_name, slug, stamp) => {
    await expect(snapshotKit(ownRecipesDir, slug, "text", stamp)).rejects.toThrow(/archive/);
    expect(await fs.readdir(root)).toEqual([]);
  });
});
