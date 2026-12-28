#!/usr/bin/env node
/**
 * Loopback production Tinker UI — no Vite, no HMR reset.
 *
 * Serves tinker-ui/dist, injects __TINKER_CONFIG, proxies /tinker/api and
 * WebSocket to the gateway with Bearer, and hosts the Vite-only local APIs
 * the built client still calls at /api/* (ui-state, kit-content, save-file).
 * Bind is loopback-only. Default: http://127.0.0.1:18793/tinker/
 */
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import {
  applyPageCsp,
  BASE_CSP,
  createCspReportHandler,
  CSP_REPORT_PATH,
} from "../extensions/tinkerclaw-tinker/page-csp-api.mjs";
import { checkoutDrift } from "./lib/checkout-drift.mjs";
import { pickDiagramFile } from "./lib/diagram-file.mjs";
import { createTrailReader, jobTrailBody, shownInChat } from "./lib/longjob-trail.mjs";
import {
  AREA_BOOK_CHOICE,
  isPlainObject,
  mergeUiStatePost,
  parseBook,
  parseSeenMap,
  sanitize,
  seenRaised,
  serializeSeenMap,
  TAB_SEEN_CHOICE,
  uiStatePostError,
} from "./lib/ui-state-merge.mjs";
import { startWorkerEffortStore } from "./lib/worker-effort-store.mjs";

export { keepMissingBookFields } from "./lib/ui-state-merge.mjs";

const PORT = Number(process.env.TINKER_PROD_PORT || 18793);
const GW_HOST = process.env.TINKER_GATEWAY_HOST || "127.0.0.1";
const GW_PORT = Number(process.env.TINKER_GATEWAY_PORT || 18789);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "tinker-ui", "dist");
const HOME = os.homedir();
const LEGACY_STATE_FILE = path.join(HOME, ".openclaw", "data", "tinker-ui-state.json");
const TINKERCLAW_ROOT = path.resolve(HOME, "src/tinkerclaw");
const WORKSPACE_KITS = path.join(HOME, ".openclaw/workspace/kits");
const MAX_UI_STATE_BODY = 256 * 1024;
const NODE_BIN_DIR = path.dirname(process.execPath);
const MAX_REBUILD_LOG = 80;
const rebuildJobs = {
  fe: {
    child: null,
    status: "idle",
    startedAt: 0,
    finishedAt: 0,
    lastOutputAt: 0,
    error: "",
    log: [],
    phase: "",
  },
  be: {
    child: null,
    status: "idle",
    startedAt: 0,
    finishedAt: 0,
    lastOutputAt: 0,
    error: "",
    log: [],
    phase: "",
  },
};

function readGatewayToken() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(HOME, ".openclaw", "openclaw.json"), "utf8"));
    return resolveConfigRef(cfg?.gateway?.auth?.token) ?? process.env.OPENCLAW_GATEWAY_TOKEN ?? "";
  } catch {
    return process.env.OPENCLAW_GATEWAY_TOKEN ?? "";
  }
}

const TOKEN = readGatewayToken();
// FORK 2026-12-22 (owner 12:47): hears every run's effort report, so a page opened fresh can show it.
const workerEffortStore = startWorkerEffortStore({
  gwHost: GW_HOST,
  gwPort: GW_PORT,
  token: TOKEN,
  file: path.join(HOME, ".openclaw", "data", "worker-effort.json"),
  log: (line) => console.error(`[tinker-prod-ui] ${line}`),
});
if (!TOKEN) {
  console.error("[tinker-prod-ui] no gateway token in openclaw.json — refusing to start");
  process.exit(1);
}
if (!fs.existsSync(path.join(DIST, "index.html"))) {
  console.error(
    `[tinker-prod-ui] missing ${DIST}/index.html — run: cd tinker-ui && npx vite build`,
  );
  process.exit(1);
}

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".map": "application/json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

function json(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function tabSeenEvent(map) {
  return `event: tab-seen\ndata: ${serializeSeenMap(map)}\n\n`;
}

// Which page moved an area's mega-chat: one journal line per write that changes the roots.
// Read with: journalctl _SYSTEMD_USER_UNIT=tinker-prod-ui.service | grep 'ui-state] roots'
function logRootChange(beforeRaw, afterRaw, build) {
  const a = parseBook(beforeRaw)?.roots ?? {};
  const b = parseBook(afterRaw)?.roots ?? {};
  const ids = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const moved = ids
    .filter((id) => a[id] !== b[id])
    .map((id) => `${id}:${a[id] ?? "-"}→${b[id] ?? "-"}`);
  if (moved.length) console.log(`[ui-state] roots ${moved.join(" ")} build=${build}`);
}

// FORK 2026-09-21 — tab-resurrection tracing (the owner: closed tabs came back after a rebuild).
// One journal line per POST that changes the durable tab list: which tabs it added or removed,
// which the tombstones dropped, and which bundle sent it (X-Tinker-Build). A write-back from a
// stale window or an old bundle shows up here as an "added" tab from an older build.
// Read with: journalctl --user -u tinker-prod-ui | grep ui-state
function logTabChange(req, before, sent, written) {
  const label = (t) => `${t.id}(${String(t.title ?? "").slice(0, 24)})`;
  const ids = (list) => new Set((list ?? []).map((t) => t.id));
  const had = ids(before);
  const now = ids(written);
  const added = (written ?? []).filter((t) => !had.has(t.id)).map(label);
  const removed = (before ?? []).filter((t) => !now.has(t.id)).map(label);
  const dropped = (sent ?? []).filter((t) => !now.has(t.id)).map(label);
  if (added.length === 0 && removed.length === 0 && dropped.length === 0) return;
  const build = req.headers["x-tinker-build"] ?? "pre-trace-bundle";
  console.log(
    `[ui-state] tabs ${had.size}→${now.size} build=${build}` +
      (added.length ? ` +[${added.join(", ")}]` : "") +
      (removed.length ? ` -[${removed.join(", ")}]` : "") +
      (dropped.length ? ` tombstone-dropped=[${dropped.join(", ")}]` : ""),
  );
}

// FORK 2026-11-29: chain-loss tracing. The master/slave chains are the ui-state choice
// "loop:chains" (tinker-ui/src/tab-chains.ts), and a POST carries the page's WHOLE snapshot (last
// writer wins, ui-state.ts header point 4). A page that holds an older list therefore drops a
// chain another page drew, with any click. Two builds lost their chain between two turns
// (2026-11-27, 2026-11-28) and nothing said which page had written the shorter list. One journal
// line per POST that removes or adds a chain: the pairs, the bundle, and the device the phone door
// named (none: a page on this machine). Tracing only: the list is written exactly as sent.
// Read with: journalctl --user -u tinker-prod-ui | grep 'ui-state] chains'
const LOOP_CHAINS_CHOICE = "loop:chains";
function chainPairs(raw) {
  try {
    const list = JSON.parse(typeof raw === "string" && raw ? raw : "[]");
    if (!Array.isArray(list)) return [];
    return list
      .filter((c) => c && typeof c.master === "string" && typeof c.slave === "string")
      .map((c) => `${c.master}→${c.slave}`);
  } catch {
    return [];
  }
}
function logChainChange(req, beforeRaw, afterRaw) {
  const had = chainPairs(beforeRaw);
  const now = chainPairs(afterRaw);
  const removed = had.filter((pair) => !now.includes(pair));
  const added = now.filter((pair) => !had.includes(pair));
  if (removed.length === 0 && added.length === 0) return;
  console.log(
    `[ui-state] chains ${had.length}→${now.length} build=${req.headers["x-tinker-build"] ?? "?"}` +
      ` device=${req.headers["x-jarvis-device"] ?? "local"} ` +
      (removed.length ? `-[${removed.join(", ")}]` : "") +
      (added.length ? ` +[${added.join(", ")}]` : ""),
  );
}

function emptyState() {
  return sanitize({});
}

function seatIdFromReq(req) {
  const raw = req.headers["x-tinker-seat"];
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v || typeof v !== "string") return null;
  const id = v.trim();
  if (!id || id.length > 80) return null;
  if (id.includes("/") || id.includes("\\") || id.includes("..")) return null;
  if (!/^[A-Za-z0-9._:-]+$/.test(id)) return null;
  return id;
}

function stateFileForSeat(seatId) {
  return path.join(HOME, ".openclaw", "data", "seats", seatId, "tinker-ui-state.json");
}

