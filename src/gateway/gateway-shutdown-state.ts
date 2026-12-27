/**
 * FORK 2026-09-29 (TINKER_UI_DESIGN_BIBLE/lifecycles.md L4b) — "is this gateway shutting down?"
 *
 * The close handler disposes the agent harnesses (the cc-bridge among them) BEFORE it unsubscribes
 * from agent events, so every run it cuts emits a lifecycle `end`, and session-lifecycle-state.ts
 * stored that as `status:"done"`. Boot recovery only resumes chats still `running`, so a plain
 * restart dropped every mid-turn chat without a trace (measured 2026-09-29 21:58: a chat cut in the
 * middle of a Bash call read `done`, `abortedLastRun:false`).
 *
 * Set at SIGTERM and SIGINT, which cut turns at once (cli/gateway-cli/run-loop.ts), or else at the very start
 * of the close handler; cleared when the gateway starts again, because an in-process (SIGUSR1) restart
 * keeps this module and its state alive.
 */
let shuttingDownSince: number | null = null;
let gatewaysBegun = 0;

export function markGatewayShuttingDown(now: number = Date.now()): void {
  if (shuttingDownSince === null) {
    shuttingDownSince = now;
  }
}

export function clearGatewayShutdownState(): void {
  shuttingDownSince = null;
}

export function isGatewayShuttingDown(): boolean {
  return shuttingDownSince !== null;
}

/** A gateway begins, in a new process or in that of the last one. */
export function noteGatewayStart(): void {
  clearGatewayShutdownState();
  gatewaysBegun += 1;
}

/**
 * FORK 2026-12-23 (bug-log `cut-run-ends-after-the-next-start`): which gateway of this process is it? What a restart in the same
 * process has cut can still be ending when the next one has begun. A run that began under another number was cut.
 */
export function gatewayNumber(): number {
  return gatewaysBegun;
}
