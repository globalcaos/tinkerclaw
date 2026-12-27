// FORK 2026-12-18: the read-only tool set that marks an ADVISOR turn (a sparring helper that cannot write).
// Same list as src/shared/thalamus-advisor.ts ADVISOR_READ_TOOLS; advisor-tools.test.ts holds the two equal.

export const ADVISOR_READ_TOOLS: readonly string[] = [
  "read",
  "web_search",
  "web_fetch",
  "memory_search",
];

/** True when a tool allow-list is set and holds read tools only. */
export function isAdvisorToolSet(allow: readonly string[] | undefined): boolean {
  if (!allow || allow.length === 0) return false;
  return allow.every((name) => ADVISOR_READ_TOOLS.includes(name.trim().toLowerCase()));
}
