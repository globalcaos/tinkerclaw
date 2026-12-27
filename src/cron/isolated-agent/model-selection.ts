import { paidModelRefusal } from "../../agents/paid-model-admission.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readThalamusBoard } from "../../infra/thalamus-board.js";
import { noteClaudeDispatch, reserveBlocks } from "../../infra/thalamus-reserve.js";
import { pickByShare } from "../../infra/thalamus-share-pick.js";
import {
  codeRuleOn,
  codeWaitText,
  isCodeGradeKey,
  isCodeWork,
  isOpusKey,
  quotaShareOn,
  codeKeys,
} from "../../shared/thalamus-code-rule.js";
import { pickCronAutoModel } from "../../shared/thalamus-cron-auto.js";
import {
  SECOND_OPINION_ONLY_SUPPLIES,
  UNFUNDED_BY_DEFAULT_SUPPLIES,
  type SupplyId,
} from "../../shared/thalamus-supply.js";
import type { CronJob } from "../types.js";
import {
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  getModelRefStatus,
  isThinkingLevelSupported,
  loadModelCatalog,
  normalizeModelSelection,
  normalizeThinkLevel,
  resolveAllowedModelRef,
  resolveConfiguredModelRef,
  resolveHooksGmailModel,
} from "./run-model-selection.runtime.js";

type CronSessionModelOverrides = {
  modelOverride?: string;
  providerOverride?: string;
};

export type ResolveCronModelSelectionParams = {
  cfg: OpenClawConfig;
  cfgWithAgentDefaults: OpenClawConfig;
  agentConfigOverride?: {
    model?: unknown;
    subagents?: {
      model?: unknown;
    };
  };
  sessionEntry: CronSessionModelOverrides;
  payload: CronJob["payload"];
  isGmailHook: boolean;
};

export type ResolveCronModelSelectionResult =
  | {
      ok: true;
      provider: string;
      model: string;
      /** Set when the model came from `auto`: the effort Thalamus picked and why. */
      auto?: { effort: string; reason: string; kind?: "quota-share" };
    }
  | {
      ok: false;
      error: string;
    };

function formatCronModelRejection(
  field: "payload.model" | "defaultModel",
  modelOverride: string,
  error: string,
): string {
  const source = field === "payload.model" ? "cron payload.model" : "cron.defaultModel";
  if (error.startsWith("model not allowed:")) {
    const modelRef = error.slice("model not allowed:".length).trim();
    return `${source} '${modelOverride}' rejected by agents.defaults.models allowlist: ${modelRef}`;
  }
  return `${source} '${modelOverride}' rejected: ${error}`;
}

/** `auto` (any case) asks Thalamus for the model at run time instead of naming one. */
export function isCronAutoModel(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === "auto";
}

/**
 * The model for a cron run on `auto` (2026-12-13): closest to the reference in intelligence, on the
 * subscription supply furthest behind an even pace to its reset. See src/shared/thalamus-cron-auto.ts.
 */
export function resolveCronAutoModel(
  cfg: OpenClawConfig,
  nowMs = Date.now(),
  supportsEffort?: (key: string, effort: string) => boolean,
):
  | { ok: true; provider: string; model: string; effort: string; reason: string }
  | { ok: false; error: string } {
  const board = readThalamusBoard(cfg, nowMs);
  if (!board) return { ok: false, error: "cron-auto: no model publishes an intelligence index" };
  const excluded = new Set<SupplyId>([
    ...(process.env.OPENCLAW_THALAMUS_ALLOW_OPENROUTER === "on"
      ? []
      : UNFUNDED_BY_DEFAULT_SUPPLIES),
    ...(process.env.OPENCLAW_THALAMUS_ALLOW_GOOGLE === "on" ? [] : SECOND_OPINION_ONLY_SUPPLIES),
  ]);
  // Five-hour reserve (2026-12-24): while Claude is held, its supply reads as cooling, so the reference stays priced.
  // The ChatGPT plan the same way (2026-12-25).
  const held = [
    ...(reserveBlocks("claude-code/claude-opus-5-5", "cron", nowMs) ? ["anthropic"] : []),
    ...(reserveBlocks("openai-codex/gpt-6.3-astra", "cron", nowMs) ? ["openai"] : []),
  ];
  const cooling = held.length
    ? new Set<string>([...((board.cooling as ReadonlySet<string> | undefined) ?? []), ...held])
    : (board.cooling as ReadonlySet<string> | undefined);
  const pick = pickCronAutoModel({
    rungs: board.rungs,
    supplies: board.supplies,
    reference: cfg.cron?.autoReference,
    band: cfg.cron?.autoBand,
    cooling,
    excludedSupplies: excluded,
    supportsEffort,
  });
  if (!pick.ok) return { ok: false, error: pick.reason };
  noteClaudeDispatch(pick.rung.key, nowMs);
  const slash = pick.rung.key.indexOf("/");
  return {
    ok: true,
    provider: pick.rung.key.slice(0, slash),
    model: pick.rung.key.slice(slash + 1),
    effort: pick.rung.effort,
    reason: pick.reason,
  };
}

