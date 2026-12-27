// extensions/prefrontal/corf-trigger.ts
// FORK: CORF auto-invocation — detects high-stakes decisions and triggers
// SYNAPSE round-table debate for cross-model validation. Opt-in: `featureFlags.corfTrigger`.
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { hasKeyword } from "./keyword-match.js";

export interface CorfTriggerConfig {
  enabled: boolean;
}

const HIGH_STAKES_KEYWORDS = [
  "architect",
  "architecture",
  "architectural",
  "delete",
  "remove permanently",
  "migrate",
  "migration",
  "security",
  "credential",
  "secret",
  "production",
  "deploy to prod",
  "database schema",
  "drop table",
  "breaking change",
  "backwards incompatible",
  "rewrite from scratch",
];

const EXPLICIT_TRIGGERS = [
  "multi-model review",
  "cross-model",
  "debate this",
  "synapse",
  "round table",
  "second opinion",
  "validate with",
];

export function shouldTriggerCorf(taskDescription: string, config: CorfTriggerConfig): boolean {
  if (!config.enabled || !taskDescription) {
    return false;
  }
  // Explicit user request always triggers, also as the only word
  if (EXPLICIT_TRIGGERS.some((t) => hasKeyword(taskDescription, t))) {
    return true;
  }
  // High-stakes keyword detection; a keyword alone is too short to be a task
  return (
    taskDescription.length >= 10 &&
    HIGH_STAKES_KEYWORDS.some((kw) => hasKeyword(taskDescription, kw))
  );
}

/** The request itself follows the block, so its start is enough to name it. */
const MAX_QUOTED_TASK = 300;

export function getCorfDebatePrompt(taskDescription: string): string {
  const quoted = truncateUtf16Safe(taskDescription, MAX_QUOTED_TASK);
  const task = quoted === taskDescription ? quoted : `${quoted}…`;
  return `## SYNAPSE Round-Table Debate Request

The following task has been classified as high-stakes and requires cross-model validation before proceeding.

**Task:** ${task}

**Instructions for debate:**
1. Propose your approach with reasoning
2. Identify risks and failure modes
3. Consider alternative approaches
4. Recommend the safest path forward

Resolve disagreements by majority. Flag unresolvable disagreements for human review.`;
}
