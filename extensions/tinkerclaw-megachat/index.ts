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
//   - gateway-routes.ts: the same /api/pending* and /api/gantt/area/* served by the gateway, for a page the gateway
//     serves (lib/gantt-area-route.mjs is the area feed's one handler, shared with the page server);
//   - lib/ticket-coordination.mjs: which tickets of an area are busy at once;
//   - gantt/: the per-area Gantt feed (default off; gantt/AREA-FEED.md).
//   - wake-rearm.ts: at gateway start, arms again the ticket wakes a reboot or a crash killed (`rearm`);
//     systemd/ticket-wake-rearm.service does the same once per boot.
//   - lib/megachat-reminder.mjs: reminds an idle root chat of its dropped asks (per-area switch, daytime, hourly);
//     since 2026-12-14 every fire is a stuck sweep (lib/stuck-guard.mjs).
//   - stuck-guard-hooks.ts: keeps tasks from getting stuck (claims checked when a ticket wakes its butler, a silent
//     ticket woken once, a failed ticket resumed once, a silent root's started work said in its chat).
// The page's mega-chat views (cards, report acts, ticket heads, Gantt button) are part of the Tinker UI; with this
// plugin disabled their data routes answer "off" and the contracts stop.
//
// HOST SEAMS kept in the host: src/gateway/tab-chain-contract.ts lets an area's root and its tickets talk
// (`isTicketOf`, the same reading as butler-contract.ts), and the wake uses the conversation-loop skill's
// wake-on-finish.mjs from the TinkerClaw checkout.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { isPayPerTokenModel } from "openclaw/plugin-sdk/fork-thalamus";
import { callGateway } from "openclaw/plugin-sdk/testing";
import { areaNotesBlock } from "./area-notes.js";
import {
  butlerContractFor,
  defaultTicketToolPath,
  readAreaView,
  readDesk,
  rootAreaOf,
  ticketContractFor,
} from "./butler-contract.js";
import { registerGatewayRoutes } from "./gateway-routes.js";
import { startReminderLoop } from "./lib/megachat-reminder.mjs";
import { nodeCommand } from "./lib/node-command.mjs";
import { createLiveness } from "./lib/task-cards-api.mjs";
import { registerStuckGuard } from "./stuck-guard-hooks.js";
import { findTicketCli, rearmTicketWakes } from "./wake-rearm.js";

