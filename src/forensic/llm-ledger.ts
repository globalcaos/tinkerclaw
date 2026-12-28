/**
 * LLM ledger — an append-only record of every model call: the full request sent, the full
 * response received, and the DRIVER (the human, cron or channel sender behind the call).
 *
 * On by default. One SQLite file at `<state>/forensic/llm-ledger.sqlite`; request and response
 * bodies are gzipped JSON. It lives outside `agents/<id>/sessions/`, so session maintenance
 * (default: enforce, 30 days, 500 entries) never prunes it. Nothing here ever deletes a row.
 *
 * Env:
 *   OPENCLAW_LLM_LEDGER=0|off|false        disable
 *   OPENCLAW_LLM_LEDGER_PATH=<file>        override the database path
 *   OPENCLAW_LLM_LEDGER_DEFAULT_DRIVER=id  driver for calls no seat/cron/channel explains
 *   OPENCLAW_LLM_LEDGER_PARTS=1|on         store each request text once (off by default, see below)
 *
 * FORK 2026-12-24 (ticket mxx7ukp1, point 2): the same system prompt, tools and earlier messages
 * are re-sent on every turn, so the ledger grew by ~9.5 GB of gzip on 2026-12-09 alone. With
 * OPENCLAW_LLM_LEDGER_PARTS on, NEW rows keep `request_gz` NULL and store `request_parts`: gzip
 * JSON {"v":1,"systemPrompt":<id>,"messages":[<id>...],"tools":[<id>...]} naming rows of `parts`
 * (hash = sha256 of the exact JSON text, gz = that text). A part is inserted only in the same
 * transaction as the first call that uses it. Old rows are never converted. Joining the parts
 * rebuilds the old request text byte for byte (`request_bytes` checks it). Readers:
 * readLedgerRequestText / decodeLedgerRequest here, scripts/ledger-segments.py (backup and
 * restore), secret-keeper scrubber/requests_scan.py, a downstream copy cleanup script.
 *
 * Recording must never break a model call: every write is deferred and every failure is
 * swallowed after one warning.
 */

import { createHash, webcrypto } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzip, gzipSync } from "node:zlib";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { STATE_DIR } from "../config/paths.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { loadOperators, lookupOperator } from "../shared/hivemind-seats.js";
import { safeJsonStringify } from "../utils/safe-json.js";

export type LedgerDriver = { id: string; source: string };

export type LedgerCallMeta = {
  source: "agent" | "completion" | string;
  runId?: string;
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  spawnedBy?: string | null;
  trigger?: string;
  provider?: string;
  model?: string;
  api?: string;
};

export type LedgerRow = LedgerCallMeta & {
  callId: string;
  startedAt: string;
  endedAt?: string | null;
  durationMs?: number | null;
  outcome: "ok" | "error" | "aborted";
  stopReason?: string | null;
  error?: string | null;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | null;
  request: unknown;
  response: unknown;
  driver?: LedgerDriver;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL UNIQUE,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  source TEXT NOT NULL,
  run_id TEXT,
  session_key TEXT,
  session_id TEXT,
  agent_id TEXT,
  spawned_by TEXT,
  trigger TEXT,
  origin_kind TEXT,
  provider TEXT,
  model TEXT,
  api TEXT,
  driver TEXT NOT NULL,
  driver_source TEXT NOT NULL,
  outcome TEXT NOT NULL,
  stop_reason TEXT,
  error TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  request_bytes INTEGER,
  response_bytes INTEGER,
  request_gz BLOB,
  response_gz BLOB
);
CREATE INDEX IF NOT EXISTS calls_started ON calls(started_at);
CREATE INDEX IF NOT EXISTS calls_driver ON calls(driver, started_at);
CREATE INDEX IF NOT EXISTS calls_session ON calls(session_key, started_at);
CREATE INDEX IF NOT EXISTS calls_model ON calls(model, started_at);
`;

const PARTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS parts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hash BLOB NOT NULL UNIQUE,
  kind TEXT,
  bytes INTEGER,
  gz BLOB
);
`;

export function isLedgerPartsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.OPENCLAW_LLM_LEDGER_PARTS?.trim().toLowerCase();
  return v === "1" || v === "on" || v === "true" || v === "yes";
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(
    (c) => c.name === column,
  );
}

