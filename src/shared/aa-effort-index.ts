// src/shared/aa-effort-index.ts
// MOVED 2026-09-02 from tinker-ui/src/panels/ so the gateway router (THALAMUS) and the
// chart read ONE table. The panel path re-exports this module.
// Artificial Analysis Intelligence Index per (model family, thinking effort).
//
// Source: https://artificialanalysis.ai/leaderboards/models
// Retrieved: 2026-10-08T03:49:28+00:00 (696 rows; 2026-10-08 added claude-haiku-5-5, all other cells unchanged; earlier 2026-10-03: 689 rows; 2026-10-03 re-scored claude-sonnet-5-5, kimi-k3 low, deepseek-v4-flash-0420 high, added grok-4-7 low; earlier 2026-09-29: 679 slugs, 670 scored). Effort recovered from AA's structured effort.slug. Headline scores of already-plotted families unchanged vs 09-28. New family: claude-sonnet-5-5 (AA 55.978). GLM 5.3 Flash / MiMo-V2.6-Pro still have no effort tag; their existing max cells are kept (same headline number).
//
// 2026-11-05: cells of the families AA re-ran on its new index composition (first seen 2026-10-28) moved to that scale
// (fresh AA rows only; the top rung of a family comes from the untagged headline row). Families AA did not re-run keep their last-known scale.
//
// HONESTY (2026-08-27): a number is here because AA published it against a
// named effort — read from the payload's `effort.slug`, NOT from a parenthetical in
// the display name, which is lossy (see the re-derivation note below). Null-scored
// AA variants are omitted — we do not approximate. A model-effort pair missing from
// this table MUST NOT be drawn at an invented Y. Non-reasoning rows are a different
// mode, not an effort stop.
//
// Family key = AA slug with a trailing -<effort> stripped, dots already hyphens.
//
// HOW TO RE-DERIVE THIS TABLE (2026-09-02, after a full audit against the live site).
// Take the effort from AA's STRUCTURED payload field `effort.slug`, never from the
// display name's "(high)" / "High Effort" parenthetical. The name is lossy: AA prints
// GLM-5.3-Flash with no parenthetical at all while tagging it `effort: max`, so a
// name-regex extractor silently drops the row. Two further rules the audit confirmed:
//   · Do NOT key on the payload's `release.slug`. It over-merges — it files
//     `deepseek-v4-flash-vision` under `deepseek-v4-flash`, which would overwrite one
//     model's score with another's. Strip the effort suffix off the model slug instead.
//   · EXCLUDE any row whose slug or name says "non-reasoning". AA tags several of
//     those with an effort (claude-sonnet-5-non-reasoning carries `high`), and folding
//     them in would file a different MODE as an effort stop — e.g. Sonnet 5 would gain
//     a bogus high=42.57 sitting below its own max=55.26.
// Audited 2026-09-02 against the live payload (631 slugs, 132 effort-tagged and
// scored): every family already here matched exactly — no drift, no missing effort.
// The only genuinely unscored variants AA lists are claude-sonnet-5 {low,medium,high,
// xhigh}, gpt-5-4-pro and gpt-5-5-pro, all `intelligenceIndex: null`. Correctly absent.
//
// ─── WHY MANY MODELS USED TO DRAW AS A HORIZONTAL LINE, AND WHAT CHANGED ───
// A flat constellation = the model has a vendor effort ladder but ≤1 AA-measured
// rung. Census 2026-09-02 over the 99 plotted models: 26 real multi-point curves, 28
// single-stop, 45 flat, 193 rungs with no AA number.
//
// AA itself has no more to give: its data model is ONE ROW PER (model, effort) THEY
// ACTUALLY RAN, it runs a full ladder only for selected flagships (Opus 5, Fable 5.1,
// the GPT-5.6 trio, GPT-5.5, Grok 4.6), and no other site publishes the Intelligence
// Index — it is AA's own nine-eval composite. That part of the 2026-09-02 morning
// finding stands.
//
// What was WRONG in that finding was the conclusion "so there is nothing to draw".
// The same evening's correction: other benchmarks and intelligence-index measurements
// exist, and the unknown cells can be approximated. The approximation lives in
// `aa-effort-estimate.ts` (GENERATED — see model-rank-refresh/scripts/
// estimate_effort_index.py): Epoch AI's benchmarking hub runs GPQA, CritPt, HLE,
// DeepSWE, ARC-AGI, FrontierMath, SWE-bench … PER EFFORT, and LMArena rates some
// effort variants separately. Each benchmark is fitted against AA on the cells both
// scored (R² 0.55–0.90), the fit predicts the missing cells, a ladder-shape prior from
// AA's own multi-rung families fills the rest, and the result is clamped into ladder
// order. Every estimate carries a 1σ and names its basis.
//
// THE RULE THAT SURVIVES: an estimate is never a measurement. This file holds only
// what AA published; `aaScoreAt` returns undefined for everything else and the chart
// draws an estimated rung DOTTED with "ESTIMATE" in the tooltip, a measured rung
// solid, and a rung with neither on the dashed cost rail. A measured cell is never
// overwritten by an estimate (`aaEstimateAt` refuses).
//
// WHAT *IS* STILL WORTH RE-CHECKING, because it hides real data behind a join miss: a
// model can draw flat because our FAMILY KEY does not match AA's slug (the `-adaptive`
// pair below), or because AA scored an effort the model's
// ROUTE does not expose (Copilot resells Anthropic without `max`). The first is a bug
// and is fixed here; the second is correct behaviour. Both are found by diffing our
// ladder against AA's live families — see the model-catalog-refresh recipe.

