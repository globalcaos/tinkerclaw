// extensions/prefrontal/effort-router.ts
// FORK: DYNAMIC reasoning-complexity adaptation.
//
//   recommendEffort / buildEffortGuidance (FORK 2026-05-29) — scores the
//   user prompt and auto-adapts Jarvis's reasoning posture along FOUR tiers
//   (trivial → standard → deep → ultra). The recommendation is injected into
//   the turn as prependContext so Jarvis scales thinking budget, model
//   tier, orchestration mode (solo / parallel subagents / full workflow) and
//   token generosity to the task — "up to ultracode, generous with tokens".
//
// This is the "smart Jarvis" lever: the classification drives the turn.
//
// Retired 2026-06-14 (FOUNDATION #2, bible §5.84-B): the legacy
// validateModelAssignment guard + hardcoded DEFAULT_EFFORT_ROUTING_CONFIG tier
// list were log-only dead code that hardcoded a stale, drifting model roster —
// deleted along with isModelInTier and the EffortRoutingConfig/RoutingDecision
// types that only existed to serve them.
//
// FORK 2026-07-28 — LIVENESS + EFFECTIVENESS ENROLMENT (src/infra/instrument-liveness.ts +
// src/infra/algorithm-metrics.ts). This router had exactly the shape the liveness registry
// exists to catch: an `effortRouting` block sitting in openclaw.plugin.json made it LOOK
// alive, while nothing anywhere proved a classification had ever been produced on real
// traffic. Declaration lives here at module scope — loading the extension is merely
// "registered" — and the FIRE lives down in buildEffortGuidance at the point a routing
// DECISION is actually made. Never at classifyComplexity's definition and never in the
// plugin's register(): inferring liveness from either reproduces the exact bug.
//
// These cross into fork core through the published plugin-SDK subpath, never `../../src/…`
// (which resolves only inside this monorepo): the instrumentation plane is a declared SDK
// surface (src/plugin-sdk/fork-instrumentation.ts), so the extension stays installable on
// vanilla OpenClaw.
import { recordAlgorithmOutcome } from "openclaw/plugin-sdk/fork-instrumentation";
import { declareInstrument, noteInstrumentFired } from "openclaw/plugin-sdk/fork-instrumentation";
import { stripPromptEnvelope } from "openclaw/plugin-sdk/fork-prompt-envelope";
import { hasKeyword, hasWords } from "./keyword-match.js";

/** Stable instrument id — it is grepped and it appears in liveness reports. Do not rename. */
const EFFORT_ROUTE_INSTRUMENT_ID = "prefrontal:effort-route";

// No `expectFireWithinMs`: buildEffortGuidance runs on essentially every prompt build (it is
// called unconditionally from index.ts's before_prompt_build hook), so the registry default —
// 30 minutes of silence is suspicious — is the correct tolerance. No `conditional` either:
// that call site is not flag-gated, so silence here would be a genuine defect, not config.
declareInstrument({
  id: EFFORT_ROUTE_INSTRUMENT_ID,
  kind: "gate",
  description: "effort router producing a complexity classification for a prompt",
});

export type EffortLevel = "minimal" | "standard" | "maximum";

const MINIMAL_KEYWORDS = [
  "format",
  "lookup",
  "what time",
  "hello",
  "hi",
  "thanks",
  "ok",
  "acknowledge",
  "confirm",
  "yes",
  "no",
];

const MAXIMUM_KEYWORDS = [
  "architect",
  "architecture",
  "design",
  "redesign",
  "debug complex",
  "research",
  "investigate",
  "security review",
  "migrate",
  "rewrite",
  "analyze",
];

export function classifyEffort(taskDescription: string): EffortLevel {
  // Check maximum-effort signals first — they override short-message heuristics.
  if (MAXIMUM_KEYWORDS.some((kw) => hasKeyword(taskDescription, kw))) {
    return "maximum";
  }

  if (
    taskDescription.length < 50 &&
    MINIMAL_KEYWORDS.some((kw) => hasKeyword(taskDescription, kw))
  ) {
    return "minimal";
  }

  return "standard";
}

