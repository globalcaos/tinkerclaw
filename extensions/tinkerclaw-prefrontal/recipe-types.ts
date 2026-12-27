/**
 * SS1 (2026-06-04): typed-value vocabulary + pure helpers for recipe ports.
 *
 * Kept fs-free and side-effect-free so the value-flow logic is unit-testable in
 * isolation from the runner. The runner (recipe-runner.ts) and author
 * (recipe-author.ts) both depend on these so the wire format has a single owner.
 */

import type { ValidateFunction } from "ajv";

/** A JSON-Schema object (Ajv-compileable). Kept loose on purpose — gradual typing. */
export type JsonSchema = Record<string, unknown>;

/** A named input port: bind `name` from a producer-step reference `from`. */
export interface Port {
  name: string;
  /** A `steps.<n>.out[.<path>]` reference into a prior step's typed output. */
  from: string;
  /**
   * Optional schema the bound value must satisfy. SS2b: when the port carries a
   * combinator's kit argument, this schema is `{"type":"string"}` and the bound
   * value is a `kitRef` string — validated by `parseKitRefValue` at dispatch time
   * (the runner-as-kit-factory edge), not by Ajv shape alone.
   */
  schema?: JsonSchema;
}

/** Per-step typed IO declared as leading directives in the step body. */
export interface StepIo {
  out?: JsonSchema;
  in?: Port[];
}

const DIRECTIVE_RE = /^(out|in):\s*(.+)$/;
// Other leading step-body directives (the runner parses these itself). We skip
// past them when scanning for io so directive ORDER (io vs uses/loop/invoke)
// never matters, and never treat them as prose that ends the io block. A name
// missing here hides every `out:`/`in:` below it, and the step then runs unchecked.
// `invoke skill:` (SS3) is a sibling directive (keyword + " skill:"), so the
// pattern matches that two-word form, not a bare `invoke:`.
export const OTHER_DIRECTIVE_RE =
  /^(?:uses|loop|when|return|done|map|filter|keep|onError|allow-tools|max-tokens|max-tool-calls|model|thinking):|^invoke\s+skill:/i;
// A typed-port value must be a JSON object/array. This guards against a prose
// line that merely begins with "out:"/"in:" (e.g. "out: of scope, skip") — such
// a line is left as prose, NOT parsed (and never throws the whole run).
const looksLikeJson = (s: string): boolean => /^[[{]/.test(s.trim());

/** Does the runner read this line as a directive when it stands in the block at the top of a step? */
export function isDirectiveLine(line: string): boolean {
  const trimmed = line.trim();
  const io = DIRECTIVE_RE.exec(trimmed);
  return OTHER_DIRECTIVE_RE.test(trimmed) || (io !== null && looksLikeJson(io[2]));
}

const isPortList = (value: unknown): value is Port[] =>
  Array.isArray(value) &&
  value.every((port) => typeof port?.name === "string" && typeof port.from === "string");

/**
 * Parse leading `out:`/`in:` directive lines (single-line JSON values) from a
 * step body. Scans the leading directive block: skips blank lines and the
 * sibling `uses:`/`loop:` directives, stops at the first prose line. An
 * `out:`/`in:` line whose value is not JSON-shaped is treated as prose (the
 * block ends) rather than throwing — so a previously-valid untyped recipe whose
 * body happens to start "out:/in:" keeps working (overlay-not-delete).
 */
export function parseStepIoDirectives(body: string): StepIo {
  const io: StepIo = {};
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (OTHER_DIRECTIVE_RE.test(trimmed)) continue; // sibling directive — skip, keep scanning
    const m = DIRECTIVE_RE.exec(trimmed);
    if (!m) break; // first real prose line — stop scanning
    const raw = m[2].trim();
    if (!looksLikeJson(raw)) break; // "out:/in:" prose, not a typed-port directive
    const key = m[1] as "out" | "in";
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (err) {
      throw new Error(`${key}: directive is not valid JSON — ${String(err)}`);
    }
    if (key === "out") {
      io.out = value as JsonSchema;
    } else if (isPortList(value)) {
      io.in = value;
    } else {
      throw new Error('in: directive must be a list of ports, [{"name": …, "from": …}]');
    }
  }
  return io;
}

/**
 * Remove the leading `out:`/`in:` JSON directives, returning the prose task
 * body. Mirrors parseStepIoDirectives: blank lines and `uses:`/`loop:` siblings
 * are PRESERVED (the runner parses uses/loop off the cleaned body), only the io
 * directives are stripped, and scanning stops at the first prose line.
 */
export function stripStepIoDirectives(body: string): string {
  const lines = body.split("\n");
  const kept: string[] = [];
  let i = 0;
  for (; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "") {
      kept.push(lines[i]);
      continue;
    }
    if (OTHER_DIRECTIVE_RE.test(trimmed)) {
      kept.push(lines[i]); // keep uses:/loop: for the runner to parse
      continue;
    }
    const m = DIRECTIVE_RE.exec(trimmed);
    if (m && looksLikeJson(m[2])) continue; // drop the io directive line
    break; // first prose line
  }
  return [...kept, ...lines.slice(i)].join("\n").trim();
}