export async function resolveCronModelSelection(
  params: ResolveCronModelSelectionParams,
): Promise<ResolveCronModelSelectionResult> {
  const resolvedDefault = resolveConfiguredModelRef({
    cfg: params.cfgWithAgentDefaults,
    defaultProvider: DEFAULT_PROVIDER,
    defaultModel: DEFAULT_MODEL,
  });
  let provider = resolvedDefault.provider;
  let model = resolvedDefault.model;

  let catalog: Awaited<ReturnType<typeof loadModelCatalog>> | undefined;
  const loadCatalogOnce = async () => {
    if (!catalog) {
      catalog = await loadModelCatalog({ config: params.cfgWithAgentDefaults });
    }
    return catalog;
  };

  const subagentModelRaw =
    normalizeModelSelection(params.agentConfigOverride?.subagents?.model) ??
    normalizeModelSelection(params.agentConfigOverride?.model) ??
    normalizeModelSelection(params.cfg.agents?.defaults?.subagents?.model);
  if (subagentModelRaw) {
    const resolvedSubagent = resolveAllowedModelRef({
      cfg: params.cfgWithAgentDefaults,
      catalog: await loadCatalogOnce(),
      raw: subagentModelRaw,
      defaultProvider: resolvedDefault.provider,
      defaultModel: resolvedDefault.model,
    });
    if (!("error" in resolvedSubagent)) {
      provider = resolvedSubagent.ref.provider;
      model = resolvedSubagent.ref.model;
    }
  }

  let cronDefaultModelApplied = false;
  let autoRequested = false;
  const cronDefaultModel = params.cfg.cron?.defaultModel?.trim();
  if (isCronAutoModel(cronDefaultModel)) {
    autoRequested = true;
    cronDefaultModelApplied = true;
  } else if (cronDefaultModel) {
    const resolvedCronDefault = resolveAllowedModelRef({
      cfg: params.cfgWithAgentDefaults,
      catalog: await loadCatalogOnce(),
      raw: cronDefaultModel,
      defaultProvider: resolvedDefault.provider,
      defaultModel: resolvedDefault.model,
    });
    if ("error" in resolvedCronDefault) {
      return {
        ok: false,
        error: formatCronModelRejection(
          "defaultModel",
          cronDefaultModel,
          resolvedCronDefault.error,
        ),
      };
    }
    provider = resolvedCronDefault.ref.provider;
    model = resolvedCronDefault.ref.model;
    cronDefaultModelApplied = true;
  }

  let hooksGmailModelApplied = false;
  const hooksGmailModelRef = params.isGmailHook
    ? resolveHooksGmailModel({
        cfg: params.cfg,
        defaultProvider: DEFAULT_PROVIDER,
      })
    : null;
  if (hooksGmailModelRef) {
    const status = getModelRefStatus({
      cfg: params.cfg,
      catalog: await loadCatalogOnce(),
      ref: hooksGmailModelRef,
      defaultProvider: resolvedDefault.provider,
      defaultModel: resolvedDefault.model,
    });
    if (status.allowed) {
      provider = hooksGmailModelRef.provider;
      model = hooksGmailModelRef.model;
      hooksGmailModelApplied = true;
    }
  }

  const modelOverrideRaw = params.payload.kind === "agentTurn" ? params.payload.model : undefined;
  const modelOverride = typeof modelOverrideRaw === "string" ? modelOverrideRaw.trim() : undefined;
  if (isCronAutoModel(modelOverride)) {
    autoRequested = true;
  } else if (modelOverride !== undefined && modelOverride.length > 0) {
    autoRequested = false;
    const resolvedOverride = resolveAllowedModelRef({
      cfg: params.cfgWithAgentDefaults,
      catalog: await loadCatalogOnce(),
      raw: modelOverride,
      defaultProvider: resolvedDefault.provider,
      defaultModel: resolvedDefault.model,
    });
    if ("error" in resolvedOverride) {
      return {
        ok: false,
        error: formatCronModelRejection("payload.model", modelOverride, resolvedOverride.error),
      };
    }
    provider = resolvedOverride.ref.provider;
    model = resolvedOverride.ref.model;
  }

  // `auto` loses to a Gmail hook's own model (that block ran after it) and to a named payload.model.
  if (hooksGmailModelApplied && !isCronAutoModel(modelOverride)) autoRequested = false;
  let auto: { effort: string; reason: string } | undefined;
  if (autoRequested) {
    const autoCatalog = await loadCatalogOnce();
    const picked = resolveCronAutoModel(params.cfg, Date.now(), (key, effort) => {
      const level = normalizeThinkLevel(effort);
      const slash = key.indexOf("/");
      return (
        !level ||
        isThinkingLevelSupported({
          provider: key.slice(0, slash),
          model: key.slice(slash + 1),
          level,
          catalog: autoCatalog,
        })
      );
    });
    if (!picked.ok) return { ok: false, error: picked.error };
    const resolvedAuto = resolveAllowedModelRef({
      cfg: params.cfgWithAgentDefaults,
      catalog: await loadCatalogOnce(),
      raw: `${picked.provider}/${picked.model}`,
      defaultProvider: resolvedDefault.provider,
      defaultModel: resolvedDefault.model,
    });
    if ("error" in resolvedAuto) {
      return {
        ok: false,
        error: `cron-auto picked ${picked.provider}/${picked.model}: ${resolvedAuto.error}`,
      };
    }
    provider = resolvedAuto.ref.provider;
    model = resolvedAuto.ref.model;
    auto = { effort: picked.effort, reason: picked.reason };
  }

  if (!modelOverride && !hooksGmailModelApplied && !cronDefaultModelApplied) {
    const sessionModelOverride = params.sessionEntry.modelOverride?.trim();
    if (sessionModelOverride) {
      const sessionProviderOverride =
        params.sessionEntry.providerOverride?.trim() || resolvedDefault.provider;
      const resolvedSessionOverride = resolveAllowedModelRef({
        cfg: params.cfgWithAgentDefaults,
        catalog: await loadCatalogOnce(),
        raw: `${sessionProviderOverride}/${sessionModelOverride}`,
        defaultProvider: resolvedDefault.provider,
        defaultModel: resolvedDefault.model,
      });
      if (!("error" in resolvedSessionOverride)) {
        provider = resolvedSessionOverride.ref.provider;
        model = resolvedSessionOverride.ref.model;
      }
    }
  }

  // CODE RUNS ON OPUS OR ASTRA (2026-12-21, owner order; src/shared/thalamus-code-rule.ts). A coding job goes through
  // the quota share whatever its payload model, `auto` or the session pin says (Astra or Fable named on it is kept).
  // When neither can run, the run fails with a wait message and the job's next run tries again; nothing stands in.
  const jobMessage = params.payload.kind === "agentTurn" ? params.payload.message : undefined;
  const chosenKey = `${provider}/${model}`;
  if (
    codeRuleOn() &&
    isCodeWork(jobMessage) &&
    (!isCodeGradeKey(chosenKey) || (quotaShareOn() && isOpusKey(chosenKey)))
  ) {
    const pick = pickByShare({
      cfg: params.cfg,
      keys: codeKeys(),
      role: "worker",
      promptText: jobMessage ?? "",
    });
    if ("none" in pick) return { ok: false, error: `${codeWaitText(pick.none)}.` };
    const slash = pick.key.indexOf("/");
    return {
      ok: true,
      provider: pick.key.slice(0, slash),
      model: pick.key.slice(slash + 1),
      auto: {
        effort: pick.effort ?? auto?.effort ?? "",
        reason: `code share: ${pick.why} (was ${chosenKey})`,
        kind: "quota-share",
      },
    };
  }

  const refusal = paidModelRefusal(
    { provider, model },
    params.payload.kind === "agentTurn" && modelOverride
      ? params.payload.approvedPaidModel
      : undefined,
  );
  if (refusal) return { ok: false, error: refusal };
  return auto ? { ok: true, provider, model, auto } : { ok: true, provider, model };
}
