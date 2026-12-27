#!/usr/bin/env node
/**
 * topology.md D2 — the command-lane diagram — made executable.
 *
 * The INVARIANT lives in TINKER_UI_DESIGN_BIBLE/topology.md and is the authority.
 *
 *   --check=ids      every lane D2 draws is still NAMED in src/process/lanes.ts and still
 *                    CONFIGURED by applyGatewayLaneConcurrency in src/gateway/server-lanes.ts, and
 *                    all four concurrency sources still feed it. A lane the diagram draws but
 *                    nothing configures silently falls back to a default nobody chose.
 *   --check=nesting  the 2026-07-22 stuck-tabs don't-regress. The per-session lane is the OUTER
 *                    wrapper (ordering within one chat/tab) and the global lane the INNER one
 *                    (cross-session admission). A run therefore HOLDS its session slot while it
 *                    waits for a global slot, which is exactly what contains a wedge to its own
 *                    tab. Drawn inside-out, one wedged tab freezes every other tab — which is the
 *                    incident this rule was written after.
 *
 * The nesting check re-DERIVES the order from run.ts by comparing where `return enqueueSession(`
 * appears against `return enqueueGlobal(`, rather than trusting the line numbers quoted in the
 * prose. A line number in a document goes stale without anyone noticing; an offset comparison
 * cannot.
 *
 * FORK 2026-12-27: compact.queued.ts is read as an expression, not as one literal. Since
 * 68a95542ff99 it builds a priority-carrying `enqueueSession` wrapper of its own, so the old needle
 * `enqueueCommandInLane(sessionLane, () =>` vanished while the nesting stayed right. The check now
 * requires the callback handed to `enqueueSession(` to BE the `enqueueGlobal(` call (lexically
 * inside it), and each wrapper to enqueue on its own lane: `enqueueSession` on `sessionLane` from
 * resolveSessionLane, `enqueueGlobal` on `globalLane` from resolveGlobalLane. A swapped binding
 * keeps the right shape and still runs inside-out, so the shape alone is not enough.
 *
 * Source-only: it reads files and never contacts a gateway. FOUNDATION.md §"Three different jobs,
 * three different homes" is why this encoding lives in scripts/bible/ and not in YAML frontmatter.
 *
 * When this script and topology.md disagree, topology.md is right and this file is the bug.
 *
 * Usage:
 *   node scripts/bible/topology-d2-lanes.mjs                 # both checks
 *   node scripts/bible/topology-d2-lanes.mjs --check=ids
 *   node scripts/bible/topology-d2-lanes.mjs --check=nesting
 * Tests: node --test scripts/bible/topology-d2-lanes.test.mjs
 */
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const SERVER_LANES = "src/gateway/server-lanes.ts";
export const LANE_IDS = "src/process/lanes.ts";
export const RUN = "src/agents/embedded-agent-runner/run.ts";
export const RUNNER_LANES = "src/agents/embedded-agent-runner/lanes.ts";
export const COMPACT = "src/agents/embedded-agent-runner/compact.queued.ts";

/** Reads a repo-relative file once; null when it cannot be read. */
export function repoReader(root = repoRoot) {
  const cache = new Map();
  return (relPath) => {
    if (cache.has(relPath)) return cache.get(relPath);
    let text = null;
    try {
      text = readFileSync(path.join(root, relPath), "utf8");
    } catch {
      text = null;
    }
    cache.set(relPath, text);
    return text;
  };
}

function mustContain(read, problems, relPath, needle, whatBreaks) {
  const text = read(relPath);
  if (text === null) {
    problems.push(`${relPath} is unreadable — ${whatBreaks}`);
    return;
  }
  if (!text.includes(needle)) {
    problems.push(`${relPath} no longer contains \`${needle}\` — ${whatBreaks}`);
  }
}