function readState(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "absent", state: emptyState() };
    return { status: "unreadable", state: emptyState(), error: err };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { status: "malformed", state: emptyState() };
    return { status: "ok", state: sanitize(parsed) };
  } catch {
    return { status: "malformed", state: emptyState() };
  }
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflowed = false;
    req.on("data", (chunk) => {
      if (overflowed) return;
      size += chunk.length;
      if (size > maxBytes) {
        overflowed = true;
        chunks.length = 0;
        reject(Object.assign(new Error("too large"), { code: "OVERFLOW" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (overflowed) return;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

// FORK 2026-09-10: after a restart, the production Tinker UI must reopen the tabs that were
// open before shutdown. A request with NO seat lands on the OWNER DESK — the
// single-operator file this laptop has always used (LEGACY_STATE_FILE) — unless the process
// runs in hive mode (TINKER_REQUIRE_SEAT=1), where the plan's "missing seat → 400, never the
// shared file" rule applies. The 12:22 hivemind draft made that 400 unconditional on a machine
// where no door assigns a seat yet: every hydrate failed, the client stopped mirroring, and
// the 17:52 reboot came back with one tab while nine sat in the file (mtime 09:33).
const REQUIRE_SEAT = process.env.TINKER_REQUIRE_SEAT === "1";

function stateFileFor(seatId) {
  return seatId ? stateFileForSeat(seatId) : LEGACY_STATE_FILE;
}

async function handleUiState(req, res) {
  const seatId = seatIdFromReq(req);
  if (!seatId && REQUIRE_SEAT) {
    json(res, 400, { error: "X-Tinker-Seat required" });
    return true;
  }
  const STATE_FILE = stateFileFor(seatId);
  if (req.method === "GET") {
    const { status, state } = readState(STATE_FILE);
    json(res, 200, status === "unreadable" ? { ...state, degraded: true } : state);
    return true;
  }
  if (req.method !== "POST") {
    json(res, 405, { error: "Method not allowed" });
    return true;
  }
  let buf;
  try {
    buf = await readRequestBody(req, MAX_UI_STATE_BODY);
  } catch (err) {
    if (err?.code === "OVERFLOW") {
      json(res, 413, { error: "Snapshot too large" });
      return true;
    }
    json(res, 400, { error: "Invalid request" });
    return true;
  }
  let parsed;
  try {
    parsed = JSON.parse(buf.toString("utf-8"));
  } catch {
    json(res, 400, { error: "Invalid JSON" });
    return true;
  }
  const postError = uiStatePostError(parsed);
  if (postError) {
    json(res, 400, { error: postError });
    return true;
  }
  const current = readState(STATE_FILE);
  if (current.status === "unreadable") {
    json(res, 500, {
      error: `Refusing to overwrite unreadable store: ${current.error?.message ?? "read failed"}`,
    });
    return true;
  }
  // FORK 2026-12-19 — every write rule (tabs kept when omitted, tombstones unioned, seen stamps merged, the newer area
  // book kept with its missing fields) lives in scripts/lib/ui-state-merge.mjs, shared with the gateway plugin's
  // /tinker/api/ui-state, which wrote bodies verbatim until then. The 20:02-build note for keepMissingBookFields: a
  // page on an OLDER build writes the book with only the fields it knows, so a field the stored book has is kept.
  const { snapshot, sentTabs, seenBefore, seenAfter, bookBefore, keptBook, keptChats } =
    mergeUiStatePost(current.state, parsed);
  logTabChange(req, current.state.tabs, sentTabs, snapshot.tabs);
  logChainChange(
    req,
    current.state.choices?.[LOOP_CHAINS_CHOICE],
    snapshot.choices[LOOP_CHAINS_CHOICE],
  );
  const bookBuild = req.headers["x-tinker-build"] ?? "pre-trace-bundle";
  if (keptBook) {
    console.log(
      `[ui-state] area book: kept ${keptBook.fields.join(", ")} that build=${bookBuild} does not write`,
    );
  }
  if (keptChats) {
    console.log(
      `[ui-state] area book: kept ${keptChats.keys.length} chat area(s) build=${bookBuild} did not know: ${keptChats.keys.join(" ")}`,
    );
  }
  logRootChange(bookBefore, snapshot.choices[AREA_BOOK_CHOICE], bookBuild);
  // FORK 2026-09-24 — a POST that dies in the browser never reaches this handler, so the trace
  // above is blind to it (that blindness hid the keepalive-budget freeze for seven weeks). The
  // client counts its failed mirrors and names the streak on the first write that gets through.
  const failedBefore = Number(req.headers["x-tinker-mirror-failures"] ?? 0);
  if (failedBefore > 0) {
    console.log(
      `[ui-state] mirror landed after ${failedBefore} failed POST(s) build=${req.headers["x-tinker-build"] ?? "?"}`,
    );
  }
  const tmpPath = `${STATE_FILE}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(snapshot), "utf-8");
    fs.renameSync(tmpPath, STATE_FILE);
    json(res, 200, { ok: true });
  } catch (writeErr) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    json(res, 500, { error: writeErr.message ?? "Write failed" });
    return true;
  }
  const raised = seenRaised(seenBefore, seenAfter);
  if (raised.length > 0) pushTabSeen(seatId, seenAfter, raised, req);
  return true;
}

async function handleOpenFile(req, res) {
  if (req.method !== "POST") {
    json(res, 405, { error: "Method not allowed" });
    return true;
  }
  let parsed;
  try {
    parsed = JSON.parse((await readRequestBody(req, 64 * 1024)).toString("utf-8"));
  } catch {
    json(res, 400, { error: "Invalid JSON" });
    return true;
  }
  const filePath = parsed?.path;
  if (!filePath || typeof filePath !== "string") {
    json(res, 400, { error: "Missing path" });
    return true;
  }
  const resolved = path.resolve(TINKERCLAW_ROOT, filePath);
  if (!resolved.startsWith(TINKERCLAW_ROOT + path.sep) && resolved !== TINKERCLAW_ROOT) {
    json(res, 403, { error: "Path outside project" });
    return true;
  }
  if (!fs.existsSync(resolved)) {
    json(res, 404, { error: "File not found" });
    return true;
  }
  execFile("xdg-open", [resolved], (err) => {
    if (err) console.error(`[tinker-prod-ui] xdg-open failed: ${err.message}`);
  });
  json(res, 200, { ok: true, path: resolved });
  return true;
}

// FORK 2026-10-05: a dedicated Gantt tab, between master and slave, attached to the master and
// updated live from the running process. A chain master gets
// its plan registered by skill build-gantt (`gantt.py render` from a Tinker chat, or `attach`) in
// ~/.openclaw/data/gantt-boards.json. The tab bar reads /api/gantt/boards; the Gantt tab's iframe
// loads /api/gantt/view, which fetches /api/gantt/chart again every 15 s, and its drawer asks
// /api/gantt/agent for one unit. gantt.py derives from the workflow journals IN MEMORY: the plan
// file is the master's and is never written from here.
const GANTT_PY = path.join(ROOT, "skills", "build-gantt", "scripts", "gantt.py");
const GANTT_BOARDS_FILE = path.join(HOME, ".openclaw", "data", "gantt-boards.json");
const GANTT_AREA_ENABLED = process.env.TINKER_OWNER_AREA_HISTORY === "1";
const GANTT_OWNER_DEVICES = new Set(
  (process.env.TINKER_GANTT_OWNER_DEVICE_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean),
);
const PHONE_DOOR_DIR =
  process.env.PHONE_DOOR_DIR ?? path.join(HOME, ".openclaw", "data", "phone-door");

async function isGanttOwner(req) {
  if (!GANTT_OWNER_DEVICES.size) return false;
  try {
    const { devicesFile, loadRows, findDevice, presentedTokens } =
      await import("./phone-door/door.mjs");
    const tokens = presentedTokens(req.headers);
    if (!tokens.length) return false;
    const rows = loadRows(devicesFile(PHONE_DOOR_DIR));
    // Match the door's precedence. An active non-owner cookie cannot be overridden by a header.
    for (const token of tokens) {
      const dev = findDevice(rows, token);
      if (dev) return GANTT_OWNER_DEVICES.has(dev.id);
    }
  } catch {
    console.error("[tinker-prod-ui] Area owner authentication unavailable");
  }
  return false;
}
const GANTT_AREA_DIR = path.join(HOME, ".openclaw", "data", "megachat-gantt");
const GANTT_CACHE_MS = 8_000;
const ganttRuns = new Map();

const ganttKeysMatch = (a, b) => a === b || a.endsWith(`:${b}`) || b.endsWith(`:${a}`);

function readGanttBoards() {
  let boards;
  try {
    boards = JSON.parse(fs.readFileSync(GANTT_BOARDS_FILE, "utf-8"))?.boards;
  } catch {
    return [];
  }
  if (!isPlainObject(boards)) return [];
  // FORK 2026-11-14: a board whose plan file is gone stays listed with `missing`, so its tab shows
  // greyed and its chart says where the plan was. Dropping it hid the SV2 tab for weeks after the
  // plan stayed behind on the laptop when Jarvis moved to the Pi.
  return Object.entries(boards)
    .filter(([, b]) => isPlainObject(b) && typeof b.plan === "string" && b.plan)
    .map(([session, b]) => ({
      session,
      plan: b.plan,
      title: typeof b.title === "string" ? b.title : "",
      at: typeof b.at === "string" ? b.at : null,
      ...(fs.existsSync(b.plan) ? {} : { missing: true }),
    }));
}

function runGanttPy(args, timeoutMs, script = GANTT_PY) {
  return new Promise((resolve) => {
    execFile(
      "python3",
      [script, ...args],
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) =>
        resolve({
          ok: !err,
          stdout: String(stdout ?? ""),
          stderr: String(stderr || err?.message || ""),
        }),
    );
  });
}

/** One gantt.py run per plan and mode every GANTT_CACHE_MS, shared by every page that asks. */
function ganttRender(plan, mode) {
  const key = `${mode}:${plan}`;
  const hit = ganttRuns.get(key);
  if (hit && Date.now() - hit.at < GANTT_CACHE_MS) return hit.promise;
  const promise = runGanttPy(["live", plan, ...(mode === "chart" ? ["--fragment"] : [])], 60_000);
  ganttRuns.set(key, { at: Date.now(), promise });
  return promise;
}

// FORK 2026-10-05: a small section listing the plan's machines, whether each connection is
// healthy, the resources we use, what the machine has free, and its load. machines.py probes the plan's "machines" over ssh; the page
// asks every 15 s, and only while the Gantt tab is open, so nothing polls the lab when nobody looks.
const GANTT_MACHINES_PY = path.join(ROOT, "skills", "build-gantt", "scripts", "machines.py");
const GANTT_MACHINES_MS = 10_000;
const ganttMachineRuns = new Map();

function ganttMachines(plan) {
  const hit = ganttMachineRuns.get(plan);
  if (hit && Date.now() - hit.at < GANTT_MACHINES_MS) return hit.promise;
  const promise = runGanttPy([plan], 60_000, GANTT_MACHINES_PY);
  ganttMachineRuns.set(plan, { at: Date.now(), promise });
  return promise;
}

function sendCompressed(req, res, status, type, body) {
  const headers = { "Content-Type": type, "Cache-Control": "no-store" };
  let out = Buffer.from(body, "utf-8");
  if (/\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) {
    out = zlib.gzipSync(out);
    headers["Content-Encoding"] = "gzip";
  }
  res.writeHead(status, headers);
  res.end(out);
}

const GANTT_EMPTY_PAGE = (msg, refreshSeconds = 0) =>
  `<!doctype html><meta charset="utf-8">${refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ""}<body style="margin:0;padding:24px;background:#1a140e;color:#b8a888;font:13px ui-sans-serif,system-ui,sans-serif">${msg}</body>`;
const ganttEscape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ganttMissingMsg = (board) => `The plan file is missing: ${board.plan}`;

// FORK 2026-12-01: an agent asks for a master-slave chain. Only the page draws a chain (the
// ui-state file is last-writer-wins from the page, so a file write by an agent would be erased by the
// next click), so `slave-chat.py create|release` files a request in ~/.openclaw/data/chain-requests.json;
// the owner's open page reads /api/chain/requests every 5 s, opens both tabs, links or
// releases them, and DELETEs the request, so a slave asked for in chat is created and chained in one step.
// FORK 2026-12-05 (lane root): op "ticket" (masterKey = an area's root chat, slaveKey = the chat to open as its
// ticket) goes through too; the page opens it in that area without drawing a chain.
// FORK 2026-12-08 (ticket controls): op "close" (openclaw-ticket.mjs close/delete) too; the page closes that ticket's tab.
const CHAIN_REQUESTS_FILE = path.join(HOME, ".openclaw", "data", "chain-requests.json");
const CHAIN_REQUEST_TTL_MS = 24 * 3600 * 1000;

function readChainRequests() {
  let list;
  try {
    list = JSON.parse(fs.readFileSync(CHAIN_REQUESTS_FILE, "utf-8"))?.requests;
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const now = Date.now();
  return list.filter(
    (r) =>
      isPlainObject(r) &&
      typeof r.id === "string" &&
      (r.op === "link" || r.op === "release" || r.op === "ticket" || r.op === "close") &&
      typeof r.masterKey === "string" &&
      (r.op === "release" || typeof r.slaveKey === "string") &&
      now - Date.parse(r.at ?? "") < CHAIN_REQUEST_TTL_MS,
  );
}

function handleChainRequests(url, req, res) {
  if (req.method === "DELETE") {
    const id = url.searchParams.get("id") || "";
    if (!id) return json(res, 400, { error: "Missing id" });
    const left = readChainRequests().filter((r) => r.id !== id);
    fs.writeFileSync(CHAIN_REQUESTS_FILE, JSON.stringify({ requests: left }, null, 2) + "\n");
    console.log(`[chain-requests] done id=${id} left=${left.length}`);
    return json(res, 200, { ok: true, left: left.length });
  }
  return json(res, 200, { requests: readChainRequests() });
}

// FORK 2026-12-11 (gateway routes): the area feed's checks, validation and streaming live in the mega-chat plugin
// (lib/gantt-area-route.mjs), which the gateway serves from too; this server only says who may read here.
async function handleGanttArea(area, url, req, res) {
  if (!ganttAreaRoute) {
    return json(res, 503, {
      error: `area history is off: ${MEGACHAT_ID}/lib/gantt-area-route.mjs did not load`,
    });
  }
  return ganttAreaRoute.handleGanttArea(area, url, req, res, {
    root: GANTT_AREA_DIR,
    // Opt in only on the private owner service. Loopback and action headers are not identity.
    open: () =>
      GANTT_AREA_ENABLED &&
      megachatOn() &&
      !REQUIRE_SEAT &&
      req.headers["x-tinker-seat"] === undefined,
    pageCaller: () => isPageCaller(req, "gantt-area"),
    owner: () => isGanttOwner(req),
    log: (line, err) => console.error(`[tinker-prod-ui] ${line}`, err),
  });
}

async function handleGantt(sub, url, req, res) {
  if (sub.startsWith("area/")) return handleGanttArea(sub.slice("area/".length), url, req, res);
  if (sub === "boards") {
    if (req.method === "DELETE") {
      const session = url.searchParams.get("session") || "";
      if (!session) return json(res, 400, { error: "Missing session" });
      const r = await runGanttPy(["detach", "--session", session], 15_000);
      return json(res, r.ok ? 200 : 500, { ok: r.ok, detail: (r.ok ? r.stdout : r.stderr).trim() });
    }
    return json(res, 200, { boards: readGanttBoards() });
  }
  if (sub === "agent") {
    const wf = url.searchParams.get("wf") || "";
    const agent = url.searchParams.get("agent") || "";
    if (!/^wf_[A-Za-z0-9_-]{1,64}$/.test(wf) || !/^[A-Za-z0-9]{1,64}$/.test(agent)) {
      return json(res, 400, { error: "bad workflow or agent id" });
    }
    const r = await runGanttPy(["agent", wf, agent], 20_000);
    let body;
    try {
      body = JSON.parse(r.stdout);
    } catch {
      body = { error: r.stderr.trim().slice(-300) || "gantt.py printed nothing" };
    }
    return json(res, body.error ? 404 : 200, body);
  }
  if (sub === "machines") {
    const session = url.searchParams.get("session") || "";
    const board = session
      ? readGanttBoards().find((b) => ganttKeysMatch(b.session, session))
      : null;
    if (!board) return json(res, 404, { error: "No Gantt plan is attached to this chat." });
    if (board.missing) return json(res, 404, { error: ganttMissingMsg(board) });
    const r = await ganttMachines(board.plan);
    let body = null;
    try {
      body = JSON.parse(r.stdout);
    } catch {}
    if (!r.ok || !body) {
      console.error(
        `[tinker-prod-ui] machines.py ${board.plan} failed: ${r.stderr.trim().slice(-500)}`,
      );
      return json(res, 500, { error: r.stderr.trim().split("\n").pop() || "machines.py failed" });
    }
    return json(res, 200, body);
  }
  if (sub === "view" || sub === "chart") {
    const session = url.searchParams.get("session") || "";
    const board = session
      ? readGanttBoards().find((b) => ganttKeysMatch(b.session, session))
      : null;
    if (!board) {
      const msg = "No Gantt plan is attached to this chat.";
      return sendCompressed(
        req,
        res,
        404,
        "text/html; charset=utf-8",
        sub === "view" ? GANTT_EMPTY_PAGE(msg) : msg,
      );
    }
    if (board.missing) {
      // An open chart shows this text in its "not updated" line; the page form reloads itself,
      // so the chart comes back once the file is there again.
      const msg = ganttMissingMsg(board);
      const page = `${ganttEscape(msg)}<br><br>The chart comes back by itself once the file is there again.`;
      return sendCompressed(
        req,
        res,
        404,
        "text/html; charset=utf-8",
        sub === "view" ? GANTT_EMPTY_PAGE(page, 15) : msg,
      );
    }
    const r = await ganttRender(board.plan, sub);
    if (!r.ok) {
      console.error(
        `[tinker-prod-ui] gantt.py live ${board.plan} failed: ${r.stderr.trim().slice(-500)}`,
      );
      const msg = `The chart could not be drawn: ${r.stderr.trim().split("\n").pop() || "gantt.py failed"}`;
      return sendCompressed(
        req,
        res,
        500,
        "text/html; charset=utf-8",
        sub === "view" ? GANTT_EMPTY_PAGE(msg) : msg,
      );
    }
    return sendCompressed(req, res, 200, "text/html; charset=utf-8", r.stdout);
  }
  json(res, 404, { error: "Unknown gantt route" });
}

// FORK 2026-09-30: hot deploys — a deploy is live only when open pages
// run it, and when this server runs its own new code too.
//   - servedBundle(): the Tinker bundle dist/index.html names now (/api/ui-build).
//   - SERVER_SOURCE_HASH: this file as it was loaded. After a rebuild that succeeds, a different
//     file on disk means the server itself changed: it restarts a few seconds later
//     (restartSelfIfChanged), after the job's result is on disk (rebuild-<kind>.json), so the
//     button still ends green once the page reconnects.
function servedBundle() {
  try {
    return (
      fs
        .readFileSync(path.join(DIST, "index.html"), "utf8")
        .match(/assets\/index-[A-Za-z0-9_-]+\.js/)?.[0] ?? null
    );
  } catch {
    return null;
  }
}

// FORK 2026-09-30: a front-end rebuild refreshes open pages by itself, with no manual reload.
// Every open page holds an event stream here
// (/api/ui-events?have=<the bundle it runs>). The moment dist/index.html names another bundle, each
// page is told and reloads through its own safety rules (never mid-reply, never mid-typing). The
// streams also say which build each open page runs, so the skill can confirm a change is on his
// screen, not just on this server (/api/ui-build → pages).
const uiPages = new Set();

// FORK 2026-10-03: the event also names the rebuild behind the bundle (null when it was built
// outside the rebuild job), so the reload it triggers can be pinned on whoever asked for it.
function uiBuildEvent(bundle, cause = null) {
  return `event: ui-build\ndata: ${JSON.stringify({ bundle, cause })}\n\n`;
}

// FORK 2026-12-26 — which device each open page is on. On 26 Dec the census said "2 of 2 pages on
// this build" while his phone app sat in the background holding an older kept copy: an app page closes
// its stream when hidden, so it was not counted, and the first thing he saw on opening it was the old
// page. The census now names every page's device and build, and remembers the phone app's last page.
function pageDevice(req) {
  const ua = String(req.headers["user-agent"] ?? "");
  if (/JarvisApp\//.test(ua)) return "phone app";
  if (/Android|iPhone|iPad|Mobile/.test(ua)) return "phone browser";
  return "computer";
}

/** The phone app's page when it last closed its stream ({have, since, closedAt}), or null. */
let lastAppPage = null;

function pageCensus() {
  const bundle = servedBundle();
  const runs = [...uiPages].map((p) => p.have);
  return {
    open: runs.length,
    onServed: runs.filter((h) => h === bundle).length,
    stale: runs.filter((h) => h !== bundle),
    list: [...uiPages].map((p) => ({ device: p.device, have: p.have, since: p.since })),
    lastAppPage,
  };
}

function censusFor(census, own) {
  if (own) return census;
  const { list: _list, lastAppPage: _last, ...counts } = census;
  return counts;
}

function handleUiEvents(req, res) {
  const have = new URL(req.url ?? "/", "http://x").searchParams.get("have") ?? "";
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });
  // FORK 2026-11-14 — `seat`: the desk this page writes (a door sets it; none = the owner desk), so
  // seen stamps reach only the pages of the same desk.
  const seat = seatIdFromReq(req);
  const page = { res, have: have.slice(0, 120), since: Date.now(), seat, device: pageDevice(req) };
  uiPages.add(page);
  // FORK 2026-10-03: a page that connects after a push still learns its cause, but only for the
  // build that push announced; for any other build the honest answer is "unknown" (null).
  const served = servedBundle();
  const cause = lastPush && lastPush.bundle === served ? lastPush.cause : null;
  res.write(`retry: 3000\n${uiBuildEvent(served, cause)}`);
  // FORK 2026-11-14 — and the desk's seen stamps: a page whose stream slept (the phone) catches up
  // at once on the chats read elsewhere meanwhile.
  if (seat || !REQUIRE_SEAT) {
    const seen = parseSeenMap(readState(stateFileFor(seat)).state.choices[TAB_SEEN_CHOICE]);
    if (Object.keys(seen).length > 0) res.write(tabSeenEvent(seen));
  }
  // FORK 2026-12-06 (pending decisions): the desk's open decisions now and at every change of its store.
  // Private data: only this server's own page gets them.
  if (isOwnPage(req)) pendingApi?.pageOpened(page);
  // FORK 2026-12-11 (tasks panel): and a nudge at every change of its task board; the page re-reads its area.
  if (isOwnPage(req)) tasksApi?.pageOpened(page);
  const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
  req.on("close", () => {
    clearInterval(ping);
    uiPages.delete(page);
    if (page.device === "phone app") {
      lastAppPage = { have: page.have, since: page.since, closedAt: Date.now() };
    }
  });
}

// FORK 2026-11-14 — a write raised a seen stamp: every open page of that desk adopts it, which
// clears the glow of a chat just read on another device. The writer gets it too and finds nothing
// new in it. Read with: journalctl --user -u tinker-prod-ui | grep tab-seen
function pushTabSeen(seat, map, raised, req) {
  const event = tabSeenEvent(map);
  let pages = 0;
  for (const p of uiPages) {
    if (p.seat !== seat) continue;
    p.res.write(event);
    pages += 1;
  }
  console.log(
    `[ui-state] tab-seen raised [${raised.join(", ")}] → ${pages} open page(s) build=${req.headers["x-tinker-build"] ?? "?"}`,
  );
}

let lastServedBundle = null;
// FORK 2026-10-03: the last build pushed to open pages ({bundle, at, cause}). /api/ui-build shows
// it, and a page that connects a moment later still gets its cause.
let lastPush = null;

// FORK 2026-10-03: who caused the build that is about to reload every open page, for the
// disruption ledger. The rebuild running now (a vite build swaps dist/ while it runs), else the one
// that ended in the last 10 s (the watch and the 3 s poll can see the swap just after the job
// closed), else null: a build made outside this server, the very reload nobody could explain before.
// The window was 5 min on the first day; live, a vite build run by hand 33 s after a full rebuild
// ended was booked to that rebuild and its requester.
const PUSH_CAUSE_WINDOW_MS = 10_000;
function pushCause() {
  const describe = (kind) => ({
    kind,
    by: rebuildJobs[kind].by ?? "",
    requester: rebuildJobs[kind].requester || "(not recorded)",
    reason: rebuildJobs[kind].reason ?? "",
  });
  const running = runningRebuild();
  if (running) {
    return describe(running);
  }
  const recent = ["fe", "be"]
    .filter((kind) => {
      const ended = rebuildJobs[kind].finishedAt;
      return ended > 0 && Date.now() - ended <= PUSH_CAUSE_WINDOW_MS;
    })
    .toSorted((a, b) => rebuildJobs[b].finishedAt - rebuildJobs[a].finishedAt)[0];
  return recent ? describe(recent) : null;
}

function announceIfNewBundle() {
  const now = servedBundle();
  if (!now || now === lastServedBundle) return;
  const before = lastServedBundle;
  lastServedBundle = now;
  if (before === null) return; // first read at startup: nothing changed
  const cause = pushCause();
  lastPush = { bundle: now, at: Date.now(), cause };
  recordDisruption("build-push", { bundle: now, pages: uiPages.size, cause });
  console.log(
    `[tinker-prod-ui] new Tinker build ${now}: telling ${uiPages.size} open page(s)` +
      (cause
        ? ` (${cause.kind} rebuild by ${cause.requester}: ${cause.reason})`
        : " (no rebuild job: built outside tinker-prod-ui)"),
  );
  for (const p of uiPages) p.res.write(uiBuildEvent(now, cause));
}

function watchServedBundle() {
  announceIfNewBundle();
  try {
    fs.watch(DIST, { persistent: false }, (_event, name) => {
      if (name === "index.html") setTimeout(announceIfNewBundle, 300);
    }).on("error", () => undefined);
  } catch {
    // the poll below still catches every swap
  }
  // A vite build empties dist/ and a staged swap copies over it; the watch can miss either.
  setInterval(announceIfNewBundle, 3000).unref();
}

function sha256OfFile(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return "";
  }
}

const SELF_FILE = fileURLToPath(import.meta.url);
// FORK 2026-12-18 (topic blocks) — the modules this server imports from the mega-chat extension's lib/ (the tasks
// board, pending decisions, bring-up, Zen, the area Gantt) are its code too. Before, only this file was hashed, so a
// rebuild that changed task-cards-api.mjs left the old module running until a manual restart: the topic map the page
// needed was on disk and never served.
const SERVER_LIB_DIR = path.join(ROOT, "extensions", "tinkerclaw-megachat", "lib");
function serverCodeHash() {
  const h = crypto.createHash("sha256");
  h.update(sha256OfFile(SELF_FILE));
  h.update(sha256OfFile(path.join(path.dirname(SELF_FILE), "lib", "diagram-file.mjs")));
  let names = [];
  try {
    names = fs
      .readdirSync(SERVER_LIB_DIR)
      .filter((n) => n.endsWith(".mjs") && !n.includes(".test."))
      .sort();
  } catch {}
  for (const n of names) {
    h.update(`${n}:${sha256OfFile(path.join(SERVER_LIB_DIR, n))}`);
  }
  return h.digest("hex");
}
const SERVER_SOURCE_HASH = serverCodeHash();
const REBUILD_STATE_DIR = path.join(
  process.env.XDG_STATE_HOME || path.join(HOME, ".local/state"),
  "tinkerclaw",
);

// FORK 2026-10-03: the DISRUPTION LEDGER. 2026-10-01/02 saw 29 gateway restarts and 43 page
// reloads in 48 h, many of them with nobody's name on them. One JSON line per rebuild (start and
// end), per build pushed to open pages and per page load a page reports, each naming who asked and
// why. freeze_thaw.py appends its gateway-restart and gateway-restart-refused lines to the same
// file in the same shape ({at, event, ...fields}). Read it with `tinker_rebuild.py why`.
const DISRUPTIONS_FILE = path.join(REBUILD_STATE_DIR, "disruptions.jsonl");
const DISRUPTIONS_MAX_BYTES = 5 * 1024 * 1024;

function recordDisruption(event, fields) {
  try {
    fs.mkdirSync(REBUILD_STATE_DIR, { recursive: true });
    // One older generation is kept (.1), so the ledger cannot grow without bound.
    const size = fs.statSync(DISRUPTIONS_FILE, { throwIfNoEntry: false })?.size ?? 0;
    if (size > DISRUPTIONS_MAX_BYTES) {
      fs.renameSync(DISRUPTIONS_FILE, `${DISRUPTIONS_FILE}.1`);
    }
    fs.appendFileSync(
      DISRUPTIONS_FILE,
      `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`,
      { mode: 0o600 },
    );
  } catch (err) {
    // Evidence, never a dependency: a ledger write must not fail a rebuild or a request.
    console.error(`[tinker-prod-ui] disruption ledger not written (${event}): ${err.message}`);
  }
}

function persistRebuildResult(kind) {
  try {
    fs.mkdirSync(REBUILD_STATE_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(REBUILD_STATE_DIR, `rebuild-${kind}.json`),
      JSON.stringify({ ...rebuildSnapshot(kind), now: undefined }),
    );
  } catch (err) {
    console.error(`[tinker-prod-ui] could not persist the ${kind} rebuild result: ${err.message}`);
  }
}

function restoreRebuildResults() {
  for (const kind of ["fe", "be"]) {
    const saved = readJsonFile(path.join(REBUILD_STATE_DIR, `rebuild-${kind}.json`));
    if (!saved || (saved.status !== "ok" && saved.status !== "error")) continue;
    Object.assign(rebuildJobs[kind], {
      status: saved.status,
      startedAt: saved.startedAt ?? 0,
      finishedAt: saved.finishedAt ?? 0,
      lastOutputAt: saved.lastOutputAt ?? 0,
      error: saved.error ?? "",
      phase: saved.phase ?? "",
      by: saved.by ?? "",
      origin: saved.origin ?? "",
      requester: saved.requester ?? "",
      reason: saved.reason ?? "",
      log: Array.isArray(saved.log) ? saved.log : [],
    });
  }
}

function restartSelfIfChanged(kind) {
  const onDisk = serverCodeHash();
  if (!onDisk || onDisk === SERVER_SOURCE_HASH) return;
  appendRebuildLog(
    kind,
    "tinker-prod-ui changed on disk: restarting it in 4 s so it runs the new code",
  );
  persistRebuildResult(kind);
  const unit = process.env.TINKER_PROD_UI_UNIT || "tinker-prod-ui.service";
  execFile(
    "systemd-run",
    ["--user", "--on-active=4", "--collect", "--quiet", "systemctl", "--user", "restart", unit],
    (err) => {
      if (err) console.error(`[tinker-prod-ui] self-restart not scheduled: ${err.message}`);
    },
  );
}

function appendRebuildLog(kind, line) {
  const job = rebuildJobs[kind];
  const text = String(line).replace(/\r/g, "").trimEnd();
  if (!text) return;
  job.lastOutputAt = Date.now();
  for (const part of text.split("\n")) {
    job.log.push(part);
    // FORK 2026-09-23: deploy-worktree.sh announces "── phase N: … ──"; keep the latest so
    // the button's hover can say WHERE a slow or failed backend rebuild is, not just its tail.
    const phase = part.match(/── (phase \d+: .*?) ──/);
    if (phase) job.phase = phase[1];
  }
  if (job.log.length > MAX_REBUILD_LOG) {
    job.log = job.log.slice(-MAX_REBUILD_LOG);
  }
}

function runningRebuild() {
  if (rebuildJobs.fe.status === "running") return "fe";
  if (rebuildJobs.be.status === "running") return "be";
  return null;
}

function startRebuild(kind, opts = {}) {
  const job = rebuildJobs[kind];
  // FORK 2026-09-30: one rebuild at a time, and the refusal names the job that holds the lock.
  // It used to answer with the snapshot of the kind asked for, so a frontend click during a full
  // rebuild followed the finished frontend job and reported a success that never ran.
  const running = runningRebuild();
  if (running) {
    const what = running === "be" ? "full rebuild + restart" : "frontend rebuild";
    return { ok: false, status: "running", running, error: `A ${what} is already running` };
  }
  // FORK 2026-09-30: both rebuild buttons are also reachable by an agent as a skill: the
  // page and the agent skill `tinker-rebuild` start the same job here, so a run either one starts
  // shows on the buttons. `by` says which; only the page's click skips the restart-loop guard.
  const by = opts.by === "page" ? "page" : "agent";
  const origin = typeof opts.origin === "string" ? opts.origin.slice(0, 200) : "";
  const reason =
    typeof opts.reason === "string" && opts.reason.trim()
      ? opts.reason.trim().slice(0, 200)
      : by === "page"
        ? "rebuild from the Tinker page"
        : "rebuild asked by an agent";
  // FORK 2026-10-03: `by` says page or agent, which is not a person. `requester` is who asked, in
  // words a person reads; it rides to the disruption ledger and the restart history. A click is
  // always the page's own button; skill tinker-rebuild names the chat or terminal that asked.
  const requester =
    by === "page"
      ? "Tinker page button"
      : typeof opts.requester === "string" && opts.requester.trim()
        ? opts.requester.trim().slice(0, 200)
        : "an agent (no requester given)";
  const env = {
    ...process.env,
    HOME,
    PATH: `${NODE_BIN_DIR}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  };
  const feDir = JSON.stringify(path.join(ROOT, "tinker-ui"));
  const repoDir = JSON.stringify(ROOT);
  // FORK 2026-09-22: the backend rebuild used to stop the gateway, run `pnpm build` in
  // the SHARED checkout and start it again under `set -e`. On 09-22 the build's last
  // step (plugin-SDK .d.ts generation, irrelevant at run time) failed on drifted
  // node_modules, `set -e` skipped the start, and the gateway stayed DOWN until it was
  // restarted by hand. It now runs the documented safe deploy: build the committed
  // `develop` HEAD in a clean worktree, gate it, and only then stop, swap and restart
  // (unconditionally). A failed build never touches the running gateway.
  //
  // FORK 2026-09-30 (bible lifecycles.md L4b): the backend job is now the FULL rebuild —
  // scripts/rebuild-and-restart.sh builds develop and its UI in a clean worktree, stages both, and
  // restarts through the gateway-restart skill, which drains live turns and continues them after.
  // Its arguments ride as argv ("$@"), never pasted into the command string.
  const restartScript = JSON.stringify(path.join(ROOT, "scripts", "rebuild-and-restart.sh"));
  // FORK 2026-10-19: `bash -lc` runs /etc/profile, which on Raspberry Pi OS (Debian) sets PATH
  // outright and drops the env PATH above, so `npx` was "command not found" (exit 127) on the Pi.
  // Re-add this node's bin dir inside the script, after the login files have run.
  const nodePath = `export PATH=${JSON.stringify(NODE_BIN_DIR)}:"$PATH"; `;
  const script =
    kind === "fe"
      ? `${nodePath}set -euo pipefail; cd ${feDir}; npx vite build`
      : `${nodePath}set -uo pipefail; cd ${repoDir}; bash ${restartScript} "$@"`;
  const args =
    kind === "fe"
      ? []
      : [
          "--reason",
          reason,
          ...(origin ? ["--origin", origin] : []),
          "--requester",
          requester,
          ...(by === "page" ? ["--force"] : []),
        ];
  const child = spawn("bash", ["-lc", script, "rebuild", ...args], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  job.child = child;
  job.status = "running";
  job.startedAt = Date.now();
  job.finishedAt = 0;
  job.error = "";
  job.phase = "";
  job.lastOutputAt = job.startedAt;
  job.by = by;
  job.origin = origin;
  job.requester = requester;
  job.reason = reason;
  job.log = [
    `starting ${kind} rebuild (${by === "page" ? "from the page" : `by ${requester}`}: ${reason})`,
  ];
  recordDisruption("rebuild", { phase: "start", kind, by, requester, origin, reason });
  // FORK 2026-10-05 — a frontend build is made from the shared checkout as it is. Say it when that
  // is not develop: on 10-05 a dead session's branch was rebuilt, reported "ok", and hid a merged
  // feature for an hour (scripts/lib/checkout-drift.mjs).
  job.warning = "";
  if (kind === "fe") {
    const drift = checkoutDrift(ROOT);
    if (drift) {
      job.warning = drift.warning;
      appendRebuildLog(kind, drift.warning);
    }
  }
  // One 'end' line per run. A spawn that fails emits 'error' AND then 'close' (exit -2, measured on
  // Node 22), and Node's docs say to guard handlers on both against running twice.
  let endRecorded = false;
  const recordEnd = () => {
    if (endRecorded) {
      return;
    }
    endRecorded = true;
    recordDisruption("rebuild", {
      phase: "end",
      kind,
      by,
      requester,
      reason,
      status: job.status,
      error: job.error,
      tookS: Math.round((job.finishedAt - job.startedAt) / 1000),
    });
  };
  const onChunk = (buf) => appendRebuildLog(kind, buf.toString("utf8"));
  child.stdout.on("data", onChunk);
  child.stderr.on("data", onChunk);
  child.on("error", (err) => {
    job.status = "error";
    job.error = err.message;
    job.finishedAt = Date.now();
    job.child = null;
    appendRebuildLog(kind, err.message);
    recordEnd();
  });
  child.on("close", (code) => {
    job.child = null;
    job.finishedAt = Date.now();
    if (code === 0) {
      job.status = "ok";
      appendRebuildLog(kind, `${kind} rebuild ok`);
    } else {
      job.status = "error";
      job.error = `exit ${code ?? "unknown"}`;
      appendRebuildLog(kind, job.error);
    }
    recordEnd();
    persistRebuildResult(kind);
    if (code === 0) {
      restartSelfIfChanged(kind);
    }
  });
  return { ok: true, status: "running" };
}

function rebuildSnapshot(kind) {
  const job = rebuildJobs[kind];
  return {
    kind,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    lastOutputAt: job.lastOutputAt,
    now: Date.now(),
    phase: job.phase,
    error: job.error,
    by: job.by ?? "",
    origin: job.origin ?? "",
    requester: job.requester ?? "",
    reason: job.reason ?? "",
    log: job.log.slice(-20),
  };
}

async function handleRebuild(kind, req, res) {
  if (kind !== "fe" && kind !== "be") {
    json(res, 404, { error: "Unknown rebuild" });
    return true;
  }
  if (req.method === "GET") {
    json(res, 200, rebuildSnapshot(kind));
    return true;
  }
  if (req.method !== "POST") {
    json(res, 405, { error: "Method not allowed" });
    return true;
  }
  // FORK 2026-09-30: a backend rebuild restarts the gateway, so it takes the same guard as pause and
  // play (isPageCaller): the page and the local agent skill send the header, a foreign page cannot.
  if (!isPageCaller(req, "rebuild")) {
    json(res, 403, { error: "A rebuild can only be started from the Tinker page or this host" });
    return true;
  }
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  const started = startRebuild(kind, {
    by: q.get("by") ?? "",
    origin: q.get("origin") ?? "",
    requester: q.get("requester") ?? "",
    reason: q.get("reason") ?? "",
  });
  json(res, started.ok ? 202 : 409, { ...rebuildSnapshot(started.running ?? kind), ...started });
  return true;
}

// FORK 2026-09-25: the ⏸ / ▶ buttons next to SESSIONS drive the host's freeze-thaw
// skill. They live here, not in the gateway, because pause STOPS the gateway and play has to
// work while it is down. The skill is private to the host; when its script is absent the
// status says available:false and the page hides both buttons.
const FREEZE_THAW_SCRIPT =
  process.env.TINKER_FREEZE_THAW_SCRIPT ||
  path.join(HOME, ".openclaw/workspace/skills/freeze-thaw/scripts/freeze_thaw.py");
const FREEZE_THAW_STATE = path.join(
  process.env.XDG_STATE_HOME || path.join(HOME, ".local/state"),
  "freeze-thaw",
);

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function freezeThawStatus() {
  const pending = readJsonFile(path.join(FREEZE_THAW_STATE, "pending.json"));
  let lastThaw = null;
  try {
    const dir = path.join(FREEZE_THAW_STATE, "history");
    const newest = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .toSorted((a, b) => b.t - a.t)[0];
    const h = newest ? readJsonFile(path.join(dir, newest.f)) : null;
    if (h?.thaw) {
      lastThaw = { at: h.thaw.finishedAt ?? null, summary: h.thaw.summary ?? null };
    }
  } catch {
    // no history yet
  }
  return {
    available: fs.existsSync(FREEZE_THAW_SCRIPT),
    frozen: Boolean(pending),
    frozenAt: pending?.frozenAt ?? null,
    summary: pending?.summary ?? null,
    lastThaw,
  };
}

// A pause stops every agent on the machine, so only this page may ask for one. The custom header
// forces a CORS preflight that this server never answers; the Host must be an IP or localhost
// (DNS rebinding arrives under a domain name); an Origin, when sent, must be this very host.
// The bug-report route (2026-09-26) writes files, so it takes the same guard under its own header.
function isPageCaller(req, action) {
  return req.headers["x-tinker-action"] === action && isOwnPage(req);
}

// FORK 2026-11-14 (burn review s1-http-doors F1, s3-zen-mail F1): this server listens on loopback
// and adds the gateway Bearer (or Zen Mail's own Origin) to what it forwards, so a page of another
// site opened in a browser on this machine could write repo files through save-file and run them
// through /api/gantt/. isPageCaller's rule without its header: the Host must be an IP or localhost
// (DNS rebinding arrives under a domain name); an Origin, when sent, must be this very host ("null",
// a local file or a sandboxed frame, is not). The phone door rewrites Host and Origin to the
// loopback form first, and local tools send no Origin, so both pass.
function isOwnPage(req) {
  const host = String(req.headers.host ?? "");
  const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (hostname !== "localhost" && !net.isIP(hostname)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function runFreezeThaw(cmd, args) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: 60_000, env: { ...process.env, HOME } },
      (err, stdout, stderr) => {
        const out = `${stdout ?? ""}${stderr ?? ""}`.trim().split("\n").slice(-3).join("\n");
        resolve({ ok: !err, out });
      },
    );
  });
}

async function handleFreezeThaw(action, req, res) {
  if (!action && req.method === "GET") {
    json(res, 200, freezeThawStatus());
    return true;
  }
  if (action !== "pause" && action !== "play") {
    json(res, 404, { error: "Unknown freeze-thaw action" });
    return true;
  }
  if (req.method !== "POST") {
    json(res, 405, { error: "Method not allowed" });
    return true;
  }
  if (!isPageCaller(req, "freeze-thaw")) {
    json(res, 403, { error: "Pause and play can only be pressed from the Tinker page" });
    return true;
  }
  const status = freezeThawStatus();
  if (!status.available) {
    json(res, 404, { ...status, error: "The freeze-thaw skill is not installed on this host" });
    return true;
  }
  const dry = new URL(req.url ?? "/", "http://x").searchParams.get("dry") === "1";
  let run;
  if (action === "pause") {
    if (status.frozen && !dry) {
      json(res, 409, { ...status, error: "Already paused. Press ▶ to resume." });
      return true;
    }
    // The script hands itself to a transient systemd unit, so it outlives the gateway stop.
    // --force: a click on this page is the owner's own hand. The boot/thaw guard exists to stop a
    // RESUMED AGENT from freezing the laptop again, not him.
    run = await runFreezeThaw(
      "python3",
      dry
        ? [FREEZE_THAW_SCRIPT, "freeze", "--dry-run", "--then=none"]
        : [FREEZE_THAW_SCRIPT, "freeze", "--then=none", "--force"],
    );
  } else {
    if (!status.frozen && !dry) {
      json(res, 409, { ...status, error: "Nothing is paused." });
      return true;
    }
    // Detached: a thaw waits minutes for the network and the gateway, and must survive a restart
    // of this proxy.
    run = dry
      ? await runFreezeThaw("python3", [FREEZE_THAW_SCRIPT, "thaw", "--dry-run"])
      : await runFreezeThaw("systemd-run", [
          "--user",
          `--unit=freeze-thaw-play-${Date.now()}`,
          "--collect",
          "--quiet",
          "python3",
          FREEZE_THAW_SCRIPT,
          "thaw",
        ]);
  }
  console.log(
    `[tinker-prod-ui] freeze-thaw ${action}${dry ? " (dry)" : ""}: ${run.ok ? "ok" : "FAILED"} ${run.out}`,
  );
  json(res, run.ok ? 202 : 500, {
    ...freezeThawStatus(),
    ok: run.ok,
    dry,
    output: run.out,
    ...(run.ok ? {} : { error: run.out || `${action} failed` }),
  });
  return true;
}

// FORK 2026-09-26: a bug button on a prompt that misbehaved logs whatever is needed to find the
// bug. The 🐛 on a LOST prompt
// posts the page's half of the evidence (tinker-ui/src/prompt-bug-report.ts). This adds the half
// only this machine can see — the gateway journal lines naming the prompt's key, the journal around
// its ack, and the transcript lines holding its key or text — and writes one JSON file per click.
// ~/.openclaw/data is git-ignored, and the files are 0600: a report holds the prompt's text.
const BUG_REPORT_DIR = path.join(HOME, ".openclaw", "data", "bug-reports");
const MAX_BUG_REPORT_BODY = 8 * 1024 * 1024;
const BUG_JOURNAL_MAX_LINES = 300;
// Separate budgets: a key also rides on every tool event of its run, and those must not crowd out
// the user row that holds the prompt's text.
const BUG_TRANSCRIPT_KEY_LINES = 15;
const BUG_TRANSCRIPT_TEXT_LINES = 25;
const BUG_LINE_MAX = 4000;
const BUG_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function gatewayJournal(args) {
  return new Promise((resolve) => {
    execFile(
      "journalctl",
      ["--user", "-u", "openclaw-gateway", "--no-pager", "-o", "short-iso", ...args],
      { timeout: 20_000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => {
        const lines = String(stdout ?? "")
          .split("\n")
          .filter(Boolean)
          .map((l) => l.slice(0, BUG_LINE_MAX));
        // --grep exits 1 when nothing matched: an empty answer, not a failure.
        if (err && lines.length === 0 && err.code !== 1) {
          resolve({ args, error: err.message, lines: [] });
          return;
        }
        resolve({ args, total: lines.length, lines });
      },
    );
  });
}

async function transcriptEvidence(sessionKey, key, text) {
  const agentId = /^agent:([^:]+):/.exec(sessionKey)?.[1] ?? "main";
  const storePath = path.join(HOME, ".openclaw", "agents", agentId, "sessions", "sessions.json");
  let row;
  try {
    row = JSON.parse(fs.readFileSync(storePath, "utf8"))[sessionKey];
  } catch (err) {
    return { error: `sessions.json: ${err.message}` };
  }
  if (!row) return { error: `no sessions.json row for ${sessionKey}` };
  const file = row.sessionFile || path.join(path.dirname(storePath), `${row.sessionId}.jsonl`);
  const rowFacts = Object.fromEntries(
    Object.entries(row).filter(([k]) =>
      /^(sessionId|sessionFile|updatedAt|abortedLastRun|model|modelProvider)$|cli|claude/i.test(k),
    ),
  );
  // JSONL stores the text JSON-escaped: search for the escaped first line, and only when it is
  // long enough not to match everything.
  const firstLine = String(text ?? "")
    .split("\n")[0]
    .trim()
    .slice(0, 60);
  const needle = firstLine.length >= 12 ? JSON.stringify(firstLine).slice(1, -1) : "";
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    return { row: rowFacts, file, error: `transcript: ${err.message}` };
  }
  const matches = [];
  let keyKept = 0;
  let textKept = 0;
  let keyTotal = 0;
  let textTotal = 0;
  let lineCount = 0;
  let lastLine = "";
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: fs.createReadStream(file, "utf8"), crlfDelay: Infinity });
  for await (const line of rl) {
    lineCount++;
    lastLine = line;
    const hasKey = key ? line.includes(key) : false;
    const hasText = needle ? line.includes(needle) : false;
    keyTotal += hasKey ? 1 : 0;
    textTotal += hasText ? 1 : 0;
    const keep =
      (hasText && textKept < BUG_TRANSCRIPT_TEXT_LINES) ||
      (hasKey && keyKept < BUG_TRANSCRIPT_KEY_LINES);
    if (keep) {
      textKept += hasText ? 1 : 0;
      keyKept += hasKey && !hasText ? 1 : 0;
      matches.push({ line: lineCount, hasKey, hasText, text: line.slice(0, BUG_LINE_MAX) });
    }
  }
  return {
    row: rowFacts,
    file,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    lineCount,
    needle,
    keyLineTotal: keyTotal,
    textLineTotal: textTotal,
    matches,
    lastLine: lastLine.slice(0, BUG_LINE_MAX),
  };
}

async function handleBugReport(req, res) {
  if (req.method !== "POST") {
    json(res, 405, { error: "Method not allowed" });
    return;
  }
  if (!isPageCaller(req, "bug-report")) {
    json(res, 403, { error: "Bug reports can only be sent from the Tinker page" });
    return;
  }
  let report;
  try {
    report = JSON.parse((await readRequestBody(req, MAX_BUG_REPORT_BODY)).toString("utf8"));
  } catch (err) {
    json(res, err?.code === "OVERFLOW" ? 413 : 400, {
      error: err?.code === "OVERFLOW" ? "Report too large" : "Invalid JSON",
    });
    return;
  }
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    json(res, 400, { error: "Report must be a JSON object" });
    return;
  }
  const key = BUG_UUID.test(String(report.promptId ?? "")) ? String(report.promptId) : "";
  const sessionKey = typeof report.sessionKey === "string" ? report.sessionKey : "";
  const entry =
    report.outboxEntry && typeof report.outboxEntry === "object" ? report.outboxEntry : {};
  const now = Date.now();
  const typedAt = Number.isFinite(entry.ts) ? entry.ts : now - 2 * 3600_000;
  const anchor = Number.isFinite(entry.ackedAt) ? entry.ackedAt : typedAt;
  const sec = (ms) => `@${Math.floor(ms / 1000)}`;
  const [journalKey, journalAround, transcript] = await Promise.all([
    key
      ? gatewayJournal([`--since=${sec(typedAt - 5 * 60_000)}`, `--grep=${key}`])
      : Promise.resolve({ skipped: "no prompt key" }),
    gatewayJournal([`--since=${sec(anchor - 5_000)}`, `--until=${sec(anchor + 60_000)}`]),
    sessionKey
      ? transcriptEvidence(sessionKey, key, entry.text).catch((err) => ({ error: err.message }))
      : Promise.resolve({ skipped: "no session key" }),
  ]);
  // The key's lines keep the newest; the window around the ack keeps the lines nearest the ack.
  const trim = (j, newest) =>
    j.lines && j.lines.length > BUG_JOURNAL_MAX_LINES
      ? {
          ...j,
          lines: newest
            ? j.lines.slice(-BUG_JOURNAL_MAX_LINES)
            : j.lines.slice(0, BUG_JOURNAL_MAX_LINES),
          trimmedTo: BUG_JOURNAL_MAX_LINES,
        }
      : j;
  const server = {
    receivedAt: new Date(now).toISOString(),
    host: os.hostname(),
    gatewayJournalForKey: trim(journalKey, true),
    gatewayJournalAroundAck: trim(journalAround, false),
    transcript,
  };
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, "0");
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hms = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const kind = /^[a-z-]{1,40}$/.test(String(report.kind ?? "")) ? report.kind : "report";
  const dir = path.join(BUG_REPORT_DIR, day);
  const file = path.join(dir, `${hms}-${kind}-${key ? key.slice(0, 8) : "nokey"}.json`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ ...report, server }, null, 2), { mode: 0o600 });
    fs.appendFileSync(
      path.join(BUG_REPORT_DIR, "index.jsonl"),
      `${JSON.stringify({ at: server.receivedAt, kind, promptId: key || null, sessionKey, headline: report.headline ?? null, path: file })}\n`,
      { mode: 0o600 },
    );
  } catch (err) {
    console.error(`[tinker-prod-ui] bug report write failed: ${err.message}`);
    json(res, 500, { error: `Write failed: ${err.message}` });
    return;
  }
  console.log(`[tinker-prod-ui] bug report ${kind} ${key || "nokey"} → ${file}`);
  json(res, 201, { ok: true, path: file });
}

