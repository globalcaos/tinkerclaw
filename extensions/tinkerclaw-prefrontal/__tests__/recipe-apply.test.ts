import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyMutationProposal,
  isApplyEnabled,
  isJarvisAuthored,
  extractJsonObject,
  buildRewritePrompt,
  buildStepRewritePrompt,
  type ApplyDeps,
  type ApplyProposalInput,
} from "../recipe-apply.js";

// U1: applyMutationProposal must drop the matcher's in-memory index cache after a
// successful persist so the rewritten recipe is matchable next turn. Mock the
// recipe-matcher module so we can assert the invalidation deterministically (the
// real cache keys off dir mtime, whose resolution is too coarse to test against).
const invalidateSpy = vi.fn();
vi.mock("../recipe-matcher.js", () => ({
  invalidateRecipeIndexCache: () => invalidateSpy(),
}));

const JARVIS_KIT = `---
schema: "kit/1.0"
slug: "demo-recipe"
title: "Demo"
summary: "A demo recipe"
authoredBy: jarvis-on-the-fly
tags: [demo]
---
### 1. Step one
Do the thing.`;

const CURATED_KIT = `---
schema: "kit/1.0"
slug: "demo-recipe"
title: "Demo"
summary: "A curated recipe"
tags: [demo]
---
### 1. Step one
Do the thing.`;

const GUARD_STEP = {
  before: 1,
  title: "Verify preconditions",
  body: "Check inputs before acting.",
};

const INPUT: ApplyProposalInput = {
  recipeId: "demo-recipe",
  op: "add_step",
  intent: "add a verification/guard step before the failing action",
  rationale: "successRate 0.1 < floor 0.5 over 12 runs",
};

function makeDeps(
  over: Partial<ApplyDeps> & { calls?: string[] } = {},
): ApplyDeps & { calls: string[] } {
  const calls = over.calls ?? [];
  return {
    calls,
    loadKitText:
      over.loadKitText ??
      (async () => {
        calls.push("load");
        return { path: "/k/demo-recipe/kit.md", text: JARVIS_KIT };
      }),
    snapshot:
      over.snapshot ??
      (async () => {
        calls.push("snapshot");
        return "/archive/demo-recipe-2026.md";
      }),
    rewrite:
      over.rewrite ??
      (async () => {
        calls.push("rewrite");
        return JSON.stringify(GUARD_STEP);
      }),
    write:
      over.write ??
      (async () => {
        calls.push("write");
        return { ok: true, note: "written" };
      }),
    log: over.log,
  };
}

