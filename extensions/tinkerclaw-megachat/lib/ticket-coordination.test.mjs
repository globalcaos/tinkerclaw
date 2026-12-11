import assert from "node:assert/strict";
import { test } from "node:test";
import { planCoordination } from "./ticket-coordination.mjs";

const unit = (id, values = {}) => ({
  id,
  subject: id,
  scope: `Only ${id}`,
  output: `${id}.json`,
  verify: "Check the totals",
  work: 20,
  ...values,
});
const plan = (units, opts, tickets) =>
  planCoordination({ intent: "Compare and verify", units, ...opts }, tickets, 100_000);

test("parallelizes independent work but waits for verified dependencies", () => {
  const p = plan([unit("a"), unit("b"), unit("c", { after: ["a", "b"] })]);
  assert.equal(p.criticalMinutes, 40);
  assert.equal(p.mode, "parallel");
  assert.deepEqual(p.dispatchNow, ["a", "b"]);
  assert.deepEqual(
    p.rows[2].brief.dependencies.map((d) => d.requiredOutput),
    ["a.json", "b.json"],
  );
});
test("keeps shared paths and unprofitable splits serial", () => {
  assert.equal(
    plan([unit("a", { writes: ["src"] }), unit("b", { reads: ["src/child"] })]).mode,
    "serial",
  );
  assert.equal(plan([unit("a"), unit("b")], { integration: 100 }).mode, "serial");
  assert.equal(plan([unit("a"), unit("b")], { maxWorkers: 0 }).mode, "hold");
  assert.throws(() => plan([unit("a", { after: ["b"] }), unit("b", { after: ["a"] })]), /cycle/);
});
test("preserves ownership of partial work, blocks its dependents, and leaves unrelated work ready", () => {
  const a = unit("a", {
    owner: "owner",
    partial: "Finish remaining check",
    inputs: ["checkpoint.md"],
  });
  const p = plan([a, unit("b", { after: ["a"] }), unit("c")], {}, [
    { key: "owner", title: "a", busy: true, updatedAt: 99_000 },
  ]);
  assert.deepEqual(p.dispatchNow, ["c"]);
  assert.deepEqual(
    p.blocked.map(({ id }) => id),
    ["a", "b"],
  );
  const resumed = plan([a], {}, [{ key: "owner", title: "a", busy: false, updatedAt: 99_000 }]);
  assert.equal(resumed.rows[0].brief.resume, "Finish remaining check");
});
test("accounts for an explicitly measured queue before dispatch", () => {
  const p = plan([unit("a", { owner: "owner" }), unit("b")], {}, [
    { key: "owner", title: "a", busy: true, queueMinutes: 8, updatedAt: 99_000 },
  ]);
  assert.deepEqual(p.dispatchNow, ["b"]);
  assert.equal(p.rows.find(({ id }) => id === "a").start, 8);
});
test("selects fresh context, retains provenance and flags overlaps without mutation", () => {
  const tickets = Object.freeze(
    [
      { key: "recent", title: "a review", busy: false, updatedAt: 99_000 },
      { key: "old", title: "a past", busy: false, updatedAt: -1e9 },
    ].map(Object.freeze),
  );
  const context = [
    { subject: "a", kind: "open", text: "Waiting on choice", source: "original:12", at: 10 },
    { subject: "b", kind: "decision", text: "Do not include", source: "original:13", at: 10 },
  ];
  const p = plan([unit("a")], { context }, tickets);
  assert.equal(p.rows[0].route.ticket, "recent");
  assert.deepEqual(p.rows[0].brief.unresolved, ["Waiting on choice [source: original:12]"]);
  assert.deepEqual(p.rows[0].brief.decisions, []);
  assert.deepEqual(p.recommendations[0].candidates, ["recent", "old"]);
});

test("does not start two new tickets for one subject in the same wave", () => {
  const p = plan([
    unit("a", { subject: "shared subject" }),
    unit("b", { subject: "shared subject" }),
  ]);
  assert.deepEqual(p.dispatchNow, ["a"]);
  assert.equal(p.rows[0].route.title, "shared subject");
});
