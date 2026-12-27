/**
 * FORK: Surface the end of a long kit run back into a (possibly closed) parent
 * chat turn. Reuses the re-entry primitive from
 * src/agents/main-session-restart-recovery.ts: an agent RPC with deliver:false,
 * lane Main and an idempotencyKey → a fresh completion turn.
 * The completion message carries the __KIT_DONE__ sentinel so the
 * before_prompt_build recipe-matcher does NOT auto-seed a phantom plan (see
 * recipe-matcher guard, Task 1.5 Step 6).
 */

import crypto from "node:crypto";
import type { StepResult } from "./recipe-runner.js";

export function buildKitCompletionMessage(p: {
  kitRef: string;
  ok: boolean;
  results: StepResult[];
}): string {
  const lines = p.results.map(
    (r) => `  ${r.status === "done" ? "✓" : "✗"} ${r.title}: ${r.note ?? "(no note)"}`,
  );
  return (
    `__KIT_DONE__ Kit ${p.kitRef} ${p.ok ? "completed" : "aborted"}. Per-step results:\n` +
    lines.join("\n") +
    `\n\nIncorporate these results into your answer to the user.`
  );
}

export interface SurfaceDeps {
  callGateway: (args: { method: string; params: unknown; timeoutMs?: number }) => Promise<unknown>;
}

export async function surfaceKitOutcome(
  p: { sessionKey: string; kitRef: string; ok: boolean; results: StepResult[] },
  deps: SurfaceDeps,
): Promise<void> {
  // Completion turn — not delivered to channels, Main lane. One call per run, so the key is new each
  // time: a key made of the session and the kit would drop the end of a second run of the same kit.
  try {
    await deps.callGateway({
      method: "agent",
      params: {
        message: buildKitCompletionMessage({ kitRef: p.kitRef, ok: p.ok, results: p.results }),
        sessionKey: p.sessionKey,
        idempotencyKey: crypto.randomUUID(),
        deliver: false,
        lane: "main", // CommandLane.Main string value (confirmed: src/process/lanes.ts:2)
      },
      timeoutMs: 10_000,
    });
  } catch {
    // completion turn is best-effort; the plan board still reflects results
  }
}
