// FORK 2026-12-08 (offload v2 review) — the conversation a harness with its OWN thread must be shown.
//
// WHY. The embedded runner re-reads the session transcript on every turn, so a chat that moves from
// Claude to GPT and back keeps one conversation. A harness that keeps a thread of its own (codex
// app-server) only knows what was sent INTO that thread: a new thread starts empty, and turns that
// ran elsewhere in between (another model, a fallback rung) never reach it. Such a harness replays
// the rows its thread has not seen; this module says WHICH of them, with the embedded runner's own
// rules, so the two runtimes see the same conversation.
//
// RULES, in the embedded runner's order (src/agents/embedded-agent-runner/run/attempt.ts):
// heartbeat pairs out (`filterHeartbeatPairs`), then the session's DM/channel turn limit
// (`limitHistoryTurns` + `getDmHistoryLimitFromSessionKey`). Then the token budget: the embedded
// runner compacts once history no longer fits the context window less pi's compaction reserve; a
// replay cannot compact what it has not sent, so it keeps the newest whole user turns that fit the
// same budget and leaves the rest out. Runtime-context messages and tool-result `details` never
// count, as in compaction.

import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { filterHeartbeatPairs } from "../../auto-reply/heartbeat-filter.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveHeartbeatSummaryForAgent } from "../../infra/heartbeat-summary.js";
import { estimateMessagesTokens, SAFETY_MARGIN } from "../compaction.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import {
  getDmHistoryLimitFromSessionKey,
  limitHistoryTurns,
} from "../embedded-agent-runner/history.js";
import { stripRuntimeContextCustomMessages } from "../internal-runtime-context.js";

/** pi's default compaction reserve (`compaction.reserveTokens`): the embedded runner's headroom. */
export const HARNESS_REPLAY_RESERVE_TOKENS = 16_384;

export type HarnessReplayHistory = {
  messages: AgentMessage[];
  /** Messages left out by the token budget (after the heartbeat filter and the turn limit). */
  droppedForBudget: number;
};

export function selectHarnessReplayHistory(params: {
  messages: AgentMessage[];
  config?: OpenClawConfig;
  sessionKey?: string;
  agentId?: string;
  contextTokenBudget?: number;
  /** Tokens the turn spends before any history: instructions, tools, the prompt. */
  fixedTokens?: number;
}): HarnessReplayHistory {
  const heartbeat =
    params.config && params.agentId
      ? resolveHeartbeatSummaryForAgent(params.config, params.agentId)
      : undefined;
  const filtered = filterHeartbeatPairs(
    stripRuntimeContextCustomMessages(params.messages),
    heartbeat?.ackMaxChars,
    heartbeat?.prompt,
  );
  const limited = limitHistoryTurns(
    filtered,
    getDmHistoryLimitFromSessionKey(params.sessionKey, params.config),
  );
  const window = params.contextTokenBudget ?? DEFAULT_CONTEXT_TOKENS;
  const budget = Math.max(
    0,
    window - HARNESS_REPLAY_RESERVE_TOKENS - Math.max(0, params.fixedTokens ?? 0),
  );
  let start = limited.length;
  let spent = 0;
  for (let i = limited.length - 1; i >= 0; i -= 1) {
    spent += estimateMessagesTokens([limited[i]]);
    if (spent * SAFETY_MARGIN > budget) {
      break;
    }
    start = i;
  }
  // A cut keeps whole user turns: the replay then opens on a user message, never on a reply cut
  // from its ask. History that fits is kept as it is (it may open on a compaction summary).
  if (start > 0) {
    while (start < limited.length && limited[start]?.role !== "user") {
      start += 1;
    }
  }
  const messages = start === 0 ? limited : limited.slice(start);
  return { messages, droppedForBudget: limited.length - messages.length };
}