/** A task that asks for one fenced json block that fits `schema`. */
export function withSchemaInstruction(prompt: string, schema: JsonSchema): string {
  return (
    `${prompt}\n\n---\n**Structured output required.** End your reply with one ` +
    "```json fenced block that validates against this JSON-Schema (and nothing " +
    "after it):\n```json\n" +
    JSON.stringify(schema, null, 2) +
    "\n```"
  );
}

/**
 * The task of putting a reply into the form of `schema`. Every worker is a new one, so it gets the reply and not the task:
 * doing that again would repeat what was written or sent.
 */
export function correctionTask(
  reply: string,
  errorText: string | undefined,
  schema: JsonSchema,
): string {
  return withSchemaInstruction(
    "Another agent has finished a task. Its reply below does not satisfy the required schema: " +
      `${errorText}. Do not do the task again and change nothing anywhere. Only put what the ` +
      "reply says into the required form, and leave out what it does not say.\n\n" +
      `--- BEGIN REPLY ---\n${reply}\n--- END REPLY ---`,
    schema,
  );
}

/**
 * Offset in a step body where its own text starts: below the leading directive lines, typed ports
 * included, and below lines that match `also`. The body's length when it holds nothing else.
 */
export function stepTextStart(body: string, also?: RegExp): number {
  let at = 0;
  for (const line of body.split("\n")) {
    const t = line.trim();
    if (t !== "" && !isDirectiveLine(t) && !also?.test(t)) {
      return at;
    }
    at += line.length + 1;
  }
  return body.length;
}

/**
 * `md` with every closed code fence blanked out: same length, same line breaks, so an offset found in
 * the result is good in `md`. A numbered heading quoted in a fence (a sample report, another recipe's
 * text) is an example, not a step. A fence that is never closed is left as it is.
 */
export function maskCodeFences(md: string): string {
  const lines = md.split("\n");
  let open: { at: number; marker: string } | undefined;
  lines.forEach((line, i) => {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) {
      return;
    }
    const [, marker, rest] = m;
    if (!open) {
      if (marker[0] === "~" || !rest.includes("`")) {
        open = { at: i, marker };
      }
    } else if (marker.startsWith(open.marker) && !rest.trim()) {
      for (let j = open.at; j <= i; j++) {
        lines[j] = " ".repeat(lines[j].length);
      }
      open = undefined;
    }
  });
  return lines.join("\n");
}

const JSON_FENCE_RE = /```json\s*\n([\s\S]*?)\n```/gi;

/**
 * Extract a typed object from a subagent's prose note: prefer the LAST fenced
 * ```json block; else try the whole note as bare JSON; else undefined.
 */