// FORK 2026-10-03: a page load left no trace on this server, and 15 of the 43 Tinker reloads in
// 48 h (2026-10-01/02) could not be explained afterwards: only the page knew why it reloaded. Each
// page now posts why it loaded (a pushed build, a manual refresh, a first open ...) once it is up,
// and the line lands in the disruption ledger next to the rebuilds and gateway restarts. Same guard
// as the bug report: only the Tinker page itself may post here.
const MAX_PAGE_LOAD_BODY = 4096;

async function handlePageLoad(req, res) {
  if (req.method !== "POST") {
    json(res, 405, { error: "Method not allowed" });
    return;
  }
  if (!isPageCaller(req, "page-load")) {
    json(res, 403, { error: "A page load can only be reported from the Tinker page" });
    return;
  }
  let report;
  try {
    report = JSON.parse((await readRequestBody(req, MAX_PAGE_LOAD_BODY)).toString("utf8"));
  } catch (err) {
    json(res, err?.code === "OVERFLOW" ? 413 : 400, {
      error: err?.code === "OVERFLOW" ? "Report too large" : "Invalid JSON",
    });
    return;
  }
  if (!isPlainObject(report)) {
    json(res, 400, { error: "Report must be a JSON object" });
    return;
  }
  // A value the page did not send, or sent with the wrong type, is recorded as unknown (null),
  // never as "" or 0: a 0 would read as "reloaded at once". Whitespace folds to one space so a
  // value cannot split the journal line below.
  const text = (v, max = 300) =>
    typeof v === "string" ? v.replace(/\s+/g, " ").slice(0, max) : null;
  const seconds = (ms) => (Number.isFinite(ms) ? Math.round(ms / 100) / 10 : null);
  const entry = {
    cause: text(report.cause, 40),
    detail: text(report.detail),
    when: text(report.when),
    bundle: text(report.bundle),
    prevBundle: text(report.prevBundle),
    navType: text(report.navType),
    deferredS: seconds(report.deferredMs),
    idleS: seconds(report.idleMs),
    busy: typeof report.busy === "boolean" ? report.busy : null,
    ageS: seconds(report.ageMs),
  };
  recordDisruption("page-load", entry);
  console.log(
    `[page-load] cause=${entry.cause} bundle=${entry.bundle ?? "?"} ${entry.detail ?? ""}`,
  );
  res.writeHead(204);
  res.end();
}

