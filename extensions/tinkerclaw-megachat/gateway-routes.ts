// FORK 2026-12-11 (gateway routes): the mega-chat's page APIs served by the gateway itself.
//
// The page asks its own origin for GET /api/pending, POST /api/pending/{answer,read,receipt,dismiss}, GET /api/tasks,
// POST /api/tasks/{seen,dismiss,restore,discussed} and GET /api/gantt/area/<area>. Until now only the owner's page server (scripts/tinker-prod-ui.mjs) answered them, so an
// install whose page comes from the gateway (tinkerclaw-tinker's /tinker/ route; a hosted agent whose page and /api/*
// are proxied to the gateway port) got 404: no decision cards, no per-area Gantt. These routes run the same code as
// the page server (lib/pending-decisions.mjs createPendingApi, lib/gantt-area-route.mjs) on the same files.
//
// Desk file: the one tinkerclaw-tinker's /tinker/api/ui-state writes. X-Tinker-Seat names a seat →
// ~/.openclaw/data/seats/<seat>/tinker-ui-state.json; none → ~/.openclaw/data/tinker-ui-state.json, unless
// TINKER_REQUIRE_SEAT=1 (hive), where the pending routes answer 400. The decisions sit beside it (pending-decisions/).
//
// Auth: as tinkerclaw-tinker's /tinker/api/*. The route is auth "gateway" (Bearer checked by the gateway first),
// or "plugin" when gateway.controlUi.dangerouslyDisableDeviceAuth is on; in both cases the handler itself wants the
// house token, as Bearer or as the door's tinker_gateway cookie (that cookie is scoped to /tinker, so the page sends
// its token as Bearer on these calls). Missing or wrong → 401 {"error":"unauthorized"}.
//
// The per-area Gantt is owner-only history, closed unless the gateway runs with TINKER_OWNER_AREA_HISTORY=1 (the
// same opt-in as the page server) or this plugin's setting `areaGantt` is true (a hosted agent's environment is fixed
// when its container is made; its config is not). Here the owner is the house-token holder on a desk with no seat in a non-hive
// install: the gateway has no phone-door device enrollment to check.
//
// Pushes: the gateway has no /api/ui-events stream (that is the page server's), so no `pending` event reaches a
// gateway-served page; the page re-reads GET /api/pending every 20 s and on focus or showing again.
//
// Collision: the registry keeps the first owner of a path. Another plugin already on one of these paths makes the
// registry log an error and skip ours for that path (no replaceExisting). The page server is a separate process on its
// own port and never forwards /api/pending to the gateway, so on the owner's machine its routes keep answering.
//
// FORK 2026-12-11 (tasks panel): GET /api/tasks and POST /api/tasks/{seen,dismiss,restore,discussed} the same way
// (lib/task-cards-api.mjs createTasksApi, the same desk, auth and seat); the board sits beside the desk file
// (task-cards/). No store yet: 200 and an empty board. No push here either; the page re-reads every 20 s.

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { GANTT_AREA_ACTION, ganttAreaDir, handleGanttArea } from "./lib/gantt-area-route.mjs";
import { createPendingApi, type PendingApi } from "./lib/pending-decisions.mjs";
import { createTasksApi, type TasksApi } from "./lib/task-cards-api.mjs";

export const PENDING_PATHS = [
  "/api/pending",
  "/api/pending/answer",
  "/api/pending/read",
  // FORK 2026-12-13 (response receipts): his glimpse and Read tick on a report.
  "/api/pending/receipt",
  "/api/pending/dismiss",
] as const;
export const TASKS_PATHS = [
  "/api/tasks",
  "/api/tasks/seen",
  "/api/tasks/dismiss",
  "/api/tasks/restore",
  "/api/tasks/discussed",
  // FORK 2026-12-12 (mega-chat reminder): the per-area Auto-remind switch (lib/task-cards-api.mjs).
  "/api/tasks/reminder",
] as const;
export const GANTT_AREA_PREFIX = "/api/gantt/area";

const SEAT_HEADER = "x-tinker-seat";
const GATEWAY_COOKIE = "tinker_gateway";

/** Same rule as src/shared/hivemind-seats.ts sanitizeSeatId (a plugin cannot import gateway code). */
export function sanitizeSeat(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const id = raw.trim();
  if (!id || id.length > 80 || id === "." || id === "..") {
    return null;
  }
  if (id.includes("/") || id.includes("\\") || id.includes("..")) {
    return null;
  }
  return /^[A-Za-z0-9._:-]+$/.test(id) ? id : null;
}

function seatOf(req: IncomingMessage): string | null {
  const raw = req.headers[SEAT_HEADER];
  return sanitizeSeat(Array.isArray(raw) ? raw[0] : raw);
}

