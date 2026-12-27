#!/usr/bin/env node
/**
 * Hive door — per-person tokens and per-person chats in front of the gateway (opt-in multi-user mode).
 *
 * WHAT IT IS FOR: several people share one agent. Each opens it with their OWN token; the token (never
 * a typed name) decides who they are. Each person sees their own chats, keeps their own tabs and page
 * state, and an admin sees everyone's chats grouped by owner and manages the people from the page.
 * HOW IT WAS DERIVED: the single-user door took ONE shared token plus a typed name, with the seat in a
 * client-set cookie and header, so anyone holding the token could claim anyone's seat and read every
 * chat. Measured basis: extensions/tinkerclaw-tinker/index.ts, src/gateway/client.ts (the chat connects
 * with `connect` params.auth.token in its first frame), src/gateway/server-broadcast.ts (events are
 * broadcast to every connection), src/gateway/server/health-state.ts (the hello snapshot names the Main
 * chat). Visibility rules: acl.mjs.
 * WHAT WOULD CHANGE IT: native per-user identity in the gateway (then this enforcement moves inside).
 *
 * Flow: GET /tinker/login (token only) -> POST token -> signed HttpOnly session cookie. Every HTTP
 * request goes upstream with the gateway Bearer and `x-tinker-seat` from the table (client copies are
 * stripped). Every WebSocket gets the same headers; the door then reads each frame:
 *   client -> gateway: `connect` gets the real token; any request naming a chat the person may not see
 *     is refused; a regular user's `sessions.delete` only hides the chat for them (nothing is deleted);
 *     a regular user connects with read+write scopes and may make only the calls in
 *     REGULAR_WS_METHODS, text or binary frame alike (regularMayCall);
 *   gateway -> client: the hello names the person's own Main chat; `sessions.list` keeps only visible
 *     chats and tags each with its owner; events about chats the person may not see are dropped, and
 *     a regular user gets chat events only (regularMaySee).
 * Admin API (admins only): /tinker/door/api/{me,users,users/<id>/{rotate,revoke,delete,admin},usage}.
 *   `usage` = model tokens per person from the gateway's LLM ledger, the asking admin left out; see
 *   usage.mjs.
 *
 * Run: node door.mjs   (env: DOOR_PORT=18795 DOOR_BIND=127.0.0.1 DOOR_UPSTREAM=127.0.0.1:18789
 *       DOOR_STATE_DIR=... DOOR_TITLE=Agent DOOR_LEGACY_USERS=id1,id2 DOOR_SESSIONS_STORE=...
 *       DOOR_SHARED_MAIN=<session key everyone shares as Main> DOOR_MAIN_TITLE=<its tab name> )
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough, Transform } from "node:stream";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { ADMIN_ROLE, createAcl } from "./acl.mjs";
import {
  activeAdmins,
  addPerson,
  loadRows,
  saveRows,
  seedSeats,
  sha256Hex,
  newToken,
  newTokenId,
} from "./table.mjs";
import { defaultLedgerFile, readLedgerGroups, usageReport } from "./usage.mjs";

export { sha256Hex };
export const PLACEHOLDER_TOKEN = "door-session";
export const SESSION_COOKIE = "tinker_door";
const SESSION_MS = 365 * 24 * 3600 * 1000;
const FAIL_LIMIT = 8;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const API = "/tinker/door/api/";

export function timingEq(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Find the ACTIVE row whose stored hash matches the presented token. Checks every row (no early exit). */
export function findRowByToken(rows, token) {
  if (typeof token !== "string" || token.length < 8 || token.length > 300) return null;
  const h = sha256Hex(token);
  let hit = null;
  for (const r of rows) {
    if (r.status === "active" && typeof r.hash === "string" && timingEq(r.hash, h) && !hit) hit = r;
  }
  return hit;
}