import { AA_EFFORT_ESTIMATE, type AaEstimate } from "./aa-effort-estimate.js";

export type AaEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const AA_EFFORT_INDEX: Record<string, Partial<Record<AaEffort, number>>> = {
  "claude-fable-5": { max: 49.6258 },
  "claude-fable-5-1": {
    low: 38.68364881,
    medium: 43.17159783,
    high: 47.17498825,
    xhigh: 50.02163842,
    max: 49.1602,
  },
  "claude-fable-5-2": {
    low: 50.64216457,
    medium: 53.63865009,
    high: 58.05339717,
    xhigh: 59.03551356,
    max: 61.88579928,
  },
  "claude-haiku-5-5": {
    low: 17.16956168,
    medium: 22.10496881,
    high: 26.26343777,
    xhigh: 31.20645861,
    max: 34.15242634,
  },
  "claude-opus-4-6-adaptive": { max: 31.9457 },
  "claude-opus-4-7": { max: 40.6898 },
  "claude-opus-4-8": { max: 41.7899 },
  "claude-opus-5": {
    low: 39.3543358,
    medium: 44.82532654,
    high: 48.12191826,
    xhigh: 49.67735529,
    max: 50.7771,
  },
  "claude-opus-5-5": {
    low: 31.76651466,
    medium: 44.70757934,
    high: 47.64199731,
    xhigh: 53.57290379,
    max: 55.13260269,
  },
  // Artificial Analysis, 2026-12-21. All five efforts measured.
  "claude-opus-5-6": {
    low: 58.70713044,
    medium: 58.91236943,
    high: 61.20178985,
    xhigh: 62.05673755,
    max: 65.22973082,
  },
  "claude-sonnet-4-6-adaptive": { max: 30.0576 },
  "claude-sonnet-5": {
    low: 24.26383936,
    medium: 28.05314684,
    high: 31.66232467,
    xhigh: 34.38421156,
    max: 38.1639,
  },
  "claude-sonnet-5-5": {
    low: 23.09154546,
    medium: 27.87012467,
    high: 37.66688817,
    xhigh: 46.39521731,
    max: 51.95798047,
  },
  "claude-sonnet-5-6": {
    low: 45.9235211,
    medium: 49.06573754,
    high: 54.24982411,
    xhigh: 57.39804687,
    max: 59.30838179,
  },
  "deepseek-v4-1-flash": { high: 37.43442741, max: 39.56503511 },
  "deepseek-v4-1-flash-1017": { high: 28.74474926, max: 32.40417723 },
  "deepseek-v4-flash": { max: 34.3305 },
  "deepseek-v4-flash-0420": { high: 24.38395692 },
  "deepseek-v4-flash-vision": { max: 34.8391 },
  "deepseek-v4-pro": { high: 20.79940963, max: 23.06329815 },
  "deepseek-v4-pro-0424": { high: 30.10548061, max: 30.4497 },
  devstral: { medium: 9.00579335 },
  "gemini-3-1-flash-lite-preview": { high: 15.5543 },
  "gemini-3-5-flash": { minimal: 23.84879086, medium: 33.63258716, high: 32.5983 },
  "gemini-3-5-flash-lite": { high: 11.6563 },
  "gemini-3-6-flash": { high: 33.9786 },
  "gemini-3-7-flash": { low: 36.94591149, medium: 39.61775184, high: 39.0595 },
  "gemini-3-8-flash": { low: 22.54830224, medium: 30.07856948, high: 30.846812 },
  "gemini-3-pro": { low: 22.31961653, high: 27.958 },
  "gemini-4-argon": { medium: 47.70506993, high: 50.51320369 },
  "gemini-4-carbon": { low: 50.28860053, medium: 53.4660821, high: 55.31585298 },
  "gemini-4-hydrogen": {
    low: 22.03029243,
    medium: 36.38807628,
    high: 47.27283012,
    xhigh: 50.88676284,
  },
  "gemini-4-neon": { low: 38.7964784, medium: 50.50785113, high: 56.83184634, xhigh: 59.39044936 },
  "glm-5-2": { max: 33.7055 },
  "glm-5-3": { low: 23.1079373, max: 31.55237174 },
  "glm-5-3-flash": { max: 25.89637974 },
  "glm-5-4": { low: 26.54821271, high: 35.85649678, max: 37.17298209 },
  "gpt-5": { minimal: 11.44818912, low: 20.78559803, medium: 22.86933585, high: 22.9828 },
  "gpt-5-1": { high: 24.7358 },
  "gpt-5-1-codex": { high: 23.6973 },
  "gpt-5-1-codex-mini": { high: 20.3782 },
  "gpt-5-2": { medium: 26.50095617, xhigh: 30.4482 },
  "gpt-5-2-codex": { xhigh: 28.5017 },
  "gpt-5-3-codex": { xhigh: 32.5028 },
  "gpt-5-4": { low: 27.57731769, xhigh: 38.9756 },
  "gpt-5-4-mini": { medium: 19.74842106, xhigh: 24.0682 },
  "gpt-5-4-nano": { medium: 20.01392767, xhigh: 20.7197 },
  "gpt-5-5": { low: 30.70951847, medium: 33.80436044, high: 36.97937379, xhigh: 38.3556 },
  "gpt-5-6-luna": {
    low: 21.01247834,
    medium: 25.03587414,
    high: 32.11964535,
    xhigh: 34.55534882,
    max: 37.3244,
  },
  "gpt-5-6-sol": {
    low: 33.47313876,
    medium: 39.23635859,
    high: 42.34610104,
    xhigh: 44.00887637,
    max: 46.9727,
  },
  "gpt-5-6-terra": {
    low: 27.4962034,
    medium: 30.09380234,
    high: 34.23765581,
    xhigh: 37.95133707,
    max: 42.0829,
  },
  "gpt-5-codex": { high: 24.8819 },
  "gpt-5-mini": { minimal: 9.906152795, medium: 20.59917783, high: 16.7731 },
  "gpt-5-nano": { minimal: 7.088793565, medium: 12.48025567, high: 12.9922 },
  "gpt-6-1-sol": {
    low: 34.80292443,
    medium: 46.34687971,
    high: 50.32912319,
    xhigh: 52.45821925,
    max: 54.60873381,
  },
  "gpt-6-1-terra": {
    low: 25.02421799,
    medium: 33.69830987,
    high: 37.93127868,
    xhigh: 41.06865965,
    max: 47.05728218,
  },
  "gpt-6-2-astra": {
    low: 45.65041749,
    medium: 57.04913026,
    high: 60.29024824,
    xhigh: 61.76225274,
    max: 62.18930411,
  },
  "gpt-6-2-sol": {
    low: 35.91256445,
    medium: 47.89421224,
    high: 51.05947785,
    xhigh: 51.79414217,
    max: 53.80894028,
  },
  "gpt-6-3-astra": {
    low: 38.62825349,
    medium: 53.67877214,
    high: 57.63996014,
    xhigh: 58.9294034,
    max: 61.45829198,
  },
  "gpt-6-astra": {
    low: 43.33498232,
    medium: 51.55483939,
    high: 54.84983832,
    xhigh: 55.30574686,
    max: 56.85385596,
  },
  "gpt-6-luna": {
    low: 8.92492524,
    medium: 16.27689972,
    high: 18.77149354,
    xhigh: 20.57059043,
    max: 24.38624186,
  },
  "gpt-6-sol": {
    low: 34.15487556,
    medium: 39.81189717,
    high: 42.40045136,
    xhigh: 44.24489555,
    max: 47.6305,
  },
  "gpt-oss-120b": { low: 10.21056503, high: 3.819811651 },
  "gpt-oss-20b": { low: 9.952953426, high: 8.9675 },
  "grok-3-mini-reasoning": { high: 14.6213 },
  "grok-4-3": { low: 24.29589986, medium: 24.78169382, high: 24.8801 },
  "grok-4-5": { high: 38.8121 },
  "grok-4-6": { low: 35.12469535, medium: 42.83632265, high: 44.3113, xhigh: 44.19981044 },
  "grok-4-7": { low: 27.88477683, high: 33.69379054, xhigh: 34.39255479 },
  "hypernova-60b": { high: 11.738 },
  inkling: { high: 11.03164788, xhigh: 12.52867492 },
  "k2-think-v2": { high: 11.4957 },
  "k2-v2": { low: 7.311300073, medium: 9.015951665, high: 9.8739 },
  "kimi-k3": { low: 30.06669875, max: 43.5938 },
  "kimi-k3-1-pro": { max: 43.1575363 },
  "kimi-k3-2-flash": { max: 43.65250284 },
  magistral: { medium: 9.053940622 },
  "mercury-2": { high: 13.7691 },
  "mimo-v2-6-pro": { max: 29.8898 },
  "minimax-m4": {
    low: 37.82773402,
    medium: 41.27438063,
    high: 40.23385528,
    xhigh: 41.64756813,
    max: 43.3937688,
  },
  mistral: { medium: 5.491915104 },
  "mistral-5-0-flash": { max: 36.73677428 },
  "mistral-5-0-nano": { max: 33.52364303 },
  "mistral-large-4": { medium: 23.07722712, high: 24.40391831 },
  "mistral-medium-3-5": { high: 4.6451 },
  "muse-ember": { xhigh: 34.16546591, max: 36.09200586 },
  "muse-ember-1-1": { high: 33.78832943, xhigh: 35.70258406, max: 37.37316268 },
  "muse-glimmer": { high: 6.310226643 },
  "muse-glimmer-1-5": { xhigh: 30.95634874 },
  "muse-spark-1-1": { xhigh: 33.7298 },
  "muse-spark-1-2": { xhigh: 39.5759 },
  "muse-spark-1-3": { xhigh: 45.07329669, max: 48.0923 },
  "muse-spark-open": { xhigh: 24.8815869 },
  "muse-wonder": { high: 36.7372686, max: 40.31026766 },
  "muse-wonder-full": { max: 46.48931232 },
  "nex-n3-flash-preview": { max: 30.32129221 },
  "nova-2-0-lite-reasoning": { low: 11.80412808, medium: 12.48237949, high: 13.3741 },
  "nova-2-0-omni-reasoning": { low: 11.11406262, medium: 13.64652137 },
  "nova-2-0-pro-reasoning": { low: 12.77545074, medium: 14.15549489 },
  "o3-mini": { high: 10.96438665 },
  "o4-mini": { high: 16.6531 },
  "quasar-1-2-358b": { max: 23.0788933 },
  "quasar-438b": { max: 26.7373 },
  "qwen3-8-27b": { low: 15.68506124, medium: 17.50234794, xhigh: 20.1068756 },
  "qwen4-35b-a3b": { low: 22.82596622, high: 22.93785124, xhigh: 23.9683373 },
  "ring-2-6-1t": { xhigh: 16.6172 },
  "sarvam-105b": { high: 8.7906 },
  "sarvam-30b": { high: 6.5597 },
  "sarvam-m-reasoning": { high: 5.3107 },
  "solar-open-100b-reasoning": { high: 10.3644 },
  "solar-pro-2-preview-reasoning": { high: 9.07 },
  "solar-pro-2-reasoning": { high: 7.4917 },
  "solar-pro-3": { high: 7.8155 },
  "step-3-7-flash": { high: 19.4813 },
  // FORK 2026-12-19: Gemini Helium, AA Intelligence Index v5.1, every effort AA scored.
  "gemini-helium": {
    minimal: 20.8786486,
    low: 25.10915155,
    medium: 39.92453518,
    high: 50.07582021,
    xhigh: 55.31160122,
  },
};

