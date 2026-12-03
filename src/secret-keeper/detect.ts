// Secret detector (TypeScript half).
//
// FOR: the ingest filter and the chat-side hooks of the Secret Keeper. The Python half
//      (extensions/tinkerclaw-secret-keeper/scrubber/detect.py) reads the same rules and must return the same spans.
// DERIVED: 2026-11-27, plan sections 4.6, 4.7 and 4.9. Rules: ./detectors.json, a byte-for-byte copy of
//      extensions/tinkerclaw-secret-keeper/rules/detectors.json (read its "about" first). detect.test.ts fails when
//      the two differ.
// CHANGE: add a rule in the extension's JSON and copy the file here, never in this code. (Moved here from the
//      extension's src/ on 2026-12-02. Comments in scrubber/*.py and the JSON that say "src/detect.ts" or "neither
//      carries its own copy" mean this file: they wait for the next rule change, because any byte changed in those
//      files raises the keeper's `config_changed` alarm.) If you change how a match is filtered or resolved,
//      change scrubber/detect.py in the same commit; the corpus test fails when the two drift.
//
// Returns spans {rule, start, end}, offsets in Unicode code points (as Python counts them, not
// UTF-16 units). It never returns or logs the matched text. A span fully inside another span, or
// equal to one, is dropped (an exact tie goes to the rule that comes first in the file); partly
// overlapping spans are both returned, so a replacer must take their union.

import fs from "node:fs";
import { fileURLToPath } from "node:url";
// Embedded so the default works inside the bundled gateway (dist), where the JSON does not exist next to the chunk.
import defaultSpec from "./detectors.json" with { type: "json" };

export type DetectorClass = "D2" | "D3";
export type Span = { rule: string; start: number; end: number };

export type RuleSpec = {
  id: string;
  class: DetectorClass;
  regex: string;
  flags?: string;
  group?: number;
  min_length?: number;
  require?: string;
  /** Lower-case ASCII literals: the rule runs only when the lower-cased text holds one. Speed only. */
  prefilter?: string[];
  /** Python's line mode skips this rule's line gating; here it only documents the rule. */
  multiline?: boolean;
};
export type DetectorSpec = {
  fragments?: Record<string, string>;
  deny_values?: string[];
  deny_patterns?: { id: string; regex: string; flags?: string }[];
  rules: RuleSpec[];
};

type CompiledRule = {
  id: string;
  cls: DetectorClass;
  index: number;
  re: RegExp;
  group: number;
  minLength: number;
  require: RegExp | null;
  prefilter: readonly string[] | null;
  multiline: boolean;
};
export type Detectors = {
  rules: CompiledRule[];
  deny: ReadonlySet<string>;
  denyPatterns: readonly RegExp[];
  literals: readonly string[];
  /** One scan for every literal: alternation of the escaped literals (null when there are none). */
  literalRe: RegExp | null;
  /** literals grouped by first character, to attribute a hit to every literal that starts there */
  literalsByFirst: ReadonlyMap<string, readonly string[]>;
};

export const DEFAULT_RULES_PATH = fileURLToPath(new URL("./detectors.json", import.meta.url));

const TOKEN = /\{\{([A-Za-z]+)\}\}/g;

function expand(text: string, fragments: Record<string, string>): string {
  return text.replace(TOKEN, (_all, name: string) => fragments[name] ?? "");
}

function checkedPrefilter(r: RuleSpec): readonly string[] | null {
  if (!r.prefilter?.length) {
    return null;
  }
  for (const lit of r.prefilter) {
    if (!lit || lit !== lit.toLowerCase() || [...lit].some((ch) => ch.charCodeAt(0) > 127)) {
      throw new Error(`prefilter literal must be lower-case ASCII: rule ${r.id}`);
    }
  }
  return r.prefilter;
}

export function compileDetectors(spec: DetectorSpec): Detectors {
  const fragments: Record<string, string> = {};
  for (const [name, body] of Object.entries(spec.fragments ?? {})) {
    fragments[name] = expand(body, fragments);
  }
  const seen = new Set<string>();
  const rules = spec.rules.map((r, index): CompiledRule => {
    if (seen.has(r.id)) {
      throw new Error(`duplicate rule id ${r.id}`);
    }
    seen.add(r.id);
    const flags = `gd${(r.flags ?? "").includes("i") ? "i" : ""}`;
    return {
      id: r.id,
      cls: r.class,
      index,
      re: new RegExp(expand(r.regex, fragments), flags),
      group: r.group ?? 0,
      minLength: r.min_length ?? 1,
      require: r.require ? new RegExp(r.require) : null,
      prefilter: checkedPrefilter(r),
      multiline: r.multiline === true,
    };
  });
  const literals = [...new Set(rules.flatMap((r) => r.prefilter ?? []))].toSorted();
  const byFirst = new Map<string, string[]>();
  for (const lit of literals) {
    byFirst.set(lit[0], [...(byFirst.get(lit[0]) ?? []), lit]);
  }
  const literalRe = literals.length
    ? new RegExp(literals.map((l) => l.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("|"), "g")
    : null;
  return {
    rules,
    deny: new Set(spec.deny_values ?? []),
    denyPatterns: (spec.deny_patterns ?? []).map(
      (d) => new RegExp(d.regex, (d.flags ?? "").includes("i") ? "i" : ""),
    ),
    literals,
    literalRe,
    literalsByFirst: byFirst,
  };
}

export function loadDetectors(rulesPath: string = DEFAULT_RULES_PATH): Detectors {
  return compileDetectors(JSON.parse(fs.readFileSync(rulesPath, "utf8")) as DetectorSpec);
}

let defaultDetectors: Detectors | null = null;

// Same rules the Python half reads (the import above and DEFAULT_RULES_PATH name one file, the copy).
export const embeddedSpec: DetectorSpec = defaultSpec as unknown as DetectorSpec;

const SURROGATE = /[\uD800-\uDFFF]/;

// UTF-16 index -> code-point index, for text that holds a surrogate pair. A lone surrogate counts
// as one code point, as Python counts it.
function codePointMap(text: string): Int32Array {
  const map = new Int32Array(text.length + 1);
  let cp = 0;
  let i = 0;
  while (i < text.length) {
    map[i] = cp;
    const high = text.charCodeAt(i);
    const low = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
      map[i + 1] = cp;
      i += 2;
    } else {
      i += 1;
    }
    cp++;
  }
  map[text.length] = cp;
  return map;
}