// ─── Dynamic complexity adaptation (FORK 2026-05-29) ────────────────────────

export type ComplexityLevel = "trivial" | "standard" | "deep" | "ultra";

export type OrchestrationMode = "solo" | "parallel" | "workflow";

// FORK 2026-06-22: quota-headroom bias. When the weekly token quota is mostly
// unspent (e.g. Monday morning, ~100% left) the owner wants the auto-allocator to
// "go aggressive in choosing both model and effort on the fly" — so a high
// headroom bumps every non-trivial turn up one gear, and a tight quota pulls it
// down one. Pure acks/greetings (trivial) are never escalated: spending opus on
// "thanks" is waste, not aggression. The bias is an input, not a guess — it is
// fed from real headroom via PREFRONTAL_EFFORT_BIAS (default neutral).
export type EffortBias = "conservative" | "neutral" | "aggressive";

const TIER_ORDER: ComplexityLevel[] = ["trivial", "standard", "deep", "ultra"];

function applyEffortBias(level: ComplexityLevel, bias: EffortBias): ComplexityLevel {
  if (bias === "neutral" || level === "trivial") return level;
  const i = TIER_ORDER.indexOf(level);
  if (bias === "aggressive") return TIER_ORDER[Math.min(TIER_ORDER.length - 1, i + 1)];
  // conservative: pull down a gear but never below standard for real work.
  return TIER_ORDER[Math.max(1, i - 1)];
}

/** Read the active headroom bias from env. Default neutral (behavior unchanged). */
export function resolveEffortBias(): EffortBias {
  const raw = (process.env.PREFRONTAL_EFFORT_BIAS ?? "").trim().toLowerCase();
  return raw === "aggressive" || raw === "conservative" ? raw : "neutral";
}

export interface ComplexitySignals {
  words: number;
  clauses: number;
  hasCode: boolean;
  hasPaths: boolean;
  deepHits: string[];
  ultraHits: string[];
  trivialHit: boolean;
  questionsAsked: number;
  /**
   * FORK 2026-06-25 ("Branch" layer, frontopolar / BA10 cognitive-branching):
   * how many DISTINCT independent asks the one prompt bundles. ≥2 ⇒ the turn
   * should split into one subagent per ask instead of running them serially.
   */
  independentAsks: number;
}

export interface EffortRecommendation {
  level: ComplexityLevel;
  /** Numeric score behind the level — useful for logs/telemetry. */
  score: number;
  /** Suggested model tier alias. */
  modelTier: EffortLevel;
  /** One-line thinking-budget hint for the turn. */
  thinkingHint: string;
  /** How Jarvis should structure the work. */
  orchestration: OrchestrationMode;
  /** Token-generosity posture. */
  tokenGuidance: string;
  signals: ComplexitySignals;
}

// Signals that a task is genuinely hard / broad and rewards more reasoning.
const DEEP_KEYWORDS = [
  "architect",
  "architecture",
  "architectural",
  "design",
  "redesign",
  "investigate",
  "research",
  "audit",
  "audita*",
  "auditoría",
  "auditoria",
  "analyze",
  "analyse",
  "refactor*",
  "migrate",
  "rewrite",
  "debug",
  "debuga*",
  "debugu*",
  "root cause",
  "trace",
  "compare",
  "evaluate",
  "review",
  "plan",
  "planif*",
  "optimize",
  "optimise",
  "security",
  "performance",
];

// Signals that the user wants maximum effort / breadth — push to ultra.
const ULTRA_KEYWORDS = [
  "ultracode",
  "comprehensive",
  "exhaustive",
  "thorough",
  "be generous",
  "in one shot",
  "entire codebase",
  "deep dive",
];

// FORK 2026-12-22: plain words that only hint at breadth. However many a prompt has, they count as one sign: "is
// everything fully charged?" must not order a workflow.
const BREADTH_KEYWORDS = [
  "everything",
  "end to end",
  "end-to-end",
  "fully",
  "all the",
  "as capable",
  "no questions",
  "every",
  "across the",
];