/** Adds the parts table and calls.request_parts (only when the parts layout is switched on). */
function ensurePartsSchema(db: DatabaseSync): void {
  db.exec(PARTS_SCHEMA);
  if (!hasColumn(db, "calls", "request_parts")) {
    db.exec("ALTER TABLE calls ADD COLUMN request_parts BLOB");
  }
}

export function isLedgerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.OPENCLAW_LLM_LEDGER?.trim().toLowerCase();
  return !(v === "0" || v === "off" || v === "false" || v === "no");
}

export function resolveLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.OPENCLAW_LLM_LEDGER_PATH?.trim() || path.join(STATE_DIR, "forensic", "llm-ledger.sqlite")
  );
}

export function openLedger(file: string): DatabaseSync {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
  db.exec(SCHEMA);
  if (isLedgerPartsEnabled()) ensurePartsSchema(db);
  return db;
}

let shared: { file: string; db: DatabaseSync } | null = null;
let warned = false;

function sharedLedger(): DatabaseSync | null {
  const file = resolveLedgerPath();
  if (shared?.file === file) return shared.db;
  try {
    shared?.db.close();
    shared = { file, db: openLedger(file) };
    return shared.db;
  } catch (err) {
    warnOnce(err);
    return null;
  }
}

function warnOnce(err: unknown): void {
  if (warned) return;
  warned = true;
  console.warn(`[llm-ledger] recording disabled for this process after an error: ${String(err)}`);
}

/** Test hook: forget the cached handle so a new OPENCLAW_LLM_LEDGER_PATH takes effect. */
export function resetLedgerForTest(): void {
  for (const item of pendingRows.splice(0)) item.done = true;
  shared?.db.close();
  shared = null;
  warned = false;
  sessionDrivers.clear();
}

// ─── Drivers ────────────────────────────────────────────────────────────────

const sessionDrivers = new Map<string, LedgerDriver>();

/** Called when a human (seat) or a client sends a message into a session. */
export function noteSessionDriver(
  sessionKey: string | undefined,
  driver: LedgerDriver | null,
): void {
  if (!sessionKey || !driver?.id) return;
  sessionDrivers.set(sessionKey, driver);
}

/**
 * The driver behind a gateway client's message: its seat's operator → the configured default →
 * the client's own id. A seat with no operator record still names the seat.
 */
export function driverForGatewayClient(
  client: { seatId?: string; connect?: { client?: { id?: string } } } | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  home?: string,
): LedgerDriver {
  if (client?.seatId) {
    const op = lookupOperator(loadOperators(home), client.seatId);
    return { id: op?.operatorId ?? client.seatId, source: "seat" };
  }
  const fallback = env.OPENCLAW_LLM_LEDGER_DEFAULT_DRIVER?.trim();
  if (fallback) return { id: fallback, source: "default" };
  return { id: `client:${client?.connect?.client?.id ?? "internal"}`, source: "client" };
}

/** What kind of thing started a session, from its key (`agent:<id>:<kind>:…`). */
export function originKindForSessionKey(sessionKey: string | undefined): string {
  if (!sessionKey) return "unknown";
  const parts = sessionKey.split(":");
  return parts[0] === "agent" && parts.length > 2 ? parts[2] : parts[0] || "unknown";
}

const CHANNEL_KINDS = new Set([
  "whatsapp",
  "telegram",
  "discord",
  "slack",
  "signal",
  "imessage",
  "msteams",
  "feishu",
  "sms",
  "email",
]);

function lastLedgerDriver(db: DatabaseSync | null, sessionKey: string): LedgerDriver | null {
  if (!db) return null;
  try {
    const row = db
      .prepare(
        "SELECT driver, driver_source FROM calls WHERE session_key = ? AND driver_source IN ('seat','client','default') ORDER BY id DESC LIMIT 1",
      )
      .get(sessionKey) as { driver?: string; driver_source?: string } | undefined;
    return row?.driver ? { id: row.driver, source: `${row.driver_source}:carried` } : null;
  } catch {
    return null;
  }
}

/**
 * Resolution order: the session's last human sender → the parent that spawned it → what the
 * session key proves (cron, channel peer) → the env default → "unknown".
 */
