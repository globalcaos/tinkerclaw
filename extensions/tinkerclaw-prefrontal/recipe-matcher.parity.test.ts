// FORK 2026-11-29: the matcher's scoring was made cheaper (memoized stems, per-prompt match cache, cached recipe
// tokens). This test holds it to the original scoring, copied below verbatim as the oracle, on generated catalogs.
import { describe, expect, it } from "vitest";
import {
  __testing,
  matchRecipesDetailed,
  scoreRecipe,
  type FitnessLookup,
  type RatingLookup,
  type RecipeIndexEntry,
  fitnessFeedbackDelta,
  ratingScoreDelta,
} from "./recipe-matcher.js";

const { tokenize, withinEdit1 } = __testing;

// ── oracle: the scoring as it was before 2026-11-29, but for one rule added on 2026-12-22: the history counts only
// for a recipe the prompt has a word for ──
function oStem(t: string): string {
  return t
    .replace(/(ization|isation)$/, "ize")
    .replace(/(ing|edly|ed|ly|es|s)$/, "")
    .replace(/(er|or)$/, "");
}
function oTokenMatches(promptTok: string, kitTok: string): boolean {
  if (promptTok === kitTok) {
    return true;
  }
  const ps = oStem(promptTok);
  const ks = oStem(kitTok);
  if (ps === ks && ps.length >= 3) {
    return true;
  }
  if (promptTok.length >= 4 && kitTok.length >= 4) {
    if (promptTok.startsWith(kitTok) || kitTok.startsWith(promptTok)) {
      return true;
    }
  }
  if (promptTok.length >= 5 && kitTok.length >= 5 && withinEdit1(ps, ks)) {
    return true;
  }
  return false;
}
const oAny = (pts: string[], kt: string) => pts.some((pt) => oTokenMatches(pt, kt));
function oScore(
  prompt: string,
  promptTokens: Set<string>,
  kit: RecipeIndexEntry,
  feedback?: FitnessLookup,
  rating?: RatingLookup,
): number {
  let score = 0;
  const lowPrompt = prompt.toLowerCase();
  const tokenList = [...promptTokens];
  for (const tag of kit.tags) {
    const tl = tag.toLowerCase();
    if (tl.includes(" ")) {
      if (lowPrompt.includes(tl)) {
        score += 5;
      }
      continue;
    }
    if (promptTokens.has(tl)) {
      score += 3;
    } else if (oAny(tokenList, tl)) {
      score += 2;
    }
  }
  for (const tok of tokenize(kit.title)) {
    if (promptTokens.has(tok)) {
      score += 2;
    } else if (oAny(tokenList, tok)) {
      score += 1;
    }
  }
  for (const tok of tokenize(kit.summary)) {
    if (oAny(tokenList, tok)) {
      score += 1;
    }
  }
  for (const anti of kit.antiTriggers ?? []) {
    const al = anti.toLowerCase();
    if (al.includes(" ")) {
      if (lowPrompt.includes(al)) {
        score -= 5;
      }
    } else if (promptTokens.has(al)) {
      score -= 3;
    }
  }
  if (feedback && score > 0) {
    score += fitnessFeedbackDelta(feedback(kit.owner + "/" + kit.slug));
  }
  if (rating) {
    score += ratingScoreDelta(rating(kit.slug));
  }
  return score;
}

// ── generated data ──
let seed = 11;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const WORDS =
  "deploy deploying deployed build builder test tests testing review reviewer gateway session sessions memory recipe recipes plan planning email emails draft invoice calendar whatsapp teams outlook pdf report reporting chart robot camera vision dataset train training model fix fixes bug refactor feature page site post publish clean disk weather trip flight hotel family organization organisation colour color debug debugging".split(
    " ",
  );
const words = (n: number) =>
  Array.from({ length: n }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(" ");
const catalog = (n: number): RecipeIndexEntry[] =>
  Array.from({ length: n }, (_, i) => ({
    slug: `r-${i}`,
    owner: "globalcaos",
    title: words(4),
    summary: words(16),
    tags: Array.from({ length: 6 }, () => words(1 + Math.floor(rnd() * 2))),
    antiTriggers: rnd() < 0.3 ? [words(1), words(2)] : [],
    composes: [],
    path: `/x/r-${i}/recipe.md`,
  }));

describe("recipe matcher scoring parity", () => {
  const feedback: FitnessLookup = (id) =>
    id.endsWith("7") ? 0.9 : id.endsWith("3") ? 0.4 : undefined;
  const rating: RatingLookup = (slug) => (slug.endsWith("1") ? 1.8 : undefined);

  it("scores every recipe exactly as the original scoring, over 200 prompts", () => {
    const index = catalog(300);
    for (let i = 0; i < 200; i++) {
      const prompt = `${words(3 + Math.floor(rnd() * 20))}, please`;
      const tokens = new Set(tokenize(prompt));
      for (const kit of index) {
        const want = oScore(prompt, tokens, kit, feedback, rating);
        expect(scoreRecipe(prompt, tokens, kit, feedback, rating)).toBe(want);
      }
    }
  });

  it("matches and ranks exactly as the original, for a first, a repeated and a changed catalog", () => {
    const index = catalog(300);
    const oracle = (prompt: string, idx: RecipeIndexEntry[]) => {
      const t = new Set(tokenize(prompt));
      return idx
        .map((entry) => ({ entry, score: oScore(prompt, t, entry, feedback, rating) }))
        .filter((m) => m.score >= 3)
        .toSorted((a, b) => b.score - a.score)
        .slice(0, 3)
        .map((m) => [m.entry.slug, m.score]);
    };
    const ours = (prompt: string, idx: RecipeIndexEntry[]) =>
      matchRecipesDetailed(prompt, idx, { feedback, rating }).matches.map((m) => [
        m.entry.slug,
        m.score,
      ]);
    for (let i = 0; i < 50; i++) {
      const prompt = words(8);
      expect(ours(prompt, index)).toEqual(oracle(prompt, index));
      expect(ours(prompt, index)).toEqual(oracle(prompt, index));
    }
    // The data changed: a rebuilt index holds new entry objects with new text.
    const changed = index.map((e, i) =>
      i % 5 === 0 ? Object.assign({}, e, { title: words(4), summary: words(16) }) : e,
    );
    for (let i = 0; i < 50; i++) {
      const prompt = words(8);
      expect(ours(prompt, changed)).toEqual(oracle(prompt, changed));
    }
  });
});