export function checkIds(read) {
  const problems = [];
  for (const sym of ["Sessions", "Main", "Cron", "CronNested", "Subagent"]) {
    mustContain(
      read,
      problems,
      SERVER_LANES,
      `CommandLane.${sym}`,
      `applyGatewayLaneConcurrency no longer sets CommandLane.${sym} — D2 draws a lane nothing configures`,
    );
  }
  for (const [sym, id] of [
    ["Sessions", "sessions"],
    ["Main", "main"],
    ["CronNested", "cron-nested"],
    ["Subagent", "subagent"],
  ]) {
    mustContain(
      read,
      problems,
      LANE_IDS,
      `${sym} = "${id}"`,
      `lane id '${id}' was renamed — every config key and log line D2 labels with it is stale`,
    );
  }
  for (const fn of [
    "resolveSessionsMaxConcurrent",
    "resolveAgentMaxConcurrent",
    "resolveSubagentMaxConcurrent",
  ]) {
    mustContain(
      read,
      problems,
      SERVER_LANES,
      fn,
      `${fn} no longer feeds a lane — D2's config-key labels are stale`,
    );
  }
  mustContain(
    read,
    problems,
    SERVER_LANES,
    "maxConcurrentRuns",
    "cron.maxConcurrentRuns no longer feeds the cron lanes — D2's LCRONN box is stale",
  );
  return problems;
}

/** run.ts: the offset comparison, unchanged since the check was written. */
export function checkRunNesting(runSrc) {
  if (runSrc === null) return [`${RUN} is unreadable — D2's nesting claim is unverifiable`];
  const outer = runSrc.indexOf("return enqueueSession(");
  const inner = runSrc.indexOf("return enqueueGlobal(");
  if (outer < 0) {
    return [`${RUN} no longer calls \`return enqueueSession(\` — D2's OUTER lane is gone`];
  }
  if (inner < 0) {
    return [`${RUN} no longer calls \`return enqueueGlobal(\` — D2's INNER lane is gone`];
  }
  if (inner < outer) {
    return [
      `${RUN} nests enqueueGlobal OUTSIDE enqueueSession — D2 is drawn inside-out. A run would ` +
        "release its session slot while waiting for admission, so a wedge stops being contained to " +
        "its own tab. This IS the 2026-07-22 stuck-tabs shape.",
    ];
  }
  return [];
}

/**
 * True when `return <outer>(` is handed a callback whose body is the `<inner>(` call: either the
 * concise arrow `() => inner(` or a block `() => { …; return inner(` with no brace in between. No
 * brace in between means the inner call cannot sit in a nested function or after the callback closed.
 */
function nestsInside(src, outer, inner) {
  const head = String.raw`\breturn\s+${outer}\(\s*(?:async\s+)?\(\s*\)\s*=>\s*`;
  const concise = new RegExp(`${head}${inner}\\(`);
  const block = new RegExp(String.raw`${head}\{[^{}]*?\breturn\s+${inner}\(`);
  return concise.test(src) || block.test(src);
}

function countMatches(src, re) {
  return [...src.matchAll(re)].length;
}

/** The text after `const <name> =` up to its first `;`, or why it cannot be read. */
function wrapperInitializer(src, name) {
  const hits = [...src.matchAll(new RegExp(String.raw`\bconst\s+${name}\s*=`, "g"))];
  if (hits.length !== 1) return { count: hits.length, init: null };
  const start = hits[0].index + hits[0][0].length;
  const end = src.indexOf(";", start);
  return { count: 1, init: end < 0 ? null : src.slice(start, end) };
}

/**
 * compact.queued.ts: the nested expression, then both wrapper bindings, then the lane each binding
 * names. Returns every problem found, not just the first.
 */
