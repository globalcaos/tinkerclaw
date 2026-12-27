import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import {
  skillMdToRecipeSpec,
  buildBridgedKitMd,
  assertNoSymlink,
  BRIDGED_AUTHORED_BY,
  BRIDGED_SKILLS_DIRNAME,
} from "../cc-skills-bridge.js";
import { validateRecipeSpec } from "../recipe-author.js";
import {
  parseEarlyExitDirective,
  parseKitStepsAndParallelism,
  parseUsesDirective,
} from "../recipe-runner.js";

// A minimal but realistic Claude-Code SKILL.md: YAML frontmatter (name +
// description) followed by a documented numbered procedure.
const GOOD_SKILL = `---
name: deploy-check
description: "Verify a deploy is healthy before promoting it to prod."
trigger: /deploy-check
---

# Deploy Check

Run this after a release lands on staging.

## Steps

### 1. Read the release manifest
Open the manifest and note the target version.

### 2. Run the smoke suite
Execute the smoke tests against staging.

### 3. Promote or roll back
If green, promote; otherwise roll back.
`;

// Same shape but the procedure is documented as a "Step N -" heading form,
// which CC skills (e.g. graphify) commonly use.
const STEP_DASH_SKILL = `---
name: graphify-lite
description: Turn a folder into a knowledge graph.
---

# Graphify Lite

### Step 0 - Clone the repo
Clone the target repository locally.

### Step 1 - Extract entities
Run the extractor over the files.

### Step 2 - Build the graph
Assemble nodes and edges into a graph.
`;

describe("skillMdToRecipeSpec", () => {
  it("transpiles a SKILL.md with 3 numbered steps into a 3-step RecipeSpec", () => {
    const spec = skillMdToRecipeSpec(GOOD_SKILL);
    expect(spec.slug).toBe("deploy-check");
    expect(spec.summary).toBe("Verify a deploy is healthy before promoting it to prod.");
    expect(spec.steps).toHaveLength(3);
    expect(spec.steps.map((s) => s.title)).toEqual([
      "Read the release manifest",
      "Run the smoke suite",
      "Promote or roll back",
    ]);
  });

  it("infers steps from `Step N -` headings too", () => {
    const spec = skillMdToRecipeSpec(STEP_DASH_SKILL);
    expect(spec.slug).toBe("graphify-lite");
    expect(spec.steps.map((s) => s.title)).toEqual([
      "Clone the repo",
      "Extract entities",
      "Build the graph",
    ]);
  });

  it("slugifies a name with spaces / mixed case", () => {
    const md = GOOD_SKILL.replace("name: deploy-check", "name: Deploy Check Pro");
    const spec = skillMdToRecipeSpec(md);
    expect(spec.slug).toBe("deploy-check-pro");
  });
});

// Its samples hold numbered headings and a shell comment; none of them is a step or the title.
const SKILL_WITH_SAMPLES = `---
name: write-guide
description: Write a guide with numbered sections.
---

\`\`\`bash
# fetch the template first
\`\`\`

### 1. Draft
Start from this sample:

\`\`\`markdown
### 1. Overview
## 2) Details
### Step 3 - Closing
\`\`\`

### 2. Review
- in a list:
    ~~~
    text
### 7. Not a step
    ~~~
Read it once more.
`;

describe("headings inside code samples", () => {
  it("are not steps, and the sample stays in its step", () => {
    const spec = skillMdToRecipeSpec(SKILL_WITH_SAMPLES);
    expect(spec.steps.map((s) => s.title)).toEqual(["Draft", "Review"]);
    expect(spec.steps[0].body).toContain("### 1. Overview\n## 2) Details\n### Step 3 - Closing");
    expect(spec.steps[1].body).toContain("Read it once more.");
  });

  it("do not give the recipe its title", () => {
    expect(skillMdToRecipeSpec(SKILL_WITH_SAMPLES).title).toBe("Write Guide");
  });

  it("do not split the recipe again when it runs", () => {
    const spec = skillMdToRecipeSpec(SKILL_WITH_SAMPLES);
    expect(validateRecipeSpec(spec).errors).toEqual([]);
    const { steps } = parseKitStepsAndParallelism(buildBridgedKitMd(spec));
    expect(steps.map((s) => s.title)).toEqual(["Draft", "Review"]);
  });

  it("a fence that is never closed does not swallow the steps after it", () => {
    const spec = skillMdToRecipeSpec(GOOD_SKILL.replace("Open the manifest", "```\nOpen it"));
    expect(spec.steps).toHaveLength(3);
  });
});