// FORK 2026-12-13 (need: see why the read-aloud reader stopped mid-answer; Spark Chrome logged a V8 OOM 9 s after
// ▶): the voice's failures lived only in the browser console. The page (tinker-ui voice-log.ts) now posts each one,
// and a heap reading at ▶ and every 10th paragraph, here; this writes one `[voice] …` line to the journal.
// Same guard and cap as the page-load report.
const MAX_VOICE_LOG_BODY = 4096;

/** The journal line for one voice report (exported shape is the page's VoiceLogLine). */
export function voiceLogText(report) {
  const text = (v, max) => (typeof v === "string" ? v.replace(/\s+/g, " ").slice(0, max) : null);
  const num = (v) => (Number.isFinite(v) ? v : null);
  const mb = (v) => (num(v) === null ? "?" : String(Math.round(v / 1048576)));
  const used = num(report.heapUsed);
  const limit = num(report.heapLimit);
  const pct = used !== null && limit ? ` (${Math.round((used / limit) * 100)}%)` : "";
  const parts = [
    `[voice] ${text(report.kind, 10) ?? "?"}`,
    `via=${text(report.via, 20) ?? "?"}`,
    `len=${num(report.textLen) ?? "?"}`,
    `heap=${mb(used)}/${mb(limit)}MB${pct}`,
  ];
  const extra = text(report.extra, 120);
  if (extra) parts.push(extra);
  const msg = text(report.msg, 600);
  if (msg) parts.push(msg);
  return parts.join(" ");
}

