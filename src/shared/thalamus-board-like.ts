// The shape of the board THALAMUS routes over (rungs, supplies, windows, dial). Types only.
//
// The live reader is `src/infra/thalamus-board.ts`; the shadow router in the extension needs only this shape, so it can
// take a fake board in a test and does not import the gateway to name a type.

import type { FrontierRung, RouteSuggestion } from "./thalamus-frontier.js";
import type { QuotaOutlook } from "./thalamus-quota-share.js";
import type { ThalamusRole } from "./thalamus-role-routing.js";
import type { SupplyId, SupplyState } from "./thalamus-supply.js";

export type ThalamusBoardLike = {
  rungs: FrontierRung[];
  roleRungs?: (
    role: ThalamusRole,
    task?: { prompt: string; writes?: readonly string[]; previousModel?: string },
  ) => (FrontierRung & { headroom?: number; extraUsage?: boolean })[];
  supplies: Map<SupplyId, SupplyState>;
  /** What is left of each subscription until its resets (2026-12-21). Absent on an older or fake board = unknown. */
  outlooks?: ReadonlyMap<SupplyId, QuotaOutlook>;
  contextWindowFor: (key: string) => number | undefined;
  /** The dial, 0 (budget) to 6 (smart). */
  dialIdx: number;
  /** Pay-per-call rungs (Google) held off the main board and admitted only for a last-resort cross-family check. */
  secondOpinionRungs?: FrontierRung[];
  /** The architect's suggestion for the dial's stop (model, effort), key normalised like the rungs'. Absent when unset. */
  suggestion?: RouteSuggestion;
  /** Supplies cooling after a limit (the cooling store), and when each reopens. Absent when none. */
  cooling?: ReadonlySet<SupplyId>;
  coolingUntil?: ReadonlyMap<SupplyId, number>;
  builtAtMs: number;
};
