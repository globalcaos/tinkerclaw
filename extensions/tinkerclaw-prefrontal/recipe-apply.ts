/**
 * FORK 2026-05-31 — J5 CEREBELLUM: recipe SELF-APPLY loop (Darwin-Gödel, the apply half).
 *
 * recipe-evolution.ts (engram) PROPOSES autoPromotable mutations for a low-success recipe
 * but never applies them — the proposal's `payload` is an opaque INTENT note ("add a
 * verification/guard step before the failing action"), not a concrete edit. This module is
 * the apply half: given an autoPromotable proposal, it (1) loads the recipe, (2) SNAPSHOTS
 * the current content to an append-only archive (the rollback net — there was none before),
 * (3) has an LLM say what to change for the op+intent: the words of one step, one new step, or one
 * criterion, (4) puts that into the recipe's text, where every other byte stays (recipe-edit.ts), and
 * VALIDATES the result, and (5) writes it ONLY if valid.
 *
 * AUTONOMY, BOUNDED BY FIVE RAILS:
 *   1. STRICT PROMOTE GATE — only `autoPromotable` proposals reach here (recipe-evolution:
 *      success FAR below floor, runs >> the proposal minimum); the clearest correctives only.
 *   2. AUTHORSHIP GUARD — only Jarvis-authored kits (`authoredBy: jarvis-*`) are mutated.
 *      Hand-curated recipes are NEVER touched.
 *   3. SNAPSHOT-BEFORE-WRITE — the prior content is archived (never-delete) before any write,
 *      so every auto-mutation is one-command reversible.
 *   4. VALIDATE-OR-SKIP — a change that does not fit the recipe, or leaves one that fails
 *      validateRecipeSpec, is DROPPED; the original recipe is kept untouched. A bad rewrite is a
 *      no-op, never a corruption.
 *   5. KILL-SWITCH — the whole loop is gated by RECIPE_AUTOAPPLY_ENABLED (see isApplyEnabled).
 *
 * Pure helpers (buildRewritePrompt / extractJsonObject / isJarvisAuthored) are unit-testable; the
 * I/O (load/snapshot/rewrite/write) is injected via ApplyDeps so the orchestration tests run
 * with no gateway, no fs, and no LLM.
 */

import { oneLine, validateRecipeSpec } from "./recipe-author.js";
import { insertStep, replaceStepProse, setDoneWhen, stepProse } from "./recipe-edit.js";
import { normTitle, splitSteps } from "./recipe-extract.js";
import { invalidateRecipeIndexCache } from "./recipe-matcher.js";
import { parseRecipeMd } from "./recipe-parse.js";
import { splitFrontmatter } from "./recipe-text.js";

/** The mutation directive this loop applies (the autoPromotable subset of MutationProposal). */
export interface ApplyProposalInput {
  recipeId: string;
  op: string;
  /** Opaque intent note from the Cerebellum (payload.note), e.g. "add a guard step". */
  intent: string;
  rationale: string;
  /**
   * SS4: structured proposal payload. For `rewrite_step_text` it carries
   * `{ stepIndex, stepTitle?, dominantKind?, failureRate? }` — the single step to
   * sharpen + the dominant failure context for the rewrite prompt.
   */
  payload?: {
    stepIndex?: number;
    stepTitle?: string;
    dominantKind?: string;
    failureRate?: number;
    [key: string]: unknown;
  };
}

export interface ApplyDeps {
  /** Load a recipe's current kit.md text + path by slug; null if it does not exist. */
  loadKitText: (slug: string) => Promise<{ path: string; text: string } | null>;
  /** Snapshot the current text to the append-only archive; returns the archive path. */
  snapshot: (slug: string, text: string) => Promise<string>;
  /** LLM rewrite: the change to make, as raw text that holds the JSON object buildRewritePrompt asks for. */
  rewrite: (currentText: string, op: string, intent: string) => Promise<string | undefined>;
  /**
   * SS4: per-STEP rewrite — given one struggling step's own words + title +
   * dominant failure kind/message, return ONLY the improved words (no JSON, no
   * fences). Optional: when absent the rewrite_step_text branch
   * returns reason:"rewrite-empty" (a no-op, never a corruption). Only
   * prefrontal.recipe.optimize wires it.
   */
  rewriteStep?: (
    stepBody: string,
    stepTitle: string,
    dominantKind: string,
    message: string,
  ) => Promise<string | undefined>;
  /** Write `next` over `was`, the text that was loaded. Refuses when the file holds something else by now. */
  write: (path: string, next: string, was: string) => Promise<{ ok: boolean; note?: string }>;
  log?: { info?: (m: string) => void; warn?: (m: string) => void };
}