export function signSession(secret, row, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ t: row.tokenId, e: now + SESSION_MS })).toString(
    "base64url",
  );
  const mac = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${mac}`;
}

/** Returns the tokenId of a valid, unexpired session, else null. Revocation is checked by the caller. */
export function readSession(secret, cookieValue, now = Date.now()) {
  if (typeof cookieValue !== "string") return null;
  const [payload, mac] = cookieValue.split(".");
  if (!payload || !mac) return null;
  const want = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  if (!timingEq(mac, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof p.t !== "string" || typeof p.e !== "number" || p.e < now) return null;
    return p.t;
  } catch {
    return null;
  }
}

export function parseCookies(header) {
  const out = {};
  if (typeof header !== "string") return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** Headers sent upstream: client identity/credentials removed, door-asserted ones added. */
export function upstreamHeaders(reqHeaders, row, gatewayToken) {
  const h = { ...reqHeaders };
  for (const k of Object.keys(h)) {
    const l = k.toLowerCase();
    if (l === "authorization" || l === "cookie" || l === "x-tinker-seat" || l === "accept-encoding")
      delete h[k];
    if (l.startsWith("x-forwarded-") || l === "forwarded" || l === "x-real-ip") delete h[k];
  }
  h.authorization = `Bearer ${gatewayToken}`;
  h["x-tinker-seat"] = row.seatId;
  return h;
}

/**
 * Overwrite the token the page sent in its `connect` frame with the real one, and, when the door
 * knows the person, set the client's display name to theirs: the gateway passes it to the agent as
 * the message's sender, so the agent knows who is talking. Other frames pass untouched.
 */
export function rewriteClientFrame(text, gatewayToken, person) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return text;
  }
  if (obj && obj.type === "req" && obj.method === "connect") {
    obj.params = obj.params && typeof obj.params === "object" ? obj.params : {};
    obj.params.auth = { ...(obj.params.auth || {}), token: gatewayToken };
    if (person?.displayName && obj.params.client && typeof obj.params.client === "object") {
      obj.params.client.displayName = person.displayName;
    }
    if (person && !person.admin) {
      // A regular person connects as an operator that may read and write chats, never as admin:
      // with `operator.admin` the gateway treats the sender of chat.send as the owner (slash
      // commands, /exec defaults, owner-only agent tools; src/auto-reply/command-auth.ts).
      // No `node` role and no device identity of their own either.
      obj.params.role = "operator";
      obj.params.scopes = ["operator.read", "operator.write"];
      delete obj.params.device;
    }
    return JSON.stringify(obj);
  }
  return text;
}

const SESSION_PARAM_NAMES = [
  "sessionKey",
  "parentSessionKey",
  "targetSessionKey",
  "childSessionKey",
  "requesterSessionKey",
  "fromSessionKey",
  "toSessionKey",
];

/** Every chat a request names. `key`/`keys` count only on chat and session methods. */
export function sessionKeysOf(method, params) {
  const out = [];
  if (!params || typeof params !== "object") return out;
  for (const n of SESSION_PARAM_NAMES) if (typeof params[n] === "string") out.push(params[n]);
  const sessionish = typeof method === "string" && /^(sessions|chat)\./.test(method);
  if (sessionish && typeof params.key === "string") out.push(params.key);
  for (const n of sessionish ? ["sessionKeys", "keys"] : ["sessionKeys"]) {
    if (Array.isArray(params[n])) for (const k of params[n]) if (typeof k === "string") out.push(k);
  }
  return out;
}

/** The chat an event is about, if any. */
export function eventSessionKey(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.sessionKey === "string") return payload.sessionKey;
  if (typeof payload.key === "string" && /^(agent|tinker):/i.test(payload.key)) return payload.key;
  if (payload.session && typeof payload.session.key === "string") return payload.session.key;
  return null;
}

/**
 * What a regular (non-admin) person may call over the WebSocket. Default-deny: any other method is
 * refused by the door and never reaches the gateway.
 * WHAT IT IS FOR: the door forwards every call with the gateway's own token; the page asks for
 * `operator.admin` (tinker-ui/src/app.ts, its `connect` request), which the gateway keeps for a
 * shared-token operator. rewriteClientFrame lowers a regular person to read+write; this list is the
 * door's own gate on top, so config, exec approvals, nodes, cron and host files stay out of reach.
 * HOW IT WAS DERIVED: the methods tinker-ui/src passes to `req()` (2026-11-18, params re-checked
 * 2026-11-20), keeping what an ordinary chat needs; params from
 * src/gateway/protocol/schema/{sessions,logs-chat}.ts.
 * Per method: `keys` = the params that name a chat (each must be one this person may use);
 * `need` = one of them must be present; `fields` = every param the call may carry. The set is
 * closed: a chat named in any other field, or a field such as `execHost`, is refused.
 * WHAT WOULD CHANGE IT: the page needing a new call for ordinary people: add it here with its params.
 */
const rule = (keys, more, need = true) => ({ keys, fields: new Set([...keys, ...more]), need });
export const REGULAR_WS_METHODS = new Map([
  // A chat of this person's.
  [
    "chat.send",
    rule(["sessionKey"], ["message", "idempotencyKey", "thinking", "model", "attachments"]),
  ],
  [
    "chat.history",
    rule(
      ["sessionKey"],
      [
        "limit",
        "maxChars",
        "afterSeq",
        "beforeSeq",
        "epoch",
        "resetArchiveBefore",
        "archiveOffset",
        "archiveFloor",
      ],
    ),
  ],
  ["chat.abort", rule(["sessionKey"], ["runId"])],
  ["sessions.fork", rule(["key"], ["label"])],
  ["sessions.delete", rule(["key"], ["deleteTranscript"])], // only hidden for them, see below
  // Name, model and effort only: `execHost`, `execSecurity`, `elevatedLevel`, `spawnedBy` or
  // `sendPolicy` would hand this person the host's shell or rewire the chat.
  [
    "sessions.patch",
    rule(
      ["key"],
      // `paidModelOk`: the page sends it with every model pick; the gateway honours it only
      // for an admin connection (sessions.ts), so here it is inert.
      ["label", "model", "thinkingLevel", "cookiePhrase", "cookiePhraseUserSet", "paidModelOk"],
    ),
  ],
  ["sessions.reset", rule(["key"], ["reason"])],
  ["sessions.compact", rule(["key"], ["maxLines", "keepFraction"])],
  ["sessions.suggestTitle", rule(["sessionKey"], ["prompt"])],
  ["sessions.attachments", rule(["sessionKey"], [])],
  ["sessions.attachmentStop", rule(["sessionKey"], ["attachmentId"])],
  ["prefrontal.plan.close", rule(["sessionKey"], ["status"])],
  // A new chat: the door claims the key the gateway answers with. `agentId` is not offered.
  ["sessions.create", rule(["key", "parentSessionKey"], ["label"], false)],
  ["agent.identity.get", rule(["sessionKey"], [], false)],
  // No chat named: the door filters the answer (sessions.list) and the events (sessions.subscribe).
  [
    "sessions.list",
    rule(
      [],
      [
        "limit",
        "activeMinutes",
        "includeGlobal",
        "includeUnknown",
        "includeDerivedTitles",
        "includeLastMessage",
        "label",
        "search",
        "includeHive",
        "operatorId",
      ],
      false,
    ),
  ],
  ["sessions.subscribe", rule([], [], false)],
  // Read-only, no chat, no secret: the model picker.
  ["models.list", rule([], [], false)],
  ["config.models", rule([], [], false)],
]);

/**
 * May a regular person make this WebSocket call? Judges the method, the param names and where each
 * chat key points; whose chat it is stays with the ACL. Returns `keys`, the chats named, in the
 * ACL's long form: the caller runs acl.authorize on each. Those also listed in `shared` are the
 * gateway's shared Main chat: the caller must not let anyone claim it (acl.canSee, not authorize).
 * Refused as well: another agent's chats, and `hive:<id>:` keys of another person (their Main,
 * which acl.authorize would let the first caller claim before its owner ever connects).
 * `mainKey` and `scope` are the gateway's session.mainKey and session.scope (the door reads them
 * from the hello); `hiveIds` are the operator ids of everyone in the table.
 */
export function regularMayCall(
  method,
  params,
  { operatorId, canon, defaultAgent = "main", mainKey = "main", scope, hiveIds = [], sharedMain },
) {
  const no = (message) => ({ ok: false, message });
  const r = typeof method === "string" ? REGULAR_WS_METHODS.get(method) : undefined;
  if (!r) return no(`${method} is for admins only.`);
  const p = params ?? {};
  if (typeof p !== "object" || Array.isArray(p)) return no(`${method}: params must be an object.`);
  for (const f of Object.keys(p))
    if (!r.fields.has(f)) return no(`${method}: "${f}" is for admins only.`);
  const agent = `agent:${String(defaultAgent).toLowerCase()}:`;
  const me = String(operatorId).toLowerCase();
  const main = String(mainKey || "main").toLowerCase();
  // FORK 2026-12-11: the team's shared Main (DOOR_SHARED_MAIN) is usually the owner's own
  // `hive:<owner>:main`. Without this the hive rule below refused it to everyone but the owner,
  // although the ACL shows it to every seat (acl.mjs, 2026-11-25).
  const sharedKey = typeof sharedMain === "string" && sharedMain ? canon(sharedMain) : null;
  const keys = [];
  const shared = [];
  for (const f of r.keys) {
    if (p[f] === undefined) continue;
    const k = typeof p[f] === "string" ? canon(p[f]) : null;
    if (!k) return no(`${method}: "${f}" must name a chat.`);
    // The gateway reads `global`/`unknown` as its own shared keys (src/gateway/session-store-key.ts),
    // not as the `agent:<id>:global` the ACL would judge; it also drops empty segments when it
    // parses a key (src/sessions/session-key-utils.ts), so `a::b` and `a:b` are one chat there.
    const raw = p[f].trim().toLowerCase();
    if (raw === "global" || raw === "unknown" || k.includes("::") || k.endsWith(":"))
      return no(`${method}: "${f}" must name one of your chats.`);
    if (!k.startsWith(agent)) return no("Only this agent's chats are open to you.");
    if (sharedKey && k === sharedKey) {
      // Judged by the ACL as the shared chat (visible unless hidden or deleted), never claimed.
      keys.push(k);
      shared.push(k);
      continue;
    }
    const rest = k.slice(agent.length);
    if (rest === "main" || rest === main) {
      // `main`, the configured main key and their `agent:<id>:` forms are ONE chat at the gateway:
      // the shared Main, or `global` when session.scope is "global" (canonicalizeMainSessionAlias,
      // src/config/sessions/main-session.ts). Judged under its real key, and never claimed.
      if (scope === "global") return no(`${method}: "${f}" must name one of your chats.`);
      keys.push(`${agent}${main}`);
      shared.push(`${agent}${main}`);
      continue;
    }
    if (rest.startsWith("hive:")) {
      // A hive key belongs to the person whose id is the longest that fits: with ids `a` and `a:b`,
      // `hive:a:b:main` is the Main of `a:b`, not a chat of `a`.
      const owner = [me, ...hiveIds.map((id) => String(id).toLowerCase())]
        .filter((id) => rest.startsWith(`hive:${id}:`))
        .sort((x, y) => y.length - x.length)[0];
      if (owner !== me) return no("This chat belongs to someone else.");
    }
    keys.push(k);
  }
  if (r.need && keys.length === 0) return no(`${method}: say which of your chats.`);
  return { ok: true, keys, shared };
}

/** Events a regular person receives: the connection's own, and chat events about chats they may see. */
const REGULAR_EVENTS = new Set(["connect.challenge", "tick", "shutdown"]);
const REGULAR_CHAT_EVENTS = new Set([
  "chat",
  "chat.notice",
  "chat.side_result",
  "agent",
  "session.message",
  "session.tool",
  "sessions.changed",
]);
export function regularMaySee(event, payload, canSee) {
  if (REGULAR_EVENTS.has(event)) return true;
  if (!REGULAR_CHAT_EVENTS.has(event)) return false;
  const k = eventSessionKey(payload);
  return Boolean(k) && canSee(k);
}

const CONTEXT_ANATOMY = "/tinker/api/context-anatomy/";

/**
 * May a regular (non-admin) person make this HTTP request? Admins are not asked.
 * WHAT IT IS FOR: the door sends every request upstream with the gateway's own secret, so any gateway
 * route it forwards runs with full rights and no notion of who is asking. A regular person gets only
 * what an ordinary chat page loads; the file reader and writer (`/tinker/api/<anything>?path=`,
 * save-file, kit-content, media), the host's voice and mute switch, and every root route (the
 * gateway's HTTP APIs, other plugins) are refused here, before they reach the gateway.
 * HOW IT WAS DERIVED: the HTTP routes tinker-ui/src fetches (2026-11-14) matched against the routes in
 * extensions/tinkerclaw-tinker/index.ts; burn review b1113-s1-http-doors F3.
 * WHAT WOULD CHANGE IT: the page needing a new gateway route for ordinary people: add it here.
 * `url` is the parsed (dot-segment-normalised) URL the door forwards; `canSee(key)` is the chat ACL.
 */
export function regularMayRequest(method, url, canSee) {
  const p = url.pathname;
  const read = method === "GET" || method === "HEAD";
  if (p === "/api/ui-state" || p === "/tinker/api/ui-state") return read || method === "POST";
  if (p === "/tinker/api/seat" || p === "/tinker/api/jarvis-mute") return read;
  // The browser's own report of what the page's policy stops; the gateway plugin only logs it (2026-12-23).
  if (p === "/tinker/api/csp-report") return method === "POST";
  if (p.startsWith(CONTEXT_ANATOMY)) {
    // One chat's call timeline: only a chat this person may see. "before"/"recent" span every chat.
    let sub = p.slice(CONTEXT_ANATOMY.length);
    if (sub.endsWith("/latest")) sub = sub.slice(0, -"/latest".length);
    if (!read || sub === "before" || sub === "recent") return false;
    try {
      return canSee(decodeURIComponent(sub));
    } catch {
      return false;
    }
  }
  if (p.toLowerCase().startsWith("/tinker/api/")) return false;
  // The page itself and its static assets.
  return read && (p === "/tinker" || p.startsWith("/tinker/"));
}

/** Replace every `secret` in a streamed body with `placeholder`, also when it is split across chunks. */
export function scrubStream(secret, placeholder) {
  const needle = Buffer.from(String(secret));
  if (!needle.length) return new PassThrough();
  const repl = Buffer.from(placeholder);
  const swap = (buf) => {
    const parts = [];
    let from = 0;
    for (let i = buf.indexOf(needle); i !== -1; i = buf.indexOf(needle, from)) {
      parts.push(buf.subarray(from, i), repl);
      from = i + needle.length;
    }
    parts.push(buf.subarray(from));
    return Buffer.concat(parts);
  };
  let carry = Buffer.alloc(0);
  return new Transform({
    transform(chunk, _enc, cb) {
      const buf = swap(Buffer.concat([carry, chunk]));
      // Hold back a tail that may be the start of a secret the next chunk completes.
      const cut = Math.max(0, buf.length - (needle.length - 1));
      carry = buf.subarray(cut);
      cb(null, buf.subarray(0, cut));
    },
    flush(cb) {
      cb(null, carry);
    },
  });
}

function loginPage(msg = "", rawTitle = process.env.DOOR_TITLE || "Agent") {
  const title = String(rawTitle).replace(/[<&>"]/g, "");
  const safe = String(msg).replace(
    /[<&>"]/g,
    (c) => ({ "<": "&lt;", "&": "&amp;", ">": "&gt;", '"': "&quot;" })[c],
  );
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui;background:#f5ecd9;color:#3b2a1a;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
form{background:#fff8ea;border:1px solid #b08a5a;border-radius:10px;padding:26px 28px;width:320px}h1{margin:0 0 14px;font-size:20px}
input{width:100%;box-sizing:border-box;padding:9px;margin:6px 0 12px;border:1px solid #b08a5a;border-radius:6px;font-size:15px}
button{width:100%;padding:10px;border:0;border-radius:6px;background:#7a4e2a;color:#fff;font-size:15px;cursor:pointer}.m{color:#8a2a1a;margin:0 0 10px;font-size:14px}</style></head>
<body><form method="post" action="/tinker/login"><h1>${title}</h1>${msg ? `<p class="m">${safe}</p>` : ""}
<label>Your token</label><input name="token" type="password" autocomplete="current-password" autofocus required>
<button type="submit">Enter</button></form></body></html>`;
}

