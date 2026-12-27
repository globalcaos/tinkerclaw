import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGptRuntime, toGptRuntimeProvider } from "../shared/gpt-runtime.js";
import { modelCoolingKey, supplyOfKey } from "../shared/thalamus-supply.js";
import { readThalamusCooling, type CoolingEntry } from "./thalamus-cooling.js";
import {
  getBillingRouteView,
  getGrokSeatAvailability,
  isGrokCliEndpoint,
} from "./usage-snapshot-store.js";

export function thalamusBillingForKey(cfg: OpenClawConfig, nowMs: number) {
  return (key: string) => {
    const slash = key.indexOf("/");
    const provider = toGptRuntimeProvider(key.slice(0, slash), resolveGptRuntime(cfg));
    const config = cfg.models?.providers?.[provider];
    const model = key.slice(slash + 1);
    if (
      provider === "xai" &&
      config &&
      isGrokCliEndpoint(config.baseUrl) &&
      typeof config.apiKey === "string"
    ) {
      const availability = getGrokSeatAvailability(config.apiKey, nowMs);
      if (availability !== "unverified") return { kind: "subscription" as const, availability };
    }
    const entry = cfg.plugins?.entries?.codex?.config as
      | { appServer?: { url?: string } }
      | undefined;
    const endpoint = provider === "codex" ? entry?.appServer?.url : config?.baseUrl;
    return getBillingRouteView(provider, endpoint, nowMs, model);
  };
}

/** Operator pacing yields to today's explicit extra-usage grant; provider limits still apply. */
export function claudeCoolingApplies(entry: CoolingEntry, usingExtra: boolean): boolean {
  return !usingExtra || entry.reason !== "operator_pacing";
}

/** Re-evaluated immediately before an attempt, including fallback and restart recovery. */
export function thalamusRouteUnavailable(
  cfg: OpenClawConfig,
  key: string,
  strict: boolean,
  nowMs = Date.now(),
  allowClaudeExtra = false,
): string | undefined {
  const view = thalamusBillingForKey(cfg, nowMs)(key);
  if (view.availability === "exhausted") return "quota is exhausted";
  if (!strict) return undefined;
  const usingExtra = allowClaudeExtra && view.extraUsageUntilMs !== undefined;
  const cooling = readThalamusCooling({ nowMs });
  const supply = supplyOfKey(key);
  const supplyLimit = cooling.entries[supply];
  const modelCooling = modelCoolingKey(key);
  if (
    (supplyLimit && claudeCoolingApplies(supplyLimit, usingExtra)) ||
    (modelCooling && (cooling.set as ReadonlySet<string>).has(modelCooling))
  ) {
    return "quota is cooling";
  }
  if (usingExtra) {
    return undefined;
  }
  if (view.kind !== "subscription" || view.availability !== "available")
    return "subscription capacity is unverified";
}
