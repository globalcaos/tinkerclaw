/**
 * FORK 2026-05-29: prefrontal/recipe-author — compose a kit/1.0 recipe on the fly.
 *
 * The matcher's NO-MATCH signal used to be a dead end: Jarvis was told "no
 * recipe fit" and that was that. This module closes the loop — Jarvis (or any
 * caller) composes a structured RecipeSpec and `prefrontal.kit.author` validates +
 * persists it as a real kit.md the matcher will pick up next turn. That makes
 * "compose any recipe on the fly" a functional yes, not a manual file edit.
 *
 * Pure here (no fs): buildRecipeMd + validateRecipeSpec are unit-testable. The RPC in
 * recipe-rpcs.ts does the sandboxed write via RecipeStore.writeKitFiles.
 *
 * See bible subagents-and-kits.md (kit/1.0 spec + sandbox enforcement).
 */

import { isDirectiveLine, maskCodeFences, type JsonSchema, type Port } from "./recipe-types.js";
import { collectWhenRefs } from "./when-eval.js";

export interface RecipeStepSpec {
  title: string;
  tools?: string[];
  doneWhen?: string;
  body: string;
  /** SS1: optional JSON-Schema the step's structured output must satisfy. */
  out?: JsonSchema;
  /** SS1: optional named input ports bound from prior steps' typed outputs. */
  in?: Port[];
  /** SS3: if set, this step invokes a stdlib skill primitive by id (`invoke skill:`). */
  invokeSkill?: string;
  /** SS2a: a `when:` guard expression over prior steps' typed outputs. */
  when?: string;
  /** SS2a: emit a `return:` early-exit marker (closes the plan after this step). */
  earlyExit?: boolean;
}

/** SS-params (2026-06-07): the supported recipe-parameter value types. */
export type RecipeParamType = "string" | "number" | "integer" | "boolean" | "enum" | "list<string>";

/**
 * SS-params: a typed declaration for one recipe parameter. Names + types + prompts
 * + constraints ONLY ever reach the published .md — real values live in the private
 * VarStore (~/.openclaw/recipe-vars.json). A `secret:true` default is never emitted
 * (PII boundary; see buildRecipeMd).
 */
export interface RecipeParamSpec {
  type: RecipeParamType;
  /** default false. */
  required?: boolean;
  /** must match `type` when present (and required must be absent/false). */
  default?: unknown;
  /** default false — masked in every emit; default stripped from the .md. */
  secret?: boolean;
  /** the prompt shown to the user / panel. */
  description?: string;
  /** string-only: a RegExp source the value must match. */
  pattern?: string;
  /** enum-only: the allowed values (required when type === "enum"). */
  enum?: string[];
  /** number- and integer-only: the smallest and the largest allowed value. */
  min?: number;
  max?: number;
}

/** What a number or an integer parameter must be, in words. */
export function numberRule({ type, min, max }: Partial<RecipeParamSpec>): string {
  return [
    type === "integer" ? "a whole number" : "a finite number",
    ...(min === undefined ? [] : [`at least ${min}`]),
    ...(max === undefined ? [] : [`at most ${max}`]),
  ].join(", ");
}

/** The value of a number or an integer parameter as its canonical text, or undefined when its declaration forbids it. */
export function numberValue(
  raw: string,
  { type, min = -Infinity, max = Infinity }: Partial<RecipeParamSpec>,
): string | undefined {
  const n = raw.trim() === "" ? Number.NaN : Number(raw);
  const allowed = Number.isFinite(n) && (type !== "integer" || Number.isInteger(n));
  return allowed && n >= min && n <= max ? String(n) : undefined;
}

export interface RecipeSpec {
  slug: string;
  title: string;
  summary: string;
  tags: string[];
  category?: string;
  triggers?: string[];
  goal?: string;
  whenToUse?: string[];
  steps: RecipeStepSpec[];
  /** 0-based step-index groups; serial chains = one index per group. */
  parallelismGroups?: number[][];
  parallelismNotes?: string;
  /** SS-params: typed parameter declarations (name → spec). */
  params?: Record<string, RecipeParamSpec>;
  constraints?: string[];
  safetyNotes?: string[];
  failuresOvercome?: string[];
}

