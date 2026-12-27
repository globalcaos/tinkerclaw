/**
 * FORK 2026-09-30 (TINKER_UI_DESIGN_BIBLE/lifecycles.md L4b) — cc-bridge turns a restart froze and
 * this boot can pick up again.
 *
 * The tinker-bridge extension adopts, at boot, the claude workers the last gateway froze mid-turn
 * (their stdio are files, so they outlive the gateway). It lists them here by canonical session key,
 * and core reads the list: boot recovery answers "continue" instead of "send a resume prompt", and
 * the runner lets a claude-code run continue from its transcript, where the bridge replays the
 * worker's output from the turn start and thaws it.
 *
 * A global key, like restart-drain.ts, because a bundled extension may not import core modules.
 * The contract, for the extension:
 *   globalThis[Symbol.for("openclaw.bridgeReattach")] = { pending: Map<sessionKey, BridgeReattachEntry>, scan?: () => Promise<unknown>, endedSubagentTurns?: Set<sessionKey>, stop?: (sessionKey) => void, cameIn?: (sessionId, since) => CameIn[] | undefined }
 * `scan` runs the adoption at most once and returns the same promise on every call. Core calls it
 * rather than wait for a hook: measured 2026-09-30, `gateway_start` (after the channel sidecars)
 * came more than two minutes after boot recovery had already fallen back to a prompt.
 *
 * FORK 2026-12-05 (bug-log `restart-frozen-subagent-turn`) — `endedSubagentTurns`, optional: the
 * sub-agent sessions whose turn the restart cut and the scan ended rather than adopted (no run takes
 * a sub-agent's turn after a restart). The subagent registry reads it so the parent's notice says the
 * restart ended its sub-agent (subagent-registry.ts releaseRestoredSubagentAnnounces).
 *
 * FORK 2026-12-22 (bug-log `stop-lost-at-restart`) — `stop`, optional: the user stopped this session. A Stop looks for runs,
 * and in the seconds after a start the turn that the restart froze has none yet.
 *
 * FORK 2026-12-23 (bug-log `typed-in-prompt-lost-at-restart`) — `cameIn`, optional: a prompt typed into a turn waits in the memory
 * of its claude until the next step. When a restart ends that claude, only its own file tells whether it had read the prompt; when
 * it lives on, whether the gateway had handed the prompt over at all.
 */
export type BridgeReattachEntry = {
  /** The worker's systemd unit (`tinkerclaw-worker-…`). */
  unit: string;
  /** "pending" until a run takes the turn; recovery leaves a claimed one alone. */
  state: "pending" | "claimed";
  /** FORK 2026-12-22: the model the turn runs on, for the run that goes on with it (agents/agent-command.ts). */
  runsOn?: { provider: string; model: string };
};

/** What came to a claude: a prompt, alone or with others, or a note of its own. `read`: its model has got it. */
export type CameIn = { text: string; read: boolean };

type ReattachState = {
  pending: Map<string, BridgeReattachEntry>;
  scan?: () => Promise<unknown>;
  endedSubagentTurns?: Set<string>;
  stop?: (sessionKey: string) => void;
  cameIn?: (sessionId: string, since: number) => CameIn[] | undefined;
  /** Core's own: when the user last stopped each session, in the life of this process (wasRunStopped). */
  stoppedAt?: Map<string, number>;
  /** Core's own: ends the runs that go on with a cut turn of this session (onSessionStop). */
  stopRuns?: (sessionKey: string) => void;
  /** Core's own: settles the prompts that this session is still owed an answer to (onSessionStop). */
  settlePrompts?: (sessionKey: string) => void;
};

const KEY = Symbol.for("openclaw.bridgeReattach");

function state(): ReattachState {
  const g = globalThis as Record<symbol, ReattachState | undefined>;
  let s = g[KEY];
  if (!s) {
    s = { pending: new Map() };
    g[KEY] = s;
  }
  return s;
}

/** The entry for this session, if the bridge adopted a frozen turn for it. */
export function bridgeReattachFor(sessionKey: string | undefined): BridgeReattachEntry | undefined {
  return sessionKey ? state().pending.get(sessionKey) : undefined;
}

/** The scan ended this sub-agent session's turn: the restart cut it, and nothing resumes it. */
export function bridgeEndedSubagentTurn(sessionKey: string | undefined): boolean {
  return sessionKey ? state().endedSubagentTurns?.has(sessionKey) === true : false;
}

/**
 * The user stopped this session: a turn that a restart froze and no run has taken yet ends with it. `reach`: "cut-turn" when the
 * Stop named the run that goes on with that turn, and what else the session was sent goes on, also a prompt that is at work
 * already; "runs" when the caller settles the prompts itself.
 */
export function stopBridgeHeldTurn(
  sessionKey: string | undefined,
  reach: "all" | "runs" | "cut-turn" = "all",
): void {
  if (!sessionKey) {
    return;
  }
  state().stop?.(sessionKey);
  if (reach === "cut-turn") {
    return;
  }
  (state().stoppedAt ??= new Map()).set(sessionKey, Date.now());
  state().stopRuns?.(sessionKey);
  if (reach === "all") {
    state().settlePrompts?.(sessionKey);
  }
}

/** What came to the claude of this conversation since then? Undefined when there is none, or its file does not tell. */
export function bridgeCameIn(sessionId: string, since: number): CameIn[] | undefined {
  return state().cameIn?.(sessionId, since);
}

/**
 * What else ends when the user stops a session. FORK 2026-12-23 (bug-log `stop-lost-at-restart`): a Stop typed on a channel looks
 * for a run at work, and recovery's run is none while it still waits or prepares itself. Nor did that Stop reach the prompt ledger,
 * which then sent the prompt that the restart had cut again (bug-log `stopped-prompt-sent-again`).
 */
export function onSessionStop(then: Pick<ReattachState, "stopRuns" | "settlePrompts">): void {
  Object.assign(state(), then);
}

/**
 * The user has stopped the run of this session that started then. FORK 2026-12-23 (bug-log `stop-lost-at-restart`): the session
 * store says so a moment later. Recovery, which came in that moment, still read `running` and began the stopped work again.
 */
export function wasRunStopped(sessionKey: string, startedAt: number | undefined): boolean {
  const at = state().stoppedAt?.get(sessionKey);
  return at !== undefined && at >= (startedAt ?? 0);
}

/**
 * Run the bridge's adoption scan (once per process; later calls share it) and wait for it, never
 * longer than `timeoutMs`: a scan that hangs costs a prompt, not the recovery.
 */
export async function awaitBridgeReattachScan(timeoutMs: number): Promise<void> {
  const scan = state().scan;
  if (!scan) {
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.resolve()
      .then(scan)
      .catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) {
    clearTimeout(timer);
  }
}

export const __testing = {
  set(sessionKey: string, entry: BridgeReattachEntry): void {
    state().pending.set(sessionKey, entry);
  },
  setScan(scan: (() => Promise<unknown>) | undefined): void {
    state().scan = scan;
  },
  endSubagentTurn(sessionKey: string): void {
    (state().endedSubagentTurns ??= new Set()).add(sessionKey);
  },
  setStop(stop: ((sessionKey: string) => void) | undefined): void {
    state().stop = stop;
  },
  setCameIn(cameIn: ReattachState["cameIn"]): void {
    state().cameIn = cameIn;
  },
  reset(): void {
    state().stoppedAt = undefined;
    state().stopRuns = undefined;
    state().settlePrompts = undefined;
    state().pending.clear();
    state().scan = undefined;
    state().endedSubagentTurns = undefined;
    state().stop = undefined;
    state().cameIn = undefined;
  },
};
