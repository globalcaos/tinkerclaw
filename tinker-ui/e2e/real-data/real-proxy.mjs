/**
 * A built tinker-ui against the LIVE gateway's data, read-only (2026-10-05, bug-log
 * busy-tab-history-and-eeg). Serves the dist under /tinker/, answers the connect handshake itself,
 * forwards ONLY chat.history and sessions.list to the gateway (and sessions.subscribe plus every
 * live event with FORWARD_EVENTS=1, so the page sees real runs and its busy gates engage), proxies
 * GET /tinker/api/context-anatomy, serves the long-job list and job trails (read-only, 2026-11-14), and
 * answers everything else locally. There is no /api/ui-state,
 * so the page keeps its state in the browser context and the owner's tinker-ui-state.json is never
 * written. Nothing it forwards writes.
 *
 * Each chat.history reply is logged (--log, one JSON line per read) and can be dumped whole
 * (--dump <dir>), so a unit test can replay exactly what the page got. POST /__proxy/rows with a
 * JSON array of the page's data-oc-id values answers the oldest timestamp among them: rows are
 * keyed exactly as history-reconcile.ts historyRowIdentity keys them (an import by
 * __openclaw.externalId), or most rows go unrecognised and "the oldest row shown" lies.
 *
 * FORK 2026-12-06 — `--scratch <sessionKey>` opens one door, for the live choice-button tap
 * (choices-tap-live.mjs): `chat.send` for exactly that key goes to the gateway, every other
 * `chat.send` is refused and logged, and the live events are on so the reply streams back. The key
 * must be a scratch key (agent:main:tinker:scratch-<6+ of a-z0-9>) or the proxy does not start, so a
 * typo cannot open a real chat. Without the flag nothing here changes.
 *
 * FORK 2026-12-06 (pending decisions) — `--desk <dir>`: the page's desk is a file in that directory, never the
 * owner's: a directory under ~/.openclaw stops the start. The proxy then serves /api/ui-state from
 * `<dir>/tinker-ui-state.json`, and /api/pending, /api/pending/answer and /api/ui-events (the `pending` event only)
 * through the store's own code (scripts/pending-decisions.mjs createPendingApi) on that directory. The scratch door
 * stays one exact key: a send to the desk's mega-chat root is refused and logged like any other.
 * GET /__proxy/writes lists every write the page asked for (method, key, forwarded or refused; no text), so a
 * driver can prove what went through. Without the flag these routes answer as before.
 *
 * FORK 2026-12-06 (need dismiss, contract C8) — with `--desk`, POST /api/pending/dismiss (his Dismiss on a card, and
 * its Put back) goes through the same createPendingApi on the same directory (pending-dismiss-live.mjs). It writes
 * the desk's store only: nothing new reaches the gateway, and the scratch door is unchanged. Each POST to the store's
 * answer and dismiss routes logs one line, `harness: desk POST <path> <status>`, beside the store's own
 * `harness: [pending] answered|dismissed|restored …` line on success, so a dismiss shows in the log like an answer.
 *
 * Usage: [FORWARD_EVENTS=1] node real-proxy.mjs --port 18996 [--dist <dist>] [--log <file>] [--dump <dir>]
 *        [--scratch agent:main:tinker:scratch-<id>] [--desk <dir>]
 * An archive read (resetArchiveBefore) can hold the gateway's event loop; run one page at a time.
 */
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTrailReader, jobTrailBody } from "../../../scripts/lib/longjob-trail.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(new URL("../../../package.json", import.meta.url));
const { WebSocketServer, WebSocket } = require("ws");

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []),
);
const SCRATCH = process.argv.includes("--scratch") ? String(args.scratch) : null;
if (SCRATCH !== null && !/^agent:main:tinker:scratch-[a-z0-9]{6,}$/.test(SCRATCH)) {
  console.error(
    `harness: --scratch must be agent:main:tinker:scratch-<6+ of a-z0-9>, got ${JSON.stringify(SCRATCH)}; not starting`,
  );
  process.exit(2);
}
// FORK 2026-12-06 (pending decisions): the desk directory, checked before anything starts.
const DESK = process.argv.includes("--desk") ? String(args.desk ?? "") : null;
if (DESK !== null) {
  const owner = join(os.homedir(), ".openclaw");
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const inside = (dir, root) => {
    const rel = relative(root, dir);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  const underOwner = (dir) => [owner, real(owner)].some((root) => inside(dir, root));
  if (!DESK || DESK.startsWith("--") || underOwner(resolve(DESK))) {
    console.error(
      `harness: --desk must name a scratch directory outside ~/.openclaw, got ${JSON.stringify(DESK)}; not starting`,
    );
    process.exit(2);
  }
  mkdirSync(resolve(DESK), { recursive: true });
  // A symlink into ~/.openclaw is the same refusal.
  if (underOwner(real(resolve(DESK)))) {
    console.error(`harness: --desk ${JSON.stringify(DESK)} leads into ~/.openclaw; not starting`);
    process.exit(2);
  }
}
const DESK_FILE = DESK !== null ? join(resolve(DESK), "tinker-ui-state.json") : null;
const pendingApi =
  DESK !== null
    ? (await import("../../../scripts/pending-decisions.mjs")).createPendingApi({
        deskFileForSeat: () => DESK_FILE,
        seatOf: () => null,
        log: (line) => console.log(`harness: ${line}`),
      })
    : null;
const PORT = Number(args.port ?? 18996);
const DIST = resolve(here, args.dist ?? "../../dist");
const LOG = args.log ?? join(os.tmpdir(), "tinker-real-data", "reads.jsonl");
mkdirSync(dirname(LOG), { recursive: true });
const GATEWAY_PORT = Number(process.env.TINKER_GATEWAY_PORT ?? 18789);
const cfg = JSON.parse(readFileSync(join(os.homedir(), ".openclaw", "openclaw.json"), "utf8"));
// FORK 2026-12-06: openclaw.json may hold "${NAME}" instead of the gateway token; resolved like the gateway does
// (process env, then ~/.openclaw/.env). Sent as written, the gateway answered "token mismatch" and the scratch
// door's first real tap sent nothing. Canonical copy: scripts/lib/config-ref.mjs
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
const TOKEN =
  process.env.OPENCLAW_GATEWAY_TOKEN || resolveConfigRef(cfg?.gateway?.auth?.token) || "";
// The scratch chat's reply comes back as live events, so the door turns them on.
const EVENTS = Boolean(process.env.FORWARD_EVENTS) || SCRATCH !== null;
const PROD_UI_PORT = Number(process.env.TINKER_PROD_PORT ?? 18793);
const LONGJOB_ROOT = join(os.homedir(), ".openclaw", "canvas", "documents");
const trailReader = createTrailReader();
const FORWARD = new Set([
  "chat.history",
  "sessions.list",
  ...(EVENTS ? ["sessions.subscribe"] : []),
]);
// The writes the scratch door lets through, for SCRATCH's key only.
const DOOR = new Set(SCRATCH !== null ? ["chat.send"] : []);
const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

const rowTs = new Map();
const pageSockets = new Set();
let inflight = 0;
let dumpN = 0;
const idOf = (m) => {
  const oc = m?.__openclaw;
  if (typeof oc?.id === "string" && oc.id) return `oc:${oc.id}`;
  const ext = oc?.externalId ?? m?.externalId;
  return typeof ext === "string" && ext ? `ext:${ext}` : null;
};
const tsOf = (m) =>
  typeof m?.timestamp === "number"
    ? m.timestamp
    : typeof m?.timestamp === "string"
      ? Date.parse(m.timestamp)
      : null;

let upstream = null;
let upReady = null;
const upPending = new Map();
let upN = 0;
function connectUpstream() {
  upReady = new Promise((resolveReady, rejectReady) => {
    upstream = new WebSocket(`ws://127.0.0.1:${GATEWAY_PORT}`, {
      headers: { Origin: "http://127.0.0.1:18790", Authorization: `Bearer ${TOKEN}` },
    });
    upstream.on("message", (raw) => {
      const f = JSON.parse(String(raw));
      if (f.type === "res") {
        const h = upPending.get(f.id);
        if (h) {
          upPending.delete(f.id);
          h(f);
        }
        return;
      }
      if (f.type === "event" && f.event !== "connect.challenge") {
        if (EVENTS) for (const s of pageSockets) s.send(String(raw));
        return;
      }
      if (f.type === "event" && f.event === "connect.challenge") {
        const id = `up${++upN}`;
        upPending.set(id, (r) =>
          r.ok ? resolveReady() : rejectReady(new Error(JSON.stringify(r.error))),
        );
        upstream.send(
          JSON.stringify({
            type: "req",
            id,
            method: "connect",
            params: {
              minProtocol: 3,
              maxProtocol: 3,
              client: {
                id: "webchat-ui",
                displayName:
                  SCRATCH !== null
                    ? "Real-data harness (scratch chat door)"
                    : "Real-data harness (read-only)",
                version: "0.3",
                platform: "web",
                mode: "webchat",
              },
              role: "operator",
              // chat.send needs operator.write; only the scratch door asks for it.
              scopes: SCRATCH !== null ? ["operator.read", "operator.write"] : ["operator.read"],
              caps: ["tool-events"],
              auth: { token: TOKEN },
            },
          }),
        );
      }
    });
    upstream.on("close", () => {
      upstream = null;
      upReady = null;
    });
    upstream.on("error", (e) => rejectReady(e));
  });
  upReady.catch(() => {});
  return upReady;
}
async function forward(method, params) {
  if (!upReady) connectUpstream();
  try {
    await upReady;
  } catch (e) {
    return {
      ok: false,
      error: { code: "UNAVAILABLE", message: `harness: gateway unreachable (${e?.message ?? e})` },
    };
  }
  return new Promise((res) => {
    const id = `up${++upN}`;
    upPending.set(id, res);
    upstream.send(JSON.stringify({ type: "req", id, method, params }));
  });
}

// FORK 2026-12-06 (pending decisions): every write the page asked for, forwarded or refused (no text).
const writes = [];
/** The desk's mega-chat roots (its area book), so a refused send to one says so. */
function deskRoots() {
  try {
    const choices = JSON.parse(readFileSync(DESK_FILE, "utf8")).choices ?? {};
    return Object.values(JSON.parse(choices["areas:book"] ?? "{}").roots ?? {});
  } catch {
    return [];
  }
}
const bookAt = (raw) => {
  try {
    return Number(JSON.parse(raw)?.at) || 0;
  } catch {
    return 0;
  }
};
// FORK 2026-12-06 (need dismiss, C8): the store's routes the desk serves; /api/pending/read stays unserved.
const DESK_PENDING = new Set(["/api/pending", "/api/pending/answer", "/api/pending/dismiss"]);
/** The desk routes of --desk: the desk file, the pending store and its event stream. True when answered. */
function deskRoute(req, res, url) {
  if (DESK_PENDING.has(url.pathname)) {
    if (req.method === "POST") {
      res.on("finish", () => console.log(`harness: desk POST ${url.pathname} ${res.statusCode}`));
    }
    void pendingApi.handle(req, res, url);
    return true;
  }
  if (url.pathname === "/api/ui-events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write("retry: 3000\n\n");
    pendingApi.pageOpened({ res, seat: null });
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.on("close", () => clearInterval(ping));
    return true;
  }
  if (url.pathname !== "/api/ui-state") {
    return false;
  }
  if (req.method !== "POST") {
    let body = "{}";
    try {
      body = readFileSync(DESK_FILE, "utf8");
    } catch {
      /* no desk yet: an empty one */
    }
    res.writeHead(200, { "content-type": "application/json" }).end(body);
    return true;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    try {
      const posted = JSON.parse(body || "{}");
      // A page that posts an older area book does not undo a newer one (the page server's rule).
      let old = {};
      try {
        old = JSON.parse(readFileSync(DESK_FILE, "utf8"));
      } catch {
        /* first write */
      }
      // The page server's rules (scripts/tinker-prod-ui.mjs handleUiState): a POST without tabs keeps the stored ones,
      // the newer area book wins, and a field the stored book has and the posted one lacks is kept.
      if (posted.tabs === undefined && old.tabs !== undefined) {
        posted.tabs = old.tabs;
      }
      const kept = old.choices?.["areas:book"];
      if (posted.choices && bookAt(kept) > bookAt(posted.choices["areas:book"])) {
        posted.choices["areas:book"] = kept;
      } else if (posted.choices && kept && posted.choices["areas:book"]) {
        try {
          const before = JSON.parse(kept);
          const after = JSON.parse(posted.choices["areas:book"]);
          const missing = Object.keys(before).filter((k) => !(k in after));
          if (missing.length) {
            posted.choices["areas:book"] = JSON.stringify({
              ...after,
              ...Object.fromEntries(missing.map((k) => [k, before[k]])),
            });
          }
        } catch {
          /* an unreadable book is left as posted */
        }
      }
      writeFileSync(`${DESK_FILE}.tmp`, JSON.stringify(posted));
      renameSync(`${DESK_FILE}.tmp`, DESK_FILE);
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    } catch {
      res.writeHead(400, { "content-type": "application/json" }).end('{"ok":false}');
    }
  });
  return true;
}

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/__proxy/writes") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(writes));
    return;
  }
  if (DESK !== null && deskRoute(req, res, url)) {
    return;
  }
  if (url.pathname === "/__proxy/rows") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let oldest = null;
      let known = 0;
      for (const id of body ? JSON.parse(body) : []) {
        const t = rowTs.get(id);
        if (t === undefined) continue;
        known++;
        if (oldest === null || t < oldest) oldest = t;
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ inflight, known, oldest }));
    });
    return;
  }
  if (url.pathname.startsWith("/tinker/api/context-anatomy/") && req.method === "GET") {
    const t0 = Date.now();
    const up = httpRequest(
      {
        host: "127.0.0.1",
        port: GATEWAY_PORT,
        path: url.pathname + url.search,
        method: "GET",
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
      (r) => {
        let body = "";
        r.on("data", (c) => (body += c));
        r.on("end", () => {
          let count = null;
          try {
            count = JSON.parse(body).count;
          } catch {}
          appendFileSync(
            LOG,
            `${JSON.stringify({ t: Date.now(), kind: "anatomy", path: url.pathname + url.search, status: r.statusCode, ms: Date.now() - t0, count })}\n`,
          );
          res.writeHead(r.statusCode ?? 502, { "content-type": "application/json" }).end(body);
        });
      },
    );
    up.on("error", () => res.writeHead(502).end("{}"));
    up.end();
    return;
  }
  // FORK 2026-11-14 — long-job rows and the trail they open (job-trail.ts). The list is the live
  // tinker-prod-ui's (a GET, read-only); a trail is read by THIS checkout's reader from the real job
  // folders and transcripts, so a build under test shows the live jobs' work. Neither writes.
  if (url.pathname === "/api/longjob/list" && req.method === "GET") {
    const up = httpRequest(
      { host: "127.0.0.1", port: PROD_UI_PORT, path: url.pathname + url.search, method: "GET" },
      (r) => {
        res.writeHead(r.statusCode ?? 502, { "content-type": "application/json" });
        r.pipe(res);
      },
    );
    up.on("error", () => res.writeHead(502).end("{}"));
    up.end();
    return;
  }
  const trail = /^\/api\/longjob\/([a-z0-9][a-z0-9-]{0,63})\/trail$/.exec(url.pathname);
  if (trail && req.method === "GET") {
    void jobTrailBody(trailReader, LONGJOB_ROOT, trail[1], url.searchParams.get("c")).then((r) =>
      res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body)),
    );
    return;
  }
  if (url.pathname.startsWith("/tinker/api/")) {
    res.writeHead(404, { "content-type": "application/json" }).end("{}");
    return;
  }
  let rel = url.pathname.replace(/^\/tinker\/?/, "");
  if (rel === "" || rel === "login" || !extname(rel)) rel = "index.html";
  const file = join(DIST, rel);
  if (!file.startsWith(DIST) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404).end("not found");
    return;
  }
  if (rel === "index.html") {
    const html = readFileSync(file, "utf-8").replace(
      "<head>",
      `<head><script>window.__TINKER_CONFIG={token:"harness"};</script>`,
    );
    res.writeHead(200, { "content-type": "text/html" }).end(html);
    return;
  }
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});

