/**
 * FORK 2026-11-29: `diag.sideRuns` — what the side-run governor did (src/infra/side-run-governor.ts).
 *
 * Per kind: requested, granted at once, granted after a hold, held, dropped, withdrawn by the caller's clock, released
 * by a restart drain, leases the governor had to release, total and worst wait. Also what waits and runs now, the owner
 * turns being prepared, how many owner turns began while a side run was running, the last hold's reason, the last
 * pressure reading and the settings in force.
 */
import { sideRunSnapshot } from "openclaw/plugin-sdk/fork-side-runs";
import type { OpenClawPluginApi } from "../api.js";

export function registerSideRunsMethod(api: OpenClawPluginApi): void {
  api.registerGatewayMethod(
    "diag.sideRuns",
    async ({ respond }) => {
      try {
        respond(true, sideRunSnapshot());
      } catch (err) {
        respond(false, undefined, {
          code: "UNAVAILABLE",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
    { scope: "operator.read" },
  );
}