function publicPerson(r, counts) {
  return {
    operatorId: r.operatorId,
    displayName: r.displayName,
    admin: Boolean(r.admin),
    status: r.status,
    tokenId: r.tokenId,
    createdAt: r.createdAt ?? null,
    rotatedAt: r.rotatedAt ?? null,
    revokedAt: r.revokedAt ?? null,
    deletedAt: r.deletedAt ?? null,
    lastLoginAt: r.lastLoginAt ?? null,
    chats: counts?.[r.operatorId] ?? 0,
    // The token itself never leaves in a list; an admin fetches it per person (users/<id>/token).
    hasToken: Boolean(r.token),
  };
}

/**
 * @param {object} opts
 * @param {string} opts.stateDir
 * @param {string} opts.upstream          "host:port" of the gateway
 * @param {string} opts.gatewayToken
 * @param {string} [opts.gatewayStoreFile] the gateway's sessions.json (legacy migration, parent lookup)
 * @param {string} [opts.sharedMain]    one chat that is everyone's Main (DOOR_SHARED_MAIN)
 * @param {string} [opts.mainTitle]     the Main tab's name on the page (DOOR_MAIN_TITLE)
 * @param {string[]} [opts.legacyUsers]   people who keep seeing the chats that predate multi-user mode
 * @param {string} [opts.seatsFile]        operators.json the page reads for display names
 * @param {string} [opts.defaultAgent]
 * @param {string} [opts.ledgerFile]       the gateway's LLM ledger, read by the usage report
 */
