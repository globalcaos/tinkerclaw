/**
 * SS2a (2026-06-06): pure `when:` guard evaluator.
 * Target: when-eval.ts (evaluateWhen / collectWhenRefs / WhenEvalError).
 * Bible anchor: subagents-and-recipes.md (SS2 verify: block).
 * Bug-history: first SS2 control-flow tests — the evaluator must be a tiny grammar, never JS eval.
 * Catches: a guard that silently passes on a missing ref; comparison/boolean/not mis-evaluation.
 */
import { describe, it, expect } from "vitest";
import { evaluateWhen, collectWhenRefs, WhenEvalError } from "../when-eval.js";

const outs = (m: Record<number, unknown>) =>
  new Map<number, unknown>(Object.entries(m).map(([k, v]) => [Number(k), v]));

describe("evaluateWhen", () => {
  it("compares a boolean field with ==", () => {
    const o = outs({ 1: { passed: false } });
    expect(evaluateWhen("steps.1.out.passed == false", o)).toBe(true);
    expect(evaluateWhen("steps.1.out.passed == true", o)).toBe(false);
  });

  it("supports != and numeric comparisons", () => {
    const o = outs({ 1: { count: 3 } });
    expect(evaluateWhen("steps.1.out.count != 0", o)).toBe(true);
    expect(evaluateWhen("steps.1.out.count > 2", o)).toBe(true);
    expect(evaluateWhen("steps.1.out.count >= 3", o)).toBe(true);
    expect(evaluateWhen("steps.1.out.count < 3", o)).toBe(false);
  });

  it("composes with and / or with and binding tighter than or", () => {
    const o = outs({ 1: { passed: true, score: 10 } });
    expect(evaluateWhen("steps.1.out.passed == true and steps.1.out.score > 5", o)).toBe(true);
    expect(evaluateWhen("steps.1.out.passed == false or steps.1.out.score > 5", o)).toBe(true);
    expect(evaluateWhen("steps.1.out.passed == false and steps.1.out.score > 5", o)).toBe(false);
  });

  it("supports a not prefix and a bare truthiness operand", () => {
    const o = outs({ 1: { ready: true, blocked: false } });
    expect(evaluateWhen("not steps.1.out.blocked", o)).toBe(true);
    expect(evaluateWhen("steps.1.out.ready", o)).toBe(true);
    expect(evaluateWhen("not steps.1.out.ready", o)).toBe(false);
  });

  it("compares string literals", () => {
    const o = outs({ 1: { status: "green" } });
    expect(evaluateWhen('steps.1.out.status == "green"', o)).toBe(true);
    expect(evaluateWhen('steps.1.out.status == "red"', o)).toBe(false);
  });

  it("takes an operator inside a string literal as text", () => {
    const o = outs({ 1: { status: "a==b", note: 'say "<" >= 2' } });
    expect(evaluateWhen('"a==b" == steps.1.out.status', o)).toBe(true);
    expect(evaluateWhen('steps.1.out.status != "a==b"', o)).toBe(false);
    expect(evaluateWhen('"say \\"<\\" >= 2" == steps.1.out.note', o)).toBe(true);
  });

  it("compares objects whatever the order of their keys", () => {
    const o = outs({ 1: { n: 1, ok: true, list: [1, 2] } });
    expect(evaluateWhen('steps.1.out == {"ok":true,"list":[1,2],"n":1}', o)).toBe(true);
    expect(evaluateWhen('steps.1.out == {"ok":true,"list":[2,1],"n":1}', o)).toBe(false);
    expect(evaluateWhen('steps.1.out != {"ok":true,"n":1}', o)).toBe(true);
  });

  it("throws WhenEvalError when a referenced step has no output yet", () => {
    expect(() => evaluateWhen("steps.2.out.passed == true", outs({ 1: { passed: true } }))).toThrow(
      WhenEvalError,
    );
  });

  it("reads what a step did not give as null, which is neither smaller nor greater than anything", () => {
    const given = outs({ 1: { a: 1 }, 2: null });
    for (const guard of ["steps.1.out.b == null", "steps.2.out == null", "steps.2.out.b != 1"]) {
      expect(evaluateWhen(guard, given)).toBe(true);
    }
    for (const guard of ["steps.1.out.b < 1", "steps.2.out.b >= 1", "steps.2.out"]) {
      expect(evaluateWhen(guard, given)).toBe(false);
    }
  });

  it("throws WhenEvalError on an operand that is neither a ref nor a JSON literal", () => {
    expect(() => evaluateWhen("steps.1.out.x == bogus", outs({ 1: { x: 1 } }))).toThrow(
      WhenEvalError,
    );
  });

  it("a field the step never returned does not pass a guard through an inherited member", () => {
    const o = outs({ 1: { passed: true } });
    expect(evaluateWhen("steps.1.out.toString", o)).toBe(false);
    expect(evaluateWhen("not steps.1.out.constructor", o)).toBe(true);
  });

  it("ignores operators inside a quoted string literal", () => {
    const o = outs({ 1: { rule: "a < b", tag: "x==y", quoted: 'say "a>b"' } });
    expect(evaluateWhen('steps.1.out.rule == "a < b"', o)).toBe(true);
    expect(evaluateWhen('steps.1.out.tag == "x==y"', o)).toBe(true);
    expect(evaluateWhen('"x==y" == steps.1.out.tag', o)).toBe(true);
    expect(evaluateWhen('steps.1.out.tag != "x>=y"', o)).toBe(true);
    expect(evaluateWhen('steps.1.out.quoted == "say \\"a>b\\""', o)).toBe(true);
    // the operator that is really there is the one that counts
    expect(evaluateWhen('"b>=c" > "a==b"', o)).toBe(true);
  });

  it("a quoted literal that holds an operator is still a plain truthy operand", () => {
    expect(evaluateWhen('"keep items where a > b"', outs({}))).toBe(true);
  });

  it("does not split on and / or inside a quoted string literal", () => {
    expect(evaluateWhen('"salt and pepper" == "salt and pepper"', outs({}))).toBe(true);
    expect(evaluateWhen('"now or never" == "now" or "x" == "y"', outs({}))).toBe(false);
  });

  it("compares objects by content, whatever the key order", () => {
    const o = outs({ 1: { env: { region: "eu", size: 2, tags: ["a", "b"] } } });
    expect(evaluateWhen('steps.1.out.env == {"tags":["a","b"],"size":2,"region":"eu"}', o)).toBe(
      true,
    );
    expect(evaluateWhen('steps.1.out.env != {"tags":["a","b"],"size":2,"region":"eu"}', o)).toBe(
      false,
    );
    // array order still counts, and so does a missing or extra key
    expect(evaluateWhen('steps.1.out.env == {"region":"eu","size":2,"tags":["b","a"]}', o)).toBe(
      false,
    );
    expect(evaluateWhen('steps.1.out.env == {"region":"eu","size":2}', o)).toBe(false);
    expect(evaluateWhen("steps.1.out.env.tags == {}", o)).toBe(false);
  });

  it.each([
    ['"a==b" == steps.1.out.code', { code: "a==b" }],
    ['steps.1.out.code == "x >= y"', { code: "x >= y" }],
    ['steps.1.out.code == "say \\"<b>\\""', { code: 'say "<b>"' }],
    ['steps.1.out.code == "black and white"', { code: "black and white" }],
    ['steps.1.out.code != "now or never" or false', { code: "later" }],
    ['steps.1.out.list == ["a==b", "c"]', { list: ["a==b", "c"] }],
    ['steps.1.out.obj == {"op": "a and b"}', { obj: { op: "a and b" } }],
  ])("reads operators and words inside a literal as text: %s", (expr, output) => {
    expect(evaluateWhen(expr, outs({ 1: output }))).toBe(true);
  });

  it.each([
    [`'steps.1.out.size' == "5"`, true],
    ["'steps.1.out.size' == 5", true],
    [`"5" != 'steps.1.out.size'`, false],
    [`'steps.1.out.go' == "false"`, true],
    ["'steps.1.out.go'", false],
    [`'steps.1.out.none' >= "5"`, false],
  ])("compares the value of a step in single quotes as text with a text: %s", (expr, want) => {
    expect(evaluateWhen(expr, outs({ 1: { size: 5, go: false } }))).toBe(want);
    expect(collectWhenRefs(expr)).toEqual([expect.stringMatching(/^steps\.1\.out\.\w+$/)]);
  });

  it.each([
    [`'steps.1.out.size' >= "5"`, true],
    [`"9" > 'steps.1.out.size'`, false],
    [`'steps.1.out.text' < "10"`, true],
    [`'steps.1.out.name' < "b"`, true],
  ])(
    "orders the value of a step in single quotes as a number when both are one: %s",
    (expr, want) => {
      expect(evaluateWhen(expr, outs({ 1: { size: 12, text: "9", name: "a" } }))).toBe(want);
    },
  );

  it("compares objects by their fields, whatever their order", () => {
    const o = outs({ 1: { b: 2, a: { d: [1, 2], c: 3 } } });
    expect(evaluateWhen('steps.1.out == {"a":{"c":3,"d":[1,2]},"b":2}', o)).toBe(true);
    expect(evaluateWhen('steps.1.out != {"a":{"c":3,"d":[1,2]},"b":2}', o)).toBe(false);
    expect(evaluateWhen('steps.1.out == {"a":{"c":3,"d":[2,1]},"b":2}', o)).toBe(false);
    expect(evaluateWhen('steps.1.out == {"a":{"c":3,"d":[1,2]}}', o)).toBe(false);
  });

  it("collectWhenRefs finds the references the evaluator reads, with or without spaces", () => {
    expect(collectWhenRefs("steps.1.out.count>=3")).toEqual(["steps.1.out.count"]);
    expect(collectWhenRefs("true==steps.2.out.ok")).toEqual(["steps.2.out.ok"]);
    expect(collectWhenRefs("not steps.1.out.ok and steps.2.out.n<steps.3.out.n")).toEqual([
      "steps.1.out.ok",
      "steps.2.out.n",
      "steps.3.out.n",
    ]);
    expect(collectWhenRefs('steps.1.out.name == "steps.9.out.x"')).toEqual(["steps.1.out.name"]);
  });

  it("collectWhenRefs extracts every steps.<n>.out reference", () => {
    expect(collectWhenRefs("steps.1.out.passed == true and steps.3.out.count > 0")).toEqual([
      "steps.1.out.passed",
      "steps.3.out.count",
    ]);
    expect(collectWhenRefs('steps.2.out.status == "green"')).toEqual(["steps.2.out.status"]);
    // a reference that is only mentioned in a string is not a dependency
    expect(collectWhenRefs('steps.1.out.note == "see steps.2.out.x first"')).toEqual([
      "steps.1.out.note",
    ]);
  });
});
