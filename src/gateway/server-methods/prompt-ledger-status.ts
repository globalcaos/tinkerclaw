// FORK 2026-12-11 (TINKER_UI_DESIGN_BIBLE/lifecycles.md "Prompts owed a reply (the ledger)") —
// `promptLedger.status`, read-only: the open entries of the prompt ledger, counts by state, and the
// counters since this boot (accepted, settled by outcome, re-dispatched). The instrument of the
// restart proof: before a stop and after the boot replay, it says what is still owed.
import { getPromptLedger } from "../prompt-ledger.js";
import type { GatewayRequestHandlers } from "./types.js";

export const promptLedgerStatusHandlers: GatewayRequestHandlers = {
  "promptLedger.status": ({ respond }) => {
    respond(true, getPromptLedger().status(), undefined);
  },
};
