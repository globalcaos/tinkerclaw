/**
 * FORK: prefrontal/recipe-runner — Consumes parallelism.groups from kit frontmatter
 * and dispatches each group's steps as parallel subagents via
 * scripts/openclaw-spawn-subagent.mjs. Plan-row status is the per-step write
 * barrier: in_progress → done (or error on failure).
 *
 * Wired in by: recipe-rpcs.ts (prefrontal.kit.run RPC) which delegates here.
 *
 * Parallelism contract:
 *   parallelism.groups is a list of step-index arrays.
 *   Steps within the same inner array fan out in parallel.
 *   The next group does not start until ALL steps in the prior group are settled.
 *   Absent parallelism block → each step is its own group (fully sequential).
 *
 * Spawn mechanism:
 *   In full gateway mode, dispatches via scripts/openclaw-spawn-subagent.mjs
 *   (node child_process.spawn). A step ends with the last message of its subagent
 *   (RecipeRunOptions.workerReply), which becomes the note of its plan row.
 *
 *   In dryRun mode, prints the dispatch plan as JSON without spawning anything.
 *   Useful when the gateway is not running or for testing.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import AjvPkg, { type ValidateFunction } from "ajv";
import type { Plan } from "openclaw/plugin-sdk/fork-prefrontal-schema";
import type { SkillLibrary } from "openclaw/plugin-sdk/fork-recipe-engine";
import { emitEvent } from "openclaw/plugin-sdk/fork-telemetry";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { parse as parseYaml } from "yaml";
import { deriveCombinatorFanOut, deriveUsesDepthBudget } from "./combinator-budget.js";
import { deriveOverseerLoopBudget } from "./overseer-budget.js";
import {
  isActivePlan,
  PLAN_REPLACED,
  PlanLostError,
  type PlanStore,
  type StoredPlan,
} from "./plan-store.js";
import { numberRule, numberValue, type RecipeParamSpec } from "./recipe-author.js";
import { locateRecipe } from "./recipe-locate.js";
import { splitFrontmatter } from "./recipe-text.js";
import {
  resolveStepRefs,
  parseStepIoDirectives,
  stripStepIoDirectives,
  extractTypedOutput,
  besideTypedOutput,
  validateTypedNote,
  withSchemaInstruction,
  correctionTask,
  parseStepRef,
  parseKitRefValue,
  classifyError,
  isRecoverableKind,
  dotGet,
  maskCodeFences,
  type JsonSchema,
  type Port,
  type ClassifiedError,
  type OnErrorPolicy,
  type TypedValidationResult,
} from "./recipe-types.js";
import { deriveRecoveryRetryBudget } from "./recovery-budget.js";
import { deriveRedispatchBudget } from "./redispatch-budget.js";
import { evaluateWhen, collectWhenRefs, whenError } from "./when-eval.js";

// SS1: Ajv validates typed step outputs (mirrors recipe-rpcs.ts).
const AjvCtor = AjvPkg as unknown as typeof import("ajv").default;

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RecipeRunOptions {
  /** e.g. "globalcaos/feature" */
  kitRef: string;
  /** plan's session key — used as the plan row identifier */
  sessionKey: string;
  /** what the run is for: it stands on the plan and in the task of every worker */
  intent: string;
  /** parameter substitution values applied to step body text */
  parameters?: Record<string, string>;
  /**
   * FORK 2026-12-22: the values saved for these parameters of a recipe. The caller resolves the parameters of the recipe it
   * starts; a sub-recipe declares its own, and what its step does not give it comes from here.
   */
  savedValues?: (kitRef: string, params: Record<string, RecipeParamSpec>) => Record<string, string>;
  /** if true, print the dispatch plan but do not spawn any subagents */
  dryRun?: boolean;
  /** for injection in tests / alternate deploy environments */
  planStore?: PlanStore;
  /** path to the kits directory (default: co-located kits/ dir) */
  ownRecipesDir?: string;
  /** path to the install sandbox (for downloaded kits) */
  recipeInstallSandbox?: string;
  /** FORK 2026-05-29 composition: recursion depth (sub-kits invoked via `uses:`). */
  _depth?: number;
  /** FORK 2026-05-29 composition: kitRefs already on the call stack (cycle guard). */
  _usesChain?: string[];
  /** Composition: looks at the parent run's plan; rejects once the parent lost it, so the sub-kit stops too. */
  _parentPlan?: () => Promise<unknown>;
  /** Composition: with `resume`, when the parent's plan was made; an older plan on this session is another run's. */
  _resumeSince?: string;
  /** Composition: gets the result before the plan of this sub-kit is closed, and saves it in the plan of the parent. */
  _onEnd?: (result: RecipeRunResult) => Promise<void>;
  /** Composition: what the steps before this sub-kit gave. */
  _priorArtifacts?: PriorArtifact[];
  /** Composition: what the first run is for; `intent` only names the step of the parent. */
  _request?: string;
  /**
   * Composition: the last word of this sub-kit can end the `loop: until-dry` that runs it. Its value is what is `new`, or
   * the `whole` when a step behind the one that runs it needs that.
   */
  _untilDry?: "new" | "whole";
  /** Composition: the limits of the step that runs this sub-kit. Its workers stay within them. */
  _limits?: WorkerLimits;
  /** Composition: the element of a list this sub-kit works on, for its guards; `parameters` has the texts of both. */
  _element?: { item: unknown; index: number };
  /**
   * FORK 2026-05-30 durable checkpointing (Upgrade 5).
   * When true, an existing plan for this sessionKey with the SAME kitRef that is
   * in_progress, or was left waiting for an answer, is resumed: the steps it has
   * settled are skipped, a step that had begun goes on from what it had come to
   * (StepProgress), a sub-kit that was running goes on too, and prior steps'
   * artifacts are injected into later steps' tasks.
   * Default policy (2026-05-30): NO silent re-attach — auto-resume fires
   * only when resume:true is passed. A bare run always force-restarts at step 0.
   * Either way the session is this run's: an older run still alive on it stops.
   */
  resume?: boolean;
  /** FORK 2026-05-30 (Upgrade 5): optional in-flight checkpoint heartbeat sink. */
  onCheckpoint?: CheckpointEmitter;
  /**
   * FORK 2026-05-30 (Upgrade 5): per-step spawn injection seam. Defaults to the
   * real openclaw-spawn-subagent.mjs helper (`spawnStep`). Tests inject a no-op
   * so a mock planStore can drive step completion without a live gateway — the
   * real dispatch path stays untouched in production.
   */
  _spawnStep?: (task: string, label: string, spawnOpts?: SpawnOpts) => Promise<SpawnResult>;
  /**
   * FORK 2026-12-22: the final reply of a worker this run started, which settles its step; rejects when the worker failed,
   * said nothing at its end, or needed longer. Without it the row has to be marked by somebody else.
   */
  workerReply?: (worker: StepWorker, timeoutMs: number) => Promise<string>;
  /**
   * FORK 2026-05-31: recipe-state observability sink. runRecipe calls this at kit
   * start, on each parallel-group transition, and on completion so the Tinker
   * RECIPES panel can render the live recipe header (id + step M/N +
   * parallelism). The caller wires it to fork.prefrontal.setRecipe, which
   * broadcasts the prefrontal-recipe-state lifecycle event. Best-effort and
   * fire-and-forget: recipe-runner wraps every call so observability NEVER throws
   * into the execution loop. Until this was wired the header had no data source
   * and the panel always fell back to the synthetic "Thinking → Acting" plan.
   */
  onRecipeState?: (state: RecipeStateUpdate) => void;
  /**
   * FORK 2026-06 (Upgrade 1): recipe-ATTRIBUTION tag sink.
   *
   * DEFAULT DECISION (attribution is Prefrontal's job): the Cerebellum's
   * recipe-fitness (src/memory/engram/recipe-fitness.ts) attributes an episode to
   * a recipe by reading a `recipe:<owner/slug>` tag off the episode's events, but
   * it is NOT the producer of that tag — the contract is that the EXECUTOR stamps
   * it. recipe-runner is the executor, so it emits the canonical attribution tag here
   * at run start AND at each task dispatch. The caller (recipe-rpcs) forwards the tag
   * to whatever event sink stamps the metadata; recipe-runner stays decoupled from
   * the engram event store (so the native-dep stack is never dragged into this
   * bundled extension — see the onRecipeState rationale above and the J13 embed
   * lane). Best-effort + fire-and-forget: every emit is wrapped so a broken sink
   * can never throw into the dispatch loop.
   */
  onTag?: (ev: TagStamp) => void;
  /**
   * SS1: recipe fitness success rate in [0,1] for the running kit — an OPTIONAL
   * input to the J16 budget-derived re-dispatch bound (more reliable recipe →
   * fewer schema correction attempts). Absent → a 0.5 default, in which case the
   * bound varies only with the step's value-of-work (required-field count). NOT
   * yet threaded by the recipe-rpcs caller; wiring it (and a per-spawn token
   * budget) is a documented SS1 follow-up to bring more J16 signals live in prod.
   */
  fitnessSuccessRate?: number;
  /**
   * SS1: classified-trail sink (mirrors onTag/onRecipeState — best-effort,
   * fire-and-forget, never throws into the run). The runner emits a
   * `schema-mismatch` event on each typed-output re-dispatch so a validation
   * failure is observable, never silent. The caller wires it to
   * fork.prefrontal.trailEvent; absent → no-op (the runner stays gateway-decoupled).
   */
  onTrail?: (ev: TrailEvent) => void;
  /**
   * SS3: the stdlib skill library a step's `invoke skill:<id>` resolves against.
   * Absent → an `invoke skill:` step fails closed (skill not found). The library
   * is read-only here; the runner records outcomes via `onSkillOutcome` (it stays
   * gateway-decoupled, like onTag/onTrail).
   */
  skillLibrary?: SkillLibrary;
  /**
   * SS3: fitness loopback — called on a skill step's terminal outcome
   * (done/error) so the caller can route it to fork.skill.recordOutcome.
   * Best-effort, fire-and-forget (never throws into the run).
   */
  onSkillOutcome?: (skillId: string, success: boolean) => void;
  /**
   * SS5b: OVERSEER keep-going sink. On each supervision pass of the overseer loop
   * (`loop: until OVERSEER_DONE`) whose verdict is a NUDGE (the note does NOT carry
   * the OVERSEER_DONE marker), the runner forwards the nudge text here so the caller
   * can re-prime the supervised task. Mirrors the onTrail/onTag contract exactly:
   * best-effort, fire-and-forget — every call is wrapped so a broken sink can NEVER
   * throw into the execution loop. Absent → no-op (the runner stays gateway-decoupled).
   */
  onKeepGoing?: (sessionKey: string, message: string) => void;
  /**
   * BROCA P1.1 (2026-06-07, ask-for-missing / Seam 4): opt INTO the durable-pause
   * branch at the missing-var clear-fail. Default false → the clear-fail is
   * byte-identical to the shipped behavior (no ask, no wait, no plan seeded). When
   * true AND onAskVar AND a planStore are present, an unmet required param durably
   * pauses the plan (status blocked-awaiting-input on disk) and awaits a resolver.
   * Without a usable answer the run clear-fails, and its plan waits no longer.
   */
  interactiveMode?: boolean;
  /**
   * BROCA P1.1: fire-and-forget ask sink. Called ONCE when an interactive run hits
   * a missing required var — the caller surfaces the prompt(s) to the human. Same
   * wrapped/never-throws contract as onCheckpoint/onKeepGoing: a broken sink can
   * never throw into the run. Absent → no durable pause (falls to clear-fail).
   */
  onAskVar?: (ev: {
    sessionKey: string;
    kitRef: string;
    missingVars: { name: string; prompt: string }[];
  }) => void;
  /**
   * BROCA P1.1: resolver SEAM (mirrors _spawnStep) — awaited under a J16-derived
   * timeout to obtain the human's answers for the missing vars. Production wires a
   * real resolver (gateway round-trip + VarStore persistence — a later wave); tests
   * inject one directly. Returns the {name:value} answers, or null on timeout /
   * decline. Absent → a default no-op resolver that returns null (clear-fail). The
   * runner stays gateway-decoupled: it does NOT persist answers to a VarStore — the
   * resolver owns whatever it persists.
   */
  _askResolver?: (ev: {
    sessionKey: string;
    kitRef: string;
    missingVars: { name: string; prompt: string }[];
    timeoutMs: number;
  }) => Promise<Record<string, string> | null>;
}

/** SS1: one classified trail event emitted by the runner (e.g. schema-mismatch). */
export interface TrailEvent {
  kind: string;
  message: string;
  label?: string;
  sessionKey?: string;
  payload?: Record<string, unknown>;
}

/**
 * FORK 2026-06 (Upgrade 1): one recipe-attribution tag emit. `phase` is "start"
 * (the single per-run stamp at runRecipe entry) or "dispatch" (one per task dispatch,
 * carrying the stepIndex). `tag` is always `recipe:<owner/slug>` for the running
 * kit — the exact string recipe-fitness.attributeRecipe() matches on.
 */
export interface TagStamp {
  tag: string;
  phase: "start" | "dispatch";
  stepIndex?: number;
  sessionKey: string;
}

/**
 * FORK 2026-05-31: a single recipe-state observability update emitted by runRecipe.
 * Mirrors the fork.prefrontal.setRecipe param shape so the caller can forward it
 * verbatim. All progress fields optional — the start emit may omit step detail.
 */
export interface RecipeStateUpdate {
  recipeId: string;
  step?: number;
  totalSteps?: number;
  stepName?: string;
  parallelismCap?: number;
  inFlightLabels?: string[];
  sessionKey?: string;
  /** BROCA visibility (2026-06-06): stable per-user-turn id (the run's sessionKey)
   * — the SAME value across every event of one prompt; lets the UI scope the
   * composition to the current turn. Optional → old consumers ignore it. */
  turnId?: string;
  /** BROCA visibility (2026-06-06): the skill the CURRENT step invokes (if any),
   * from the step's `invoke skill:` directive. Optional → old consumers ignore it. */
  skillId?: string;
}

/** FORK 2026-05-30 (Upgrade 5): max chars of a step's done-note persisted as the
 * durable artifact digest. Schema field is bounded at 500 (prefrontal-plan.ts). */
export const ARTIFACT_DIGEST_MAX = 500;

/**
 * FORK 2026-05-30 (Upgrade 5): condense a subagent's done-note into a ≤500-char
 * artifact digest the plan-store can carry in its bounded `artifact` field, for a
 * quick look at a plan. It collapses whitespace and truncates with an ellipsis.
 * Idempotent on already-short input. The FULL note lives in the plan body
 * (`step.note`), and that is what later steps get (collectPriorArtifacts).
 */
export function summarizeOutput(doneNote: string | null | undefined): string {
  if (!doneNote) return "";
  const collapsed = doneNote.replace(/\s+/g, " ").trim();
  if (collapsed.length <= ARTIFACT_DIGEST_MAX) return collapsed;
  // Truncate on a word boundary near the cap so we don't cut mid-token.
  const slice = collapsed.slice(0, ARTIFACT_DIGEST_MAX - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const body = lastSpace > ARTIFACT_DIGEST_MAX - 80 ? slice.slice(0, lastSpace) : slice;
  return `${body}…`;
}

/** FORK 2026-05-30 (Upgrade 5): is a given step already settled `done`? */
export function isStepDone(plan: Plan, stepIndex: number): boolean {
  return plan.steps[stepIndex]?.status === "done";
}

/** FORK 2026-05-30 (Upgrade 5): a prior step's carry-forward context. */
export interface PriorArtifact {
  /** The recipe of the step, when it is not the running one but one that composes it. */
  recipe?: string;
  stepIndex: number;
  title: string;
  artifact: string;
  /** SS1: the prior step's validated typed output, when it declared `out:`. */
  output?: unknown;
  /** What the rounds of a loop found so far. An item of a list is told this too, and no other report. */
  rounds?: true;
}

/**
 * FORK 2026-05-30 (Upgrade 5): collect what every `done` step BEFORE stepIndex
 * gave, so a resuming / downstream step can read upstream output. FORK 2026-12-22:
 * that is its whole report, because the result stands at the end of one and a digest
 * keeps the beginning; and its artifact when somebody saved another one than the digest.
 * SS1: also carry each typed step's validated `output` so downstream `in:` ports
 * and `{{steps.N.out.path}}` refs can bind named fields, not just the prose digest.
 */
export function collectPriorArtifacts(plan: Plan, beforeStep: number): PriorArtifact[] {
  const out: PriorArtifact[] = [];
  plan.steps.forEach((s, i) => {
    if (i >= beforeStep) return;
    if (s.status !== "done") return;
    const saved = s.artifact === summarizeOutput(s.note) ? undefined : s.artifact;
    const artifact = [s.note?.trim(), saved].filter(Boolean).join("\n");
    // A typed step may carry an output even if it reports nothing.
    if (artifact || s.output !== undefined) {
      out.push({ stepIndex: i, title: s.title, artifact, output: s.output });
    }
  });
  return out;
}

/**
 * FORK 2026-05-30 (Upgrade 5): prepend a `## Prior step outputs` block to a
 * step's task so the subagent has upstream context. No-op when there are none.
 * The further lines of a report are indented, so that they stay under its item.
 */
export function withPriorArtifacts(task: string, prior: PriorArtifact[]): string {
  if (prior.length === 0) return task;
  const lines = prior.map(
    (p) =>
      `- ${p.recipe ? `${p.recipe}, step` : "Step"} ${p.stepIndex + 1} (${p.title}): ${p.artifact.replace(/\n(?=.)/g, "\n  ")}`,
  );
  return `## Prior step outputs\n${lines.join("\n")}\n\n---\n\n${task}`;
}

/** Max depth for `uses:` sub-kit recursion — recipes calling recipes. J16: DERIVED
 * (floor 3), not a frozen constant. With no dispatch budget threaded this is 3 —
 * numerically identical to the old `MAX_USES_DEPTH = 3` — and derives UPWARD when a
 * budget signal is wired (recipe-rpcs does not yet thread one — documented follow-up,
 * same gap as fitnessSuccessRate). Computed once at module load. */
const MAX_USES_DEPTH = deriveUsesDepthBudget({});

export interface RecipeRunResult {
  ok: boolean;
  planId: string;
  dryRunPlan?: DryRunDispatchPlan;
  errorMessage?: string;
  /** Per-step results harvested from the plan after the run settles. */
  results?: StepResult[];
  /**
   * SS2a: the value of the recipe: what the step at a `return:`/`done:` gave, its report when it has no typed value.
   * FORK 2026-12-22: a recipe that runs to its end has the typed value of its last step, when there is one.
   */
  returnValue?: unknown;
  /**
   * SS-params (2026-06-07): the structured classification of a seed-time failure
   * (e.g. the `missing-var` clear-fail). Additive — present only on the failing
   * paths that classify their error; `errorMessage` remains the human surface.
   */
  error?: ClassifiedError;
}

export interface StepResult {
  stepIndex: number;
  title: string;
  status: "done" | "error";
  /** The subagent-authored done-note (or error reason), or null if absent. */
  note: string | null;
  /** Why a done step is not whole: `onError: continue-partial` let the recipe go on. */
  lost?: string;
}

interface StepDispatch {
  stepIndex: number;
  title: string;
  task: string;
  label: string;
  /** FORK: if set, this step runs another kit (owner/slug) instead of a plain subagent.
   * SS2b: may also be an unresolved `{{steps.N.out.path}}` template (isDynamicUsesRef);
   * executeOnce resolves it against prior outputs + validates via parseKitRefValue. */
  usesKitRef?: string;
  /** FORK 2026-05-30: if set, this step repeats (count / until-dry / until-marker). */
  loop?: LoopSpec;
  /** SS1: if set, this step's output is validated against this JSON-Schema. */
  outSchema?: JsonSchema;
  /** SS1: the step's `in:` ports; a sub-kit gets their values as parameters of these names. */
  inPorts?: Port[];
  /** SS3: if set, this step invokes a stdlib skill primitive (by id) inline. */
  skillId?: string;
  /** SS2a: a `when:` guard expression; the step runs only if it evaluates true. */
  whenGuard?: string;
  /** SS2a: a `return:`/`done:` marker; closes the plan after this step (early-exit). */
  earlyExit?: boolean;
  /** SS2b: a `map: steps.N.out` ref — fan dispatch.usesKitRef out over this array. */
  mapOver?: string;
  /** SS2b: a `filter: steps.N.out` ref — keep elements of this array passing keepWhen. */
  filterOver?: string;
  /** SS2b: the `keep:` predicate for a filter (evaluated per element with {{item}} substituted). */
  keepWhen?: string;
  /** SS5a: a `onError:` recovery policy — retry N / fallback kit:<id> / continue-partial. */
  onError?: OnErrorPolicy;
  /** SS5b: a `allow-tools:` directive — the comma-separated tool-name allowlist for the spawn. */
  allowTools?: string[];
  /** SS5b: a `max-tokens:` per-spawn token bound, only when the recipe sets one. */
  maxTokens?: number;
  /** SS5b: a `max-tool-calls:` per-spawn tool-call bound, only when the recipe sets one. */
  maxToolCalls?: number;
  /** §5.84-A: a `model:` per-step model override (raw id or {{template}}). */
  model?: string;
  /** §5.84-A: a `thinking:` per-step effort level (raw level or {{template}}). */
  thinkingLevel?: string;
}

/** The CONSECUTIVE leading directive lines of a step body — only lines that are
 * themselves `uses:`/`loop:` directives, starting from the top (after any blank
 * lines), stopping at the first prose/blank line. So a step may carry both a
 * `loop:` and a `uses:` directive in either order, but a `uses:` buried in prose
 * or a code fence is NOT collected (re-opening that was a 2026-05-29 review bug). */
function leadingDirectives(body: string): string[] {
  const out: string[] = [];
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line) {
      if (out.length > 0) break; // a blank after directives ends the block
      continue; // skip leading blank lines
    }
    if (
      !/^(?:uses|loop|when|return|done|map|filter|keep|onError|allow-tools|max-tokens|max-tool-calls|model|thinking):|^invoke\s+skill:/i.test(
        line,
      )
    )
      break; // first prose line ends the block
    out.push(line);
  }
  return out;
}