// FORK 2026-12-22 (docket clearing, owner 2026-12-22 09:19): when a ticket's turn ends, its area's Docket is cleared
// on proof (cli/docket-clear.mjs run; an area writes only when switched on, else the pass only reports). Detached, at
// most once per area every 5 minutes; the CLI's own lock stops two passes at once. A nightly timer runs every area.
const CLEAR_EVERY_MS = 5 * 60_000;
const lastClear = new Map<string, number>();
function runDocketClear(
  areaId: string,
  log: { info?: (s: string) => void; warn?: (s: string) => void },
): void {
  const now = Date.now();
  if (now - (lastClear.get(areaId) ?? 0) < CLEAR_EVERY_MS) {
    return;
  }
  lastClear.set(areaId, now);
  // Beside the ticket tool: this code runs as a chunk at the top of dist/ (bug-log `wake-rearm-path-in-a-build`).
  const ticket = findTicketCli();
  const cli = ticket ? path.join(path.dirname(ticket), "docket-clear.mjs") : "";
  if (!cli || !fs.existsSync(cli)) {
    log.warn?.(`[docket-clear] ${cli} missing`);
    return;
  }
  try {
    const child = spawn(process.execPath, [cli, "run", "--area", areaId], {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", (e) => log.warn?.(`[docket-clear] ${areaId}: ${e?.message ?? e}`));
    child.unref();
    log.info?.(`[docket-clear] pass started area=${areaId}`);
  } catch (e) {
    log.warn?.(`[docket-clear] ${areaId}: ${(e as Error)?.message ?? e}`);
  }
}

// FORK 2026-12-12 (mega-chat reminder): one loop per process; a registry rebuild calls register() again.
const REMINDER_LOOP = Symbol.for("openclaw.tinkerclaw-megachat.reminder-loop");

/**
 * Said after the owner's words in an area root's turn (the long contract comes before them). 2026-12-17: the
 * exploration gate never sees Claude Code's Bash, so a read before the hand-over is asked only on `exec`.
 */
export const ROOT_FRONT_DESK =
  "<megachat_front_desk>For work that needs a ticket: on Claude Code (shell tool `Bash`) your first tool call is the hand-over, no read before it; on `exec`, one native read of a handoff input first. Then delegate or send immediately. On receipt, reply with the ticket and end. Leave sweeps for maintenance and ticket wakes. Follow all required checks and approvals.</megachat_front_desk>";

/** A tool call that starts a sub-agent: the native spawn tool, or the shell helper that does the same. */
// oxlint-disable-next-line typescript-eslint/no-explicit-any
export function isSubagentSpawn(event: any): boolean {
  const name = String(event?.toolName ?? "");
  if (name === "sessions_spawn") {
    return true;
  }
  if (name !== "exec" && name !== "bash" && name !== "Bash") {
    return false;
  }
  const command = String(event?.params?.command ?? event?.args?.command ?? "");
  return /openclaw-spawn-subagent\.mjs/.test(command);
}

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
        const notes = desk ? areaNotesBlock(desk.path, ticket.areaId) : "";
        return { prependContext: notes ? `${ticket.block}\n\n${notes}` : ticket.block };
      }
      log.info?.(
        `[butler] contract kind=butler area=${contract.areaId} tickets=${contract.tickets} sheet=${contract.sheet} source=before_prompt_build/${trigger || "none"}`,
      );
      if (contract.inChain) {
        log.warn?.(
          `[butler] ${sessionKey} is the root of area ${contract.areaId} and also an end of a master-slave chain; both contracts injected`,
        );
      }
      // FORK 2026-12-19 (13:32: "/clear … not summary, not eviction, just clear"): the summary carry
      // of 12-17 (clear-carry.ts) is gone. A cleared root starts from its contract, its notes and his words.
      const notes = desk ? areaNotesBlock(desk.path, contract.areaId) : "";
      const prependContext = notes ? `${contract.block}\n\n${notes}` : contract.block;
      // FORK 2026-12-15: the front-desk rule again AFTER his words. A model reads the end of the prompt last and
      // weighs it most; the long contract sits before his ask (Astra 6.3 read 10-29 files per ask in one area root).
      return { prependContext, appendContext: ROOT_FRONT_DESK };
    },
    { priority: 30 },
  );
  // FORK 2026-12-15: an empty tool path made every contract null without a word for four days (12-11 to 12-15).
  const ticketTool = defaultTicketToolPath();
  if (ticketTool) {
    log.info?.(`[megachat] butler and ticket contracts registered (ticket tool ${ticketTool})`);
  } else {
    log.warn?.(
      "[megachat] ticket tool openclaw-ticket.mjs NOT FOUND: no area root gets its butler contract and no ticket its block (set OPENCLAW_TICKET_BIN)",
    );
  }

  // FORK 2026-12-15 (standing order of 2026-12-13 16:25, now in code): a sub-agent spawned from an area's root chat
  // wakes that chat at each finish and holds it while the owner types (one area root, 12-15 morning: 42 such wakes, 38.6 min).
  // The root hands work to a ticket instead. Only the root chat is refused; tickets and other chats spawn as before.
  api.on(
    "before_tool_call",
    // oxlint-disable-next-line typescript-eslint/no-explicit-any
    (event: any, ctx: any) => {
      const sessionKey: string = ctx?.sessionKey ?? "";
      if (!sessionKey || sessionKey.includes(":subagent:") || !isSubagentSpawn(event)) {
        return undefined;
      }
      const desk = readDesk();
      const view = desk ? readAreaView(desk.state, desk.requests) : null;
      const areaId = view ? rootAreaOf(view, sessionKey) : null;
      if (!areaId) {
        return undefined;
      }
      log.info?.(`[butler] refused ${event?.toolName} in root ${sessionKey} (area ${areaId})`);
      return {
        block: true,
        blockReason: `This chat is the mega-chat (root) of area ${areaId}: it does not spawn sub-agents. Hand the work to a ticket in one call: \`${nodeCommand(ticketTool || "openclaw-ticket.mjs")} delegate "<title>" <brief file> --ask "<his words>"\` (a new subject) or \`send <key> <brief file> --ask "…"\` (a ticket already on it), then reply in one or two lines.`,
      };
    },
    { priority: 30 },
  );

  // A ticket's wake that a reboot or a crash killed is armed again from its record (wake-rearm.ts says when).
  api.on("gateway_start", async () => {
    await rearmTicketWakes(log);
  });

  // FORK 2026-12-12 (mega-chat reminder): the system reminds an idle area root of its dropped asks
  // (lib/megachat-reminder.mjs says when); the owner desk only, as the contracts above.
  api.on("gateway_start", () => {
    const g = globalThis as { [REMINDER_LOOP]?: unknown };
    if (g[REMINDER_LOOP]) {
      return;
    }
    const tz = api.config?.agents?.defaults?.userTimezone;
    g[REMINDER_LOOP] = startReminderLoop({
      log: (line) => log.info?.(line),
      callGateway,
      liveness: createLiveness(),
      timeZone: tz || "Europe/Madrid",
      // FORK 2026-12-13 (standing jobs): a root pinned to a pay-per-token route is named in the reminder's headline.
      isMetered: (id) => {
        const slash = id.indexOf("/");
        return slash > 0 && isPayPerTokenModel(id.slice(0, slash), id.slice(slash + 1));
      },
      ticketCli: findTicketCli() || undefined,
    });
    log.info?.("[reminder] loop started");
  });
  // FORK 2026-12-14 (stuck guard): the hooks that keep tasks from getting stuck (stuck-guard-hooks.ts says how).
  registerStuckGuard(api, {
    log,
    callGateway,
    liveness: createLiveness(),
    ticketCli: findTicketCli() || "openclaw-ticket.mjs",
    clearArea: (areaId) => runDocketClear(areaId, log),
  });
  log.info?.("[megachat] stuck guard registered");
  registerGatewayRoutes(api);
}
