// The live quota outlook of every subscription: the usage snapshot handed to the pure arithmetic in
// src/shared/thalamus-quota-share.ts. One reader, so the chat path, the spawns, the leaves and the cron rule see the
// same afternoon.
import { quotaOutlook, type QuotaOutlook } from "../shared/thalamus-quota-share.js";
import { supplyStates, type SupplyId, type SupplyState } from "../shared/thalamus-supply.js";
import { getUsageSnapshot, type UsageSnapshot } from "./usage-snapshot-store.js";

export function outlooksFrom(
  snapshot: UsageSnapshot | null | undefined,
  nowMs: number,
  states: ReadonlyMap<SupplyId, SupplyState> = supplyStates(snapshot?.windows, nowMs),
): Map<SupplyId, QuotaOutlook> {
  const out = new Map<SupplyId, QuotaOutlook>();
  for (const [supply, state] of states) {
    const seats =
      supply === "anthropic"
        ? snapshot?.providers?.anthropic?.accounts?.map((a) => ({
            label: a.label,
            usedPercent: a.sevenDayUtilization,
            resetAtMs: a.sevenDayResetAt,
          }))
        : undefined;
    out.set(
      supply,
      quotaOutlook({
        supply,
        state,
        ...(seats ? { seats } : {}),
        ...(snapshot?.windowsUpdatedAt !== undefined
          ? { readAtMs: snapshot.windowsUpdatedAt }
          : {}),
        nowMs,
      }),
    );
  }
  return out;
}

export function liveOutlooks(nowMs = Date.now()): Map<SupplyId, QuotaOutlook> {
  return outlooksFrom(getUsageSnapshot(), nowMs);
}