/** The composition seam: a leading `uses: <kit>` directive runs another kit
 * instead of a plain subagent. A STATIC bare slug normalizes to `globalcaos/<slug>`.
 * SS2b: a `{{steps.N.out.path}}` / `{{param}}` template is returned RAW (unresolved)
 * — executeOnce resolves it at dispatch time (the kit-factory edge), then validates
 * via parseKitRefValue. isDynamicUsesRef distinguishes the two forms. */
export function parseUsesDirective(body: string): string | undefined {
  for (const line of leadingDirectives(body)) {
    const tpl = /^uses:\s*(\{\{[^}]+\}\})\s*$/.exec(line);
    if (tpl) return tpl[1];
    const m = /^uses:\s*([a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?)\s*$/i.exec(line);
    if (!m) continue;
    const ref = m[1];
    return ref.includes("/") ? ref : `globalcaos/${ref}`;
  }
  return undefined;
}

/** SS2b: is a `uses:` ref a `{{…}}` template (resolved at dispatch) vs a static slug? */
export function isDynamicUsesRef(ref: string | undefined): boolean {
  return typeof ref === "string" && ref.startsWith("{{") && ref.endsWith("}}");
}

/** SS3: a leading `invoke skill:<id>` directive calls a stdlib skill primitive
 * inline (a sibling of `uses:`). Skill ids match `[A-Za-z0-9._-]`. Returns the
 * id, or undefined when no invoke directive leads the (io-stripped) body. */
export function parseInvokeSkillDirective(body: string): string | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^invoke\s+skill:\s*([A-Za-z0-9._-]+)\s*$/i.exec(line);
    if (m) return m[1];
  }
  return undefined;
}

/** SS2a: a leading `when: <expr>` guard. Returns the raw expression (non-empty), or undefined. The value of a step may stand
 * in braces, as in every other line, and in quotes, as a parameter may; the grammar wants it bare, or in single quotes. */
export function parseWhenDirective(body: string): string | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^when:\s*(.+\S)\s*$/i.exec(line);
    if (m) {
      return m[1].replace(
        /("?)\{\{\s*(steps\.[^\s{}]+)\s*\}\}\1|"(?:[^"\\]|\\.)*"/g,
        (part, quote: string, ref?: string) => (ref && quote ? `'${ref}'` : (ref ?? part)),
      );
    }
  }
  return undefined;
}

/** SS2a: a bare leading `return:` / `done:` early-exit marker (nothing after the colon). */
export function parseEarlyExitDirective(body: string): boolean {
  for (const line of leadingDirectives(body)) {
    if (/^(?:return|done):\s*$/i.test(line)) return true;
  }
  return false;
}

/** SS2b: a leading `map: steps.<n>.out[.path]` directive — fan a worker out over
 * the array at that ref. Recognized ONLY when the remainder parses as a
 * steps.<n>.out reference, bare or in braces (else it is PROSE, e.g. "Map: the files in src/"). */
export function parseMapIterDirective(body: string): string | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^map:\s*(?:\{\{\s*)?([^\s{}]+)(?:\s*\}\})?\s*$/i.exec(line);
    if (!m) continue;
    return parseStepRef(m[1]) ? m[1] : undefined;
  }
  return undefined;
}

/** SS2b: a leading `filter: steps.<n>.out[.path]` directive — keep the elements of
 * that array that pass a `keep:` predicate (or a predicate-kit's truthy returnValue).
 * Prose-collision guarded exactly like parseMapIterDirective. */
export function parseFilterIterDirective(body: string): string | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^filter:\s*(?:\{\{\s*)?([^\s{}]+)(?:\s*\}\})?\s*$/i.exec(line);
    if (!m) continue;
    return parseStepRef(m[1]) ? m[1] : undefined;
  }
  return undefined;
}

/** SS2b: a leading `keep: <when-expr over {{item}}>` predicate for a filter step. */
export function parseKeepDirective(body: string): string | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^keep:\s*(.+\S)\s*$/i.exec(line);
    if (m) return m[1].trim();
  }
  return undefined;
}

/** SS5a: a leading `onError: <policy>` recovery directive. Three forms:
 *   onError: retry <N|{{template}}>   — re-run the step (bounded by deriveRecoveryRetryBudget)
 *   onError: fallback kit:<id>        — dispatch a recovery kit via the uses: edge
 *   onError: continue-partial         — settle as done-partial (do not abort)
 * Returns the parsed OnErrorPolicy, or undefined when no onError directive leads
 * the (io-stripped) body. A `retry` N may be a literal or a `{{template}}` (resolved
 * at dispatch like uses:; a non-numeric resolution fails closed to the derived bound). */
export function parseOnErrorDirective(
  body: string,
  params: Record<string, string> = {},
): OnErrorPolicy | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^onError:\s*(.+\S)\s*$/i.exec(line);
    if (!m) continue;
    const spec = m[1].trim();
    // The values go in afterwards: one that says nothing useful must not take the policy away.
    const filled = (value: string) => substituteParameters(value, params);
    const retry = /^retry\s+(\{\{[^{}]+\}\}|\S+)$/i.exec(spec);
    if (retry) {
      return { mode: "retry", retryCount: filled(retry[1]) };
    }
    const fallback = /^fallback\s+kit:\s*(\{\{[^{}]+\}\}|\S+)$/i.exec(spec);
    if (fallback) {
      return { mode: "fallback", kitRef: filled(fallback[1]) };
    }
    if (/^continue-partial$/i.test(spec)) return { mode: "continue-partial" };
    return undefined; // no policy: checkDirectives refuses the recipe
  }
  return undefined;
}

/** SS5b: a leading `allow-tools: a, b, c` directive — the comma-separated tool-name
 * allowlist threaded to the spawn as `--allow-tools`. Returns the trimmed,
 * non-empty names, or undefined when no allow-tools directive leads the body. */
export function parseAllowToolsDirective(body: string): string[] | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^allow-tools:\s*(.+\S)\s*$/i.exec(line);
    if (!m) continue;
    const names = m[1]
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return names.length > 0 ? names : undefined;
  }
  return undefined;
}

/** SS5b: a leading `max-tokens: <int|{{param}}>` directive — the RAW value, or
 * undefined when absent (see readLimit). */
export function parseMaxTokensDirective(body: string): string | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^max-tokens:\s*(.+\S)\s*$/i.exec(line);
    if (m) return m[1].trim();
  }
  return undefined;
}

/** SS5b: a leading `max-tool-calls: <int|{{param}}>` directive — the RAW value, or
 * undefined when absent (see readLimit). */
export function parseMaxToolCallsDirective(body: string): string | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^max-tool-calls:\s*(.+\S)\s*$/i.exec(line);
    if (m) return m[1].trim();
  }
  return undefined;
}

/** §5.84-A: a leading `model: <id|{{template}}>` directive (raw string). */
export function parseModelDirective(body: string): string | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^model:\s*(.+\S)\s*$/i.exec(line);
    if (m) return m[1].trim();
  }
  return undefined;
}
/** §5.84-A: a leading `thinking: <level|{{template}}>` directive (raw string). */
export function parseThinkingDirective(body: string): string | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^thinking:\s*(.+\S)\s*$/i.exec(line);
    if (m) return m[1].trim();
  }
  return undefined;
}

/** SS2b: resolve a dynamic `uses: {{steps.N.out.path}}` template against prior
 * steps' typed outputs (mirrors resolveStepRefs), then normalize+validate it as a
 * kitRef. Returns the canonical owner/slug, or null when unresolvable/malformed. */
export function resolveKitRefTemplate(
  rawRef: string,
  outputsByStep: Map<number, unknown>,
): string | null {
  const resolved = resolveStepRefs(rawRef, outputsByStep).trim();
  // resolveStepRefs leaves an unresolvable ref verbatim → still a {{…}} → reject.
  if (resolved.startsWith("{{")) return null;
  return parseKitRefValue(resolved);
}

// ─── Recipe loops (FORK 2026-05-30) ─────────────────────────────────────────
// A step can repeat — the structural gap vs Claude Code workflows. A leading
// `loop:` directive re-runs the step (spawn or sub-kit) until a condition or a
// hard cap. Three modes mirror the workflow patterns:
//   loop: count <N>           — run exactly N times (or until an iteration fails)
//   loop: until-dry [max <M>] — re-run until a subagent reports nothing new
//   loop: until <MARKER> [max <M>] — re-run until a step note contains MARKER
// Every loop is bounded (DEFAULT_LOOP_MAX, hard-capped at HARD_LOOP_MAX) so a
// runaway recipe can never spin forever.

export interface LoopSpec {
  mode: "count" | "until-dry" | "until-marker";
  max: number;
  marker?: string;
}

const DEFAULT_LOOP_MAX = 5;
const HARD_LOOP_MAX = 25;

/** The loop of a step, with the values of the run in place of its `{{parameters}}`. */
export function parseLoopDirective(
  body: string,
  params: Record<string, string> = {},
): LoopSpec | undefined {
  for (const line of leadingDirectives(body)) {
    const m = /^loop:\s*(?:count\s+(\d+)|until-dry|until\s+(\S+))(?:\s+max\s+(\d+))?\s*$/i.exec(
      substituteParameters(line, params),
    );
    if (!m) continue;
    const clamp = (n: number) => Math.max(1, Math.min(HARD_LOOP_MAX, n));
    if (m[1] !== undefined) return { mode: "count", max: clamp(parseInt(m[1], 10)) };
    if (m[2] !== undefined) {
      return {
        mode: "until-marker",
        marker: m[2],
        max: clamp(m[3] ? parseInt(m[3], 10) : DEFAULT_LOOP_MAX),
      };
    }
    return { mode: "until-dry", max: clamp(m[3] ? parseInt(m[3], 10) : DEFAULT_LOOP_MAX) };
  }
  return undefined;
}

/** Reports that say no more than that all is done. */
const ONLY_DONE =
  /^[^\p{L}\p{N}]*(?:(?:all )?(?:done|covered|found|complete\w*|finished|dry)[^\p{L}\p{N}]*)?$/iu;

/** A step note signals "dry" (nothing new this iteration) → stop an until-dry
 * loop. Empty/absent notes count as dry. FORK 2026-12-22: a worker that found something also
 * says that its round is done, so such a word counts only when the note says nothing else. */
export function isDryNote(note: string | null | undefined): boolean {
  const text = note?.trim() ?? "";
  return (
    ONLY_DONE.test(text) ||
    /\b(?:nothing (?:new|more|else|left|remain\w*)|no new|no more(?! than)|none (?:found|left|remain\w*)|exhausted)\b/i.test(
      text,
    )
  );
}

/** What a worker says when a round has nothing for it, as its task tells it, and texts that say no more than that. */
const NOTHING_NEW = /\bnothing new\b/i;
const ONLY_NOTHING =
  /^[^\p{L}\p{N}]*(?:(?:nothing|none|no)(?: (?:new|more|else|left|found))?[^\p{L}\p{N}]*)?$/iu;

/** Whether a report says no more than that there is nothing, or that all is done. */
const isBare = (said: string): boolean => ONLY_NOTHING.test(said) || ONLY_DONE.test(said);

/** Whether a value has nothing in it, or is a text that says so. A text in a list is an item, whatever it says. */
function isNone(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.every((one) => typeof one !== "string" && isNone(one));
  }
  return typeof value === "string"
    ? ONLY_NOTHING.test(value)
    : (value ?? null) === null || (isRecord(value) && Object.values(value).every(isNone));
}

/** Whether a value has a list with something in it. */
const hasItems = (value: unknown): boolean =>
  Array.isArray(value)
    ? !value.every(isNone)
    : isRecord(value) && Object.values(value).some(hasItems);

/** How the note of a step begins that its guard left out. */
const SKIPPED = "skipped (when: ";

/** The words of the runner in front of the report of a sub-kit or of a loop, and those a list begins with. */
const BEFORE_REPORT =
  /^(?:(?:(?:composed|recovered via fallback) \S+ \(\d+ sub-steps(?:, \d+ not whole)?\)|looped \d+× \([\w-]+\)(?:; last)?)(?:: |$))+/;
const LIST_HEAD = /^(?:mapped|filtered)(?: \S+)? over \d+ → \d+(?: \(([^)]*)\))?/;
const ownWords = (report: string | null): string => (report ?? "").replace(BEFORE_REPORT, "");

/** Whether it is what a `map:` reports: the value beside it has what came of each item. */
const isOfMap = (report: string | null): boolean => ownWords(report).startsWith("mapped ");

/** Whether it is what a `loop: until-dry` reports that went on: its last round says "nothing new", one before it did not. */
const wentOn = (report: string | null): boolean =>
  /looped (?!1×)\d+× \(until-dry\)/.test(BEFORE_REPORT.exec(report ?? "")?.[0] ?? "");

/**
 * What a report says beside its value, with `instead` in the place of that. Any other block is something, whatever words
 * are in it, and so is the rest of one that `clipNote` cut. Of a list the runner says whether an item had news.
 */
function saidIn(report: string | null, instead = ""): string {
  const own = ownWords(report);
  const list = LIST_HEAD.exec(own);
  if (list) {
    return /nothing \w+$/.exec(list[1] ?? "")?.[0] ?? "something new";
  }
  const isCutInBlock = own.startsWith("…") && own.split("```").length % 2 === 0;
  return besideTypedOutput(isCutInBlock ? `\`\`\`${own}` : own, instead)
    .replace(/```[\s\S]*?(?:```|$)/g, "a block")
    .trim();
}

/**
 * Whether a round of `loop: until-dry` has nothing to hand on: it says "nothing new", or no more than "all done" and gives
 * no value. "Nothing new here, but there" beside a list with items has these to hand on.
 */
function hasNothing(report: string | null, value: unknown): boolean {
  // at a `return:` the value is the report
  const isReport = typeof value === "string" && ownWords(value) === ownWords(report);
  const gave = value === undefined || isReport ? extractTypedOutput(ownWords(report)) : value;
  const said = saidIn(report);
  const isNothing = NOTHING_NEW.test(said)
    ? isBare(said) || !hasItems(gave)
    : isBare(said) && isNone(gave);
  return isNothing && !wentOn(report);
}

/**
 * What a report without news says more than that, for the note: "nothing new here, but there" has a find in its words only.
 * In the report of a list, all behind the numbers and in the lines is more.
 */
function moreWords(report: string | null): string | null {
  const own = ownWords(report);
  const isMore = LIST_HEAD.test(own) ? !/^.* \(nothing new\)$/.test(own) : !isBare(saidIn(own));
  return isMore ? report : null;
}

/** Whether a round ends the loop: it has nothing, or says that no more is left. "Done" beside a value is no such word. */
const isLastRound = (report: string | null, value: unknown): boolean =>
  hasNothing(report, value) || (!wentOn(report) && isDryNote(saidIn(report, "a block")));

/**
 * What the rounds of a loop gave, as one value. A round is asked for what is new, so a list grows by what it does not have
 * yet, also one in an object. Anything else has room for one thing only: that of the last round.
 */
function together(before: unknown, now: unknown): unknown {
  if (Array.isArray(before) || Array.isArray(now)) {
    const [had, more] = [before, now].map((value) => (isNone(value) ? [] : [value].flat()));
    return [...had, ...more.filter((one) => !had.some((old) => isDeepStrictEqual(old, one)))];
  }
  if (!isRecord(before) || !isRecord(now)) {
    return hasItems(before) && isNone(now) ? before : now; // a group that has a list stays when a round leaves it out
  }
  const fields = Object.keys({ ...before, ...now }).map((name) => [
    name,
    together(before[name], now[name]),
  ]);
  return Object.fromEntries(fields.filter(([, value]) => value !== undefined));
}

/** A value without its lists: what has room for one thing only. */
const besideLists = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify({ value }, (_name, one: unknown) => (Array.isArray(one) ? undefined : one)),
  );

/** Where `loop: until WORD` looks for its word: in what came of each item of a list, else in the report. */
function placesOfWord({ note, value, nested }: StepReply): string[] {
  const own = ownWords(note);
  return LIST_HEAD.test(own) && Array.isArray(value)
    ? value
        .flat(nested ? 1 : 0)
        .map((one) => ownWords(typeof one === "string" ? one : JSON.stringify(one ?? "")))
    : [own];
}

/** What one execution of a step came back with: the note of its row, and the value a sub-recipe or a list gave. */
interface StepReply {
  ok: boolean;
  note: string | null;
  value?: unknown;
  /** What the steps of a sub-recipe reported that did this step, and a worker that ended it. */
  reports?: PriorArtifact[];
  /** A worker of the step has ended what the sub-recipe began. */
  ended?: boolean;
  /** The sub-recipe was the stand-in of `onError: fallback`, which is not asked twice. */
  standsIn?: boolean;
  /** Of a `map:`: its recipe ends with one too (`ListProgress`). */
  nested?: boolean;
  /** What was said beside "nothing new", for the loop of this step: it puts that behind the finds of all its rounds. */
  said?: string;
  error?: ClassifiedError;
  /** Why the step is not whole, when `onError: continue-partial` lets the recipe go on with what is left. */
  lost?: ClassifiedError;
  /** Of a failure: what was done for the step before it. A new try goes on from there. */
  done?: StepReply;
}

/** How a step ended. */
interface Settlement {
  stepIndex: number;
  outcome: "done" | "early-exit" | "error";
  /** At a `return:`: the value of the recipe. */
  returnValue?: unknown;
  lost?: ClassifiedError;
  /** Why it failed. */
  why?: string;
}

/** How far a `map:` or `filter:` step is: the next element of its list, what came of those before it, and which failed. */
interface ListProgress {
  next: number;
  collected: unknown[];
  dropped: number[];
  /** For `loop: until-dry`: whether an element had `some` news, or only such with the words that it was the `last`. */
  news?: "some" | "last";
  /** For the note: what elements without news say more than that. */
  said?: string;
  /** The recipe of a `map:` ends with one too, so what came of an element is a list of the same kind. */
  nested?: boolean;
  /** For how many elements the recipe came to its end and lost a step on the way. */
  notWhole?: number;
}

/** How far a loop is: the rounds that are over, and how many an overseer may have. */
interface LoopProgress {
  rounds: number;
  bound?: number;
  /** The last round that gave something, in `until-dry` with the notes of all, and the last value that fits the step's `out:`. */
  last?: StepReply;
  fit?: { value: unknown };
  /** In `until-dry`: the value of all rounds `together`, whether it lacks a find, and whether its last one may be none. */
  value?: unknown;
  lacks?: boolean;
  unsure?: boolean;
  /** A stand-in did a round, so it is not asked to do the whole step as well. */
  stoodIn?: boolean;
  /** Why a round was lost that `onError: continue-partial` went on without. */
  lost?: ClassifiedError;
  /** There is no further round. Only the form of the last reply may still be open. */
  ended?: boolean;
}

/**
 * FORK 2026-12-22: what a step has come to while it has not ended. It is saved in the row of the step (StoredStep), and a
 * run that goes on after a stop goes on from here.
 */
interface StepProgress {
  /** What the step, or this round of its loop, gave: its form is still open, or it failed and is being made up for. */
  reply?: StepReply;
  list?: ListProgress;
  loop?: LoopProgress;
  /** The plan of a sub-recipe whose result is saved here; closing it comes next. */
  closing?: Parameters<PlanStore["close"]>[0];
}

