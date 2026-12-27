import { formatThinkingLevels } from "../auto-reply/thinking.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { modelChoiceOwned, pickOwnedModel } from "../infra/thalamus-call-router.js";
import { noteClaudeDispatch, reserveBlocks } from "../infra/thalamus-reserve.js";
import { pickByShare } from "../infra/thalamus-share-pick.js";
import { isReadOnlyToolSet } from "../shared/thalamus-advisor.js";
import {
  codeRuleOn,
  codeWaitText,
  isCodeGradeKey,
  isCodeWork,
  isOpusKey,
  quotaShareOn,
  codeKeys,
} from "../shared/thalamus-code-rule.js";
import {
  resolveSubagentConfiguredModelSelection,
  resolveSubagentSpawnModelSelection,
} from "./model-selection.js";
import { resolveSubagentThinkingOverride } from "./subagent-spawn-thinking.js";

export function splitModelRef(ref?: string) {
  if (!ref) {
    return { provider: undefined, model: undefined };
  }
  const trimmed = ref.trim();
  if (!trimmed) {
    return { provider: undefined, model: undefined };
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const provider = trimmed.slice(0, slash);
    const model = trimmed.slice(slash + 1);
    return { provider, model };
  }
  const provider = undefined;
  const model = trimmed;
  if (model) {
    return { provider, model };
  }
  return { provider: undefined, model: trimmed };
}

export function resolveConfiguredSubagentRunTimeoutSeconds(params: {
  cfg: OpenClawConfig;
  runTimeoutSeconds?: number;
}) {
  const cfgSubagentTimeout =
    typeof params.cfg?.agents?.defaults?.subagents?.runTimeoutSeconds === "number" &&
    Number.isFinite(params.cfg.agents.defaults.subagents.runTimeoutSeconds)
      ? Math.max(0, Math.floor(params.cfg.agents.defaults.subagents.runTimeoutSeconds))
      : 0;
  return typeof params.runTimeoutSeconds === "number" && Number.isFinite(params.runTimeoutSeconds)
    ? Math.max(0, Math.floor(params.runTimeoutSeconds))
    : cfgSubagentTimeout;
}

