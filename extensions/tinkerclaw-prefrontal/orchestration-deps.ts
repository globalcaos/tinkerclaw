import { isPayPerTokenModel } from "openclaw/plugin-sdk/fork-thalamus";
/**
 * SS0 / capability-parity A1 (2026-06-04): PRODUCTION deps for the native
 * orchestration runtime.
 *
 * createOrchestrationRuntime() takes an injected `spawn`. In tests that's a mock;
 * in production it must drive a real subagent. This factory builds the production
 * `spawn` by MIRRORING the proven `spawnText` sequence in
 * `src/fork/reasoning-runtime.ts` (the same fork.subagents.spawn → agent.wait →
 * chat.history path the round-table + overseer already use — no new transport,
 * shares the tinker-bridge billing harness + fan-out budget).
 *
 * Live-verify (2026-06-04): the no-spawn orchestrate path was confirmed live; the
 * agent()-spawn path initially failed with `missing scope: operator.admin` — the
 * loopback `callGateway` was requesting least-privilege `[]` scopes, but
 * fork.subagents.spawn is admin-only. Fixed by pinning `scopes:["operator.admin"]`
 * on the loopback calls (see ADMIN_SCOPES below). reasoning-runtime.ts /
 * overseer-runtime.ts / curiosity-interestingness.ts carry the SAME latent bug
 * (bare callGateway spawn with no scopes) — they just haven't been exercised yet.
 */
import type { callGateway } from "openclaw/plugin-sdk/testing";
import { createOrchestrationRuntime, type AgentOpts } from "./orchestration-runtime.js";
import { classifyError } from "./recipe-types.js";

/** Minimal structural type for the gateway-call function (matches src/gateway/call.js). */
export type CallGateway = <T>(args: {
  method: string;
  params?: unknown;
  timeoutMs?: number;
  /**
   * Operator scopes the loopback should request at its connect handshake. A
   * loopback `callGateway` opens a FRESH connection that negotiates its own
   * scopes — the outer caller's scope does NOT propagate. fork.subagents.spawn
   * is admin-only (unclassified → default-deny → ADMIN_SCOPE), so the spawn
   * loopback must request operator.admin explicitly (mirrors how
   * scripts/openclaw-spawn-subagent.mjs authorizes its spawn).
   */
  scopes?: Scopes;
}) => Promise<T>;

type Scopes = Parameters<typeof callGateway>[0]["scopes"];
const ADMIN_SCOPES: Scopes = ["operator.admin"];

/**
 * Default leaf model for orchestration fan-out (used when a unit omits {model}).
 * MUST be a `claude-code/*` model so every spawned unit is a subscription-billed
 * tinker-sp-* worker — the entire reason workflows route through the gateway instead of
 * native forked `claude` processes (which trip Anthropic's overage classifier and
 * bill metered). Default = sonnet: a sensible, cheaper middle. Dynamic workflows are
 * a STANDING capability (not a max-effort tier), so the default should not be the
 * priciest model — a script picks `claude-code/claude-haiku-5-5` per-unit for cheap
 * parallel scanning (separate budget) and `claude-code/claude-fable-5-2` (the flagship)
 * for hard reasoning or to break out of a going-in-circles fix loop, via agent({model})
 * (coerced to claude-code/* — see coerceClaudeCodeModel).
 */
const DEFAULT_LEAF_MODEL = "claude-code/claude-sonnet-5-5";

/**
 * BILLING GUARD: force a flat-seat leaf model. A claude-code/* or openai-codex/* request is
 * honoured; ANY other value (or none) falls back to DEFAULT_LEAF_MODEL. This makes
 * subscription billing a STRUCTURAL property of the fan-out rather than a lucky
 * default — a stray metered/raw model id can never reach fork.subagents.spawn from
 * here, so a leaf can't silently spill onto the €/token API.
 */
// FORK 2026-12-08 18:27 (GPT first): the ChatGPT seat (`openai-codex/*`, Pro 500) is flat-fee like the Claude seat,
// so a leaf Thalamus moves to Sol or Terra passes too. Every other provider (Kimi, DeepInfra, OpenRouter, Google API)
// is still pay-per-token and still falls back to the default leaf.
// OFFLOAD v2 (2026-12-08): `codex/*` is that same ChatGPT seat run by the codex app-server unit (src/shared/gpt-runtime.ts),
// which is how a Thalamus GPT leaf comes back on the default OPENCLAW_GPT_RUNTIME=codex.
const FLAT_SEAT_PREFIXES = ["claude-code/", "openai-codex/", "codex/"] as const;
function coerceClaudeCodeModel(requested: string | undefined): string {
  return typeof requested === "string" && FLAT_SEAT_PREFIXES.some((p) => requested.startsWith(p))
    ? requested
    : DEFAULT_LEAF_MODEL;
}

