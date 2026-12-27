/**
 * FORK 2026-10-09: `fractal.gate` and `fractal.ledger` (Fractal v2 charter, contracts C1 and C3).
 *
 * `fractal.gate`: should a background Fractal fire for this turn? Rules always, Jev when a token exists. It never fails
 * the call: any internal error answers `fire: true` (a missed reflection costs more than a spare one).
 * `fractal.ledger`: the rows the bridge wrote for finished Fractal runs, newest last, for the card's ✓/✗.
 *
 * Both are core methods, not plugin ones, so the page and the bridge reach them with no plugin opt-in, and both are READ
 * scope: the gate asks Jev a question but changes nothing, and the ledger is a file read. The plugin keeps its own
 * `fractal.byRunId/stats/feed/status/suspend/resume` names; these two do not collide with them.
 *
 * 2026-10-25: the served gate also logs every decision to `data/fractal/gate.jsonl` and offers a few skipped turns to
 * its tutor (`infra/fractal/gate-tutor.ts`), after the answer is sent. Only the production handlers carry the log;
 * `createFractalHandlers()` with no `gateLog` writes nothing, so a test never touches the real state folder.
 *
 * 2026-10-25: `fractal.clientLog`. The page decides when a reflection fires (tinker-ui fractal-defer.ts: it waits for
 * the task's long jobs and background tasks), and that decision only reached the browser console. The page now reports
 * each one (deferred / fired / task-over) and this writes it to the journal as one `[fractal-client]` line. WRITE scope,
 * like `logs.ingest`: it is the client writing into the gateway's log.
 *
 * 2026-12-13: `fractal.clientLog` also writes each decision, with the prompt runs a fire covers, to
 * `data/fractal/decisions.jsonl`, and `fractal.promptStates` reads that record (with the gate's log) back for the page:
 * every owner prompt then shows what happened to its Fractal after a reload (infra/fractal/prompt-state.ts). Only the
 * production handlers write it, like the gate's log.
 *
 * 2026-12-17: `fractal.clientLog` also takes an `arc` record (tinker-ui fractal-arc.ts). A mega-chat root reflects once
 * per subject, on the answer that ends with `⟦subject:<card> final⟧`, and only on that subject's arc of messages. The
 * page decides each root run's end (fire, skip-interim, skip-unmarked) and this writes it as one `[fractal-arc]` line
 * naming the arc's messages (row key and role), so a log alone shows that one subject went in. A record with an arc
 * and no `decision` is valid; with both, both lines are written.
 *
 * 2026-12-26: `fractal.overlays`, the install's own text for the marked sections of the Fractal doctrine
 * (src/shared/fractal-overlay.ts): the page puts it into the core of each Fractal prompt. READ scope, a folder read. Only
 * the production handlers read the folder; `createFractalHandlers()` with no `overlays` answers `{}`.
 *
 * 2026-10-25: `ccBridge.backgroundTasks`, the chat's live Claude Code background tasks the page waits for and draws
 * as rows. The tinker-bridge plugin first registered it itself, but it activates on the claude-code provider after the
 * gateway built its method table, so the method was never served ("unknown method" live). The bridge now publishes
 * the lookup on BRIDGE_BACKGROUND_TASKS_SLOT and this READ handler calls it; no bridge = an empty list.
 */

import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createFractalGateAsk,
  runFractalGate,
  type FractalGateDecision,
  type FractalGateDeps,
} from "../../infra/fractal/gate-jev.js";
import {
  appendFractalJsonl,
  fractalGateRow,
  resolveFractalGateLogPath,
  resolveFractalGateReviewsPath,
} from "../../infra/fractal/gate-log.js";
import {
  createFractalGateTutor,
  FRACTAL_GATE_REVIEW_TIMEOUT_MS,
  type FractalGateReviewRun,
  type FractalGateTutor,
} from "../../infra/fractal/gate-tutor.js";
import { normalizeFractalLedgerParams, readFractalLedger } from "../../infra/fractal/ledger.js";
import { readFractalOverlays } from "../../infra/fractal/overlay.js";
import {
  noteFractalDecision,
  normalizeFractalPromptStatesParams,
  resolveFractalDecisionsPath,
  readFractalPromptStates,
} from "../../infra/fractal/prompt-state.js";
import { jevOn } from "../../infra/jev/availability.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { fractalGateReviewRun } from "./fractal-review-run.js";
import type { GatewayRequestHandlers } from "./types.js";

/** Where the gate's decisions go, and the tutor that judges a few skipped ones (2026-10-25). */
export type FractalGateLogDeps = {
  file: () => string;
  tutor?: FractalGateTutor;
  /** The tutor's model call for this config; absent = the gateway's embedded runner. */
  run?: (cfg: OpenClawConfig) => FractalGateReviewRun;
  now?: () => number;
};

export const FRACTAL_CLIENT_DECISIONS = ["deferred", "fired", "task-over", "refired"] as const;
export type FractalClientDecision = (typeof FRACTAL_CLIENT_DECISIONS)[number];

