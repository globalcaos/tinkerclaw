// extensions/prefrontal/forcing-questions.ts
// FORK: Pre-action forcing questions — injects structured thinking prompts
// before complex tasks. Follows GStack's "office hours" pattern.
import { hasKeyword } from "./keyword-match.js";

export interface ForcingQuestionsContext {
  trigger?: string;
}

const COMPLEXITY_KEYWORDS = [
  "implement*",
  "refactor*",
  "debug",
  "debuga*",
  "debugu*",
  "fix and test",
  "redesign",
  "migrate",
  "rewrite",
  "architect",
  "architecture",
  "architectural",
  "optimize",
  "integrate",
];

const MIN_LENGTH_THRESHOLD = 500;
const MIN_FILE_PATHS = 3;

/**
 * Does this word name a file or a folder? With one slash it must start at `/`, `.`, `..` or `~`, or end in a file
 * extension: "and/or" is no path, and "/tmp" cannot be told from a slash command.
 */
function isFilePath(word: string): boolean {
  const parts = word.split("/");
  if (parts.length < 2 || word.includes("://") || !/[a-z]/i.test(word)) {
    return false;
  }
  return (
    parts.length > 2 || /^(?:~|\.\.?)$/.test(parts[0]) || /\.[a-z]\w*(?::\d+)*$/i.test(parts[1])
  );
}

export function shouldInjectForcingQuestions(
  userMessage: string,
  ctx?: ForcingQuestionsContext,
): boolean {
  if (ctx?.trigger === "heartbeat" || ctx?.trigger === "cron") {
    return false;
  }
  if (!userMessage || userMessage.length < 10) {
    return false;
  }

  // Check for complexity keywords
  if (COMPLEXITY_KEYWORDS.some((kw) => hasKeyword(userMessage, kw))) {
    return true;
  }

  // Check for long messages
  if (userMessage.length >= MIN_LENGTH_THRESHOLD) {
    return true;
  }

  // Check for multiple file paths
  const words = userMessage.split(/[\s,;()<>"'`]+/).map((word) => word.replace(/[.:!?]+$/, ""));
  return words.filter(isFilePath).length >= MIN_FILE_PATHS;
}

export function getForcingQuestionsPrompt(): string {
  return `## Before You Begin — Forcing Questions

Answer these in your thinking before proceeding:

1. **What is the SIMPLEST solution that fully addresses the requirement?**
   Avoid over-engineering. Three similar lines are better than a premature abstraction.

2. **What existing code/patterns should I follow?**
   Read before writing. Find working examples in the codebase first.

3. **What could go wrong? What are the failure modes?**
   Consider edge cases, but only handle ones that can actually happen.

4. **How will I verify this works?**
   Identify the specific command or test that proves success. You must run it.

5. **What should I NOT touch?**
   Define the scope boundary. A bug fix doesn't need surrounding code cleaned up.`;
}