async function handleVoiceLog(req, res) {
  if (req.method !== "POST") {
    json(res, 405, { error: "Method not allowed" });
    return;
  }
  if (!isPageCaller(req, "voice-log")) {
    json(res, 403, { error: "A voice log can only be posted from the Tinker page" });
    return;
  }
  let report;
  try {
    report = JSON.parse((await readRequestBody(req, MAX_VOICE_LOG_BODY)).toString("utf8"));
  } catch (err) {
    json(res, err?.code === "OVERFLOW" ? 413 : 400, {
      error: err?.code === "OVERFLOW" ? "Report too large" : "Invalid JSON",
    });
    return;
  }
  if (!isPlainObject(report)) {
    json(res, 400, { error: "Report must be a JSON object" });
    return;
  }
  console.log(voiceLogText(report));
  res.writeHead(204);
  res.end();
}

// FORK 2026-11-11: the page's script (1.8 MB) and styles went out as they are on disk, and a rebuild
// gives the script a new name, so every rebuild cost each device the whole file again. Packed, they are
// a third. Packed once per file version and kept; pictures are packed already and stay as they are.
const GZIP_EXT = new Set([".js", ".mjs", ".css", ".html", ".svg", ".json", ".map", ".txt"]);
const gzipKept = new Map(); // file -> { mtimeMs, size, body }
function gzipOnce(file, stat, data) {
  const hit = gzipKept.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.body;
  }
  const body = zlib.gzipSync(data, { level: 6 });
  if (gzipKept.size > 200) {
    gzipKept.clear();
  }
  gzipKept.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, body });
  return body;
}