// Short conversational turns that need no extra reasoning.
const TRIVIAL_KEYWORDS = [
  "hi",
  "hello",
  "hey",
  "thanks",
  "thank you",
  "ok",
  "okay",
  "yes",
  "no",
  "got it",
  "ack",
  "lookup",
  "what time",
  "format this",
];

function countClauses(s: string): number {
  // Conjunctions, separators, list markers, and line breaks all signal
  // multi-part work. Cheap proxy for "how many things am I being asked to do".
  const seps = (s.match(/[,;]|\band\b|\bthen\b|\balso\b|\bplus\b|\bafter\b/gi) ?? []).length;
  const bullets = (s.match(/^\s*[-*\d]+[.)]\s+/gm) ?? []).length;
  const lines = (s.match(/\n/g) ?? []).length;
  return seps + bullets + lines;
}

// Imperative action verbs that head a request. Used to tell apart a real
// second ask ("…and write the tests") from a noun conjunction ("code and
// workflows") or an infinitive ("to spin subagents"), which must NOT count.
const ACTION_VERBS = new Set([
  "add",
  "update",
  "fix",
  "create",
  "write",
  "build",
  "rebuild",
  "refactor",
  "remove",
  "delete",
  "drop",
  "rename",
  "implement",
  "make",
  "change",
  "modify",
  "move",
  "generate",
  "draft",
  "send",
  "name",
  "tell",
  "inform",
  "explain",
  "describe",
  "review",
  "test",
  "document",
  "investigate",
  "research",
  "audit",
  "analyze",
  "analyse",
  "compare",
  "plan",
  "design",
  "optimize",
  "optimise",
  "summarize",
  "summarise",
  "list",
  "find",
  "search",
  "check",
  "verify",
  "publish",
  "post",
  "deploy",
  "wire",
  "hook",
  "install",
  "setup",
  "configure",
  "translate",
  "render",
  "show",
  "give",
  "propose",
  "suggest",
  "let",
]);

/**
 * Count the DISTINCT independent asks bundled into one prompt — the signal the
 * "Branch" layer keys on to fan out one subagent per ask. A segment counts only
 * when an imperative action verb LEADS it (first 3 tokens), so noun
 * conjunctions and infinitives don't inflate the count. Conservative by design:
 * undercounting just means inline handling; overcounting would spam subagents.
 */
