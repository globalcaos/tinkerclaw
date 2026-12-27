import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { QueueMode } from "./queue/types.js";

/**
 * FORK 2026-12-24 (t-mxx0ssfqazlu s17, review round 2): the prompt ledger hands an overdue agent wake to a busy chat
 * as itself, under its own key, without waiting for the chat to go idle (gateway/prompt-ledger-replay.ts). Such a
 * prompt must wait for a turn of its own: it is never steered into the running turn (agent-runner.ts) and it never
 * interrupts it (get-reply-run.ts, an `interrupt` queue mode is read as `followup` for it).
 *
 * Process memory only, armed only by the ledger's replay right before its own chat.send: no wire parameter and no
 * client name reaches it. Cleared when the ledger places, settles or parks the entry (gateway/prompt-ledger.ts).
 * Shared across bundled chunks, like the follow-up queues.
 */
const HANDOVER_KEYS = resolveGlobalSingleton<Set<string>>(
  Symbol.for("openclaw.ledgerHandoverKeys"),
  () => new Set<string>(),
);

export function armLedgerHandover(key: string): void {
  HANDOVER_KEYS.add(key);
}

export function disarmLedgerHandover(key: string): void {
  HANDOVER_KEYS.delete(key);
}

export function isLedgerHandover(key: string | undefined): boolean {
  return typeof key === "string" && HANDOVER_KEYS.has(key);
}

/**
 * §2 of the round-2 review: in `interrupt` mode a new prompt clears the chat's lane and aborts the running turn
 * (get-reply-run.ts) before agent-runner ever sees it. A ledger handover must wait behind that turn instead, so for
 * it alone the mode is `followup`. Any other prompt keeps the configured settings.
 */
export function ledgerHandoverQueueSettings<T extends { mode: QueueMode }>(
  settings: T,
  messageId: string | undefined,
): T {
  return settings.mode === "interrupt" && isLedgerHandover(messageId)
    ? ({ ...settings, mode: "followup" } as T)
    : settings;
}
