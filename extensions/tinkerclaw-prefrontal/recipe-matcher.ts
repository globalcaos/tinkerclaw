/**
 * FORK 2026-05-16 (matching half of the smart router); upgraded 2026-05-29.
 *
 * The execution half (recipe-runner.ts) consumes parallelism.groups and fans out
 * subagents. The matcher fires automatically at turn start (before_prompt_build)
 * so Jarvis never has to remember to invoke a recipe.
 *
 * 2026-05-29 upgrades (the user's "best way of finding the right recipe" + compose):
 *   - FUZZY scoring: stemming + prefix + edit-distance-1 token matching, so
 *     "debugging the crash" matches the `debug` kit even though no literal token
 *     is shared. Lexical-only used to silently NO-MATCH on paraphrases.
 *   - CONFIDENCE: matchRecipes reports none | low | high so the hook can decide
 *     between seeding silently, surfacing alternatives, or prompting authoring.
 *   - COMPOSITION: a kit's frontmatter `composes: [slug, ...]` pulls those kits'
 *     steps into the merged plan (cycle-guarded) — recipes built from recipes.
 *   - PROVENANCE: seedPlanFromPrompt returns the full match detail so the hook
 *     can emit searched/matched/merged/authored trail events to the panel.
 *
 * Matching stays LOCAL and fast (no Journey network call per turn).
 *
 * See bible subagents-and-kits.md + tool-loop.md.
 */
import { statSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { emitEvent } from "openclaw/plugin-sdk/fork-telemetry";
import { parse as parseYaml } from "yaml";
import { isActivePlan } from "./plan-store.js";
import { publishRecipeIndex } from "./recipe-index-publish.js";
import {
  collectInstalledTargetsSync,
  collectRecipeTargetsSync,
  declaredSlug,
  LOCAL_OWNER,
  readFirstCandidate,
  readRecipeText,
  type RecipeFileTarget,
} from "./recipe-locate.js";
import { parseKitStepsAndParallelism, resolveRecipeOverlayDir } from "./recipe-runner.js";
import { splitFrontmatter } from "./recipe-text.js";
import type { EmbedFn } from "./semantic-matcher.js";

export interface RecipeIndexEntry {
  slug: string;
  /**
   * Canonical kit owner. Combined with `slug` it forms the `owner/slug` recipeId
   * the fitness store (recipe-fitness.loadRecipeFitness) keys by exactly. Author-
   * owned kits default to 'globalcaos' (the same currentOwner constant used at
   * index.ts + recipe-rpcs.ts); a kit's frontmatter `owner:` overrides it. An
   * installed recipe goes by its folder instead, for `owner` and for `slug`.
   */
  owner: string;
  /** Installed under `<owner>/<slug>`, so that is the reference the runner loads it by (see recipeRef). */
  installed?: true;
  title: string;
  summary: string;
  tags: string[];
  /**
   * Anti-triggers (frontmatter `antiTriggers:` / `whenNotToUse:`) — the "When NOT
   * to use" discipline from addyosmani/agent-skills, ported to the matcher. Each
   * entry is a phrase/word whose EXACT presence in the prompt subtracts from the
   * base lexical score, so a recipe can suppress itself on look-alike prompts
   * (e.g. `code-review-5pass` anti-triggering "quick look" to yield to `code-review`).
   * Matching is exact-only (no fuzzy) so an anti-trigger never fires by accident.
   */
  /** Optional: an entry built elsewhere (tests, older producers) may omit it. */
  antiTriggers?: string[];
  /** Other kit slugs this kit composes (frontmatter `composes:`). */
  composes: string[];
  /**
   * FORK 2026-10-09: frontmatter `category:` / `subdivision:` (the library's shelf,
   * e.g. coding/review). Not scored; carried through so the published catalog
   * (recipe-index-publish.ts) can list recipes by shelf for Claude Code sessions.
   */
  category?: string;
  subdivision?: string;
  /** Absolute path to the kit.md, for lazy step parsing on a match. */
  path: string;
}

/** The reference that runs this recipe: what is not installed belongs to the local owner, whoever its text names. */
export function recipeRef(entry: RecipeIndexEntry): string {
  return `${entry.installed ? entry.owner : LOCAL_OWNER}/${entry.slug}`;
}

export interface RecipeMatch {
  entry: RecipeIndexEntry;
  score: number;
}

export type MatchConfidence = "none" | "low" | "high";

export interface MatchResult {
  matches: RecipeMatch[];
  confidence: MatchConfidence;
}

export interface MergedPlan {
  intent: string;
  steps: Array<{ title: string }>;
  kitRefs: string[];
  /** Slugs pulled in via `composes:` expansion (subset of kitRefs). */
  composedFrom: string[];
}

const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "to",
  "of",
  "in",
  "on",
  "for",
  "with",
  "is",
  "are",
  "was",
  "be",
  "this",
  "that",
  "it",
  "i",
  "you",
  "we",
  "my",
  "me",
  "can",
  "could",
  "would",
  "should",
  "do",
  "does",
  "please",
  "need",
  "want",
  "how",
  "what",
  "why",
  "when",
  "get",
  "got",
  "now",
  "make",
  "let",
  "lets",
]);