/** A value the page sent, as one journal-safe token; "?" when it sent none or the wrong type. */
function logToken(v: unknown, max = 120): string {
  return typeof v === "string" && v.trim() !== ""
    ? v
        .trim()
        .replace(/[^\w:.@/-]/g, "_")
        .slice(0, max)
    : "?";
}

function logCount(v: unknown): string {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? String(v) : "?";
}

/**
 * The journal line for one page decision (the logger adds the `[fractal-client]` prefix), or null when the decision is
 * not one of FRACTAL_CLIENT_DECISIONS.
 */
export function fractalClientLogLine(params: unknown): string | null {
  const p = (params ?? {}) as Record<string, unknown>;
  const decision = p.decision;
  if (!FRACTAL_CLIENT_DECISIONS.includes(decision as FractalClientDecision)) {
    return null;
  }
  const why = typeof p.why === "string" && p.why ? ` why=${logToken(p.why, 40)}` : "";
  return (
    `${decision as string} session=${logToken(p.sessionKey)} run=${logToken(p.parentRunId)}` +
    ` longjobs=${logCount(p.longjobs)} background=${logCount(p.background)}` +
    ` page=${logToken(p.pageId, 40)}${why}`
  );
}

const fractalClientLog = createSubsystemLogger("fractal-client");

export const FRACTAL_ARC_DECISIONS = ["fire", "skip-interim", "skip-unmarked"] as const;
/** Messages named on one `[fractal-arc]` line; the rest are counted. */
export const FRACTAL_ARC_LOG_MAX_MESSAGES = 120;

/**
 * The `[fractal-arc]` journal line for the page's `arc` record (the logger adds the prefix), or null when it has none
 * or its decision is not one of FRACTAL_ARC_DECISIONS. `msgs` lists `<row key>:<role>` oldest first.
 */
export function fractalArcLogLine(params: unknown): string | null {
  const p = (params ?? {}) as Record<string, unknown>;
  const arc = (p.arc && typeof p.arc === "object" ? p.arc : null) as Record<string, unknown> | null;
  if (
    !arc ||
    !FRACTAL_ARC_DECISIONS.includes(arc.decision as (typeof FRACTAL_ARC_DECISIONS)[number])
  ) {
    return null;
  }
  const messages = (Array.isArray(arc.messages) ? arc.messages : []).filter(
    (m): m is Record<string, unknown> => !!m && typeof m === "object",
  );
  const keyTokens = messages.map((m) => logToken(m.key, 40));
  const entries = messages.map((m, i) => `${keyTokens[i]}:${logToken(m.role, 12)}`);
  const shown = entries.slice(0, FRACTAL_ARC_LOG_MAX_MESSAGES);
  const more = entries.length - shown.length;
  const keys = keyTokens.length ? `${keyTokens[0]}..${keyTokens[keyTokens.length - 1]}` : "-";
  const subject = typeof arc.subject === "string" && arc.subject ? logToken(arc.subject, 40) : "-";
  return (
    `session=${logToken(p.sessionKey)} run=${logToken(p.parentRunId)} subject=${subject}` +
    ` decision=${arc.decision as string} messages=${entries.length} keys=${keys}` +
    ` rows=${logCount(arc.rowsRead)} page=${logToken(p.pageId, 40)}` +
    (entries.length ? ` msgs=${shown.join(",")}${more > 0 ? `,+${more}more` : ""}` : "")
  );
}

const fractalArcLog = createSubsystemLogger("fractal-arc");

/** Must equal `BRIDGE_BACKGROUND_TASKS_SLOT` in extensions/tinkerclaw-tinker-bridge/src/background-tasks.ts. */
export const BRIDGE_BACKGROUND_TASKS_SLOT = "openclaw.bridgeBackgroundTasks";

type BackgroundTasksLookup = (sessionKey: string) => unknown[];

function bridgeBackgroundTasks(): BackgroundTasksLookup | undefined {
  const seam = (globalThis as Record<symbol, unknown>)[Symbol.for(BRIDGE_BACKGROUND_TASKS_SLOT)];
  return typeof seam === "function" ? (seam as BackgroundTasksLookup) : undefined;
}

/** The tutor is on unless `fork.cognitive.fractalGateReview` is "disabled". */
export function fractalGateReviewOn(cfg: OpenClawConfig | undefined): boolean {
  return cfg?.fork?.cognitive?.fractalGateReview !== "disabled";
}

