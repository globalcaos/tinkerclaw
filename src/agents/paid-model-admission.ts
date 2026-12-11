import { AsyncLocalStorage } from "node:async_hooks";
import { classifyAccountRoute } from "../shared/account-billing.js";
import { normalizeModelRef } from "./model-selection-normalize.js";

type ModelRef = { provider: string; model: string; auth?: "oauth" | "api-key" };
const admission = new AsyncLocalStorage<{ runId: string; approval: string }>();

export function paidModelKey(provider: string, model: string): string {
  const ref = normalizeModelRef(provider, model);
  return `${ref.provider}/${ref.model}`;
}

export function paidModelRefusal(ref: ModelRef, approval?: string): string | undefined {
  const { provider, model } = normalizeModelRef(ref.provider, ref.model);
  const key = `${provider}/${model}`;
  if (classifyAccountRoute({ provider, model, auth: ref.auth }) === "metered" && approval !== key) {
    return `refused: ${key} is pay-per-token; explicit owner approval is required (--paid)`;
  }
}

// A persisted pin label (including modelOverrideSource="user") is not approval.
export function approvedSessionPaidModel(entry?: {
  providerOverride?: string;
  modelOverride?: string;
  approvedPaidModel?: string;
}): string | undefined {
  if (
    entry?.providerOverride &&
    entry.modelOverride &&
    paidModelKey(entry.providerOverride, entry.modelOverride) === entry.approvedPaidModel
  ) {
    return entry.approvedPaidModel;
  }
}

export function withPaidModelAdmission<T>(
  runId: string | undefined,
  approval: string | undefined,
  run: () => T,
): T {
  return runId && approval ? admission.run({ runId, approval }, run) : admission.exit(run);
}

export function currentPaidModelAdmission(runId: string): string | undefined {
  const current = admission.getStore();
  return current?.runId === runId ? current.approval : undefined;
}

export function assertPaidModelAdmission(ref: ModelRef, approval?: string): void {
  const refusal = paidModelRefusal(ref, approval);
  if (refusal) {
    throw new Error(refusal);
  }
}