export function resolveDriver(
  meta: Pick<LedgerCallMeta, "sessionKey" | "spawnedBy">,
  db: DatabaseSync | null = null,
  env: NodeJS.ProcessEnv = process.env,
  depth = 0,
): LedgerDriver {
  const key = meta.sessionKey;
  if (key) {
    const noted = sessionDrivers.get(key) ?? lastLedgerDriver(db, key);
    if (noted) return noted;
  }
  if (meta.spawnedBy && depth < 8) {
    const parent = resolveDriver({ sessionKey: meta.spawnedBy }, db, env, depth + 1);
    if (parent.source !== "unknown") return { id: parent.id, source: `inherited:${parent.source}` };
  }
  const kind = originKindForSessionKey(key);
  const parts = key?.split(":") ?? [];
  if (kind === "cron") return { id: `cron:${parts[3] ?? "?"}`, source: "cron" };
  if (CHANNEL_KINDS.has(kind)) {
    return { id: `${kind}:${parts.slice(3).join(":") || "?"}`, source: "channel" };
  }
  const fallback = env.OPENCLAW_LLM_LEDGER_DEFAULT_DRIVER?.trim();
  if (fallback) return { id: fallback, source: "default" };
  return { id: "unknown", source: "unknown" };
}

// ─── Writing ────────────────────────────────────────────────────────────────

type EncodedBody = { json: Buffer | null; bytes: number };
type CompressedBody = { blob: Uint8Array | null; bytes: number };

/** The UTF-8 JSON a body is stored as (before compression). */
function encodeBody(value: unknown): EncodedBody {
  if (value === undefined || value === null) return { json: null, bytes: 0 };
  const json = typeof value === "string" ? value : (safeJsonStringify(value) ?? "null");
  const buf = Buffer.from(json, "utf8");
  return { json: buf, bytes: buf.length };
}

function gzipBodySync(body: EncodedBody): CompressedBody {
  return { blob: body.json ? gzipSync(body.json) : null, bytes: body.bytes };
}

function gz(value: unknown): CompressedBody {
  return gzipBodySync(encodeBody(value));
}

export function decodeLedgerBlob(blob: Uint8Array | null | undefined): unknown {
  if (!blob) return null;
  return JSON.parse(gunzipSync(blob).toString("utf8"));
}

// ─── Request parts (each text stored once) ───────────────────────────────────

type PartsManifest = {
  v: 1;
  systemPrompt: number | null;
  messages: number[];
  tools: number[];
};

/** A request split into the JSON texts it is joined from. */
type Bytes = Buffer<ArrayBuffer>;
type RequestParts = { systemPrompt: Bytes; messages: Bytes[]; tools: Bytes[]; bytes: number };

const PART_HEAD = Buffer.from('{"systemPrompt":');
const PART_MESSAGES = Buffer.from(',"messages":[');
const PART_TOOLS = Buffer.from('],"tools":[');
const PART_END = Buffer.from("]}");

function joinParts(sp: Buffer, messages: Buffer[], tools: Buffer[]): Buffer {
  const comma = Buffer.from(",");
  const list = (items: Buffer[]) => items.flatMap((b, i) => (i ? [comma, b] : [b]));
  return Buffer.concat([
    PART_HEAD,
    sp,
    PART_MESSAGES,
    ...list(messages),
    PART_TOOLS,
    ...list(tools),
    PART_END,
  ]);
}

/**
 * The parts of a request built by requestOf(), or null when it cannot be split exactly (then the
 * whole-text layout is used). safeJsonStringify ignores keys, so the joined parts are the same
 * bytes as safeJsonStringify of the whole request.
 */
function encodeRequestParts(value: unknown): RequestParts | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v);
  if (
    keys.length !== 3 ||
    keys[0] !== "systemPrompt" ||
    keys[1] !== "messages" ||
    keys[2] !== "tools"
  ) {
    return null;
  }
  if (!Array.isArray(v.messages) || !Array.isArray(v.tools)) return null;
  const one = (item: unknown): Bytes | null => {
    const json = safeJsonStringify(item);
    return json === null || json === undefined ? null : Buffer.from(json, "utf8");
  };
  // Array holes and undefined entries are written as null by JSON.stringify.
  const each = (items: unknown[]) =>
    Array.from(items, (item) => (item === undefined ? Buffer.from("null") : one(item)));
  const sp = one(v.systemPrompt);
  const messages = each(v.messages);
  const tools = each(v.tools);
  if (!sp || messages.includes(null) || tools.includes(null)) return null;
  const m = messages as Bytes[];
  const t = tools as Bytes[];
  const bytes =
    PART_HEAD.length +
    sp.length +
    PART_MESSAGES.length +
    PART_TOOLS.length +
    PART_END.length +
    [...m, ...t].reduce((n, b) => n + b.length, 0) +
    Math.max(0, m.length - 1) +
    Math.max(0, t.length - 1);
  return { systemPrompt: sp, messages: m, tools: t, bytes };
}