export function checkCompactNesting(src) {
  if (src === null) return [`${COMPACT} is unreadable — D2's second call site is unverifiable`];
  const problems = [];
  const nested = nestsInside(src, "enqueueSession", "enqueueGlobal");
  if (!nested) {
    if (nestsInside(src, "enqueueGlobal", "enqueueSession")) {
      problems.push(
        `${COMPACT} nests enqueueSession INSIDE enqueueGlobal — D2 is drawn inside-out at the second ` +
          "call site. A compaction would hold a global slot while it waits for its own tab, so a wedged " +
          "tab burns shared admission slots. This IS the 2026-07-22 stuck-tabs shape.",
      );
    } else if (!/\breturn\s+enqueueSession\(/.test(src)) {
      problems.push(
        `${COMPACT} no longer calls \`return enqueueSession(\` — D2's OUTER lane is gone from the second call site`,
      );
    } else if (!/\benqueueGlobal\(/.test(src)) {
      problems.push(
        `${COMPACT} no longer calls \`enqueueGlobal(\` — D2's INNER lane is gone from the second call site`,
      );
    } else {
      problems.push(
        `${COMPACT}: the callback handed to \`return enqueueSession(\` is no longer the \`enqueueGlobal(\` call — ` +
          "the second call site drifted from the first; re-read it and update this check with topology.md D2",
      );
    }
  }
  for (const [wrapper, lane] of [
    ["enqueueSession", "sessionLane"],
    ["enqueueGlobal", "globalLane"],
  ]) {
    const { count, init } = wrapperInitializer(src, wrapper);
    if (count !== 1) {
      problems.push(
        `${COMPACT} declares \`const ${wrapper} =\` ${count} times (expected 1) — the lane it enqueues on cannot be read`,
      );
      continue;
    }
    if (init === null) {
      problems.push(
        `${COMPACT}: \`const ${wrapper} =\` has no terminating \`;\` — its binding cannot be read`,
      );
      continue;
    }
    const lanes = [...init.matchAll(/\benqueueCommandInLane\(\s*([A-Za-z_$][\w$]*)\s*,/g)].map(
      (m) => m[1],
    );
    if (lanes.length !== 1 || lanes[0] !== lane) {
      problems.push(
        `${COMPACT}: \`${wrapper}\` enqueues on ${lanes.length ? lanes.join(", ") : "no enqueueCommandInLane lane"} ` +
          `(expected exactly \`enqueueCommandInLane(${lane}, …)\`) — the right shape on the wrong lanes still runs inside-out`,
      );
    }
  }
  for (const [lane, resolver] of [
    ["sessionLane", "resolveSessionLane"],
    ["globalLane", "resolveGlobalLane"],
  ]) {
    const declared = countMatches(src, new RegExp(String.raw`\bconst\s+${lane}\s*=`, "g"));
    const bound = countMatches(
      src,
      new RegExp(String.raw`\bconst\s+${lane}\s*=\s*${resolver}\(`, "g"),
    );
    if (declared !== 1 || bound !== 1) {
      problems.push(
        `${COMPACT}: \`${lane}\` is no longer declared once as \`${resolver}(…)\` (declarations ${declared}, ` +
          `from ${resolver} ${bound}) — the wrapper's lane is not the lane D2 draws`,
      );
    }
  }
  return problems;
}

export function checkNesting(read) {
  const problems = [...checkRunNesting(read(RUN)), ...checkCompactNesting(read(COMPACT))];
  mustContain(
    read,
    problems,
    RUNNER_LANES,
    "cleaned ? cleaned : CommandLane.Sessions",
    "tab runs no longer default to the 'sessions' lane — this IS the 2026-07-22 stuck-tabs regression: they would fall back to shared 'main' and one wedge would freeze every tab",
  );
  mustContain(
    read,
    problems,
    RUNNER_LANES,
    "CommandLane.CronNested",
    "the cron -> cron-nested remap is gone — a cron job's inner LLM work would re-enter the lane the job already holds, which is the deadlock D2's anti-deadlock edge documents",
  );
  return problems;
}

function main() {
  const which = (process.argv.find((a) => a.startsWith("--check=")) ?? "").slice(8);
  if (which && which !== "ids" && which !== "nesting") {
    console.error(`unknown --check=${which} (expected: ids | nesting, or omit for both)`);
    process.exit(2);
  }
  const read = repoReader();
  const problems = [
    ...(which !== "nesting" ? checkIds(read) : []),
    ...(which !== "ids" ? checkNesting(read) : []),
  ];

  if (problems.length) {
    console.error("topology.md D2 drifted from the code it cites:");
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  if (which === "ids") {
    console.log(
      "D2 ids: every lane the diagram draws is still named and configured; all four concurrency sources match.",
    );
  } else if (which === "nesting") {
    console.log(
      "D2 nesting: session-outer / global-inner intact (run.ts by offset, compact.queued.ts by the nested expression and both wrapper bindings); tab runs still default to 'sessions'.",
    );
  } else {
    console.log(
      "D2: lane ids + concurrency sources match the diagram, and session-outer / global-inner nesting is intact.",
    );
  }
}

/** Entry only when run as a script; compares real paths so a symlinked checkout still runs. */
function isEntryPoint() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(argv1) === real(fileURLToPath(import.meta.url));
}

if (isEntryPoint()) main();
