/**
 * FORK 2026-12-11 (gateway routes): GET /api/gantt/area/<area>?range=<range>, the per-area Gantt feed of the mega-chat.
 *
 * One implementation for both servers that serve the page: the owner's page server (scripts/tinker-prod-ui.mjs) and
 * the gateway (gateway-routes.ts of this plugin). Each server says who may read (its own opt-in, its own page check,
 * its own owner proof); this module does the order of the checks, the validation and the streaming, so both answer
 * the same status codes, headers and bytes.
 *
 * Snapshots: <root>/<area>/<range>.json, written atomically by gantt/gantt_area_update.py. Read-only here.
 * Order of answers: closed (403) → not GET (405) → not the page (403) → not the owner (403) → bad area or range (400)
 * → no such regular file, or a symlink (404) → the file (200).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

export const GANTT_AREA_RANGES = new Set(["all", "today", "3d", "week"]);
export const GANTT_AREA_ACTION = "gantt-area";
const AREA_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PRIVATE = "Area history is private to the owner desk";
const UNAVAILABLE = "Area history is unavailable";

/** Where the snapshots live for a home directory. */
export function ganttAreaDir(home = os.homedir()) {
  return path.join(home, ".openclaw", "data", "megachat-gantt");
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

/**
 * Answer one request for an area's snapshot.
 *   area: the path part after /api/gantt/area/ (validated here).
 *   opts.root: the snapshots directory (ganttAreaDir()).
 *   opts.open(req) -> boolean: this server serves area history to this request at all (opt-in, plugin on, not a hive,
 *     no seat).
 *   opts.pageCaller(req) -> boolean: the request comes from this server's page (its action header and host rules).
 *     A Sec-Fetch-Site other than same-origin is refused here as well.
 *   opts.owner(req) -> boolean | Promise<boolean>: the caller is the owner.
 *   opts.log(line, err?): an unexpected read failure.
 */
export async function handleGanttArea(area, url, req, res, opts) {
  const { root, open, pageCaller, owner, log = () => {} } = opts;
  if (!open(req)) {
    return sendJson(res, 403, { error: PRIVATE });
  }
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return sendJson(res, 405, { error: "Method not allowed" });
  }
  const site = req.headers["sec-fetch-site"];
  if (!pageCaller(req) || (site !== undefined && site !== "same-origin")) {
    return sendJson(res, 403, { error: "Not from this page" });
  }
  if (!(await owner(req))) {
    return sendJson(res, 403, { error: PRIVATE });
  }
  const range = url.searchParams.get("range") ?? "all";
  if (!AREA_RE.test(area) || !GANTT_AREA_RANGES.has(range)) {
    return sendJson(res, 400, { error: "Invalid area or range" });
  }

  try {
    const real = await fs.promises.realpath(root);
    const file = path.join(real, area, `${range}.json`);
    if ((await fs.promises.realpath(file)) !== file) {
      return sendJson(res, 404, { error: UNAVAILABLE });
    }
    // Stat and stream one open file. The indexer can replace the snapshot during a download.
    const handle = await fs.promises.open(file, fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        return sendJson(res, 404, { error: UNAVAILABLE });
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": stat.size,
        "Cache-Control": "private, no-store",
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
      });
      await pipeline(handle.createReadStream(), res);
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (res.destroyed) {
      return;
    }
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR" || err?.code === "ELOOP") {
      return sendJson(res, 404, { error: UNAVAILABLE });
    }
    log("Could not serve area history", err);
    if (res.headersSent) {
      res.destroy();
    } else {
      sendJson(res, 500, { error: "Could not read area history" });
    }
  }
}