function tokenize(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(
    (t) => t.length > 2 && !STOPWORDS.has(t),
  );
}

/** Lightweight stemmer — strips the common English inflections that broke
 * lexical matching ("debugging"→"debug", "tests"→"test", "fixes"→"fix"). */
function stemUncached(t: string): string {
  return t
    .replace(/(ization|isation)$/, "ize")
    .replace(/(ing|edly|ed|ly|es|s)$/, "")
    .replace(/(er|or)$/, "");
}

// FORK 2026-11-29: the matcher stems every prompt token against every recipe token, on every prompt (three
// regexes each, the largest share of the hook's own time). The stem of a word never changes: memoized, bounded.
const STEM_MEMO_MAX = 50_000;
const stemMemo = new Map<string, string>();
function stem(t: string): string {
  let s = stemMemo.get(t);
  if (s === undefined) {
    s = stemUncached(t);
    if (stemMemo.size >= STEM_MEMO_MAX) {
      stemMemo.clear();
    }
    stemMemo.set(t, s);
  }
  return s;
}

/** Edit distance ≤1 check (cheap early-exit), for typo/inflection tolerance. */
function withinEdit1(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (la > lb) i++;
    else if (lb > la) j++;
    else {
      i++;
      j++;
    }
  }
  if (i < la || j < lb) edits++;
  return edits <= 1;
}

/** Fuzzy token match: equality, shared stem, prefix (len≥4), or edit-distance-1
 * (len≥5). The graduated rules avoid false hits on tiny tokens. */
export function tokenMatches(promptTok: string, kitTok: string): boolean {
  if (promptTok === kitTok) return true;
  const ps = stem(promptTok);
  const ks = stem(kitTok);
  if (ps === ks && ps.length >= 3) return true;
  if (promptTok.length >= 4 && kitTok.length >= 4) {
    if (promptTok.startsWith(kitTok) || kitTok.startsWith(promptTok)) return true;
  }
  if (promptTok.length >= 5 && kitTok.length >= 5 && withinEdit1(ps, ks)) return true;
  return false;
}

function anyTokenMatches(promptTokens: string[], kitTok: string): boolean {
  return promptTokens.some((pt) => tokenMatches(pt, kitTok));
}

/**
 * FORK 2026-11-29: what one prompt's scoring reuses across the catalog. `anyTokenMatches` depends only on the
 * prompt's tokens and the recipe word, and the same words recur across recipes; a recipe's title and summary
 * tokens depend only on the entry, which the index cache keeps between prompts.
 */
type PromptScoring = {
  lowPrompt: string;
  promptTokens: Set<string>;
  tokenList: string[];
  anyMatch: Map<string, boolean>;
};
const kitTokens = new WeakMap<RecipeIndexEntry, { title: string[]; summary: string[] }>();
function kitTokensOf(kit: RecipeIndexEntry): { title: string[]; summary: string[] } {
  let t = kitTokens.get(kit);
  if (!t) {
    t = { title: tokenize(kit.title), summary: tokenize(kit.summary) };
    kitTokens.set(kit, t);
  }
  return t;
}
function promptScoring(prompt: string, promptTokens: Set<string>): PromptScoring {
  return {
    lowPrompt: prompt.toLowerCase(),
    promptTokens,
    tokenList: [...promptTokens],
    anyMatch: new Map(),
  };
}
function anyMatchCached(p: PromptScoring, kitTok: string): boolean {
  let m = p.anyMatch.get(kitTok);
  if (m === undefined) {
    m = anyTokenMatches(p.tokenList, kitTok);
    p.anyMatch.set(kitTok, m);
  }
  return m;
}

let cache: { sig: string; index: RecipeIndexEntry[] } | null = null;

/** Drop the in-memory index cache (call after authoring a kit on the fly). */
export function invalidateRecipeIndexCache(): void {
  cache = null;
}

/**
 * Scan ONE `<dir>/<slug>/{recipe.md,kit.md}` tree into RecipeIndexEntry rows.
 * Missing dir → []. DUAL-READ (rename migration 2026-06-02): a definition file
 * is `recipe.md` in the new layout, `kit.md` in the legacy layout. We probe
 * recipe.md FIRST per slug-dir, then fall back to kit.md, so newly authored
 * recipes win and old kit.md definitions keep loading without an on-disk move.
 */