/** Dated / preview ids that share an AA family slug. Explicit, not guessed. */
export const AA_FAMILY_ALIASES: Record<string, string> = {
  "deepseek-v4-flash-0731": "deepseek-v4-flash",
  "deepseek-v4-flash-vision-exp": "deepseek-v4-flash-vision",
  "deepseek-v4-pro-0813": "deepseek-v4-pro",
  // OpenRouter id is dotted (`deepseek-v4.1-flash`); aaFamilyOf already hyphenates it
  // onto the AA family `deepseek-v4-1-flash` added 2026-09-17. Keep this in case a
  // caller looks the dotted tail up before hyphenation.
  "deepseek-v4.1-flash": "deepseek-v4-1-flash",
  "mistral-large-4-0": "mistral-large-4", // 2026-11-15: OpenRouter tail vs AA family slug
  "mistral-5-flash": "mistral-5-0-flash", // 2026-12-21: OpenRouter tail vs AA slug
  "mistral-5-nano": "mistral-5-0-nano",
  "muse-glimmer-30b": "muse-glimmer", // 2026-12-21: DeepInfra puts the size in the id
  "muse-glimmer-1-5-30b": "muse-glimmer-1-5",
  "gemini-3-pro-preview": "gemini-3-pro",
  "claude-opus-4.7": "claude-opus-4-7",
  "claude-fable-5.1": "claude-fable-5-1",
  "claude-opus-5.6": "claude-opus-5-6",
  "claude-opus-5.5": "claude-opus-5-5",
  // FORK 2026-09-02: AA files Anthropic's 4.6 pair under an `-adaptive` slug
  // ("Claude Sonnet 4.6 (Adaptive Reasoning, Max Effort)"), while our config and
  // every other surface call them `claude-sonnet-4-6` / `claude-opus-4-6`. Without
  // these two lines the family lookup missed and BOTH models drew with ZERO measured
  // rungs — the one real AA number we had for each was on disk and unreachable.
  // Sonnet 4.6's ladder exposes `max`, so this recovers a genuine measurement.
  "claude-sonnet-4-6": "claude-sonnet-4-6-adaptive",
  "claude-opus-4-6": "claude-opus-4-6-adaptive",
  // FORK 2026-09-06: OpenRouter retired `qwen/qwen3.8-max` and listed the 0902 snapshot
  // at the same $2/$6. AA still files the family as `qwen3-8-max`; without this alias the
  // new picker id would draw with ZERO measured rungs while the score sat on disk.
  "qwen3-8-max-0902": "qwen3-8-max",
  // FORK 2026-09-02 (the architect): the `claude-opus-5-fast` → `claude-opus-5` alias is gone
  // with the model. It existed because OpenRouter's fast-output Opus is the SAME brain at
  // dearer tokens, so it borrowed Opus 5's measured ladder. That route is now banned outright
  // (see src/shared/reseller-route-policy.ts) — we hold Anthropic directly on the Max 20x
  // plan, where the identical measured intelligence costs ~EUR0.15/Mtok against $10/$50 — so
  // there is no id left for the alias to resolve.
};