/** Must equal `LEAF_RESOLVER_SLOT` in `src/infra/thalamus-call-router.ts`; a core test compares them. */
export const THALAMUS_LEAF_RESOLVER_SLOT = "openclaw.thalamus.leafModelResolver";

/**
 * The registered resolver's pick for one `model: "auto"` unit, or undefined. Read by `Symbol.for` key with no import,
 * so nothing here depends on the Thalamus plugin existing. A throw or a malformed answer counts as no answer.
 */
function resolveAutoLeaf(
  prompt: string,
  opts: AgentOpts | undefined,
  site: "orchestrate-auto" | "orchestrate-default",
): { model: string; thinking?: string } | undefined {
  const slot = (globalThis as Record<symbol, unknown>)[Symbol.for(THALAMUS_LEAF_RESOLVER_SLOT)];
  const resolve = (slot as { resolve?: (r: unknown) => unknown } | undefined)?.resolve;
  if (typeof resolve !== "function") {
    return undefined;
  }
  try {
    const out = resolve.call(slot, {
      prompt,
      label: opts?.label,
      reads: opts?.reads,
      writes: opts?.writes,
      thinking: opts?.thinking,
      site,
      role: "slave",
    }) as { model?: unknown; thinking?: unknown } | undefined;
    if (!out || typeof out.model !== "string" || out.model.trim() === "") {
      return undefined;
    }
    return {
      model: out.model,
      ...(typeof out.thinking === "string" && out.thinking ? { thinking: out.thinking } : {}),
    };
  } catch {
    return undefined;
  }
}

interface HistoryMessage {
  role?: string;
  content?: unknown;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
}

/**
 * The error text when the child's last assistant message is a provider error rather than an
 * answer (stopReason "error", or the "<synthetic>" model the runtime uses for error stand-ins,
 * e.g. "You've hit your weekly limit"); "" otherwise. agent.wait reports such a run as ok.
 * (2026-10-09: 11 fan-out units died this way and were read as finished.)
 */
export function lastAssistantError(messages: unknown): string {
  const arr = Array.isArray(messages) ? (messages as HistoryMessage[]) : [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = arr[i];
    if (m?.role !== "assistant") {
      continue;
    }
    // The tinker bridge ends a refused turn as an ordinary message with an error envelope at its end. (2026-12-21)
    const envelope = /__ERR_ENV__:\{.*\}\s*$/s.test(extractLastAssistantText([m]));
    if (m.stopReason !== "error" && m.model !== "<synthetic>" && !envelope) {
      return "";
    }
    return (m.errorMessage || extractLastAssistantText([m]) || "provider error").trim();
  }
  return "";
}

/**
 * Extract the last assistant message's text from a chat.history `messages` array.
 * Handles both string content and the array-of-blocks (`{text}`) shape. Pure +
 * testable — the load-bearing parse of the spawn result. Returns "" if none.
 */
export function extractLastAssistantText(messages: unknown): string {
  const arr = Array.isArray(messages) ? (messages as HistoryMessage[]) : [];
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i]?.role !== "assistant") {
      continue;
    }
    const c = arr[i].content;
    const text =
      typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c
              .map((b) =>
                typeof (b as { text?: unknown })?.text === "string"
                  ? (b as { text: string }).text
                  : "",
              )
              .join("")
          : "";
    if (text.trim()) {
      return text.trim();
    }
    break; // last assistant msg had no text — stop (mirrors reasoning-runtime.ts)
  }
  return "";
}