const json = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

/** What the last step reports that did something: a step that its guard left out has nothing to say. */
function lastReport({ results }: RecipeRunResult): string | null {
  return results?.findLast((r) => r.note && !r.note.startsWith(SKIPPED))?.note ?? null;
}

/** The reply of a step that a sub-kit did: its note has what the last step of the sub-kit reports. */
function composedReply(what: string, kitRef: string, sub: RecipeRunResult): StepReply {
  const last = lastReport(sub);
  const steps = sub.results ?? [];
  const lost = steps.filter((step) => step.lost).length;
  return {
    ok: true,
    note: `${what} ${kitRef} (${steps.length} sub-steps${lost ? `, ${lost} not whole` : ""})${last ? `: ${last}` : ""}`,
    value: sub.returnValue,
    reports: steps.map(({ stepIndex, title, note }) => ({
      recipe: kitRef,
      stepIndex,
      title,
      artifact: note ?? "",
    })),
  };
}

interface DryRunDispatchPlan {
  kitRef: string;
  intent: string;
  groups: StepDispatch[][];
  totalSteps: number;
}

// ─── Kit body parser ─────────────────────────────────────────────────────────

interface ParsedKitStep {
  index: number;
  title: string;
  body: string;
}

interface RecipeParallelism {
  groups: number[][];
}

interface ParsedRecipe {
  steps: ParsedKitStep[];
  parallelism: RecipeParallelism | null;
}

export function parseKitStepsAndParallelism(text: string): ParsedRecipe {
  // Strip frontmatter, collect parallelism block and step sections.
  const { yaml, body } = splitFrontmatter(text);
  let parallelism: RecipeParallelism | null = null;
  if (yaml !== null) {
    try {
      const fm = parseYaml(yaml) as Record<string, unknown> | null;
      if (fm && typeof fm === "object" && fm.parallelism) {
        const p = fm.parallelism as Record<string, unknown>;
        if (Array.isArray(p.groups)) {
          parallelism = { groups: p.groups as number[][] };
        }
      }
    } catch {
      // YAML parse failure — treat as no parallelism block
    }
  }

  const steps: ParsedKitStep[] = [];

  // Split body on "### N. Title" headings (as used by all 19 source kits), found outside code fences.
  const headingRe = /^#{1,6}\s+(\d+)\.\s+(.+)$/m;
  const masked = maskCodeFences(body);
  const starts = [...masked.matchAll(/^#{1,6}\s+\d+\.\s+/gm)].map((m) => m.index);
  for (const [i, start] of starts.entries()) {
    const part = body.slice(start, starts[i + 1]);
    const m = headingRe.exec(masked.slice(start, starts[i + 1]));
    if (!m) continue;
    // The kit uses 1-based heading numbers; we normalise to 0-based index.
    const headingNumber = parseInt(m[1], 10);
    const index = headingNumber - 1; // convert "1. Explore" → stepIndex 0
    const title = m[2].trim();
    const stepBody = part.slice(m[0].length).trim();
    steps.push({ index, title, body: stepBody });
  }

  // Sort by index in case headings are out of order
  steps.sort((a, b) => a.index - b.index);

  return { steps, parallelism };
}

/**
 * The groups the steps run in. A step is named by its position in the recipe, which is also its row in
 * the plan, whatever number its heading has.
 *
 * FORK 2026-12-22: a parallelism block counts only when it holds every step exactly once; any other one
 * would skip a step or run it twice. Without a usable block each step is its own group (fully
 * sequential); `unusable` says that there was one.
 */
function resolveGroups(kit: ParsedRecipe): { groups: number[][]; unusable: boolean } {
  const groups = kit.parallelism?.groups ?? [];
  const positions = kit.steps.map((_, position) => position);
  const scheduled = groups.flat();
  const usable =
    groups.every((group) => Array.isArray(group) && group.length > 0) &&
    scheduled.length === positions.length &&
    positions.every((position) => scheduled.includes(position));
  return usable
    ? { groups, unusable: false }
    : { groups: positions.map((position) => [position]), unusable: groups.length > 0 };
}

// ─── SS1: plan-compile port-wiring check ───────────────────────────────────────

/** SS1: a step reduced to just the fields the port-wiring check needs. */
export interface CompileStep {
  title: string;
  /** SS-params: the step's cleaned body text — scanned for {{token}} refs by checkParamRefs. */
  body?: string;
  out?: JsonSchema;
  in?: Port[];
  when?: string;
  /** SS2b: a STATIC `uses:` kitRef (already normalized to owner/slug). */
  usesKitRef?: string;
  /** SS2b: a DYNAMIC `uses: {{steps.N.out.path}}` worker template (unresolved). */
  usesWorkerRef?: string;
  /** SS2b: the `steps.N.out.path` array the runner goes over, with a recipe or a `keep:`. One worker only reads the line. */
  iterRef?: string;
  /** The array that a `map:` or `filter:` line names, also when one worker reads it: the step before has to have ended. */
  listRef?: string;
  /** SS5a: the step's onError recovery policy (for checkOnErrorRefs at seed). */
  onError?: OnErrorPolicy;
}

/**
 * SS1: verify every `in:` port resolves to a real, EARLIER producer step whose
 * `out:` schema declares the referenced field. Returns human-readable errors;
 * an empty array means the wiring is sound. Run at seed time so a mis-wired
 * recipe fails fast — before any step executes (FOUNDATION: contracts at boundaries).
 */
export function checkPortWiring(steps: CompileStep[]): string[] {
  const errors: string[] = [];
  steps.forEach((step, i) => {
    const consumerNumber = i + 1;
    for (const port of step.in ?? []) {
      const ref = parseStepRef(port.from);
      if (!ref) {
        errors.push(
          `step ${consumerNumber} port "${port.name}": from is not a steps.<n>.out reference`,
        );
        continue;
      }
      if (ref.stepNumber < 1 || ref.stepNumber > steps.length) {
        errors.push(
          `step ${consumerNumber} port "${port.name}": references step ${ref.stepNumber} which does not exist`,
        );
        continue;
      }
      if (ref.stepNumber >= consumerNumber) {
        errors.push(
          `step ${consumerNumber} port "${port.name}": step ${ref.stepNumber} must precede it`,
        );
        continue;
      }
      const producer = steps[ref.stepNumber - 1];
      if (!producer.out) {
        errors.push(
          `step ${consumerNumber} port "${port.name}": step ${ref.stepNumber} declares no out: schema`,
        );
        continue;
      }
      const firstSegment = ref.path.split(".")[0];
      if (firstSegment) {
        const props = (producer.out as { properties?: Record<string, unknown> }).properties ?? {};
        if (!Object.hasOwn(props, firstSegment)) {
          errors.push(
            `step ${consumerNumber} port "${port.name}": step ${ref.stepNumber} out: schema has no field "${firstSegment}"`,
          );
        }
      }
    }
  });
  return errors;
}

/**
 * SS2a: verify every `when:` reference resolves to a real, EARLIER producer step
 * whose `out:` schema declares the referenced field. Existence-only (matches
 * checkPortWiring); run at seed time so a mis-guarded recipe fails fast.
 */
export function checkWhenRefs(steps: CompileStep[]): string[] {
  const errors: string[] = [];
  steps.forEach((step, i) => {
    if (!step.when) return;
    const consumerNumber = i + 1;
    for (const refStr of collectWhenRefs(step.when)) {
      const ref = parseStepRef(refStr);
      if (!ref) {
        errors.push(`step ${consumerNumber} when: "${refStr}" is not a steps.<n>.out reference`);
        continue;
      }
      if (ref.stepNumber < 1 || ref.stepNumber > steps.length) {
        errors.push(
          `step ${consumerNumber} when: references step ${ref.stepNumber} which does not exist`,
        );
        continue;
      }
      if (ref.stepNumber >= consumerNumber) {
        errors.push(`step ${consumerNumber} when: step ${ref.stepNumber} must precede it`);
        continue;
      }
      const producer = steps[ref.stepNumber - 1];
      if (!producer.out) {
        errors.push(`step ${consumerNumber} when: step ${ref.stepNumber} declares no out: schema`);
        continue;
      }
      const firstSegment = ref.path.split(".")[0];
      if (firstSegment) {
        const props = (producer.out as { properties?: Record<string, unknown> }).properties ?? {};
        if (!Object.hasOwn(props, firstSegment)) {
          errors.push(
            `step ${consumerNumber} when: step ${ref.stepNumber} out: schema has no field "${firstSegment}"`,
          );
        }
      }
    }
  });
  return errors;
}

/**
 * SS2b: seed-time combinator-ref validation (mirrors checkPortWiring / checkWhenRefs).
 *  - A STATIC `uses:` kitRef must parse via parseKitRefValue and must NOT be the
 *    host kit itself (a self-cycle reachable at depth 0). Cross-kit cycles through
 *    runtime data are caught at dispatch by the _usesChain guard (documented).
 *  - A DYNAMIC `uses: {{steps.N.out.path}}` worker ref must be a well-formed ref to
 *    a strictly-EARLIER step that declares an `out:` schema (existence-only — the
 *    bound value's kitRef validity is re-checked at dispatch by parseKitRefValue).
 *  - The list of a `map:`/`filter:` must come from an earlier step that can give a value: one with an `out:`, one that
 *    goes over a list itself, or one that another recipe does (what that gives is known at its end only). For one worker
 *    who reads the line any earlier step will do: the worker has its report.
 */
export function checkCombinatorRefs(steps: CompileStep[], hostKitRef: string): string[] {
  const errors: string[] = [];
  steps.forEach((step, i) => {
    const consumerNumber = i + 1;
    if (step.usesKitRef) {
      const norm = parseKitRefValue(step.usesKitRef);
      if (!norm) {
        errors.push(`step ${consumerNumber} uses: "${step.usesKitRef}" is not a valid kitRef`);
      } else if (norm === hostKitRef) {
        errors.push(`step ${consumerNumber} uses: "${norm}" is the host kit itself (self-cycle)`);
      }
    }
    const list = step.listRef ? parseStepRef(step.listRef) : null;
    if (list) {
      const producer = steps.slice(0, i)[list.stepNumber - 1];
      const givesValue =
        producer?.out ?? producer?.iterRef ?? producer?.usesKitRef ?? producer?.usesWorkerRef;
      if (!(step.iterRef ? givesValue : producer)) {
        errors.push(
          `step ${consumerNumber} goes over ${step.listRef}, which no step before it gives`,
        );
      }
    }
    if (step.usesWorkerRef) {
      const inner = step.usesWorkerRef.replace(/^\{\{\s*|\s*\}\}$/g, "");
      const ref = parseStepRef(inner);
      if (!ref) {
        errors.push(
          `step ${consumerNumber} uses: "${step.usesWorkerRef}" is not a {{steps.<n>.out…}} reference`,
        );
        return;
      }
      if (ref.stepNumber < 1 || ref.stepNumber > steps.length) {
        errors.push(
          `step ${consumerNumber} uses: references step ${ref.stepNumber} which does not exist`,
        );
        return;
      }
      if (ref.stepNumber >= consumerNumber) {
        errors.push(`step ${consumerNumber} uses: step ${ref.stepNumber} must precede it`);
        return;
      }
      const producer = steps[ref.stepNumber - 1];
      if (!producer.out) {
        errors.push(`step ${consumerNumber} uses: step ${ref.stepNumber} declares no out: schema`);
      }
    }
  });
  return errors;
}

/**
 * FORK 2026-12-22: the steps of one group run at the same time, so what a step reads (`when:`, `in:`, `uses: {{…}}`,
 * `map:`, `filter:`) must come from an earlier group. The checks above compare step numbers, which only settles it when
 * every step is its own group.
 */
export function checkScheduleRefs(steps: CompileStep[], groups: number[][]): string[] {
  const groupOf = (position: number) => groups.findIndex((group) => group.includes(position));
  return steps.flatMap((step, position) => {
    const refs = [
      ...(step.when ? collectWhenRefs(step.when) : []),
      ...(step.in ?? []).map((port) => port.from),
      step.usesWorkerRef?.replace(/^\{\{|\}\}$/g, "") ?? "",
      step.listRef ?? "",
    ];
    const producers = new Set(refs.flatMap((ref) => parseStepRef(ref)?.stepNumber ?? []));
    return [...producers]
      .filter((producer) => groupOf(producer - 1) >= groupOf(position))
      .map(
        (producer) =>
          `step ${position + 1} reads the output of step ${producer}, so step ${producer} must be in an earlier group`,
      );
  });
}

/**
 * SS5a: seed-time onError-ref validation (mirrors checkCombinatorRefs). A
 * `fallback kit:<id>` ref must parse via parseKitRefValue and must NOT be the host
 * kit itself (a self-cycle — falling back to the same kit that failed loops). A
 * `retry`/`continue-partial` policy carries no ref → nothing to check. A `{{…}}`
 * fallback kitRef is allowed through (resolved+re-validated at dispatch, like uses:).
 */
export function checkOnErrorRefs(steps: CompileStep[], hostKitRef: string): string[] {
  const errors: string[] = [];
  steps.forEach((step, i) => {
    const consumerNumber = i + 1;
    const policy = step.onError;
    if (!policy || policy.mode !== "fallback") return;
    if (isDynamicUsesRef(policy.kitRef)) return; // dynamic → checked at dispatch
    const norm = parseKitRefValue(policy.kitRef);
    if (!norm) {
      errors.push(
        `step ${consumerNumber} onError: fallback kit "${policy.kitRef}" is not a valid kitRef`,
      );
    } else if (norm === hostKitRef) {
      errors.push(
        `step ${consumerNumber} onError: fallback kit "${norm}" is the host kit itself (self-cycle)`,
      );
    }
  });
  return errors;
}

/**
 * SS-params (2026-06-07): seed-time parameter-ref validation (mirrors
 * checkOnErrorRefs). Collect every `{{token}}` across all step bodies and
 * hard-fail any token that is neither a declared parameter nor a recognized
 * NON-param ref. EXCLUDED (not a param, resolved elsewhere at dispatch):
 *   - `steps.<n>.out…`  (typed prior-step output refs)
 *   - `item` / `index`  (map/filter per-element bindings)
 * Any remaining `{{token}}` MUST name a declared param — so a typo'd / undeclared
 * `{{token}}` fails fast at seed instead of silently surviving substitution.
 */
export function checkParamRefs(
  steps: CompileStep[],
  decls: Record<string, RecipeParamSpec> | undefined,
): string[] {
  const errors: string[] = [];
  const declared = new Set(Object.keys(decls ?? {}));
  // Leading directives (uses/when/map/onError/allow-tools/max-tokens/max-tool-calls/in/out/
  // invoke skill) carry their OWN {{template}} resolution with fail-closed semantics — they
  // are NOT prose param substitution, so their tokens must not be flagged here (e.g. SS5b
  // max-tokens:{{x}} is refused by checkLimits once every parameter has its value).
  // Only the prose body is scanned for undeclared param refs.
  const DIRECTIVE_LINE_RE =
    /^\s*(?:uses|loop|when|return|done|map|filter|keep|onError|allow-tools|max-tokens|max-tool-calls|in|out)\s*:|^\s*invoke\s+skill\s*:/i;
  steps.forEach((step, i) => {
    const consumerNumber = i + 1;
    const body = step.body ?? "";
    for (const line of body.split("\n")) {
      if (DIRECTIVE_LINE_RE.test(line)) continue;
      for (const m of line.matchAll(TOKEN_RE)) {
        const token = m[1].trim();
        if (/^steps\.\d+\.out/.test(token)) continue; // typed prior-step output ref
        if (token === "item" || token === "index") continue; // map/filter per-element binding
        if (declared.has(token)) continue; // a declared parameter
        errors.push(
          `step ${consumerNumber}: {{${token}}} is not a declared parameter (declare it under params: or use a steps.<n>.out / item / index ref)`,
        );
      }
    }
  });
  return errors;
}

/**
 * SS-params (2026-06-07): the clear-fail backstop. AFTER the RPC-ingress precedence
 * merge + validateParams have produced the RESOLVED param map, any declared param
 * still flagged `required:true` with no resolved value (undefined OR empty string)
 * is a hard `missing-var`. Returns one {name,prompt} per missing var so the runner
 * can ask for them when the caller allows it, else FAIL CLEARLY (list every name + its
 * prompt + how to set it). The `prompt` is the param's `description` (a public-safe
 * name/prompt — never a value, of which there is none), falling back to a generic
 * `value for "<name>"`.
 */
export function checkRequiredVars(
  decls: Record<string, RecipeParamSpec> | undefined,
  resolved: Record<string, string>,
): { name: string; prompt: string }[] {
  if (!decls) return [];
  const missing: { name: string; prompt: string }[] = [];
  for (const [name, d] of Object.entries(decls)) {
    const value = Object.hasOwn(resolved, name) ? resolved[name] : undefined;
    if (d.required && (value === undefined || value === "")) {
      missing.push({ name, prompt: d.description ?? `value for "${name}"` });
    }
  }
  return missing;
}

// ─── Parameter substitution ───────────────────────────────────────────────────

/** `{{name}}` in a step's text, with or without blanks inside the braces. */
const TOKEN_RE = /\{\{\s*([^}]+?)\s*\}\}/g;

/** One pass, and a value goes in as it is: it may hold `$&` or a token of its own. */
function substituteParameters(text: string, params: Record<string, string>): string {
  return text.replace(TOKEN_RE, (whole, name: string) =>
    Object.hasOwn(params, name) ? params[name] : whole,
  );
}

/** A directive's value with the parameters filled in, or undefined when there is none or a parameter has no value. */
function filledDirective(
  raw: string | undefined,
  params: Record<string, string>,
): string | undefined {
  const value = substituteParameters(raw ?? "", params).trim();
  return value === "" || value.includes("{{") ? undefined : value;
}

/** A limit as people write it (8000, 8,000, 8 000 or 8k), or undefined when it is none. */
function readLimit(raw: string | undefined, params: Record<string, string>): number | undefined {
  const text = substituteParameters(raw ?? "", params).trim();
  const m = /^(\d+|\d{1,3}(?:[.,_ ]\d{3})+) ?(k?)$/i.exec(text);
  return m ? Number(m[1].replace(/\D/g, "")) * (m[2] ? 1000 : 1) : undefined;
}

/** What a name in a guard stands for, or undefined when nothing gives it a value. */
type GuardValue = (name: string) => unknown;

/**
 * FORK 2026-12-22: the values a guard compares with. A parameter counts as what it is declared to be, so a number is no
 * text; one without a value is an empty text or list, or null. `element` is what a list hands to a filter or a sub-kit.
 */
function guardValues(
  params: Record<string, string>,
  decls: Record<string, RecipeParamSpec> | undefined,
  element: RecipeRunOptions["_element"],
): GuardValue {
  return (name) => {
    if (element && (name === "item" || name === "index")) {
      return element[name] ?? null;
    }
    const text = params[name] ?? "";
    switch (decls?.[name]?.type) {
      case undefined:
        return undefined;
      case "number":
      case "integer":
        return text ? Number(text) : null;
      case "boolean":
        return text ? BOOL_TRUE.has(text.trim().toLowerCase()) : null;
      case "list<string>":
        return text ? text.split(",") : [];
      default:
        return text;
    }
  };
}

/** A guard with its values filled in as literals, and as a part of the text where it stands in quotes. */
function filledGuard(guard: string, valueOf: GuardValue): string {
  return guard.replace(/"(?:[^"\\]|\\.)*"|\{\{\s*([^}]+?)\s*\}\}/g, (part, name?: string) => {
    if (name !== undefined) {
      return JSON.stringify(valueOf(name)) ?? part;
    }
    return part.replace(TOKEN_RE, (whole, inner: string) => {
      const value = valueOf(inner);
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return text === undefined ? whole : JSON.stringify(text).slice(1, -1);
    });
  });
}

/**
 * Whether a line is for the runner, so that a worker may not get it when it cannot be read. In "Loop: until all links work, …"
 * the capital letter shows that it is a sentence.
 */
const isForRunner = (line: string) => /^(?:loop|map|filter|on[Ee]rror):/.test(line);

/**
 * FORK 2026-12-22: the directives that cannot be read once every parameter has its value: a limit without a number, a
 * loop without its count, a list that no step gives, a guard that compares nothing or names something unknown, an
 * `onError:` that says nothing the runner can do. A worker must not start without the limit its recipe sets, nor a recipe
 * that would find out in the middle that it cannot go on.
 * A message shows the line as it is written: a value can be a secret.
 */
