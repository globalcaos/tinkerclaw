import { isGatewayShuttingDown } from "../gateway/gateway-shutdown-state.js";
import { isGatewayDraining } from "../process/command-queue.js";

/**
 * FORK 2026-12-23 (bug-log `cut-job-filed-as-done`): is this gateway on its way down? It refuses new runs and ends the ones at
 * work, so a run that fails now has been cut. A job that stays marked as running, or due, is run by the next gateway.
 */
export function isGatewayGoingDown(): boolean {
  return isGatewayDraining() || isGatewayShuttingDown();
}