export interface RecipeValidationResult {
  ok: boolean;
  errors: string[];
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
/** What can stand in `{{…}}`: no braces, no line break, no space at either end. */
const PARAM_NAME_RE = /^[^\s{}](?:[^{}\r\n]*[^\s{}])?$/;
const BLANK_TOP_RE = /^(?:[ \t]*\n)+/;
export const isRecipeSlug = (slug: string): boolean => SLUG_RE.test(slug);
const CANONICAL_CATEGORIES = [
  "coding",
  "writing",
  "communication",
  "analysis",
  "operations",
  "security",
  "marketing",
];

/** What the runner starts a step on (parseKitStepsAndParallelism in recipe-runner.ts). `\s` runs over a line break too. */
const STEP_HEADING_RE = /^#{1,6}\s+\d+\.\s+/m;
/** Every character that begins a new line for the `^` above. */
const LINE_BREAK_RE = /[\n\r\u2028\u2029]/;

/** For a text from outside that goes into a field of one line. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Validate a RecipeSpec before it is written to disk. Mirrors the merge-gate
 * invariants in subagents-and-kits.md: parseable slug/title/summary, ≥1 step,
 * parallelism groups that are in-range, non-overlapping, and cover every step.
 * Slug is also the on-disk directory name, so it must be traversal-safe.
 *
 * FORK 2026-12-22: the runner starts a step on every "### N. …" line, whatever field it
 * was written in, so no field may bring one along.
 */
export function validateRecipeSpec(spec: unknown): RecipeValidationResult {
  const errors: string[] = [];
  const s = spec as Partial<RecipeSpec> | null;
  const mustBeOneLine = (field: string, value: unknown): void => {
    if (typeof value === "string" && LINE_BREAK_RE.test(value)) {
      errors.push(`${field} must be one line`);
    }
  };
  /** `written` is the text as buildRecipeMd writes it: the first line of a list item stands behind its dash. */
  const mustHoldNoStep = (field: string, written: string): void => {
    if (STEP_HEADING_RE.test(written)) {
      errors.push(
        `${field} has a numbered markdown heading ("### N. …") that would reparse as a phantom step — reword it`,
      );
    }
  };

  if (!s || typeof s !== "object") {
    return { ok: false, errors: ["spec is not an object"] };
  }

  if (typeof s.slug !== "string" || !SLUG_RE.test(s.slug)) {
    errors.push(
      `slug must match ${SLUG_RE} (lowercase, no slashes or '..') — got ${JSON.stringify(s.slug)}`,
    );
  }
  if (typeof s.title !== "string" || !s.title.trim()) {
    errors.push("title is required");
  } else if (LINE_BREAK_RE.test(s.title)) {
    errors.push("title must be one line");
  } else if (STEP_HEADING_RE.test(`# ${s.title}`)) {
    errors.push(`title must not start with a number and a dot ("# 1. …" reads as a step)`);
  }
  if (typeof s.summary !== "string" || !s.summary.trim()) errors.push("summary is required");
  mustHoldNoStep("summary", `> ${s.summary}`);
  mustHoldNoStep("goal", s.goal ?? "");
  for (const field of ["whenToUse", "constraints", "safetyNotes", "failuresOvercome"] as const) {
    const items = s[field];
    for (const item of Array.isArray(items) ? items : []) {
      mustHoldNoStep(field, `- ${item}`);
    }
  }
  if (!Array.isArray(s.tags) || s.tags.length === 0) errors.push("tags must be a non-empty array");
  if (
    s.category !== undefined &&
    (typeof s.category !== "string" || !CANONICAL_CATEGORIES.includes(s.category))
  ) {
    errors.push(`category must be one of ${CANONICAL_CATEGORIES.join("|")}`);
  }
  if (!Array.isArray(s.steps) || s.steps.length === 0) {
    errors.push("steps must be a non-empty array");
  } else {
    s.steps.forEach((st, i) => {
      if (!st || typeof st !== "object") errors.push(`step ${i} is not an object`);
      else {
        if (typeof st.title !== "string" || !st.title.trim())
          errors.push(`step ${i} missing title`);
        if (typeof st.body !== "string" || !st.body.trim()) {
          errors.push(`step ${i} missing body`);
        } else {
          // A numbered markdown heading in the body would reparse as a PHANTOM
          // step (the runner splits on "### N. Title"), desyncing step count and
          // parallelism dispatch. Forbid it (review finding 2026-05-29). One inside a
          // code fence is an example: the runner does not split there.
          mustHoldNoStep(`step ${i} body`, maskCodeFences(st.body));
        }
        for (const field of ["title", "doneWhen", "invokeSkill"] as const) {
          mustBeOneLine(`step ${i} ${field}`, st[field]);
        }
        for (const tool of Array.isArray(st.tools) ? st.tools : []) {
          mustBeOneLine(`step ${i} tools`, tool);
        }
        // Written as JSON, which escapes a line feed but not every line break.
        mustHoldNoStep(`step ${i} out/in`, JSON.stringify([st.out, st.in]));
        // SS1: validate optional typed IO.
        if (st.out !== undefined) {
          if (st.out === null || typeof st.out !== "object" || Array.isArray(st.out)) {
            errors.push(`step ${i} out: must be a JSON-Schema object`);
          } else if ((st.out as { type?: unknown }).type !== "object") {
            errors.push(
              `step ${i} out: schema must have "type":"object" (typed step outputs are objects)`,
            );
          }
        }
        if (st.in !== undefined) {
          if (!Array.isArray(st.in)) {
            errors.push(`step ${i} in: must be an array of ports`);
          } else {
            st.in.forEach((port, j) => {
              if (!port || typeof port !== "object") {
                errors.push(`step ${i} port ${j} is not an object`);
                return;
              }
              if (typeof port.name !== "string" || !port.name.trim())
                errors.push(`step ${i} port ${j} missing name`);
              if (typeof port.from !== "string" || !/^steps\.\d+\.out(\.[^\s]+)?$/.test(port.from))
                errors.push(
                  `step ${i} port ${j} from must be a steps.<n>.out[.<path>] reference — got ${JSON.stringify(port.from)}`,
                );
            });
          }
        }
        // SS2a: a when: guard must be a non-empty expression whose refs point to
        // strictly-earlier steps (existence-only; the runner's checkWhenRefs re-checks fields).
        if (st.when !== undefined) {
          if (typeof st.when !== "string" || st.when.trim() === "") {
            errors.push(`step ${i + 1}: when: must be a non-empty string`);
          } else {
            mustBeOneLine(`step ${i + 1}: when:`, st.when);
            for (const refStr of collectWhenRefs(st.when)) {
              const m = /^steps\.(\d+)\.out/.exec(refStr);
              if (!m) {
                errors.push(`step ${i + 1}: when: "${refStr}" is not a steps.<n>.out reference`);
                continue;
              }
              const n = parseInt(m[1], 10);
              if (n < 1 || n >= i + 1)
                errors.push(`step ${i + 1}: when: step ${n} must precede it`);
            }
          }
        }
      }
    });
  }

  // SS-params: typed parameter declarations. Names + types + prompts + constraints
  // only; values never live here. Reserved names collide with the {{…}} namespace.
  const PARAM_TYPES: RecipeParamType[] = [
    "string",
    "number",
    "integer",
    "boolean",
    "enum",
    "list<string>",
  ];
  if (s.params !== undefined) {
    if (s.params === null || typeof s.params !== "object" || Array.isArray(s.params)) {
      errors.push("params must be an object mapping name → spec");
    } else {
      for (const [name, raw] of Object.entries(s.params as Record<string, unknown>)) {
        if (name === "item" || name === "index" || /^steps\./.test(name)) {
          errors.push(`params.${name} is a reserved name (item/index/steps.* collide with {{…}})`);
          continue;
        }
        mustBeOneLine(`the name of params.${name}`, name);
        if (!PARAM_NAME_RE.test(name)) {
          errors.push(`params: ${JSON.stringify(name)} cannot be used as {{…}} in a step`);
          continue;
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          errors.push(`params.${name} is not an object`);
          continue;
        }
        const p = raw as Partial<RecipeParamSpec>;
        if (typeof p.type !== "string" || !PARAM_TYPES.includes(p.type as RecipeParamType)) {
          errors.push(`params.${name}.type must be one of ${PARAM_TYPES.join("|")}`);
        }
        if (p.required !== undefined && typeof p.required !== "boolean")
          errors.push(`params.${name}.required must be a boolean`);
        if (p.secret !== undefined && typeof p.secret !== "boolean")
          errors.push(`params.${name}.secret must be a boolean`);
        // enum presence ↔ type === "enum".
        if (p.type === "enum") {
          if (
            !Array.isArray(p.enum) ||
            p.enum.length === 0 ||
            !p.enum.every((e) => typeof e === "string")
          )
            errors.push(`params.${name}.enum must be a non-empty string[] when type is "enum"`);
        } else if (p.enum !== undefined) {
          errors.push(`params.${name}.enum is only allowed when type is "enum"`);
        }
        // pattern: string-only, must compile.
        if (p.pattern !== undefined) {
          if (p.type !== "string") {
            errors.push(`params.${name}.pattern is only allowed when type is "string"`);
          } else if (typeof p.pattern !== "string") {
            errors.push(`params.${name}.pattern must be a string`);
          } else {
            try {
              new RegExp(p.pattern);
            } catch {
              errors.push(`params.${name}.pattern is not a valid RegExp: ${p.pattern}`);
            }
          }
        }
        // min, max: numbers only, and they must leave a value.
        for (const limit of ["min", "max"] as const) {
          if (p[limit] === undefined) {
            continue;
          }
          if (p.type !== "number" && p.type !== "integer") {
            errors.push(
              `params.${name}.${limit} is only allowed when type is "number" or "integer"`,
            );
          } else if (typeof p[limit] !== "number" || !Number.isFinite(p[limit])) {
            errors.push(`params.${name}.${limit} must be a finite number`);
          }
        }
        if (typeof p.min === "number" && typeof p.max === "number" && p.min > p.max) {
          errors.push(`params.${name}.min is above max`);
        }
        // default: cannot coexist with required; must satisfy type (+ pattern when string).
        if (p.default !== undefined) {
          if (p.required === true) {
            errors.push(`params.${name}: required and default are mutually exclusive`);
          }
          const d = p.default;
          switch (p.type) {
            case "string":
              if (typeof d !== "string") errors.push(`params.${name}.default must be a string`);
              else if (typeof p.pattern === "string") {
                try {
                  if (!new RegExp(p.pattern).test(d))
                    errors.push(`params.${name}.default must match /${p.pattern}/`);
                } catch {
                  /* pattern compile error already reported above */
                }
              }
              break;
            case "number":
            case "integer":
              if (typeof d !== "number" || numberValue(String(d), p) === undefined) {
                errors.push(`params.${name}.default must be ${numberRule(p)}`);
              }
              break;
            case "boolean":
              if (typeof d !== "boolean") errors.push(`params.${name}.default must be a boolean`);
              break;
            case "list<string>":
              if (!Array.isArray(d) || !d.every((e) => typeof e === "string"))
                errors.push(`params.${name}.default must be a string[]`);
              break;
            case "enum":
              if (typeof d !== "string" || !(Array.isArray(p.enum) && p.enum.includes(d)))
                errors.push(`params.${name}.default must be a member of its enum`);
              break;
          }
        }
      }
    }
  }

  // Parallelism groups: in-range, non-overlapping, full coverage.
  if (s.parallelismGroups !== undefined) {
    const stepCount = Array.isArray(s.steps) ? s.steps.length : 0;
    if (!Array.isArray(s.parallelismGroups)) {
      errors.push("parallelismGroups must be an array of arrays");
    } else {
      const seen = new Set<number>();
      for (const group of s.parallelismGroups) {
        if (!Array.isArray(group) || group.length === 0) {
          errors.push("each parallelism group must be a non-empty array");
          continue;
        }
        for (const idx of group) {
          if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= stepCount) {
            errors.push(
              `parallelism group references invalid step index ${idx} (steps=${stepCount}, must be a 0-based integer)`,
            );
          } else if (seen.has(idx)) {
            errors.push(`parallelism group repeats step index ${idx}`);
          } else {
            seen.add(idx);
          }
        }
      }
      if (errors.length === 0 && seen.size !== stepCount) {
        errors.push(
          `parallelism groups cover ${seen.size}/${stepCount} steps — every step must appear exactly once`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function yamlList(items: string[] | undefined): string {
  if (!items || items.length === 0) return "[]";
  return "\n" + items.map((t) => `  - ${JSON.stringify(t)}`).join("\n");
}

function defaultGroups(stepCount: number): number[][] {
  // Conservative default: fully serial (one step per group). Authors override
  // with explicit independence; we never assume parallelism we weren't told about.
  return Array.from({ length: stepCount }, (_, i) => [i]);
}

/**
 * FORK 2026-12-22: the text of a new step. The runner takes a directive in any case, but recipes and documents write all of
 * them small, and a text may well begin with `Return:` and a list, or with `When: …`. Such a line becomes bold: then the
 * runner reads the beginning of the text in it.
 */
export function newStepText(body: string): string {
  const lines = body.split("\n");
  const isMeant = (line: string) => isDirectiveLine(line) && /^\s*[a-z]/.test(line);
  const first = lines.findIndex((line) => line.trim() !== "" && !isMeant(line));
  if (first >= 0 && isDirectiveLine(lines[first])) {
    lines[first] = lines[first].replace(/^(\s*)([^:]+:)/, "$1**$2**");
  }
  return lines.join("\n");
}

/**
 * One step as the runner reads it. The runner takes directives from the first unbroken block of lines only, so a
 * directive that leads the body joins the ones from the fields, above the `**Tools:**` / `**Done when:**` lines.
 * What the body says already is not said twice, so a recipe that was read can be written again.
 */
export function renderStep(st: RecipeStepSpec, heading: string): string {
  const fields: string[] = [];
  // SS1: typed-port directives lead the step body (single-line JSON), mirroring `uses:`.
  if (st.out !== undefined) {
    fields.push(`out: ${JSON.stringify(st.out)}`);
  }
  if (st.in !== undefined) {
    fields.push(`in: ${JSON.stringify(st.in)}`);
  }
  // SS3: invoke a stdlib skill primitive inline (sibling directive of out:/in:/uses:).
  if (st.invokeSkill) {
    fields.push(`invoke skill: ${st.invokeSkill}`);
  }
  // SS2a: control-flow directives (guard + early-exit), siblings of the above.
  if (st.when) {
    fields.push(`when: ${st.when}`);
  }
  if (st.earlyExit) {
    fields.push(`return:`);
  }
  const notes: string[] = [];
  if (st.tools && st.tools.length > 0) {
    notes.push(`**Tools:** ${st.tools.join(", ")}`);
  }
  if (st.doneWhen) {
    notes.push(`**Done when:** ${st.doneWhen}`);
  }

  const lines = st.body.replace(BLANK_TOP_RE, "").split("\n");
  const end = lines.findIndex((line) => !isDirectiveLine(line));
  const lead = end < 0 ? lines : lines.slice(0, end);
  const rest = lines.slice(lead.length).join("\n");
  const said = new Set(lead.map((line) => line.trim().toLowerCase()));
  const top = [...fields.filter((line) => !said.has(line.toLowerCase())), ...lead].join("\n");
  const notesLeft = notes.filter((note) => !lines.some((line) => line.trim() === note));
  const parts =
    lead.length > 0 && notesLeft.length === 0
      ? [rest ? `${top}\n${rest}` : top]
      : [top, notesLeft.join("\n"), rest.replace(BLANK_TOP_RE, "")];
  return [heading, ...parts].filter((part) => part !== "").join("\n\n");
}

/**
 * Assemble a kit/1.0 markdown document from a validated RecipeSpec. The frontmatter
 * keys (schema/slug/title/summary/tags/category/parallelism.groups) are exactly
 * the ones the matcher (recipe-matcher.ts) and the lister (recipe-rpcs.ts parseKitMd)
 * read. Step headings use the canonical `### N. Title` form the runner parses.
 */
export function buildRecipeMd(spec: RecipeSpec): string {
  const groups =
    spec.parallelismGroups && spec.parallelismGroups.length > 0
      ? spec.parallelismGroups
      : defaultGroups(spec.steps.length);

  // The matcher scores against `tags` (not `triggers`), so fold trigger phrases
  // into the tag set — otherwise an authored kit's trigger phrases would never
  // make it matchable (review finding 2026-05-29). Dedup, lowercase.
  const tagSet = new Set<string>();
  for (const t of [...spec.tags, ...(spec.triggers ?? [])]) {
    const v = String(t).trim().toLowerCase();
    if (v) tagSet.add(v);
  }
  const allTags = [...tagSet];

  const fm: string[] = [
    "---",
    `schema: "kit/1.0"`,
    `slug: ${JSON.stringify(spec.slug)}`,
    `title: ${JSON.stringify(spec.title)}`,
    `summary: ${JSON.stringify(spec.summary)}`,
    `version: "1.0.0"`,
    `owner: "globalcaos"`,
    `license: "MIT"`,
    `category: ${JSON.stringify(spec.category ?? "operations")}`,
    `tags: [${allTags.map((t) => JSON.stringify(t)).join(", ")}]`,
    `testedHarnesses: ["OpenClaw", "Claude Code"]`,
    `authoredBy: "jarvis-on-the-fly"`,
    "parallelism:",
    "  groups:",
    ...groups.map((g) => `    - [${g.join(", ")}]`),
  ];
  if (spec.parallelismNotes) {
    fm.push("  notes: |");
    for (const line of spec.parallelismNotes.split("\n")) fm.push(`    ${line}`);
  }
  // SS-params: emit declared params as inline-flow YAML maps (round-trip cleanly via
  // the `yaml` parser). A secret:true param NEVER emits its default — values stay private.
  if (spec.params && Object.keys(spec.params).length > 0) {
    fm.push("params:");
    for (const [name, param] of Object.entries(spec.params)) {
      const safe: RecipeParamSpec = param.secret ? { ...param, default: undefined } : param;
      const fields: string[] = [`type: ${JSON.stringify(safe.type)}`];
      if (safe.required !== undefined) {
        fields.push(`required: ${safe.required}`);
      }
      if (safe.default !== undefined) fields.push(`default: ${JSON.stringify(safe.default)}`);
      if (safe.secret) fields.push("secret: true");
      if (safe.description) fields.push(`description: ${JSON.stringify(safe.description)}`);
      if (safe.pattern) fields.push(`pattern: ${JSON.stringify(safe.pattern)}`);
      if (safe.enum) fields.push(`enum: [${safe.enum.map((e) => JSON.stringify(e)).join(", ")}]`);
      if (safe.min !== undefined) {
        fields.push(`min: ${safe.min}`);
      }
      if (safe.max !== undefined) {
        fields.push(`max: ${safe.max}`);
      }
      fm.push(`  ${JSON.stringify(name)}: { ${fields.join(", ")} }`);
    }
  }
  fm.push("---", "");

  const body: string[] = [];
  body.push(`# ${spec.title}`, "");
  body.push(`> ${spec.summary}`, "");
  if (spec.goal) body.push("## Goal", "", spec.goal, "");
  if (spec.whenToUse && spec.whenToUse.length > 0) {
    body.push("## When to Use", "");
    for (const w of spec.whenToUse) body.push(`- ${w}`);
    body.push("");
  }
  body.push("## Steps", "");
  spec.steps.forEach((st, i) => {
    body.push(renderStep(st, `### ${i + 1}. ${st.title}`), "");
  });
  if (spec.constraints && spec.constraints.length > 0) {
    body.push("## Constraints", "");
    for (const c of spec.constraints) body.push(`- ${c}`);
    body.push("");
  }
  if (spec.safetyNotes && spec.safetyNotes.length > 0) {
    body.push("## Safety Notes", "");
    for (const c of spec.safetyNotes) body.push(`- ${c}`);
    body.push("");
  }
  if (spec.failuresOvercome && spec.failuresOvercome.length > 0) {
    body.push("## Failures Overcome", "");
    for (const c of spec.failuresOvercome) body.push(`- ${c}`);
    body.push("");
  }

  // yamlList is exported-in-spirit for future tags-as-block usage; keep ref.
  void yamlList;

  return fm.join("\n") + body.join("\n").trimEnd() + "\n";
}