type PartText = { kind: "systemPrompt" | "messages" | "tools"; text: Bytes };

function partTexts(parts: RequestParts): PartText[] {
  return [
    { kind: "systemPrompt", text: parts.systemPrompt },
    ...parts.messages.map((text) => ({ kind: "messages" as const, text })),
    ...parts.tools.map((text) => ({ kind: "tools" as const, text })),
  ];
}

/** Hash, then gzip only the texts the ledger does not hold yet. `gz` maps hash hex -> blob. */
type PreparedParts = { texts: PartText[]; hashes: Buffer[]; gz: Map<string, Uint8Array> };

function missingPartHashes(db: DatabaseSync, hashes: Buffer[]): Buffer[] {
  const find = db.prepare("SELECT 1 FROM parts WHERE hash = ?");
  const seen = new Set<string>();
  return hashes.filter((h) => {
    const key = h.toString("hex");
    if (seen.has(key)) return false;
    seen.add(key);
    return find.get(h) === undefined;
  });
}

function preparePartsSync(db: DatabaseSync, parts: RequestParts): PreparedParts {
  ensurePartsSchema(db);
  const texts = partTexts(parts);
  const hashes = texts.map((p) => createHash("sha256").update(p.text).digest());
  const gz = new Map<string, Uint8Array>();
  const textOf = new Map(hashes.map((h, i) => [h.toString("hex"), texts[i].text]));
  for (const h of missingPartHashes(db, hashes)) {
    const key = h.toString("hex");
    gz.set(key, gzipSync(textOf.get(key) as Bytes));
  }
  return { texts, hashes, gz };
}

/** Same as preparePartsSync, with hashing and compression off the main thread. */
async function preparePartsAsync(parts: RequestParts): Promise<PreparedParts> {
  const texts = partTexts(parts);
  const hashes = await Promise.all(
    texts.map(async (p) => Buffer.from(await webcrypto.subtle.digest("SHA-256", p.text))),
  );
  const db = sharedLedger();
  const gz = new Map<string, Uint8Array>();
  if (!db) return { texts, hashes, gz };
  ensurePartsSchema(db);
  const textOf = new Map(hashes.map((h, i) => [h.toString("hex"), texts[i].text]));
  for (const h of missingPartHashes(db, hashes)) {
    const key = h.toString("hex");
    gz.set(key, await gzipBuffer(textOf.get(key) as Bytes));
  }
  return { texts, hashes, gz };
}

function gzipBuffer(buf: Buffer): Promise<Uint8Array> {
  return new Promise((resolve, reject) =>
    gzip(buf, (err, blob) => (err ? reject(err) : resolve(blob))),
  );
}

/**
 * Insert one call in the parts layout: its new parts and the call row in ONE transaction, so a
 * part never exists without the call that first used it. A duplicate call_id inserts nothing.
 */