export interface ProductionRuntimeOpts {
  /** The gateway-call function (src/gateway/call.js `callGateway`). Injected for testability. */
  callGateway: CallGateway;
  /** Parent session key for spawned agents. Default "agent:main:main". */
  parentSessionKey?: string;
  /**
   * FORK 2026-11-25: the chat each spawned unit is SHOWN under as a live row (display only; the
   * result still goes to parentSessionKey). Forwarded to fork.subagents.spawn as chatSessionKey.
   */
  chatSessionKey?: string;
  /** Per-agent wall-clock budget. Default 60s. */
  runTimeoutSeconds?: number;
  /** Phase sink (wire to fork.prefrontal.setRecipe at the call site for the panel). */
  onPhase?: (title: string) => void;
  /**
   * Most units in flight at once: min(subagents.maxConcurrent, maxChildrenPerAgent) from the gateway
   * config. Without it the runtime caps at min(16, cores-2), which can exceed both. (2026-10-09)
   */
  maxInFlight?: number;
  /** Pause before re-trying a spawn refused for max active children. Default 15 s; tests pass 1. */
  spawnRetryDelayMs?: number;
  /**
   * Default leaf model for spawned units. COERCED to claude-code/* (see
   * coerceClaudeCodeModel) so billing safety holds regardless of value. Default
   * DEFAULT_LEAF_MODEL. Per-unit override via agent({model}).
   */
  leafModel?: string;
  /**
   * SS5b: remaining per-run token allowance threaded down to a spawn. STRUCTURALLY
   * DERIVED BUT INERT until agent.wait carries the reason — the budget arm in
   * spawnTextVia keys off the wait response's `status:'exhausted'` /
   * `stopReason:'budget-exhausted'`, not this number; this field is the declared
   * threading point for when that signal lands (mirrors recovery-budget.ts's
   * "structurally-derived-but-inert until wired" gap).
   */
  remainingTokenBudget?: number;
}

/**
 * Spawn a one-shot subagent with `task`, wait for it, and return its final
 * assistant text. Mirrors `spawnText` in src/fork/reasoning-runtime.ts.
 */
export async function spawnTextVia(
  callGateway: CallGateway,
  task: string,
  label: string,
  parentSessionKey: string,
  runTimeoutSeconds: number,
  model?: string,
  thinking?: string,
  spawnRetryDelayMs = 15_000,
  chatSessionKey?: string,
  routedModel?: "orchestrate-auto" | "orchestrate-default",
): Promise<string> {
  // Pin a claude-code/* model on EVERY spawn here (the billing guard is centralized
  // so no caller can bypass it). Omitted/non-claude-code → DEFAULT_LEAF_MODEL.
  if (model) {
    const slash = model.indexOf("/");
    const provider = slash < 0 ? undefined : model.slice(0, slash);
    if (
      isPayPerTokenModel(provider, slash < 0 ? model : model.slice(slash + 1)) ||
      /^(qwen|openrouter:auto)$/i.test(model.trim())
    ) {
      throw new Error(`refused: ${model} is pay-per-token; automated fan-out is flat-fee only`);
    }
  }
  const leafModel = coerceClaudeCodeModel(model);
  // A requester with agents.defaults.subagents.maxChildrenPerAgent active children gets its next spawn
  // REFUSED, not queued (src/agents/subagent-spawn.ts). A sibling unit or another fan-out on the same
  // parent frees a slot within minutes, so wait for one inside the unit's own budget instead of failing
  // the unit. Any other spawn error still throws at once, and so does a wait that would outlast the budget:
  // nobody waits for a child that starts after it. (2026-10-09)
  type SpawnAck = { ok?: boolean; childSessionKey?: string; runId?: string; note?: string };
  const spawnDeadline = Date.now() + runTimeoutSeconds * 1000;
  let spawned: SpawnAck | undefined;
  for (;;) {
    try {
      spawned = await callGateway<SpawnAck>({
        method: "fork.subagents.spawn",
        params: {
          task,
          label,
          model: leafModel,
          ...(routedModel ? { routedModel } : {}),
          thinking,
          parentSessionKey,
          ...(chatSessionKey ? { chatSessionKey } : {}),
          runTimeoutSeconds,
          expectsCompletionMessage: false,
        },
        timeoutMs: (runTimeoutSeconds + 10) * 1000,
        scopes: ADMIN_SCOPES, // fork.subagents.spawn is admin-only; the loopback must request it
      });
      break;
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      const nextTry = Date.now() + spawnRetryDelayMs;
      if (!/max active children/i.test(message) || nextTry >= spawnDeadline) {
        throw err;
      }
      await pause(spawnRetryDelayMs);
    }
  }
  const spawn = spawned;
  if (!spawn?.ok || !spawn.childSessionKey || !spawn.runId) {
    throw new Error(`orchestration spawn failed: ${spawn?.note ?? "no childSessionKey/runId"}`);
  }
  const { childSessionKey, runId } = spawn;
  const wait = await waitForRun(callGateway, runId, runTimeoutSeconds * 1000);
  // A timeout must NOT silently return '' — chaining that empty string into a
  // downstream agent(prev) call would spawn a taskless orphan subagent. Throw so
  // parallel/pipeline null-isolation drops this leg to null instead of poisoning
  // the next stage with an empty task.
  if (wait?.status === "timeout") {
    throw new Error(`orchestration run timed out after ${runTimeoutSeconds}s`);
  }
  return replyOfEndedRun(callGateway, childSessionKey, wait);
}