const wss = new WebSocketServer({ server });
wss.on("connection", (ws) => {
  pageSockets.add(ws);
  ws.on("close", () => pageSockets.delete(ws));
  ws.send(
    JSON.stringify({
      type: "event",
      event: "connect.challenge",
      payload: { nonce: "n", ts: Date.now() },
    }),
  );
  ws.on("message", async (raw) => {
    let f;
    try {
      f = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (f.type !== "req") return;
    const send = (ok, payload, error) => {
      try {
        ws.send(JSON.stringify({ type: "res", id: f.id, ok, payload, error }));
      } catch {}
    };
    if (f.method === "connect") {
      send(true, {
        type: "hello-ok",
        protocol: 3,
        server: { version: "harness" },
        features: { methods: [], events: [] },
        snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } },
        policy: {},
      });
      return;
    }
    if (f.method === "sessions.subscribe" && !EVENTS) {
      send(true, {});
      return;
    }
    if (DOOR.has(f.method)) {
      const key = f.params?.sessionKey;
      const text = JSON.stringify(String(f.params?.message ?? "").slice(0, 80));
      if (key !== SCRATCH) {
        const root = DESK !== null && deskRoots().includes(key);
        writes.push({ t: Date.now(), method: f.method, key, outcome: "refused", root });
        console.log(
          `harness: REFUSED ${f.method} ${JSON.stringify(key)}${root ? " (the desk's mega-chat root)" : ""} ${text}`,
        );
        send(false, undefined, {
          code: "UNAVAILABLE",
          message: `harness: ${f.method} refused, only ${SCRATCH} is open`,
        });
        return;
      }
      writes.push({ t: Date.now(), method: f.method, key, outcome: "forwarded", root: false });
      console.log(`harness: forward ${f.method} ${key} ${text}`);
    } else if (!FORWARD.has(f.method)) {
      send(false, undefined, {
        code: "UNAVAILABLE",
        message: `harness: ${f.method} not forwarded`,
      });
      return;
    }
    const t0 = Date.now();
    inflight++;
    let r;
    try {
      r = await forward(f.method, f.params);
    } finally {
      inflight--;
    }
    if (DOOR.has(f.method) && !r.ok) {
      console.log(`harness: ${f.method} failed at the gateway: ${r.error?.message ?? "no reason"}`);
    }
    if (f.method === "chat.history") {
      const rows = r.ok ? (r.payload?.messages ?? []) : [];
      let oldest = null;
      for (const m of rows) {
        const id = idOf(m);
        const t = tsOf(m);
        if (id && t !== null) rowTs.set(id, t);
        if (t !== null && (oldest === null || t < oldest)) oldest = t;
      }
      const p = { ...f.params };
      delete p.sessionKey;
      const c = r.payload?.cursor;
      appendFileSync(
        LOG,
        `${JSON.stringify({ t: Date.now(), kind: "history", sk: f.params?.sessionKey, params: p, ok: r.ok, err: r.ok ? undefined : r.error?.message, ms: Date.now() - t0, rows: rows.length, oldest, cursor: c ? { epoch: Boolean(c.epoch), firstSeq: c.firstSeq, hasMoreBefore: c.hasMoreBefore, reset: c.reset } : null, archive: r.payload?.archive ?? null })}\n`,
      );
      if (args.dump) {
        mkdirSync(args.dump, { recursive: true });
        const n = String(++dumpN).padStart(4, "0");
        writeFileSync(
          join(args.dump, `${n}-${String(f.params?.sessionKey).split(":").pop()}.json`),
          JSON.stringify({
            t: Date.now(),
            params: f.params,
            ok: r.ok,
            payload: r.payload,
            error: r.error,
          }),
        );
      }
    }
    send(r.ok, r.payload, r.error);
  });
});
server.listen(PORT, "127.0.0.1", () =>
  console.log(
    `real-data proxy on http://127.0.0.1:${PORT}/tinker/ (events ${EVENTS ? "on" : "off"}${SCRATCH !== null ? `, scratch door ${SCRATCH}` : ""}${DESK !== null ? ", desk in a scratch directory; pending routes: GET, answer, dismiss" : ""})`,
  ),
);