async function scanRecipeTargets(
  targets: Array<RecipeFileTarget & { owner?: string }>,
): Promise<RecipeIndexEntry[]> {
  // The library layout (which files are recipes, what slug each carries, how
  // deep to look) is owned by recipe-locate.ts and shared with the runner's
  // loader and the read RPC — FORK 2026-09-02, after the third sighting of the
  // "resolver stops at <slug>/recipe.md" class (scanner 2026-08-22, then the
  // runner's loadRecipeText and prefrontal.recipe.read on 2026-09-02).
  const index: RecipeIndexEntry[] = [];
  for (const { slug, candidates, owner } of targets) {
    const file = await readFirstCandidate({ slug, candidates });
    if (!file) {
      continue; // not a recipe dir (no recipe.md or kit.md)
    }
    const { path, text } = file;
    const { yaml } = splitFrontmatter(text);
    if (yaml === null) {
      continue;
    }
    let parsed: Record<string, unknown> | null;
    try {
      parsed = parseYaml(yaml) as Record<string, unknown> | null;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    // FORK 2026-09-02: recipe/1.0 playbooks declare their matchable phrases as
    // `triggers:` (kit/1.0 says `tags:`). Only `tags` was scored, so `feature`,
    // `debug` and `refactor` matched on title+summary alone and every coding
    // prompt came back confidence:"low". Fold both lists into the scored tags.
    const strings = (v: unknown): string[] =>
      Array.isArray(v) ? (v as unknown[]).filter((t): t is string => typeof t === "string") : [];
    const tags = [...new Set([...strings(parsed.tags), ...strings(parsed.triggers)])];
    const composes = Array.isArray(parsed.composes)
      ? (parsed.composes as unknown[]).filter((t): t is string => typeof t === "string")
      : [];
    // `antiTriggers:` is canonical; `whenNotToUse:` is an accepted alias so the
    // frontmatter reads naturally next to the human "When NOT to use" body section.
    const antiRaw = Array.isArray(parsed.antiTriggers)
      ? parsed.antiTriggers
      : Array.isArray(parsed.whenNotToUse)
        ? parsed.whenNotToUse
        : [];
    const antiTriggers = (antiRaw as unknown[]).filter((t): t is string => typeof t === "string");
    index.push({
      slug: owner ? slug : (declaredSlug(text) ?? slug),
      // Frontmatter `owner:` wins; author-owned kits default to 'globalcaos' (the
      // same constant used at index.ts:currentOwner + recipe-rpcs.ts), so the
      // fitness lookup below hits the exact `owner/slug` recipeId key.
      owner: owner ?? (typeof parsed.owner === "string" ? parsed.owner : LOCAL_OWNER),
      ...(owner ? { installed: true as const } : {}),
      title: typeof parsed.title === "string" ? parsed.title : slug,
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      tags,
      antiTriggers,
      composes,
      ...(typeof parsed.category === "string" && parsed.category
        ? { category: parsed.category }
        : {}),
      ...(typeof parsed.subdivision === "string" && parsed.subdivision
        ? { subdivision: parsed.subdivision }
        : {}),
      path,
    });
  }
  return index;
}

/** A folder of recipes in any layout of the library, or the folder of the installed ones (`<owner>/<slug>/`). */
export type RecipeRoot = string | { installed: string };

/**
 * FORK 2026-10-06 (Broca retrieval v2): the roots the matcher scans after the shipped
 * recipes dir: what is installed (downloads and imported skills), then the overlay
 * (`<OPENCLAW_HOME>/recipes`). Turn hook and both RPCs call this, not their own list.
 * Collision rule (the owner's ruling 2026-10-06): the overlay recipe wins over a shipped or
 * installed one of the same slug, as it does in the runner; `loadRecipeIndex` applies it.
 */
export function recipeIndexExtraDirs(recipeInstallSandbox: string): RecipeRoot[] {
  return [{ installed: recipeInstallSandbox }, resolveRecipeOverlayDir()];
}

/**
 * Load the matcher's catalog. Scans `ownRecipesDir` plus any `extraDirs` (the
 * installed recipes and the overlay, see recipeIndexExtraDirs), so installed recipes
 * are matchable alongside the curated ones. The first dir's entry wins on a slug
 * collision (an installed recipe never shadows a curated kit of the same slug —
 * own-kits scan first), EXCEPT the overlay root
 * (`resolveRecipeOverlayDir()`): an overlay recipe is the owner's override and beats
 * a shipped or installed one of the same slug, matching the runner's read order. Each
 * such collision logs one line when the index is built. The cache key is the
 * combined mtime signature of every scanned dir, so a write to ANY of them
 * invalidates the cache (a missing dir contributes a stable "x" so its later
 * creation also busts the cache).
 */
export async function loadRecipeIndex(
  ownRecipesDir: string,
  extraDirs: RecipeRoot[] = [],
  log?: { info?: (m: string) => void },
): Promise<RecipeIndexEntry[]> {
  const dirs = [ownRecipesDir, ...extraDirs];
  // FORK 2026-09-02: the cache key used to be the ROOT dir's mtime, which does not
  // move when a file INSIDE a category folder is rewritten — the live gateway kept
  // scoring the old text of `coding/feature.md` until the root was touched. Key
  // the cache on every recipe file's (path, mtime, size) instead; the walk is a
  // few dozen readdir/stat calls, cheap next to a model turn.
  // FORK 2026-11-29: the check runs on every prompt and usually finds nothing changed. It used to await one
  // readdir per directory and one stat per candidate in sequence (69 ms on the Spark for 308 recipes, each call a
  // round trip behind whatever else holds the loop). The same reads, synchronous: a few ms, same signature.
  const scans: Array<{ dir: RecipeRoot; targets: RecipeFileTarget[] }> = [];
  const sigParts: string[] = [];
  for (const d of dirs) {
    const targets =
      typeof d === "string"
        ? collectRecipeTargetsSync(d)
        : collectInstalledTargetsSync(d.installed);
    scans.push({ dir: d, targets });
    for (const t of targets) {
      for (const c of t.candidates) {
        let st: ReturnType<typeof statSync> | undefined;
        try {
          st = statSync(c, { throwIfNoEntry: false });
        } catch {
          st = undefined; // EACCES and the like: try the next filename, as before
        }
        if (st) {
          sigParts.push(`${c}:${st.mtimeMs}:${st.size}`);
          break;
        }
      }
    }
  }
  const sig = sigParts.join("|");
  if (cache && cache.sig === sig) {
    return cache.index;
  }

  // own-recipes first so an installed one cannot shadow a curated recipe.
  const overlayRoot = resolvePath(resolveRecipeOverlayDir());
  const bySlug = new Map<string, { entry: RecipeIndexEntry; overlay: boolean }>();
  for (const { dir, targets } of scans) {
    const overlay = typeof dir === "string" && resolvePath(dir) === overlayRoot;
    for (const entry of await scanRecipeTargets(targets)) {
      const held = bySlug.get(entry.slug);
      if (!held) {
        bySlug.set(entry.slug, { entry, overlay });
      } else if (overlay && !held.overlay) {
        log?.info?.(
          `[recipe-matcher] slug collision "${entry.slug}": overlay ${entry.path} wins over ${held.entry.path}`,
        );
        bySlug.set(entry.slug, { entry, overlay });
      }
    }
  }
  const index = [...bySlug.values()].map((v) => v.entry);
  cache = { sig, index };
  // FORK 2026-10-09: a REBUILT catalog is published for Claude Code sessions
  // (`<stateDir>/prefrontal/recipe-index.json`, recipe-index-publish.ts). Fire-and-
  // forget: not awaited on the turn's hot path, never throws (the publisher swallows
  // and logs), and a cache hit above returned before reaching here, so the file only
  // moves when the catalog did.
  void publishRecipeIndex(index, { log });
  return index;
}

/**
 * FORK 2026-06 (Upgrade 1): a per-recipe fitness lookup. Returns the recipe's
 * empirical Laplace-smoothed successRate (0..1) for a slug, or undefined when the
 * recipe has no fitness record yet. Injected by the caller so the matcher stays
 * decoupled from the engram store (no native-dep bundle pull — same pattern as the
 * J13 EmbedFn). The matcher reads fitness through this seam only.
 */
export type FitnessLookup = (slug: string) => number | undefined;

/**
 * FORK 2026-06 (Upgrade 1): convert an empirical successRate into a NON-NEGATIVE
 * score boost. Recipe selection prefers empirically-better recipes, but the
 * matcher must never BURY a lexically-relevant recipe just because its fitness is
 * low — demoting a poor recipe is recipe-evolution's job, not the selector's. So:
 *   - undefined / unknown fitness            → 0 (no opinion, base preserved)
 *   - successRate <= NEUTRAL (0.5)           → 0 (floor preserved, no demotion)
 *   - successRate  > NEUTRAL                 → a small, bounded, monotone boost
 * This guarantees `base + delta >= base` (base lexical weights are the floor) while
 * a proven recipe still outranks an equally-relevant unproven one.
 */
export const FITNESS_NEUTRAL = 0.5;
export const FITNESS_MAX_BOOST = 3;
export function fitnessFeedbackDelta(successRate: number | undefined): number {
  if (typeof successRate !== "number" || !Number.isFinite(successRate)) return 0;
  if (successRate <= FITNESS_NEUTRAL) return 0; // floor — never demote a relevant recipe
  // Map (0.5, 1.0] linearly onto (0, FITNESS_MAX_BOOST], rounded to an integer so
  // the boost lives on the same scale as the lexical tag/title/summary weights.
  const scaled = ((successRate - FITNESS_NEUTRAL) / (1 - FITNESS_NEUTRAL)) * FITNESS_MAX_BOOST;
  return Math.min(FITNESS_MAX_BOOST, Math.round(scaled));
}

/**
 * FORK 2026-06-01 (U12): a per-recipe MARKETPLACE-rating lookup. Returns the
 * recipe's already-computed marketplace popularity bonus (recipe-marketplace.ts
 * ratingBonus, in [0, 2]) for a slug, or undefined when the marketplace has no
 * metadata. Injected by the caller so the matcher stays decoupled from the
 * marketplace's network/cache layer (same seam pattern as FitnessLookup).
 */
export type RatingLookup = (slug: string) => number | undefined;

/**
 * FORK 2026-06-01 (U12): the matcher's CLAMPED rating contribution. Discovery
 * popularity is the WEAKEST signal — it must never override genuine relevance or
 * the empirical-fitness feedback — so a recipe's raw marketplace bonus (0..2) is
 * re-clamped here into a tiny ±0.2 band that only breaks ties between otherwise
 * equally-relevant recipes. A neutral/absent rating contributes 0.
 *
 * PRECEDENCE (composed in scoreRecipe, lowest-to-highest authority of the FLOOR):
 *   base (lexical) → feedback (empirical fitness, integer 0..3, floor-preserving)
 *   → rating (popularity, ±0.2, tie-breaker only).
 * So a strong-fitness proven recipe still dominates a merely-popular one, and a
 * lexical mismatch can never be rescued by popularity alone.
 */
export const RATING_CLAMP = 0.2;
export function ratingScoreDelta(rating: number | undefined): number {
  if (typeof rating !== "number" || !Number.isFinite(rating)) return 0;
  // ratingBonus is in [0, MAX_RATING_BONUS=2]; map onto [-RATING_CLAMP,
  // +RATING_CLAMP] centered on the 1.0 midpoint so a below-average recipe is
  // gently demoted and an above-average one gently promoted, both within ±0.2.
  const centered = (rating - 1) / 1; // [-1, +1]
  return Math.max(-RATING_CLAMP, Math.min(RATING_CLAMP, centered * RATING_CLAMP));
}

/**
 * Score a kit against the prompt. Tag hits weigh most (hand-curated trigger
 * surface), then title, then summary. Multi-word tags match as a phrase
 * substring; single-word tags + title/summary words match FUZZILY (stem /
 * prefix / edit-1) so paraphrases and inflections still score.
 *
 * FORK 2026-06 (Upgrade 1): an optional `feedback` lookup adds the recipe's
 * empirical-fitness boost AFTER the lexical base is computed (post-base-score),
 * with the lexical base as a FLOOR — see fitnessFeedbackDelta. Omitted → pure
 * lexical scoring (the historical behaviour, byte-identical).
 *
 * FORK 2026-06-01 (U12): an optional `rating` lookup adds a CLAMPED (±0.2)
 * marketplace-popularity tie-breaker LAST, so precedence is base → feedback →
 * rating (see ratingScoreDelta). Omitted → no rating perturbation.
 */
export function scoreRecipe(
  prompt: string,
  promptTokens: Set<string>,
  kit: RecipeIndexEntry,
  feedback?: FitnessLookup,
  rating?: RatingLookup,
): number {
  return withRating(relevanceOf(promptScoring(prompt, promptTokens), kit, feedback), kit, rating);
}

/** The score before the rating. Whether a recipe matches, and how surely, is decided on this one. */
function relevanceOf(p: PromptScoring, kit: RecipeIndexEntry, feedback?: FitnessLookup): number {
  let score = 0;
  const { lowPrompt, promptTokens } = p;
  const toks = kitTokensOf(kit);
  for (const tag of kit.tags) {
    const tl = tag.toLowerCase();
    if (tl.includes(" ")) {
      if (lowPrompt.includes(tl)) score += 5; // exact phrase tag
      continue;
    }
    if (promptTokens.has(tl)) {
      score += 3;
    } // exact single-word tag hit
    else if (anyMatchCached(p, tl)) {
      score += 2;
    } // fuzzy tag hit
  }
  for (const tok of toks.title) {
    if (promptTokens.has(tok)) {
      score += 2;
    } else if (anyMatchCached(p, tok)) {
      score += 1;
    }
  }
  for (const tok of toks.summary) {
    if (anyMatchCached(p, tok)) {
      score += 1;
    }
  }
  // Anti-triggers subtract from the BASE lexical score (exact-only, no fuzzy) so a
  // recipe can yield to a better-fit sibling on look-alike prompts. Symmetric with
  // the positive tag weights (phrase −5, single word −3). Part of the lexical floor,
  // applied BEFORE the feedback/rating deltas (which only ever add ≥0).
  for (const anti of kit.antiTriggers ?? []) {
    const al = anti.toLowerCase();
    if (al.includes(" ")) {
      if (lowPrompt.includes(al)) score -= 5; // exact phrase anti-trigger
    } else if (promptTokens.has(al)) {
      score -= 3; // exact single-word anti-trigger
    }
  }
  if (score <= 0) {
    return score; // a good history does not make a recipe fit a prompt that has no word for it
  }
  // PRECEDENCE base → feedback → rating:
  // 1) Post-base-score empirical-fitness boost (base is the floor; delta is >= 0).
  // Key fitness by the EXACT canonical `owner/slug` recipeId so the store hits its
  // exact-key branch, not the lossy bare-slug suffix scan (which cross-pollutes
  // when two owners share a slug). Ratings stay keyed by bare slug.
  if (feedback) score += fitnessFeedbackDelta(feedback(kit.owner + "/" + kit.slug));
  return score;
}

/** 2) Clamped marketplace-rating tie-breaker LAST (±0.2 — weakest signal): it orders what matched, no more. */
function withRating(relevance: number, kit: RecipeIndexEntry, rating?: RatingLookup): number {
  if (rating) {
    return relevance + ratingScoreDelta(rating(kit.slug));
  }
  return relevance;
}

const DEFAULT_THRESHOLD = 3;
const DEFAULT_MAX_KITS = 3;

export function matchRecipes(
  prompt: string,
  index: RecipeIndexEntry[],
  opts?: { threshold?: number; max?: number; feedback?: FitnessLookup; rating?: RatingLookup },
): RecipeMatch[] {
  return matchRecipesDetailed(prompt, index, opts).matches;
}

/** Like matchRecipes but also classifies confidence — used by the turn hook to
 * decide seed-silently vs surface-alternatives vs prompt-authoring.
 * FORK 2026-06 (Upgrade 1): an optional `feedback` lookup boosts proven recipes
 * (post-base-score, base as floor — see scoreRecipe). FORK 2026-06-01 (U12): an
 * optional `rating` lookup adds a clamped (±0.2) popularity tie-breaker LAST
 * (precedence base → feedback → rating). Both omitted → pure lexical. */
export function matchRecipesDetailed(
  prompt: string,
  index: RecipeIndexEntry[],
  opts?: { threshold?: number; max?: number; feedback?: FitnessLookup; rating?: RatingLookup },
): MatchResult {
  const promptTokens = new Set(tokenize(prompt));
  const threshold = opts?.threshold ?? DEFAULT_THRESHOLD;
  const max = opts?.max ?? DEFAULT_MAX_KITS;
  const scoring = promptScoring(prompt, promptTokens);
  const scored = index
    .map((entry) => ({ entry, relevance: relevanceOf(scoring, entry, opts?.feedback) }))
    .filter((m) => m.relevance >= threshold)
    .map(({ entry, relevance }) => ({
      entry,
      relevance,
      score: withRating(relevance, entry, opts?.rating),
    }))
    .sort((a, b) => b.score - a.score);
  const matches = scored.slice(0, max).map(({ entry, score }) => ({ entry, score }));

  let confidence: MatchConfidence = "none";
  if (matches.length > 0) {
    // The runner-up counts also when the caller asked for one result only.
    const [top, second = 0] = scored.map((m) => m.relevance);
    // High: a clear leader well above the bar. Low: barely over bar or a tie.
    confidence = top >= threshold + 3 && top - second >= 2 ? "high" : "low";
  }
  return { matches, confidence };
}

/**
 * Build a single merged plan from matched kits. Steps are concatenated in
 * match-rank order, deduped by normalized title. COMPOSITION: when a matched
 * kit declares `composes: [slug, ...]`, those kits' steps are pulled in too
 * (recipes built from recipes), cycle-guarded against infinite expansion.
 */
export async function buildMergedPlan(
  matches: RecipeMatch[],
  index?: RecipeIndexEntry[],
): Promise<MergedPlan> {
  const steps: Array<{ title: string }> = [];
  const seen = new Set<string>();
  const kitRefs: string[] = [];
  const composedFrom: string[] = [];
  const bySlug = new Map<string, RecipeIndexEntry>((index ?? []).map((e) => [e.slug, e]));
  const expanded = new Set<string>();

  const addStepsFrom = async (entry: RecipeIndexEntry, depth: number): Promise<void> => {
    if (expanded.has(entry.slug) || depth > 3) return;
    expanded.add(entry.slug);
    // Expand composed kits FIRST so their steps lead (a composite recipe reads
    // as: do sub-recipe A, then sub-recipe B, then my own steps).
    for (const subSlug of entry.composes) {
      const sub = bySlug.get(subSlug);
      if (sub && !expanded.has(sub.slug)) {
        composedFrom.push(sub.slug);
        if (!kitRefs.includes(sub.slug)) kitRefs.push(sub.slug);
        await addStepsFrom(sub, depth + 1);
      }
    }
    let text: string;
    try {
      text = await readRecipeText(entry.path);
    } catch {
      return;
    }
    const parsed = parseKitStepsAndParallelism(text);
    for (const s of parsed.steps) {
      const norm = s.title
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ") // letters of any script, with their marks
        .trim();
      if (seen.has(norm)) continue;
      seen.add(norm);
      steps.push({ title: s.title });
    }
  };

  for (const m of matches) {
    if (!kitRefs.includes(m.entry.slug)) kitRefs.push(m.entry.slug);
    await addStepsFrom(m.entry, 0);
  }

  const baseLabels = matches.map((m) => m.entry.title);
  const intent =
    matches.length === 1 && composedFrom.length === 0
      ? `${matches[0].entry.title}`
      : `Merged: ${baseLabels.join(" + ")}${composedFrom.length ? ` (composes ${composedFrom.join(", ")})` : ""}`;
  return { intent, steps, kitRefs, composedFrom };
}

export interface SeedPlanDeps {
  prompt: string;
  sessionKey: string;
  runId: string;
  ownRecipesDir: string;
  /** FORK 2026-06-01 (U11): additional catalog dirs scanned alongside ownRecipesDir
   * (recipeIndexExtraDirs) so installed recipes are matchable at turn start.
   * Omitted → own-kits only (historical behaviour). */
  extraKitDirs?: RecipeRoot[];
  planStore: {
    get: (sessionKey: string) => Promise<unknown | null>;
    set: (params: {
      sessionKey: string;
      intent: string;
      runId: string;
      kitRef?: string;
      steps: Array<{ title: string }>;
      /** The session's active plan stays, and the answer is null. */
      unlessActive: true;
    }) => Promise<unknown>;
  };
  log?: { info?: (m: string) => void; warn?: (m: string) => void };
  /** J13 semantic fallback: injected embed seam. Omit/undefined → lexical-only (default). */
  embed?: EmbedFn;
  /**
   * FORK 2026-06 (U1): per-recipe empirical-fitness lookup. When supplied, the
   * turn-start lexical match folds in each candidate's Laplace-smoothed
   * successRate boost (post-base-score, base as floor — see scoreRecipe). Omitted →
   * pure lexical scoring (historical behaviour). Built once per turn by the caller
   * (index.ts) via makeFitnessLookup so the matcher stays decoupled from the engram
   * store.
   */
  feedback?: FitnessLookup;
  /**
   * FORK 2026-06-01 (U12): per-recipe marketplace-rating lookup. When supplied, a
   * clamped (±0.2) popularity tie-breaker is added LAST (precedence base → feedback
   * → rating — see scoreRecipe). Omitted → no rating perturbation. Built once per turn
   * by the caller via makeRatingLookup over the warmed marketplace cache.
   */
  rating?: RatingLookup;
  /**
   * FORK 2026-10-06 (Broca retrieval v2, phase E): may a plan be seeded from this matched recipe? The caller decides from
   * the one ranked result per task: only a USE with high confidence seeds; an INSPIRE never does. A match it refuses seeds
   * nothing and is NOT a recipe gap. Omitted → every match may seed (the historical behaviour).
   */
  allowSeed?: (slug: string, confidence: MatchConfidence) => boolean;
}

export interface SeedPlanOutcome {
  seeded: boolean;
  intent?: string;
  stepCount?: number;
  kitRefs?: string[];
  composedFrom?: string[];
  /** All scored matches (for provenance trail). */
  /**
   * All scored matches. FORK 2026-08-28: `title` + `path` ride along so the turn hook can tell the
   * architect WHICH recipe is being used and link its .md — the index already resolves the absolute
   * path for lazy step parsing, so this carries an existing fact through rather than re-deriving it.
   */
  matches: Array<{ slug: string; score: number; title?: string; path?: string }>;
  confidence: MatchConfidence;
  /** Total kits scanned this turn (catalog size). */
  catalogSize: number;
  /** True when nothing cleared threshold — the authoring opportunity. */
  noMatch: boolean;
  /** Reason a seed was skipped despite matches (existing plan, etc.). */
  skipped?: string;
  /** J13: true when the semantic fallback lane actually ran this turn. */
  semanticInvoked?: boolean;
  /** J13: slugs recovered ONLY by the semantic lane (not in the lexical set). */
  recoveredBySemantic?: string[];
}

/**
 * Orchestration entry called from the before_prompt_build hook. Returns the
 * full outcome so the hook can emit provenance trails + inject guidance.
 * Never clobbers an active plan (running, or waiting for an answer).
 */
export async function seedPlanFromPrompt(deps: SeedPlanDeps): Promise<SeedPlanOutcome> {
  const snippet = deps.prompt.replace(/\s+/g, " ").trim().slice(0, 120);
  const empty = (over: Partial<SeedPlanOutcome>): SeedPlanOutcome => ({
    seeded: false,
    matches: [],
    confidence: "none",
    catalogSize: 0,
    noMatch: false,
    ...over,
  });

  // Never seed for a kit-completion re-injection (phantom plan-of-a-plan).
  if (deps.prompt.trimStart().startsWith("__KIT_DONE__")) {
    deps.log?.info?.(
      `[recipe-matcher] sessionKey=${deps.sessionKey} kit-completion re-injection (suppressed)`,
    );
    return empty({ skipped: "kit-completion" });
  }

  // Respect an active plan. This look only saves the matching; the write below checks again.
  let existing: unknown | null = null;
  try {
    existing = await deps.planStore.get(deps.sessionKey);
  } catch {
    existing = null;
  }
  if (isActivePlan(existing as { status?: string } | null)) {
    deps.log?.info?.(
      `[recipe-matcher] sessionKey=${deps.sessionKey} skipped — the session has an active plan`,
    );
    return empty({ skipped: "plan-in-progress" });
  }

  const index = await loadRecipeIndex(deps.ownRecipesDir, deps.extraKitDirs ?? [], deps.log);
  if (index.length === 0) {
    deps.log?.warn?.(`[recipe-matcher] no kits found in ${deps.ownRecipesDir}`);
    return empty({ skipped: "empty-catalog" });
  }

  // FORK 2026-06 (U1) + 2026-06-01 (U12): thread the injected fitness + rating
  // lookups into the lexical match so the turn-start seed prefers empirically-better
  // and (as a tie-break) more-popular recipes. Both omitted → pure lexical.
  const lexical = matchRecipesDetailed(deps.prompt, index, {
    feedback: deps.feedback,
    rating: deps.rating,
  });
  let matches = lexical.matches;
  let confidence = lexical.confidence;
  let semanticInvoked = false;
  let recoveredBySemantic: string[] = [];
  // J13 semantic fallback lane — runs ONLY when an embed seam was injected (gated default-OFF
  // in index.ts). Lexical stays the single owner of scoring; smartMatch short-circuits on a
  // clear lexical winner and falls back to lexical on any embed failure, so it can only
  // RECOVER matches the lexical lane missed, never drop one. Loaded lazily (dynamic import) to
  // avoid an import cycle (semantic-matcher imports types from this module).
  if (deps.embed) {
    try {
      const { smartMatch } = await import("./semantic-matcher.js");
      const smart = await smartMatch({
        lexical,
        prompt: deps.prompt,
        index,
        embed: deps.embed,
        log: deps.log,
      });
      matches = smart.matches;
      confidence = smart.confidence;
      semanticInvoked = smart.semanticInvoked;
      recoveredBySemantic = smart.recoveredBySemantic;
    } catch (err) {
      deps.log?.warn?.(
        `[recipe-matcher] semantic lane failed (lexical kept): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  // J13 / TINKER_UI_DESIGN_BIBLE/logging.md §4.12 `j.recipe.match` — ONE row per prompt that
  // actually reached the matcher (a kit-completion re-injection, an active plan or an empty
  // catalog returned above and writes nothing), emitted where the outcome is DECIDED rather than
  // at each return, so the closed label set can never drift from the branches below.
  //   label: no_match (nothing cleared threshold) · merged (several recipes, which
  //          buildMergedPlan composes into one plan) · matched (a single recipe)
  //   n1 = the winning score · n2 = the catalog size it was chosen from — exactly the pair J13's
  //   claim needs ("does the match rate rise as the library grows?").
  // The NO-MATCH journal line below prints a prompt snippet; this row never does (L4).
  emitEvent("j.recipe.match", {
    sessionKey: deps.sessionKey,
    runId: deps.runId,
    label: matches.length === 0 ? "no_match" : matches.length > 1 ? "merged" : "matched",
    n1: matches.reduce((best, m) => Math.max(best, m.score), 0),
    n2: index.length,
  });

  const matchSummary = matches.map((m) => ({
    slug: m.entry.slug,
    score: m.score,
    title: m.entry.title,
    path: m.entry.path,
  }));

  if (matches.length === 0) {
    deps.log?.warn?.(
      `[recipe-matcher] NO-MATCH sessionKey=${deps.sessionKey} prompt="${snippet}" (catalog=${index.length}) — recipe-gap; authoring offered`,
    );
    return empty({ catalogSize: index.length, noMatch: true });
  }

  if (deps.allowSeed) {
    const allow = deps.allowSeed;
    // Sure is only the clear leader of the lexical match. The embeddings may raise the blended
    // confidence, but that is no curated trigger, and it says nothing about what came behind.
    const sure = lexical.confidence === "high" ? lexical.matches[0].entry.slug : undefined;
    const allowed = matches.filter((m) =>
      allow(m.entry.slug, m.entry.slug === sure ? "high" : "low"),
    );
    if (allowed.length === 0) {
      deps.log?.info?.(
        `[recipe-matcher] sessionKey=${deps.sessionKey} matched ${matches.map((m) => m.entry.slug).join("+")} but none is a high-confidence USE — no plan seeded`,
      );
      return empty({
        catalogSize: index.length,
        matches: matches.map((m) => ({
          slug: m.entry.slug,
          score: m.score,
          title: m.entry.title,
          path: m.entry.path,
        })),
        confidence,
        skipped: "not-a-high-use",
        semanticInvoked,
        recoveredBySemantic,
      });
    }
    matches = allowed;
  }

  const plan = await buildMergedPlan(matches, index);
  if (plan.steps.length === 0) {
    deps.log?.warn?.(
      `[recipe-matcher] matched ${plan.kitRefs.join("+")} but produced 0 steps — skipping seed`,
    );
    return empty({
      catalogSize: index.length,
      matches: matchSummary,
      confidence,
      skipped: "zero-steps",
      semanticInvoked,
      recoveredBySemantic,
    });
  }

  // FORK 2026-12-22: matching takes a while, and a plan set in the meantime must not be replaced.
  const written = await deps.planStore.set({
    sessionKey: deps.sessionKey,
    intent: plan.intent,
    runId: deps.runId,
    kitRef: plan.kitRefs.length === 1 ? plan.kitRefs[0] : undefined,
    steps: plan.steps,
    unlessActive: true,
  });
  if (written === null) {
    deps.log?.info?.(
      `[recipe-matcher] sessionKey=${deps.sessionKey} not seeded — a plan was set while matching`,
    );
    return empty({
      catalogSize: index.length,
      matches: matchSummary,
      confidence,
      skipped: "plan-in-progress",
    });
  }
  deps.log?.info?.(
    `[recipe-matcher] seeded plan sessionKey=${deps.sessionKey} kits=${plan.kitRefs.join("+")} ` +
      `steps=${plan.steps.length} conf=${confidence} scores=[${matchSummary.map((m) => `${m.slug}:${m.score}`).join(",")}]`,
  );
  return {
    seeded: true,
    intent: plan.intent,
    stepCount: plan.steps.length,
    kitRefs: plan.kitRefs,
    composedFrom: plan.composedFrom,
    matches: matchSummary,
    confidence,
    catalogSize: index.length,
    noMatch: false,
    semanticInvoked,
    recoveredBySemantic,
  };
}

/** Test seam: the unchanged tokenizer and edit check, for the scoring parity test. */
export const __testing = { tokenize, withinEdit1 };