function insertPartsRow(
  db: DatabaseSync,
  row: LedgerRowMeta,
  prepared: PreparedParts,
  bytes: number,
  res: CompressedBody,
): void {
  ensurePartsSchema(db);
  const add = db.prepare("INSERT OR IGNORE INTO parts (hash, kind, bytes, gz) VALUES (?, ?, ?, ?)");
  const idOf = db.prepare("SELECT id FROM parts WHERE hash = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    const manifest: PartsManifest = { v: 1, systemPrompt: null, messages: [], tools: [] };
    prepared.texts.forEach((p, i) => {
      const h = prepared.hashes[i];
      let found = idOf.get(h) as { id: number } | undefined;
      if (!found) {
        // Compressed above unless another writer stored it in between and then lost it: never.
        const blob = prepared.gz.get(h.toString("hex")) ?? gzipSync(p.text);
        add.run(h, p.kind, p.text.length, blob);
        found = idOf.get(h) as { id: number };
      }
      if (p.kind === "systemPrompt") manifest.systemPrompt = Number(found.id);
      else manifest[p.kind].push(Number(found.id));
    });
    // The manifest is a few hundred bytes: compressing it here costs microseconds.
    const inserted = insertCompressedRow(
      db,
      row,
      { blob: null, bytes },
      res,
      gzipSync(JSON.stringify(manifest)),
    );
    db.exec(inserted ? "COMMIT" : "ROLLBACK");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

type RequestCells = {
  request_gz?: Uint8Array | null;
  request_parts?: Uint8Array | null;
};

/** The exact request text of a row in either layout (null when the row has none). */
export function readLedgerRequestText(db: DatabaseSync, row: RequestCells): string | null {
  if (row.request_gz) return gunzipSync(row.request_gz).toString("utf8");
  if (!row.request_parts) return null;
  const doc = JSON.parse(gunzipSync(row.request_parts).toString("utf8")) as Record<string, unknown>;
  const { v, ...rest } = doc;
  if (
    v !== 1 ||
    Object.keys(rest).some((k) => !["systemPrompt", "messages", "tools"].includes(k))
  ) {
    throw new Error(`ledger: unknown request_parts layout (v=${String(v)})`);
  }
  const m = doc as unknown as PartsManifest;
  const get = db.prepare("SELECT gz FROM parts WHERE id = ?");
  const text = (id: number): Buffer => {
    const hit = get.get(id) as { gz: Uint8Array } | undefined;
    if (!hit) throw new Error(`ledger: part ${id} is missing`);
    return gunzipSync(hit.gz);
  };
  const sp = m.systemPrompt === null ? Buffer.from("null") : text(m.systemPrompt);
  return joinParts(sp, m.messages.map(text), m.tools.map(text)).toString("utf8");
}

/** decodeLedgerBlob for the request of a row in either layout. */
export function decodeLedgerRequest(db: DatabaseSync, row: RequestCells): unknown {
  const text = readLedgerRequestText(db, row);
  return text === null ? null : JSON.parse(text);
}

/** Synchronous insert. Duplicate call_ids are ignored, so a backfill can be re-run safely. */
export function insertLedgerRow(db: DatabaseSync, row: LedgerRow): void {
  insertCompressedRow(db, row, gz(row.request), gz(row.response));
}

/** A row without its bodies: what is kept while the bodies are being compressed. */
type LedgerRowMeta = Omit<LedgerRow, "request" | "response">;

function insertCompressedRow(
  db: DatabaseSync,
  row: LedgerRowMeta,
  req: CompressedBody,
  res: CompressedBody,
  requestParts?: Uint8Array,
): boolean {
  const driver = row.driver ?? resolveDriver(row, db);
  const partsCol = requestParts ? ", request_parts" : "";
  const partsArg = requestParts ? ", ?" : "";
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO calls (call_id, started_at, ended_at, duration_ms, source, run_id, session_key,
       session_id, agent_id, spawned_by, trigger, origin_kind, provider, model, api, driver, driver_source,
       outcome, stop_reason, error, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       request_bytes, response_bytes, request_gz, response_gz${partsCol})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${partsArg})`,
    )
    .run(
      row.callId,
      row.startedAt,
      row.endedAt ?? null,
      row.durationMs ?? null,
      row.source,
      row.runId ?? null,
      row.sessionKey ?? null,
      row.sessionId ?? null,
      row.agentId ?? null,
      row.spawnedBy ?? null,
      row.trigger ?? null,
      originKindForSessionKey(row.sessionKey),
      row.provider ?? null,
      row.model ?? null,
      row.api ?? null,
      driver.id,
      driver.source,
      row.outcome,
      row.stopReason ?? null,
      row.error ?? null,
      row.usage?.input ?? null,
      row.usage?.output ?? null,
      row.usage?.cacheRead ?? null,
      row.usage?.cacheWrite ?? null,
      req.bytes,
      res.bytes,
      req.blob,
      res.blob,
      ...(requestParts ? [requestParts] : []),
    );
  return Number(result.changes) > 0;
}

let callSeq = 0;

// FORK 2026-12-08 (offload v2, R3): the deferred write gzipped both bodies with gzipSync on the
// gateway's main thread: 1.27 s of a 47.7 s profile on the Pi, the largest part of the ledger's
// 3.9 %. The bodies are still serialised on the main thread (they are live objects), but the
// compression now runs on the libuv pool through async zlib, one row at a time, and rows are
// inserted strictly in the order the calls finished. The blobs are byte-identical to gzipSync's.
// What a hard kill (SIGKILL, OOM) can lose: the rows still in this queue, normally the one being
// compressed (tens of ms on the Pi). A normal exit drains the queue synchronously ('exit' hook).
type PendingLedgerRow = {
  row: Omit<LedgerRowMeta, "driver">;
  driver: LedgerDriver;
  req: EncodedBody;
  res: EncodedBody;
  /** Set when the parts layout is on and the request splits exactly; then req.json is null. */
  parts?: RequestParts | null;
  done: boolean;
};

/** Above this many rows waiting, the queue is drained synchronously (bounds memory under a burst). */
const MAX_PENDING_LEDGER_ROWS = 32;
const pendingRows: PendingLedgerRow[] = [];
let compressing = false;
let exitHookInstalled = false;
const drainWaiters: Array<() => void> = [];

function gzipAsync(body: EncodedBody): Promise<CompressedBody> {
  const json = body.json;
  if (!json) return Promise.resolve({ blob: null, bytes: 0 });
  return new Promise((resolve, reject) => {
    gzip(json, (err, blob) => (err ? reject(err) : resolve({ blob, bytes: body.bytes })));
  });
}

function writePendingRow(
  db: DatabaseSync,
  item: PendingLedgerRow,
  req: CompressedBody,
  res: CompressedBody,
): void {
  const driver = item.driver.source === "unknown" ? resolveDriver(item.row, db) : item.driver;
  insertCompressedRow(db, { ...item.row, driver }, req, res);
}

function writePendingPartsRow(
  db: DatabaseSync,
  item: PendingLedgerRow,
  prepared: PreparedParts,
  res: CompressedBody,
): void {
  const driver = item.driver.source === "unknown" ? resolveDriver(item.row, db) : item.driver;
  insertPartsRow(db, { ...item.row, driver }, prepared, (item.parts as RequestParts).bytes, res);
}

function notifyDrainedIfIdle(): void {
  if (pendingRows.length > 0 || compressing) return;
  for (const waiter of drainWaiters.splice(0)) waiter();
}

/**
 * Write every queued row now, in order, compressing on the calling thread. Runs on process 'exit';
 * a fatal path that is about to exit some other way can call it too.
 */
export function flushLedgerWritesSync(): void {
  while (pendingRows.length > 0) {
    const item = pendingRows.shift() as PendingLedgerRow;
    if (item.done) continue;
    item.done = true;
    const db = sharedLedger();
    if (!db) continue;
    try {
      if (item.parts) {
        writePendingPartsRow(db, item, preparePartsSync(db, item.parts), gzipBodySync(item.res));
      } else {
        writePendingRow(db, item, gzipBodySync(item.req), gzipBodySync(item.res));
      }
    } catch (err) {
      warnOnce(err);
    }
  }
  notifyDrainedIfIdle();
}

function pumpPendingRows(): void {
  if (compressing || pendingRows.length === 0) return;
  const item = pendingRows[0];
  compressing = true;
  void (async () => {
    try {
      const prepared = item.parts ? await preparePartsAsync(item.parts) : null;
      const req = await gzipAsync(item.req);
      const res = await gzipAsync(item.res);
      // A synchronous drain (exit, overflow) may have written this row meanwhile.
      if (!item.done) {
        item.done = true;
        pendingRows.shift();
        const db = sharedLedger();
        if (db && prepared) writePendingPartsRow(db, item, prepared, res);
        else if (db) writePendingRow(db, item, req, res);
      }
    } catch (err) {
      if (!item.done) {
        item.done = true;
        pendingRows.shift();
      }
      warnOnce(err);
    } finally {
      compressing = false;
      pumpPendingRows();
      notifyDrainedIfIdle();
    }
  })();
}

function enqueuePendingRow(item: PendingLedgerRow): void {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", flushLedgerWritesSync);
  }
  pendingRows.push(item);
  if (pendingRows.length > MAX_PENDING_LEDGER_ROWS) {
    flushLedgerWritesSync();
    return;
  }
  pumpPendingRows();
}

/** Resolves once every recorded call has been written (tests, orderly shutdown). */
export function flushLedgerWrites(): Promise<void> {
  return new Promise((resolve) => {
    // Rows are queued from a setImmediate; let those run first.
    setImmediate(() => {
      drainWaiters.push(resolve);
      notifyDrainedIfIdle();
    });
  });
}

function recordDeferred(row: Omit<LedgerRow, "callId" | "driver">): void {
  if (!isLedgerEnabled()) return;
  // Resolve the driver NOW: the session's sender may change before the deferred write runs.
  const driver = resolveDriver(row, null);
  const callId = `${row.runId ?? "norun"}:${Date.now().toString(36)}:${process.pid}:${(callSeq += 1)}`;
  setImmediate(() => {
    const db = sharedLedger();
    if (!db) return;
    try {
      // The live request/response objects are serialised here and not kept past this point.
      const { request, response, ...meta } = row;
      const parts = isLedgerPartsEnabled() ? encodeRequestParts(request) : null;
      enqueuePendingRow({
        row: { ...meta, callId },
        driver,
        req: parts ? { json: null, bytes: parts.bytes } : encodeBody(request),
        res: encodeBody(response),
        parts,
        done: false,
      });
    } catch (err) {
      warnOnce(err);
    }
  });
}

type AssistantLike = {
  stopReason?: string;
  errorMessage?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
};

function requestOf(context: unknown): unknown {
  const c = (context ?? {}) as { systemPrompt?: unknown; messages?: unknown; tools?: unknown };
  return { systemPrompt: c.systemPrompt ?? null, messages: c.messages ?? [], tools: c.tools ?? [] };
}

/** Record one finished call (used directly by one-shot completion paths). */
export function recordLedgerCall(
  meta: LedgerCallMeta,
  context: unknown,
  startedAtMs: number,
  outcome: { response?: unknown; error?: unknown },
): void {
  try {
    const msg = (outcome.response ?? null) as AssistantLike | null;
    const stop = msg?.stopReason ?? null;
    const failed = outcome.error !== undefined || stop === "error";
    recordDeferred({
      ...meta,
      startedAt: new Date(startedAtMs).toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      outcome: stop === "aborted" ? "aborted" : failed ? "error" : "ok",
      stopReason: stop,
      error: outcome.error !== undefined ? String(outcome.error) : (msg?.errorMessage ?? null),
      usage: msg?.usage ?? null,
      request: requestOf(context),
      response: outcome.response ?? null,
    });
  } catch (err) {
    warnOnce(err);
  }
}

/** Wrap an agent streamFn so every call it makes lands in the ledger. */
export function wrapStreamFnWithLedger(streamFn: StreamFn, meta: LedgerCallMeta): StreamFn {
  if (!isLedgerEnabled()) return streamFn;
  return ((model, context, options) => {
    const startedAt = Date.now();
    const callMeta: LedgerCallMeta = {
      ...meta,
      provider: (model as { provider?: string }).provider ?? meta.provider,
      model: (model as { id?: string }).id ?? meta.model,
      api: (model as { api?: string }).api ?? meta.api,
    };
    const observe = (stream: unknown) => {
      const result = (stream as { result?: () => Promise<unknown> })?.result;
      if (typeof result !== "function") {
        recordLedgerCall(callMeta, context, startedAt, { error: "stream exposes no result()" });
        return stream;
      }
      result.call(stream).then(
        (response) => recordLedgerCall(callMeta, context, startedAt, { response }),
        (error) => recordLedgerCall(callMeta, context, startedAt, { error }),
      );
      return stream;
    };
    try {
      const out = streamFn(model, context, options);
      if (out && typeof (out as PromiseLike<unknown>).then === "function") {
        return (out as Promise<unknown>).then(observe, (error) => {
          recordLedgerCall(callMeta, context, startedAt, { error });
          throw error;
        });
      }
      return observe(out);
    } catch (error) {
      recordLedgerCall(callMeta, context, startedAt, { error });
      throw error;
    }
  }) as StreamFn;
}

/** Record a one-shot `await complete(...)`-style call without changing its result or error. */
export async function withLedgerCompletion<T>(
  meta: LedgerCallMeta,
  context: unknown,
  run: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    const response = await run();
    recordLedgerCall(meta, context, startedAt, { response });
    return response;
  } catch (error) {
    recordLedgerCall(meta, context, startedAt, { error });
    throw error;
  }
}

/** A recorded twin of any `(model, context, options) => Promise<message>` completion function. */
export function ledgeredCompletion<
  M extends { provider?: string; id?: string; api?: string },
  C,
  O,
  R,
>(source: string, fn: (model: M, context: C, options?: O) => Promise<R>) {
  return (model: M, context: C, options?: O): Promise<R> =>
    withLedgerCompletion(
      { source, provider: model.provider, model: model.id, api: model.api },
      context,
      () => fn(model, context, options),
    );
}
