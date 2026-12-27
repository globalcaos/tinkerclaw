/**
 * Recipe and skill files saved by a Windows editor: lines end in CRLF and the file may start with a
 * byte order mark. Every reader must see the same recipe it sees in the LF file.
 * Target: recipe-text.ts, through each reader that uses it.
 * Catches: a reader matching `---\n` only, so the frontmatter (slug, owner, params, schedule) vanishes.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { skillMdToRecipeSpec } from "../cc-skills-bridge.js";
import { createPlanRpcs } from "../plan-rpcs.js";
import { PlanStore } from "../plan-store.js";
import { declaredSlug } from "../recipe-locate.js";
import { invalidateRecipeIndexCache, loadRecipeIndex } from "../recipe-matcher.js";
import { parseRecipeMd } from "../recipe-parse.js";
import { parseKitMd, readFrontmatterField, setFrontmatterField } from "../recipe-rpcs.js";
import { parseKitStepsAndParallelism, parseParamsFromText } from "../recipe-runner.js";

const RECIPE = `---
schema: "kit/1.0"
slug: widget-note
title: "Widget Note"
summary: "Write the widget note."
tags: [widget-note]
owner: somebody-else
version: "1.4.0"
goal: |
  1. Not a step
  2. Not a step either
params:
  topic: { type: string, required: true }
parallelism:
  groups: [[0, 1]]
---

# Widget Note

### 1. Gather
out: {"type":"object","properties":{"ok":{"type":"boolean"}}}

Gather the widgets.

**Done when:** they are on the table

### 2. Write
Write the note about {{topic}}.
`;

const SKILL = `---
name: widget-check
description: "Check a widget before it ships."
---

# Widget Check

### 1. Look
Look at the widget.

### 2. Decide
Ship it or send it back.
`;

const FORMS: Array<[string, (text: string) => string]> = [
  ["CRLF", (t) => t.replaceAll("\n", "\r\n")],
  ["CRLF with a byte order mark", (t) => `\uFEFF${t.replaceAll("\n", "\r\n")}`],
  ["LF with a byte order mark", (t) => `\uFEFF${t}`],
  ["LF with spaces after the closing fence", (t) => t.replace("\n---\n", "\n---  \n")],
];

describe.each(FORMS)("a recipe file saved as %s", (_form, save) => {
  let root: string;
  let library: string;
  const text = save(RECIPE);

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "recipe-crlf-"));
    library = path.join(root, "library");
    await fs.mkdir(path.join(library, "widget-note"), { recursive: true });
    await fs.writeFile(path.join(library, "widget-note", "kit.md"), text, "utf-8");
    invalidateRecipeIndexCache();
  });
  afterEach(async () => {
    invalidateRecipeIndexCache();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("runs with the same steps and schedule", () => {
    expect(parseKitStepsAndParallelism(text)).toEqual(parseKitStepsAndParallelism(RECIPE));
    expect(parseKitStepsAndParallelism(text).parallelism).toEqual({ groups: [[0, 1]] });
  });

  it("declares the same parameters", () => {
    expect(parseParamsFromText(text)).toEqual({ topic: { type: "string", required: true } });
  });

  it("reads the same in the recipe page", () => {
    expect(parseRecipeMd(text)).toEqual(parseRecipeMd(RECIPE));
    expect(parseRecipeMd(text).slug).toBe("widget-note");
  });

  it("is found by its declared slug and by the matcher", async () => {
    expect(declaredSlug(text)).toBe("widget-note");
    const index = await loadRecipeIndex(library);
    expect(index.map((e) => e.slug)).toEqual(["widget-note"]);
  });

  it("is listed with its own title", async () => {
    const listed = await parseKitMd(path.join(library, "widget-note", "kit.md"));
    expect(listed.title).toBe("Widget Note");
    expect(listed.summary).toBe("Write the widget note.");
  });

  it("keeps its owner and version for the publish checks", () => {
    expect(readFrontmatterField(text, "owner")).toBe("somebody-else");
    const bumped = setFrontmatterField(text, "version", "1.4.1");
    expect(readFrontmatterField(bumped, "version")).toBe("1.4.1");
    expect(readFrontmatterField(bumped, "owner")).toBe("somebody-else");
  });

  it("seeds a plan with its steps only, not with numbered lines of the frontmatter", async () => {
    const store = new PlanStore({ rootDir: path.join(root, "plans") });
    const rpcs = createPlanRpcs({ store, ownRecipesDir: library });
    await rpcs["prefrontal.plan.set"]({
      sessionKey: "agent:main:main",
      intent: "Write it",
      runId: "r1",
      kitRef: "globalcaos/widget-note",
      steps: [],
    });
    const plan = await store.get("agent:main:main");
    expect(plan?.steps.map((s) => s.title)).toEqual(["Gather", "Write"]);
  });

  it("imports a skill saved the same way", () => {
    expect(skillMdToRecipeSpec(save(SKILL))).toEqual(skillMdToRecipeSpec(SKILL));
  });
});

describe("an empty frontmatter block", () => {
  it("ends at its own closing fence, not at a rule further down", () => {
    const text = "---\n---\n\n### 1. First\nDo it.\n\n---\n\n### 2. Second\nDo it too.\n";
    expect(parseKitStepsAndParallelism(text).steps.map((s) => s.title)).toEqual([
      "First",
      "Second",
    ]);
  });
});
