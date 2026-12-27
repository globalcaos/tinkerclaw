/**
 * FORK 2026-06-01: prefrontal/cc-skills-bridge — import a Claude-Code SKILL.md
 * as a kit/1.0 recipe (Upgrade 11, external recipe acquisition).
 *
 * Journey kits are already a near-native fetch (`recipe-rpcs.ts` search/install).
 * Claude-Code skills are a DIFFERENT shape — `SKILL.md` (YAML frontmatter
 * `name`/`description` + a documented procedure in the body) plus loose scripts.
 * This adapter reads that SKILL.md, infers an ordered step list from the body,
 * and transpiles it to a `RecipeSpec`, which is then run through the EXISTING
 * `recipe-author.ts` validators (`validateRecipeSpec` + `buildRecipeMd`) so the
 * phantom-step and slug-traversal guards apply for free. We do NOT fork those
 * validators.
 *
 * Trust posture (see improvement_notes U11 risk a): bridged recipes are marked
 * `authoredBy: "tinker-bridge"` so they are distinguishable / low-trust vs the
 * curated `globalcaos/*` set. We retag the buildRecipeMd output rather than fork
 * buildRecipeMd.
 *
 * Symlink-safety (risk b / Risk 6): `RecipeStore.resolveSandboxPath` blocks `../`
 * but NOT symlinks (`RecipeStore.writeKitFiles` refuses those before it writes).
 * Imported content is untrusted, so any SKILL.md path we read
 * from disk must be vetted with `assertNoSymlink` first — a symlinked SKILL.md
 * (or a symlinked component anywhere in its path) is rejected, never followed.
 *
 * Pure transpile here (no fs except the symlink probe): `skillMdToRecipeSpec` +
 * `buildBridgedKitMd` are unit-testable. The recipe.install RPC writes the file;
 * the matcher indexes it with the other installed recipes.
 *
 * See bible subagents-and-recipes.md (recipe/1.0 spec + sandbox enforcement).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { buildRecipeMd, oneLine, type RecipeSpec, type RecipeStepSpec } from "./recipe-author.js";
import { splitFrontmatter } from "./recipe-text.js";

/** Authorship tag stamped on every bridged recipe (low-trust / distinguishable). */
export const BRIDGED_AUTHORED_BY = "tinker-bridge";

/**
 * Sub-directory (under the kit install sandbox) where bridged SKILL.md imports
 * land. It stands where a downloaded recipe has its owner, so it is the first part
 * of their reference: `bridged-skills/<slug>`.
 */
export const BRIDGED_SKILLS_DIRNAME = "bridged-skills";

/**
 * Step-heading forms a CC SKILL.md commonly documents a procedure with:
 *   "### 1. Title"           (canonical kit form)
 *   "### Step 1 - Title"     (graphify-style)
 *   "### Step 1: Title"
 *   "## 2) Title"
 * The leading number is captured for ordering; the trailing text is the title.
 */
const STEP_HEADING_RE = /^#{1,6}\s+(?:step\s+)?(\d+)\s*[.):-]\s+(.+?)[ \t]*$/gim;

/**
 * Convert a SKILL.md `name` into a traversal-safe kit slug. We only lowercase,
 * collapse whitespace/underscores to single hyphens, and drop everything that
 * is not `[a-z0-9-]`. We deliberately DO NOT try to "rescue" a name like
 * `../../etc` into something safe-looking — the final slug is re-checked by
 * `validateRecipeSpec`'s SLUG_RE, and a name that can't produce a valid slug
 * throws (so a malicious name can never silently become a different dir).
 */
function slugifyName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Title-case a slug-ish name into a human kit title (fallback when no `# H1`). */
function humanizeName(name: string): string {
  const cleaned = name.trim().replace(/[-_]+/g, " ").replace(/\s+/g, " ");
  return cleaned
    .split(" ")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ")
    .trim();
}

/**
 * Derive matcher tags from the skill's name + description. The matcher scores
 * against `tags`, so we seed it with the name tokens and a few description
 * keywords; `buildRecipeMd` folds these (lowercased, deduped) into the frontmatter.
 */