describe("headings inside a code sample", () => {
  const withSample = `---
name: changelog
description: Write a changelog entry.
---

\`\`\`bash
# not the title
\`\`\`

# Changelog

### 1. Copy the form
Use this form:

~~~~markdown
### Step 1 - Example heading
\`\`\`
### 1. Another example
~~~~

### 2. Fill it in
\`\`\`one line of code\`\`\`
Describe what a user notices.

### 3. Send it
To the reviewer.
`;

  it("are part of the step, not steps of their own", () => {
    const spec = skillMdToRecipeSpec(withSample);
    expect(spec.title).toBe("Changelog");
    expect(spec.steps.map((s) => s.title)).toEqual(["Copy the form", "Fill it in", "Send it"]);
    expect(spec.steps[0].body).toContain("### Step 1 - Example heading");
    expect(spec.steps[0].body).toContain("### 1. Another example");
  });

  it("stay part of the step for the runner", () => {
    const spec = skillMdToRecipeSpec(withSample);
    expect(validateRecipeSpec(spec).errors).toEqual([]);
    const parsed = parseKitStepsAndParallelism(buildBridgedKitMd(spec));
    expect(parsed.steps.map((s) => s.title)).toEqual(["Copy the form", "Fill it in", "Send it"]);
  });
});

it("reads a file with Windows line endings like any other", () => {
  expect(skillMdToRecipeSpec(GOOD_SKILL.replaceAll("\n", "\r\n"))).toEqual(
    skillMdToRecipeSpec(GOOD_SKILL),
  );
});

// FORK 2026-12-22 (bug id skill-saved-on-windows-refused)
describe("a SKILL.md saved by another editor", () => {
  it.each([
    ["with Windows line ends", GOOD_SKILL.replaceAll("\n", "\r\n")],
    ["with a byte order mark", `\uFEFF${GOOD_SKILL}`],
    ["with both, and an empty line first", `\uFEFF\r\n${GOOD_SKILL.replaceAll("\n", "\r\n")}`],
  ])("gives the same recipe: %s", (_what, text) => {
    expect(skillMdToRecipeSpec(text)).toEqual(skillMdToRecipeSpec(GOOD_SKILL));
  });
});

