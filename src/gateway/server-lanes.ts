import {
  resolveAgentMaxConcurrent,
  resolveSessionsMaxConcurrent,
  resolveSubagentMaxConcurrent,
} from "../config/agent-limits.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setCommandLaneConcurrency, setCommandLaneReserve } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";

/**
 * FORK 2026-12-11: slots of the shared run lanes that only the owner's chats (the home chat and the mega-chats)
 * may take, so a prompt of his starts at once even when tickets fill the rest. The total stays the configured
 * cap: the Pi's limit is not raised, background work gets two fewer slots of `sessions` and one of `main`
 * (restart resumes). Clamped to leave at least one slot for everyone else. Priority order: command-queue.ts.
 */
const SESSIONS_OWNER_RESERVE = 2;
const MAIN_OWNER_RESERVE = 1;

export function applyGatewayLaneConcurrency(cfg: OpenClawConfig) {
  const cronMaxConcurrentRuns = cfg.cron?.maxConcurrentRuns ?? 1;
  setCommandLaneConcurrency(CommandLane.Cron, cronMaxConcurrentRuns);
  // Cron isolated agent turns remap inner LLM work to this lane.
  setCommandLaneConcurrency(CommandLane.CronNested, cronMaxConcurrentRuns);
  setCommandLaneConcurrency(CommandLane.Main, resolveAgentMaxConcurrent(cfg));
  setCommandLaneReserve(CommandLane.Main, MAIN_OWNER_RESERVE);
  // Default embedded session runs land here (resolveGlobalLane) so wedged runs
  // cannot starve explicit main-lane system work.
  setCommandLaneConcurrency(CommandLane.Sessions, resolveSessionsMaxConcurrent(cfg));
  setCommandLaneReserve(CommandLane.Sessions, SESSIONS_OWNER_RESERVE);
  setCommandLaneConcurrency(CommandLane.Subagent, resolveSubagentMaxConcurrent(cfg));
}