function checkDirectives(
  steps: CompileStep[],
  params: Record<string, string>,
  valueOf: GuardValue,
  outer: WorkerLimits | undefined,
): string[] {
  const stepNumbers = steps.map((_, i) => i + 1);
  return steps.flatMap(({ body = "", when }, i) => {
    const limits = [
      ["max-tokens", parseMaxTokensDirective(body)],
      ["max-tool-calls", parseMaxToolCallsDirective(body)],
    ].flatMap(([name, raw]) =>
      raw !== undefined && readLimit(raw, params) === undefined
        ? [`step ${i + 1} ${name}: "${raw}" is no whole number`]
        : [],
    );
    const allowTools = parseAllowToolsDirective(body);
    if (within(outer, { allowTools }).allowTools?.length === 0) {
      limits.push(
        `step ${i + 1} allow-tools: the step that runs this recipe allows none of ${allowTools?.join(", ")}`,
      );
    }
    const lines = leadingDirectives(body)
      .filter(isForRunner)
      .filter(
        (line) =>
          !parseLoopDirective(line, params) &&
          !parseMapIterDirective(line) &&
          !parseFilterIterDirective(line) &&
          !parseOnErrorDirective(line),
      )
      .map((line) => `step ${i + 1} "${line}" cannot be read`);
    const guardErrors = (where: string, guard: string, known: GuardValue, reads: number[]) => {
      const unknown = [...guard.matchAll(TOKEN_RE)].filter(([, name]) => known(name) === undefined);
      if (unknown.length > 0) {
        return unknown.map(
          ([, name]) => `step ${i + 1} ${where}: {{${name}}} is not a declared parameter`,
        );
      }
      const reason = whenError(filledGuard(guard, known), reads);
      return reason ? [`step ${i + 1} ${where}: ${reason}, in "${guard}"`] : [];
    };
    const keep = parseFilterIterDirective(body) && parseKeepDirective(body);
    const ofItem: GuardValue = (name) =>
      name === "item" ? null : name === "index" ? 0 : valueOf(name);
    return [
      ...limits,
      ...lines,
      ...(when ? guardErrors("when", when, valueOf, stepNumbers) : []),
      ...(keep ? guardErrors("keep", keep, ofItem, []) : []),
    ];
  });
}

// ─── SS-params: run-ingress parameter validation ───────────────────────────────

/** SS-params: the boolean truthy/falsy literals a `boolean` param coerces from. */
const BOOL_TRUE = new Set(["true", "1", "yes"]);
const BOOL_FALSE = new Set(["false", "0", "no"]);

/**
 * SS-params (2026-06-07): tolerantly normalize a recipe's `params:` frontmatter
 * block into typed RecipeParamSpec decls. Mirrors recipe-parse.ts EXACTLY (the
 * panel/runner READER) — kept self-contained here (no import of parseRecipeMd,
 * which would create a recipe-parse ↔ recipe-runner import cycle). validateRecipeSpec
 * is the hard authoring gate; this stays lenient.
 */
export function parseParamsFromText(kitText: string): Record<string, RecipeParamSpec> | undefined {
  const { yaml } = splitFrontmatter(kitText);
  if (yaml === null) {
    return undefined;
  }
  let fm: Record<string, unknown> | null = null;
  try {
    fm = parseYaml(yaml) as Record<string, unknown> | null;
  } catch {
    return undefined;
  }
  if (!fm || typeof fm.params !== "object" || fm.params === null || Array.isArray(fm.params)) {
    return undefined;
  }
  const acc: Record<string, RecipeParamSpec> = {};
  for (const [name, raw] of Object.entries(fm.params as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    const spec: RecipeParamSpec = { type: (r.type as RecipeParamSpec["type"]) ?? "string" };
    if (typeof r.required === "boolean") spec.required = r.required;
    if (r.default !== undefined) spec.default = r.default;
    if (typeof r.secret === "boolean") spec.secret = r.secret;
    if (typeof r.description === "string") spec.description = r.description;
    if (typeof r.pattern === "string") spec.pattern = r.pattern;
    if (Array.isArray(r.enum)) spec.enum = r.enum.filter((e): e is string => typeof e === "string");
    if (typeof r.min === "number") {
      spec.min = r.min;
    }
    if (typeof r.max === "number") {
      spec.max = r.max;
    }
    acc[name] = spec;
  }
  return Object.keys(acc).length > 0 ? acc : undefined;
}

/**
 * SS-params: load a recipe's DECLARED params (the `params:` frontmatter block),
 * reusing loadRecipeText's path resolution. Returns undefined when the recipe is
 * unreadable or declares no params (back-compat: an un-parameterized recipe runs
 * untouched). Never throws — a missing recipe just yields undefined here, and the
 * real load error surfaces inside runRecipe.
 */
export async function loadRecipeParams(
  kitRef: string,
  ownRecipesDir: string,
  recipeInstallSandbox: string,
): Promise<Record<string, RecipeParamSpec> | undefined> {
  let text: string;
  try {
    text = await loadRecipeText(kitRef, ownRecipesDir, recipeInstallSandbox);
  } catch {
    return undefined;
  }
  return parseParamsFromText(text);
}

/**
 * SS-params (2026-06-07): run-ingress validation + coercion of caller-provided
 * parameter values against a recipe's declared param specs. PURE (no I/O). The
 * single fail-before-spawn gate for both dry-run and live runs.
 *
 *  - undefined / empty decls → pass-through: {ok:true, values: provided ?? {}, errors:[]}
 *    (an un-parameterized recipe is untouched — back-compat).
 *  - unknown provided key (not in decls) → reject.
 *  - missing required (no value, no default) → reject, naming the description. With `missingOk` it is no error: the
 *    caller can still ask for the value.
 *  - an error repeats the value it rejects, but never a secret one.
 *  - a declared key absent from provided but with a `default` → the default is filled.
 *  - each value is COERCED to a string per its type:
 *      string      → as-is; if `pattern` is set the value must match it
 *      number      → String(finite); a non-finite value, or one outside `min`/`max`, rejects
 *      integer     → like number, and a value with a fraction rejects
 *      boolean     → true/false/1/0/yes/no → 'true' | 'false'; anything else rejects
 *      enum        → must be a member of decls.enum (else reject)
 *      list<string>→ CSV: trim each element, drop empties, re-join with ','
 */
export function validateParams(
  decls: Record<string, RecipeParamSpec> | undefined,
  provided: Record<string, string> | undefined,
  opts: { missingOk?: boolean } = {},
): { ok: boolean; values: Record<string, string>; errors: string[] } {
  const given = provided ?? {};
  if (!decls || Object.keys(decls).length === 0) {
    return { ok: true, values: { ...given }, errors: [] };
  }
  const errors: string[] = [];
  const values: Record<string, string> = {};

  // 1) reject any provided key that is not declared.
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(decls, key)) {
      errors.push(`unknown parameter "${key}" (not declared by this recipe)`);
    }
  }

  // 2) per declared param: required/default handling + typed coercion.
  for (const [name, spec] of Object.entries(decls)) {
    const hasValue = Object.prototype.hasOwnProperty.call(given, name);
    if (!hasValue) {
      if (spec.default !== undefined) {
        // fill the declared default (already type-validated at author time).
        if (spec.type === "list<string>" && Array.isArray(spec.default)) {
          values[name] = (spec.default as unknown[]).map((x) => String(x)).join(",");
        } else {
          values[name] = String(spec.default);
        }
        continue;
      }
      if (spec.required && !opts.missingOk) {
        const desc = spec.description ? ` — ${spec.description}` : "";
        errors.push(`missing required parameter "${name}"${desc}`);
      }
      continue; // optional with no default → simply unset
    }

    const raw = given[name];
    const got = spec.secret ? "" : ` — got "${raw}"`;
    switch (spec.type) {
      case "string": {
        if (spec.pattern) {
          let re: RegExp | null = null;
          try {
            re = new RegExp(spec.pattern);
          } catch {
            re = null;
          }
          if (re && !re.test(raw)) {
            errors.push(`parameter "${name}" must match /${spec.pattern}/${got}`);
            continue;
          }
        }
        values[name] = raw;
        break;
      }
      case "number":
      case "integer": {
        const value = numberValue(raw, spec);
        if (value === undefined) {
          errors.push(`parameter "${name}" must be ${numberRule(spec)}${got}`);
          continue;
        }
        values[name] = value;
        break;
      }
      case "boolean": {
        const lc = raw.trim().toLowerCase();
        if (BOOL_TRUE.has(lc)) values[name] = "true";
        else if (BOOL_FALSE.has(lc)) values[name] = "false";
        else {
          errors.push(`parameter "${name}" must be a boolean (true/false/1/0/yes/no)${got}`);
          continue;
        }
        break;
      }
      case "enum": {
        const members = spec.enum ?? [];
        if (!members.includes(raw)) {
          errors.push(`parameter "${name}" must be one of ${members.join("|")}${got}`);
          continue;
        }
        values[name] = raw;
        break;
      }
      case "list<string>": {
        const items = raw
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        values[name] = items.join(",");
        break;
      }
      default: {
        // an unrecognized type should never reach here (author-time validated);
        // pass the raw value through rather than dropping it.
        values[name] = raw;
      }
    }
  }

  return { ok: errors.length === 0, values, errors };
}

// ─── Spawn helper ─────────────────────────────────────────────────────────────

/**
 * FORK 2026-12-22: the openclaw-spawn-subagent.mjs helper of the checkout this code runs from, or undefined. The build
 * moves code that several files share into chunks at the root of dist/, so a fixed number of folders up can miss the
 * checkout: every folder from this file's own upwards is tried.
 */
export function findSpawnHelper(
  from: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const helper = join(dir, "scripts", "openclaw-spawn-subagent.mjs");
    if (existsSync(helper)) {
      return helper;
    }
    if (dirname(dir) === dir) {
      return undefined;
    }
  }
}

interface SpawnResult {
  ok: boolean;
  childSessionKey?: string;
  runId?: string;
  error?: string;
}

/** The run and the chat of a worker, as the spawn named them. */
export type StepWorker = Required<Pick<SpawnResult, "runId" | "childSessionKey">>;

/**
 * SS5b: per-spawn budget directives threaded into the openclaw-spawn-subagent.mjs
 * argv. Each field is OPTIONAL — only present flags are appended (an absent field
 * adds no argv entry, so the existing spawn behavior is unchanged).
 */
export interface SpawnOpts {
  /** `--allow-tools` comma-joined tool allowlist. */
  allowTools?: string[];
  /** `--max-tokens` per-spawn token bound. */
  maxTokens?: number;
  /** `--max-tool-calls` per-spawn tool-call bound. */
  maxToolCalls?: number;
  /** `--model` per-spawn model override (§5.84-A). */
  model?: string;
  /** `--thinking` per-spawn effort level (§5.84-A). */
  thinkingLevel?: string;
}

type WorkerLimits = Pick<SpawnOpts, "allowTools" | "maxTokens" | "maxToolCalls">;

/** The limits of a step within those of the step that runs its recipe: of two numbers the smaller one, of two lists what both have. */
function within(outer: WorkerLimits | undefined, own: WorkerLimits): WorkerLimits {
  if (!outer) {
    return own;
  }
  const smaller = (a = Infinity, b = Infinity) => {
    const least = Math.min(a, b);
    return least === Infinity ? undefined : least;
  };
  const allowed = outer.allowTools?.map((tool) => tool.toLowerCase());
  const both = own.allowTools?.filter((tool) => allowed?.includes(tool.toLowerCase()) ?? true);
  return {
    allowTools: both ?? outer.allowTools,
    maxTokens: smaller(outer.maxTokens, own.maxTokens),
    maxToolCalls: smaller(outer.maxToolCalls, own.maxToolCalls),
  };
}

/**
 * Invoke openclaw-spawn-subagent.mjs for a single step. Returns a promise that
 * resolves when the subagent has been spawned, not when it completes
 * (waitForStepDone).
 *
 * Timeout: 120s per spawn call (time for the subagent to be accepted by the
 * gateway; actual execution continues independently).
 */
function spawnStep(task: string, label: string, spawnOpts?: SpawnOpts): Promise<SpawnResult> {
  const helperPath = findSpawnHelper();
  if (!helperPath) {
    const error =
      "scripts/openclaw-spawn-subagent.mjs is not in the checkout this gateway runs from";
    return Promise.resolve({ ok: false, error });
  }
  return new Promise((resolve) => {
    // SS5b: append per-spawn budget flags ONLY when present (an absent directive
    // adds no argv entry, so the existing spawn path is byte-for-byte unchanged).
    const budgetArgs: string[] = [];
    if (spawnOpts?.allowTools && spawnOpts.allowTools.length > 0) {
      budgetArgs.push("--allow-tools", spawnOpts.allowTools.join(","));
    }
    if (spawnOpts?.maxTokens != null && Number.isFinite(spawnOpts.maxTokens)) {
      budgetArgs.push("--max-tokens", String(spawnOpts.maxTokens));
    }
    if (spawnOpts?.maxToolCalls != null && Number.isFinite(spawnOpts.maxToolCalls)) {
      budgetArgs.push("--max-tool-calls", String(spawnOpts.maxToolCalls));
    }
    if (spawnOpts?.model) budgetArgs.push("--model", spawnOpts.model);
    if (spawnOpts?.thinkingLevel) budgetArgs.push("--thinking", spawnOpts.thinkingLevel);
    // FORK 2026-12-22: the task goes in by stdin, because one argument of a command line holds at most 128 KB. A process
    // that cannot start at all, as when memory is short, throws here.
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(
        process.execPath,
        [helperPath, "--task", "-", "--label", label, ...budgetArgs, "--json"],
        { stdio: "pipe" },
      );
    } catch (err) {
      resolve({ ok: false, error: `child process error: ${String(err)}` });
      return;
    }
    child.stdin.on("error", () => {}); // one that ended before it read its task says why at its end
    child.stdin.end(task);

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ ok: false, error: `spawn timeout after 120s for label=${label}` });
    }, 120_000);

    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const payload = JSON.parse(stdout.trim()) as Record<string, unknown>;
        if (payload.ok) {
          resolve({
            ok: true,
            childSessionKey:
              typeof payload.childSessionKey === "string" ? payload.childSessionKey : undefined,
            runId: typeof payload.runId === "string" ? payload.runId : undefined,
          });
        } else {
          resolve({
            ok: false,
            error: String(payload.error ?? `exit ${code} stderr=${stderr.slice(0, 200)}`),
          });
        }
      } catch {
        resolve({
          ok: false,
          error: `JSON parse failed: stdout=${stdout.slice(0, 200)} stderr=${stderr.slice(0, 200)}`,
        });
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: `child process error: ${String(err)}` });
    });
  });
}

// ─── Plan-row polling ─────────────────────────────────────────────────────────

/**
 * FORK 2026-05-30 (Upgrade 5): how long a single step may poll before we emit a
 * checkpoint heartbeat trail event. Lets the guardian distinguish a stalled poll
 * from genuine long work (mitigates Risk 3 loop-runaway + Risk 4 lossy recovery).
 */
const CHECKPOINT_INTERVAL_MS = 120_000;

/** FORK 2026-05-30 (Upgrade 5): optional in-flight checkpoint emitter. */
export type CheckpointEmitter = (ev: {
  sessionKey: string;
  stepIndex: number;
  elapsedMs: number;
}) => void;

/** What a run may do with its plan once it is seeded. */
type RunPlan = Pick<PlanStore, "get" | "step" | "setStatus" | "close">;

interface LiveRun {
  planId: string;
  plan?: RunPlan;
}

// The run that took each session last. A resumed run keeps the runId of its plan, so the plan alone cannot tell it from
// an older run that is still alive.
const newestRun = new Map<string, LiveRun>();

/**
 * FORK 2026-12-22: give the session to this run, and return the plan store as this run may use it. Once the plan is
 * closed, belongs to a newer run on the session, or cannot be written, every call here fails with PlanLostError, and
 * the run stops: a row it can neither read nor mark says nothing about its own workers.
 */
function takePlan(store: PlanStore, opts: RecipeRunOptions, run: LiveRun, runId: string): RunPlan {
  newestRun.set(opts.sessionKey, run);
  const own = () => {
    if (newestRun.get(opts.sessionKey) !== run) {
      throw new PlanLostError(opts.sessionKey, runId, PLAN_REPLACED);
    }
    return { runId };
  };
  const write = <T>(work: () => Promise<T>): Promise<T> =>
    persistently(work).catch((err: unknown) => {
      rethrowIfLost(err);
      throw new PlanLostError(opts.sessionKey, runId, `cannot be written (${String(err)})`);
    });
  run.planId = runId;
  run.plan = {
    get: async (sessionKey) => {
      await opts._parentPlan?.();
      return store.get(sessionKey, own());
    },
    step: (params) => write(() => store.step({ ...params, note: clipNote(params.note), ...own() })),
    setStatus: (sessionKey, status) => write(() => store.setStatus(sessionKey, status, own())),
    close: (params) => write(() => store.close({ ...params, ...own() })),
  };
  return run.plan;
}

/** A report and what was said after it, as one note. */
const joined = (...notes: (string | null | undefined)[]): string =>
  notes.filter(Boolean).join("\n\n");

/**
 * The report of a worker as a note, at most as long as `prefrontal.plan.step` takes one. The end stays, as it has the
 * result, and so do the words of the runner in front of it: a loop reads there what kind of round it was.
 */
function clipNote<T extends string | null | undefined>(note: T, max = NOTE_MAX): T | string {
  if (!note || note.length <= max) {
    return note;
  }
  const [words] = BEFORE_REPORT.exec(note) ?? [""];
  const [list] = LIST_HEAD.exec(note.slice(words.length)) ?? [""];
  const head = words + list;
  return `${head}…${sliceUtf16Safe(note, head.length + 1 - max)}`;
}
const NOTE_MAX = 4_000;
/** The room there for what was said beside "nothing new", when the finds need all of it. */
const WORDS_ROOM = 500;

/**
 * The note of a `loop: until-dry`: what its rounds found, then their words beside "nothing new" as far as these fit. A note
 * that goes into the one of another step leaves room there: that is cut at its beginning, where the finds of others are.
 */
function noteOfRounds({ note, said }: StepReply, goesUp: boolean): string {
  const left = NOTE_MAX - "looped 25× (until-dry): \n\n".length - (note?.length ?? 0);
  return joined(note, clipNote(said, goesUp ? WORDS_ROOM : Math.max(WORDS_ROOM, left)));
}

/** The note of a list: how many, and what came of each item, for the next step and for people. */
function listNote(head: string, items: unknown[]): string {
  const lines = items.map((item) => {
    const text = typeof item === "string" ? item : JSON.stringify(item);
    return `\n- ${text.replace(/\n(?=.)/g, "\n  ")}`;
  });
  return lines.length > 0
    ? `${head}:${clipNote(lines.join(""), NOTE_MAX - head.length - 1)}`
    : head;
}

/** The plan of a run cannot be read. It is there, with what the finished steps gave, so it stays open for a resume. */
class PlanUnreadError extends PlanLostError {}

/** For a catch that can go on without the plan: a lost plan is not such a case, it ends the run. */
function rethrowIfLost(err: unknown): null {
  if (err instanceof PlanLostError) {
    throw err;
  }
  return null;
}

const PLAN_ATTEMPTS = 3;
const PLAN_PAUSE_MS = 500;

/** FORK 2026-12-22: read or write a plan, trying again after a failure, so that one bad moment decides nothing. */
async function persistently<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      if (attempt === PLAN_ATTEMPTS || err instanceof PlanLostError) {
        throw err;
      }
    }
    await sleep(PLAN_PAUSE_MS);
  }
}

function readPlan(store: Pick<PlanStore, "get">, sessionKey: string): Promise<StoredPlan | null> {
  return persistently(() => store.get(sessionKey));
}

/** How long one worker may take for its step. */
const STEP_LIMIT_MS = 600_000;

/** Says that a step is alive (Upgrade 5) when it is called and CHECKPOINT_INTERVAL_MS have gone by. */
function heartbeat(
  onCheckpoint: CheckpointEmitter | undefined,
  sessionKey: string,
  stepIndex: number,
): () => void {
  const start = Date.now();
  let last = start;
  return () => {
    const now = Date.now();
    if (!onCheckpoint || now - last < CHECKPOINT_INTERVAL_MS) {
      return;
    }
    last = now;
    try {
      onCheckpoint({ sessionKey, stepIndex, elapsedMs: now - start });
    } catch {
      // a broken emitter must never abort the poll loop
    }
  };
}

/**
 * Wait until the step has ended, and say how, with the note. FORK 2026-12-22: it ends with the reply of its worker, which
 * the caller saves. Nobody waits for a reply once its step has ended, so a worker that is late counts for nothing.
 * Somebody else may mark the row as well, so the plan is looked at too. `beat` is called at every look.
 */
