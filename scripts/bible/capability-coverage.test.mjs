import assert from "node:assert/strict";
import { test } from "node:test";
import { isFinishedOneShot, isGeneratedFile, isTestFile } from "./capability-coverage.mjs";
// Tests for the capability-coverage scorer's test-file filter. Dependency-free; run with:
//   node --test scripts/bible/capability-coverage.test.mjs
//
// WHY THIS EXISTS: the judgement `scope:tests-excluded` says test code never counts as a
// capability. On 2026-10-01 `tinker-ui/src/panels/routing-rationale.golden.fixtures.ts`, the
// golden fixtures for a panel test, was scored as a BLIND UI panel because the filter knew
// `.test.ts` and `test-helpers` but not fixture files. One misread is one point on a ratchet that
// fails the build, so the filter is pinned here.

test("fixture files are test code, whatever their prefix", () => {
  for (const name of [
    "routing-rationale.golden.fixtures.ts",
    "auth-profiles.resolve-auth-profile-order.fixtures.ts",
    "run.overflow-compaction.fixture.ts",
    "test-fixtures.ts",
    "monitor.test-fixtures.ts",
  ])
    assert.equal(isTestFile(name), true, name);
});

test("the names already excluded stay excluded", () => {
  for (const name of [
    "thalamus-v4-card.test.ts",
    "x.spec.ts",
    "test-helpers.ts",
    "test-harness.ts",
  ])
    assert.equal(isTestFile(name), true, name);
});

test("real modules are not test code, including ones that merely mention fixtures", () => {
  for (const name of [
    "thalamus-v4-card.ts",
    "routing-rationale.ts",
    "scenario-media-fixtures.ts",
    "dev-capture-fixtures.mjs",
  ])
    assert.equal(isTestFile(name), false, name);
});

// 2026-11-23: `unroutable-models.generated.ts` and `cn-provider-prices.generated.ts`, data tables a
// nightly script rewrites, were scored as BLIND UI panels. Generated data has no code to go silent.
test("generated data files are not capabilities", () => {
  for (const name of ["unroutable-models.generated.ts", "cn-provider-prices.generated.ts"])
    assert.equal(isGeneratedFile(name), true, name);
  for (const name of ["unroutable-models.ts", "generated-config.ts", "regenerate.ts"])
    assert.equal(isGeneratedFile(name), false, name);
});

// 2026-12-24: ten one-off jobs (kind "at", deleteAfterRun) that ran once and failed stayed in
// jobs.json disabled, and each counted as BLIND. A finished one-off cannot go silent; a switched-off
// recurring job, or a one-off that never ran, still can.
test("a finished one-off job is not a capability; other switched-off jobs still are", () => {
  const ran = { lastRunAtMs: 1797931501584 };
  const oneShot = { enabled: false, deleteAfterRun: true, schedule: { kind: "at" } };
  assert.equal(isFinishedOneShot(oneShot, ran), true, "ran once, failed, kept disabled");
  assert.equal(isFinishedOneShot(oneShot, {}), false, "never ran");
  assert.equal(isFinishedOneShot({ ...oneShot, enabled: true }, ran), false, "still enabled");
  assert.equal(
    isFinishedOneShot({ ...oneShot, deleteAfterRun: undefined }, ran),
    false,
    "not delete-after-run",
  );
  assert.equal(
    isFinishedOneShot({ ...oneShot, schedule: { kind: "cron" } }, ran),
    false,
    "recurring",
  );
  assert.equal(
    isFinishedOneShot({ ...oneShot, schedule: { kind: "every" } }, ran),
    false,
    "recurring",
  );
});