interface RunWait {
  status?: "ok" | "timeout" | "error" | "exhausted";
  error?: string;
  stopReason?: string;
  endedAt?: number;
  yielded?: boolean;
}

/** Ask the gateway how a run ended; the answer comes when it has ended, or after `timeoutMs` with status "timeout". */
function waitForRun(callGateway: CallGateway, runId: string, timeoutMs: number) {
  return callGateway<RunWait | undefined>({
    method: "agent.wait",
    params: { runId, timeoutMs },
    timeoutMs: timeoutMs + 5_000,
    scopes: ADMIN_SCOPES,
  });
}

/**
 * FORK 2026-12-22: the final text of a child that was spawned before; throws when it failed, left none, or needs longer
 * than `timeoutMs`. A broken connection says nothing about the child, so the wait goes on after one. A child that yielded
 * waits for agents of its own, and its text up to then is no result.
 */
export async function waitForReply(
  callGateway: CallGateway,
  child: { runId: string; childSessionKey: string },
  timeoutMs: number,
  pauseMs = 2_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lost = "";
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(`no answer within ${Math.round(timeoutMs / 60_000)} minutes${lost}`);
    }
    const wait = await waitForRun(callGateway, child.runId, left).catch((err: unknown) => {
      lost = `; the last look at the run failed: ${(err as Error).message}`;
      return undefined;
    });
    if (wait?.status === "timeout" && wait.endedAt !== undefined) {
      throw new Error(CUT_OFF);
    }
    if (wait && wait.status !== "timeout" && !wait.yielded) {
      return replyOfEndedRun(callGateway, child.childSessionKey, wait, TRANSCRIPT_LAG_MS, pauseMs);
    }
    await pause(pauseMs);
  }
}

const CUT_OFF = "the run was cut off before its end";

/** The end of a run can be known before its last message is in the chat's history. */
const TRANSCRIPT_LAG_MS = 10_000;

const LOOKS = 5;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The final assistant text of a child whose run has ended; throws when the run failed or left none. It looks again for
 * `lagMs` while there is no text yet, and up to LOOKS times when the look itself fails: the work is done, and a failed
 * look must not throw it away. A run that a limit or a person cut off ends as "ok" too: only its last message says so.
 */
async function replyOfEndedRun(
  callGateway: CallGateway,
  childSessionKey: string,
  wait: RunWait | undefined,
  lagMs = 0,
  pauseMs = 2_000,
): Promise<string> {
  if (wait?.status === "error") {
    throw new Error(`orchestration run errored: ${wait.error ?? "?"}`);
  }
  // SS5b budget arm: a subagent that exhausted its token/dispatch budget must
  // surface as a CLASSIFIED 'budget-exceeded' (a hard, non-recoverable limit —
  // retry has zero expected value), so parallel/pipeline null-isolation drops the
  // leg rather than poisoning the next stage. STRUCTURALLY DERIVED BUT INERT until
  // agent.wait carries the reason: the gateway does not yet emit
  // status:'exhausted' / stopReason:'budget-exhausted', so this arm never fires in
  // production today — it is wired ahead of that signal (mirrors recovery-budget.ts).
  if (wait && (wait.status === "exhausted" || wait.stopReason === "budget-exhausted")) {
    throw classifyError("budget-exceeded", "subagent exhausted its budget");
  }
  const lookUntil = Date.now() + lagMs;
  for (let failed = 0; ; ) {
    let hist: { messages?: unknown } | undefined;
    try {
      hist = await callGateway<{ messages?: unknown }>({
        method: "chat.history",
        params: { sessionKey: childSessionKey, limit: 30 },
        timeoutMs: 10_000,
        scopes: ADMIN_SCOPES,
      });
    } catch (err) {
      if (++failed === LOOKS) {
        throw err;
      }
      await pause(pauseMs);
      continue;
    }
    const providerError = lastAssistantError(hist?.messages);
    if (providerError) {
      throw new Error(
        `orchestration run ended in a provider error, not an answer: ${providerError.slice(0, 200)}`,
      );
    }
    const messages = Array.isArray(hist?.messages) ? (hist.messages as HistoryMessage[]) : [];
    const stopReason = messages.findLast((m) => m?.role === "assistant")?.stopReason;
    if (stopReason === "aborted") {
      throw new Error(CUT_OFF);
    }
    // What stands beside a tool call is a remark on the way; the answer comes after the tool's result.
    const answer = stopReason === "toolUse" ? "" : extractLastAssistantText(messages);
    if (answer) {
      return answer;
    }
    if (Date.now() >= lookUntil) {
      // The same as a timeout: an empty text must not reach the next stage as a finished unit.
      throw new Error(
        "orchestration run ended without an answer: its last message is no final text",
      );
    }
    await pause(500);
  }
}

