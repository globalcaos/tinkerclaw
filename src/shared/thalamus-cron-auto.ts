// src/shared/thalamus-cron-auto.ts
//
// CRON AUTO — the model a background run gets when its config says `auto` (the architect, 2026-12-13 11:53).
//
// WHAT IT IS FOR. A cron job used to name one fixed model. When that model's week ran out the run failed ("Not running
// xai/grok-4.6: quota is exhausted", 09:26 and 09:38 that day) while ChatGPT and Claude sat at 17-19 % of theirs. The
// need: take the model nearest to Grok in strength that is cheap and has credits left, and send it to the provider with
// the most room left, so no seat ends its week with tokens unburned.
//
// HOW IT CHOOSES, in this order:
//   1. CANDIDATES: the board's rungs on a SUBSCRIPTION supply that is not spent and not cooling. Metered supplies
//      (Google, OpenRouter, Kimi's DeepInfra) never qualify: a background job is not a reason to spend money.
//   2. BAND: rungs whose AA index lies within `band` points of the reference (default Grok 4.6 at high). Not far above
//      it (cost), not far below it (quality). If nothing is in the band, the single closest rung is taken and the
//      reason says so.
//   3. PACE: inside the band, the supply furthest BEHIND an even pace to its reset wins. This is `SupplyState.shadow`,
//      the same pace number `effectiveCost` bends prices with (thalamus-supply.ts), so there is no second notion of
//      "room" here. Grok is a candidate like any other and wins again once its week resets.
//   4. Inside the winning supply: the rung closest to the reference, then the cheaper `effectiveCost`.
//
// PURE. No I/O, no clock, no config read: the board comes in as arguments, like every other Thalamus selector.

import { aaEstimateAt, aaScoreAt } from "./aa-effort-index.js";
import type { FrontierRung } from "./thalamus-frontier.js";
import {
  effectiveCost,
  isPayPerTokenModel,
  modelCoolingKey,
  pacePoints,
  supplyKind,
  supplyOfKey,
  type SupplyId,
  type SupplyState,
} from "./thalamus-supply.js";

export const CRON_AUTO_DEFAULT_REFERENCE = "xai/grok-4.6@high";
/** AA points either side of the reference. Grok 4.6 high is 44.3; 4 points keeps Terra high/xhigh, Sonnet high and
 *  Opus medium in, and keeps Sonnet xhigh (49.9) and Opus high (51.8) out. */
export const CRON_AUTO_DEFAULT_BAND = 4;

export type CronAutoInput = {
  rungs: readonly FrontierRung[];
  supplies: ReadonlyMap<SupplyId, SupplyState>;
  /** `provider/model@effort`; effort optional. */
  reference?: string;
  band?: number;
  cooling?: ReadonlySet<string>;
  /** Supplies policy keeps out (OpenRouter unfunded, Google second-opinion only). */
  excludedSupplies?: ReadonlySet<SupplyId>;
  /** Can the runner run this effort on this route? The board's ladder and the runner's thinking catalog can disagree
   *  (2026-12-13: the board offered Sol at xhigh, the runner stepped it down to high), so a row the runner would
   *  step down is not a candidate. Absent ⇒ every row is runnable. */
  supportsEffort?: (key: string, effort: string) => boolean;
};

export type CronAutoPick =
  | {
      ok: true;
      rung: FrontierRung;
      supply: SupplyId;
      referenceSmart: number;
      inBand: boolean;
      reason: string;
    }
  | { ok: false; reason: string };

export function parseCronAutoReference(raw: string | undefined): { key: string; effort: string } {
  const s = (raw ?? "").trim() || CRON_AUTO_DEFAULT_REFERENCE;
  const at = s.lastIndexOf("@");
  return at > 0 ? { key: s.slice(0, at), effort: s.slice(at + 1) } : { key: s, effort: "high" };
}

/** The reference's AA index: its board rung if it is on the board, else the AA table (it may be off the board
 *  precisely because its supply is spent, and the band must not move when that happens). */