describe("what the import keeps of the procedure", () => {
  const skill = (body: string) => `---\nname: demo-skill\ndescription: A demo.\n---\n${body}`;
  const titles = (md: string) => skillMdToRecipeSpec(md).steps.map((s) => s.title);

  it("puts what the skill says before its first step on top of that step", () => {
    const [first, second] = skillMdToRecipeSpec(GOOD_SKILL).steps;
    expect(first.body).toContain("Run this after a release lands on staging.");
    expect(first.body).toContain("Open the manifest and note the target version.");
    expect(first.body).not.toMatch(/# Deploy Check|## Steps/);
    expect(second.body).toBe("Execute the smoke tests against staging.");
  });

  it("does not take a heading quoted in a code block for a step", () => {
    const md = skill(
      "\n### 1. Write the report\n```md\n### 1. Summary\n### 2. Risks\n```\n\n### 2. Send it\nMail it.\n",
    );
    const spec = skillMdToRecipeSpec(md);
    expect(spec.steps.map((s) => s.title)).toEqual(["Write the report", "Send it"]);
    // A numbered heading kept in a sample gets a space in front, so no reader takes it for a step.
    expect(spec.steps[0].body).toBe("```md\n ### 1. Summary\n ### 2. Risks\n```");
    expect(validateRecipeSpec(spec).errors).toEqual([]);
    expect(parseKitStepsAndParallelism(buildBridgedKitMd(spec)).steps.map((s) => s.title)).toEqual([
      "Write the report",
      "Send it",
    ]);
  });

  it("orders the steps by their numbers, unless the numbers repeat", () => {
    expect(titles(skill("### 2. Second\nb\n### 1. First\na\n"))).toEqual(["First", "Second"]);
    expect(
      titles(skill("### 1. Plan\na\n### 2. Check\nb\n### 1. Build\nc\n### 2. Test\nd\n")),
    ).toEqual(["Plan", "Check", "Build", "Test"]);
  });

  it("keeps imported text from being read as the runner's own directives", () => {
    const md = buildBridgedKitMd(
      skillMdToRecipeSpec(
        skill(
          "### 1. List\nReturn:\n- the files\n### 2. Reuse\nuses: other-kit\n### 3. End\nTell them.\n",
        ),
      ),
    );
    const { steps } = parseKitStepsAndParallelism(md);
    expect(steps.map((s) => parseEarlyExitDirective(s.body))).toEqual([false, false, false]);
    expect(parseUsesDirective(steps[1].body)).toBeUndefined();
    expect(steps[0].body).toContain("Return:\n- the files");
  });
});

describe("bridge output passes the real validators", () => {
  it("produces a RecipeSpec that validateRecipeSpec accepts", () => {
    const spec = skillMdToRecipeSpec(GOOD_SKILL);
    const v = validateRecipeSpec(spec);
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
  });

  it("round-trips through buildBridgedKitMd + the runner parser, tagged tinker-bridge", () => {
    const spec = skillMdToRecipeSpec(GOOD_SKILL);
    const md = buildBridgedKitMd(spec);
    expect(md).toContain('schema: "kit/1.0"');
    expect(md).toContain('authoredBy: "tinker-bridge"');
    expect(md).not.toContain('authoredBy: "jarvis-on-the-fly"');
    const parsed = parseKitStepsAndParallelism(md);
    expect(parsed.steps.map((s) => s.title)).toEqual([
      "Read the release manifest",
      "Run the smoke suite",
      "Promote or roll back",
    ]);
  });

  it("reads back only the steps of a skill whose top headings are its steps", () => {
    const spec = skillMdToRecipeSpec(`---
name: deploy-check
description: |
  Verify a deploy is healthy.
  ## 1. Before it goes to prod
---

# 1. Read the release manifest
Open the manifest.

# 2. Run the smoke suite
Execute the smoke tests.
`);
    expect(validateRecipeSpec(spec).errors).toEqual([]);
    expect(spec.title).toBe("Deploy Check");
    const parsed = parseKitStepsAndParallelism(buildBridgedKitMd(spec));
    expect(parsed.steps.map((s) => s.title)).toEqual([
      "Read the release manifest",
      "Run the smoke suite",
    ]);
  });

  it("exports the tinker-bridge authorship constant + scan dir name", () => {
    expect(BRIDGED_AUTHORED_BY).toBe("tinker-bridge");
    expect(BRIDGED_SKILLS_DIRNAME).toBe("bridged-skills");
  });
});

describe("malformed SKILL.md is rejected before any write", () => {
  it("throws when frontmatter is absent", () => {
    expect(() => skillMdToRecipeSpec("# Just a heading\nno frontmatter here")).toThrow(
      /frontmatter/i,
    );
  });

  it("throws when name is missing", () => {
    const md = `---\ndescription: "has a desc but no name"\n---\n\n### 1. Do\nbody`;
    expect(() => skillMdToRecipeSpec(md)).toThrow(/name/i);
  });

  it("throws when description is missing", () => {
    const md = `---\nname: no-desc\n---\n\n### 1. Do\nbody`;
    expect(() => skillMdToRecipeSpec(md)).toThrow(/description/i);
  });

  it("throws when no procedure / steps can be inferred", () => {
    const md = `---\nname: empty-proc\ndescription: "does nothing documented"\n---\n\n# Empty\n\nThis skill has prose but no numbered procedure.`;
    expect(() => skillMdToRecipeSpec(md)).toThrow(/step/i);
  });

  it("rejects a name that cannot produce a safe slug", () => {
    const md = `---\nname: "../../etc/passwd"\ndescription: "evil"\n---\n\n### 1. Do\nbody`;
    expect(() => skillMdToRecipeSpec(md)).toThrow(/slug/i);
  });
});

describe("symlink-safety (Risk 6: imported content must never follow symlinks)", () => {
  it("assertNoSymlink passes for a regular file path", async () => {
    await expect(assertNoSymlink(__filename)).resolves.toBeUndefined();
  });

  // The kernel reads `link/../x` next to the link's target; the text of the path says next to the link.
  it("assertNoSymlink rejects `..`, which can hide a symlink segment", async () => {
    const os = await import("node:os");
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccbridge-"));
    try {
      await fs.mkdir(path.join(dir, "elsewhere", "deep"), { recursive: true });
      await fs.writeFile(path.join(dir, "elsewhere", "SKILL.md"), GOOD_SKILL, "utf8");
      await fs.symlink(path.join(dir, "elsewhere", "deep"), path.join(dir, "link"));
      const sneaky = `${dir}/link/../SKILL.md`;
      expect(await fs.readFile(sneaky, "utf8")).toBe(GOOD_SKILL); // follows the link
      await expect(assertNoSymlink(sneaky, dir)).rejects.toThrow(/\.\./);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("assertNoSymlink rejects a path whose final component is a symlink", async () => {
    const os = await import("node:os");
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ccbridge-"));
    const real = path.join(dir, "real-SKILL.md");
    const link = path.join(dir, "link-SKILL.md");
    await fs.writeFile(real, GOOD_SKILL, "utf8");
    await fs.symlink(real, link);
    try {
      await expect(assertNoSymlink(link)).rejects.toThrow(/symlink/i);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// FORK 2026-12-22 (bug id symlink-hidden-by-dot-dot)
describe("assertNoSymlink reads the path as the system will", () => {
  let dir: string;
  let sandbox: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ccbridge-")));
    sandbox = path.join(dir, "sandbox");
    fs.mkdirSync(path.join(dir, "outside", "folder"), { recursive: true });
    fs.mkdirSync(sandbox);
    fs.writeFileSync(path.join(dir, "outside", "SKILL.md"), "outside");
    fs.writeFileSync(path.join(sandbox, "SKILL.md"), "inside");
    fs.writeFileSync(path.join(sandbox, "notes..md"), "inside");
    fs.symlinkSync(path.join(dir, "outside", "folder"), path.join(sandbox, "link"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("rejects a way out through a symlink and '..'", async () => {
    const file = `${sandbox}/link/../SKILL.md`; // by hand: path.join would take the '..' out
    expect(fs.readFileSync(file, "utf8")).toBe("outside");
    await expect(assertNoSymlink(file, sandbox)).rejects.toThrow(/refusing/);
    await expect(assertNoSymlink(file)).rejects.toThrow(/refusing/);
  });

  it("rejects a symlinked folder inside the path", async () => {
    await expect(assertNoSymlink(`${sandbox}/link/SKILL.md`, sandbox)).rejects.toThrow(/symlink/);
  });

  it.each(["SKILL.md", "/./SKILL.md", "notes..md", "not-there-yet.md"])(
    "passes a path that stays where it says: %s",
    async (name) => {
      await expect(assertNoSymlink(`${sandbox}/${name}`, sandbox)).resolves.toBeUndefined();
    },
  );
});
