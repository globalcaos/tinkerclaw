export const SUBAGENT_TARGET_KIND_SUBAGENT = "subagent" as const;

export const SUBAGENT_ENDED_REASON_COMPLETE = "subagent-complete" as const;
export const SUBAGENT_ENDED_REASON_ERROR = "subagent-error" as const;
export const SUBAGENT_ENDED_REASON_KILLED = "subagent-killed" as const;

/**
 * FORK 2026-12-05 (bug-log `restart-frozen-subagent-turn`, `subagent-run-killed-by-restart-stays-running`) —
 * the error a sub-agent run carries when a gateway restart ended it: the parent's announce and
 * `agent.wait` both say it, so the parent dispatches the work again instead of waiting.
 */
export const SUBAGENT_RESTART_CUT_ERROR =
  "a gateway restart ended this sub-agent before it finished; its work is incomplete, dispatch it again";

export type SubagentLifecycleEndedReason =
  | typeof SUBAGENT_ENDED_REASON_COMPLETE
  | typeof SUBAGENT_ENDED_REASON_ERROR
  | typeof SUBAGENT_ENDED_REASON_KILLED;

export const SUBAGENT_ENDED_OUTCOME_OK = "ok" as const;
export const SUBAGENT_ENDED_OUTCOME_ERROR = "error" as const;
export const SUBAGENT_ENDED_OUTCOME_TIMEOUT = "timeout" as const;
export const SUBAGENT_ENDED_OUTCOME_KILLED = "killed" as const;

export type SubagentLifecycleEndedOutcome =
  | typeof SUBAGENT_ENDED_OUTCOME_OK
  | typeof SUBAGENT_ENDED_OUTCOME_ERROR
  | typeof SUBAGENT_ENDED_OUTCOME_TIMEOUT
  | typeof SUBAGENT_ENDED_OUTCOME_KILLED;
