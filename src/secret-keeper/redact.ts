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

import { createHash } from "node:crypto";
import { registerCache } from "../infra/cache-accounting.js";
import { detect, type Detectors } from "./detect.js";

const MAX_DEPTH = 64;

export const redactionMarker = (rule: string): string => `<redacted:${rule}>`;

const SURROGATE = /[\uD800-\uDFFF]/;

// The detector pass itself, no memo. Spans are in code points; without a surrogate in the text a code point is one
// UTF-16 unit, so the text is cut directly instead of through an array of its characters.
function redactTextOnce(text: string, detectors?: Detectors): string {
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
  const points = SURROGATE.test(text) ? Array.from(text) : null;
  const cut = (a: number, b?: number): string =>
    points ? points.slice(a, b).join("") : text.slice(a, b);
  let out = "";
  let pos = 0;
  for (const m of merged) {
    out += cut(pos, m.start) + redactionMarker(m.rule);
    pos = m.end;
  }
  return out + cut(pos);
}

// Memo of masked long strings, default rules only (stall repairs 2026-12-24). Every turn sends the whole history
// again: the trajectory recorder masks it in context.compiled and in model.completed, and the forensic dump masks
// it once more whenever the session was read from disk into new objects. A CPU profile of the gateway on
// 2026-12-24 02:21 put 9.4 % of all samples in this pass (2,217 of 3,304 under finishDetectorPass, 903 under the
// dump writer), almost all of it on strings already masked a turn before. The detector is a pure function of the
// text and the rules, so the stored answer is the one a new pass would give.
//
// The key is a SHA-256 of the text, taken so that no two texts give the same bytes (memoKey; plain UTF-8 would merge
// a lone surrogate with U+FFFD), never the text itself: a history is often larger than any byte bound (35 MB in one real dump), and a
// key holding the text would keep a closed session's words alive. An unchanged text, nearly every one, is stored as
// `true`; a masked one keeps its masked copy. Hashing runs at a few hundred MB/s, the detector at ~18 MB/s on the Pi.
// Short strings cost less to scan than to hash and keep.
export const REDACT_MEMO_MIN_CHARS = 256;
const MEMO_MAX_ENTRIES = 200_000;
/** Bound on the masked copies kept, in characters (2 bytes each). */
const MEMO_MAX_CHARS = 4 * 1024 * 1024;
/** Map overhead plus a 44-character key, per entry, for the byte report. */
const ENTRY_BYTES = 160;
const memo = new Map<string, string | true>();
let memoChars = 0;
let maxEntries = MEMO_MAX_ENTRIES;
let maxChars = MEMO_MAX_CHARS;
const memoStats = { hits: 0, misses: 0, evictions: 0 };

registerCache("secret-keeper.redacted-text", () => ({
  entries: memo.size,
  bytes: memo.size * ENTRY_BYTES + memoChars * 2,
  limitBytes: maxEntries * ENTRY_BYTES + maxChars * 2,
  limitEntries: maxEntries,
  bytesBasis: "estimate",
  hits: memoStats.hits,
  misses: memoStats.misses,
  evictions: memoStats.evictions,
  note: "detector answers for long strings (default rules) by SHA-256 of the text, so a re-sent history is not scanned again",
}));

// UTF-8 is lossless for a text without surrogate units and cheaper to hash; any other text is hashed as its UTF-16
// units. The leading tag keeps the two inputs apart, so two different texts never hash the same bytes.
function memoKey(text: string): string {
  const h = createHash("sha256");
  return (
    SURROGATE.test(text)
      ? h.update("16:").update(text, "utf16le")
      : h.update("8:").update(text, "utf8")
  ).digest("base64");
}

export function redactText(text: string, detectors?: Detectors): string {
  if (detectors !== undefined || text.length < REDACT_MEMO_MIN_CHARS) {
    return redactTextOnce(text, detectors);
  }
  const key = memoKey(text);
  const hit = memo.get(key);
  if (hit !== undefined) {
    memoStats.hits++;
    memo.delete(key);
    memo.set(key, hit); // most recently used last
    return hit === true ? text : hit;
  }
  memoStats.misses++;
  const out = redactTextOnce(text);
  if (out === text) {
    memo.set(key, true);
  } else if (out.length <= maxChars) {
    memo.set(key, out);
    memoChars += out.length;
  }
  for (const [k, v] of memo) {
    if (memo.size <= maxEntries && memoChars <= maxChars) {
      break;
    }
    memo.delete(k);
    if (v !== true) {
      memoChars -= v.length;
    }
    memoStats.evictions++;
  }
  return out;
}

/** Test seam: the pass without the memo, as redactText worked before 2026-12-24. */
export function __redactTextUncachedForTest(text: string, detectors?: Detectors): string {
  return redactTextOnce(text, detectors);
}

/** Test seam: empty the memo and its counters. */
export function __resetRedactMemoForTest(limits?: { entries?: number; chars?: number }): void {
  maxEntries = limits?.entries ?? MEMO_MAX_ENTRIES;
  maxChars = limits?.chars ?? MEMO_MAX_CHARS;
  memo.clear();
  memoChars = 0;
  memoStats.hits = 0;
  memoStats.misses = 0;
  memoStats.evictions = 0;
}

/** Test seam: the memo's size and counters. */
export function __redactMemoStatsForTest(): {
  entries: number;
  chars: number;
  limitChars: number;
  hits: number;
  misses: number;
  evictions: number;
} {
  return { entries: memo.size, chars: memoChars, limitChars: maxChars, ...memoStats };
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
