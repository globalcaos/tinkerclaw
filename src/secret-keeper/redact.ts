// Value-level redaction through the detector library (detectors.json).
//
// FOR: callers that must not persist a secret-shaped value whatever its field is called (the trajectory
//      snapshot writer in core, the ingest filter later). A path or name rule only knows names it has seen;
//      this one looks at the value.
// DERIVED: 2026-11-27, turn 02 of the Secret Keeper build, after the claude.ai session cookie reached 5,541
//      trajectory files under a name no path rule matched (env.CLAUDE_AI_SESSION_KEY).
// CHANGE: the rules are in extensions/tinkerclaw-secret-keeper/rules/detectors.json, never here. The marker text is part of the contract: tests and
//      readers look for `<redacted:RULE>`.
//
// A secret is replaced by `<redacted:RULE>`, never dropped and never left as is. Partly overlapping spans are
// merged first (detect.ts returns both so a replacer takes the union); the marker names the first rule of the group.

import { detect, type Detectors } from "./detect.js";

const MAX_DEPTH = 64;

export const redactionMarker = (rule: string): string => `<redacted:${rule}>`;

export function redactText(text: string, detectors?: Detectors): string {
  const spans = detect(text, detectors);
  if (spans.length === 0) {
    return text;
  }
  const merged: { rule: string; start: number; end: number }[] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s.start <= last.end) {
      last.end = Math.max(last.end, s.end);
    } else {
      merged.push({ ...s });
    }
  }
  const points = Array.from(text); // spans are in code points
  let out = "";
  let pos = 0;
  for (const m of merged) {
    out += points.slice(pos, m.start).join("") + redactionMarker(m.rule);
    pos = m.end;
  }
  return out + points.slice(pos).join("");
}

/** Returns a copy of value with every secret-shaped string masked. Non-strings keep their shape. */
export function redactDeep<T>(value: T, detectors?: Detectors, depth = 0): T {
  if (typeof value === "string") {
    return redactText(value, detectors) as T;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_DEPTH) {
    return redactionMarker("depth-limit") as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, detectors, depth + 1)) as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = redactDeep(child, detectors, depth + 1);
  }
  return out as T;
}
