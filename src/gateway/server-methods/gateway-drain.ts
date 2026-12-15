// FORK 2026-09-29 (TINKER_UI_DESIGN_BIBLE/lifecycles.md L4b) — `gateway.drain` / `gateway.drainRelease`.
//
// The restart skill calls `gateway.drain` BEFORE it stops the gateway: every live turn is brought
// to its next model-call boundary and held (infra/restart-drain.ts), with no systemd stop timeout
// in the way, so a long thinking call is never cut. The close handler then finds everything held
// and stops at once. `gateway.drainRelease` calls the restart off: every held turn goes on as if
// nothing had happened.
import { drainForRestart, releaseRestartDrain } from "../../infra/restart-drain.js";
import { isGatewayShuttingDown } from "../gateway-shutdown-state.js";
import { noteRestartReason } from "../restart-notice.js";
import type { GatewayRequestHandlers } from "./types.js";

// FORK 2026-12-11: a drain that no stop follows (the restart script died after `gateway.drain`)
// is released by itself, so held turns never stay frozen for ever.
const DEFAULT_HOLD_MAX_MS = 300_000;

function holdMaxMs(): number {
  const raw = process.env.OPENCLAW_RESTART_DRAIN_HOLD_MAX_MS;
  const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_HOLD_MAX_MS;
}

let holdTimer: ReturnType<typeof setTimeout> | undefined;

function clearHoldTimer(): void {
  if (holdTimer) {
    clearTimeout(holdTimer);
    holdTimer = undefined;
  }
}

const DEFAULT_BUDGET_MS = 10 * 60_000;
const MAX_BUDGET_MS = 30 * 60_000;

export const gatewayDrainHandlers: GatewayRequestHandlers = {
  "gateway.drain": async ({ params, respond, context }) => {
    const p = params as { budgetMs?: unknown; reason?: unknown } | undefined;
    const raw = p?.budgetMs;
    const budgetMs =
      typeof raw === "number" && Number.isFinite(raw)
        ? Math.min(MAX_BUDGET_MS, Math.max(0, Math.floor(raw)))
        : DEFAULT_BUDGET_MS;
    // The reason shows in each paused chat's restart notice (restart-notice.ts).
    if (typeof p?.reason === "string") {
      noteRestartReason(p.reason);
    }
    const result = await drainForRestart(budgetMs);
    clearHoldTimer();
    const delayMs = holdMaxMs();
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      if (isGatewayShuttingDown()) {
        // The stop did come and the close is running: releasing now would let held turns go on
        // only to be cut by the exit.
        return;
      }
      noteRestartReason(undefined);
      void releaseRestartDrain();
      context.logGateway.warn(
        `restart drain released: no stop came within ${Math.round(delayMs / 1000)} s of gateway.drain; held turns go on`,
      );
    }, delayMs);
    holdTimer.unref?.();
    respond(true, result, undefined);
  },
  "gateway.drainRelease": async ({ respond }) => {
    clearHoldTimer();
    noteRestartReason(undefined);
    await releaseRestartDrain();
    respond(true, { released: true }, undefined);
  },
};
