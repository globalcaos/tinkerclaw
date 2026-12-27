// One quota-share pick for a unit that is not a chat turn: a spawned worker, a managed child's later run, a coding cron
// job. Same arithmetic as the chat path (src/shared/thalamus-quota-share.ts), same live gates (billing, cooling,
// allowlist), so a ticket and its workers read the same afternoon.
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGptRuntime, toGptBoardKey, toGptRuntimeKey } from "../shared/gpt-runtime.js";
import { formatShare, rankByShare } from "../shared/thalamus-quota-share.js";
import {
  THALAMUS_FIXED_EFFORT,
  roleLead,
  type ThalamusRole,
} from "../shared/thalamus-role-routing.js";
import { thalamusRouteUnavailable } from "./thalamus-billing.js";
import { liveOutlooks } from "./thalamus-outlook.js";
import { noteClaudeDispatch, reserveBlocks } from "./thalamus-reserve.js";

export type SharePick = {
  /** Runtime key, ready to pin. */
  key: string;
  /** Set when the model has a fixed effort (Astra: max); otherwise the caller's own effort stands. */
  effort?: string;
  extraUsage: boolean;
  /** `openai 88% left, resets 5.3d, x1.15 | anthropic ... · gpt-6.3-astra 1.05 > claude-opus-5-5 0.37` */
  why: string;
};

export function pickByShare(input: {
  /** false = the five-hour reserve does not apply: the wake of work already running (2026-12-24). */
  reserve?: boolean;
  cfg: OpenClawConfig;
  /** Board keys that may serve. */
  keys: readonly string[];
  role: ThalamusRole;
  promptText: string;
  allowed?: (key: string) => boolean;
  warmKey?: string;
  nowMs?: number;
}): SharePick | { none: string } {
  const nowMs = input.nowMs ?? Date.now();
  const runtime = resolveGptRuntime(input.cfg);
  const blocked: string[] = [];
  let held = false;
  const offered = input.keys.flatMap((board) => {
    const key = toGptRuntimeKey(board, runtime);
    if (input.allowed && !input.allowed(key) && !input.allowed(board)) {
      blocked.push(`${board}: not in this agent's model allowlist`);
      return [];
    }
    // FIVE-HOUR RESERVE (owner, 2026-12-24): leave ~10% of every Claude 5-hour window for the work already running.
    const reserve = input.reserve === false ? undefined : reserveBlocks(key, input.role, nowMs);
    if (reserve) {
      held = true;
      blocked.push(`${board}: ${reserve}`);
      return [];
    }
    const why = thalamusRouteUnavailable(input.cfg, key, true, nowMs);
    if (!why) return [{ key, extraUsage: false }];
    if (!thalamusRouteUnavailable(input.cfg, key, true, nowMs, true)) {
      return [{ key, extraUsage: true }];
    }
    blocked.push(`${board}: ${why}`);
    return [];
  });
  // Paid credit comes after every plan with room: a plan the reserve holds still has room, so while one is held no
  // pick goes onto paid extra usage (2026-12-25 review B2).
  const candidates = held ? offered.filter((c) => !c.extraUsage) : offered;
  const outlooks = liveOutlooks(nowMs);
  const leadKey = roleLead(input.role);
  const ranked = rankByShare({
    candidates,
    promptText: input.promptText,
    ...(leadKey ? { leadKey } : {}),
    outlooks,
    ...(input.warmKey ? { warmKey: input.warmKey } : {}),
  });
  const pick = ranked[0]?.candidate;
  if (!pick) return { none: blocked.join("; ") || "no model may serve" };
  noteClaudeDispatch(pick.key, nowMs);
  const effort = THALAMUS_FIXED_EFFORT[toGptBoardKey(pick.key)];
  return {
    key: pick.key,
    ...(effort ? { effort } : {}),
    extraUsage: pick.extraUsage,
    why: formatShare(ranked, outlooks, nowMs),
  };
}