/**
 * Build a native orchestration runtime wired to the real gateway. The runtime's
 * `agent/parallel/pipeline/phase` (+ typed-schema self-correction) then run over
 * real subagents. See the RESTART-UNVERIFIED caveat at the top of this file.
 */
export function createProductionOrchestrationRuntime(opts: ProductionRuntimeOpts) {
  const parentSessionKey = opts.parentSessionKey ?? "agent:main:main";
  // 60s starved real fan-out units: a leaf doing actual work (not a one-word reply)
  // routinely needs minutes, and the 60s default silently timed them out mid-task
  // (confirmed in the first orchestrate smoke). 300s is the per-unit wall-clock
  // budget; a unit that still overruns fails cleanly (parallel/pipeline
  // null-isolation drops the leg). Callers may lower it via runTimeoutSeconds.
  const runTimeoutSeconds = opts.runTimeoutSeconds ?? 300;
  const defaultLeafModel = opts.leafModel;
  const spawn = async (prompt: string, agentOpts?: AgentOpts): Promise<{ finalText: string }> => {
    const label = agentOpts?.label ?? "orchestration-agent";
    // Carry explicit and routed choices intact to spawnTextVia, which checks billing before coercion.
    // FORK 2026-09-30 (THALAMUS v4 E3): `model: "auto"` asks the registered resolver for this unit's model. With none
    // registered, or one that offers nothing usable, "auto" is exactly an omitted model: the default leaf model. The
    // billing guard still has the last word on whatever comes back.
    // FORK 2026-10-03: a unit with no model is Thalamus's too when it owns the `orchestrate-default` site (Thalamus
    // owns all those model choices while it is working), unless the caller configured its own
    // default leaf model. The resolver decides by site whether to act; an empty answer keeps the default leaf model.
    const auto = agentOpts?.model === "auto";
    const omitted = !agentOpts?.model && !opts.leafModel;
    const choice = auto
      ? resolveAutoLeaf(prompt, agentOpts, "orchestrate-auto")
      : omitted
        ? resolveAutoLeaf(prompt, agentOpts, "orchestrate-default")
        : undefined;
    const resolver = (globalThis as Record<symbol, unknown>)[
      Symbol.for(THALAMUS_LEAF_RESOLVER_SLOT)
    ] as { owns?: (site: string) => boolean } | undefined;
    if (
      !choice &&
      (auto || omitted) &&
      resolver?.owns?.(auto ? "orchestrate-auto" : "orchestrate-default")
    ) {
      throw new Error("No eligible subscription model for this orchestration leaf.");
    }
    const model = choice
      ? choice.model
      : agentOpts?.model && !auto
        ? agentOpts.model
        : defaultLeafModel;
    // Per-unit effort override, or the resolver's when the script gave none, or undefined to inherit.
    const thinking = agentOpts?.thinking ?? choice?.thinking;
    const finalText = await spawnTextVia(
      opts.callGateway,
      prompt,
      label,
      parentSessionKey,
      runTimeoutSeconds,
      model,
      thinking,
      opts.spawnRetryDelayMs,
      opts.chatSessionKey,
      choice ? (auto ? "orchestrate-auto" : "orchestrate-default") : undefined,
    );
    return { finalText };
  };
  return createOrchestrationRuntime({
    spawn,
    onPhase: opts.onPhase,
    maxInFlight: opts.maxInFlight,
  });
}