export function extractTypedOutput(note: string | null | undefined): unknown | undefined {
  if (!note) return undefined;
  let lastFence: string | undefined;
  for (const m of note.matchAll(JSON_FENCE_RE)) lastFence = m[1];
  const candidate = lastFence ?? note.trim();
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

/** What a reply says beside the value that `extractTypedOutput` takes from it, with `instead` in the place of that. */
export function besideTypedOutput(note: string, instead = ""): string {
  if (extractTypedOutput(note) === undefined) {
    return note;
  }
  const fence = [...note.matchAll(JSON_FENCE_RE)].at(-1);
  return fence
    ? note.slice(0, fence.index) + instead + note.slice(fence.index + fence[0].length)
    : instead;
}

/**
 * Navigate `obj` by a dotted `path`; empty path returns `obj` itself. Own fields only: a field the
 * step never returned must read as missing, not as a member every object inherits (`toString`), or a
 * guard on it passes.
 */
export function dotGet(obj: unknown, path: string): unknown {
  if (path === "") return obj;
  let cur: unknown = obj;
  for (const key of path.split(".")) {
    if (cur == null || typeof cur !== "object" || !Object.hasOwn(cur, key)) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

const STEP_REF_RE = /^steps\.(\d+)\.out(?:\.(.+))?$/;

/** Parse a `steps.<n>.out[.<path>]` reference into its parts, or null. */
export function parseStepRef(ref: string): { stepNumber: number; path: string } | null {
  const m = STEP_REF_RE.exec(ref.trim());
  if (!m) return null;
  return { stepNumber: parseInt(m[1], 10), path: m[2] ?? "" };
}

// SS2b: a `kitRef` value — `owner/slug` or a bare `slug` (each segment
// [a-z0-9][a-z0-9-]*). The runner dispatches such a value as a sub-kit (the
// kit-factory edge). This mirrors parseUsesDirective's static-slug normalization,
// factored out so the dynamic-uses resolution path validates identically.
const KITREF_RE = /^([a-z0-9][a-z0-9-]*)(?:\/([a-z0-9][a-z0-9-]*))?$/;

/**
 * Normalize a `kitRef` VALUE (e.g. a step's typed output bound onto a combinator's
 * kit port) to a canonical `owner/slug`, or null when malformed. A bare slug
 * adopts the `globalcaos/` owner (same default as a static `uses:` slug). Rejects
 * uppercase, whitespace, `..`, empty, more than two segments, and anything that is
 * a `{{…}}` template or a `steps.…` ref (those are resolved BEFORE this is called).
 */
export function parseKitRefValue(ref: string): string | null {
  if (typeof ref !== "string") return null;
  const t = ref.trim();
  const m = KITREF_RE.exec(t);
  if (!m) return null;
  return m[2] ? t : `globalcaos/${m[1]}`;
}

// SS5a (2026-06-06): the unified error envelope. Every step failure is CLASSIFIED
// into one of these kinds; `recoverable` is computed FROM the kind (a hard limit
// has zero expected value from a retry), so the onError policy router stays
// situation-derived, not hand-set per call-site. No silent failure (FOUNDATION §5):
// every error is classified + persisted on PlanStep.error + emitTrail'd.
export type ErrorKind =
  | "schema-mismatch"
  | "spawn-failure"
  | "timeout"
  | "budget-exceeded"
  | "guard-eval-error"
  | "sub-kit-failure"
  | "map-filter-resolution"
  | "missing-var"
  | "depth-limit"
  | "skill-not-found"
  | "recovery-exhausted"
  | "fallback-failed"
  | "execution-error";

/** A classified step failure. `recoverable` drives the onError policy: a recoverable
 * error may be retried; a non-recoverable one can only be caught by fallback /
 * continue-partial (retry is forbidden — it has zero expected value). */
export interface ClassifiedError {
  kind: ErrorKind;
  message: string;
  recoverable: boolean;
  details?: Record<string, unknown>;
}

/**
 * The recoverable kinds — the SINGLE SOURCE OF TRUTH the runner's recovery driver
 * consults. A retry MAY help ONLY for a transient timeout, a recoverable output-shape
 * mismatch, or a spawn failure. Everything else is a hard limit — retry is futile.
 *
 * `execution-error` (the generic "the step ran but reported error" / catch-all) IS
 * recoverable BY DEFAULT: retry is always opt-in via `onError: retry`, so retrying an
 * errored step the author explicitly marked retryable is the intent (bounded by
 * deriveRecoveryRetryBudget). The ONE place we must NOT retry — markError's auto-path
 * for a TRULY-unclassified failure (no ClassifiedError supplied) — passes an explicit
 * `recoverable:false` to classifyError, so a bare execution-error there stays terminal
 * while a classified step-failure remains retryable. Hard limits (budget-exceeded,
 * guard-eval-error, depth-limit, skill-not-found, map-filter-resolution) are futile → excluded.
 *
 * `missing-var` (a required recipe param/var had no resolved value) is DELIBERATELY
 * excluded too: a retry cannot conjure a value the caller never supplied — the only
 * remedy is to set it (the run fails CLEARLY; with `askIfMissing` it asks first).
 */
const RECOVERABLE_KINDS: ReadonlySet<ErrorKind> = new Set<ErrorKind>([
  "schema-mismatch",
  "timeout",
  "spawn-failure",
  "execution-error",
]);

/**
 * Is a retry worth attempting for this error kind? (Kind-derived, never author-set.)
 * This is the ONE function the runner calls to gate auto-retry — keep it the single
 * source of truth. Returns true ONLY for {schema-mismatch, timeout, spawn-failure};
 * false for everything else, INCLUDING execution-error (never auto-retry an
 * unclassified failure).
 */
export function isRecoverableKind(kind: ErrorKind): boolean {
  return RECOVERABLE_KINDS.has(kind);
}

/**
 * Construct a ClassifiedError, stamping `recoverable` FROM the kind via
 * isRecoverableKind (the single source of truth) unless an explicit override is
 * passed (used on the recovery-EXHAUSTED auto-path, where a once-recoverable error
 * is now terminal).
 */
export function classifyError(
  kind: ErrorKind,
  message: string,
  details?: Record<string, unknown>,
  recoverable?: boolean,
): ClassifiedError {
  return {
    kind,
    message,
    recoverable: recoverable ?? isRecoverableKind(kind),
    ...(details !== undefined ? { details } : {}),
  };
}

/** SS5a: a step's `onError:` recovery policy (parsed by parseOnErrorDirective in
 * recipe-runner.ts). `retry` carries the author's retryCount (a DOWNWARD cap; the
 * runner floors the real bound via deriveRecoveryRetryBudget) as either a literal
 * number or a `{{template}}` string resolved at dispatch. `fallback` carries a kitRef
 * (bare or owner-prefixed; validated by checkOnErrorRefs at seed). */
export type OnErrorPolicy =
  | { mode: "retry"; retryCount: string | number }
  | { mode: "fallback"; kitRef: string }
  | { mode: "continue-partial" };

const TEMPLATE_RE = /\{\{\s*(steps\.\d+\.out(?:\.[^}\s]+)?)\s*\}\}/g;

/**
 * Replace `{{steps.<n>.out.<path>}}` refs with values from `outputsByStep`
 * (1-based step number → that step's validated typed output). String values
 * pass through raw; objects/arrays are JSON-stringified. Unresolvable refs are
 * left verbatim — the seed-time compile check (Task 8) is the real guard.
 */
export function resolveStepRefs(text: string, outputsByStep: Map<number, unknown>): string {
  return text.replace(TEMPLATE_RE, (whole, ref: string) => {
    const parsed = parseStepRef(ref);
    if (!parsed) return whole;
    if (!outputsByStep.has(parsed.stepNumber)) return whole;
    const value = dotGet(outputsByStep.get(parsed.stepNumber), parsed.path);
    if (value === undefined) return whole;
    return typeof value === "string" ? value : JSON.stringify(value);
  });
}

export interface TypedValidationResult {
  ok: boolean;
  value?: unknown;
  /** Ajv error text, ready to append to a corrective re-dispatch prompt. */
  errorText?: string;
}

/**
 * Extract a typed object from a note and validate it against a compiled schema.
 * Returns ok + the value, or a human-readable errorText for the re-dispatch.
 */
export function validateTypedNote(
  note: string | null | undefined,
  validate: ValidateFunction,
): TypedValidationResult {
  const value = extractTypedOutput(note);
  if (value === undefined) {
    return { ok: false, errorText: "no fenced ```json output block was found in the reply" };
  }
  if (validate(value)) return { ok: true, value };
  const errorText = (validate.errors ?? [])
    .map((e) => `${e.instancePath || "(root)"} ${e.message ?? "invalid"}`)
    .join("; ");
  return { ok: false, value, errorText };
}