function deriveTags(name: string, description: string, trigger?: string): string[] {
  const tags = new Set<string>();
  const add = (raw: string) => {
    const v = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "");
    if (v.length >= 3) tags.add(v);
  };
  for (const tok of name.split(/[\s_-]+/)) add(tok);
  if (trigger) for (const tok of trigger.replace(/^\//, "").split(/[\s_-]+/)) add(tok);
  for (const tok of description.split(/[\s.,;:()/-]+/).slice(0, 12)) add(tok);
  // Always tag the provenance so bridged recipes are filterable.
  tags.add(BRIDGED_AUTHORED_BY);
  return [...tags];
}

/** `text` with every closed code fence blanked out, every other character at its place: a heading in there is sample text. */
function withoutCodeFences(text: string): string {
  let out = text;
  let open: { mark: string; at: number } | null = null;
  for (const m of text.matchAll(/^[ \t]*(`{3,}|~{3,})(.*)$/gm)) {
    const [line, mark, rest] = m;
    if (!open) {
      // A backtick after the opening marks means inline code, not a fence.
      if (mark[0] === "~" || !rest.includes("`")) {
        open = { mark, at: m.index };
      }
    } else if (mark.startsWith(open.mark) && rest.trim() === "") {
      const end = m.index + line.length;
      out = out.slice(0, open.at) + out.slice(open.at, end).replace(/[^\n]/g, " ") + out.slice(end);
      open = null;
    }
  }
  return out;
}

/** What a skill says before its first step, without its title and a bare "## Steps" above the steps. */
function introOf(text: string): string {
  const h1 = /^#\s+.*$/m.exec(withoutCodeFences(text));
  const untitled = h1 ? text.slice(0, h1.index) + text.slice(h1.index + h1[0].length) : text;
  return untitled.replace(/(?:^|\n)#{1,6}\s[^\n]*\s*$/, "").trim();
}

/**
 * The runner reads directives (`return:`, `uses:`, `model:` …) off the top of a step body, up to the
 * first line of prose. In an imported skill "Return: the file list" is prose, so a sentence goes first.
 */
function asProse(text: string): string {
  return /^\s*(?:[a-z-]+:|invoke\s+skill:)/i.test(text) ? `Do the following.\n\n${text}` : text;
}

/**
 * Extract the body section after the frontmatter, then split it into ordered
 * steps using STEP_HEADING_RE. The text BETWEEN one step heading and the next
 * becomes that step's body. Numbering drives the order (headings may be `0`-based
 * like graphify's `Step 0`, which we normalise to a contiguous 1..N sequence);
 * a skill that numbers its parts apart (1, 2, 1, 2) keeps its document order.
 * What the skill says before the first step goes on top of that step.
 */
function inferStepsFromBody(body: string): RecipeStepSpec[] {
  // Capture each heading's match-start (line start of the "### …" line) and the
  // offset just after the heading line (where the step body begins). A heading
  // quoted inside a code fence is an example, not a step.
  const headings: Array<{ num: number; title: string; headingAt: number; bodyAt: number }> = [];
  for (const m of withoutCodeFences(body).matchAll(STEP_HEADING_RE)) {
    headings.push({
      num: parseInt(m[1], 10),
      title: m[2].trim(),
      headingAt: m.index,
      bodyAt: m.index + m[0].length,
    });
  }
  if (headings.length === 0) return [];

  // They are captured in document order; a step's body runs from just after its
  // heading line to the start of the next heading line (or end of body).
  const steps = headings.map((h, i) => {
    const end = i + 1 < headings.length ? headings[i + 1].headingAt : body.length;
    // A numbered heading that is still here belongs to a code sample. The runner looks for headings at the
    // start of any line, so a space keeps the sample in its step.
    const stepBody = body
      .slice(h.bodyAt, end)
      .replace(/^(?=#{1,6}\s+\d+\.\s)/gm, " ")
      .trim();
    return {
      num: h.num,
      title: h.title,
      // A step must have a non-empty body to pass validateRecipeSpec; fall back to
      // the title as a one-line instruction when the skill documented only a
      // heading (still executable, just terse).
      body: asProse(stepBody) || `Perform: ${h.title}`,
    };
  });
  if (new Set(steps.map((s) => s.num)).size === steps.length) {
    steps.sort((a, b) => a.num - b.num);
  }
  const intro = introOf(body.slice(0, headings[0].headingAt));
  if (intro) {
    // It becomes part of a step body: a numbered heading in one of its samples gets the same space.
    const opening = intro.replace(/^(?=#{1,6}\s+\d+\.\s)/gm, " ");
    steps[0].body = `The skill opens with this:\n\n${opening}\n\n${steps[0].body}`;
  }
  return steps.map(({ title, body: stepBody }) => ({ title, body: stepBody }));
}

/**
 * Transpile a Claude-Code SKILL.md (frontmatter + documented procedure) into a
 * RecipeSpec. Throws on a malformed skill (no frontmatter, missing name/description,
 * no inferable steps, or a name that can't yield a traversal-safe slug) so the
 * caller never writes a non-recipe to disk. The returned spec is NOT yet
 * validated against `validateRecipeSpec` — callers MUST run it through that (and
 * `buildBridgedKitMd`) before persisting, matching recipe-author's split.
 */
export function skillMdToRecipeSpec(skillMdText: string): RecipeSpec {
  if (typeof skillMdText !== "string" || !skillMdText.trim()) {
    throw new Error("cc-skills-bridge: empty SKILL.md");
  }
  // FORK 2026-12-22 (bug id `skill-saved-on-windows-refused`): splitFrontmatter gives one line end to all that follows,
  // the recipe we write included; trimStart leaves nothing in front of the header (an empty line, a byte order mark).
  const { yaml, body } = splitFrontmatter(skillMdText.trimStart());
  if (yaml === null) {
    throw new Error("cc-skills-bridge: SKILL.md has no YAML frontmatter (--- … ---)");
  }
  let parsed: Record<string, unknown> | null;
  try {
    parsed = parseYaml(yaml) as Record<string, unknown> | null;
  } catch (err) {
    throw new Error(
      `cc-skills-bridge: SKILL.md frontmatter is not valid YAML: ${(err as Error).message}`,
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("cc-skills-bridge: SKILL.md frontmatter did not parse to an object");
  }

  const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
  const description = typeof parsed.description === "string" ? parsed.description.trim() : "";
  const trigger = typeof parsed.trigger === "string" ? parsed.trigger.trim() : undefined;

  if (!name) throw new Error("cc-skills-bridge: SKILL.md frontmatter missing `name`");
  if (!description) {
    throw new Error("cc-skills-bridge: SKILL.md frontmatter missing `description`");
  }

  // Reject path-traversal / separator characters in the name OUTRIGHT rather
  // than silently sanitizing them away — `../../etc/passwd` must error, not
  // quietly become slug `etcpasswd` (which would mask intent and could collide
  // with a curated owner/slug). The slug is the on-disk dir name (Risk 6).
  if (/[\\/]|\.\./.test(name)) {
    throw new Error(
      `cc-skills-bridge: SKILL.md name ${JSON.stringify(name)} contains path-traversal characters — refusing to derive a slug`,
    );
  }

  const slug = slugifyName(name);
  if (!slug) {
    throw new Error(
      `cc-skills-bridge: SKILL.md name ${JSON.stringify(name)} did not yield a safe slug`,
    );
  }

  const steps = inferStepsFromBody(body);
  if (steps.length === 0) {
    throw new Error(
      "cc-skills-bridge: no numbered procedure / steps found in SKILL.md body (need `### N. …` or `### Step N - …` headings)",
    );
  }

  // Prefer the body's own `# H1` for a nicer title, else humanize the name. A numbered
  // one is a step, and as a title it would become a step again.
  const h1 = /^#\s+(?!\s*\d+\.\s)(.+?)\s*$/m.exec(withoutCodeFences(body));
  const title = h1 ? h1[1].trim() : humanizeName(name);

  return {
    slug,
    title,
    summary: oneLine(description),
    tags: deriveTags(name, description, trigger),
    category: "operations",
    steps,
  };
}

/**
 * Build the kit/1.0 markdown for a bridged spec, reusing `buildRecipeMd` and then
 * retagging `authoredBy` from recipe-author's default ("jarvis-on-the-fly") to
 * `tinker-bridge` so the provenance is honest. We retag the single frontmatter line
 * rather than fork buildRecipeMd.
 */
export function buildBridgedKitMd(spec: RecipeSpec): string {
  const md = buildRecipeMd(spec);
  return md.replace(/^authoredBy:.*$/m, `authoredBy: ${JSON.stringify(BRIDGED_AUTHORED_BY)}`);
}

/**
 * Reject a path whose final component (or any ancestor) is a symbolic link.
 * Imported SKILL.md content is untrusted; `resolveSandboxPath` stops `../` but a
 * symlink could still point outside the sandbox / at sensitive files. We probe
 * with `lstat` (which does NOT follow the link) on every path segment from the
 * importing root down to the file, and throw if any is a symlink. Callers pass
 * the absolute path of the SKILL.md they are about to read/import. A `..` is
 * refused: `path.resolve` would drop the segment before it, and with it a link.
 */
export async function assertNoSymlink(absPath: string, stopAt?: string): Promise<void> {
  if (!path.isAbsolute(absPath)) {
    throw new Error(`cc-skills-bridge: assertNoSymlink needs an absolute path: ${absPath}`);
  }
  // FORK 2026-12-22 (bug id `symlink-hidden-by-dot-dot`): path.resolve() takes `link/..` out as text, so the walk below never
  // saw `link`; the system follows the link first and then goes up, out of the sandbox. No import path needs a `..`.
  if (absPath.split(/[\\/]/).includes("..")) {
    throw new Error(`cc-skills-bridge: refusing ".." in import path: ${absPath}`);
  }
  const resolvedStop = stopAt ? path.resolve(stopAt) : path.parse(absPath).root;
  let cur = path.resolve(absPath);
  // Walk the leaf and each ancestor up to (but not including) the stop boundary.
  while (cur !== resolvedStop) {
    let st: Awaited<ReturnType<typeof fs.lstat>> | undefined;
    try {
      st = await fs.lstat(cur);
    } catch {
      // Missing intermediate dir: nothing to follow there, keep walking up.
    }
    if (st?.isSymbolicLink()) {
      throw new Error(`cc-skills-bridge: refusing to follow symlink in import path: ${cur}`);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}