export function resolveSubagentModelAndThinkingPlan(params: {
  cfg: OpenClawConfig;
  targetAgentId: string;
  targetAgentConfig?: unknown;
  modelOverride?: string;
  thinkingOverrideRaw?: string;
  /** The child's task and label: what Thalamus prices when it owns a spawn that names no model. */
  task?: string;
  role?: "worker" | "slave";
  /** Internal orchestration routes are not owner pins. */
  routedModel?: "orchestrate-auto" | "orchestrate-default";
  label?: string;
  /** The child's tool allow-list: read tools only marks an advisor (thalamus-advisor.ts). */
  allowTools?: readonly string[];
}) {
  // FORK 2026-10-03: while Thalamus is working, it owns all those model choices. A spawn that
  // names no model is priced by Thalamus when it owns the `subagent` site; the configured default stays the fallback.
  // A model named on purpose is never replaced: the spawn's own, or one configured for sub-agents or for the target
  // agent. With no resolver, or one in shadow, this is exactly the old path.
  const modelOverride = params.modelOverride?.trim() === "auto" ? undefined : params.modelOverride;
  // CODE RUNS ON OPUS OR ASTRA, SHARED BY QUOTA (2026-12-21, owner order; src/shared/thalamus-code-rule.ts and
  // thalamus-quota-share.ts). A code task goes to one of the two whatever model the spawning agent named or Auto would
  // price; Astra or Fable named on it is kept. A child on which the agent named Opus goes through the share too, code
  // or not: agents name Opus out of habit, and that emptied the Claude weeks. When neither can run, the spawn is
  // refused with a wait message, never moved to Sol, Terra, Grok or Sonnet. Orchestrate leaves come through here too.
  // An ADVISOR (read tools only, src/shared/thalamus-advisor.ts) keeps the model it was spawned on.
  const namedModel = modelOverride?.trim();
  const isAdvisor = isReadOnlyToolSet(params.allowTools);
  const isCode = codeRuleOn() && isCodeWork(params.task);
  const namedOpus = quotaShareOn() && isOpusKey(namedModel);
  const pick =
    !isAdvisor && (namedOpus || (isCode && !isCodeGradeKey(namedModel)))
      ? pickByShare({
          cfg: params.cfg,
          keys: codeKeys(),
          role: params.role ?? "worker",
          promptText: params.task ?? "",
        })
      : undefined;
  if (pick && "none" in pick && isCode) {
    return {
      status: "error" as const,
      error: `${codeWaitText(pick.none)}; spawn it again when a seat has room.`,
    };
  }
  // FIVE-HOUR RESERVE (owner, 2026-12-24): work that is not code waits too when Claude is held back for the work already
  // running and no other model can take it; it never falls back onto the Opus its agent named.
  if (pick && "none" in pick && /five-hour reserve|ChatGPT plan reserve/.test(pick.none)) {
    return {
      status: "error" as const,
      error: `No subscription can take this now (${pick.none}); spawn it again when a seat has room.`,
    };
  }
  // Work that is not code and finds no room in the share keeps the Opus its agent named, on the ordinary path below.
  if (pick && !("none" in pick)) {
    const thinkingPlan = resolveSubagentThinkingOverride({
      cfg: params.cfg,
      targetAgentConfig: params.targetAgentConfig,
      thinkingOverrideRaw: pick.effort ?? params.thinkingOverrideRaw,
    });
    if (thinkingPlan.status === "error") {
      const { provider, model } = splitModelRef(pick.key);
      return {
        status: "error" as const,
        resolvedModel: pick.key,
        error: `Invalid thinking level "${thinkingPlan.thinkingCandidateRaw}". Use one of: ${formatThinkingLevels(provider, model)}.`,
      };
    }
    return {
      status: "ok" as const,
      resolvedModel: pick.key,
      modelApplied: true,
      thinkingOverride: thinkingPlan.thinkingOverride,
      ...(isCode ? { codeRule: true } : {}),
      quotaShare: true,
      autoReason: `share: ${pick.why}${namedModel ? ` · agent named ${namedModel}` : ""}`,
      initialSessionPatch: {
        model: pick.key,
        // Thalamus placed it, so it is managed: a later turn re-checks that it can still run.
        thalamusSpawnSite: params.routedModel ?? "subagent",
        modelOverrideSource: "auto",
        ...thinkingPlan.initialSessionPatch,
      },
    };
  }
  const shouldRoute =
    !modelOverride?.trim() &&
    params.task?.trim() &&
    !resolveSubagentConfiguredModelSelection({ cfg: params.cfg, agentId: params.targetAgentId });
  const owned =
    shouldRoute && params.task
      ? pickOwnedModel("subagent", {
          prompt: params.task,
          ...(params.role ? { role: params.role } : {}),
          ...(params.label ? { label: params.label } : {}),
          ...(params.thinkingOverrideRaw ? { thinking: params.thinkingOverrideRaw } : {}),
        })
      : undefined;
  if (params.role && shouldRoute && !owned && modelChoiceOwned("subagent")) {
    return { status: "error" as const, error: "No eligible subscription model for this subagent." };
  }
  const resolvedModel =
    owned?.model ??
    resolveSubagentSpawnModelSelection({
      cfg: params.cfg,
      agentId: params.targetAgentId,
      modelOverride,
    });

  // FIVE-HOUR RESERVE (2026-12-24): a model Thalamus chose (an orchestrate leaf, or a spawn that named none) is held
  // like every other automatic pick. A model the spawning agent named on purpose is left alone, as before.
  const autoPicked = Boolean(owned?.model) || Boolean(params.routedModel && modelOverride?.trim());
  const held =
    autoPicked && resolvedModel ? reserveBlocks(resolvedModel, params.role ?? "worker") : undefined;
  if (held) {
    return {
      status: "error" as const,
      error: `No subscription can take this now (${held}); spawn it again when a seat has room.`,
    };
  }

  let thinkingPlan = resolveSubagentThinkingOverride({
    cfg: params.cfg,
    targetAgentConfig: params.targetAgentConfig,
    thinkingOverrideRaw: params.thinkingOverrideRaw ?? owned?.thinking,
  });
  // Thalamus's effort is advice: one this model does not accept is dropped, never turned into a failed spawn.
  if (thinkingPlan.status === "error" && !params.thinkingOverrideRaw && owned?.thinking) {
    thinkingPlan = resolveSubagentThinkingOverride({
      cfg: params.cfg,
      targetAgentConfig: params.targetAgentConfig,
      thinkingOverrideRaw: undefined,
    });
  }
  if (thinkingPlan.status === "error") {
    const { provider, model } = splitModelRef(resolvedModel);
    const hint = formatThinkingLevels(provider, model);
    return {
      status: "error" as const,
      resolvedModel,
      error: `Invalid thinking level "${thinkingPlan.thinkingCandidateRaw}". Use one of: ${hint}.`,
    };
  }

  if (autoPicked && resolvedModel) noteClaudeDispatch(resolvedModel);
  return {
    status: "ok" as const,
    resolvedModel,
    modelApplied: Boolean(resolvedModel),
    thinkingOverride: thinkingPlan.thinkingOverride,
    // Thalamus's pace reason for a model it chose (2026-12-13); the spawn notes it on the child for the feed.
    ...(owned?.reason ? { autoReason: owned.reason } : {}),
    initialSessionPatch: {
      ...(resolvedModel
        ? {
            model: resolvedModel,
            ...(params.routedModel || (owned && params.role)
              ? { thalamusSpawnSite: params.routedModel ?? "subagent" }
              : {}),
            modelOverrideSource: modelOverride?.trim() && !params.routedModel ? "user" : "auto",
            // A model the spawning agent named is an agent's pin (code rule, 2026-12-17).
            ...(modelOverride?.trim() && !params.routedModel ? { modelOverrideBy: "agent" } : {}),
          }
        : {}),
      ...thinkingPlan.initialSessionPatch,
    },
  };
}