export function createDoor(opts) {
  const stateDir = opts.stateDir;
  const tableFile = path.join(stateDir, "tokens.json");
  const auditFile = path.join(stateDir, "audit.jsonl");
  const secretFile = path.join(stateDir, "session.key");
  const [upHost, upPortStr] = opts.upstream.split(":");
  const upPort = Number(upPortStr);
  const gatewayToken = opts.gatewayToken;
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(secretFile))
    fs.writeFileSync(secretFile, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  const secret = fs.readFileSync(secretFile, "utf8").trim();
  const acl = createAcl({
    file: path.join(stateDir, "acl.json"),
    gatewayStoreFile: opts.gatewayStoreFile,
    legacyUsers: opts.legacyUsers ?? [],
    defaultAgent: opts.defaultAgent ?? "main",
    sharedMain: opts.sharedMain,
  });

  // The table is re-read when its file changes, and the file is checked at most every 500 ms: the
  // WebSocket bridge asks on every frame, and a revocation still takes effect within half a second.
  let cache = { mtimeMs: -1, rows: [], checkedAt: 0 };
  function rows(fresh = false) {
    const now = Date.now();
    if (!fresh && now - cache.checkedAt < 500) return cache.rows;
    try {
      const st = fs.statSync(tableFile);
      // fresh: always re-read. mtime ticks are coarse (a write a few ms after the last read can keep
      // the same mtime), so comparing it alone can miss a revocation.
      if (fresh || st.mtimeMs !== cache.mtimeMs)
        cache = { mtimeMs: st.mtimeMs, rows: loadRows(tableFile), checkedAt: now };
      else cache.checkedAt = now;
    } catch {
      cache = { mtimeMs: -1, rows: [], checkedAt: now };
    }
    return cache.rows;
  }
  function writeRows(next) {
    saveRows(tableFile, next);
    cache = { mtimeMs: -1, rows: [], checkedAt: 0 };
    if (opts.seatsFile) {
      try {
        seedSeats(opts.seatsFile, next);
      } catch (err) {
        console.error("[door] seat seeding failed", err);
      }
    }
  }
  function audit(ev) {
    try {
      fs.appendFileSync(auditFile, JSON.stringify({ at: new Date().toISOString(), ...ev }) + "\n");
    } catch (err) {
      console.error("[door] audit write failed", err);
    }
  }
  const fails = new Map();
  function limited(ip) {
    const f = fails.get(ip);
    return Boolean(f && f.resetAt > Date.now() && f.n >= FAIL_LIMIT);
  }
  function noteFail(ip) {
    const f = fails.get(ip);
    if (!f || f.resetAt <= Date.now())
      fails.set(ip, { n: 1, resetAt: Date.now() + FAIL_WINDOW_MS });
    else f.n += 1;
  }

  const userOf = (r) => ({ operatorId: r.operatorId, admin: Boolean(r.admin) });
  function rowById(tokenId, fresh = false) {
    return rows(fresh).find((r) => r.tokenId === tokenId && r.status === "active") ?? null;
  }
  /** HTTP and upgrades read the table fresh: a revocation stops the very next request. */
  function rowFor(req) {
    const c = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const tokenId = readSession(secret, c);
    return tokenId ? rowById(tokenId, true) : null;
  }

  async function readBody(req, limit = 8192) {
    const chunks = [];
    let size = 0;
    for await (const ch of req) {
      size += ch.length;
      if (size > limit) throw new Error("body too large");
      chunks.push(ch);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const json = (res, code, body) =>
    res
      .writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      .end(JSON.stringify(body));

  async function usageFor(me, timeZone) {
    return usageReport({
      groups: await readLedgerGroups(opts.ledgerFile),
      people: rows(),
      ownerOf: (key) => acl.peek(key),
      viewer: me.operatorId,
      timeZone,
    });
  }

  /** Admin API. Returns true when it handled the request. */
  async function handleApi(req, res, url, me) {
    const sub = url.pathname.slice(API.length).replace(/\/+$/, "");
    if (sub === "me" && req.method === "GET") {
      json(res, 200, {
        operatorId: me.operatorId,
        displayName: me.displayName,
        admin: Boolean(me.admin),
        mainSessionKey: acl.mainKeyFor(me.operatorId),
        multiUser: true,
        // FORK 2026-11-25: the name the page gives the Main tab (unset: the page keeps its own).
        ...(opts.mainTitle ? { mainTitle: opts.mainTitle } : {}),
      });
      return true;
    }
    if (!me.admin) {
      json(res, 403, { error: "admins only" });
      return true;
    }
    // FORK 2026-11-18 (requested: compare the model tokens the other people spent). Admins only: it
    // names every person's spend. The asking admin is left out of their own report.
    if (sub === "usage" && req.method === "GET") {
      // ?tz= is the viewer's zone: the week restarts on Monday 07:00 on THEIR clock, not the server's.
      json(res, 200, await usageFor(me, url.searchParams.get("tz") ?? undefined));
      return true;
    }
    if (
      req.method === "POST" &&
      !String(req.headers["content-type"] ?? "").includes("application/json")
    ) {
      json(res, 415, { error: "send application/json" });
      return true;
    }
    const counts = acl.countsByOwner();
    // FORK 2026-10-07 (requested: a second button that copies a person's token). Admins only, one person per call,
    // audited, and only for a token that still opens the door.
    const tk = /^users\/([A-Za-z0-9._:-]{1,80})\/token$/.exec(sub);
    if (tk && req.method === "GET") {
      const r = rows().find((x) => x.operatorId === tk[1]);
      if (!r) json(res, 404, { error: "no such person" });
      else if (r.status !== "active")
        json(res, 409, { error: "this person has no access; make a new token first" });
      else if (!r.token)
        json(res, 404, { error: "this token was made before tokens were kept; make a new one" });
      else {
        audit({ ev: "token_copy", by: me.operatorId, operatorId: r.operatorId });
        json(res, 200, { token: r.token });
      }
      return true;
    }
    if (sub === "users" && req.method === "GET") {
      json(res, 200, {
        users: rows().map((r) => publicPerson(r, counts)),
        legacyChats: counts.legacy ?? 0,
      });
      return true;
    }
    if (sub === "users" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      try {
        const {
          rows: next,
          row,
          token,
        } = addPerson(rows(), {
          displayName: body.displayName,
          admin: body.admin === true,
        });
        writeRows(next);
        audit({ ev: "user_add", by: me.operatorId, operatorId: row.operatorId, admin: row.admin });
        json(res, 200, { user: publicPerson(row, counts), token });
      } catch (err) {
        json(res, 400, { error: String(err.message ?? err) });
      }
      return true;
    }
    const m = /^users\/([A-Za-z0-9._:-]{1,80})\/(rotate|revoke|delete|admin)$/.exec(sub);
    if (m && req.method === "POST") {
      const [, id, action] = m;
      // Body first, then the current table, with no await until it is saved: a copy taken before
      // the body arrived could write back a change (a revocation) made in between.
      const body = JSON.parse((await readBody(req)) || "{}");
      const all = rows(true).map((r) => ({ ...r }));
      const r = all.find((x) => x.operatorId === id);
      if (!r) {
        json(res, 404, { error: "no such person" });
        return true;
      }
      const at = new Date().toISOString();
      const losesAdmin =
        (action === "revoke" ||
          action === "delete" ||
          (action === "admin" && body.admin === false)) &&
        r.admin &&
        r.status === "active";
      if (losesAdmin && activeAdmins(all).length <= 1) {
        json(res, 409, { error: "the last admin cannot lose admin rights or access" });
        return true;
      }
      if ((action === "revoke" || action === "delete") && id === me.operatorId) {
        json(res, 409, { error: "you cannot remove your own access" });
        return true;
      }
      let token;
      if (action === "rotate") {
        token = newToken();
        r.hash = sha256Hex(token);
        r.token = token;
        r.tokenId = newTokenId(); // cookies and sockets made with the old token stop working
        r.status = "active";
        r.rotatedAt = at;
        delete r.revokedAt;
        delete r.deletedAt;
      } else if (action === "revoke") {
        r.status = "revoked";
        r.revokedAt = at;
      } else if (action === "delete") {
        r.status = "deleted";
        r.deletedAt = at;
      } else if (action === "admin") {
        r.admin = body.admin === true;
      }
      writeRows(all);
      audit({ ev: `user_${action}`, by: me.operatorId, operatorId: id, admin: r.admin });
      json(res, 200, { user: publicPerson(r, counts), ...(token ? { token } : {}) });
      return true;
    }
    json(res, 404, { error: "unknown admin call" });
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const ip = req.socket.remoteAddress ?? "?";
    // A target like `//` makes URL throw; outside the try that rejection would end the process.
    let url;
    try {
      url = new URL(req.url ?? "/", "http://door");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" }).end("Bad request");
      return;
    }
    try {
      if (url.pathname === "/tinker/login" || url.pathname === "/tinker/login/") {
        if (req.method === "GET") {
          if (rowFor(req)) {
            res.writeHead(303, { Location: "/tinker/" }).end();
            return;
          }
          res
            .writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            })
            .end(loginPage());
          return;
        }
        if (req.method === "POST") {
          if (limited(ip)) {
            audit({ ev: "login_limited", ip });
            res
              .writeHead(429, { "Content-Type": "text/html; charset=utf-8" })
              .end(loginPage("Too many tries. Wait a few minutes."));
            return;
          }
          const ctype = String(req.headers["content-type"] ?? "");
          const raw = await readBody(req);
          const token = ctype.includes("application/json")
            ? String(JSON.parse(raw || "{}").token ?? "")
            : (new URLSearchParams(raw).get("token") ?? "");
          // The current table, not the 500 ms cache: a revocation just made in the terminal holds,
          // and the lastLoginAt write below does not save an older copy over it.
          const current = rows(true);
          const row = findRowByToken(current, token.trim());
          if (!row) {
            noteFail(ip);
            audit({ ev: "login_fail", ip });
            res
              .writeHead(401, { "Content-Type": "text/html; charset=utf-8" })
              .end(loginPage("That token does not open this house."));
            return;
          }
          audit({ ev: "login_ok", ip, tokenId: row.tokenId, operatorId: row.operatorId });
          writeRows(
            current.map((r) =>
              r.tokenId === row.tokenId ? { ...r, lastLoginAt: new Date().toISOString() } : r,
            ),
          );
          const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
          res
            .writeHead(303, {
              Location: "/tinker/",
              "Set-Cookie": `${SESSION_COOKIE}=${signSession(secret, row)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`,
            })
            .end();
          return;
        }
        res.writeHead(405).end("Method not allowed");
        return;
      }
      if (url.pathname === "/tinker/logout") {
        res
          .writeHead(303, {
            Location: "/tinker/login",
            "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0`,
          })
          .end();
        return;
      }
      const row = rowFor(req);
      if (!row) {
        const wantsHtml =
          req.method === "GET" && String(req.headers.accept ?? "").includes("text/html");
        if (wantsHtml) res.writeHead(303, { Location: "/tinker/login" }).end();
        else json(res, 401, { error: "unauthorized" });
        return;
      }
      if (url.pathname === "/") {
        res.writeHead(303, { Location: "/tinker/" }).end();
        return;
      }
      if (url.pathname.startsWith(API)) {
        try {
          await handleApi(req, res, url, row);
        } catch (err) {
          console.error("[door] admin api error", err);
          if (!res.headersSent) json(res, 500, { error: "door error" });
        }
        return;
      }
      if (!row.admin) {
        if (!regularMayRequest(req.method, url, (k) => acl.canSee(userOf(row), k))) {
          audit({
            ev: "http_denied",
            operatorId: row.operatorId,
            method: req.method,
            path: url.pathname,
          });
          json(res, 403, { error: "not allowed" });
          return;
        }
        // ?tree=1 adds the subagent rows of EVERY chat in that time span, not only this person's.
        if (url.pathname.startsWith(CONTEXT_ANATOMY)) url.searchParams.delete("tree");
      }
      // The page saves tabs and panel state at the root path /api/ui-state; behind the gateway plugin
      // that endpoint lives at /tinker/api/ui-state. Map it so each person's state persists.
      // Everything else goes up as the parsed path the rule above judged, never the raw request line.
      const upPath =
        url.pathname === "/api/ui-state"
          ? `/tinker/api/ui-state${url.search}`
          : `${url.pathname}${url.search}`;
      const up = http.request(
        {
          host: upHost,
          port: upPort,
          method: req.method,
          path: upPath,
          headers: upstreamHeaders(req.headers, row, gatewayToken),
        },
        (ur) => {
          const ctype = String(ur.headers["content-type"] ?? "");
          const headers = { ...ur.headers };
          delete headers["set-cookie"]; // the upstream login cookies carry the gateway token: never to the browser
          if (ctype.includes("text/html")) {
            const bufs = [];
            ur.on("data", (d) => bufs.push(d));
            ur.on("end", () => {
              const body = Buffer.concat(bufs)
                .toString("utf8")
                .split(gatewayToken)
                .join(PLACEHOLDER_TOKEN);
              delete headers["content-length"];
              delete headers["content-encoding"];
              res.writeHead(ur.statusCode ?? 502, headers).end(body);
            });
            return;
          }
          // JSON, scripts and files can carry the secret too (a file read of openclaw.json).
          delete headers["content-length"];
          res.writeHead(ur.statusCode ?? 502, headers);
          ur.pipe(scrubStream(gatewayToken, PLACEHOLDER_TOKEN)).pipe(res);
        },
      );
      up.on("error", (err) => {
        console.error("[door] upstream error", err.message);
        if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("gateway unavailable");
      });
      req.pipe(up);
    } catch (err) {
      console.error("[door] request error", err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  /** Owner tag for one row of `sessions.list`, as the admin view groups by it. */
  function ownerTag(key) {
    const e = acl.entry(key);
    if (!e) return { hiveOwner: null, hiveOwnerName: "System", hiveScope: "system" };
    if (e.legacy && !e.owner)
      return { hiveOwner: null, hiveOwnerName: "Shared (before multi-user)", hiveScope: "legacy" };
    const person = rows().find((r) => r.operatorId === e.owner);
    const name = person?.displayName ?? e.owner ?? "System";
    const gone = person && person.status !== "active" ? ` (${person.status})` : "";
    const scope = (e.visibleTo ?? []).includes(ADMIN_ROLE) ? "user" : "private";
    return { hiveOwner: e.owner ?? null, hiveOwnerName: name + gone, hiveScope: scope };
  }

  // The gateway's session.mainKey and session.scope, as its hello states them (the defaults until the
  // first hello; the gateway answers no call on a connection before that connection's hello).
  const gatewayMain = { mainKey: "main", scope: "per-sender" };
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const row = rowFor(req);
    if (!row) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      const headers = upstreamHeaders(req.headers, row, gatewayToken);
      for (const k of [
        "sec-websocket-key",
        "sec-websocket-version",
        "sec-websocket-extensions",
        "upgrade",
        "connection",
        "sec-websocket-protocol",
      ])
        delete headers[k];
      const upstream = new WebSocket(`ws://${upHost}:${upPort}${req.url}`, { headers });
      const pending = [];
      const tracked = new Map(); // request id -> method, for replies the door rewrites
      const pendingIds = new Set(); // a regular person's requests still waiting for their answer
      let connectSent = false;
      let connectedAsAdmin = false; // the rights the upstream connection was opened with
      let open = false;
      audit({ ev: "ws_open", operatorId: row.operatorId, tokenId: row.tokenId });
      upstream.on("open", () => {
        open = true;
        for (const m of pending.splice(0)) upstream.send(m.data, { binary: m.isBinary });
      });
      const toUpstream = (data, isBinary) => {
        if (open) upstream.send(data, { binary: isBinary });
        else pending.push({ data, isBinary });
      };
      const reply = (id, ok, payloadOrError) =>
        client.readyState === WebSocket.OPEN &&
        client.send(
          JSON.stringify(
            ok
              ? { type: "res", id, ok: true, payload: payloadOrError }
              : { type: "res", id, ok: false, error: payloadOrError },
          ),
        );
      const closeBoth = () => {
        try {
          client.close();
        } catch {}
        try {
          upstream.close();
        } catch {}
      };

      client.on("message", (data, isBinary) => {
        // Revoked or deleted while connected: the door closes the connection at the next frame.
        const live = rowById(row.tokenId);
        if (!live) {
          audit({ ev: "ws_closed_revoked", operatorId: row.operatorId });
          closeBoth();
          return;
        }
        const user = userOf(live);
        if (connectedAsAdmin && !user.admin) {
          // Admin rights taken away while connected: the upstream connection still holds
          // `operator.admin` (chat.send would run as the owner). Close it; the page reconnects and
          // the new connection goes up with a regular person's scopes.
          audit({ ev: "ws_closed_demoted", operatorId: user.operatorId });
          closeBoth();
          return;
        }
        // Binary frames too: the gateway reads any frame's bytes as JSON (rawDataToString in
        // src/gateway/server/ws-connection/message-handler.ts), so a binary frame passed on untouched
        // skipped every check below. Every frame is judged here and goes up as text.
        const text = data.toString("utf8");
        let frame;
        try {
          frame = JSON.parse(text);
        } catch {
          frame = null;
        }
        if (
          !frame ||
          typeof frame !== "object" ||
          frame.type !== "req" ||
          typeof frame.method !== "string"
        ) {
          // The page only sends requests; anything else from a regular person is dropped.
          if (user.admin) toUpstream(text, false);
          else audit({ ev: "ws_dropped_frame", operatorId: user.operatorId, binary: isBinary });
          return;
        }
        const { id, method, params } = frame;
        if (!user.admin) {
          // One answer per request id: the door rewrites answers by id, so a reused id would let a
          // second, unfiltered answer through. A missing or still-pending id, or a second connect,
          // is refused.
          if (
            typeof id !== "string" ||
            !id ||
            pendingIds.has(id) ||
            (method === "connect" && connectSent)
          ) {
            audit({ ev: "ws_denied_id", operatorId: user.operatorId, method });
            reply(typeof id === "string" ? id : "invalid", false, {
              code: "INVALID_REQUEST",
              message: "Not allowed: a request needs a new id.",
            });
            return;
          }
        }
        if (method === "connect") {
          connectSent = true;
          connectedAsAdmin = user.admin;
          if (!user.admin) pendingIds.add(id);
          tracked.set(id, method);
          toUpstream(rewriteClientFrame(text, gatewayToken, live), false);
          return;
        }
        let keys = sessionKeysOf(method, params);
        let shared = [];
        if (!user.admin) {
          const v = regularMayCall(method, params, {
            operatorId: user.operatorId,
            canon: acl.canon,
            defaultAgent: opts.defaultAgent ?? "main",
            mainKey: gatewayMain.mainKey,
            scope: gatewayMain.scope,
            hiveIds: rows().map((r) => r.operatorId),
            sharedMain: opts.sharedMain,
          });
          if (!v.ok) {
            audit({ ev: "ws_denied_method", operatorId: user.operatorId, method });
            reply(id, false, { code: "INVALID_REQUEST", message: `Not allowed: ${v.message}` });
            return;
          }
          // Only the keys the rule declares, in the form the gateway resolves them to: the closed
          // param list leaves no other field that could name a chat.
          ({ keys, shared } = v);
        }
        for (const k of keys) {
          // The shared Main is never claimed: a regular person gets it only if the ACL already
          // shows it to them (the people who used the agent before multi-user mode).
          const d = shared.includes(k)
            ? { ok: acl.canSee(user, k), key: k }
            : acl.authorize(user, k);
          if (!d.ok) {
            audit({ ev: "ws_denied", operatorId: user.operatorId, method, key: d.key });
            reply(id, false, {
              code: "INVALID_REQUEST",
              message: "This chat belongs to someone else.",
            });
            return;
          }
        }
        if (method === "sessions.delete" && !user.admin) {
          // A regular user's delete hides the chat for them only. The chat and its history stay.
          const k = keys[0];
          acl.hideFor(user, k);
          audit({ ev: "chat_hidden", operatorId: user.operatorId, key: acl.canon(k) });
          reply(id, true, { ok: true, key: acl.canon(k), deleted: true, hiddenOnlyForYou: true });
          return;
        }
        if (
          method === "sessions.list" ||
          method === "sessions.create" ||
          method === "sessions.fork" ||
          method === "sessions.delete"
        ) {
          tracked.set(id, { method, params, user });
        }
        if (!user.admin) pendingIds.add(id);
        toUpstream(text, false);
      });

      upstream.on("message", (data, isBinary) => {
        if (client.readyState !== WebSocket.OPEN) return;
        const live = rowById(row.tokenId);
        if (!live) {
          closeBoth();
          return;
        }
        const user = userOf(live);
        // An admin's binary frame passes as it came; a regular person's is read like a text frame,
        // so no frame reaches them unjudged.
        if (isBinary && user.admin) {
          client.send(data, { binary: true });
          return;
        }
        const text = data.toString("utf8");
        let frame;
        try {
          frame = JSON.parse(text);
        } catch {
          client.send(text);
          return;
        }
        if (frame?.type === "event") {
          // A regular person gets only chat events about chats they may see (regularMaySee); approvals,
          // pairing, nodes, presence, cron, health and plugin events stay with the admins.
          if (!user.admin && !regularMaySee(frame.event, frame.payload, (k) => acl.canSee(user, k)))
            return;
          const k = eventSessionKey(frame.payload);
          if (k && !acl.canSee(user, k)) return; // someone else's chat: not for this person
          client.send(text);
          return;
        }
        if (frame?.type === "res") pendingIds.delete(frame.id);
        if (frame?.type === "res" && tracked.has(frame.id)) {
          const t = tracked.get(frame.id);
          tracked.delete(frame.id);
          const method = typeof t === "string" ? t : t.method;
          if (frame.ok && frame.payload && typeof frame.payload === "object") {
            const p = frame.payload;
            if (method === "connect") {
              const mine = acl.mainKeyFor(user.operatorId);
              acl.claim(user, mine);
              const sd = p.snapshot?.sessionDefaults;
              if (sd && typeof sd === "object") {
                // What the gateway calls its shared Main chat, for regularMayCall.
                if (typeof sd.mainKey === "string" && sd.mainKey.trim())
                  gatewayMain.mainKey = sd.mainKey.trim().toLowerCase();
                if (typeof sd.scope === "string") gatewayMain.scope = sd.scope;
              }
              if (p.snapshot?.sessionDefaults) p.snapshot.sessionDefaults.mainSessionKey = mine;
              if (!user.admin && p.snapshot && typeof p.snapshot === "object") {
                // The hello's admin parts: host paths, auth mode, who else is connected, health.
                for (const f of ["configPath", "stateDir", "authMode", "presence", "health"])
                  delete p.snapshot[f];
              }
            } else if (method === "sessions.list" && Array.isArray(p.sessions)) {
              p.sessions = p.sessions
                .filter((s) => s && typeof s.key === "string" && acl.canSee(user, s.key))
                .map((s) => ({ ...s, ...ownerTag(s.key) }));
              p.count = p.sessions.length;
              if (p.defaults && typeof p.defaults === "object" && "mainSessionKey" in p.defaults)
                p.defaults.mainSessionKey = acl.mainKeyFor(user.operatorId);
            } else if ((method === "sessions.create" || method === "sessions.fork") && p.key) {
              acl.claim(user, p.key);
            } else if (method === "sessions.delete" && user.admin) {
              const k = t.params?.key ?? t.params?.sessionKey;
              acl.markDeletedByAdmin(user, k);
              audit({
                ev: "chat_deleted_by_admin",
                operatorId: user.operatorId,
                key: acl.canon(k),
              });
            }
            client.send(JSON.stringify(frame));
            return;
          }
        }
        client.send(text);
      });
      client.on("close", closeBoth);
      upstream.on("close", closeBoth);
      client.on("error", closeBoth);
      upstream.on("error", (err) => {
        console.error("[door] upstream ws error", err.message);
        closeBoth();
      });
    });
  });
  return { server, rows, audit, tableFile, acl };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const home = os.homedir();
  const stateDir = process.env.DOOR_STATE_DIR ?? path.join(home, ".openclaw", "data", "door");
  const upstream = process.env.DOOR_UPSTREAM ?? "127.0.0.1:18789";
  let gatewayToken = process.env.DOOR_GATEWAY_TOKEN ?? "";
  if (!gatewayToken) {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, ".openclaw", "openclaw.json"), "utf8"));
    gatewayToken = resolveConfigRef(cfg?.gateway?.auth?.token) ?? "";
  }
  if (!gatewayToken) {
    console.error(
      "[door] no gateway token found (DOOR_GATEWAY_TOKEN or openclaw.json gateway.auth.token)",
    );
    process.exit(1);
  }
  const port = Number(process.env.DOOR_PORT ?? 18795);
  // Loopback by default (put your own proxy/tunnel in front); set DOOR_BIND to a LAN address to serve people directly.
  const bind = process.env.DOOR_BIND ?? "127.0.0.1";
  const { server } = createDoor({
    stateDir,
    upstream,
    gatewayToken,
    gatewayStoreFile:
      process.env.DOOR_SESSIONS_STORE ??
      path.join(home, ".openclaw", "agents", "main", "sessions", "sessions.json"),
    sharedMain: process.env.DOOR_SHARED_MAIN || undefined,
    mainTitle: process.env.DOOR_MAIN_TITLE || undefined,
    legacyUsers: (process.env.DOOR_LEGACY_USERS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    seatsFile: path.join(home, ".openclaw", "data", "seats", "operators.json"),
    ledgerFile: defaultLedgerFile(),
  });
  server.listen(port, bind, () =>
    console.log(`[door] ${bind}:${port} -> ${upstream}, state ${stateDir}`),
  );
}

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