function codePointLength(value: string): number {
  let n = 0;
  for (const _ of value) {
    n++;
  }
  return n;
}

const SMALL_TEXT = 1024; // below this a line index costs more than it saves

type LineIndex = { nl: number[]; byLiteral: Map<string, number[]>; lines: number };

// Where each prefilter literal occurs, as line numbers, so a line-local rule runs only on the lines that can match
// (same idea as scrubber/detect.py). null when lower-casing changed the length (U+0130): then no index is used.
function buildLineIndex(text: string, lowered: string, det: Detectors): LineIndex | null {
  if (lowered.length !== text.length || !det.literalRe) {
    return null;
  }
  const nl: number[] = [];
  for (let p = text.indexOf("\n"); p !== -1; p = text.indexOf("\n", p + 1)) {
    nl.push(p);
  }
  const byLiteral = new Map<string, number[]>();
  for (const lit of det.literals) {
    byLiteral.set(lit, []);
  }
  const re = det.literalRe;
  re.lastIndex = 0;
  let line = 0;
  for (let m = re.exec(lowered); m !== null; m = re.exec(lowered)) {
    const p = m.index;
    re.lastIndex = p + 1; // a literal may start inside the one just found
    while (line < nl.length && nl[line] < p) {
      line++;
    }
    for (const lit of det.literalsByFirst.get(lowered[p]) ?? []) {
      if (lowered.startsWith(lit, p)) {
        const found = byLiteral.get(lit);
        if (found && found[found.length - 1] !== line) {
          found.push(line);
        }
      }
    }
  }
  return { nl, byLiteral, lines: nl.length + 1 };
}

export function detect(
  text: string,
  detectors?: Detectors,
  classes?: ReadonlySet<string>,
  prefilter = true,
): Span[] {
  const det = detectors ?? (defaultDetectors ??= compileDetectors(embeddedSpec));
  const cpMap = SURROGATE.test(text) ? codePointMap(text) : null;
  const toCp = (i: number): number => (cpMap ? cpMap[i] : i);
  const found: { start: number; end: number; index: number; id: string }[] = [];
  const lowered = prefilter ? text.toLowerCase() : null;
  const index =
    lowered !== null && text.length > SMALL_TEXT ? buildLineIndex(text, lowered, det) : null;

  // One match of one rule, in the string `seg` that starts at offset `base` of the text.
  const consider = (rule: CompiledRule, m: RegExpExecArray, seg: string, base: number) => {
    const pair = (m as RegExpExecArray & { indices?: Array<[number, number] | undefined> })
      .indices?.[rule.group];
    if (!pair || pair[1] <= pair[0]) {
      return;
    }
    const value = seg.slice(pair[0], pair[1]);
    if (codePointLength(value) < rule.minLength) {
      return;
    }
    if (rule.require && !rule.require.test(value)) {
      return;
    }
    if (det.deny.has(value.toLowerCase())) {
      return;
    }
    if (rule.cls === "D3" && det.denyPatterns.some((re) => re.test(value))) {
      return;
    }
    if (new Set(value).size === 1) {
      return;
    }
    found.push({
      start: toCp(base + pair[0]),
      end: toCp(base + pair[1]),
      index: rule.index,
      id: rule.id,
    });
  };
  const runOn = (rule: CompiledRule, seg: string, base: number) => {
    rule.re.lastIndex = 0;
    for (let m = rule.re.exec(seg); m !== null; m = rule.re.exec(seg)) {
      if (m[0].length === 0) {
        rule.re.lastIndex++;
        continue;
      }
      consider(rule, m, seg, base);
    }
  };

  for (const rule of det.rules) {
    if (classes && !classes.has(rule.cls)) {
      continue;
    }
    if (lowered === null || !rule.prefilter) {
      runOn(rule, text, 0);
      continue;
    }
    if (index === null) {
      // short text, or no index: a rule runs when one of its literals occurs anywhere
      if (rule.prefilter.some((lit) => lowered.includes(lit))) {
        runOn(rule, text, 0);
      }
      continue;
    }
    const lineSet = new Set<number>();
    for (const lit of rule.prefilter) {
      for (const i of index.byLiteral.get(lit) ?? []) {
        lineSet.add(i);
      }
    }
    if (lineSet.size === 0) {
      continue;
    }
    if (rule.multiline || lineSet.size * 4 > index.lines) {
      runOn(rule, text, 0);
      continue;
    }
    for (const i of [...lineSet].toSorted((a, b) => a - b)) {
      const a = i === 0 ? 0 : index.nl[i - 1] + 1;
      const b = i < index.nl.length ? index.nl[i] : text.length;
      runOn(rule, text.slice(a, b), a);
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end || a.index - b.index);
  const spans: Span[] = [];
  let maxEnd = -1;
  for (const f of found) {
    if (f.end <= maxEnd) {
      continue;
    }
    maxEnd = f.end;
    spans.push({ rule: f.id, start: f.start, end: f.end });
  }
  return spans;
}