/** FORK 2026-12-03: the install's page settings, as the plugin hands them to the page (tinkerclaw-tinker pageSettings). */
function pageSettings() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(HOME, ".openclaw", "openclaw.json"), "utf8"));
    const { look, voice, titleLanguage, projects } =
      cfg?.plugins?.entries?.["tinkerclaw-tinker"]?.config ?? {};
    const name = cfg?.ui?.newChatName;
    return {
      ...(look ? { look } : {}),
      ...(voice?.engine === "browser" ? { voice } : {}),
      ...(titleLanguage === "messages" ? { titleLanguage } : {}),
      ...(projects?.enabled === true
        ? {
            projects: {
              openPhrase: projects.openPhrase,
              longChatMessages: projects.longChatMessages,
              ...(projects.files ? { files: projects.files } : {}),
            },
          }
        : {}),
      ...(typeof name === "string" ? { newChatName: name.trim() } : {}),
    };
  } catch {
    return {};
  }
}

/** The plugin's `csp` setting: "enforce" turns the page's full policy on (page-csp-api.mjs). */
function cspSetting() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(HOME, ".openclaw", "openclaw.json"), "utf8"));
    return cfg?.plugins?.entries?.["tinkerclaw-tinker"]?.config?.csp;
  } catch {
    return undefined;
  }
}

const handleCspReport = createCspReportHandler((line) => console.log(line));

function serveIndex(res) {
  const raw = fs.readFileSync(path.join(DIST, "index.html"), "utf8");
  const config = JSON.stringify({ token: TOKEN, ...pageSettings() }).replace(/</g, "\\u003c");
  const tag = `<script nonce="${applyPageCsp(res, cspSetting())}">window.__TINKER_CONFIG=${config}</script>`;
  const html = raw.includes("__TINKER_CONFIG") ? raw : raw.replace("</head>", `${tag}\n</head>`);
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
  });
  res.end(html);
}

// FORK 2026-09-24 — how long a proxied /tinker/api call may wait for the gateway to START
// answering. Chrome gives this host six HTTP connections, shared by these proxied calls and by
// the /api/ui-state mirror that prod-ui answers itself. With no limit here, a gateway whose
// event loop is pinned (5–17 min on 2026-09-23) held all six on context-anatomy calls and every
// tab open/close queued behind them — measured with a gateway that never answers HTTP: 6 calls
// held, the mirror stuck at 5 landed / 12 pending, the new tab never on disk. A reboot inside
// such a stall lost the tabs. Once the gateway has started a response it may stream as long as
// it likes; only the wait for the first byte is bounded.
const PROXY_FIRST_BYTE_TIMEOUT_MS = Number(process.env.TINKER_PROXY_TIMEOUT_MS || 30_000);

function proxyToGateway(req, res, rewritePath) {
  const headers = { ...req.headers, host: `${GW_HOST}:${GW_PORT}` };
  headers.authorization = `Bearer ${TOKEN}`;
  let firstByte = null;
  const pReq = http.request(
    {
      hostname: GW_HOST,
      port: GW_PORT,
      path: rewritePath ?? req.url,
      method: req.method,
      headers,
    },
    (pRes) => {
      clearTimeout(firstByte);
      res.writeHead(pRes.statusCode ?? 502, pRes.headers);
      pRes.pipe(res);
    },
  );
  firstByte = setTimeout(() => {
    if (!res.headersSent) {
      res.writeHead(504, { "Content-Type": "text/plain; charset=utf-8" });
    }
    res.end(`gateway did not answer within ${PROXY_FIRST_BYTE_TIMEOUT_MS} ms`);
    pReq.destroy();
  }, PROXY_FIRST_BYTE_TIMEOUT_MS);
  pReq.on("error", (err) => {
    clearTimeout(firstByte);
    if (res.writableEnded) return;
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    }
    res.end(`gateway proxy failed: ${err.message}`);
  });
  req.pipe(pReq);
}

// FORK 2026-10-21: a PDF link opened from the phone gets the same review tools as on desktop. The pdf-review viewer (apps/pdf-review, loopback :18820) under /pdf/, so the
// phone reaches it through the phone door like the rest of Tinker: same device token, same origin.
// The viewer finds its own base from its URL (viewer/web/base.js), so no path inside it is rewritten.
const PDF_REVIEW_PORT = Number(process.env.PDF_REVIEW_PORT || 18820);

function proxyToPdfReview(req, res, url) {
  const headers = { ...req.headers, host: `127.0.0.1:${PDF_REVIEW_PORT}` };
  delete headers.authorization;
  const pReq = http.request(
    {
      hostname: "127.0.0.1",
      port: PDF_REVIEW_PORT,
      path: (url.pathname.slice("/pdf".length) || "/") + url.search,
      method: req.method,
      headers,
    },
    (pRes) => {
      res.writeHead(pRes.statusCode ?? 502, pRes.headers);
      pRes.pipe(res);
    },
  );
  pReq.on("error", (err) => {
    console.error("[tinker-prod-ui] pdf-review proxy failed", err);
    if (res.writableEnded) return;
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`pdf-review is not answering on 127.0.0.1:${PDF_REVIEW_PORT}: ${err.message}`);
  });
  req.pipe(pReq);
}

// FORK 2026-12-28: the live voice talk page (apps/live-voice, loopback :18832) under /live/, so the
// microphone works on the secure phone-door address like the rest of Tinker. Same pattern as /pdf/; the
// prefix is stripped and the page uses relative URLs. Test: scripts/tinker-prod-ui.live.test.mjs.
// Review 2026-12-28 finding 4: the talk page can steer his workers, so a page of another site in a browser
// on this machine (DNS rebinding, a foreign Origin) gets a 403 here (isOwnPage), and the service itself
// answers only its own loopback Host and Origin, so Host and any Origin are rewritten to that form.
const LIVE_VOICE_PORT = Number(process.env.LIVE_VOICE_PORT || 18832);

function routeLiveVoice(req, res, url) {
  if (url.pathname === "/live") {
    res.writeHead(302, { Location: "/live/" + url.search });
    res.end();
    return true;
  }
  if (!url.pathname.startsWith("/live/")) return false;
  if (!isOwnPage(req)) {
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
    res.end('{"error":"not this page"}');
    return true;
  }
  const headers = { ...req.headers, host: `127.0.0.1:${LIVE_VOICE_PORT}` };
  if (headers.origin !== undefined) headers.origin = `http://127.0.0.1:${LIVE_VOICE_PORT}`;
  delete headers.authorization;
  delete headers.cookie;
  const pReq = http.request(
    {
      hostname: "127.0.0.1",
      port: LIVE_VOICE_PORT,
      path: url.pathname.slice("/live".length) + url.search,
      method: req.method,
      headers,
    },
    (pRes) => {
      res.writeHead(pRes.statusCode ?? 502, pRes.headers);
      pRes.pipe(res);
    },
  );
  // A page that goes away mid-turn stops its upstream request too (review 6b).
  res.on("close", () => {
    if (!res.writableFinished) pReq.destroy();
  });
  pReq.on("error", (err) => {
    if (res.destroyed || res.writableEnded) return;
    console.error("[tinker-prod-ui] live-voice proxy failed", err);
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`live-voice is not answering on 127.0.0.1:${LIVE_VOICE_PORT}: ${err.message}`);
  });
  req.pipe(pReq);
  return true;
}

// FORK 2026-10-21: serve Zen Mail through the phone app the same way as the PDF reader. Zen Mail (apps/zen-mail, loopback :18804) under /zen/, reached through the phone
// door like /pdf/. Its page finds its own base from its URL. It answers button presses only from its own
// origin, so the Origin header is rewritten to it: the door and Tinker have already admitted the caller.
const ZEN_MAIL_PORT = Number(process.env.ZEN_MAIL_PORT || 18804);
const ZEN_WORLDS_PATH = "/api/zen-worlds";
const PAIRED_WORLDS = GANTT_AREA_ENABLED || process.env.ZEN_MAIL_PAIRED_WORLDS === "1";

function proxyToZenMail(req, res, url) {
  const upstreamPath = url.pathname.slice("/zen".length) || "/";
  if (PAIRED_WORLDS) {
    // Compare the normalized route, not the query or the spelling used by the browser. The
    // paired data endpoint is private; only the authenticated bridge may call it.
    let normalized;
    try {
      normalized = path.posix.normalize(
        decodeURIComponent(upstreamPath)
          .replaceAll("\\", "/")
          .replace(/;[^/]*|[\t\r\n]/g, ""),
      );
    } catch {
      return json(res, 400, { ok: false, error: "Invalid Zen route" });
    }
    if (/^\/api\/worlds(?:\/|$)/i.test(normalized)) {
      return json(res, 404, {
        ok: false,
        error: "Worlds data is only available on the paired route",
      });
    }
  }
  const headers = { ...req.headers, host: `127.0.0.1:${ZEN_MAIL_PORT}` };
  delete headers.authorization;
  delete headers["proxy-authorization"];
  delete headers.cookie;
  delete headers["x-jarvis-device"];
  delete headers["x-tinker-seat"];
  for (const name of Object.keys(headers)) {
    if (name.startsWith("x-zen-internal") || name.startsWith("x-zen-device")) delete headers[name];
  }
  if (headers.origin) headers.origin = `http://127.0.0.1:${ZEN_MAIL_PORT}`;
  delete headers.referer;
  const pReq = http.request(
    {
      hostname: "127.0.0.1",
      port: ZEN_MAIL_PORT,
      path: upstreamPath + url.search,
      method: req.method,
      headers,
    },
    (pRes) => {
      res.writeHead(pRes.statusCode ?? 502, pRes.headers);
      pRes.pipe(res);
    },
  );
  pReq.on("error", (err) => {
    console.error("[tinker-prod-ui] zen-mail proxy failed", err);
    if (res.writableEnded) return;
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`Zen Mail is not answering on 127.0.0.1:${ZEN_MAIL_PORT}: ${err.message}`);
  });
  req.pipe(pReq);
}

// FORK 2026-10-25 (the owner: a running long job is a row in the chat, where the thinking indicator is, not a
// card pasted into a reply). The page asks for THIS chat's running jobs and draws them itself. Read-only;
// only `lj-<id>` dirs whose state.json moved in the last 6 h are opened (a worker writes every few seconds,
// so a dead one drops off), and only jobs whose `session` is the asking chat's come back. Same-origin only:
// no CORS header, unlike the per-id route below, which a sandboxed card frame has to reach.
// FORK 2026-10-27 (the owner: a running job shows as busy on every tab, not only the one on screen): `?all=1`
// returns every chat's running jobs in one read, each naming its chat in `session`; the page keeps that
// census and every tab asks it. An older page still sends `?session=`.
const LONGJOB_ROOT = path.join(HOME, ".openclaw", "canvas", "documents");
const LONGJOB_LIST_MAX_AGE_MS = 6 * 3600_000;

/** The page's session key and a worker's TC_SESSION_KEY can differ by an `agent:main:` style prefix. */
function longjobSessionMatches(jobSession, asked) {
  if (typeof jobSession !== "string" || !jobSession || !asked) {
    return false;
  }
  return (
    jobSession === asked || jobSession.endsWith(":" + asked) || asked.endsWith(":" + jobSession)
  );
}