export function createFractalHandlers(
  deps: {
    gate?: FractalGateDeps;
    ledgerFile?: () => string | undefined;
    gateLog?: FractalGateLogDeps;
    /** Where `fractal.clientLog` writes; the gateway's journal by default. */
    clientLog?: (line: string) => void;
    /** Where its `[fractal-arc]` lines go (2026-12-17); the gateway's journal by default. */
    arcLog?: (line: string) => void;
    /** 2026-12-13: the decision record (`decisions.jsonl`) and the gate log `fractal.promptStates` reads. Absent: the
     *  page's decisions are not recorded and the states are read from the default paths. */
    decisions?: { file: () => string; gateFile?: () => string };
    /** The bridge's background-task lookup; the published slot by default. */
    backgroundTasks?: () => BackgroundTasksLookup | undefined;
    /** 2026-12-26: the install's doctrine sections for `fractal.overlays`; absent, it answers `{}`. */
    overlays?: () => Record<string, string>;
  } = {},
): GatewayRequestHandlers {
  let gateDeps = deps.gate;
  const log = deps.gateLog;
  return {
    "fractal.gate": async ({ params, respond, context }) => {
      gateDeps ??= { ask: createFractalGateAsk(), jevOn };
      // Read after the decision; the answer goes out first and the log and the tutor follow it.
      let decided: FractalGateDecision | undefined;
      const result = await runFractalGate(
        params,
        log ? { ...gateDeps, onDecision: (d) => (decided = d) } : gateDeps,
      );
      respond(true, result);
      if (!log || !decided) {
        return;
      }
      const row = fractalGateRow(decided, (log.now ?? Date.now)());
      void appendFractalJsonl(log.file(), row);
      if (row.fire || !log.tutor) {
        return;
      }
      const cfg = context?.getRuntimeConfig?.();
      if (cfg && fractalGateReviewOn(cfg)) {
        log.tutor.observe(
          row,
          (log.run ?? ((c) => fractalGateReviewRun(c, FRACTAL_GATE_REVIEW_TIMEOUT_MS)))(cfg),
        );
      }
    },
    "fractal.overlays": ({ respond }) => {
      let overlays: Record<string, string> = {};
      try {
        overlays = deps.overlays?.() ?? {};
      } catch {
        /* unreadable: every section keeps its neutral text */
      }
      respond(true, { overlays });
    },
    "fractal.ledger": async ({ params, respond }) => {
      const p = normalizeFractalLedgerParams(params);
      try {
        const file = deps.ledgerFile?.();
        respond(true, await readFractalLedger({ ...p, ...(file ? { file } : {}) }));
      } catch (err) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            `fractal ledger unreadable: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    },
    "fractal.clientLog": ({ params, respond }) => {
      const line = fractalClientLogLine(params);
      const arcLine = fractalArcLogLine(params);
      if (!line && !arcLine) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `decision must be one of ${FRACTAL_CLIENT_DECISIONS.join(", ")}, or arc.decision one of ${FRACTAL_ARC_DECISIONS.join(", ")}`,
          ),
        );
        return;
      }
      if (arcLine) {
        (deps.arcLog ?? ((l) => fractalArcLog.info(l)))(arcLine);
      }
      if (!line) {
        respond(true, { ok: true });
        return;
      }
      (deps.clientLog ?? ((l) => fractalClientLog.info(l)))(line);
      if (deps.decisions) {
        const p = (params ?? {}) as Record<string, unknown>;
        void noteFractalDecision(
          {
            decision: p.decision as FractalClientDecision,
            sessionKey: typeof p.sessionKey === "string" ? p.sessionKey : "",
            parentRunId: typeof p.parentRunId === "string" ? p.parentRunId : "",
            ...(Array.isArray(p.aliases) ? { aliases: p.aliases as string[] } : {}),
            ...(Array.isArray(p.runs) ? { runs: p.runs as string[] } : {}),
            ...(typeof p.why === "string" ? { why: p.why } : {}),
            source: "page",
          },
          deps.decisions.file(),
        );
      }
      respond(true, { ok: true });
    },
    "fractal.promptStates": ({ params, respond }) => {
      const { runIds } = normalizeFractalPromptStatesParams(params);
      try {
        respond(
          true,
          readFractalPromptStates({
            runIds,
            ...(deps.decisions ? { decisionsFile: deps.decisions.file() } : {}),
            ...(deps.decisions?.gateFile ? { gateFile: deps.decisions.gateFile() } : {}),
          }),
        );
      } catch (err) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            `fractal prompt states unreadable: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    },
    "ccBridge.backgroundTasks": ({ params, respond }) => {
      const sessionKey = (params as { sessionKey?: unknown } | undefined)?.sessionKey;
      if (typeof sessionKey !== "string" || !sessionKey.trim()) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "sessionKey is required"));
        return;
      }
      const lookup = (deps.backgroundTasks ?? bridgeBackgroundTasks)();
      respond(true, { jobs: lookup ? lookup(sessionKey.trim()) : [] });
    },
  };
}

export const fractalHandlers: GatewayRequestHandlers = createFractalHandlers({
  decisions: { file: () => resolveFractalDecisionsPath() },
  overlays: () => readFractalOverlays(),
  gateLog: {
    file: () => resolveFractalGateLogPath(),
    tutor: createFractalGateTutor({
      save: (row) => appendFractalJsonl(resolveFractalGateReviewsPath(), row),
    }),
  },
});
