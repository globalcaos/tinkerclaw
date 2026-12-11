// FORK 2026-12-11 — the mega-chat plugin: the whole mega-chat upgrade (tickets, cards, Gantt) packaged as one
// plugin that installs, enables and disables on its own (bible §5.8BO).
//
// WHAT IT OWNS. An area's root chat (its mega-chat, the butler) routes asks to the area's other chats (its
// tickets) and judges their results; questions only the owner can answer wait on a panel of pending decisions.
//   - this entry: the butler and ticket contracts, injected each turn (butler-contract.ts; moved from the
//     prefrontal plugin, unchanged);
//   - cli/openclaw-ticket.mjs: the ticket tool (sweep, list, open, send, read, wake, need …);
//   - lib/pending-decisions.mjs: the store and HTTP API of the pending-decisions panel, which the Tinker page
//     server (scripts/tinker-prod-ui.mjs) loads from here only while this plugin is enabled;
//   - lib/ticket-coordination.mjs: which tickets of an area are busy at once;
//   - gantt/: the per-area Gantt feed (default off; gantt/AREA-FEED.md).
// The page's mega-chat views (cards, report acts, ticket heads, Gantt button) are part of the Tinker UI; with this
// plugin disabled their data routes answer "off" and the contracts stop.
//
// HOST SEAMS kept in the host: src/gateway/tab-chain-contract.ts lets an area's root and its tickets talk
// (`isTicketOf`, the same reading as butler-contract.ts), and the wake uses the conversation-loop skill's
// wake-on-finish.mjs from the TinkerClaw checkout.

import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { butlerContractFor, readDesk, ticketContractFor } from "./butler-contract.js";

export default function register(api: OpenClawPluginApi) {
  const log = api.logger ?? { info: console.log, warn: console.warn, error: console.error };

  // An area's root chat is told each turn that it routes the area's asks to its tickets and judges their results,
  // with the ticket tool and the area's tickets listed. Interactive and wake turns, never heartbeat, cron or a
  // subagent. A ticket of an area gets its own small block (file a question on the panel of pending decisions);
  // a root is never a ticket, so one desk read serves both.
  api.on(
    "before_prompt_build",
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    async (_event: any, ctx: any) => {
      const sessionKey: string = ctx?.sessionKey ?? "";
      const trigger: string = ctx?.trigger ?? "";
      if (
        !sessionKey ||
        sessionKey.includes(":subagent:") ||
        trigger === "heartbeat" ||
        trigger === "cron"
      ) {
        return {};
      }
      const desk = readDesk();
      const contract = butlerContractFor(sessionKey, desk);
      if (!contract) {
        const ticket = ticketContractFor(sessionKey, desk);
        if (!ticket) {
          return {};
        }
        log.info?.(
          `[butler] contract kind=ticket area=${ticket.areaId} source=before_prompt_build/${trigger || "none"}`,
        );
        return { prependContext: ticket.block };
      }
      log.info?.(
        `[butler] contract kind=butler area=${contract.areaId} tickets=${contract.tickets} sheet=${contract.sheet} source=before_prompt_build/${trigger || "none"}`,
      );
      if (contract.inChain) {
        log.warn?.(
          `[butler] ${sessionKey} is the root of area ${contract.areaId} and also an end of a master-slave chain; both contracts injected`,
        );
      }
      return { prependContext: contract.block };
    },
    { priority: 30 },
  );
  log.info?.("[megachat] butler and ticket contracts registered");
}
