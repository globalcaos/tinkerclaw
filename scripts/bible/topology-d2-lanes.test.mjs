import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMPACT,
  RUN,
  RUNNER_LANES,
  checkCompactNesting,
  checkIds,
  checkNesting,
  checkRunNesting,
  repoReader,
} from "./topology-d2-lanes.mjs";
// Mutation tests for topology.md D2. Dependency-free; run with:
//   node --test scripts/bible/topology-d2-lanes.test.mjs
//
// WHY THIS EXISTS: 68a95542ff99 gave compact.queued.ts a priority-carrying enqueueSession wrapper.
// The nesting stayed right, but the check looked for one literal the wrapper removed and went red.
// The check now reads the nested expression and both wrapper bindings. Each mutation below starts
// from the REAL file, so a change to compact.queued.ts that the check cannot read fails here too.

const base = repoReader();
const compactSrc = base(COMPACT);
const runSrc = base(RUN);
const withFile = (relPath, text) => (p) => (p === relPath ? text : base(p));

/** Applies one regex edit and proves it changed something, so no mutation test passes vacuously. */
function mutate(src, re, replacement) {
  const out = src.replace(re, replacement);
  assert.notEqual(out, src, `mutation ${re} did not apply — compact.queued.ts changed shape`);
  return out;
}

const NESTED = /return enqueueSession\(\(\) =>\s*enqueueGlobal\(/;

test("the tree as it stands passes both checks", () => {
  assert.ok(compactSrc, `${COMPACT} must be readable`);
  assert.deepEqual(checkIds(base), []);
  assert.deepEqual(checkNesting(base), []);
});

test("compact: reversed nesting is red and named inside-out", () => {
  const src = mutate(compactSrc, NESTED, "return enqueueGlobal(() =>\n    enqueueSession(");
  const problems = checkCompactNesting(src);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /nests enqueueSession INSIDE enqueueGlobal/);
});

test("compact: the session wrapper bound to the global lane is red", () => {
  const src = mutate(
    compactSrc,
    /enqueueCommandInLane\(sessionLane, task/,
    "enqueueCommandInLane(globalLane, task",
  );
  const problems = checkCompactNesting(src);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /`enqueueSession` enqueues on globalLane/);
});

test("compact: both bindings swapped keeps the shape and is still red twice", () => {
  let src = mutate(compactSrc, /enqueueCommandInLane\(sessionLane, task/, "@@S@@");
  src = mutate(
    src,
    /enqueueCommandInLane\(globalLane, task/,
    "enqueueCommandInLane(sessionLane, task",
  );
  src = mutate(src, /@@S@@/, "enqueueCommandInLane(globalLane, task");
  const problems = checkCompactNesting(src);
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.match(problems[0], /`enqueueSession` enqueues on globalLane/);
  assert.match(problems[1], /`enqueueGlobal` enqueues on sessionLane/);
});

test("compact: a lane resolved by the other resolver is red", () => {
  const src = mutate(
    compactSrc,
    /const sessionLane = resolveSessionLane\(/,
    "const sessionLane = resolveGlobalLane(",
  );
  const problems = checkCompactNesting(src);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /`sessionLane` is no longer declared once as `resolveSessionLane/);
});

test("compact: a missing outer call is red", () => {
  const src = mutate(compactSrc, NESTED, "return enqueueGlobal(");
  const problems = checkCompactNesting(src);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /no longer calls `return enqueueSession\(`/);
});

test("compact: a missing inner call is red", () => {
  const src = mutate(compactSrc, NESTED, "return enqueueSession(");
  const problems = checkCompactNesting(src);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /no longer calls `enqueueGlobal\(`/);
});

test("compact: enqueueGlobal moved off the callback body is red as drift", () => {
  const src = mutate(
    compactSrc,
    NESTED,
    "return enqueueSession(() =>\n    later(() => enqueueGlobal(",
  );
  const problems = checkCompactNesting(src);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /is no longer the `enqueueGlobal\(` call/);
});

test("compact: a missing wrapper declaration is red", () => {
  const src = mutate(compactSrc, /const enqueueSession =/, "const enqueueSessionLater =");
  const problems = checkCompactNesting(src);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /declares `const enqueueSession =` 0 times/);
});

test("compact: the block-bodied callback run.ts uses is accepted", () => {
  const src = mutate(
    compactSrc,
    NESTED,
    "return enqueueSession(() => {\n    throwIfAborted();\n    return enqueueGlobal(",
  );
  assert.deepEqual(checkCompactNesting(src), []);
});

test("checkNesting reports a compact mutation alongside the run checks", () => {
  const src = mutate(compactSrc, NESTED, "return enqueueGlobal(() =>\n    enqueueSession(");
  const problems = checkNesting(withFile(COMPACT, src));
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.ok(problems[0].startsWith(COMPACT));
});

test("run: the existing offset check still catches reversed nesting and missing calls", () => {
  assert.deepEqual(checkRunNesting(runSrc), []);
  const swapped = runSrc
    .replace("return enqueueSession(", "@@O@@")
    .replace("return enqueueGlobal(", "return enqueueSession(")
    .replace("@@O@@", "return enqueueGlobal(");
  assert.match(checkRunNesting(swapped)[0], /nests enqueueGlobal OUTSIDE enqueueSession/);
  const noOuter = runSrc.replace("return enqueueSession(", "return enqueueX(");
  assert.match(checkRunNesting(noOuter)[0], /D2's OUTER lane is gone/);
  const noInner = runSrc.replace("return enqueueGlobal(", "return enqueueX(");
  assert.match(checkRunNesting(noInner)[0], /D2's INNER lane is gone/);
});

test("runner lanes: the sessions default and the cron remap stay checked", () => {
  const lanes = base(RUNNER_LANES);
  const noDefault = lanes.replace(
    "cleaned ? cleaned : CommandLane.Sessions",
    "cleaned ?? CommandLane.Main",
  );
  assert.match(
    checkNesting(withFile(RUNNER_LANES, noDefault)).join("\n"),
    /default to the 'sessions' lane/,
  );
  const noRemap = lanes.replaceAll("CommandLane.CronNested", "CommandLane.Cron");
  assert.match(
    checkNesting(withFile(RUNNER_LANES, noRemap)).join("\n"),
    /cron -> cron-nested remap is gone/,
  );
});

test("unreadable sources are red, never a pass", () => {
  assert.match(checkCompactNesting(null)[0], /is unreadable/);
  assert.match(checkRunNesting(null)[0], /is unreadable/);
});