export interface ApplyResult {
  recipeId: string;
  applied: boolean;
  reason:
    | "applied"
    | "recipe-missing"
    | "curated-skip"
    | "snapshot-failed"
    | "rewrite-empty"
    | "rewrite-invalid"
    | "author-rejected";
  archivePath?: string;
  /** Why the change does not fit when reason === "rewrite-invalid", or why there is no snapshot. */
  errors?: string[];
}

/** Master gate. Explicit opt-in (RECIPE_AUTOAPPLY_ENABLED="true") so it is OFF in tests/clones
 *  and ON only where openclaw.json sets it — matching the supersede/semantic flags. */
export function isApplyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RECIPE_AUTOAPPLY_ENABLED === "true";
}

/**
 * Authorship guard, shared with the author RPC (recipe-rpcs.ts): only kits this fork itself
 * authored (`authoredBy: jarvis-*`) may be auto-mutated. Hand-curated kits have no such field
 * and are protected. Pure + testable.
 */
export function isJarvisAuthored(kitText: string): boolean {
  const { yaml } = splitFrontmatter(kitText);
  return yaml !== null && /^authoredBy:\s*["']?jarvis/im.test(yaml);
}

const REPLY_SHAPE: Record<string, string> = {
  add_step: `{ "before": <the number of the current step the new one goes in front of; leave it out to add it at the end>,
  "title": "<string>", "body": "<what the worker has to do>", "tools": ["<string>", ...]?, "doneWhen": "<one line>"? }`,
  tighten_criteria: `{ "step": <the number of the step>, "doneWhen": "<its new, stricter completion criterion, one line>" }`,
};

/** Compose the rewrite prompt. The subagent must return ONLY a JSON object with the one change. Pure. */
export function buildRewritePrompt(currentText: string, op: string, intent: string): string {
  return `You are a RECIPE-EVOLUTION editor. A recipe (an OpenClaw "kit/1.0" markdown file) has a
low success rate, and the Cerebellum proposed this corrective mutation:

  op:     ${op}
  intent: ${intent}

Choose the SMALLEST change that addresses the intent. Every other part of the recipe stays as it is, and
its later steps are renumbered for you, so do not repeat them. Output ONLY a single JSON object (no prose,
no code fences) that describes the change, with this shape:

${REPLY_SHAPE[op] ?? "{}"}

The body is plain instruction text: no numbered markdown headings and no directive lines (out:/in:/uses:/when:/
onError:). Here is the CURRENT recipe:

--- BEGIN RECIPE ---
${currentText}
--- END RECIPE ---`;
}

/**
 * SS4: compose the per-STEP rewrite prompt. It asks the subagent for ONLY the rewritten
 * words of a single struggling step, given its dominant field failure. Pure.
 */
export function buildStepRewritePrompt(
  stepBody: string,
  stepTitle: string,
  dominantKind: string,
  message: string,
): string {
  return `You are a RECIPE-STEP editor. One step of an OpenClaw "kit/1.0" recipe keeps
FAILING in the field, dominantly with this error class:

  step:           ${stepTitle}
  dominant error: ${dominantKind}
  last message:   ${message}

Rewrite the step's INSTRUCTION TEXT so a worker following it avoids that failure
mode — add the missing precondition / verification / explicit budget / clearer
success criterion that the failures imply. Keep the step's PURPOSE identical and the
prose concise. Do NOT add numbered markdown headings ("### N. …" reparses as a
phantom step). Output ONLY the rewritten step body prose — no JSON, no code fences,
no commentary, no leading directives (out:/in:/uses:/when:/onError:). The step keeps
its directives, its tools and its completion criterion; they are not shown here. Here
is the CURRENT step body:

--- BEGIN STEP BODY ---
${stepBody}
--- END STEP BODY ---`;
}

/**
 * Extract the JSON object from an LLM reply. Tolerates code fences + leading/trailing prose by
 * taking the first balanced top-level JSON object. Returns undefined if none parses. Pure.
 */
export function extractJsonObject(reply: string | undefined): Record<string, unknown> | undefined {
  if (!reply || !reply.trim()) return undefined;
  // Strip ```json fences if present.
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(reply);
  const candidate = fenced ? fenced[1] : reply;
  const start = candidate.indexOf("{");
  if (start < 0) return undefined;
  // Walk to the matching closing brace (string-aware) so trailing prose does not break parse.
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

const textOf = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * The recipe's text with the one change of this proposal in it, or undefined when the model gave none.
 * Throws when the change does not fit the recipe.
 */
async function changedText(
  input: ApplyProposalInput,
  text: string,
  deps: ApplyDeps,
): Promise<string | undefined> {
  // SS4: per-step sharpening — only the words of the struggling step change.
  if (input.op === "rewrite_step_text") {
    const stepIndex = input.payload?.stepIndex ?? -1;
    const { title, prose } = stepProse(text, stepIndex);
    const meant = input.payload?.stepTitle;
    if (meant !== undefined && normTitle(meant) !== normTitle(title)) {
      throw new Error(`step ${stepIndex + 1} is "${title}" now, the proposal is about "${meant}"`);
    }
    const improved = await deps.rewriteStep?.(
      prose,
      title,
      input.payload?.dominantKind ?? "execution-error",
      input.rationale,
    );
    return improved?.trim() ? replaceStepProse(text, stepIndex, improved) : undefined;
  }
  if (!Object.hasOwn(REPLY_SHAPE, input.op)) {
    throw new Error(`"${input.op}" is not applied automatically`);
  }
  const change = extractJsonObject(await deps.rewrite(text, input.op, input.intent));
  if (!change) {
    return undefined;
  }
  if (input.op === "tighten_criteria") {
    return setDoneWhen(text, Number(change.step) - 1, textOf(change.doneWhen));
  }
  const place = change.before == null ? splitSteps(text).length : Number(change.before) - 1;
  return insertStep(text, place, {
    title: textOf(change.title),
    body: textOf(change.body),
    ...(Array.isArray(change.tools) ? { tools: change.tools.map(String) } : {}),
    doneWhen: textOf(change.doneWhen),
  });
}

/**
 * Apply one autoPromotable mutation proposal. Orchestrates the five rails. Never throws — every
 * failure mode returns a typed ApplyResult and leaves the recipe untouched (except a successful
 * apply, which is preceded by a snapshot). I/O is injected for testability.
 */
export async function applyMutationProposal(
  input: ApplyProposalInput,
  deps: ApplyDeps,
): Promise<ApplyResult> {
  const { recipeId } = input;
  const loaded = await deps.loadKitText(recipeId);
  if (!loaded) {
    deps.log?.warn?.(`[recipe-apply] ${recipeId}: recipe not found — skip`);
    return { recipeId, applied: false, reason: "recipe-missing" };
  }
  // Rail 2: never auto-mutate a hand-curated recipe.
  if (!isJarvisAuthored(loaded.text)) {
    deps.log?.info?.(
      `[recipe-apply] ${recipeId}: curated (not jarvis-authored) — skip, needs human`,
    );
    return { recipeId, applied: false, reason: "curated-skip" };
  }
  // Rail 3: snapshot BEFORE any write (rollback net).
  let archivePath: string;
  try {
    archivePath = await deps.snapshot(recipeId, loaded.text);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    deps.log?.warn?.(`[recipe-apply] ${recipeId}: snapshot failed (${why}) — keep original`);
    return { recipeId, applied: false, reason: "snapshot-failed", errors: [why] };
  }
  const keepOriginal = (
    reason: "rewrite-empty" | "rewrite-invalid",
    errors?: string[],
  ): ApplyResult => {
    deps.log?.warn?.(
      `[recipe-apply] ${recipeId}: ${reason}${errors ? ` (${errors.join("; ")})` : ""} — keep original`,
    );
    return { recipeId, applied: false, reason, archivePath, ...(errors ? { errors } : {}) };
  };
  let next: string | undefined;
  try {
    next = await changedText(input, loaded.text, deps);
  } catch (err) {
    return keepOriginal("rewrite-invalid", [err instanceof Error ? err.message : String(err)]);
  }
  if (next === undefined) {
    return keepOriginal("rewrite-empty");
  }
  // Rail 4: validate-or-skip.
  const spec = parseRecipeMd(next);
  // an older recipe may have a title of two lines, and that is not what the rewrite changed
  const v = validateRecipeSpec({ ...spec, title: oneLine(spec.title) });
  if (!v.ok) {
    return keepOriginal("rewrite-invalid", v.errors);
  }
  const res = await deps.write(loaded.path, next, loaded.text);
  if (!res.ok) {
    deps.log?.warn?.(
      `[recipe-apply] ${recipeId}: author rejected (${res.note ?? "?"}) — kept original`,
    );
    return { recipeId, applied: false, reason: "author-rejected", archivePath };
  }
  // FORK 2026-06 (Upgrade 1): the recipe file on disk just changed, so drop the
  // matcher's in-memory kit index — otherwise the autonomous rewrite would only
  // take effect after a process restart (or an unrelated dir-mtime bump). Done
  // here (not only in the injected write) so it holds for ANY write
  // implementation, and ONLY on a successful apply so a no-op never triggers a
  // spurious catalog re-scan.
  invalidateRecipeIndexCache();
  deps.log?.info?.(
    `[recipe-apply] ${recipeId}: APPLIED op=${input.op} (snapshot ${archivePath}); ${res.note ?? ""}`,
  );
  return { recipeId, applied: true, reason: "applied", archivePath };
}