// Worlds must distinguish a healthy empty read from an incomplete one; the chat list
// keeps its existing best-effort behavior when a card disappears or cannot be read.
async function readRunningLongjobs(matches, { complete = false } = {}) {
  const now = Date.now();
  let names = [];
  try {
    if (complete && !(await fs.promises.lstat(LONGJOB_ROOT)).isDirectory()) {
      throw new Error("Invalid longjob directory");
    }
    names = await fs.promises.readdir(LONGJOB_ROOT);
  } catch (err) {
    if (complete) throw err;
    if (err?.code !== "ENOENT") {
      console.error("[tinker-prod-ui] longjob list: readdir failed", err);
    }
  }
  const jobs = [];
  for (const name of names) {
    if (!/^lj-[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
      continue;
    }
    const dir = path.join(LONGJOB_ROOT, name);
    const file = path.join(dir, "state.json");
    try {
      if (complete && !(await fs.promises.lstat(dir)).isDirectory()) {
        throw new Error("Invalid longjob card directory");
      }
      const st = await (complete ? fs.promises.lstat(file) : fs.promises.stat(file));
      if (complete && (!st.isFile() || st.size > 1_000_000)) {
        throw new Error("Invalid longjob state file");
      }
      if (now - st.mtimeMs > LONGJOB_LIST_MAX_AGE_MS) {
        continue;
      }
      const raw = JSON.parse(await fs.promises.readFile(file, "utf8"));
      if (
        complete &&
        (typeof raw?.status !== "string" ||
          (raw.status === "running" && raw.id !== name && raw.id !== name.slice(3)))
      ) {
        throw new Error("Invalid longjob state");
      }
      const job = shownInChat(raw);
      if (job?.status === "running" && matches(job, raw)) {
        jobs.push(job);
      }
    } catch (err) {
      if (complete) throw err;
      // missing or mid-rename state file: it is read again on the next poll
    }
  }
  jobs.sort(
    (a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || String(a.id).localeCompare(String(b.id)),
  );
  return jobs;
}

// FORK 2026-12-22 (owner 12:14: the strip's stop buttons move into the Workers rail): ■ on one long job's helper row.
// `longjob.mjs stop --id <id> --no-wake`: the job ends and records ⏹; its chat is not woken, because a job's wake text
// usually says "continue", which would start again what he has just stopped. Page-only, as the other buttons.
const LONGJOB_CLI = path.join(HOME, ".claude", "skills", "longjob", "scripts", "longjob.mjs");
async function handleLongjobStop(req, res) {
  if (req.method !== "POST") {
    json(res, 405, { error: "Method not allowed" });
    return;
  }
  if (!isPageCaller(req, "longjob-stop")) {
    json(res, 403, { error: "A long job can only be stopped from the Tinker page" });
    return;
  }
  let id = "";
  try {
    id = String(JSON.parse((await readRequestBody(req, 4096)).toString("utf-8"))?.id ?? "");
  } catch {
    json(res, 400, { error: "body must be JSON with an id" });
    return;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(id)) {
    json(res, 400, { error: "not a long job id" });
    return;
  }
  execFile(
    process.execPath,
    [
      LONGJOB_CLI,
      "stop",
      "--id",
      id,
      "--no-wake",
      "--why",
      "stopped by the owner from the Workers rail",
    ],
    { timeout: 30_000 },
    (err, stdout, stderr) => {
      if (err) {
        console.error("[longjob-stop]", id, err, String(stderr).slice(-400));
        json(res, 500, {
          error: String(stderr || err.message)
            .trim()
            .slice(-300),
        });
        return;
      }
      json(res, 200, { ok: true, id, out: String(stdout).trim().slice(-300) });
    },
  );
}

async function handleLongjobList(url, res) {
  const session = url.searchParams.get("session") || "";
  const all = url.searchParams.get("all") === "1";
  if (!session && !all) {
    json(res, 400, { error: "session or all=1 required" });
    return;
  }
  const jobs = await readRunningLongjobs(
    (job) => all || longjobSessionMatches(job.session, session),
  );
  json(res, 200, { jobs });
}

async function worldsJobsForSessions(keys) {
  const allowed = new Set(keys);
  // The mapped chat and original launcher must both be in scope. Never infer an
  // association from suffixes, nested agent entries, or a chat override alone.
  const jobs = await readRunningLongjobs(
    (job, raw) =>
      allowed.has(job.session) &&
      allowed.has(raw.session) &&
      (raw.chat === undefined || typeof raw.chat === "string") &&
      (raw.acct === undefined || typeof raw.acct === "string"),
    { complete: true },
  );
  const timestamp = (at) => (typeof at === "number" || typeof at === "string" ? at : undefined);
  return jobs.map(
    ({
      id,
      session,
      status,
      label,
      updatedAt,
      finishedAt,
      startedAt,
      acct,
      zen,
      project,
      link,
    }) => ({
      id,
      session,
      status,
      label: typeof label === "string" ? label : undefined,
      acct,
      zen: typeof zen === "string" ? zen : undefined,
      project: typeof project === "string" ? project : undefined,
      updatedAt: timestamp(updatedAt),
      finishedAt: timestamp(finishedAt),
      startedAt: timestamp(startedAt),
      link: typeof link?.href === "string" ? { href: link.href } : undefined,
    }),
  );
}

// FORK 2026-11-14 — the owner asked to see the work hidden behind a long job's row. The agents behind a long job
// and their work since they started, read from their Claude Code transcripts (lib/longjob-trail.mjs). The page
// sends a byte cursor per agent (`?c=key:byte,…`) and gets only what is new. A job with no agent (a download, a
// build) answers with the tail of its own output instead. Same-origin only: a trail holds whatever the agent
// read and ran.
const trailReader = createTrailReader({ home: HOME });

async function handleLongjobTrail(id, url, req, res) {
  const r = await jobTrailBody(trailReader, LONGJOB_ROOT, id, url.searchParams.get("c"));
  if (r.status !== 200) {
    json(res, r.status, r.body);
    return;
  }
  sendCompressed(req, res, 200, "application/json; charset=utf-8", JSON.stringify(r.body));
}

// FORK 2026-11-20 — "Tokens per person" on an agent with no hive door: the owner's own use next to
// the people of his other hosts (scripts/own-usage.mjs has the why). The page asks /api/usage and
// gets what that command prints. The command reads the whole call ledger (1.9 s on a 6 GB ledger,
// measured on a Raspberry Pi 5) and may ask other hosts over ssh, so it runs as a child process,
// never in this loop, and its answer is kept per time zone: a fresh one (5 minutes) is served as it
// is; an older one is served at once while a new run replaces it; only the first request of a zone
// waits for the run. Same-origin only: the report names people.
const OWN_USAGE_SCRIPT = path.join(ROOT, "scripts", "own-usage.mjs");
const OWN_USAGE_FRESH_MS = 5 * 60_000;
// A report in which a peer host did not answer is kept only a minute, so its people appear soon after
// the host comes back (2026-11-20: they stayed missing for minutes after the host was updated).
const OWN_USAGE_PARTIAL_FRESH_MS = Number(process.env.TINKER_USAGE_PARTIAL_MS || 60_000);
// The ledger scan alone took 88-122 s on the Pi's 49.5 GB ledger (2026-12-27); at 90 s the run was
// killed and the panel kept an old answer. The last good answer is served while a run is going.
const OWN_USAGE_RUN_MS = 240_000;
const OWN_USAGE_RETRY_MS = 60_000;
const OWN_USAGE_MAX_ZONES = 8;
const OWN_USAGE_ZONE_RE = /^[A-Za-z0-9_+\-/]{1,64}$/;
/** zone -> { at, body, run }: the last report for that zone, and the run that is replacing it. */
const ownUsage = new Map();

function runOwnUsage(zone) {
  const known = ownUsage.get(zone);
  if (known?.run) {
    return known.run;
  }
  const run = new Promise((resolve) => {
    execFile(
      process.execPath,
      [OWN_USAGE_SCRIPT, "report", ...(zone ? ["--tz", zone] : [])],
      { timeout: OWN_USAGE_RUN_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        let body = null;
        let partial = false;
        if (!err) {
          try {
            const report = JSON.parse(String(stdout));
            if (Array.isArray(report?.rows) && Array.isArray(report?.days)) {
              body = JSON.stringify(report);
              partial = (report.peers ?? []).some((p) => !p?.ok);
            }
          } catch {
            // not JSON: no report, said below
          }
        }
        const last = ownUsage.get(zone);
        if (body) {
          ownUsage.set(zone, { at: Date.now(), body, partial });
        } else {
          // The last good answer stays, and the next try waits a minute: a command that fails
          // would otherwise run again on every request.
          ownUsage.set(zone, { at: last?.at ?? 0, body: last?.body ?? null, failedAt: Date.now() });
          const why = err ? String(err.message ?? err).split("\n")[0] : "not a usage report";
          console.error(`[own-usage] no report (${zone || "local zone"}): ${why}`);
        }
        resolve(body);
      },
    );
  });
  ownUsage.set(zone, { at: known?.at ?? 0, body: known?.body ?? null, run });
  return run;
}

async function handleOwnUsage(url, req, res) {
  const asked = url.searchParams.get("tz") ?? "";
  const zone = OWN_USAGE_ZONE_RE.test(asked) ? asked : "";
  if (!ownUsage.has(zone) && ownUsage.size >= OWN_USAGE_MAX_ZONES) {
    ownUsage.delete(ownUsage.keys().next().value);
  }
  const known = ownUsage.get(zone);
  const freshMs = known?.partial ? OWN_USAGE_PARTIAL_FRESH_MS : OWN_USAGE_FRESH_MS;
  const fresh = Boolean(known?.body) && Date.now() - known.at < freshMs;
  const resting = Date.now() - (known?.failedAt ?? 0) < OWN_USAGE_RETRY_MS;
  let body = known?.body ?? null;
  if (!fresh && !resting) {
    const run = runOwnUsage(zone);
    if (!body) {
      body = await run;
    }
  }
  if (!body) {
    json(res, 503, { error: "no usage report on this host" });
    return;
  }
  sendCompressed(req, res, 200, "application/json; charset=utf-8", body);
}

// FORK 2026-12-06 (pending decisions): the decisions that wait for the owner, filed by `openclaw-ticket.mjs need`
// beside each desk file. The module holds the routes and the pushes (createPendingApi); this server only routes
// to it. A dynamic import, so a copy of this server without the module beside it (tests copy it with its named
// libs only) still starts, and the two routes answer 503.
// FORK 2026-12-11: the mega-chat is a plugin (extensions/tinkerclaw-megachat, bible §5.8BO). Its store loads from there, and its routes (pending decisions, the per-area Gantt) answer only while
// openclaw.json has the plugin on: not denied, in plugins.allow when there is one, its entry not enabled:false.
// Read at most every 10 s, so `openclaw plugins disable tinkerclaw-megachat` reaches this server without a restart.
const MEGACHAT_ID = "tinkerclaw-megachat";
const MEGACHAT_DIR = path.join(ROOT, "extensions", MEGACHAT_ID);
let megachatSeen = { at: 0, on: false };
function megachatOnIn(cfg) {
  const p = cfg?.plugins ?? {};
  if (p.enabled === false) return false;
  if (Array.isArray(p.deny) && p.deny.includes(MEGACHAT_ID)) return false;
  if (Array.isArray(p.allow) && !p.allow.includes(MEGACHAT_ID)) return false;
  return p.entries?.[MEGACHAT_ID]?.enabled !== false;
}
function megachatOn() {
  const now = Date.now();
  if (now - megachatSeen.at > 10_000) {
    let on = false;
    try {
      on = megachatOnIn(
        JSON.parse(fs.readFileSync(path.join(HOME, ".openclaw", "openclaw.json"), "utf8")),
      );
    } catch {}
    megachatSeen = { at: now, on };
  }
  return megachatSeen.on;
}

let pendingApi = null;
try {
  const { createPendingApi } = await import(
    pathToFileURL(path.join(MEGACHAT_DIR, "lib", "pending-decisions.mjs")).href
  );
  pendingApi = createPendingApi({
    deskFileForSeat: (seat) =>
      seat ? stateFileForSeat(seat) : REQUIRE_SEAT ? null : LEGACY_STATE_FILE,
    seatOf: seatIdFromReq,
    log: (line) => console.log(line),
  });
} catch (err) {
  console.error(
    `[pending] off: ${MEGACHAT_ID}/lib/pending-decisions.mjs did not load (${err?.code ?? err?.message ?? err})`,
  );
}

// FORK 2026-12-11 (tasks panel): the Tasks panel's board (task-cards/ beside each desk file), the same way.
let tasksApi = null;
try {
  const { createTasksApi } = await import(
    pathToFileURL(path.join(MEGACHAT_DIR, "lib", "task-cards-api.mjs")).href
  );
  tasksApi = createTasksApi({
    deskFileForSeat: (seat) =>
      seat ? stateFileForSeat(seat) : REQUIRE_SEAT ? null : LEGACY_STATE_FILE,
    seatOf: seatIdFromReq,
    log: (line) => console.log(line),
  });
} catch (err) {
  console.error(
    `[tasks] off: ${MEGACHAT_ID}/lib/task-cards-api.mjs did not load (${err?.code ?? err?.message ?? err})`,
  );
}

// FORK 2026-12-13 (one butler): the one "By the way" line, POST /api/bring-up (offer/glimpse/ack/undo), owner only.
// Same-origin and a seatless desk are not identity. Require a verified owner device on every request.
async function isBringUpOwner(req) {
  if (REQUIRE_SEAT || req.headers["x-tinker-seat"] !== undefined || !isOwnPage(req)) return false;
  return isGanttOwner(req);
}
let bringUpApi = null;
try {
  const { createBringUpApi } = await import(
    pathToFileURL(path.join(MEGACHAT_DIR, "lib", "bring-up-api.mjs")).href
  );
  bringUpApi = createBringUpApi({
    deskFile: () => (REQUIRE_SEAT ? null : LEGACY_STATE_FILE),
    isOwner: isBringUpOwner,
    log: (line) => console.log(line),
  });
} catch (err) {
  console.error(
    `[bring-up] off: ${MEGACHAT_ID}/lib/bring-up-api.mjs did not load (${err?.code ?? err?.message ?? err})`,
  );
}

let zenBridge = null;
if (GANTT_AREA_ENABLED) {
  try {
    const { createZenBridge } = await import(
      pathToFileURL(path.join(MEGACHAT_DIR, "lib", "zen-bridge.mjs")).href
    );
    const { readWorldRecords } = await import(
      pathToFileURL(path.join(MEGACHAT_DIR, "lib", "zen-records.mjs")).href
    );
    zenBridge = createZenBridge({
      deskFile: LEGACY_STATE_FILE,
      isOwner: isBringUpOwner,
      zenPort: ZEN_MAIL_PORT,
      settingsFile: path.join(
        process.env.ZEN_MAIL_DATA ?? path.join(HOME, ".local", "share", "zen-mail"),
        "settings.json",
      ),
      jobRoot: LONGJOB_ROOT,
      readRecords: (options) =>
        readWorldRecords({ ...options, jobsForSessions: worldsJobsForSessions }),
    });
  } catch (err) {
    console.error(
      `[zen-worlds] off: ${MEGACHAT_ID}/lib/zen-bridge.mjs did not load (${err?.code ?? err?.message ?? err})`,
    );
  }
}

async function handleZenWorlds(req, res, url) {
  if (req.url !== ZEN_WORLDS_PATH) {
    return json(res, 404, { ok: false, error: "Not found" });
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return json(res, 405, { ok: false, error: "POST required" });
  }
  const site = req.headers["sec-fetch-site"];
  if (
    (site !== undefined && site !== "same-origin") ||
    req.headers.origin !== `http://${req.headers.host}` ||
    !isPageCaller(req, "zen-worlds") ||
    !(await isBringUpOwner(req))
  ) {
    return json(res, 403, { ok: false, error: "Only the paired owner page can open Worlds" });
  }
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    return json(res, 415, { ok: false, error: "JSON required" });
  }
  if (!GANTT_AREA_ENABLED || !megachatOn() || !zenBridge) {
    return json(res, 503, { ok: false, error: "Paired Worlds is off" });
  }
  try {
    await zenBridge.handle(req, res, url);
  } catch {
    // Do not leak body, settings, or the internal response in a proxy error.
    if (res.headersSent) res.destroy();
    else json(res, 502, { ok: false, error: "Worlds could not load" });
  }
}

const TASKS_PATHS = new Set([
  "/api/tasks",
  "/api/tasks/seen",
  "/api/tasks/dismiss",
  "/api/tasks/restore",
  "/api/tasks/discussed",
  // FORK 2026-12-12 (mega-chat reminder): the per-area Auto-remind switch.
  "/api/tasks/reminder",
]);

let ganttAreaRoute = null;
try {
  ganttAreaRoute = await import(
    pathToFileURL(path.join(MEGACHAT_DIR, "lib", "gantt-area-route.mjs")).href
  );
} catch (err) {
  console.error(
    `[gantt-area] off: ${MEGACHAT_ID}/lib/gantt-area-route.mjs did not load (${err?.code ?? err?.message ?? err})`,
  );
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const pathname = url.pathname;
  if (pathname === ZEN_WORLDS_PATH) {
    void handleZenWorlds(req, res, url);
    return;
  }
  if (pathname === "/api/longjob/list") {
    void handleLongjobList(url, res);
    return;
  }
  if (pathname === "/api/longjob/stop") {
    void handleLongjobStop(req, res);
    return;
  }
  // FORK 2026-10-21: on a phone the progress bar reported its server as unreachable. A
  // longjob card polled http://127.0.0.1:18931, which only works on the machine running the job. The
  // card now polls this page's own server, so it works wherever Tinker is open. Read-only, one JSON
  // file per job id; the id is validated before it touches a path. CORS: the card is a sandboxed
  // srcdoc frame (origin "null").
  const lj = /^\/api\/longjob\/([a-z0-9][a-z0-9-]{0,63})\/state\.json$/.exec(pathname);
  if (lj) {
    const file = path.join(
      os.homedir(),
      ".openclaw",
      "canvas",
      "documents",
      `lj-${lj[1]}`,
      "state.json",
    );
    fs.readFile(file, (err, buf) => {
      res.writeHead(err ? 404 : 200, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
      });
      res.end(err ? '{"error":"no such job"}' : buf);
    });
    return;
  }
  const ljTrail = /^\/api\/longjob\/([a-z0-9][a-z0-9-]{0,63})\/trail$/.exec(pathname);
  if (ljTrail) {
    if (!isOwnPage(req)) {
      json(res, 403, { error: "not from this page" });
      return;
    }
    void handleLongjobTrail(ljTrail[1], url, req, res);
    return;
  }
  // FORK 2026-12-23: what the page's policy stopped, or would stop. A sandboxed card reports with Origin "null".
  if (pathname === CSP_REPORT_PATH) {
    if (req.headers.origin !== "null" && !isOwnPage(req)) {
      json(res, 403, { error: "not from this page" });
      return;
    }
    void handleCspReport(req, res);
    return;
  }
  // FORK 2026-11-14: the routes that write files, run a script, carry the gateway Bearer or borrow
  // Zen Mail's Origin answer only this page and local tools (isOwnPage).
  if (
    (pathname === "/api/ui-state" ||
      pathname === "/api/open-file" ||
      pathname.startsWith("/api/gantt/") ||
      pathname === "/api/chain/requests" ||
      pathname === "/api/pending" ||
      pathname === "/api/pending/answer" ||
      pathname === "/api/pending/read" ||
      pathname === "/api/pending/receipt" ||
      pathname === "/api/pending/dismiss" ||
      TASKS_PATHS.has(pathname) ||
      pathname === "/api/bring-up" ||
      pathname === "/api/kit-content" ||
      pathname === "/api/save-file" ||
      pathname === "/api/usage" ||
      pathname.startsWith("/zen/") ||
      pathname.startsWith("/tinker/api/") ||
      pathname === "/tinker/api") &&
    !isOwnPage(req)
  ) {
    json(res, 403, { error: "not from this page" });
    return;
  }
  if (pathname === "/api/ui-state") {
    void handleUiState(req, res);
    return;
  }
  if (pathname === "/api/open-file") {
    void handleOpenFile(req, res);
    return;
  }
  if (pathname.startsWith("/api/gantt/")) {
    void handleGantt(pathname.slice("/api/gantt/".length), url, req, res);
    return;
  }
  if (pathname === "/api/chain/requests") {
    handleChainRequests(url, req, res);
    return;
  }
  if (
    pathname === "/api/pending" ||
    pathname === "/api/pending/answer" ||
    pathname === "/api/pending/read" ||
    pathname === "/api/pending/receipt" ||
    pathname === "/api/pending/dismiss"
  ) {
    if (!pendingApi) {
      json(res, 503, {
        error: `pending decisions are off: ${MEGACHAT_ID}/lib/pending-decisions.mjs did not load`,
      });
      return;
    }
    if (!megachatOn()) {
      json(res, 503, { error: `pending decisions are off: the ${MEGACHAT_ID} plugin is disabled` });
      return;
    }
    // FORK 2026-12-14 (one butler s2): a Read/glimpse receipt is the owner's own act, so it takes the same
    // verified-owner-device check as /api/bring-up, on every method, before the desk or the store is read.
    if (pathname === "/api/pending/receipt") {
      void (async () => {
        if (!(await isBringUpOwner(req))) {
          json(res, 403, { error: "owner only" });
          return;
        }
        await pendingApi.handle(req, res, url);
      })();
      return;
    }
    void pendingApi.handle(req, res, url);
    return;
  }
  // FORK 2026-12-11 (tasks panel): the board's routes, gated as the pending ones.
  if (TASKS_PATHS.has(pathname)) {
    if (!tasksApi) {
      json(res, 503, {
        error: `the tasks board is off: ${MEGACHAT_ID}/lib/task-cards-api.mjs did not load`,
      });
      return;
    }
    if (!megachatOn()) {
      json(res, 503, { error: `the tasks board is off: the ${MEGACHAT_ID} plugin is disabled` });
      return;
    }
    void tasksApi.handle(req, res, url);
    return;
  }
  if (pathname === "/api/bring-up") {
    if (!bringUpApi || !megachatOn()) {
      json(res, 503, {
        error: `bring-up is off: the ${MEGACHAT_ID} plugin is disabled or did not load`,
      });
      return;
    }
    void bringUpApi.handle(req, res);
    return;
  }
  if (pathname === "/api/usage") {
    void handleOwnUsage(url, req, res);
    return;
  }
  // FORK 2026-12-22 (owner 12:47): the last effort each chat's run reported, for worker cards on a fresh page.
  if (pathname === "/api/worker-effort") {
    if (!isOwnPage(req)) {
      json(res, 403, { error: "only this server's own page may read worker efforts" });
      return;
    }
    json(res, 200, { sessions: workerEffortStore.snapshot() });
    return;
  }
  // FORK 2026-09-30: hot deploys: what this server
  // serves NOW. Every open page compares it with the bundle it runs and reloads onto a new one.
  if (pathname === "/api/ui-build") {
    json(res, 200, {
      bundle: servedBundle(),
      server: SERVER_SOURCE_HASH.slice(0, 12),
      // FORK 2026-12-26: the per-page devices and the phone app's last page are the owner's: only his
      // own page sees them (a seat page or a paired door gets the counts only).
      pages: censusFor(pageCensus(), isOwnPage(req) && !seatIdFromReq(req)),
      // FORK 2026-10-03: the last build pushed to open pages and the rebuild behind it.
      lastPush,
    });
    return;
  }
  if (pathname === "/api/ui-events") {
    handleUiEvents(req, res);
    return;
  }
  if (pathname === "/api/rebuild/fe") {
    void handleRebuild("fe", req, res);
    return;
  }
  if (pathname === "/api/rebuild/be") {
    void handleRebuild("be", req, res);
    return;
  }
  if (pathname === "/api/freeze-thaw" || pathname.startsWith("/api/freeze-thaw/")) {
    void handleFreezeThaw(pathname.slice("/api/freeze-thaw/".length), req, res);
    return;
  }
  if (pathname === "/api/bug-report") {
    void handleBugReport(req, res);
    return;
  }
  if (pathname === "/api/page-load") {
    void handlePageLoad(req, res);
    return;
  }
  if (pathname === "/api/voice-log") {
    void handleVoiceLog(req, res);
    return;
  }
  if (pathname === "/api/kit-content") {
    proxyToGateway(req, res, `/tinker/api/kit-content${url.search}`);
    return;
  }
  if (pathname === "/api/save-file") {
    proxyToGateway(req, res, `/tinker/api/save-file${url.search}`);
    return;
  }
  if (pathname === "/pdf" || pathname.startsWith("/pdf/")) {
    proxyToPdfReview(req, res, url);
    return;
  }
  if (routeLiveVoice(req, res, url)) return;
  if (pathname === "/zen") {
    res.writeHead(302, { Location: "/zen/" + url.search });
    res.end();
    return;
  }
  if (pathname.startsWith("/zen/")) {
    proxyToZenMail(req, res, url);
    return;
  }
  if (pathname === "/") {
    res.writeHead(302, { Location: "/tinker/" });
    res.end();
    return;
  }
  if (pathname.startsWith("/tinker/api/") || pathname === "/tinker/api") {
    proxyToGateway(req, res);
    return;
  }
  if (!pathname.startsWith("/tinker")) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  res.setHeader("Content-Security-Policy", BASE_CSP);
  let rel = pathname.slice("/tinker".length) || "/";
  if (rel === "/" || rel === "/index.html") {
    serveIndex(res);
    return;
  }
  const ext = path.extname(rel).toLowerCase();
  const filePath = path.resolve(DIST, `.${rel}`);
  if (!filePath.startsWith(DIST + path.sep) && filePath !== DIST) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }
  try {
    // A top-level picture may also sit in ~/.openclaw/tinker/diagrams; the newest copy wins (lib/diagram-file.mjs).
    const picked = pickDiagramFile(rel, DIST);
    const servePath = picked?.file ?? filePath;
    const stat = picked?.stat ?? fs.statSync(filePath);
    if (stat.isFile()) {
      const data = fs.readFileSync(servePath);
      const headers = {
        "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream",
        "Cache-Control": rel.startsWith("/assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      };
      let body = data;
      if (
        GZIP_EXT.has(ext) &&
        data.length > 1400 &&
        /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))
      ) {
        body = gzipOnce(servePath, stat, data);
        headers["Content-Encoding"] = "gzip";
        headers.Vary = "Accept-Encoding";
      }
      res.writeHead(200, headers);
      res.end(body);
      return;
    }
  } catch {
    // fall through
  }
  if (!ext || ext === ".html") {
    serveIndex(res);
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

server.on("upgrade", (req, clientSocket, head) => {
  const gwSocket = net.connect(GW_PORT, GW_HOST, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const v = Array.isArray(value) ? value.join(", ") : value;
      if (key.toLowerCase() === "host") {
        lines.push(`Host: ${GW_HOST}:${GW_PORT}`);
      } else {
        lines.push(`${key}: ${v}`);
      }
    }
    lines.push("", "");
    gwSocket.write(lines.join("\r\n"));
    if (head?.length) gwSocket.write(head);
    gwSocket.pipe(clientSocket);
    clientSocket.pipe(gwSocket);
  });
  gwSocket.on("error", () => clientSocket.destroy());
  clientSocket.on("error", () => gwSocket.destroy());
});