async function waitForStepDone(
  store: Pick<PlanStore, "get">,
  sessionKey: string,
  stepIndex: number,
  reply: Promise<string> | undefined,
  beat: () => void,
): Promise<{ status: "done" | "error" | "timeout"; note?: string }> {
  const deadline = Date.now() + STEP_LIMIT_MS;
  const ended = reply?.then(
    (note) => ({ status: "done" as const, note }),
    (err: unknown) => ({ status: "error" as const, note: (err as Error).message }),
  );
  while (Date.now() < deadline) {
    const settled = await Promise.race([sleep(3_000), ...(ended ? [ended] : [])]);
    if (settled) {
      return settled;
    }
    beat();
    let plan: Plan | null;
    try {
      plan = await store.get(sessionKey);
    } catch (err) {
      rethrowIfLost(err);
      continue; // a failed read says nothing about the step; the deadline still ends the wait
    }
    const step = plan?.steps[stepIndex];
    if (!step) {
      return { status: "error" };
    }
    if (step.status === "done" || step.status === "error") {
      return { status: step.status, note: step.note };
    }
  }
  return { status: "timeout" };
}

/** Whether the gateway refused a start only because as many workers are at work as it allows. */
const hasNoRoom = ({ ok, error }: SpawnResult) => !ok && /max active children/i.test(error ?? "");

/** The starts that wait for room, first come first served, and when one of them got it last. */
const roomLine = { waiting: [] as object[], movedAt: 0 };
/** For a start that comes while others wait: it does not ask for the place that they wait for. */
const LATE: SpawnResult = { ok: false, error: "max active children, and other steps wait already" };
/** How many looks (every three seconds) lie between two questions for room. */
const LOOKS_PER_START = 5;

/**
 * FORK 2026-12-23: the gateway counts the workers of all recipes together, and more. When there is no room for one more it
 * refuses the start and keeps nobody in line, so a `refused` start waits here. Only the first one asks again, because each
 * question is a process of its own. It stays refused when it waited for as long as a worker may take and nobody got room.
 * `isSettled` is asked all the time: once it says so no worker is needed any more. What it throws ends the wait too.
 */