/** AA family key for a model ref: last path segment, dots → hyphens, then aliases. */
export function aaFamilyOf(modelId: string): string {
  const tail = (modelId.split("/").pop() ?? modelId).toLowerCase().replace(/\./g, "-");
  return AA_FAMILY_ALIASES[tail] ?? tail;
}

/** The Intelligence Index AA published for this model at this named effort, or undefined.
 *  Undefined means "AA did not publish a number" — callers MUST NOT approximate. */
export function aaScoreAt(modelId: string, effort: string): number | undefined {
  if (!effort) return undefined;
  const row = AA_EFFORT_INDEX[aaFamilyOf(modelId)];
  if (!row) return undefined;
  const v = row[effort as AaEffort];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** An ESTIMATE of the index at this effort from other public benchmarks, or undefined.
 *  Never returned for a cell AA measured — the measurement wins — so a caller can
 *  fall through `aaScoreAt` → `aaEstimateAt` → headline rail in that order. */
export function aaEstimateAt(modelId: string, effort: string): AaEstimate | undefined {
  if (!effort || aaScoreAt(modelId, effort) !== undefined) return undefined;
  const fam = aaFamilyOf(modelId);
  const row = AA_EFFORT_ESTIMATE[fam] ?? AA_EFFORT_ESTIMATE[fam.replace(/-preview$/, "")];
  const v = row?.[effort as AaEffort];
  return v && Number.isFinite(v.v) ? v : undefined;
}

export function aaNamedEfforts(modelId: string): AaEffort[] {
  const row = AA_EFFORT_INDEX[aaFamilyOf(modelId)];
  if (!row) return [];
  return (Object.keys(row) as AaEffort[]).filter((k) => typeof row[k] === "number");
}