// A rebuild's result outlives the self-restart it may have triggered (restartSelfIfChanged).
restoreRebuildResults();
watchServedBundle();

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[tinker-prod-ui] production Tinker (no HMR) http://127.0.0.1:${PORT}/tinker/`);
  console.log(`[tinker-prod-ui] dist=${DIST} gateway=${GW_HOST}:${GW_PORT}`);
  console.log(
    `[tinker-prod-ui] desk=${REQUIRE_SEAT ? "per-seat only (TINKER_REQUIRE_SEAT=1)" : `${LEGACY_STATE_FILE} for seat-less requests, per-seat under data/seats/`}`,
  );
});

// Secret Keeper (2026-11-28): openclaw.json may hold "${NAME}" instead of the gateway token; resolved like the
// gateway does (process env, then ~/.openclaw/.env). Canonical copy: ~/src/tinkerclaw/scripts/lib/config-ref.mjs
// --- resolveConfigRef: begin (keep identical in every copy) ---
function resolveConfigRef(v) {
  const m = typeof v === "string" ? /^\$\{([A-Z_][A-Z0-9_]*)\}$/.exec(v) : null;
  if (!m) return v;
  if (process.env[m[1]]) return process.env[m[1]];
  try {
    const fs = process.getBuiltinModule("node:fs");
    const p = process
      .getBuiltinModule("node:path")
      .join(process.getBuiltinModule("node:os").homedir(), ".openclaw", ".env");
    for (const line of fs.readFileSync(p, "utf8").split("\n")) {
      const k = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (k && k[1] === m[1] && k[2]) return k[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {}
  return undefined;
}
// --- resolveConfigRef: end ---