function referenceSmartOf(
  rungs: readonly FrontierRung[],
  key: string,
  effort: string,
): number | undefined {
  const onBoard = rungs.find((r) => r.key === key && r.effort === effort);
  if (onBoard) return onBoard.smart;
  return aaScoreAt(key, effort) ?? aaEstimateAt(key, effort)?.v;
}

const pts = pacePoints;

const rungLabel = (r: FrontierRung): string => `${r.key}${r.effort ? `@${r.effort}` : ""}`;

export function pickCronAutoModel(input: CronAutoInput): CronAutoPick {
  const ref = parseCronAutoReference(input.reference);
  const band =
    Number.isFinite(input.band) && (input.band as number) >= 0
      ? (input.band as number)
      : CRON_AUTO_DEFAULT_BAND;
  const refSmart = referenceSmartOf(input.rungs, ref.key, ref.effort);
  if (refSmart === undefined) {
    return { ok: false, reason: `cron-auto: no AA index for reference ${ref.key}@${ref.effort}` };
  }

  const skipped = new Map<SupplyId, string>();
  const candidates = input.rungs.filter((r) => {
    const supply = supplyOfKey(r.key);
    const state = input.supplies.get(supply);
    const slash = r.key.indexOf("/");
    if (supplyKind(supply) !== "subscription") return (skipped.set(supply, "metered"), false);
    if (input.excludedSupplies?.has(supply)) return (skipped.set(supply, "policy"), false);
    if (isPayPerTokenModel(r.key.slice(0, slash), r.key.slice(slash + 1)))
      return (skipped.set(supply, "pay-per-token"), false);
    if (state?.spent) return (skipped.set(supply, "spent"), false);
    if (r.effort && input.supportsEffort && !input.supportsEffort(r.key, r.effort)) return false;
    const coolKey = modelCoolingKey(r.key);
    if (input.cooling?.has(supply) || (coolKey && input.cooling?.has(coolKey)))
      return (skipped.set(supply, "cooling"), false);
    return true;
  });
  if (candidates.length === 0) {
    const why = [...skipped].map(([s, w]) => `${s} ${w}`).join(", ") || "empty board";
    return { ok: false, reason: `cron-auto: no subscription model can run now (${why})` };
  }

  const dist = (r: FrontierRung) => Math.abs(r.smart - refSmart);
  const inBand = candidates.filter((r) => dist(r) <= band);
  const pool =
    inBand.length > 0 ? inBand : [candidates.reduce((a, b) => (dist(b) < dist(a) ? b : a))];

  const shadowOf = (supply: SupplyId) => input.supplies.get(supply)?.shadow ?? 0;
  const usedOf = (supply: SupplyId) => input.supplies.get(supply)?.binding?.used ?? 1;
  const ranked = [...pool].sort((a, b) => {
    const sa = supplyOfKey(a.key);
    const sb = supplyOfKey(b.key);
    return (
      shadowOf(sa) - shadowOf(sb) ||
      usedOf(sa) - usedOf(sb) ||
      dist(a) - dist(b) ||
      effectiveCost(a.cost, input.supplies.get(sa)) -
        effectiveCost(b.cost, input.supplies.get(sb)) ||
      (rungLabel(a) < rungLabel(b) ? -1 : 1)
    );
  });
  const pick = ranked[0];
  const supply = supplyOfKey(pick.key);

  // The pace of every supply that had a rung in the pool, best first, then the ones kept out and why.
  const poolSupplies = [...new Set(ranked.map((r) => supplyOfKey(r.key)))];
  const pace = poolSupplies.map((s) => `${s} ${pts(shadowOf(s))}`).join(" vs ");
  const out = [...skipped].filter(([s]) => !poolSupplies.includes(s)).map(([s, w]) => `${s} ${w}`);
  const reason =
    `cron-auto pace: ${pace}${out.length ? ` (${out.join(", ")})` : ""}` +
    ` → ${rungLabel(pick)} AA ${pick.smart.toFixed(1)}` +
    ` (ref ${ref.key}@${ref.effort} ${refSmart.toFixed(1)}, band ±${band}${inBand.length ? "" : ", none in band: closest"})`;
  return {
    ok: true,
    rung: pick,
    supply,
    referenceSmart: refSmart,
    inBand: inBand.length > 0,
    reason,
  };
}
