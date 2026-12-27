// A tool row's title is the last sentence written before the call.
// A sentence ends at a mark followed by a space or a line break. A dot inside a name does not end it:
// until 2026-12-20 "Reading skills/orca/SKILL.md" was titled "md" and "Opening stream.ts now." "ts now."

const MAX_TITLE = 160;

export function narrationTitle(narration: string): string {
  const parts = narration
    .split(/(?<=[.!?])\s+|\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const last = parts.at(-1) ?? narration.trim();
  return last.length > MAX_TITLE ? `${last.slice(0, MAX_TITLE - 3).trim()}…` : last;
}