async function waitForRoom(
  refused: SpawnResult,
  start: () => Promise<SpawnResult>,
  isSettled: () => Promise<boolean>,
): Promise<SpawnResult> {
  const { waiting } = roomLine;
  const me = {};
  waiting.push(me);
  const since = Date.now();
  let started = refused;
  try {
    let looksLeft = LOOKS_PER_START;
    while (hasNoRoom(started) && Date.now() - Math.max(since, roomLine.movedAt) < STEP_LIMIT_MS) {
      await sleep(3_000);
      if (await isSettled()) {
        return { ok: true };
      }
      looksLeft--;
      if (waiting[0] === me && looksLeft <= 0) {
        started = await start();
        looksLeft = LOOKS_PER_START;
      }
    }
  } finally {
    waiting.splice(waiting.indexOf(me), 1);
  }
  if (!hasNoRoom(started)) {
    roomLine.movedAt = Date.now();
  }
  return started;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Recipe file resolution ───────────────────────────────────────────────────
//
// Which file a reference stands for (layouts, overlay before shipped, whose recipe
// it is) is decided in recipe-locate.ts, for this loader and `prefrontal.recipe.read`.
export async function loadRecipeText(
  kitRef: string,
  ownRecipesDir: string,
  recipeInstallSandbox: string,
): Promise<string> {
  const roots = {
    overlay: resolveRecipeOverlayDir(),
    shipped: ownRecipesDir,
    installed: recipeInstallSandbox,
  };
  const found = await locateRecipe(kitRef, roots);
  if (!found) {
    throw new Error(
      `recipe-runner: recipe ${kitRef} not found in ${Object.values(roots).join(" or ")}`,
    );
  }
  return found.text;
}

// ─── Result collection ────────────────────────────────────────────────────────

/**
 * Harvest per-step results from a settled plan. Returns title + status + the
 * done-note the subagent (or the runner, on failure) wrote into the plan row.
 * This is the result-capture seam: the note is a SHORT summary, not the
 * subagent's full transcript. Only done/error steps are returned.
 */
export function collectStepResults(plan: Plan): StepResult[] {
  const out: StepResult[] = [];
  plan.steps.forEach((s, i) => {
    if (s.status !== "done" && s.status !== "error") return;
    out.push({
      stepIndex: i,
      title: s.title,
      status: s.status,
      note: s.note ?? null,
      ...(s.status === "done" && s.error ? { lost: s.error.message } : {}),
    });
  });
  return out;
}

// ─── Recipes-dir resolution ───────────────────────────────────────────────────
//
// The own-recipes dir is `<repo-root>/extensions/tinkerclaw-prefrontal/recipes`
// in the new (canonical) layout, with `kits` as the legacy fallback. The caller
// lives at a DIFFERENT depth depending on layout: source is at
// extensions/tinkerclaw-prefrontal/ (3 levels deep) while the bundle is at
// dist/ root (1 level deep). A fixed `..` count is correct for only one of them.
// Walk UP from startDir and return the FIRST ancestor whose
// `extensions/tinkerclaw-prefrontal/{recipes,kits}` exists on disk — both
// layouts share the same repo root, so this resolves correctly regardless of
// bundle depth. recipes/ is preferred; kits/ is the legacy fallback (dual-read).
// Falls back to the legacy 3-up resolve so behavior never gets worse.
//
// The OVERLAY recipes dir lives under OPENCLAW_HOME (the runtime/workspace home),
// defaulting to `<HOME>/.openclaw/recipes`. loadRecipeText probes it FIRST so an
// installed or overridden recipe copy wins over the bundled definition.
export function resolveRecipeOverlayDir(): string {
  return join(
    process.env.OPENCLAW_HOME ?? join(process.env.HOME ?? "/tmp", ".openclaw"),
    "recipes",
  );
}

export function resolveOwnRecipesDir(startDir: string): string {
  const MAX_LEVELS = 8;
  let dir = startDir;
  for (let i = 0; i < MAX_LEVELS; i++) {
    for (const leaf of ["recipes", "kits"]) {
      const candidate = join(dir, "extensions", "tinkerclaw-prefrontal", leaf);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break; // reached filesystem root
    }
    dir = parent;
  }
  return resolve(startDir, "..", "..", "..", "extensions", "tinkerclaw-prefrontal", "recipes");
}

/**
 * BROCA P1.1 (2026-06-07): derive — NEVER freeze — the wait budget for a durable
 * ask-for-missing-input pause, co-located with the deriveSpawnBudget philosophy.
 *
 * J16 (FOUNDATION §1, "fractal not fixed"): how long the agent should hold a plan
 * blocked-awaiting-input is NOT a constant. It is a function of the live situation:
 *   - missingVarCount : more values to gather earns more time
 *   - stepCount       : a longer recipe is worth waiting on (capped at 12 steps)
 *   - confidence      : a shaky recipe (low fitness) earns a longer grace window
 * base = 60s + 30s/missing + 5s*min(stepCount,12), scaled by (1 + uncertainty)
 * where uncertainty = 1 - clamp01(fitnessSuccessRate ?? 0.5); floored at base.
 * The coefficients are a derivation, not the answer; the OUTPUT responds to the
 * inputs (proven by recipe-runner-ask.integration.test.ts). Do NOT collapse this
 * to a literal — that would re-introduce a frozen ASK_TIMEOUT (the J16 anti-pattern).
 */
export function deriveAskTimeoutMs(signals: {
  missingVarCount: number;
  fitnessSuccessRate?: number;
  stepCount: number;
}): number {
  const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
  const base =
    60000 +
    30000 * Math.max(0, signals.missingVarCount) +
    5000 * Math.min(Math.max(0, signals.stepCount), 12);
  const uncertainty = 1 - clamp01(signals.fitnessSuccessRate ?? 0.5); // [0,1]
  const derived = Math.round(base * (1 + uncertainty));
  return Math.max(base, derived);
}

// ─── Main entry point ─────────────────────────────────────────────────────────

/**
 * J13 / TINKER_UI_DESIGN_BIBLE/logging.md §4.12 `j.recipe.run` (§9 step 9) — ONE span row per
 * recipe run, whatever exit the run takes. A composed sub-recipe (`uses:`, fallback) is its own
 * runRecipe call and so its own row, carrying the same session.
 *
 * WHY A WRAPPER rather than an emit at each return: runRecipeInner has well over a dozen `return`
 * points (load failure, compile checks, param validation, early exit, group abort, completion).
 * An emit per return is a maintenance trap — the next return added silently makes the row
 * under-count and nothing fails. One wrapper is the single structural producer, so the row exists
 * even for a path nobody remembered to instrument.
 *
 * `n1` counts the steps that reported a result and `n2` the ones that reported an error, both
 * harvested from the result the run already returns — never a second tally of a counted fact
 * (design-principles #18). `durMs` is the whole call, so a run that dies at load still costs
 * measurable time rather than looking free.
 */
export async function runRecipe(opts: RecipeRunOptions): Promise<RecipeRunResult> {
  const startedAtMs = Date.now();
  const emitRunRow = (label: string, results: StepResult[] | undefined): void => {
    emitEvent("j.recipe.run", {
      sessionKey: opts.sessionKey,
      label,
      durMs: Date.now() - startedAtMs,
      n1: results?.length ?? 0,
      n2: results?.filter((r) => r.status === "error").length ?? 0,
    });
  };
  const run: LiveRun = { planId: "" };
  try {
    const result = await runRecipeInner(opts, run);
    // A dry run dispatches nothing, so it is labelled apart: counting it as `done` would inflate
    // the completion rate J13 reads off this row.
    emitRunRow(
      result.dryRunPlan !== undefined ? "dry_run" : result.ok ? "done" : "error",
      result.results,
    );
    return result;
  } catch (err) {
    // FORK 2026-12-22: nothing goes on with this plan, so it must not stand there as running. A sub-kit that stops with its
    // parent has one of its own to archive as well; a plan that is not this run's any more refuses this.
    const unread = err instanceof PlanUnreadError;
    if (!unread) {
      await run.plan?.close({ sessionKey: opts.sessionKey, status: "aborted" }).catch(() => {});
    }
    if (err instanceof PlanLostError) {
      emitRunRow("error", undefined);
      if (unread && opts._depth) {
        throw err; // the runs above this one stop as well, and leave their plans open too
      }
      return {
        ok: false,
        planId: run.planId,
        errorMessage: `recipe-runner: ${err.message}; this run stopped${unread ? ", and resume: true goes on with it" : ""}`,
      };
    }
    // runRecipeInner is not supposed to throw; if it ever does, the row still exists and says so
    // rather than leaving a run with no record at all.
    emitRunRow("throw", undefined);
    throw err;
  } finally {
    if (newestRun.get(opts.sessionKey) === run) {
      newestRun.delete(opts.sessionKey);
    }
  }
}

async function runRecipeInner(opts: RecipeRunOptions, run: LiveRun): Promise<RecipeRunResult> {
  // Resolve directories
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const ownRecipesDir = opts.ownRecipesDir ?? resolveOwnRecipesDir(thisDir);
  const recipeInstallSandbox =
    opts.recipeInstallSandbox ?? join(process.env.HOME ?? "/tmp", ".openclaw", "workspace", "kits");

  // Load the recipe (recipe.md preferred, kit.md legacy fallback)
  let kitText: string;
  try {
    kitText = await loadRecipeText(opts.kitRef, ownRecipesDir, recipeInstallSandbox);
  } catch (err) {
    return { ok: false, planId: "", errorMessage: String(err) };
  }

  const kit = parseKitStepsAndParallelism(kitText);
  if (kit.steps.length === 0) {
    return {
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: kit ${opts.kitRef} has no parsable steps`,
    };
  }

  // SS1: fail fast on malformed typed-port directives or mis-wired ports BEFORE
  // seeding a plan or dispatching any step (plan-compile check).
  let compileSteps: CompileStep[];
  try {
    compileSteps = kit.steps.map((s) => {
      const io = parseStepIoDirectives(s.body);
      // SS3 eager lift: an `invoke skill:` step with no explicit `out:` adopts the
      // skill's outputSchema NOW (at compile) so checkPortWiring validates
      // downstream `in:` ports against the skill's REAL output. (`uses:` resolves
      // lazily in executeOnce; a skill's output contract must resolve at compile.)
      let out = io.out;
      if (!out && opts.skillLibrary) {
        const sid = parseInvokeSkillDirective(stripStepIoDirectives(s.body));
        const sk = sid ? opts.skillLibrary.read(sid) : undefined;
        if (sk?.outputSchema) out = sk.outputSchema;
      }
      const cleaned = stripStepIoDirectives(s.body);
      const usesRef = parseUsesDirective(cleaned);
      const listRef = parseMapIterDirective(cleaned) ?? parseFilterIterDirective(cleaned);
      return {
        title: s.title,
        // SS-params: carry the cleaned body so checkParamRefs can scan {{token}} refs.
        body: cleaned,
        out,
        in: io.in,
        when: parseWhenDirective(cleaned),
        usesKitRef: usesRef && !isDynamicUsesRef(usesRef) ? usesRef : undefined,
        usesWorkerRef: usesRef && isDynamicUsesRef(usesRef) ? usesRef : undefined,
        iterRef: usesRef
          ? listRef
          : parseKeepDirective(cleaned) && parseFilterIterDirective(cleaned),
        listRef,
        onError: parseOnErrorDirective(cleaned),
      };
    });
  } catch (err) {
    return {
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: malformed typed-port directive in ${opts.kitRef}: ${String(err)}`,
    };
  }
  // FORK 2026-12-22: a schema that does not compile stops the run here, not after its step has worked. One Ajv per run
  // that keeps no schema by its `$id`, because another step or the next run may carry the same one.
  const ajv = new AjvCtor({ allErrors: true, addUsedSchema: false });
  const validators = new Map<number, ValidateFunction>();
  const schemaErrors: string[] = [];
  compileSteps.forEach((step, i) => {
    if (!step.out) {
      return;
    }
    try {
      validators.set(i, ajv.compile(step.out));
    } catch (err) {
      schemaErrors.push(`step ${i + 1} out: ${String(err)}`);
    }
  });
  if (schemaErrors.length > 0) {
    return {
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: out-schema check failed:\n - ${schemaErrors.join("\n - ")}`,
    };
  }
  const wiringErrors = checkPortWiring(compileSteps);
  if (wiringErrors.length > 0) {
    return {
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: port-wiring check failed:\n - ${wiringErrors.join("\n - ")}`,
    };
  }
  const whenErrors = checkWhenRefs(compileSteps);
  if (whenErrors.length > 0) {
    return {
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: when-guard check failed:\n - ${whenErrors.join("\n - ")}`,
    };
  }
  const combErrors = checkCombinatorRefs(compileSteps, opts.kitRef);
  if (combErrors.length > 0) {
    return {
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: combinator-ref check failed:\n - ${combErrors.join("\n - ")}`,
    };
  }
  const onErrorErrors = checkOnErrorRefs(compileSteps, opts.kitRef);
  if (onErrorErrors.length > 0) {
    return {
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: onError-ref check failed:\n - ${onErrorErrors.join("\n - ")}`,
    };
  }

  // SS-params (2026-06-07): every {{token}} in a step body must be a declared
  // parameter (or a steps.<n>.out / item / index ref). Thread the recipe's parsed
  // `params:` frontmatter as the declared set so an undeclared/typo'd token fails
  // fast at seed — before any step executes (FOUNDATION: contracts at boundaries).
  const declaredParams = parseParamsFromText(kitText);
  const paramRefErrors = checkParamRefs(compileSteps, declaredParams);
  if (paramRefErrors.length > 0) {
    return {
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: param-ref check failed:\n - ${paramRefErrors.join("\n - ")}`,
    };
  }

  const { groups, unusable: scheduleIgnored } = resolveGroups(kit);
  const scheduleErrors = checkScheduleRefs(compileSteps, groups);
  if (scheduleErrors.length > 0) {
    return {
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: schedule check failed:\n - ${scheduleErrors.join("\n - ")}`,
    };
  }

  // ── Durable checkpointing (FORK 2026-05-30, Upgrade 5) ───────────────────────
  // Decide resume vs. fresh BEFORE seeding, and so before a question, which seeds too.
  // Default policy: never silently re-attach — auto-resume requires resume:true AND a
  // matching plan with the SAME kitRef (a stale plan from an unrelated session must not
  // be hijacked) that is in_progress or was left waiting for an answer. A
  // partially-written plan that fails to parse is quarantined by store.get() (returns
  // null) → we fall back to a fresh run (mitigates Risk 4 lossy recovery). A plan that
  // cannot be READ may hold finished steps, and a fresh run would write over them, so a
  // resume stops there.
  let existing: StoredPlan | null = null;
  if (opts.resume === true && opts.planStore && !opts.dryRun) {
    try {
      existing = await readPlan(opts.planStore, opts.sessionKey);
    } catch (err) {
      return {
        ok: false,
        planId: "",
        errorMessage: `recipe-runner: could not read the plan to resume: ${String(err)}`,
      };
    }
  }
  const resuming =
    !!existing &&
    isActivePlan(existing) &&
    existing.kitRef === opts.kitRef &&
    existing.steps.length === kit.steps.length &&
    existing.started >= (opts._resumeSince ?? "");

  // FORK 2026-12-22: nobody but this resolves the parameters of a sub-recipe: what its caller leaves open gets the saved
  // value, or else the default. Only the RPC knows which names its store keeps secret, so no message repeats a value.
  const given = opts.parameters ?? {};
  const unshown = (name: string, spec: RecipeParamSpec) =>
    [name, { ...spec, secret: true }] as const;
  const open = Object.fromEntries(
    Object.entries(declaredParams ?? {})
      .filter(([name]) => !given[name])
      .map(([name, spec]) => unshown(name, spec)),
  );
  const own = validateParams(open, opts.savedValues?.(opts.kitRef, open), { missingOk: true });
  if (!own.ok) {
    return {
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: a saved value of ${opts.kitRef} cannot be used:\n - ${own.errors.join("\n - ")}`,
    };
  }
  // Used for both dryRun output and live dispatch
  const params = { ...given, ...own.values };

  // SS-params (2026-06-07): clear-fail backstop. `params` here is the RESOLVED map
  // (RPC ingress already ran the precedence merge + validateParams). If a declared
  // `required:true` param STILL has no value, fail CLEARLY — listing every missing
  // name + prompt + how to supply it.
  //
  // BROCA P1.1 (2026-06-07, durable-pause branch / Seam 4): when the caller opts
  // into interactiveMode AND wires an onAskVar sink AND a planStore is present, we
  // do NOT clear-fail immediately. Instead we durably PAUSE: seed the plan (a resume
  // asks on the plan it goes on with), write status `blocked-awaiting-input` to disk
  // BEFORE asking (so a crash mid-wait is recoverable: a resume takes such a plan),
  // fire onAskVar (fire-and-forget, wrapped), and await the injected resolver under a
  // J16-DERIVED timeout (deriveAskTimeoutMs — never a frozen const). If the human
  // supplies the missing value(s), check them like a caller's, merge them into params,
  // flip status back to `in_progress`, and FALL THROUGH to the normal dispatch path. On
  // timeout / null / still-missing we keep the SHIPPED clear-fail return, and a wrong
  // value ends the run too; its plan then waits no longer. When NOT interactive the
  // clear-fail below is byte-identical to before this branch.
  //
  // NOTE: the runner does NOT persist answers to a VarStore — it stays
  // gateway-decoupled; durable VarStore persistence is wired in a later wave via
  // the resolver the RPC supplies (the resolver owns whatever it persists).
  let interactiveSeedRunId: string | null = null;
  const buildMissingVarFail = (missing: { name: string; prompt: string }[]): RecipeRunResult => {
    const list = missing.map((m) => `${m.name} — ${m.prompt}`).join("; ");
    return {
      ok: false,
      planId: "",
      errorMessage:
        `recipe-runner: missing required variable(s): ${list}. ` +
        `Set them in ~/.openclaw/recipe-vars.json under scopes."${opts.kitRef}" ` +
        `(or scopes.global); values stay private there.`,
      error: classifyError("missing-var", `missing required variable(s): ${list}`, {
        missingVars: missing,
      }),
    };
  };
  let missingVars = checkRequiredVars(declaredParams, params);
  let giveUp = async (result: RecipeRunResult): Promise<RecipeRunResult> => result;
  if (missingVars.length > 0) {
    if (opts.interactiveMode && opts.onAskVar && opts.planStore) {
      // Durable pause: seed the plan first so setStatus has a plan to mutate, then
      // mark it blocked-awaiting-input ON DISK before we ask anyone.
      const askStore = opts.planStore;
      let askPlan: RunPlan;
      try {
        if (resuming) {
          askPlan = takePlan(askStore, opts, run, existing!.runId);
        } else {
          const seeded = await askStore.set({
            sessionKey: opts.sessionKey,
            intent: opts.intent,
            runId: `kit-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`,
            kitRef: opts.kitRef,
            steps: kit.steps.map((s) => ({ title: s.title })),
          });
          interactiveSeedRunId = seeded.runId;
          askPlan = takePlan(askStore, opts, run, seeded.runId);
        }
      } catch {
        // could not seed → fall back to the shipped clear-fail (no durable pause).
        return buildMissingVarFail(missingVars);
      }
      // FORK 2026-12-22: when the question ends without a usable answer, nothing waits any more. The plan made for it is
      // closed; a plan to resume keeps its finished steps for the next try.
      giveUp = async (result) => {
        if (resuming) {
          await askPlan.setStatus(opts.sessionKey, "in_progress");
        } else {
          await askPlan.close({ sessionKey: opts.sessionKey, status: "aborted" });
        }
        return result;
      };
      await askPlan.setStatus(opts.sessionKey, "blocked-awaiting-input");
      // Fire-and-forget ask sink (same wrapped/never-throws contract as onCheckpoint).
      try {
        opts.onAskVar({ sessionKey: opts.sessionKey, kitRef: opts.kitRef, missingVars });
      } catch {
        // ask observability must never break the run
      }
      const timeoutMs = deriveAskTimeoutMs({
        missingVarCount: missingVars.length,
        fitnessSuccessRate: opts.fitnessSuccessRate,
        stepCount: kit.steps.length,
      });
      // Default resolver returns null (no answer) — production wires a real resolver.
      const resolver =
        opts._askResolver ?? (async (): Promise<Record<string, string> | null> => null);
      let answers: Record<string, string> | null = null;
      try {
        answers = await resolver({
          sessionKey: opts.sessionKey,
          kitRef: opts.kitRef,
          missingVars,
          timeoutMs,
        });
      } catch {
        answers = null;
      }
      if (!answers) {
        // timeout / null / declined → keep the SHIPPED clear-fail.
        return giveUp(buildMissingVarFail(missingVars));
      }
      // FORK 2026-12-22: an answer is as raw as a caller's value and passes the same check.
      const checked = validateParams(
        Object.fromEntries(Object.entries(declaredParams ?? {}).map((entry) => unshown(...entry))),
        { ...params, ...answers },
        { missingOk: true },
      );
      if (!checked.ok) {
        return giveUp({
          ok: false,
          planId: "",
          errorMessage: `recipe-runner: an answer cannot be used:\n - ${checked.errors.join("\n - ")}`,
        });
      }
      missingVars = checkRequiredVars(declaredParams, checked.values);
      if (missingVars.length > 0) {
        return giveUp(buildMissingVarFail(missingVars)); // still missing after the answer
      }
      Object.assign(params, checked.values);
      // Unblocked: flip the durable status back and FALL THROUGH to dispatch.
      const unblocked = await askPlan.setStatus(opts.sessionKey, "in_progress");
      if (resuming) {
        existing = unblocked;
      }
    } else {
      // Non-interactive (or no sink / no store): the SHIPPED clear-fail, unchanged.
      return buildMissingVarFail(missingVars);
    }
  }
  // What the call that resumes a run is about ("go on") is not what the run is for.
  const request = opts._request ?? (resuming ? existing!.intent : opts.intent);
  // For the texts a worker reads: a parameter without a value says so, instead of standing there as `{{name}}`.
  const told = { ...params };
  for (const name of Object.keys(declaredParams ?? {})) {
    told[name] ||= `(not given: ${name})`;
  }
  const guardValue = guardValues(params, declaredParams, opts._element);
  const directiveErrors = checkDirectives(compileSteps, params, guardValue, opts._limits);
  if (directiveErrors.length > 0) {
    return giveUp({
      ok: false,
      planId: "",
      errorMessage: `recipe-runner: directive check failed:\n - ${directiveErrors.join("\n - ")}`,
    });
  }
  const dispatchGroups: StepDispatch[][] = groups.map((groupIndices) =>
    groupIndices.map((idx) => {
      const step = kit.steps[idx];
      if (!step) {
        throw new Error(
          `recipe-runner: parallelism.groups references invalid step index ${idx} (kit has ${kit.steps.length} steps)`,
        );
      }
      // SS1: lift typed IO from the leading directives, then strip them so the
      // subagent never sees raw `out:`/`in:` lines. `uses:`/`loop:` are parsed off
      // the cleaned body so directive order (io vs uses/loop) doesn't matter.
      const stepIo = parseStepIoDirectives(step.body);
      const cleanBody = stripStepIoDirectives(step.body);
      const skillId = parseInvokeSkillDirective(cleanBody);
      // SS3: an `invoke skill:` step injects the skill's PROCEDURE into the task
      // and adopts its output contract; a step-level `out:` still NARROWS it.
      const skill = skillId ? opts.skillLibrary?.read(skillId) : undefined;
      const effectiveOut = stepIo.out ?? (skill?.outputSchema as JsonSchema | undefined);
      const rawTask = `Step ${idx + 1}/${kit.steps.length}: ${step.title}\n\n${cleanBody}`;
      let task = `Kit: ${opts.kitRef}\nThe run is for this request: ${request}\n${substituteParameters(rawTask, told)}`;
      if (skill) {
        const ref = skill.verifiedCode
          ? `\n\nReference implementation:\n${skill.verifiedCode}`
          : "";
        // Surface the input contract for visibility (a hard structured-input gate
        // belongs to SS2's structured-call model — this execution path binds
        // inputs as prompt text, so there is no structured input object to reject).
        const inHint = skill.inputSchema
          ? `\n\nExpected input shape:\n${JSON.stringify(skill.inputSchema, null, 2)}`
          : "";
        task += `\n\n---\nSkill ${skillId} procedure:\n${skill.steps.join("\n")}${ref}${inHint}`;
      }
      if (effectiveOut) {
        task = withSchemaInstruction(task, effectiveOut);
      }
      const label = `${opts.kitRef}:step-${idx}`;
      const usesKitRef = parseUsesDirective(cleanBody);
      const keepWhen = parseKeepDirective(cleanBody);
      const loop = parseLoopDirective(cleanBody, params);
      const whenGuard = parseWhenDirective(cleanBody);
      const earlyExit = parseEarlyExitDirective(cleanBody);
      // SS5b: the per-spawn directives. A worker gets a limit only when a recipe sets one.
      const limits = within(opts._limits, {
        allowTools: parseAllowToolsDirective(cleanBody),
        maxTokens: readLimit(parseMaxTokensDirective(cleanBody), params),
        maxToolCalls: readLimit(parseMaxToolCallsDirective(cleanBody), params),
      });
      return {
        stepIndex: idx,
        title: step.title,
        task,
        label,
        usesKitRef,
        loop,
        outSchema: effectiveOut,
        inPorts: stepIo.in,
        skillId,
        whenGuard,
        earlyExit,
        // the lists the runner goes over: when the step names no recipe, its one worker reads the line
        mapOver: usesKitRef && parseMapIterDirective(cleanBody),
        filterOver: (usesKitRef ?? keepWhen) && parseFilterIterDirective(cleanBody),
        keepWhen,
        onError: parseOnErrorDirective(cleanBody, params),
        ...limits,
        model: filledDirective(parseModelDirective(cleanBody), params),
        thinkingLevel: filledDirective(parseThinkingDirective(cleanBody), params),
      };
    }),
  );

  // ── Dry-run mode ─────────────────────────────────────────────────────────────
  if (opts.dryRun) {
    const plan: DryRunDispatchPlan = {
      kitRef: opts.kitRef,
      intent: opts.intent,
      groups: dispatchGroups,
      totalSteps: kit.steps.length,
    };
    return {
      ok: true,
      planId: `dry-run:${opts.kitRef}:${opts.sessionKey}`,
      dryRunPlan: plan,
    };
  }

  // ── Live mode ─────────────────────────────────────────────────────────────────
  if (!opts.planStore) {
    return {
      ok: false,
      planId: "",
      errorMessage: "recipe-runner: planStore is required in live mode",
    };
  }

  const planStore = opts.planStore;

  // FORK 2026-05-31: recipe-state observability sink. Emits the live recipe
  // header (id + step M/N + parallelism + in-flight labels) so the RECIPES panel
  // shows the running playbook instead of the generic synthetic plan. The cap is
  // the widest parallel group. Best-effort: every emit is wrapped so observability
  // can never throw into the dispatch loop.
  const maxParallelism = Math.max(1, ...dispatchGroups.map((g) => g.length));
  const emitRecipeState = (update: Omit<Partial<RecipeStateUpdate>, "recipeId">): void => {
    if (!opts.onRecipeState) return;
    try {
      opts.onRecipeState({
        recipeId: opts.kitRef,
        totalSteps: kit.steps.length,
        parallelismCap: maxParallelism,
        sessionKey: opts.sessionKey,
        // BROCA visibility: turnId is the run's sessionKey — stable across every
        // event of one prompt. A per-call skillId in `update` overrides as needed.
        turnId: opts.sessionKey,
        ...update,
      });
    } catch {
      // observability must never break the run
    }
  };

  // FORK 2026-06 (Upgrade 1): recipe-attribution tag stamp. kitRef is already the
  // canonical `owner/slug`, so the tag is `recipe:<owner/slug>` — exactly what
  // recipe-fitness.attributeRecipe() matches on. Best-effort: a broken sink can
  // never throw into the dispatch loop (mirrors emitRecipeState).
  const recipeTag = `recipe:${opts.kitRef}`;
  const emitTag = (phase: "start" | "dispatch", stepIndex?: number): void => {
    if (!opts.onTag) return;
    try {
      opts.onTag({ tag: recipeTag, phase, stepIndex, sessionKey: opts.sessionKey });
    } catch {
      // attribution observability must never break the run
    }
  };

  // SS1: classified-trail emit (e.g. schema-mismatch re-dispatch). Best-effort
  // like the tag/state sinks above — a broken sink can never throw into the loop.
  const emitTrail = (ev: TrailEvent): void => {
    if (!opts.onTrail) return;
    try {
      opts.onTrail(ev);
    } catch {
      // trail observability must never break the run
    }
  };

  if (scheduleIgnored) {
    emitTrail({
      kind: "schedule-ignored",
      label: opts.kitRef,
      message: `the parallelism block of ${opts.kitRef} does not hold every step exactly once; its steps run one after the other`,
      sessionKey: opts.sessionKey,
    });
  }

  const startIndex = resuming ? existing!.currentStep : 0;
  // Carry forward the artifacts of every already-`done` step so later steps read
  // upstream output. Built once here; the per-step task wire reads from the live
  // plan each dispatch so it also picks up artifacts produced THIS run.
  const seedPriorArtifacts: PriorArtifact[] = resuming
    ? collectPriorArtifacts(existing!, startIndex)
    : [];

  // Seed the plan (fresh run) OR keep the existing one (resume) OR reuse the plan
  // the BROCA P1.1 durable-pause branch already seeded (interactiveSeedRunId set).
  let planId: string;
  if (resuming) {
    planId = existing!.runId;
  } else if (interactiveSeedRunId) {
    // The interactive ask-branch already seeded this plan and flipped it back to
    // in_progress; reuse it rather than re-seeding (which would wipe the status).
    planId = interactiveSeedRunId;
  } else {
    // FORK 2026-12-22: a sub-kit of a replaced run must not write over the plan of the newer run's own sub-kit.
    await opts._parentPlan?.();
    try {
      const result = await planStore.set({
        sessionKey: opts.sessionKey,
        intent: opts.intent,
        runId: `kit-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`,
        kitRef: opts.kitRef,
        steps: kit.steps.map((s) => ({ title: s.title })),
      });
      planId = result.runId;
    } catch (err) {
      return {
        ok: false,
        planId: "",
        errorMessage: `recipe-runner: failed to seed plan: ${String(err)}`,
      };
    }
  }
  void seedPriorArtifacts; // computed for parity / future logging; live read below

  // FORK 2026-12-22: from here on the run sees the store only through its own plan.
  const store = run.plan ?? takePlan(planStore, opts, run, planId);
  if (resuming && existing!.status !== "in_progress") {
    // it was left waiting for a value, and the run has every value now
    await store.setStatus(opts.sessionKey, "in_progress");
  }

  // A plan that stays unreadable counts as no plan here: the report then says what it lacks.
  const livePlan = () => readPlan(store, opts.sessionKey).catch(rethrowIfLost);

  // FORK 2026-05-31: announce the recipe to the panel as soon as the plan is
  // seeded (resume picks up at the checkpoint step; fresh runs at step 1).
  const startDispatch = dispatchGroups.flat().find((d) => d.stepIndex === startIndex);
  emitRecipeState({
    step: startIndex + 1,
    stepName: kit.steps[startIndex]?.title,
    skillId: startDispatch?.skillId,
  });

  // FORK 2026-06 (Upgrade 1): stamp the recipe-attribution tag ONCE at run start.
  emitTag("start");

  /** FORK 2026-12-22: what every sub-recipe takes over from this run, whatever step or failure starts it. */
  const subRun = {
    planStore,
    ownRecipesDir,
    recipeInstallSandbox,
    // one that was running when the gateway stopped goes on too, instead of from its first step
    ...(resuming ? { resume: true, _resumeSince: existing!.started } : {}),
    _parentPlan: livePlan,
    _request: request,
    savedValues: opts.savedValues,
    _element: opts._element,
    skillLibrary: opts.skillLibrary,
    onSkillOutcome: opts.onSkillOutcome,
    _spawnStep: opts._spawnStep,
    workerReply: opts.workerReply,
    // FORK 2026-05-31: sub-kits surface their own recipe-state too (latest
    // emit wins in the panel, so the header tracks the active sub-recipe).
    onRecipeState: opts.onRecipeState,
    onTrail: opts.onTrail,
  };

  /**
   * FORK 2026-12-22: the answer of a run at its end; its plan is closed here. Results are read first, because close()
   * removes the live file; `exit` is the step at a `return:` that ended the recipe. A plan that stays open looks like a
   * running recipe and keeps the chat from getting its next one, so the answer says so.
   */
  const endRun = async (
    status: "done" | "aborted",
    { failure, exit }: { failure?: string; exit?: Settlement } = {},
  ): Promise<RecipeRunResult> => {
    const plan = await livePlan();
    const results = plan ? collectStepResults(plan) : [];
    const lastDone =
      status === "done"
        ? plan?.steps.findLast((s) => s.status === "done" && !s.note?.startsWith(SKIPPED))
        : undefined;
    const returnValue = exit ? exit.returnValue : lastDone?.output;
    const answer = (outcome: string | undefined): RecipeRunResult => {
      const said = [failure, outcome].filter(Boolean).join("; ");
      return {
        ok: status === "done",
        planId,
        results,
        ...(returnValue !== undefined ? { returnValue } : {}),
        ...(said ? { errorMessage: `recipe-runner: ${said}` } : {}),
      };
    };
    const closed = status === "aborted" ? "plan aborted" : undefined;
    await opts._onEnd?.(answer(closed));
    return answer(
      await store.close({ sessionKey: opts.sessionKey, status }).then(
        () => closed,
        (err: unknown) => (err as Error).message,
      ),
    );
  };

  /** For a task: reports whose titles have the values of this run. The plan keeps the names, a value can be a secret. */
  const titled = (reports: PriorArtifact[]): PriorArtifact[] =>
    reports.map((p) => ({ ...p, title: substituteParameters(p.title, told) }));

  const skipNote = (dispatch: StepDispatch) => `${SKIPPED}${dispatch.whenGuard} = false)`;

  /** The row of a step as an interrupted run left it. */
  const rowBefore = (stepIndex: number) => (resuming ? existing!.steps[stepIndex] : undefined);

  /**
   * FORK 2026-12-22: how an interrupted run settled a step, or undefined when there is still something to do. A `done`
   * row alone does not tell: somebody else can mark one while the step is at work. This runner takes `progress` away when
   * it settles a step, and saves the value of a typed one then.
   */
  const settledBefore = (dispatch: StepDispatch): Settlement | undefined => {
    const { stepIndex } = dispatch;
    const row = rowBefore(stepIndex);
    if (row?.status !== "done" || row.progress !== undefined) {
      return undefined;
    }
    const skipped = row.note?.startsWith(SKIPPED) ?? false;
    // `error` is on a done row only after `onError: continue-partial`, and that settles it
    if (dispatch.outSchema && row.output === undefined && row.error === undefined && !skipped) {
      return undefined;
    }
    return dispatch.earlyExit && !skipped
      ? { stepIndex, outcome: "early-exit", returnValue: valueOf(row.output, row.note, row.error) }
      : { stepIndex, outcome: "done" };
  };

  /** What a step at a `return:` hands on: its value, or else its report. What a failed one says is no result. */
  const valueOf = (value: unknown, note?: string | null, lost?: object): unknown =>
    value !== undefined || lost ? value : (note ?? null);

  // Execute each group sequentially; within a group, fan out in parallel
  for (const groupDispatches of dispatchGroups) {
    // Resume: skip any group whose every step is already settled `done`.
    if (groupDispatches.every((d) => settledBefore(d)?.outcome === "done")) {
      continue;
    }
    // Mark all steps in this group as in_progress (plan-store enforces the
    // at-most-one invariant by demoting previous, so we accept that)
    for (const dispatch of groupDispatches) {
      // Resume: a step already settled `done` is not re-run below, so never
      // downgrade its row (later steps read only `done` rows for outputs).
      if (resuming && isStepDone(existing!, dispatch.stepIndex)) continue;
      await store.step({
        sessionKey: opts.sessionKey,
        stepIndex: dispatch.stepIndex,
        status: "in_progress",
        progress: rowBefore(dispatch.stepIndex)?.progress ?? {},
      });
    }

    // FORK 2026-05-31: surface this parallel group's live step + in-flight labels
    // so the recipe header advances as the kit walks its groups.
    {
      const groupFirst = groupDispatches[0]?.stepIndex ?? 0;
      emitRecipeState({
        step: groupFirst + 1,
        stepName: groupDispatches.map((d) => d.title).join(" ∥ "),
        inFlightLabels: groupDispatches.map((d) => d.label),
        skillId: groupDispatches[0]?.skillId,
      });
    }

    // Settle each step in the group in parallel. A step either (a) delegates to
    // another kit (composition via `uses:` — recipes calling recipes), or
    // (b) spawns a single subagent and waits for its plan row to settle.
    const settlePromises = groupDispatches.map(async (dispatch): Promise<Settlement> => {
      // Resume idempotency (Upgrade 5): a step already settled `done` is not
      // re-dispatched. Trust the durable row over re-running work.
      const before = settledBefore(dispatch);
      if (before) {
        return before;
      }
      const row = rowBefore(dispatch.stepIndex);
      const progress: StepProgress = { ...(row?.progress as StepProgress | undefined) };
      /** Save what the step has come to; `note` says in its row what it does now. */
      const keep = (more: StepProgress, note?: string) =>
        store.step({
          sessionKey: opts.sessionKey,
          stepIndex: dispatch.stepIndex,
          status: "in_progress",
          note,
          progress: Object.assign(progress, more),
        });
      // What the step gave before a stop: it goes on from here, without a new worker for that.
      let left: StepReply | undefined =
        row?.status === "done" ? { ok: true, note: row.note ?? null } : progress.reply;
      if (progress.closing) {
        // Most often it is closed already. If not, the next round of a loop would go on with it as if it was its own.
        await planStore.close(progress.closing).catch(() => {});
      }

      // FORK 2026-06 (Upgrade 1): stamp the recipe-attribution tag on THIS task
      // dispatch (one per actually-dispatched step; skipped resume steps above do
      // not stamp, so the tag count tracks real dispatches).
      if (!left) {
        emitTag("dispatch", dispatch.stepIndex);
      }

      // SS3: fire the skill-fitness loopback exactly once on a skill step's
      // terminal outcome. The resume-skip path returns its result directly (above)
      // WITHOUT calling this, so an already-`done` step is never re-recorded.
      const settleSkillOutcome = (success: boolean) => {
        if (dispatch.skillId) {
          try {
            opts.onSkillOutcome?.(dispatch.skillId, success);
          } catch {}
        }
      };

      const markError = async (note: string, err?: ClassifiedError) => {
        const classified = err ?? classifyError("execution-error", note, undefined, false);
        await store.step({
          sessionKey: opts.sessionKey,
          stepIndex: dispatch.stepIndex,
          status: "error",
          note,
          error: classified,
        });
        settleSkillOutcome(false);
        return { stepIndex: dispatch.stepIndex, outcome: "error" as const, why: note };
      };

      const isAtEnd = dispatch.earlyExit || dispatch.stepIndex === compileSteps.length - 1;
      /** Whether its note can be the report of this recipe: at the end, and when guards can leave out all steps behind it. */
      const canBeLast =
        isAtEnd || compileSteps.slice(dispatch.stepIndex + 1).every(({ when }) => when);
      /** Whether what it says at its end can end the `loop: until-dry` of the step which runs this recipe. */
      const hasLastWord = opts._untilDry !== undefined && canBeLast;
      const endsLoop = dispatch.loop ? dispatch.loop.mode === "until-dry" : hasLastWord;
      // The loop puts the values together. A step behind this one in the same recipe needs the whole value.
      const givesNew = dispatch.loop !== undefined || (isAtEnd && opts._untilDry === "new");

      /** What the rounds before this one found, in `loop: until-dry`: only who knows that can say what is new. */
      const foundBefore = (): PriorArtifact[] => {
        const found = dispatch.loop?.mode === "until-dry" && progress.loop?.last?.note;
        return found
          ? [
              {
                stepIndex: dispatch.stepIndex,
                title: `${dispatch.title}, rounds so far`,
                artifact: clipNote(found, DEFAULT_LOOP_MAX * NOTE_MAX),
                rounds: true,
              },
            ]
          : [];
      };

      /**
       * The plan of THIS run, read live. One that stays unreadable stops the run: without the values of the steps before it
       * most guards are false, and a worker that gets `{{steps.1.out}}` instead of a value would do something else.
       */
      const planNow = () =>
        readPlan(store, opts.sessionKey).catch((err: unknown) => {
          rethrowIfLost(err);
          throw new PlanUnreadError(opts.sessionKey, planId, `cannot be read (${String(err)})`);
        });

      /** What the steps before this one gave, and their typed values by step number. */
      const priorSteps = async () => {
        const plan = await planNow();
        const prior = plan ? collectPriorArtifacts(plan, dispatch.stepIndex) : [];
        const outputs = new Map<number, unknown>();
        for (const p of prior) {
          if (p.output !== undefined) {
            outputs.set(p.stepIndex + 1, p.output);
          }
        }
        return { prior, outputs };
      };

      /** Reports of this run for the task of a sub-kit, which has steps of its own. */
      const fromHere = (reports: PriorArtifact[]): PriorArtifact[] =>
        titled(reports).map((p) => Object.assign(p, { recipe: opts.kitRef }));

      /**
       * FORK 2026-12-22: what a sub-kit of this step starts with. It stands in for a worker of the step, so it gets what
       * that worker would read: the parameters of this run, the step's `in:` ports, and what the earlier steps gave.
       */
      const subKitInput = async () => {
        const { prior, outputs } = await priorSteps();
        const parameters = { ...params };
        for (const port of dispatch.inPorts ?? []) {
          const ref = `{{${port.from}}}`;
          const value = resolveStepRefs(ref, outputs);
          if (value !== ref) {
            parameters[port.name] = value;
          }
        }
        return {
          parameters,
          _priorArtifacts: [
            ...(opts._priorArtifacts ?? []),
            ...fromHere([...prior, ...foundBefore()]),
          ],
        };
      };

      /**
       * Run a recipe for this step, one level deeper. `save` puts what it came to into the row of this step before the plan
       * of the recipe is closed, so that a stop between the two neither loses that nor runs the recipe again.
       */
      const runSub = (
        sub: RecipeRunOptions,
        save: (result: RecipeRunResult, closing: StepProgress["closing"]) => Promise<unknown>,
      ) =>
        runRecipe({
          ...subRun,
          // what a filter runs answers a question about its item, and behind its last round a loop needs the whole
          _untilDry:
            !endsLoop || dispatch.filterOver || progress.loop?.ended
              ? undefined
              : givesNew
                ? "new"
                : "whole",
          _limits: within(dispatch, {}),
          ...sub,
          _depth: (opts._depth ?? 0) + 1,
          _usesChain: [...(opts._usesChain ?? [opts.kitRef]), sub.kitRef],
          _onEnd: async (result) => {
            const status = result.ok ? "done" : "aborted";
            await save(result, { sessionKey: sub.sessionKey, runId: result.planId, status });
          },
        });

      /**
       * The task of a worker of this step: what the steps before it gave (Upgrade 5 artifact→context wire) and `reports`,
       * then the step's own text with its {{steps.<n>.out.<path>}} refs filled in (SS1).
       */
      const ownTask = async (reports: PriorArtifact[] = []): Promise<string> => {
        const { prior, outputs } = await priorSteps();
        return withPriorArtifacts(resolveStepRefs(dispatch.task, outputs), [
          ...(opts._priorArtifacts ?? []),
          ...titled([...prior, ...foundBefore(), ...reports]),
        ]);
      };

      /** Start one worker for this step with `task`, and wait for its reply. The `limits` are those of the step. */
      const askWorker = async (
        task: string,
        limits: WorkerLimits = dispatch,
      ): Promise<StepReply> => {
        // SS5b: thread the step's per-spawn budget (allow-tools / max-tokens /
        // max-tool-calls) into the spawn. An absent directive leaves the field
        // undefined, so spawnStep appends no flag (unchanged behavior).
        const spawnOpts: SpawnOpts = {
          allowTools: limits.allowTools,
          maxTokens: limits.maxTokens,
          maxToolCalls: limits.maxToolCalls,
          model: dispatch.model,
          thinkingLevel: dispatch.thinkingLevel,
        };
        const start = () => (opts._spawnStep ?? spawnStep)(task, dispatch.label, spawnOpts);
        const beat = heartbeat(opts.onCheckpoint, opts.sessionKey, dispatch.stepIndex);
        let spawnResult = roomLine.waiting.length > 0 ? LATE : await start();
        if (hasNoRoom(spawnResult)) {
          emitTrail({
            kind: "waits-for-room",
            label: dispatch.label,
            message: `step ${dispatch.stepIndex + 1} starts when one of the workers at work has ended: ${spawnResult.error}`,
            sessionKey: opts.sessionKey,
            payload: { stepIndex: dispatch.stepIndex },
          });
          // The wait ends too when somebody else settles the row, or when the plan is closed or taken over.
          spawnResult = await waitForRoom(spawnResult, start, async () => {
            beat();
            const plan = await store.get(opts.sessionKey).catch(rethrowIfLost);
            const status = plan?.steps[dispatch.stepIndex]?.status;
            return status === "done" || status === "error";
          });
        }
        if (!spawnResult.ok) {
          return {
            ok: false,
            note: `spawn failed: ${spawnResult.error ?? "unknown"}`,
            error: classifyError(
              "spawn-failure",
              `spawn failed: ${spawnResult.error ?? "unknown"}`,
            ),
          };
        }
        const { runId, childSessionKey } = spawnResult;
        const { status, note } = await waitForStepDone(
          store,
          opts.sessionKey,
          dispatch.stepIndex,
          runId && childSessionKey
            ? opts.workerReply?.({ runId, childSessionKey }, STEP_LIMIT_MS)
            : undefined,
          beat,
        );
        if (status !== "done") {
          const why =
            status === "timeout"
              ? `step timed out after ${STEP_LIMIT_MS / 60_000} minutes`
              : `step ended in error${note ? `: ${note}` : ""}`;
          return {
            ok: false,
            note: why,
            error: classifyError(status === "timeout" ? "timeout" : "execution-error", why),
          };
        }
        return { ok: true, note: note ?? null };
      };

      // ONE execution of the step: run a sub-kit (composition via `uses:`) or
      // spawn a subagent and poll the plan row. Returns ok + the note the row
      // ended with, so the loop wrapper can decide whether to run again.
      const executeOnce = async (progressNote: string): Promise<StepReply> => {
        if (progressNote) {
          await keep({}, progressNote);
        }
        // SS3: an `invoke skill:` step fails CLOSED if the skill is absent or
        // deprecated (no silent fallthrough to a procedure-less spawn). The
        // procedure + output contract were already lifted into dispatch.task /
        // dispatch.outSchema at construction, so a resolved skill just falls
        // through to the normal spawn + SS1 typed-output path below.
        if (dispatch.skillId) {
          const skill = opts.skillLibrary?.read(dispatch.skillId);
          if (!skill || skill.deprecated) {
            return {
              ok: false,
              note: `invoke skill: ${dispatch.skillId} not found or deprecated`,
              error: classifyError(
                "skill-not-found",
                `invoke skill: ${dispatch.skillId} not found or deprecated`,
              ),
            };
          }
        }
        // SS2b: a `map:`/`filter:` step fans dispatch.usesKitRef out over an array
        // resolved from a prior step's typed output. This is SIBLING dispatch: the
        // worker runs once per element passing _depth UNCHANGED (the whole map step
        // costs +1 depth, applied by the parent's group dispatch — per-element runs
        // do NOT each increment depth). Width = deriveCombinatorFanOut(arrayLength)
        // (= arrayLength with no budget threaded — J16, never a frozen cap).
        // FORK 2026-12-22: a filter with a `keep:` needs no worker.
        const iterRef = dispatch.mapOver ?? dispatch.filterOver;
        if (iterRef) {
          const parsedRef = parseStepRef(iterRef);
          if (!parsedRef) {
            return {
              ok: false,
              note: `map/filter ref ${iterRef} is not a steps.<n>.out reference`,
              error: classifyError(
                "map-filter-resolution",
                `map/filter ref ${iterRef} is not a steps.<n>.out reference`,
              ),
            };
          }
          // Resolve the array + (dynamic) worker from prior outputs.
          const { outputs } = await priorSteps();
          const arr = dotGet(outputs.get(parsedRef.stepNumber), parsedRef.path);
          if (!Array.isArray(arr)) {
            return {
              ok: false,
              note: `map/filter: ${iterRef} did not resolve to an array`,
              error: classifyError(
                "map-filter-resolution",
                `map/filter: ${iterRef} did not resolve to an array`,
              ),
            };
          }
          let workerRef = dispatch.usesKitRef ?? "";
          if (isDynamicUsesRef(workerRef)) {
            const w = resolveKitRefTemplate(workerRef, outputs);
            if (!w) {
              return {
                ok: false,
                note: `map/filter worker ${workerRef} did not resolve to a kitRef`,
                error: classifyError(
                  "map-filter-resolution",
                  `map/filter worker ${workerRef} did not resolve to a kitRef`,
                ),
              };
            }
            workerRef = w;
          }
          if (workerRef && (opts._depth ?? 0) >= MAX_USES_DEPTH) {
            return {
              ok: false,
              note: `composition depth limit (${MAX_USES_DEPTH}) reached at ${workerRef}`,
              error: classifyError(
                "depth-limit",
                `composition depth limit (${MAX_USES_DEPTH}) reached at ${workerRef}`,
              ),
            };
          }
          const what = `${dispatch.mapOver ? "mapped" : "filtered"}${workerRef && ` ${workerRef}`}`;
          const { parameters } = await subKitInput(); // an element is on its own: no results of other steps
          const fanOut = deriveCombinatorFanOut({ arrayLength: arr.length });
          // FORK 2026-12-22: the row says how far the list is, so a resumed run goes on behind the last element that ended,
          // and a new try with the one that failed.
          let list: ListProgress = progress.list ?? { next: 0, collected: [], dropped: [] };
          for (let i = list.next; i < fanOut; i++) {
            const item = arr[i];
            const itemText = typeof item === "string" ? item : JSON.stringify(item);
            const { collected, dropped, said = "" } = list;
            const next = i + 1;
            const without: ListProgress = { ...list, next, dropped: [...dropped, i] };
            // filter `keep:` predicate over {{item}}/{{index}}. FORK 2026-12-22: the item is what it is, so a number
            // compares as one, and an element that the predicate cannot judge has failed.
            if (dispatch.filterOver && dispatch.keepWhen) {
              const element = { item, index: i };
              let passes: boolean;
              try {
                passes = evaluateWhen(
                  filledGuard(dispatch.keepWhen, guardValues(params, declaredParams, element)),
                  new Map(),
                );
              } catch (err) {
                if (dispatch.onError?.mode !== "continue-partial") {
                  const note = `filter element ${i}: keep: ${(err as Error).message}`;
                  return { ok: false, note, error: classifyError("guard-eval-error", note) };
                }
                list = without;
                continue;
              }
              if (!passes) {
                continue;
              }
            }
            if (!workerRef) {
              list = { ...list, next, collected: [...collected, item], news: "some" };
              continue;
            }
            /** The list with what came of this element, or undefined when its failure ends the step. */
            const after = (sub: RecipeRunResult): ListProgress | undefined => {
              if (!sub.ok) {
                return dispatch.onError?.mode === "continue-partial" ? without : undefined;
              }
              const went: ListProgress = { ...without, dropped };
              if (sub.results?.some((step) => step.lost)) {
                went.notWhole = (went.notWhole ?? 0) + 1;
              }
              if (dispatch.mapOver) {
                const report = lastReport(sub);
                const value = sub.returnValue !== undefined ? sub.returnValue : report;
                went.nested ||= isOfMap(report) && Array.isArray(value);
                if (!isLastRound(report, value)) {
                  went.news = "some";
                } else if (!hasNothing(report, value)) {
                  went.news ??= "last";
                } else if (endsLoop && givesNew) {
                  // the loop asked for what is new
                  return { ...went, said: clipNote(joined(said, moreWords(report))) };
                }
                went.collected = [...collected, value];
              } else if (sub.returnValue) {
                // predicate-kit filter: keep the ELEMENT when the worker returnValue is truthy.
                went.collected = [...collected, item];
                went.news = "some";
              }
              return went;
            };
            // SIBLING sub-run: _depth + 1 ONCE for the whole map step (runSub makes
            // the single increment; each element reuses the SAME depth, not depth+i).
            const sub = await runSub(
              {
                kitRef: workerRef,
                sessionKey: `${opts.sessionKey}::${dispatch.mapOver ? "map" : "filter"}::${dispatch.stepIndex}::${i}`,
                intent: `↳ ${dispatch.title} [${i}]`,
                parameters: { ...parameters, item: itemText, index: String(i) },
                _priorArtifacts: [
                  ...(opts._priorArtifacts ?? []).filter((p) => p.rounds),
                  ...fromHere(foundBefore()),
                ],
                _element: { item, index: i },
              },
              async (result, closing) => {
                const saved = after(result);
                if (saved) {
                  await keep({ list: saved, closing }, `${workerRef}: ${next} of ${fanOut}`);
                }
              },
            );
            const went = after(sub);
            if (!went) {
              return {
                ok: false,
                note: `map/filter element ${i} (${workerRef}) failed: ${sub.errorMessage ?? "unknown"}`,
                error: classifyError(
                  "sub-kit-failure",
                  `map/filter element ${i} (${workerRef}) failed: ${sub.errorMessage ?? "unknown"}`,
                  { stepIndex: dispatch.stepIndex, element: i },
                  true, // a retry goes on with this element, not from the first one
                ),
              };
            }
            list = progress.list = went;
          }
          const { collected, dropped, notWhole, news, nested } = list;
          const said = news && !dispatch.loop ? clipNote(list.said, WORDS_ROOM) : list.said;
          // The loop of this step puts it behind the finds. Without one it stands in front, where a long note is cut.
          const items = said && !dispatch.loop ? [said, ...collected] : collected;
          const more = [
            ...(dropped.length > 0 ? [`dropped ${dropped.length}`] : []),
            ...(notWhole ? [`${notWhole} not whole`] : []),
            // the word for the loop, as a worker gives it
            ...((endsLoop || hasLastWord) && news !== "some"
              ? [news ? "nothing else" : "nothing new"]
              : []),
          ].join(", ");
          const head = `${what} over ${arr.length} → ${collected.length}${more && ` (${more})`}`;
          if (dropped.length > 0) {
            // continue-partial: survivors aggregated, failures dropped → signal a
            // partial so the recovery driver settles this as done-partial.
            return {
              ok: false,
              note: listNote(head, items),
              value: collected,
              said,
              error: classifyError(
                "sub-kit-failure",
                `dropped ${dropped.length} failed element(s): [${dropped.join(", ")}]`,
                { stepIndex: dispatch.stepIndex, droppedElements: dropped },
              ),
            };
          }
          return { ok: true, note: listNote(head, items), value: collected, nested, said };
        }

        if (dispatch.usesKitRef) {
          // SS2b: a dynamic `uses: {{steps.N.out.path}}` template is resolved here,
          // BEFORE the depth/cycle guards, against prior steps' typed outputs. The
          // concrete owner/slug then feeds the existing _usesChain/_depth guards
          // unchanged. A resolve failure is a recorded step error (never silent).
          let resolvedKitRef = dispatch.usesKitRef;
          if (isDynamicUsesRef(dispatch.usesKitRef)) {
            const { outputs } = await priorSteps();
            const r = resolveKitRefTemplate(dispatch.usesKitRef, outputs);
            if (!r) {
              return {
                ok: false,
                note: `dynamic uses: ${dispatch.usesKitRef} did not resolve to a valid kitRef`,
                error: classifyError(
                  "map-filter-resolution",
                  `dynamic uses: ${dispatch.usesKitRef} did not resolve to a valid kitRef`,
                ),
              };
            }
            resolvedKitRef = r;
          }
          // Seed the chain with THIS kit's own ref so a self-`uses:` is caught at
          // depth 0 (review finding: an unseeded chain let a self-referencing
          // root kit re-execute once before the guard fired).
          const chain = opts._usesChain ?? [opts.kitRef];
          if ((opts._depth ?? 0) >= MAX_USES_DEPTH) {
            return {
              ok: false,
              note: `composition depth limit (${MAX_USES_DEPTH}) reached at ${resolvedKitRef}`,
              error: classifyError(
                "depth-limit",
                `composition depth limit (${MAX_USES_DEPTH}) reached at ${resolvedKitRef}`,
              ),
            };
          }
          if (chain.includes(resolvedKitRef)) {
            return {
              ok: false,
              note: `composition cycle: ${resolvedKitRef} already on stack [${chain.join(" → ")}]`,
              error: classifyError(
                "sub-kit-failure",
                `composition cycle: ${resolvedKitRef} already on stack [${chain.join(" → ")}]`,
              ),
            };
          }
          if (!progressNote) {
            await keep({}, `↳ running ${resolvedKitRef}`);
          }
          const replyOf = (sub: RecipeRunResult): StepReply => {
            if (sub.ok) {
              return composedReply("composed", resolvedKitRef, sub);
            }
            const note = `sub-kit ${resolvedKitRef} failed: ${sub.errorMessage ?? "unknown"}`;
            // like an element of a list: what broke in it can go well when it runs again
            return {
              ok: false,
              note,
              error: classifyError("sub-kit-failure", note, undefined, true),
            };
          };
          return replyOf(
            await runSub(
              {
                kitRef: resolvedKitRef,
                sessionKey: `${opts.sessionKey}::uses::${dispatch.stepIndex}`,
                intent: `↳ ${dispatch.title}`,
                ...(await subKitInput()),
              },
              (sub, closing) => keep({ reply: replyOf(sub), closing }),
            ),
          );
        }

        // Normal: spawn one subagent and poll the plan row.
        // The word on what this try is about (a retry, a round of a loop) goes into the
        // worker's task too: with the row's note alone it would start blind.
        const words = [progressNote];
        if (endsLoop) {
          const nothing = "If there is nothing new for this round, say";
          const onlyNew = givesNew ? "Give in the block only what is new. " : "";
          words.push(
            dispatch.outSchema
              ? `${onlyNew}${nothing} before the block: nothing new.`
              : `${nothing} only: nothing new.`,
          );
        }
        const last = words.filter(Boolean).join("\n");
        const task = await ownTask();
        return askWorker(last ? `${task}\n\n---\n${last}` : task);
      };

      // SS2a: a `when:` guard gates this step. Evaluate it against prior steps'
      // typed outputs (earlier-steps-only, from collectPriorArtifacts). A false
      // guard SKIPS the step as DONE — a guarded-off step is a successful no-op,
      // not a failure. A guard-eval error is a recorded step error (never silent).
      if (dispatch.whenGuard) {
        let pass: boolean;
        const live = await planNow();
        try {
          const outputsByStep = new Map<number, unknown>();
          live?.steps.slice(0, dispatch.stepIndex).forEach((row, i) => {
            if (row.status === "done") {
              outputsByStep.set(i + 1, row.output ?? null);
            }
          });
          pass = evaluateWhen(filledGuard(dispatch.whenGuard, guardValue), outputsByStep);
        } catch (err) {
          return markError(
            `when: guard evaluation failed: ${String(err)}`,
            classifyError("guard-eval-error", `when: guard evaluation failed: ${String(err)}`),
          );
        }
        if (!pass) {
          await store.step({
            sessionKey: opts.sessionKey,
            stepIndex: dispatch.stepIndex,
            status: "done",
            note: skipNote(dispatch),
            artifact: summarizeOutput(skipNote(dispatch)),
            progress: null,
          });
          settleSkillOutcome(true);
          return { stepIndex: dispatch.stepIndex, outcome: "done" };
        }
      }

      const validate = validators.get(dispatch.stepIndex);
      /** SS1: the value in a reply that fits the step's `out:` schema: what a sub-recipe gave, or what the note holds. */
      const checkReply =
        validate &&
        ((reply: StepReply): TypedValidationResult => {
          const said = validateTypedNote(reply.note, validate);
          if (reply.value === undefined) {
            return said;
          }
          const gave = validateTypedNote(json(reply.value), validate);
          return gave.ok || !said.ok ? gave : said;
        });

      /**
       * SS1: the reply of a typed step with the value its `out:` asks for, or a failure. When it has none, ask a
       * budget-derived number of times (deriveRedispatchBudget, J16: no frozen constant) for the same reply in the right
       * form, never for the work again. FORK 2026-12-22: a sub-recipe never hears what its step has to give, so before
       * that one worker of the step ends it, from the reports of the sub-recipe. A list is made by the runner, so nobody
       * is asked about its form, unless a stand-in recipe gave it or a loop needs the whole of it. What was reported before
       * a correction stays in the note, in front of it. `unlike` says why the reply has not the value yet, although a part
       * of it would fit.
       */
      const inForm = async (reply: StepReply, unlike?: string): Promise<StepReply> => {
        const schema = dispatch.outSchema;
        if (!checkReply || !schema || !reply.ok) {
          return reply;
        }
        const required = (schema as { required?: unknown }).required;
        const list = (dispatch.mapOver || dispatch.filterOver) && !reply.reports && !unlike;
        const maxRedispatch = list
          ? 0
          : deriveRedispatchBudget({
              requiredFieldCount: Array.isArray(required) ? required.length : 0,
              fitnessSuccessRate: opts.fitnessSuccessRate,
            });
        const ask = async (attempt: number, note: string, task: string): Promise<StepReply> => {
          emitTrail({
            kind: "schema-mismatch",
            label: `${opts.kitRef}:step-${dispatch.stepIndex}`,
            message: `step ${dispatch.stepIndex + 1} output failed schema, ${note}: ${checked.errorText ?? "invalid"}`,
            sessionKey: opts.sessionKey,
            payload: { stepIndex: dispatch.stepIndex, attempt, maxRedispatch },
          });
          await keep({ reply: work }, note); // the work is done, whatever comes of its form
          // Of what a stand-in did, the form is outside the limits of the step too: it can have failed on them.
          return askWorker(task, work.standsIn ? (opts._limits ?? {}) : dispatch);
        };
        let work = reply;
        let checked: TypedValidationResult = unlike
          ? { ok: false, errorText: unlike }
          : checkReply(work);
        if (!checked.ok && work.reports?.length && !work.ended && !list) {
          const { recipe } = work.reports[0];
          const gave =
            work.value === undefined
              ? ""
              : `\n\nIt returned this, which does not satisfy the schema (${checked.errorText}):\n${json(work.value)}`;
          const ended = await ask(
            0,
            `a worker ends what ${recipe} began`,
            `${await ownTask(work.reports)}\n\n---\nThe recipe ${recipe} has already run for this step: its reports are ` +
              "the last ones above. Do not do again what they say is done. Do only what this step asks for beyond that, " +
              `and give its required output.${gave}`,
          );
          if (!ended.ok) {
            return { ok: false, note: work.note, error: ended.error, done: work };
          }
          checked = checkReply(ended);
          const { stepIndex, title } = dispatch;
          work = {
            ...work,
            note: joined(work.note, ended.note),
            value: undefined,
            reports: [...work.reports, { stepIndex, title, artifact: ended.note ?? "" }],
            ended: true,
          };
        }
        for (let attempt = 1; !checked.ok && attempt <= maxRedispatch; attempt++) {
          const next = await ask(
            attempt,
            `correcting the form of the reply (attempt ${attempt}/${maxRedispatch})`,
            correctionTask(
              joined(work.note, work.value === undefined ? null : json(work.value)),
              checked.errorText,
              schema,
            ),
          );
          if (next.ok) {
            checked = checkReply(next);
            if (checked.ok) {
              return { ...work, note: joined(work.note, next.note), value: checked.value };
            }
          }
        }
        if (!checked.ok) {
          const why = `typed step output never satisfied its schema after ${maxRedispatch} re-dispatch(es): ${checked.errorText}`;
          return {
            ok: false,
            note: work.note,
            error: classifyError("schema-mismatch", why, undefined, !list),
            // a sub-recipe that came to its end does not run again: a new try asks for the rest once more
            done: work.reports && { ...work, ended: undefined },
          };
        }
        return { ...work, value: checked.value };
      };

      /**
       * SS5a: what the step's `onError:` makes of a failure: a new try, the reply of a stand-in recipe, or what is left of
       * the step. `form` puts a reply into the form of the step.
       */
      const recover = async (
        failed: StepReply,
        form: (reply: StepReply) => Promise<StepReply>,
      ): Promise<StepReply> => {
        const policy = dispatch.onError;
        const reason = (reply: StepReply) => reply.error?.message ?? reply.note ?? "failed";
        // retry is honored ONLY when the error is recoverable (a hard limit skips it).
        if (policy?.mode === "retry" && failed.error?.recoverable !== false) {
          // author N is a DOWNWARD cap; the real bound is the derived budget (J16).
          const { outputs } = await priorSteps();
          const resolvedN = resolveStepRefs(String(policy.retryCount), outputs).trim();
          const authorN = Number.parseInt(resolvedN, 10);
          const derived = deriveRecoveryRetryBudget({
            fitnessSuccessRate: opts.fitnessSuccessRate,
          });
          // a non-numeric / template-unresolved N fails CLOSED to the derived bound.
          const bound = Number.isFinite(authorN)
            ? Math.max(1, Math.min(authorN, derived))
            : derived;
          let r = failed;
          let attempt = 0;
          while (!r.ok && r.error?.recoverable !== false && attempt < bound) {
            attempt++;
            emitTrail({
              kind: "recovery-retry",
              label: `${opts.kitRef}:step-${dispatch.stepIndex}`,
              message: `step ${dispatch.stepIndex + 1} recovery retry ${attempt}/${bound}: ${reason(r)}`,
              sessionKey: opts.sessionKey,
              payload: { stepIndex: dispatch.stepIndex, attempt, bound },
            });
            progress.reply = r; // saved with the note of the new try
            r = await form(
              r.done ??
                (await executeOnce(
                  `Previous attempt failed: ${reason(r)}. Recover and complete the step.`,
                )),
            );
          }
          if (r.ok) {
            return r;
          }
          const note = `recovery exhausted after ${attempt} retr${attempt === 1 ? "y" : "ies"}: ${reason(r)}`;
          return {
            ok: false,
            note,
            error: classifyError("recovery-exhausted", note, {
              stepIndex: dispatch.stepIndex,
              attempts: attempt,
            }),
          };
        }
        // What the stand-in did or could not do is final: a run that goes on after a stop can find it.
        const stoodIn = failed.error?.kind === "fallback-failed" || failed.done?.standsIn;
        if (policy?.mode === "fallback" && !stoodIn) {
          const giveUp = (kind: ClassifiedError["kind"], note: string): StepReply => ({
            ok: false,
            note,
            error: classifyError(kind, note),
          });
          // resolve the fallback kitRef (static or {{…}}), then dispatch it via the
          // SS2b uses: kit-factory edge (its own sub-session, _depth+1, _usesChain
          // pushed so a fallback cycle is caught by the same guard).
          const { outputs } = await priorSteps();
          const fbRef = isDynamicUsesRef(policy.kitRef)
            ? resolveKitRefTemplate(policy.kitRef, outputs)
            : parseKitRefValue(policy.kitRef);
          if (!fbRef) {
            return giveUp(
              "fallback-failed",
              `onError: fallback ${policy.kitRef} is not a valid kitRef`,
            );
          }
          if ((opts._depth ?? 0) >= MAX_USES_DEPTH) {
            return giveUp(
              "depth-limit",
              `onError: fallback depth limit (${MAX_USES_DEPTH}) reached at ${fbRef}`,
            );
          }
          emitTrail({
            kind: "recovery-fallback",
            label: `${opts.kitRef}:step-${dispatch.stepIndex}`,
            message: `step ${dispatch.stepIndex + 1} falling back to ${fbRef}: ${reason(failed)}`,
            sessionKey: opts.sessionKey,
            payload: { stepIndex: dispatch.stepIndex, fallbackKit: fbRef },
          });
          const replyOf = (sub: RecipeRunResult): StepReply =>
            sub.ok
              ? { ...composedReply("recovered via fallback", fbRef, sub), standsIn: true }
              : giveUp(
                  "fallback-failed",
                  `onError: fallback ${fbRef} failed: ${sub.errorMessage ?? "unknown"}`,
                );
          await keep({ reply: failed }, `↳ fallback ${fbRef}: ${reason(failed)}`);
          const sub = await runSub(
            {
              kitRef: fbRef,
              sessionKey: `${opts.sessionKey}::fallback::${dispatch.stepIndex}`,
              intent: `↳ fallback ${dispatch.title}`,
              _limits: opts._limits, // those of the step can be what it failed on
              ...(await subKitInput()),
            },
            (result, closing) => keep({ reply: replyOf(result), closing }),
          );
          return form(replyOf(sub));
        }
        if (policy?.mode === "continue-partial") {
          // In a map/filter step the value is the survivor array (a failed element
          // was already dropped upstream).
          const lost =
            failed.error ??
            classifyError("execution-error", failed.note ?? "partial completion", undefined, false);
          return { ...failed, ok: true, lost };
        }
        return failed;
      };

      /** Save what a step gave, and settle it. A loop has a note of its own for the row, and may have lost a round. */
      const settleDone = async (
        r: StepReply,
        { note, lost }: Pick<StepReply, "note" | "lost"> = r,
      ): Promise<Settlement> => {
        const { stepIndex, earlyExit } = dispatch;
        const { value } = r;
        // A ≤500-char digest for display and carry-forward (Upgrade 5); the full note stays in step.note, and the full
        // value (SS1) in `output`. Direct store.step() path (not the RPC), so the wire schema gates none of them.
        const artifact =
          summarizeOutput(clipNote(note)) ||
          (value === undefined ? "" : summarizeOutput(JSON.stringify(value)));
        // The value of the recipe is saved too: the note of the row can be cut, and that of a loop says more than this.
        const returnValue = earlyExit ? valueOf(value, r.note, r.lost) : undefined;
        const output = value !== undefined ? value : returnValue;
        await store.step({
          sessionKey: opts.sessionKey,
          stepIndex,
          status: "done",
          note: note ?? undefined,
          artifact: artifact || undefined,
          ...(output !== undefined ? { output, outputKind: "json" } : {}),
          ...(lost ? { error: lost } : {}),
          progress: null,
        });
        settleSkillOutcome(!lost);
        return earlyExit
          ? { stepIndex, outcome: "early-exit", returnValue, lost }
          : { stepIndex, outcome: "done", lost };
      };
      const fail = (r: StepReply) =>
        markError(r.error?.message ?? r.note ?? "step failed", r.error);

      // ── No loop: single execution ──
      if (!dispatch.loop) {
        let r = await inForm(left ?? (await executeOnce("")));
        // SS5a: catchable recovery. A failed step with an `onError:` policy is not
        // an automatic abort.
        if (!r.ok) {
          r = await recover(r, (reply) => inForm(reply));
        }
        return r.ok ? settleDone(r) : fail(r);
      }

      // ── Loop: repeat until the condition or the hard cap (recipe loops) ──
      const loop = dispatch.loop;
      // SS5b: the OVERSEER supervision loop (`loop: until OVERSEER_DONE`) does NOT
      // run a frozen loop.max — its per-iteration ceiling is DERIVED from the live
      // situation (J16 design-principle #19: a frozen number is at most a safety
      // CEILING, never the working value). EVERY OTHER loop keeps its author-set
      // loop.max unchanged. loop.max stays the structural downward cap (already
      // clamped to HARD_LOOP_MAX=25 by parseLoopDirective), so the derived working
      // bound min(loop.max, derived) is always in [1, HARD_LOOP_MAX].
      const isOverseerLoop =
        loop.mode === "until-marker" && (loop.marker ?? "").toUpperCase() === "OVERSEER_DONE";
      // `bound` is the working ceiling for the current pass: non-overseer loops always use
      // loop.max, as the recipe has it now; the overseer loop re-derives this each pass from live signals.
      const at: LoopProgress = (progress.loop ??= { rounds: 0 });
      const bound = () => Math.min(loop.max, at.bound ?? loop.max);
      while (!at.ended && (left || at.rounds < bound())) {
        let r = left ?? (await executeOnce(`loop ${at.rounds + 1}/${bound()} · ${loop.mode}`));
        left = undefined;
        if (!r.ok) {
          r = await recover(r, async (reply) => reply); // the form counts at the end of the loop
        }
        if (!r.ok) {
          return markError(`loop aborted at iter ${at.rounds + 1}: ${r.note ?? "failed"}`, r.error);
        }
        // The round is over. What it gave is saved with the note of the next one, or with the end of the step.
        at.rounds++;
        Object.assign(progress, { reply: undefined, list: undefined, closing: undefined });
        at.stoodIn ||= r.standsIn;
        if (r.lost) {
          at.lost = r.lost;
          if (r.value === undefined) {
            continue; // nothing came of this round
          }
        }
        const lastNote = at.last?.note;
        const checked = checkReply?.(r);
        if (loop.mode === "until-dry") {
          const { last } = at;
          const value = checked?.ok
            ? checked.value
            : (r.value ?? (checked && extractTypedOutput(r.note)));
          const nothing = hasNothing(r.note, value);
          const ends = !r.lost && isLastRound(r.note, value);
          if (value === undefined || value === null) {
            at.lacks ||= !nothing; // a find is only in the report
          } else if (!last) {
            at.value = value;
          } else if (!nothing) {
            // "No more faults" is not the word that the worker was told to say: is what comes with it one more find or none?
            at.unsure = ends && !isDeepStrictEqual(besideLists(value), besideLists(at.value));
            at.value = together(at.value, value);
          }
          if (checkReply?.({ ok: true, note: null, value: at.value }).ok) {
            at.fit = { value: at.value };
          }
          at.last =
            last && nothing
              ? { ...last, said: joined(last.said, r.said, moreWords(r.note)) }
              : { ...r, said: joined(last?.said, r.said), note: joined(last?.note, r.note) };
          if (ends) {
            break;
          }
          continue;
        }
        at.last = r;
        if (checked?.ok) {
          at.fit = { value: checked.value };
        }
        const marker = loop.marker?.toLowerCase();
        // Every item of a list has to say it, anywhere in its value. When that is a list of a `map:` too, every item in there
        // has to. One that was lost could have said something else.
        const says = (said: string) => !!marker && said.toLowerCase().includes(marker);
        if (marker && !r.lost && placesOfWord(r).every(says)) {
          break;
        }
        if (isOverseerLoop) {
          // A non-done verdict is a NUDGE: keep going. Surface the nudge text via
          // the best-effort onKeepGoing sink (fire-and-forget — a broken sink must
          // never throw into the run; mirrors emitTrail/emitTag).
          try {
            opts.onKeepGoing?.(opts.sessionKey, r.note ?? "");
          } catch {
            // keep-going observability must never break the run
          }
          // gap trend (a simple converging heuristic): the latest verdict/note is
          // shorter than the prior one → the gap-to-done is shrinking, earn one
          // more supervision pass.
          const gapShrinking =
            typeof lastNote === "string" && (r.note ?? "").length < lastNote.length;
          // Re-derive the working ceiling for the NEXT pass. min(loop.max, derived)
          // keeps the author's downward cap; the derived value is the
          // situation-responsive WORKING bound (>=1, never > loop.max <= 25).
          at.bound = Math.min(
            loop.max,
            deriveOverseerLoopBudget({
              priorIterations: at.rounds,
              fitnessSuccessRate: opts.fitnessSuccessRate,
              gapShrinking,
            }),
          );
          // Pressure signal: emit as iter approaches the ceiling so the caller can
          // see the overseer is about to fall through to a GRACEFUL partial
          // settlement (design-principle #19 graceful-degrade — never a hard abort).
          emitTrail({
            kind: "overseer-pressure",
            label: `${opts.kitRef}:step-${dispatch.stepIndex}`,
            message:
              at.rounds >= bound()
                ? `overseer loop at ${at.rounds}/${bound()} — at the derived ceiling; will settle a partial if the next verdict is still a nudge`
                : `overseer loop at ${at.rounds}/${bound()} — supervising`,
            sessionKey: opts.sessionKey,
            payload: {
              stepIndex: dispatch.stepIndex,
              iter: at.rounds,
              workingBound: bound(),
              loopMax: loop.max,
            },
          });
        }
        // count mode: keep going until loop.max iterations.
      }
      at.ended = true;
      let end: StepReply = at.last ?? { ok: true, note: at.lost?.message ?? null, lost: at.lost };
      if (loop.mode === "until-dry" && at.last) {
        const note = noteOfRounds(at.last, canBeLast && (opts._depth ?? 0) > 0);
        Object.assign(at.last, { value: at.value, note, said: undefined });
        at.lacks ||= !isDeepStrictEqual(at.fit?.value, at.value); // all of it together does not fit
      }
      if (at.fit && !at.lacks && !at.unsure) {
        end = { ...end, value: at.fit.value };
      } else if (at.last) {
        const { last } = at;
        const parts =
          loop.mode === "until-dry" && at.rounds > 1
            ? "each round reported what it found, and what is needed is one value with all of it"
            : undefined;
        /** The one value for the whole loop. In `until-dry` a new try only asks for it again: a round would give its own. */
        const whole = async (reply: StepReply): Promise<StepReply> => {
          const isOther = reply.standsIn && !at.stoodIn; // the stand-in did not do a round, but all of it
          const r = await inForm(reply, isOther ? undefined : parts);
          if (r.ok || loop.mode !== "until-dry") {
            return r;
          }
          if (at.fit && !at.lacks) {
            return { ...last, value: at.fit.value }; // nobody says that the last round has none
          }
          const done = r.done ?? last;
          return {
            ...r,
            value: at.fit?.value,
            done: { ...done, standsIn: done.standsIn || at.stoodIn },
          };
        };
        end = await whole(left ?? last);
        if (!end.ok) {
          end = await recover(end, whole);
        }
      }
      return end.ok
        ? settleDone(end, {
            note: `looped ${at.rounds}× (${loop.mode})${loop.mode === "until-dry" ? "" : "; last"}: ${end.note ?? ""}`,
            lost: end.lost ?? at.lost,
          })
        : fail(end);
    });

    const settlements = await Promise.all(settlePromises).catch(async (err: unknown) => {
      if (err instanceof PlanUnreadError) {
        // The plan stays open for a resume. What the steps beside this one still do has to be in it by then.
        await Promise.allSettled(settlePromises);
      }
      throw err;
    });

    // SS5a: a step that is not whole — a survivable failure caught by
    // `onError: continue-partial`. It does NOT abort: emit a partial-completion
    // trail event for each and CONTINUE (the step is already persisted as a
    // `done` row carrying its PlanStep.error).
    for (const s of settlements) {
      if (s.lost) {
        emitTrail({
          kind: "partial-completion",
          label: `${opts.kitRef}:step-${s.stepIndex}`,
          message: `step ${s.stepIndex + 1} completed partially (caught by onError: continue-partial)`,
          sessionKey: opts.sessionKey,
          payload: { stepIndex: s.stepIndex, error: s.lost },
        });
      }
    }

    // SS2a: a `return:`/`done:` early-exit closes the plan as DONE, carrying the
    // exiting step's value — it is NOT a failure. Check before the error path.
    const exit = settlements.find((s) => s.outcome === "early-exit");
    if (exit) {
      return endRun("done", { exit });
    }

    // If any step in this group errored, abort the whole plan
    const failed = settlements.filter((s) => s.outcome === "error");
    if (failed.length > 0) {
      const named = failed.map(
        (s) => `step ${s.stepIndex + 1} (${kit.steps[s.stepIndex].title}) failed: ${s.why}`,
      );
      return endRun("aborted", { failure: named.join("; ") });
    }
  }

  // All groups complete — close the plan as done.
  return endRun("done");
}
