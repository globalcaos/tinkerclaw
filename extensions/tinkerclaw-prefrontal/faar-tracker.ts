// extensions/prefrontal/faar-tracker.ts
// FORK: Automated FAAR tracking — logs task outcomes for measuring
// compounded intelligence (first-attempt accuracy, tokens, model, category).

import { hasKeyword } from "./keyword-match.js";

export type TaskCategory =
  | "coding"
  | "debugging"
  | "operational"
  | "research"
  | "conversation"
  | "unknown";

export interface TaskOutcome {
  timestamp: number;
  sessionKey: string;
  category: TaskCategory;
  firstAttemptSuccess: boolean;
  model: string;
  provider: string;
  tokensUsed: number;
  durationMs: number;
  retryCount: number;
}

type FaarBucket = { total: number; successes: number; faar: number };

export interface FaarMetrics {
  totalTasks: number;
  firstAttemptSuccesses: number;
  faar: number;
  avgTokens: number;
  byCategory: Record<string, FaarBucket>;
  byModel: Record<string, FaarBucket>;
}

/** Each is looked for as a whole word, endings allowed (`hasKeyword`): "fix" is in "fixes", not in "prefix". */
const CATEGORY_KEYWORDS: Record<TaskCategory, string[]> = {
  coding: [
    "implement",
    "implementation",
    "implementer",
    "add feature",
    "create",
    "write code",
    "endpoint",
    "component",
  ],
  debugging: [
    "fix",
    "bugfix",
    "hotfix",
    "bug",
    "debug",
    "debugger",
    "error",
    "broken",
    "failing",
    "crash",
  ],
  operational: [
    "deploy",
    "redeploy",
    "deployment",
    "merge",
    "restart",
    "config",
    "configure",
    "configuration",
    "update",
    "migrate",
  ],
  research: ["research", "researcher", "investigate", "analyze", "compare", "review paper"],
  conversation: ["hello", "hi", "thanks", "what time", "how are"],
  unknown: [],
};

export function classifyTask(description: string): TaskCategory {
  for (const [category, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
    if (category === "unknown") {
      continue;
    }
    if (keywords.some((kw) => hasKeyword(description, kw))) {
      return category as TaskCategory;
    }
  }
  return "unknown";
}

export interface FaarTracker {
  record(outcome: TaskOutcome): void;
  getMetrics(since?: number): FaarMetrics;
  getOutcomes(): TaskOutcome[];
}

/**
 * First-attempt rate per key. Counted in a Map: on a plain object a model named `constructor` finds
 * the inherited member, so its counts land on Object itself and the row goes missing.
 */
function tally(
  outcomes: TaskOutcome[],
  keyOf: (o: TaskOutcome) => string,
): Record<string, FaarBucket> {
  const buckets = new Map<string, FaarBucket>();
  for (const o of outcomes) {
    const bucket = buckets.get(keyOf(o)) ?? { total: 0, successes: 0, faar: 0 };
    bucket.total++;
    if (o.firstAttemptSuccess) {
      bucket.successes++;
    }
    bucket.faar = bucket.successes / bucket.total;
    buckets.set(keyOf(o), bucket);
  }
  return Object.fromEntries(buckets);
}

/** The newest outcomes are kept, about 200 bytes each; the gateway records one per turn for as long as it runs. */
const MAX_OUTCOMES = 5_000;

export function createFaarTracker(): FaarTracker {
  const outcomes: TaskOutcome[] = [];

  function record(outcome: TaskOutcome): void {
    outcomes.push(outcome);
    if (outcomes.length > MAX_OUTCOMES) {
      outcomes.shift();
    }
  }

  function getMetrics(since?: number): FaarMetrics {
    const filtered = since ? outcomes.filter((o) => o.timestamp >= since) : outcomes;

    const totalTasks = filtered.length;
    const firstAttemptSuccesses = filtered.filter((o) => o.firstAttemptSuccess).length;
    const faar = totalTasks > 0 ? firstAttemptSuccesses / totalTasks : 0;
    const avgTokens =
      totalTasks > 0 ? Math.round(filtered.reduce((s, o) => s + o.tokensUsed, 0) / totalTasks) : 0;

    return {
      totalTasks,
      firstAttemptSuccesses,
      faar,
      avgTokens,
      byCategory: tally(filtered, (o) => o.category),
      byModel: tally(filtered, (o) => o.model),
    };
  }

  function getOutcomes(): TaskOutcome[] {
    return [...outcomes];
  }

  return { record, getMetrics, getOutcomes };
}
