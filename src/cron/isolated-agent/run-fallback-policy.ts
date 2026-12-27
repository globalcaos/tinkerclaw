import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { codeRuleOn, isCodeWork } from "../../shared/thalamus-code-rule.js";
import type { CronJob } from "../types.js";
import { resolveEffectiveModelFallbacks } from "./run-execution.runtime.js";

export function resolveCronFallbacksOverride(params: {
  cfg: OpenClawConfig;
  job: CronJob;
  agentId: string;
}): string[] | undefined {
  const payload = params.job.payload.kind === "agentTurn" ? params.job.payload : undefined;
  // A coding job has no fallback: when neither Opus nor Astra can run it waits for the next run (2026-12-21).
  if (codeRuleOn() && isCodeWork(payload?.message)) return [];
  const payloadFallbacks = Array.isArray(payload?.fallbacks) ? payload.fallbacks : undefined;
  const hasCronPayloadModelOverride =
    typeof payload?.model === "string" && payload.model.trim().length > 0;
  return (
    payloadFallbacks ??
    resolveEffectiveModelFallbacks({
      cfg: params.cfg,
      agentId: params.agentId,
      hasSessionModelOverride: hasCronPayloadModelOverride,
      modelOverrideSource: hasCronPayloadModelOverride ? "auto" : undefined,
    })
  );
}