/** The desk file of a seat (null = the owner desk), or null when a hive refuses a seat-less request. */
export function deskFileForSeat(seat: string | null, home = os.homedir()): string | null {
  const data = path.join(home, ".openclaw", "data");
  if (seat) {
    return path.join(data, "seats", seat, "tinker-ui-state.json");
  }
  return process.env.TINKER_REQUIRE_SEAT === "1" ? null : path.join(data, "tinker-ui-state.json");
}

function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i >= 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function presentedToken(req: IncomingMessage): string | null {
  const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (bearer) {
    return bearer;
  }
  return cookieValue(
    typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
    GATEWAY_COOKIE,
  );
}

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function unauthorized(res: ServerResponse): true {
  res.statusCode = 401;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ error: "unauthorized" }));
  return true;
}

type GatewayConfig = {
  gateway?: { auth?: { token?: unknown }; controlUi?: { dangerouslyDisableDeviceAuth?: unknown } };
};

export function registerGatewayRoutes(api: OpenClawPluginApi): void {
  // A host whose plugin API has no HTTP routes (an older OpenClaw, a test double) keeps the contracts and the wake;
  // only the page server can then serve the cards and the Gantt.
  if (typeof api.registerHttpRoute !== "function") {
    (api.logger ?? console).warn?.(
      "[megachat] no registerHttpRoute on this host: gateway routes not registered",
    );
    return;
  }
  const cfg = (api.config ?? {}) as GatewayConfig;
  const areaGanttOn = (api.pluginConfig as { areaGantt?: unknown } | undefined)?.areaGantt === true;
  // The house token, read as tinkerclaw-tinker reads it (a SecretRef object is not a string: then the env var).
  const configToken = cfg.gateway?.auth?.token;
  const houseToken =
    typeof configToken === "string" && configToken
      ? configToken
      : (process.env.OPENCLAW_GATEWAY_TOKEN ?? "");
  const auth = cfg.gateway?.controlUi?.dangerouslyDisableDeviceAuth === true ? "plugin" : "gateway";
  const hasHouseToken = (req: IncomingMessage) => {
    const t = presentedToken(req);
    return Boolean(t && houseToken && sameToken(t, houseToken));
  };
  const log = api.logger ?? { info: console.log, warn: console.warn, error: console.error };

  // Made on the first request: a registry rebuilt without traffic leaves no timer behind.
  let pending: PendingApi | null = null;
  const pendingApi = () =>
    (pending ??= createPendingApi({
      deskFileForSeat: (seat) => deskFileForSeat(seat),
      seatOf,
      log: (line) => log.info?.(line),
    }));

  let tasks: TasksApi | null = null;
  const tasksApi = () =>
    (tasks ??= createTasksApi({
      deskFileForSeat: (seat) => deskFileForSeat(seat),
      seatOf,
      log: (line) => log.info?.(line),
    }));

  for (const routePath of PENDING_PATHS) {
    api.registerHttpRoute({
      path: routePath,
      auth,
      match: "exact",
      handler: async (req, res) => {
        if (!hasHouseToken(req)) {
          return unauthorized(res);
        }
        const url = new URL(req.url ?? "/", "http://gateway.local");
        return pendingApi().handle(req, res, url);
      },
    });
  }

  for (const routePath of TASKS_PATHS) {
    api.registerHttpRoute({
      path: routePath,
      auth,
      match: "exact",
      handler: async (req, res) => {
        if (!hasHouseToken(req)) {
          return unauthorized(res);
        }
        const url = new URL(req.url ?? "/", "http://gateway.local");
        return tasksApi().handle(req, res, url);
      },
    });
  }

  api.registerHttpRoute({
    path: GANTT_AREA_PREFIX,
    auth,
    match: "prefix",
    handler: async (req, res) => {
      if (!hasHouseToken(req)) {
        return unauthorized(res);
      }
      const url = new URL(req.url ?? "/", "http://gateway.local");
      const lead = `${GANTT_AREA_PREFIX}/`;
      if (!url.pathname.startsWith(lead)) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Not found" }));
        return true;
      }
      await handleGanttArea(url.pathname.slice(lead.length), url, req, res, {
        root: ganttAreaDir(),
        open: (r) =>
          (process.env.TINKER_OWNER_AREA_HISTORY === "1" || areaGanttOn) &&
          process.env.TINKER_REQUIRE_SEAT !== "1" &&
          r.headers[SEAT_HEADER] === undefined,
        // The token is the credential here; the action header still forces a preflight on a cross-site call.
        pageCaller: (r) => r.headers["x-tinker-action"] === GANTT_AREA_ACTION,
        owner: (r) => hasHouseToken(r),
        log: (line, err) => log.error?.(`[megachat] ${line}: ${String(err)}`),
      });
      return true;
    },
  });
  log.info?.(
    `[megachat] gateway routes registered (${auth} auth): /api/pending*, /api/tasks*, /api/gantt/area/*`,
  );
}