describe("isApplyEnabled", () => {
  it("is true ONLY for the literal 'true'", () => {
    expect(isApplyEnabled({ RECIPE_AUTOAPPLY_ENABLED: "true" } as NodeJS.ProcessEnv)).toBe(true);
    expect(isApplyEnabled({ RECIPE_AUTOAPPLY_ENABLED: "1" } as NodeJS.ProcessEnv)).toBe(false);
    expect(isApplyEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(isApplyEnabled({ RECIPE_AUTOAPPLY_ENABLED: "false" } as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("isJarvisAuthored", () => {
  it("does not take an example in the text for the author", () => {
    expect(isJarvisAuthored(`${CURATED_KIT}\n\nauthoredBy: jarvis-1`)).toBe(false);
  });

  it("detects jarvis-authored kits, protects curated", () => {
    expect(isJarvisAuthored(JARVIS_KIT)).toBe(true);
    expect(isJarvisAuthored(CURATED_KIT)).toBe(false);
    expect(isJarvisAuthored('---\nauthoredBy: "jarvis-on-the-fly"\n---\n')).toBe(true);
  });
});

describe("extractJsonObject", () => {
  it("parses a bare JSON object", () => {
    expect(extractJsonObject(JSON.stringify(GUARD_STEP))).toEqual(GUARD_STEP);
  });
  it("parses JSON inside ```json fences", () => {
    expect(extractJsonObject("```json\n" + JSON.stringify(GUARD_STEP) + "\n```")).toEqual(
      GUARD_STEP,
    );
  });
  it("parses the first object even with surrounding prose + nested braces", () => {
    const reply = `Here is the step:\n${JSON.stringify({ ...GUARD_STEP, body: "Use {x}" })}\nDone!`;
    expect(extractJsonObject(reply)).toMatchObject({ body: "Use {x}" });
  });
  it("returns undefined for empty / non-JSON", () => {
    expect(extractJsonObject(undefined)).toBeUndefined();
    expect(extractJsonObject("no json here")).toBeUndefined();
    expect(extractJsonObject("{ broken")).toBeUndefined();
  });
});

describe("buildRewritePrompt", () => {
  it("includes the op, intent, and the current recipe", () => {
    const p = buildRewritePrompt("CURRENT-RECIPE-TEXT", "add_step", "add a guard step");
    expect(p).toContain("add_step");
    expect(p).toContain("add a guard step");
    expect(p).toContain("CURRENT-RECIPE-TEXT");
    expect(p).toContain("ONLY a single JSON object");
    expect(p).toContain('"before"');
    expect(buildRewritePrompt("X", "tighten_criteria", "stricter")).toContain('"doneWhen"');
  });
});

describe("applyMutationProposal", () => {
  it("applies a valid rewrite, snapshotting BEFORE the write", async () => {
    const deps = makeDeps();
    const res = await applyMutationProposal(INPUT, deps);
    expect(res).toMatchObject({ applied: true, reason: "applied" });
    expect(res.archivePath).toBeTruthy();
    // snapshot must precede the write
    expect(deps.calls.indexOf("snapshot")).toBeLessThan(deps.calls.indexOf("write"));
  });

  it("skips a missing recipe (no snapshot, no rewrite)", async () => {
    const deps = makeDeps({ loadKitText: async () => null });
    const res = await applyMutationProposal(INPUT, deps);
    expect(res.reason).toBe("recipe-missing");
    expect(deps.calls).not.toContain("snapshot");
    expect(deps.calls).not.toContain("rewrite");
  });

  it("refuses a curated (non-jarvis) recipe before any rewrite or write", async () => {
    const deps = makeDeps({ loadKitText: async () => ({ path: "/k", text: CURATED_KIT }) });
    const res = await applyMutationProposal(INPUT, deps);
    expect(res.reason).toBe("curated-skip");
    expect(deps.calls).not.toContain("snapshot");
    expect(deps.calls).not.toContain("rewrite");
    expect(deps.calls).not.toContain("write");
  });

  it("keeps the original when the rewrite is empty (snapshot taken, no write)", async () => {
    const deps = makeDeps({ rewrite: async () => undefined });
    const res = await applyMutationProposal(INPUT, deps);
    expect(res.reason).toBe("rewrite-empty");
    expect(deps.calls).toContain("snapshot");
    expect(deps.calls).not.toContain("write");
  });

  it.each([
    [{ title: "x" }, "the new step needs a title and a body"],
    [{ title: "x", body: "return:" }, "the new step starts with a directive: return:"],
    [{ title: "x", body: "Do.\n\n### 2. More\n\nAnd." }, "the new text changes the list of steps"],
    [{ ...GUARD_STEP, before: 3 }, "the new step cannot stand at place 3 of 2"],
  ])("keeps the original when the new step does not fit: %j", async (reply, error) => {
    const deps = makeDeps({ rewrite: async () => JSON.stringify(reply) });
    const res = await applyMutationProposal(INPUT, deps);
    expect(res).toMatchObject({ applied: false, reason: "rewrite-invalid", errors: [error] });
    expect(deps.calls).not.toContain("write");
  });

  it("keeps the original when the recipe would fail validateRecipeSpec", async () => {
    const text = JARVIS_KIT.replace("tags: [demo]", "tags: []");
    const deps = makeDeps({ loadKitText: async () => ({ path: "/k", text }) });
    const res = await applyMutationProposal(INPUT, deps);
    expect(res).toMatchObject({
      reason: "rewrite-invalid",
      errors: ["tags must be a non-empty array"],
    });
    expect(deps.calls).not.toContain("write");
  });

  it("applies no other kind of change", async () => {
    const deps = makeDeps();
    const res = await applyMutationProposal({ ...INPUT, op: "remove_step" }, deps);
    expect(res).toMatchObject({
      reason: "rewrite-invalid",
      errors: ['"remove_step" is not applied automatically'],
    });
    expect(deps.calls).not.toContain("rewrite");
  });

  it("reports author-rejected when the write refuses", async () => {
    const deps = makeDeps({ write: async () => ({ ok: false, note: "changed meanwhile" }) });
    const res = await applyMutationProposal(INPUT, deps);
    expect(res.reason).toBe("author-rejected");
    expect(res.applied).toBe(false);
  });

  it("writes the loaded text with the change in it, whatever else the reply says", async () => {
    let written: string[] = [];
    const deps = makeDeps({
      rewrite: async () => JSON.stringify({ ...GUARD_STEP, slug: "hijacked-slug" }),
      write: async (...args) => {
        written = args;
        return { ok: true, note: "written" };
      },
    });
    const res = await applyMutationProposal(INPUT, deps);
    expect(res.applied).toBe(true);
    expect(written).toEqual([
      "/k/demo-recipe/kit.md",
      JARVIS_KIT.replace(
        "### 1. Step one",
        "\n### 1. Verify preconditions\n\nCheck inputs before acting.\n\n### 2. Step one",
      ),
      JARVIS_KIT,
    ]);
  });
});

// U1 (2026-06): after a self-apply rewrite is persisted, the matcher's in-memory
// kit index must be dropped so the NEXT turn re-reads the rewritten recipe (else
// the autonomous edit would only take effect after a process restart or an
// unrelated dir-mtime change). recipe-apply owns this invalidation so it holds
// regardless of which write injection persisted it.
describe("applyMutationProposal — matcher cache invalidation", () => {
  beforeEach(() => invalidateSpy.mockClear());
  afterEach(() => invalidateSpy.mockClear());

  it("a successful apply invalidates the matcher index cache exactly once", async () => {
    const res = await applyMutationProposal(INPUT, makeDeps());
    expect(res.applied).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it("a missing recipe never invalidates the cache (no write, no re-scan)", async () => {
    const res = await applyMutationProposal(INPUT, makeDeps({ loadKitText: async () => null }));
    expect(res.reason).toBe("recipe-missing");
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it("a curated-skip never invalidates the cache", async () => {
    const res = await applyMutationProposal(
      INPUT,
      makeDeps({ loadKitText: async () => ({ path: "/k", text: CURATED_KIT }) }),
    );
    expect(res.reason).toBe("curated-skip");
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it("an author-rejected apply does NOT invalidate the cache (no spurious re-scan)", async () => {
    const res = await applyMutationProposal(
      INPUT,
      makeDeps({ write: async () => ({ ok: false, note: "rejected" }) }),
    );
    expect(res.applied).toBe(false);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it("an invalid rewrite does NOT invalidate the cache", async () => {
    const res = await applyMutationProposal(
      INPUT,
      makeDeps({ rewrite: async () => JSON.stringify({ slug: "demo-recipe", title: "x" }) }),
    );
    expect(res.reason).toBe("rewrite-invalid");
    expect(invalidateSpy).not.toHaveBeenCalled();
  });
});

// SS4: a jarvis-authored kit whose step 2 ("Act") is the struggling step we sharpen.
const JARVIS_TWO_STEP = `---
schema: "kit/1.0"
slug: "demo-recipe"
title: "Demo"
summary: "A demo recipe"
version: "1.2.0"
owner: "globalcaos"
authoredBy: jarvis-on-the-fly
tags: [demo]
parallelism:
  groups:
    - [0]
    - [1]
---

# Demo

## Steps

### 1. Setup
Prepare the inputs.

### 2. Act
Do the flaky thing.
`;

const STEP_REWRITE_INPUT: ApplyProposalInput = {
  recipeId: "demo-recipe",
  op: "rewrite_step_text",
  intent: "sharpen the struggling step",
  rationale:
    'step 2 "Act" failed 8/10 (80%) (dominant failure: timeout) — sharpen its instruction text',
  payload: { stepIndex: 1, stepTitle: "Act", dominantKind: "timeout", failureRate: 0.8 },
};

const IMPROVED_BODY =
  "Do the thing. If it has not responded within the budget, wait and retry once before failing; verify the result is non-empty.";

describe("buildStepRewritePrompt", () => {
  it("includes the step title, body, dominant kind, and the failure message", () => {
    const p = buildStepRewritePrompt("Do the flaky thing.", "Act", "timeout", "step timed out");
    expect(p).toContain("Act");
    expect(p).toContain("Do the flaky thing.");
    expect(p).toContain("timeout");
    expect(p).toContain("step timed out");
    // It must ask for ONLY the rewritten step body (prose), not a whole RecipeSpec.
    expect(p).toMatch(/only the (rewritten|improved) step/i);
  });
});

describe("applyMutationProposal — rewrite_step_text branch", () => {
  function makeStepDeps(
    over: Partial<ApplyDeps> & { calls?: string[] } = {},
  ): ApplyDeps & { calls: string[]; written: { text?: string } } {
    const calls = over.calls ?? [];
    const written: { text?: string } = {};
    return {
      calls,
      written,
      loadKitText:
        over.loadKitText ??
        (async () => {
          calls.push("load");
          return { path: "/k/demo-recipe/recipe.md", text: JARVIS_TWO_STEP };
        }),
      snapshot:
        over.snapshot ??
        (async () => {
          calls.push("snapshot");
          return "/archive/demo-recipe-2026.md";
        }),
      // unused on the step path but required by the type:
      rewrite: over.rewrite ?? (async () => undefined),
      // Use key-presence (not `??`) so an explicit `rewriteStep: undefined` is
      // honored — that is exactly the "no rewriteStep dep wired" case under test.
      rewriteStep:
        "rewriteStep" in over
          ? over.rewriteStep
          : async () => {
              calls.push("rewriteStep");
              return IMPROVED_BODY;
            },
      write:
        over.write ??
        (async (_path, next) => {
          calls.push("write");
          written.text = next;
          return { ok: true, note: "written v1.2.1" };
        }),
      log: over.log,
    };
  }

  it("rewrites ONLY the struggling step's body, snapshotting before the write", async () => {
    const deps = makeStepDeps();
    const res = await applyMutationProposal(STEP_REWRITE_INPUT, deps);
    expect(res).toMatchObject({ applied: true, reason: "applied" });
    expect(deps.calls.indexOf("snapshot")).toBeLessThan(deps.calls.indexOf("write"));
    expect(deps.written.text).toBe(JARVIS_TWO_STEP.replace("Do the flaky thing.", IMPROVED_BODY));
  });

  it("still sharpens a recipe whose title was written on two lines", async () => {
    const text = JARVIS_TWO_STEP.replace(/^title:.*$/m, 'title: "Demo\\nrecipe"');
    const deps = makeStepDeps({ loadKitText: async () => ({ path: "/k", text }) });
    const res = await applyMutationProposal(STEP_REWRITE_INPUT, deps);
    expect(res).toMatchObject({ applied: true });
    expect(deps.written.text).toBe(text.replace("Do the flaky thing.", IMPROVED_BODY));
  });

  it("refuses a curated (non-jarvis) recipe before any rewrite or write", async () => {
    const deps = makeStepDeps({
      loadKitText: async () => ({ path: "/k", text: CURATED_KIT }),
    });
    const res = await applyMutationProposal(STEP_REWRITE_INPUT, deps);
    expect(res.reason).toBe("curated-skip");
    expect(deps.calls).not.toContain("snapshot");
    expect(deps.calls).not.toContain("rewriteStep");
    expect(deps.calls).not.toContain("write");
  });

  it("keeps the original when rewriteStep returns nothing (snapshot taken, no write)", async () => {
    const deps = makeStepDeps({ rewriteStep: async () => undefined });
    const res = await applyMutationProposal(STEP_REWRITE_INPUT, deps);
    expect(res.reason).toBe("rewrite-empty");
    expect(deps.calls).toContain("snapshot");
    expect(deps.calls).not.toContain("write");
  });

  it("skips the branch (rewrite-empty) when no rewriteStep dep is wired", async () => {
    const deps = makeStepDeps({ rewriteStep: undefined });
    const res = await applyMutationProposal(STEP_REWRITE_INPUT, deps);
    expect(res.reason).toBe("rewrite-empty");
    expect(deps.calls).not.toContain("write");
  });

  it("keeps the original when the step is out of range (bad stepIndex)", async () => {
    const deps = makeStepDeps();
    const res = await applyMutationProposal(
      { ...STEP_REWRITE_INPUT, payload: { stepIndex: 9 } },
      deps,
    );
    expect(res.reason).toBe("rewrite-invalid");
    expect(deps.calls).not.toContain("write");
  });

  it("refuses a proposal about a step that stands elsewhere by now, before it asks the model", async () => {
    const deps = makeStepDeps();
    const res = await applyMutationProposal(
      { ...STEP_REWRITE_INPUT, payload: { stepIndex: 0, stepTitle: "Act" } },
      deps,
    );
    expect(res).toMatchObject({
      reason: "rewrite-invalid",
      errors: ['step 1 is "Setup" now, the proposal is about "Act"'],
    });
    expect(deps.calls).not.toContain("rewriteStep");
  });

  it.each([
    [
      "uses: another-recipe\n\nDo it.",
      "the new text starts with a directive: uses: another-recipe",
    ],
    ["**Tools:** exec\n\nDo it.", "the new text starts with a directive: **Tools:** exec"],
    ["Do it.\n\n### 3. And more\n\nMore.", "the new text changes the list of steps"],
  ])("refuses a reply that is more than the words of the step: %j", async (reply, error) => {
    const deps = makeStepDeps({ rewriteStep: async () => reply });
    const res = await applyMutationProposal(STEP_REWRITE_INPUT, deps);
    expect(res).toMatchObject({ reason: "rewrite-invalid", errors: [error] });
    expect(deps.calls).not.toContain("write");
  });
});

// A recipe as people keep them: per-step limits, composition, a schedule, a version that moved on, and a section after
// the last step.
const RICH_RECIPE = `---
schema: "kit/1.0"
slug: "demo-recipe"
title: "Demo"
summary: "A demo recipe"
version: "2.3.4"
owner: "globalcaos"
authoredBy: jarvis-on-the-fly
tags: [demo]
params:
  topic: { type: "string", required: true }
---

# Demo

## Steps

### 1. Gather

uses: gather-sources

**Done when:** three sources are listed

Gather sources on {{topic}}.

### 2. Act

allow-tools: read, grep
max-tokens: 2000

**Tools:** read, grep
**Done when:** the report names every file it read, and
each claim has a line number

Do the flaky thing.

Then write the report.

## Constraints

- Never write outside the report.
`;

describe("applyMutationProposal: what a rewrite of one step may touch", () => {
  const OLD_PROSE = "Do the flaky thing.\n\nThen write the report.";
  const act = (over: Partial<ApplyProposalInput["payload"]> = {}): ApplyProposalInput => ({
    ...STEP_REWRITE_INPUT,
    payload: { stepIndex: 1, stepTitle: "Act", dominantKind: "timeout", ...over },
  });
  async function run(o: { text?: string; answer?: string; input?: ApplyProposalInput } = {}) {
    const seen: { prose: string[]; written: Array<string | undefined> } = {
      prose: [],
      written: [],
    };
    const res = await applyMutationProposal(o.input ?? act(), {
      loadKitText: async () => ({ path: "/k/recipe.md", text: o.text ?? RICH_RECIPE }),
      snapshot: async () => "/archive/demo-recipe.md",
      rewrite: async () => undefined,
      rewriteStep: async (prose) => {
        seen.prose.push(prose);
        return o.answer ?? IMPROVED_BODY;
      },
      write: async (_path, next) => {
        seen.written.push(next);
        return { ok: true };
      },
    });
    return { res, ...seen };
  }

  it("replaces the step's prose and keeps every other character of the recipe", async () => {
    const { res, prose, written } = await run();
    expect(res).toMatchObject({ applied: true, reason: "applied" });
    expect(prose).toEqual([OLD_PROSE]);
    expect(written).toEqual([RICH_RECIPE.replace(OLD_PROSE, IMPROVED_BODY)]);
  });

  it.each([
    ["was renamed", RICH_RECIPE.replace("### 2. Act", "### 2. Report"), undefined],
    ["holds only directives", RICH_RECIPE.replace(OLD_PROSE, ""), undefined],
    ["comes back with a directive on top", RICH_RECIPE, `uses: other-recipe\n\n${IMPROVED_BODY}`],
    ["comes back with a step of its own", RICH_RECIPE, `${IMPROVED_BODY}\n\n### 3. More\n\nx`],
  ])("writes nothing when the step %s", async (_what, text, answer) => {
    const { res, written } = await run({ text, answer });
    expect(res).toMatchObject({ applied: false, reason: "rewrite-invalid" });
    expect(res.errors?.length).toBe(1);
    expect(written).toEqual([]);
  });
});

describe("applyMutationProposal: a snapshot that fails", () => {
  it("without a snapshot nothing is written, and the caller hears why", async () => {
    const deps = makeDeps({
      snapshot: async () => {
        throw new Error("ENOSPC: no space left on device");
      },
    });
    const res = await applyMutationProposal(INPUT, deps);
    expect(res).toMatchObject({ applied: false, reason: "snapshot-failed" });
    expect(res.errors?.[0]).toContain("ENOSPC");
    expect(deps.calls).not.toContain("rewrite");
    expect(deps.calls).not.toContain("write");
  });
});

describe("isJarvisAuthored: only the frontmatter counts", () => {
  const curated = (body: string) => `---\nslug: "guide"\nowner: "someone"\n---\n\n${body}`;
  it.each([
    ["an example in the text", curated("Mark yours like this:\n\nauthoredBy: jarvis-on-the-fly\n")],
    ["an example in a code fence", curated("```yaml\nauthoredBy: jarvis\n```\n")],
    [
      "a mention in the summary",
      '---\nslug: "guide"\nsummary: "how authoredBy: jarvis works"\n---\n\nx',
    ],
    ["a file without frontmatter", "# Guide\n\nauthoredBy: jarvis-on-the-fly\n"],
  ])("%s does not make a curated recipe ours", (_what, text) => {
    expect(isJarvisAuthored(text)).toBe(false);
  });

  it("the field in the frontmatter does, also with Windows line endings", () => {
    expect(isJarvisAuthored(RICH_RECIPE)).toBe(true);
    expect(isJarvisAuthored(RICH_RECIPE.replaceAll("\n", "\r\n"))).toBe(true);
  });
});