function countIndependentAsks(prompt: string): number {
  const segments = prompt
    .split(/(?:[.!?\n]+|^\s*[-*\d]+[.)]\s+|;|\bthen\b|\balso\b| and )/gi)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  let asks = 0;
  for (const seg of segments) {
    const head = (seg.toLowerCase().match(/[a-z']+/g) ?? []).slice(0, 3);
    if (head.some((w) => ACTION_VERBS.has(w))) asks += 1;
  }
  return asks;
}

export function classifyComplexity(
  prompt: string,
  bias: EffortBias = "neutral",
): EffortRecommendation {
  const words = (prompt.trim().match(/\S+/g) ?? []).length;
  const clauses = countClauses(prompt);
  const hasCode = /```|\b\w+\.(ts|tsx|js|mjs|py|json|css|html|sh|md)\b|\bfunction\b|=>/.test(
    prompt,
  );
  const hasPaths = /(^|\s)[~./][\w./-]*\/[\w./-]+/.test(prompt);
  const deepHits = DEEP_KEYWORDS.filter((kw) => hasKeyword(prompt, kw));
  const strongHits = ULTRA_KEYWORDS.filter((kw) => hasKeyword(prompt, kw));
  const breadthHits = BREADTH_KEYWORDS.filter((kw) => hasWords(prompt, kw));
  const ultraHits = [...strongHits, ...breadthHits];
  const ultraSigns = strongHits.length + Math.min(1, breadthHits.length);
  // A trivial turn must have NO deep/ultra verbs.
  const trivialHit =
    words <= 8 &&
    deepHits.length === 0 &&
    ultraHits.length === 0 &&
    TRIVIAL_KEYWORDS.some((kw) => hasWords(prompt, kw));
  const questionsAsked = (prompt.match(/\?/g) ?? []).length;
  const independentAsks = countIndependentAsks(prompt);

  const signals: ComplexitySignals = {
    words,
    clauses,
    hasCode,
    hasPaths,
    deepHits,
    ultraHits,
    trivialHit,
    questionsAsked,
    independentAsks,
  };

  // Score. Each signal contributes; tuned so a one-liner stays trivial/standard
  // and a multi-part "build everything, be thorough" prompt reaches ultra.
  let score = 0;
  if (words > 40) score += 1;
  if (words > 120) score += 1;
  if (words > 300) score += 1;
  if (clauses >= 4) score += 1;
  if (clauses >= 10) score += 1;
  if (hasCode) score += 1;
  if (hasPaths) score += 1;
  score += Math.min(4, deepHits.length); // up to +4 for distinct deep verbs
  score += Math.min(4, ultraSigns * 2); // ultra signs weigh double, cap +4
  if (questionsAsked >= 3) score += 1;

  let level: ComplexityLevel;
  // Trivial = an explicit conversational/ack keyword, or a tiny no-signal turn.
  // Anything with real verbs, length, or code/paths is at least standard, and so are two asks
  // in four words ("Fix login; send invoice"): they are to be split.
  if (trivialHit || (words <= 4 && score === 0 && independentAsks < 2)) {
    level = "trivial";
  } else if (score >= 7 || ultraSigns >= 2) {
    level = "ultra";
  } else if (score >= 4) {
    level = "deep";
  } else {
    level = "standard";
  }
  // Floor: 3+ distinct hard verbs is deep work even if other signals are light.
  if (level === "standard" && deepHits.length >= 3) level = "deep";

  // Quota-headroom bias: shift the whole turn up/down a gear when the weekly
  // token budget is flush/tight. Applied last so it composes on the final tier.
  level = applyEffortBias(level, bias);

  const byLevel: Record<
    ComplexityLevel,
    Omit<EffortRecommendation, "level" | "score" | "signals">
  > = {
    trivial: {
      modelTier: "minimal",
      thinkingHint: "no extended thinking — answer directly",
      orchestration: "solo",
      tokenGuidance: "terse; a sentence or two is enough",
    },
    standard: {
      modelTier: "standard",
      thinkingHint: "brief reasoning; verify before claiming done",
      orchestration: "solo",
      tokenGuidance: "normal; cover the ask without padding",
    },
    deep: {
      modelTier: "maximum",
      thinkingHint: "extended thinking; lay out KNOW/ASSUME/DON'T-KNOW before acting",
      orchestration: "parallel",
      tokenGuidance: "generous; fan out read-only exploration to subagents where independent",
    },
    ultra: {
      modelTier: "maximum",
      thinkingHint: "maximum reasoning; design before implementing",
      orchestration: "workflow",
      tokenGuidance:
        "very generous — correctness over cost; orchestrate a workflow (understand→design→implement→review), adversarially verify findings, run a completeness critic at the end",
    },
  };

  return { level, score, signals, ...byLevel[level] };
}

/**
 * Build the prependContext block that auto-adapts Jarvis's posture for
 * this turn. Returns null for trivial turns (no guidance needed — keep them
 * cheap and fast). Used by the before_prompt_build hook, which leaves the block
 * out when `featureFlags.effortRouting` is off.
 */
export function buildEffortGuidance(
  prompt: string,
  bias: EffortBias = resolveEffortBias(),
): string | null {
  // FORK 2026-10-09 (J-series plan 1.1): the hook's prompt is the gateway's envelope. The stamp and the appended
  // doctrine (~28,000 characters on his prompts 10-01 … 10-08) are not the task; score the words of the turn.
  const rec = classifyComplexity(stripPromptEnvelope(prompt), bias);
  // FORK 2026-07-28 — fire HERE: this is where a classification becomes a turn-shaping
  // DECISION. Deliberately BEFORE the trivial early-return below — recording only the tiers
  // that produce guidance would make the ledger a survivorship sample, and "trivial → inject
  // nothing" is a routing outcome like any other. Numbers only: no prompt text ever reaches
  // the ledger. Both calls swallow their own errors and never throw into this path.
  //
  // The explicit noteInstrumentFired is NOT redundant with recordAlgorithmOutcome: that one
  // notes `algorithm:effort-router`, a DIFFERENT id from the one declared above, so without
  // this line `prefrontal:effort-route` would be reported neverFired forever.
  noteInstrumentFired(EFFORT_ROUTE_INSTRUMENT_ID, `${rec.level}/score=${rec.score}`);
  recordAlgorithmOutcome({
    algorithm: "effort-router",
    variant: rec.level,
    outcome: "routed",
    metrics: {
      clauses: rec.signals.clauses,
      independentAsks: rec.signals.independentAsks,
      words: rec.signals.words,
      score: rec.score,
    },
    // Rule 3 (measured vs estimated is EXPLICIT) applied honestly: clauses, words and
    // independentAsks are counts over text we hold, so they are local-measured. `score` is
    // NOT — it is a hand-tuned weighted sum of thresholded signals, a heuristic proxy for
    // complexity, and calling it "measured" is precisely the mistake rule 3 was written after.
    provenance: {
      clauses: "local-measured",
      independentAsks: "local-measured",
      words: "local-measured",
      score: "estimated",
    },
    // `bias` is an INPUT that shaped this tier (applyEffortBias shifts the level), so it has
    // to be segmentable later — otherwise a flush-quota week reads as a harder workload.
    config: { bias },
  });
  if (rec.level === "trivial") return null;
  const biasNote =
    bias === "aggressive"
      ? ` (quota-headroom bias: AGGRESSIVE — weekly budget is flush, so this turn is bumped up a gear; lean into the stronger model / more thinking on the fly)`
      : bias === "conservative"
        ? ` (quota-headroom bias: CONSERVATIVE — weekly budget is tight, pulled down a gear)`
        : "";
  const lines = [
    `<effort_adaptation level="${rec.level}" score="${rec.score}" bias="${bias}">`,
    `This turn was auto-classified **${rec.level}**${biasNote}. Adapt your reasoning accordingly:`,
    `- Reasoning: ${rec.thinkingHint}.`,
    `- Orchestration: ${rec.orchestration === "solo" ? "handle inline" : rec.orchestration === "parallel" ? "fan out independent work to parallel subagents" : "orchestrate a multi-phase workflow with verification"}.`,
    `- Tokens: ${rec.tokenGuidance}.`,
    rec.level === "ultra"
      ? `- This is your highest gear — be exhaustive and verify your conclusions. Do not under-deliver.`
      : `- Match depth to the task; don't over- or under-invest.`,
    `</effort_adaptation>`,
  ];
  // "Branch" layer (frontopolar / BA10 cognitive-branching): when one prompt
  // bundles ≥2 independent asks, override the solo default and fan out one
  // subagent per ask instead of doing them serially in this turn.
  const asks = rec.signals.independentAsks;
  if (asks >= 2) {
    lines.push(
      `<branch_decompose asks="${asks}">`,
      `This single prompt bundles **${asks} independent asks**. Do NOT handle them serially in one turn.`,
      `- Split into one subagent per ask and run them concurrently. Independent multi-file EDITS → ORCA (parallel-implement workflow); research / multi-domain / mixed work → an \`openclaw-orchestrate\` dynamic workflow (parallel/pipeline).`,
      `- Pick each unit's model by its OWN weight (haiku breadth → sonnet middle → opus hard); a light ask shouldn't ride the heaviest model just because a sibling ask is hard.`,
      `- Synthesize the unit results into ONE coherent answer; verify on the merged result before claiming done.`,
      `- If the asks share state or must run in order, say so and handle inline instead — don't force a fan-out that doesn't parallelize.`,
      `</branch_decompose>`,
    );
  }
  return lines.join("\n");
}
