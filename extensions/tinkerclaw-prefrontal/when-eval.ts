/**
 * SS2a (2026-06-06): the pure `when:` guard evaluator (BROCA combinators).
 *
 * A tiny, sandboxed, side-effect-free boolean grammar over prior steps' typed
 * outputs — NOT JS eval (spec §4.2: "no arbitrary code in markdown"). Kept fs-free
 * so it is unit-testable in isolation, like recipe-types.ts / redispatch-budget.ts.
 *
 * Grammar (SS2a): OR of AND of factors; each factor optionally `not`-prefixed;
 * a factor is `<operand> <op> <operand>` or a bare `<operand>` (truthiness).
 * Operand = a `steps.<n>.out[.path]` reference (numeric) or a JSON literal. A reference in single quotes, which no literal
 * has, stood in quotes in the recipe: beside a text its value counts as text, like that of a parameter in quotes, and in an
 * order both count as numbers when they are.
 * Ops: == != < <= > >=. Boolean keywords and/or/not split on surrounding spaces.
 * What a step did not give is null: a field it left out, or all of it when its own guard left it out. Null is neither
 * smaller nor greater than anything.
 * Whatever is inside a JSON literal is text: a filter puts the data of an item there.
 */
import { isDeepStrictEqual } from "node:util";
import { dotGet, parseStepRef } from "./recipe-types.js";

export class WhenEvalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WhenEvalError";
  }
}

const REF_RE = /^('?)(steps\.\d+\.out(?:\..+?)?)\1$/;
const OPS = ["==", "!=", "<=", ">=", "<", ">"] as const; // the two-character ones first

/** `expr` with its JSON strings, lists and objects blanked out, every other character at its place. */
function withoutLiterals(expr: string): string {
  const flat = expr.replace(/"(?:[^"\\]|\\.)*"/g, (text) => "_".repeat(text.length));
  let depth = 0;
  let out = "";
  for (let i = 0; i < flat.length; i++) {
    if (flat[i] === "[" || flat[i] === "{") {
      depth++;
    }
    out += depth > 0 ? "_" : flat[i];
    if ((flat[i] === "]" || flat[i] === "}") && depth > 0) {
      depth--;
    }
  }
  return out;
}

/** Split at a word of the grammar, not at the same word inside a literal. */
function splitAt(expr: string, word: " and " | " or "): string[] {
  const visible = withoutLiterals(expr);
  const parts: string[] = [];
  let from = 0;
  for (let at = visible.indexOf(word); at !== -1; at = visible.indexOf(word, from)) {
    parts.push(expr.slice(from, at));
    from = at + word.length;
  }
  return [...parts, expr.slice(from)];
}

/** Every comparison of an expression, whatever decides between them. */
const factorsOf = (expr: string): string[] =>
  splitAt(expr, " or ").flatMap((orTerm) => splitAt(orTerm, " and "));

/** Every `steps.<n>.out…` operand of an expression (for the seed-time compile check). */
export function collectWhenRefs(expr: string): string[] {
  return factorsOf(expr)
    .flatMap((factor) => {
      const { left, right } = parseFactor(factor);
      return right === undefined ? [left] : [left, right];
    })
    .flatMap((operand) => REF_RE.exec(operand)?.[2] ?? []);
}

function resolveOperand(token: string, outputs: Map<number, unknown>): unknown {
  const t = token.trim();
  if (t === "") {
    throw new WhenEvalError("an operand is empty");
  }
  const [, , named] = REF_RE.exec(t) ?? [];
  if (named) {
    const ref = parseStepRef(named);
    if (!ref) throw new WhenEvalError(`bad step reference: ${t}`);
    if (!outputs.has(ref.stepNumber)) {
      throw new WhenEvalError(`step ${ref.stepNumber} has no value to read here`);
    }
    return dotGet(outputs.get(ref.stepNumber), ref.path) ?? null;
  }
  try {
    return JSON.parse(t);
  } catch {
    // Without the operand: a filled-in parameter can be a secret.
    throw new WhenEvalError("an operand is neither a steps.<n>.out ref nor a JSON literal");
  }
}

/** The `value` of an operand for a comparison with `other`. */
function besideText(operand: string, value: unknown, other: unknown): unknown {
  const isText = typeof value === "string" || value === null;
  return operand.startsWith("'") && typeof other === "string" && !isText
    ? JSON.stringify(value)
    : value;
}

const isNumeric = (value: unknown): boolean =>
  typeof value === "string"
    ? value.trim() !== "" && Number.isFinite(Number(value))
    : typeof value === "number";

/** `isQuoted` says that one of the two is a step value in quotes: then "12" is more than "5". */
function ordered(a: unknown, b: unknown, op: string, isQuoted = false): boolean {
  if (a === null || b === null) {
    return false;
  }
  if (isQuoted && isNumeric(a) && isNumeric(b)) {
    return ordered(Number(a), Number(b), op);
  }
  if (typeof a === "number" && typeof b === "number") {
    return op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
  }
  if (typeof a === "string" && typeof b === "string") {
    return op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
  }
  throw new WhenEvalError(`${op} requires two numbers or two strings`);
}

interface Factor {
  negate: boolean;
  left: string;
  op?: string;
  right?: string;
}

function parseFactor(factor: string): Factor {
  let body = factor.trim();
  let negate = false;
  while (body.startsWith("not ")) {
    negate = !negate;
    body = body.slice(4).trim();
  }
  const visible = withoutLiterals(body);
  const op = OPS.find((candidate) => visible.indexOf(candidate) > 0);
  if (!op) {
    return { negate, left: body };
  }
  const at = visible.indexOf(op);
  return { negate, left: body.slice(0, at).trim(), op, right: body.slice(at + op.length).trim() };
}

function evalFactor(factor: string, outputs: Map<number, unknown>): boolean {
  const { negate, left, op, right } = parseFactor(factor);
  const first = resolveOperand(left, outputs);
  let result: boolean;
  if (op === undefined || right === undefined) {
    result = Boolean(first);
  } else {
    const second = resolveOperand(right, outputs);
    const a = besideText(left, first, second);
    const b = besideText(right, second, first);
    result =
      op === "==" || op === "!="
        ? (a === b || isDeepStrictEqual(a, b)) === (op === "==") // === for 0 and -0
        : ordered(
            a,
            b,
            op,
            [left, right].some((operand) => operand.startsWith("'")),
          );
  }
  return negate ? !result : result;
}

/** Why an expression cannot be evaluated when each of the `steps` gave null, or undefined when it can. */
export function whenError(expr: string, steps: Iterable<number>): string | undefined {
  const outputs = new Map(Array.from(steps, (n) => [n, null]));
  try {
    factorsOf(expr).forEach((factor) => evalFactor(factor, outputs));
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

/** Evaluate a `when:` expression against a 1-based step-number → typed-output map. */
export function evaluateWhen(expr: string, outputs: Map<number, unknown>): boolean {
  const trimmed = expr.trim();
  if (trimmed === "") {
    throw new WhenEvalError("the expression is empty");
  }
  // OR of AND of factors; `and` binds tighter than `or`.
  return splitAt(trimmed, " or ").some((orTerm) =>
    splitAt(orTerm, " and ").every((factor) => evalFactor(factor, outputs)),
  );
}
