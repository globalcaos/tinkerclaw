/**
 * Tinker Command Center — OpenClaw plugin.
 *
 * Serves the Tinker UI (built Vite app) from /tinker/ on the gateway port.
 * Injects the gateway auth token into index.html so the client can connect
 * to the WebSocket without a hardcoded token.
 */
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { resolveDefaultAgentId } from "openclaw/plugin-sdk/config-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { pickDiagramFile } from "../../scripts/lib/diagram-file.mjs";
import {
  isPlainObject,
  mergeUiStatePost,
  sanitize as sanitizeUiState,
  uiStatePostError,
} from "../../scripts/lib/ui-state-merge.mjs";
import {
  TINKER_SEAT_COOKIE,
  TINKER_SEAT_HEADER,
  gatewayCookie,
  loadOperators,
  lookupOperator,
  parseCookieHeader,
  renderTinkerLoginPage,
  resolvePresentedGatewayToken,
  sanitizeSeatId,
  saveOperators,
  seatCookie,
  timingSafeEqualString,
  uiStatePath,
  upsertOperator,
} from "../../src/shared/hivemind-seats.ts";
import {
  applyPageCsp,
  BASE_CSP,
  createCspReportHandler,
  CSP_REPORT_PATH,
} from "./page-csp-api.mjs";
import { handleProjects, type ProjectsConfig } from "./projects.js";

const PREFIX = "/tinker";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── FORK 2026-08-22: single file-access boundary for the /tinker/api/* readers ──
// Mirrors the openExternalFile allowlist. Both the media route and the generic
// reader below resolve symlinks FIRST and then test against these roots, so a
// link planted inside an allowed root cannot reach outside it.
const TINKER_FILE_ROOTS = (() => {
  const HOME = process.env.HOME ?? "/home/user";
  return [
    ".openclaw",
    "src/tinkerclaw",
    "src/jarvis-icu",
    "Documents",
    "Downloads",
    "Desktop",
    "Pictures",
  ].map((rel) => path.resolve(HOME, rel));
})();

function isInsideAllowedRoots(resolvedPath: string): boolean {
  return TINKER_FILE_ROOTS.some(
    (root) => resolvedPath === root || resolvedPath.startsWith(root + path.sep),
  );
}

/**
 * FORK 2026-09-23 (path-traversal fix): resolve a request path and confirm it really
 * sits inside one of `roots`, or return null.
 *
 * The kit endpoints used to take an ABSOLUTE path as given and test it with
 * `startsWith(root + sep)`. `<root>/../../.ssh/authorized_keys` starts with the root
 * string and escapes it — a read and a write primitive over HTTP. (Until 2026-12-02 these
 * routes also answered without a token when `dangerouslyDisableDeviceAuth` was set.)
 *
 * Both legs are needed: `path.resolve` collapses `..`, and realpath on the nearest
 * EXISTING ancestor (the file itself may not exist yet on a write) stops a symlink
 * inside a root from pointing out of it. Roots are realpath'd too, so the comparison
 * happens in one namespace.
 */
/**
 * The house token as text. `gateway.auth.token` may be a SecretRef object (what
 * `onboard --gateway-token-ref-env` writes); comparing that object crashed every /tinker
 * request with ERR_INVALID_ARG_TYPE (2026-11-26, hosted agents on Oyster). Only a string
 * counts; otherwise the env var the gateway itself resolves the ref from.
 */
export function resolveHouseToken(configToken: unknown, envToken: string | undefined): string {
  if (typeof configToken === "string" && configToken) return configToken;
  return envToken ?? "";
}

/**
 * FORK 2026-12-03: what the page is told about this install, beside the token. A setting that is not switched on is left
 * out, so the page of an install that sets nothing is the same to the byte. scripts/tinker-prod-ui.mjs hands out the same.
 * - `look` (plugin config): read in tinker-ui/src/look-settings.ts.
 * - `voice` (plugin config): read in tinker-ui/src/voice-pick.ts.
 * - `titleLanguage` (plugin config): read in tinker-ui/src/tab-title-policy.ts.
 * - `projects` (plugin config): what the page itself needs, read in tinker-ui/src/projects-settings.ts. Which files they are
 *   stays here (projects.ts).
 * - `newChatName` (core config `ui.newChatName`): the gateway gives new chats this same name (session-utils.ts).
 */
export function pageSettings(
  pluginConfig: unknown,
  coreConfig: unknown,
): {
  look?: unknown;
  voice?: unknown;
  titleLanguage?: string;
  projects?: unknown;
  newChatName?: string;
} {
  const { look, voice, titleLanguage, projects } = (pluginConfig ?? {}) as {
    look?: unknown;
    voice?: { engine?: unknown };
    titleLanguage?: unknown;
    projects?: ProjectsConfig;
  };
  const name = (coreConfig as { ui?: { newChatName?: unknown } } | undefined)?.ui?.newChatName;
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
    // An empty text is a choice too: it brings the fortunes back.
    ...(typeof name === "string" ? { newChatName: name.trim() } : {}),
  };
}

export function resolveInsideRoots(rawPath: string, roots: string[]): string | null {
  const raw = rawPath.trim();
  if (!raw || raw.includes("\0")) {
    return null;
  }
  const resolved = path.resolve(roots[0] ?? HOME, raw);
  let existing = resolved;
  for (;;) {
    if (fs.existsSync(existing)) {
      break;
    }
    const parent = path.dirname(existing);
    if (parent === existing) {
      return null;
    }
    existing = parent;
  }
  let realExisting: string;
  try {
    realExisting = fs.realpathSync(existing);
  } catch {
    return null;
  }
  const real = path.join(realExisting, path.relative(existing, resolved));
  for (const root of roots) {
    let realRoot: string;
    try {
      // A root that does not exist yet (e.g. the overlay dir before its first write)
      // still counts: compare against its resolved path rather than rejecting.
      realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
    } catch {
      continue;
    }
    if (real === realRoot || real.startsWith(realRoot + path.sep)) {
      return real;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Direct SQLite fallback for anatomy queries — used when the gateway's
// __anatomyDb global bridge isn't available yet (before first LLM call).
// ---------------------------------------------------------------------------
let directDb: any = null;

/** Decompress a column that may be zlib BLOB (new) or plain-text JSON (legacy). */
function decompressJson(val: Buffer | string | null) {
  if (val == null) {
    return undefined;
  }
  try {
    if (Buffer.isBuffer(val)) {
      return JSON.parse(inflateSync(val).toString("utf-8"));
    }
    return JSON.parse(val);
  } catch {
    return undefined;
  }
}

function parseRow(row: any) {
  return {
    turn: row.turn,
    roundNumber: row.round_number ?? undefined,
    compactionCycle: row.compaction_cycle ?? 0,
    timestamp: new Date(row.timestamp_ms).toISOString(),
    timestampMs: row.timestamp_ms,
    model: row.model ?? "",
    provider: row.provider ?? "",
    sessionKey: row.session_key || undefined,
    topics: decompressJson(row.topics) ?? [],
    topicTransition: decompressJson(row.topic_transition),
    contextSent: decompressJson(row.context_sent) ?? { totalTokens: 0 },
    contextWindow: decompressJson(row.context_window) ?? { maxTokens: 0, usedTokens: 0 },
    authProfileId: row.auth_profile_id ?? undefined,
    responseTokens: row.response_tokens ?? undefined,
    memoriesInjected: decompressJson(row.memories_injected) ?? { autoRecall: [], searched: [] },
    runId: row.run_id ?? undefined,
    durationMs: row.duration_ms ?? undefined,
    effort: row.effort ?? undefined,
    stopReason: row.stop_reason ?? undefined,
    toolsTriggered: decompressJson(row.tools_triggered),
    responseThinkingTokens: row.response_thinking_tokens ?? undefined,
    responseTextTokens: row.response_text_tokens ?? undefined,
    responseToolCallTokens: row.response_tool_call_tokens ?? undefined,
    cacheReadTokens: row.cache_read_tokens ?? undefined,
    cacheCreationTokens: row.cache_creation_tokens ?? undefined,
    responseContent: decompressJson(row.response_content) ?? undefined,
  };
}

/** The fields of an anatomy row the EEG backfill reads; its prompt text is cut where the EEG cuts it. */
function eegFields(ev: any): Record<string, unknown> {
  const um = typeof ev?.userMessage === "string" ? ev.userMessage : undefined;
  const total = ev?.contextSent?.totalTokens;
  return {
    turn: ev?.turn,
    timestamp: ev?.timestamp,
    timestampMs: ev?.timestampMs,
    model: ev?.model,
    provider: ev?.provider,
    sessionKey: ev?.sessionKey,
    runId: ev?.runId,
    durationMs: ev?.durationMs,
    effort: ev?.effort,
    // FORK 2026-11-13: the turn's own token counts. Without them a reloaded EEG drew every turn from the
    // gateway's prompt estimate alone, so a five-minute build and a two-line status had the same length.
    responseTokens: ev?.responseTokens,
    cacheReadTokens: ev?.cacheReadTokens,
    cacheCreationTokens: ev?.cacheCreationTokens,
    ...(typeof total === "number" ? { contextSent: { totalTokens: total } } : {}),
    ...(um !== undefined ? { userMessage: um.length > 300 ? um.slice(0, 300) : um } : {}),
  };
}

function getAnatomyDb() {
  // Prefer the gateway's bridge (shares DB handle + prepared statements)
  const bridge = (globalThis as any).__anatomyDb;
  if (bridge) {
    return bridge;
  }

  // Fallback: open DB directly via better-sqlite3 (already in the process)
  if (!directDb) {
    try {
      const Database = require("better-sqlite3");
      const dbPath = path.join(
        process.env.HOME ?? "/tmp",
        ".openclaw",
        "data",
        "anatomy-timeline.db",
      );
      if (!fs.existsSync(dbPath)) {
        return null;
      }
      const db = new Database(dbPath, { readonly: true });
      db.pragma("journal_mode = WAL");
      directDb = {
        queryRecentEvents(hours: number, limit = 500) {
          const cutoff = Date.now() - hours * 3600000;
          return db
            .prepare(
              `SELECT * FROM (
                SELECT * FROM anatomy_events WHERE timestamp_ms > ?
                ORDER BY timestamp_ms DESC LIMIT ?
              ) ORDER BY timestamp_ms ASC`,
            )
            .all(cutoff, limit)
            .map(parseRow);
        },
        querySessionEvents(key: string, limit: number) {
          return db
            .prepare(
              "SELECT * FROM anatomy_events WHERE session_key = ? ORDER BY timestamp_ms DESC LIMIT ?",
            )
            .all(key, limit)
            .map(parseRow);
        },
        // FORK 2026-07-16 (EEG fan-out visibility): viewed session + its subagent
        // family (flat `<root>:subagent:%` keys). Mirrors context-anatomy-db.ts.
        querySessionTree(key: string, limit: number) {
          const root =
            key && !key.includes(":subagent:") && key.startsWith("agent:")
              ? key.split(":").slice(0, 2).join(":")
              : null;
          if (!root || !root.includes(":")) {
            return this.querySessionEvents(key, limit);
          }
          // FORK 2026-10-05 — as context-anatomy-db.ts querySessionTree: the session's own rows
          // under their own limit; subagent rows only inside the span they cover (+1 h), never
          // without own rows (one shared LIMIT let other tabs' fan-outs push a tab's turns out).
          const own = db
            .prepare(
              "SELECT * FROM anatomy_events WHERE session_key = ? ORDER BY timestamp_ms DESC, id DESC LIMIT ?",
            )
            .all(key, limit) as any[];
          if (own.length === 0) {
            return [];
          }
          const from = Math.min(...own.map((r) => r.timestamp_ms));
          const to = Math.max(...own.map((r) => r.timestamp_ms)) + 60 * 60 * 1000;
          const subs = db
            .prepare(
              // FORK 2026-12-21: as context-anatomy-db.ts querySessionTree, a key range that seeks idx_session_key.
              `SELECT * FROM anatomy_events
               WHERE session_key >= ? AND session_key < ? AND +timestamp_ms BETWEEN ? AND ?
               ORDER BY timestamp_ms DESC, id DESC LIMIT ?`,
            )
            .all(`${root}:subagent:`, `${root}:subagent;`, from, to, limit) as any[];
          return [...own, ...subs]
            .toSorted((a, b) => a.timestamp_ms - b.timestamp_ms || a.id - b.id)
            .map(parseRow);
        },
        queryEventsBefore(beforeMs: number, limit: number) {
          return db
            .prepare(
              `SELECT * FROM (
                SELECT * FROM anatomy_events WHERE timestamp_ms < ?
                ORDER BY timestamp_ms DESC LIMIT ?
              ) ORDER BY timestamp_ms ASC`,
            )
            .all(beforeMs, limit)
            .map(parseRow);
        },
      };
    } catch {
      return null;
    }
  }
  return directDb;
}

// tinker-ui/dist is at the repo root. Resolve from this plugin file whether we
// load as source (`extensions/tinkerclaw-tinker`) or compiled
// (`dist/extensions/...` / `dist-runtime/extensions/...`). Walk up until we
// find a sibling `tinker-ui/dist/index.html` so a deploy layout never 503s.
// The plugin can also run from a copy under ~/.openclaw/plugin-runtime-deps/,
// where no tinker-ui sits above it; then walk up from the started entry script
// (openclaw.mjs / dist/index.js), which lives in the install root.
function resolveTinkerDist(): string {
  const starts = [__dirname];
  if (process.argv[1]) starts.push(path.dirname(path.resolve(process.argv[1])));
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 8; i++) {
      const candidate = path.resolve(dir, "tinker-ui/dist");
      if (fs.existsSync(path.join(candidate, "index.html"))) {
        return candidate;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  // Fallback: historical relative path from extensions/tinkerclaw-tinker
  return path.resolve(__dirname, "../../tinker-ui/dist");
}
const TINKER_DIST = resolveTinkerDist();

const CONTENT_TYPES: Record<string, string> = {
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

function contentType(filePath: string): string {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/** The parts of the look (tinker-ui/src/look-parts.ts), each on or off; the same in `look.parts` and in a preset. */
const LOOK_PARTS_SCHEMA = {
  type: "object" as const,
  additionalProperties: false,
  properties: {
    quietTabs: { type: "boolean" as const },
    noAreaBar: { type: "boolean" as const },
    newTabNoName: { type: "boolean" as const },
    projectTabs: { type: "boolean" as const },
    topRight: { type: "boolean" as const },
    noTimeline: { type: "boolean" as const },
    barPages: { type: "boolean" as const },
    projectEdit: { type: "boolean" as const },
    assistantsPop: { type: "boolean" as const },
    controlInSettings: { type: "boolean" as const },
    quietRight: { type: "boolean" as const },
    modelTable: { type: "boolean" as const },
    modelList: { type: "boolean" as const },
    activityLine: { type: "boolean" as const },
    pdfViewer: { type: "boolean" as const },
    noTicketRail: { type: "boolean" as const },
    paperclip: { type: "boolean" as const },
    hourGreeting: { type: "boolean" as const },
    lineIcons: { type: "boolean" as const },
  },
};

const plugin = {
  id: "tinkerclaw-tinker",
  name: "Tinker Command Center",
  description: "Operator command center with context/response treemaps and chat",
  configSchema: {
    type: "object" as const,
    additionalProperties: false,
    // The same as openclaw.plugin.json, which carries the descriptions.
    properties: {
      look: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          enabled: { type: "boolean" as const, default: true },
          theme: {
            type: "string" as const,
            enum: ["original", "linen", "sage", "mist", "night", "ink"],
            default: "original",
          },
          bigText: { type: "boolean" as const, default: false },
          layout: { type: "string" as const, enum: ["full", "simple"], default: "full" },
          openAtLatest: { type: "boolean" as const },
          modelColors: { type: "string" as const, enum: ["brand", "price"], default: "brand" },
          foldSteps: { type: "boolean" as const, default: false },
          yesNo: { type: "boolean" as const, default: false },
          lang: { type: "string" as const, enum: ["en", "es"] },
          emblem: { type: "string" as const, enum: ["none", "eclipse"], default: "none" },
          parts: LOOK_PARTS_SCHEMA,
          presets: {
            type: "array" as const,
            maxItems: 6,
            items: {
              type: "object" as const,
              additionalProperties: false,
              required: ["id", "label", "choices"],
              properties: {
                id: { type: "string" as const, pattern: "^[A-Za-z0-9_-]{1,40}$" },
                label: { type: "string" as const, minLength: 1, maxLength: 40 },
                choices: {
                  type: "object" as const,
                  additionalProperties: false,
                  properties: {
                    theme: {
                      type: "string" as const,
                      enum: ["original", "linen", "sage", "mist", "night", "ink", "violet"],
                    },
                    bigText: { type: "boolean" as const },
                    simple: { type: "boolean" as const },
                    foldSteps: { type: "boolean" as const },
                    yesNo: { type: "boolean" as const },
                    detail: { type: "string" as const, enum: ["full", "projects"] },
                    emblem: { type: "string" as const, enum: ["none", "eclipse"] },
                    openAtLatest: { type: "boolean" as const },
                    modelColors: { type: "string" as const, enum: ["brand", "price"] },
                    lang: { type: "string" as const, enum: ["en", "es"] },
                    parts: LOOK_PARTS_SCHEMA,
                  },
                },
              },
            },
          },
          // Lane E (2026-12-22): a name → a built-in line drawing (tinker-ui/src/look-part-line-icons.ts).
          icons: {
            type: "object" as const,
            maxProperties: 200,
            propertyNames: { maxLength: 80 },
            additionalProperties: { type: "string" as const, maxLength: 24 },
          },
          assistants: {
            type: "array" as const,
            maxItems: 20,
            items: {
              type: "object" as const,
              additionalProperties: false,
              required: ["items"],
              properties: {
                group: { type: "string" as const, maxLength: 60 },
                items: {
                  type: "array" as const,
                  maxItems: 50,
                  items: {
                    type: "object" as const,
                    additionalProperties: false,
                    required: ["name"],
                    properties: {
                      name: { type: "string" as const, minLength: 1, maxLength: 40 },
                      job: { type: "string" as const, maxLength: 80 },
                    },
                  },
                },
              },
            },
          },
          welcome: {
            type: "object" as const,
            additionalProperties: false,
            properties: {
              greeting: { type: "string" as const, maxLength: 80 },
              shortcuts: {
                type: "array" as const,
                maxItems: 6,
                items: { type: "string" as const, maxLength: 40 },
              },
            },
          },
        },
      },
      titleLanguage: { type: "string" as const, enum: ["model", "messages"], default: "model" },
      csp: { type: "string" as const, enum: ["report", "enforce"], default: "report" },
      voice: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          engine: { type: "string" as const, enum: ["gateway", "browser"], default: "gateway" },
          gender: { type: "string" as const, enum: ["female", "male"], default: "female" },
          lang: { type: "string" as const },
        },
      },
      projects: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          enabled: { type: "boolean" as const, default: false },
          dir: { type: "string" as const, default: "memory/projects", maxLength: 200 },
          instructionsHeading: {
            type: "string" as const,
            default: "Fixed instructions",
            maxLength: 80,
          },
          openPhrase: { type: "string" as const, default: "Project {name}: ", maxLength: 200 },
          items: {
            type: "array" as const,
            maxItems: 200,
            items: {
              type: "object" as const,
              additionalProperties: false,
              required: ["name"],
              properties: {
                name: { type: "string" as const, minLength: 1, maxLength: 80 },
                icon: { type: "string" as const, maxLength: 20 },
                instructionsFile: { type: "string" as const, maxLength: 300 },
              },
            },
          },
          longChatMessages: { type: "integer" as const, default: 30, minimum: 0 },
          files: {
            type: "object" as const,
            additionalProperties: false,
            required: ["url"],
            properties: {
              label: { type: "string" as const, maxLength: 80 },
              url: { type: "string" as const, minLength: 1, maxLength: 2000 },
              icon: { type: "string" as const, maxLength: 20 },
            },
          },
        },
      },
    },
  },

  register(api: OpenClawPluginApi) {
    // Read gateway auth token from config (same one used by control-ui and WebSocket)
    const authToken = resolveHouseToken(
      (api.config as any).gateway?.auth?.token,
      process.env.OPENCLAW_GATEWAY_TOKEN,
    );

    // If dangerouslyDisableDeviceAuth is enabled, serve Tinker without gateway auth
    // (same security posture as the Control UI — safe for loopback-only setups)
    const disableAuth =
      (api.config as any).gateway?.controlUi?.dangerouslyDisableDeviceAuth === true;

    // FORK 2026-07-30: re-read index.html when mtime changes. The previous
    // forever-cache kept pointing at a deleted vite asset hash after
    // `npm run build`, so the user saw no UI changes (or a blank shell) until a
    // full gateway restart. Hashed assets still get long-cache; only the HTML
    // entry is mtime-busted.
    let indexHtmlCache: { raw: string; mtimeMs: number } | null = null;

    // FORK 2026-09-10 hivemind door: the token is never GIFTED. Both callers reach this only
    // after hasHouseToken(req) passed, so writing the presented token back into the page tells
    // the requester nothing it did not already send — and it lets a new tab, carrying just the
    // HttpOnly login cookie, open the WebSocket without a second trip through the door.
    // FORK 2026-12-23: the page's policy goes on `res` here, with the nonce that only this copy of the page carries.
    function getIndexHtml(presentedToken: string, res: ServerResponse): string {
      const indexPath = path.join(TINKER_DIST, "index.html");
      const mtimeMs = fs.statSync(indexPath).mtimeMs;
      if (!indexHtmlCache || indexHtmlCache.mtimeMs !== mtimeMs) {
        indexHtmlCache = { raw: fs.readFileSync(indexPath, "utf-8"), mtimeMs };
      }
      const raw = indexHtmlCache.raw;
      if (raw.includes("__TINKER_CONFIG")) return raw;
      const config = JSON.stringify({
        ...(presentedToken ? { token: presentedToken } : {}),
        // The live config: a change under `ui` does not restart the plugins.
        ...pageSettings(api.pluginConfig, api.runtime?.config.current() ?? api.config),
      }).replace(/</g, "\\u003c");
      const nonce = applyPageCsp(res, (api.pluginConfig as { csp?: unknown } | undefined)?.csp);
      return raw.replace(
        "</head>",
        `<script nonce="${nonce}">window.__TINKER_CONFIG=${config}</script>\n</head>`,
      );
    }

    function presentedToken(req: IncomingMessage): string | null {
      const h = req.headers;
      const auth = typeof h.authorization === "string" ? h.authorization : undefined;
      const cookie = typeof h.cookie === "string" ? h.cookie : undefined;
      return resolvePresentedGatewayToken({ cookieHeader: cookie, authorization: auth });
    }

    function hasHouseToken(req: IncomingMessage): boolean {
      const presented = presentedToken(req);
      return Boolean(presented && authToken && timingSafeEqualString(presented, authToken));
    }

    function readSeatHeader(req: IncomingMessage): string | null {
      const raw = req.headers[TINKER_SEAT_HEADER];
      const v = Array.isArray(raw) ? raw[0] : raw;
      return sanitizeSeatId(v ?? "");
    }

    // FORK 2026-12-04: a project file that cannot be used is told once, not on every look at the list.
    const projectsWarned = new Set<string>();
    const warnProjects = (message: string) => {
      if (!projectsWarned.has(message)) {
        projectsWarned.add(message);
        api.logger.warn(message);
      }
    };

    const handleCspReport = createCspReportHandler((line) => api.logger.info(line));

    async function readJsonBody(req: IncomingMessage, max = 64 * 1024): Promise<unknown> {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const buf = chunk as Buffer;
        size += buf.length;
        if (size > max) throw new Error("too large");
        chunks.push(buf);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return {};
      return JSON.parse(raw);
    }

    function sendLogin(res: ServerResponse, error?: string) {
      res.statusCode = error ? 401 : 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(renderTinkerLoginPage({ error }));
    }

    // FORK 2026-09-09 (the user: :18789/tinker/ returned 401 even with ?token=).
    // Plugin routes with auth:"gateway" are gated BEFORE this handler by
    // authorizeGatewayHttpRequestOrReply, which only reads Authorization: Bearer
    // — never ?token=. A browser navigating to /tinker/ sends neither, so the
    // page 401s before getIndexHtml() can inject __TINKER_CONFIG. Control UI on
    // `/` does not have that gate, which is why it loads. When the operator has
    // already set dangerouslyDisableDeviceAuth (loopback-only), register as
    // auth:"plugin" so the HTML/assets load; the injected token still authenticates
    // the WebSocket hello and the client's own Bearer fetches.
    // Written here now; the running gateway loads dist/ until a dist-swap.
    api.registerHttpRoute({
      path: PREFIX,
      auth: disableAuth ? "plugin" : "gateway",
      match: "prefix",
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
        let pathname = url.pathname;
        // FORK 2026-12-23: every answer here carries what is safe to enforce; the page itself gets more (getIndexHtml).
        res.setHeader("Content-Security-Policy", BASE_CSP);

        // FORK 2026-09-10 hivemind door. Login is public even when the rest of
        // /tinker is auth:"plugin" because dangerouslyDisableDeviceAuth is on.
        if (pathname === `${PREFIX}/login` || pathname === `${PREFIX}/login/`) {
          if (req.method === "GET") {
            sendLogin(res);
            return true;
          }
          if (req.method === "POST") {
            const ctype = String(req.headers["content-type"] ?? "");
            let token = "";
            let name = "";
            if (ctype.includes("application/json")) {
              try {
                const body = (await readJsonBody(req)) as { token?: unknown; name?: unknown };
                token = typeof body.token === "string" ? body.token : "";
                name = typeof body.name === "string" ? body.name : "";
              } catch {
                sendLogin(res, "Could not read the token.");
                return true;
              }
            } else {
              const chunks: Buffer[] = [];
              for await (const chunk of req) chunks.push(chunk as Buffer);
              const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
              token = params.get("token") ?? "";
              name = params.get("name") ?? "";
            }
            if (!authToken || !timingSafeEqualString(token, authToken)) {
              sendLogin(res, "That token does not open this house.");
              return true;
            }
            // The seat is the name typed at the door (see operatorIdFromName), recorded in
            // ~/.openclaw/data/seats/operators.json so /api/seat can paint "AGENT (Name)".
            const seat = upsertOperator(loadOperators(), name);
            if (!seat) {
              sendLogin(res, "Tell the house who you are (a name, up to 40 characters).");
              return true;
            }
            saveOperators(seat.records);
            const secure = req.headers["x-forwarded-proto"] === "https";
            res.statusCode = 303;
            res.setHeader("Set-Cookie", [
              gatewayCookie(token, secure),
              seatCookie(seat.record.deviceId, secure),
            ]);
            res.setHeader("Location", `${PREFIX}/`);
            res.end();
            return true;
          }
          res.statusCode = 405;
          res.end("Method not allowed");
          return true;
        }

        // FORK 2026-12-02: one gate for every /tinker/api/* address, the ones below and any added
        // later. With dangerouslyDisableDeviceAuth the gateway asks for nothing on this prefix, and
        // six of these addresses did not ask either: recorded prompts, the mute switch and the file
        // readers and writer answered anyone who reached the port. The page presents the login
        // cookie or the token; tinker-prod-ui, the hive door and Vite add the token to what they
        // forward. No address here sends a CORS header: the page is same-origin with all of them.
        if (pathname.startsWith(`${PREFIX}/api/`) && !hasHouseToken(req)) {
          res.statusCode = 401;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "unauthorized" }));
          return true;
        }

        if (pathname === CSP_REPORT_PATH) {
          await handleCspReport(req, res);
          return true;
        }

        if (pathname === `${PREFIX}/api/seat` && req.method === "GET") {
          const seatId =
            readSeatHeader(req) ??
            sanitizeSeatId(
              parseCookieHeader(
                typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
                TINKER_SEAT_COOKIE,
              ) ?? "",
            );
          const ops = loadOperators();
          const rec = lookupOperator(ops, seatId);
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              seatId,
              operatorId: rec?.operatorId ?? null,
              displayName: rec?.displayName ?? null,
            }),
          );
          return true;
        }

        if (pathname === `${PREFIX}/api/projects`) {
          await handleProjects(req, res, {
            config: (api.pluginConfig as { projects?: ProjectsConfig } | undefined)?.projects,
            workspaceDir: () => {
              const cfg = api.runtime.config.current() as typeof api.config;
              return api.runtime.agent.resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg));
            },
            name: url.searchParams.get("name"),
            readBody: readJsonBody,
            warn: warnProjects,
          });
          return true;
        }

        if (pathname === `${PREFIX}/api/ui-state`) {
          const seatId = readSeatHeader(req);
          // FORK 2026-09-10 — a seat-less request lands on the OWNER DESK (the single-operator
          // file) unless TINKER_REQUIRE_SEAT=1 (hive mode). Same rule as scripts/tinker-prod-ui.mjs
          // and the Vite middleware; an unconditional 400 froze the laptop's desk on 2026-09-10.
          if (!seatId && process.env.TINKER_REQUIRE_SEAT === "1") {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "X-Tinker-Seat required" }));
            return true;
          }
          const file = uiStatePath(seatId);
          if (req.method === "GET") {
            try {
              const raw = fs.readFileSync(file, "utf8");
              res.statusCode = 200;
              res.setHeader("Content-Type", "application/json");
              res.setHeader("Cache-Control", "no-store");
              res.end(raw);
            } catch (err: any) {
              if (err?.code === "ENOENT") {
                res.statusCode = 200;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ collapsed: {}, flags: {}, choices: {} }));
                return true;
              }
              res.statusCode = 200;
              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify({ collapsed: {}, flags: {}, choices: {}, degraded: true }));
            }
            return true;
          }
          if (req.method === "POST") {
            try {
              const body = await readJsonBody(req, 256 * 1024);
              // FORK 2026-12-19 (Zen: closed tabs flashed back in the tab strip) — this handler wrote the body as it
              // came, so the desk file of a hosted install (no tinker-prod-ui) lost its `tabs` key whenever a page
              // posted without them, kept only the last page's tombstones, and took an older area book over a newer
              // one. The same write rules as tinker-prod-ui now apply (scripts/lib/ui-state-merge.mjs).
              const postError = uiStatePostError(body);
              if (postError) {
                res.statusCode = 400;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ error: postError }));
                return true;
              }
              let stored: Record<string, unknown> = {};
              try {
                const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
                if (isPlainObject(parsed)) stored = parsed;
              } catch (err: any) {
                // Absent or not JSON: start from nothing, as tinker-prod-ui does. Unreadable: never overwrite it.
                if (err?.code && err.code !== "ENOENT") {
                  res.statusCode = 500;
                  res.setHeader("Content-Type", "application/json");
                  res.end(
                    JSON.stringify({
                      error: `Refusing to overwrite unreadable store: ${err.message}`,
                    }),
                  );
                  return true;
                }
              }
              const { snapshot, keptBook, keptChats } = mergeUiStatePost(
                sanitizeUiState(stored),
                body as Record<string, unknown>,
              );
              if (keptBook) {
                console.info(
                  `[ui-state] area book: kept ${keptBook.fields.join(", ")} that build=${String(req.headers["x-tinker-build"] ?? "?")} does not write`,
                );
              }
              if (keptChats) {
                console.info(
                  `[ui-state] area book: kept ${keptChats.keys.length} chat area(s) build=${String(req.headers["x-tinker-build"] ?? "?")} did not know: ${keptChats.keys.join(" ")}`,
                );
              }
              fs.mkdirSync(path.dirname(file), { recursive: true });
              const tmp = `${file}.${process.pid}.tmp`;
              fs.writeFileSync(tmp, JSON.stringify(snapshot));
              fs.renameSync(tmp, file);
              res.statusCode = 200;
              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify({ ok: true }));
            } catch (err: any) {
              res.statusCode = 400;
              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify({ error: err?.message ?? "write failed" }));
            }
            return true;
          }
          res.statusCode = 405;
          res.end("Method not allowed");
          return true;
        }

        // --- Jarvis Voice Mute API ---
        const MUTE_FILE = path.join(
          process.env.HOME ?? "/home/user",
          ".openclaw/data/jarvis-muted.json",
        );
        if (pathname === `${PREFIX}/api/jarvis-mute`) {
          const jsonHeaders = { "Content-Type": "application/json" };
          if (req.method === "GET") {
            let muted = false;
            try {
              muted = JSON.parse(fs.readFileSync(MUTE_FILE, "utf-8")).muted === true;
            } catch {
              fs.mkdirSync(path.dirname(MUTE_FILE), { recursive: true });
              fs.writeFileSync(MUTE_FILE, JSON.stringify({ muted: false }));
            }
            res.writeHead(200, jsonHeaders);
            res.end(JSON.stringify({ muted }));
            return true;
          }
          if (req.method === "POST") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
              chunks.push(chunk as Buffer);
            }
            const body = JSON.parse(Buffer.concat(chunks).toString());
            const muted = body.muted === true;
            fs.mkdirSync(path.dirname(MUTE_FILE), { recursive: true });
            fs.writeFileSync(MUTE_FILE, JSON.stringify({ muted }));
            res.writeHead(200, jsonHeaders);
            res.end(JSON.stringify({ muted }));
            return true;
          }
        }

        // --- The living butler (FORK 2026-12-22) ---
        // The page's ⚙ switch `{ on }` (default on), the script the background job prepared
        // (scripts/butler-mind.mjs writes script.json), and per area when the owner last saw one played.
        if (pathname === `${PREFIX}/api/butler`) {
          const dir = path.join(process.env.HOME ?? "/home/user", ".openclaw/data/butler-mind");
          const readJson = (f: string): any => {
            try {
              return JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
            } catch {
              return null;
            }
          };
          const writeJson = (f: string, value: unknown) => {
            fs.mkdirSync(dir, { recursive: true });
            const tmp = path.join(dir, `.${f}.${process.pid}`);
            fs.writeFileSync(tmp, JSON.stringify(value));
            fs.renameSync(tmp, path.join(dir, f));
          };
          const jsonHeaders = { "Content-Type": "application/json", "Cache-Control": "no-store" };
          if (req.method === "GET") {
            const sw = readJson("switch.json");
            const on = sw?.on !== false;
            // The figure's looks (2026-12-22) ride with the switch, so the phone and the computer show one figure.
            const looks = sw?.looks && typeof sw.looks === "object" ? sw.looks : {};
            res.writeHead(200, jsonHeaders);
            res.end(JSON.stringify({ on, looks, script: on ? readJson("script.json") : null }));
            return true;
          }
          if (req.method === "POST") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
              chunks.push(chunk as Buffer);
            }
            let body: { on?: unknown; seen?: unknown; looks?: unknown } = {};
            try {
              body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
            } catch {
              res.writeHead(400, jsonHeaders);
              res.end(JSON.stringify({ error: "bad json" }));
              return true;
            }
            if (typeof body.on === "boolean") {
              writeJson("switch.json", { ...readJson("switch.json"), on: body.on, at: Date.now() });
            }
            // Only the changes from today's look are sent; the page checks each field again when it reads them.
            if (body.looks && typeof body.looks === "object" && !Array.isArray(body.looks)) {
              const looks = Object.fromEntries(
                Object.entries(body.looks as Record<string, unknown>)
                  .filter(
                    ([k, v]) =>
                      /^[a-zA-Z]{1,20}$/.test(k) &&
                      (typeof v === "boolean" ||
                        (typeof v === "number" && Number.isFinite(v)) ||
                        (typeof v === "string" && v.length <= 40)),
                  )
                  .slice(0, 16),
              );
              writeJson("switch.json", { ...readJson("switch.json"), looks, at: Date.now() });
            }
            if (typeof body.seen === "string" && /^[a-z0-9-]{1,40}$/.test(body.seen)) {
              const seen = readJson("seen.json") ?? {};
              // Seen up to the played script's own time (never later than now): changes made after it stay news.
              const made = (body as { made?: unknown }).made;
              const at =
                typeof made === "number" && made > 0 && made <= Date.now() ? made : Date.now();
              seen.areas = { ...(seen.areas ?? {}), [body.seen]: at };
              writeJson("seen.json", seen);
            }
            res.writeHead(200, jsonHeaders);
            res.end(JSON.stringify({ on: readJson("switch.json")?.on !== false }));
            return true;
          }
        }

        // --- Jarvis voice for a remote page (FORK 2026-10-15) ---
        // When the gateway runs on another machine (the Pi), its speaker is not where the owner is.
        // `jarvis` drops every spoken line into ~/.openclaw/data/jarvis-voice/<epoch-ms>.wav;
        // a page opened from elsewhere polls `latest` and plays new lines.
        if (pathname.startsWith(`${PREFIX}/api/jarvis-voice/`)) {
          const voiceDir = path.join(
            process.env.HOME ?? "/home/user",
            ".openclaw/data/jarvis-voice",
          );
          const sub = pathname.slice(`${PREFIX}/api/jarvis-voice/`.length);
          // FORK 2026-10-23: the phone page went off screen with these chats waiting for an answer.
          // One marker per chat in phone-away/; `jarvis` consumes it and calls jarvis-call --buzz.
          if (sub === "away" && req.method === "POST") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
              chunks.push(chunk as Buffer);
            }
            let body: { chats?: unknown; away?: unknown; beat?: unknown } = {};
            try {
              body = JSON.parse(Buffer.concat(chunks).toString());
            } catch {
              body = {};
            }
            const awayDir = path.join(voiceDir, "phone-away");
            fs.mkdirSync(awayDir, { recursive: true });
            const chats = Array.isArray(body.chats) ? body.chats : [];
            for (const chat of chats) {
              if (typeof chat !== "string" || !/^[\w.-]{1,120}$/.test(chat)) continue;
              const marker = path.join(awayDir, chat);
              // v2 (2026-10-23 21:10): written at send, refreshed by the page's 3 s heartbeat while
              // it is on screen; `jarvis` calls the phone when the refresh has gone quiet.
              if (body.beat === true) {
                if (fs.existsSync(marker) && fs.statSync(marker).size > 0) {
                  fs.writeFileSync(marker, String(Date.now()));
                }
              } else if (body.away === true) fs.writeFileSync(marker, String(Date.now()));
              else fs.rmSync(marker, { force: true });
            }
            if (body.beat !== true) {
              fs.appendFileSync(
                path.join(voiceDir, "phone-away.log"),
                `${new Date().toISOString()}\t${body.away === true ? "away" : "clear"}\t${chats.join(",")}\n`,
              );
            }
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ ok: true }));
            return true;
          }
          // FORK 2026-11-21 (speak only on the focused tab that had the answer): the page holds
          // each line until its chat tab is on screen. `recent` = the newest lines with their chat;
          // `heard` = a page spoke one, so the other devices drop it. lines.jsonl is written by `jarvis`.
          const heardFile = path.join(voiceDir, "heard.txt");
          if (sub === "heard" && req.method === "POST") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
              chunks.push(chunk as Buffer);
            }
            let ids: unknown = [];
            try {
              ids = JSON.parse(Buffer.concat(chunks).toString()).ids;
            } catch {
              ids = [];
            }
            const ok = (Array.isArray(ids) ? ids : []).filter(
              (id): id is string => typeof id === "string" && /^\d+\.wav$/.test(id),
            );
            let kept: string[] = [];
            try {
              kept = fs.readFileSync(heardFile, "utf8").split("\n").filter(Boolean);
            } catch {
              kept = [];
            }
            // 2026-12-01: the mark is a claim. `already` = ids another device marked first, so two
            // devices that both speak while he is away never say the same line.
            const before = new Set(kept);
            const already = ok.filter((id) => before.has(id));
            fs.writeFileSync(
              heardFile,
              [...kept, ...ok.filter((id) => !before.has(id))].slice(-100).join("\n") + "\n",
            );
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ ok: true, already }));
            return true;
          }
          if (sub === "recent") {
            let heard = new Set<string>();
            try {
              heard = new Set(fs.readFileSync(heardFile, "utf8").split("\n").filter(Boolean));
            } catch {
              heard = new Set();
            }
            const lines: {
              id: string;
              session: string;
              text: string;
              caption?: string;
              heard: boolean;
            }[] = [];
            try {
              for (const raw of fs
                .readFileSync(path.join(voiceDir, "lines.jsonl"), "utf8")
                .split("\n")) {
                if (!raw.trim()) continue;
                try {
                  const l = JSON.parse(raw) as {
                    id?: unknown;
                    session?: unknown;
                    text?: unknown;
                    said?: unknown;
                  };
                  if (typeof l.id !== "string" || !/^\d+\.wav$/.test(l.id)) continue;
                  if (!fs.existsSync(path.join(voiceDir, l.id))) continue;
                  lines.push({
                    id: l.id,
                    session: typeof l.session === "string" ? l.session : "",
                    text: typeof l.text === "string" ? l.text : "",
                    ...(typeof l.said === "string" && !l.text ? { caption: l.said } : {}),
                    heard: heard.has(l.id),
                  });
                } catch {
                  // a torn line from a write in progress
                }
              }
            } catch {
              // no line spoken yet
            }
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ lines }));
            return true;
          }
          if (sub === "latest") {
            let latest: string | null = null;
            try {
              latest =
                fs
                  .readdirSync(voiceDir)
                  .filter((f) => /^\d+\.wav$/.test(f))
                  .sort((x, y) => Number.parseInt(y, 10) - Number.parseInt(x, 10))[0] ?? null;
            } catch {
              latest = null;
            }
            // 2026-10-22: the line's text too (latest.txt = "<id>\t<text>"), so the phone app can
            // say it in its own voice (GBD). Only when it belongs to this wav.
            let text: string | null = null;
            try {
              const [id, ...rest] = fs
                .readFileSync(path.join(voiceDir, "latest.txt"), "utf8")
                .split("\t");
              if (id === latest) text = rest.join("\t");
            } catch {
              text = null;
            }
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ latest, text }));
            return true;
          }
          if (/^\d+\.wav$/.test(sub)) {
            try {
              const buf = fs.readFileSync(path.join(voiceDir, sub));
              res.writeHead(200, { "Content-Type": "audio/wav", "Cache-Control": "no-store" });
              res.end(buf);
            } catch {
              res.statusCode = 404;
              res.end("not found");
            }
            return true;
          }
          res.statusCode = 404;
          res.end("not found");
          return true;
        }

        // --- Context Anatomy API (proxied through /tinker/api/context-anatomy/) ---
        if (pathname.startsWith(`${PREFIX}/api/context-anatomy/`)) {
          const anatomyDb = getAnatomyDb();
          const jsonHeaders = { "Content-Type": "application/json" };
          if (!anatomyDb) {
            res.writeHead(200, jsonHeaders);
            res.end(JSON.stringify({ count: 0, events: [] }));
            return true;
          }
          try {
            const subPath = pathname.slice(`${PREFIX}/api/context-anatomy/`.length);
            api.logger.info(`context-anatomy request: subPath="${subPath}" query="${url.search}"`);
            // /tinker/api/context-anatomy/before?ts=<timestampMs>&limit=50
            if (subPath === "before") {
              const tsParam = url.searchParams.get("ts");
              const beforeMs = parseInt(tsParam ?? "0", 10);
              if (!beforeMs) {
                res.writeHead(400, jsonHeaders);
                res.end(JSON.stringify({ error: "ts parameter required" }));
                return true;
              }
              const limitParam = url.searchParams.get("limit");
              const limit = limitParam
                ? Math.min(Math.max(1, parseInt(limitParam, 10) || 50), 500)
                : 50;
              const events = anatomyDb.queryEventsBefore
                ? anatomyDb.queryEventsBefore(beforeMs, limit)
                : [];
              res.writeHead(200, jsonHeaders);
              res.end(JSON.stringify({ count: events.length, events }));
              return true;
            }
            // /tinker/api/context-anatomy/recent?hours=24
            if (subPath === "recent") {
              const hoursParam = url.searchParams.get("hours");
              const hours = Math.min(Math.max(parseInt(hoursParam ?? "48", 10) || 48, 1), 8760);
              const limitParam = url.searchParams.get("limit");
              const limit = limitParam
                ? Math.min(Math.max(1, parseInt(limitParam, 10) || 500), 2000)
                : 500;
              const events = anatomyDb.queryRecentEvents(hours, limit);
              res.writeHead(200, jsonHeaders);
              res.end(JSON.stringify({ count: events.length, events }));
              return true;
            }
            // /tinker/api/context-anatomy/:sessionKey[/latest]
            const isLatest = subPath.endsWith("/latest");
            const sessionKey = decodeURIComponent(isLatest ? subPath.slice(0, -7) : subPath);
            const limitParam = url.searchParams.get("limit");
            // FORK 2026-10-05 — a tree read (the EEG's whole history: one row per turn, Main had
            // 1,391) may ask up to 5000 of the session's own rows; every other read stays at 500.
            const wantTree = url.searchParams.get("tree") === "1";
            const limit = Math.min(
              Math.max(parseInt(limitParam ?? "50", 10) || 50, 1),
              wantTree ? 5000 : 500,
            );
            if (isLatest) {
              const events = anatomyDb.querySessionEvents(sessionKey, 1);
              res.writeHead(events.length > 0 ? 200 : 404, jsonHeaders);
              res.end(JSON.stringify(events[0] ?? { error: "No events" }));
              return true;
            }
            // FORK 2026-07-16 (EEG fan-out visibility): ?tree=1 pulls the viewed
            // session + every subagent under its agent root, so the seismograph can
            // paint fan-out branches reload-proof (single-session gap fix).
            const eegOnly = url.searchParams.get("fields") === "eeg";
            const queried =
              wantTree && anatomyDb.querySessionTree
                ? anatomyDb.querySessionTree(sessionKey, limit, eegOnly ? { fields: "eeg" } : {})
                : anatomyDb.querySessionEvents(sessionKey, limit);
            // FORK 2026-10-05 — `fields=eeg`: only what the EEG backfill reads (app.ts
            // backfillEegFromAnatomy), so a tab's whole history is one light read.
            const events = eegOnly ? queried.map(eegFields) : queried;
            api.logger.info(
              `context-anatomy session="${sessionKey}" tree=${wantTree} limit=${limit} → ${events.length} events`,
            );
            res.writeHead(200, jsonHeaders);
            res.end(JSON.stringify({ sessionKey, count: events.length, events }));
            return true;
          } catch (err: any) {
            api.logger.warn(`context-anatomy HTTP error: ${err.message}`);
            res.writeHead(500, jsonHeaders);
            res.end(JSON.stringify({ error: "Internal error" }));
            return true;
          }
        }

        // Redirect /tinker to /tinker/ for consistent relative URLs
        if (pathname === PREFIX) {
          res.statusCode = 301;
          res.setHeader("Location", PREFIX + "/");
          res.end();
          return true;
        }

        // ── FORK 2026-08-22: Local media serve endpoint ──
        // GET /tinker/api/media?path=<absolute path to an image>
        // Serves the image bytes so a ```html-render chat block can show a LOCAL
        // file. Motivation: `file://` and relative srcs never resolve from the chat
        // document (it is served over HTTP), which previously left `data:` URIs as
        // the only route — ~3.5k output tokens per thumbnail, and not clickable,
        // because browsers block top-level navigation to data: URLs. With this route
        // a local image behaves exactly like a remote one: cheap thumbnail plus
        // click-through to full size. Roots mirror the openExternalFile allowlist.
        if (pathname === `${PREFIX}/api/media` && req.method === "GET") {
          const MEDIA_TYPES: Record<string, string> = {
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".png": "image/png",
            ".gif": "image/gif",
            ".webp": "image/webp",
            ".avif": "image/avif",
            ".bmp": "image/bmp",
            ".svg": "image/svg+xml",
          };
          const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
          const rawPath = url.searchParams.get("path") ?? "";
          const fail = (code: number, error: string) => {
            res.statusCode = code;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error }));
            return true;
          };
          if (!rawPath) return fail(400, "path param required");
          // realpath first: resolves symlinks BEFORE the prefix check, so a link
          // inside an allowed root cannot point at /etc/shadow.
          let resolved: string;
          try {
            resolved = fs.realpathSync(path.resolve(rawPath));
          } catch {
            return fail(404, "File not found");
          }
          if (!isInsideAllowedRoots(resolved)) return fail(403, "Path outside allowed media roots");
          const type = MEDIA_TYPES[path.extname(resolved).toLowerCase()];
          if (!type) return fail(415, "Not an allowed image type");
          try {
            const stat = fs.statSync(resolved);
            if (!stat.isFile()) return fail(404, "Not a file");
            if (stat.size > MAX_MEDIA_BYTES) return fail(413, "File too large");
            res.statusCode = 200;
            res.setHeader("Content-Type", type);
            res.setHeader("Content-Length", String(stat.size));
            res.setHeader("Cache-Control", "private, max-age=300");
            res.setHeader("X-Content-Type-Options", "nosniff");
            // svg is served as a download rather than inline: an inline SVG from a
            // local path would execute script in the page origin.
            if (type === "image/svg+xml") {
              res.setHeader("Content-Disposition", "attachment");
            }
            fs.createReadStream(resolved).pipe(res);
          } catch (err: any) {
            return fail(404, err?.message ?? "File not found");
          }
          return true;
        }

        // ── FORK 2026-05-14: Kit content read endpoint ──
        // GET /tinker/api/kit-content?path=<relative-or-absolute>
        // Returns { path: string, content: string, isDownloaded: boolean }
        if (pathname === `${PREFIX}/api/kit-content` && req.method === "GET") {
          const jsonHeaders = { "Content-Type": "application/json" };
          const HOME = process.env.HOME ?? "/home/user";
          const TINKERCLAW_ROOT = path.resolve(HOME, "src/tinkerclaw");
          const WORKSPACE_KITS = path.resolve(HOME, ".openclaw/workspace/kits");
          const rawPath = url.searchParams.get("path") ?? "";
          if (!rawPath) {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "path param required" }));
            return true;
          }
          const resolved = resolveInsideRoots(rawPath, [TINKERCLAW_ROOT, WORKSPACE_KITS]);
          if (!resolved) {
            res.statusCode = 403;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "Path outside allowed kit directories" }));
            return true;
          }
          try {
            const stat = fs.statSync(resolved);
            if (!stat.isFile()) throw new Error("not a file");
            if (stat.size > 512 * 1024) {
              res.statusCode = 413;
              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify({ error: "File too large" }));
              return true;
            }
            const content = fs.readFileSync(resolved, "utf-8");
            // resolveInsideRoots returns a realpath, so compare against the kits folder's.
            const kitsRoot = fs.existsSync(WORKSPACE_KITS)
              ? fs.realpathSync(WORKSPACE_KITS)
              : WORKSPACE_KITS;
            const inWorkspaceKits = resolved.startsWith(kitsRoot + path.sep);
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Cache-Control", "no-cache");
            res.end(JSON.stringify({ path: resolved, content, isDownloaded: inWorkspaceKits }));
          } catch (err: any) {
            res.statusCode = 404;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: err.message ?? "File not found" }));
          }
          return true;
        }

        // ── FORK 2026-12-20: dictation word confidence ──
        // POST /tinker/api/dictation/transcribe?lang=ca-ES, body = the take's recorded audio.
        // Forwards it to the Whisper service named in ~/.openclaw/data/dictation-asr.json
        // ({url, token}; dictation-asr/dictation_asr.py) and returns its words, each with a
        // probability and the competing beam readings. Nothing is stored. Without the file the
        // page keeps the browser's own words, uncoloured.
        if (pathname === `${PREFIX}/api/dictation/transcribe` && req.method === "POST") {
          const reply = (code: number, body: unknown) => {
            res.statusCode = code;
            res.setHeader("Content-Type", "application/json");
            res.setHeader("Cache-Control", "no-store");
            res.end(JSON.stringify(body));
          };
          // Optional `fallback: {url, token, afterMs}`: asked only when the first has not answered
          // within afterMs; the first good answer wins and the other request is cancelled.
          type Asr = { url?: unknown; token?: unknown; afterMs?: unknown; fallback?: Asr };
          let asr: Asr;
          try {
            asr = JSON.parse(
              fs.readFileSync(
                path.join(process.env.HOME ?? "", ".openclaw/data/dictation-asr.json"),
                "utf8",
              ),
            );
          } catch {
            reply(503, { error: "no word-confidence recognizer is configured" });
            return true;
          }
          if (typeof asr.url !== "string" || typeof asr.token !== "string") {
            reply(503, { error: "the recognizer configuration is incomplete" });
            return true;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of req) {
            size += (chunk as Buffer).length;
            if (size > 12 * 1024 * 1024) {
              reply(413, { error: "the recording is too long" });
              return true;
            }
            chunks.push(chunk as Buffer);
          }
          const lang = (url.searchParams.get("lang") ?? "en").split("-")[0].toLowerCase();
          const audio = Buffer.concat(chunks);
          const contentType = String(req.headers["content-type"] ?? "application/octet-stream");
          const stops: AbortController[] = [];
          const ask = async (server: Asr): Promise<{ status: number; body: unknown }> => {
            const stop = new AbortController();
            stops.push(stop);
            const target = new URL("/transcribe", String(server.url));
            target.searchParams.set("lang", lang);
            target.searchParams.set("beam", "4");
            const upstream = await fetch(target, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${String(server.token)}`,
                "Content-Type": contentType,
              },
              body: audio,
              signal: AbortSignal.any([stop.signal, AbortSignal.timeout(60_000)]),
            });
            const body = await upstream.json();
            if (!upstream.ok)
              throw Object.assign(new Error(`recognizer ${upstream.status}`), { body });
            return { status: upstream.status, body };
          };
          const fallback =
            asr.fallback &&
            typeof asr.fallback.url === "string" &&
            typeof asr.fallback.token === "string"
              ? asr.fallback
              : null;
          const attempts = [ask(asr)];
          if (fallback) {
            const wait = typeof asr.afterMs === "number" ? asr.afterMs : 3000;
            attempts.push(
              new Promise<void>((resolve) => setTimeout(resolve, wait)).then(() =>
                stops[0]?.signal.aborted ? Promise.reject(new Error("answered")) : ask(fallback),
              ),
            );
          }
          try {
            const first = await Promise.any(attempts);
            for (const stop of stops) stop.abort();
            reply(first.status, first.body);
          } catch (err) {
            console.error("[tinker] dictation transcribe failed", err);
            reply(502, { error: "the recognizer did not answer" });
          }
          return true;
        }

        // POST /tinker/api/dictation/feedback {lang, engine, rows: [{p, dis, kept}]}: at Send, which
        // scored words reached the prompt unchanged. Numbers only, one line per send, read by
        // dictation-asr/calibrate.py to fit the red/orange thresholds on the owner's own speech.
        if (pathname === `${PREFIX}/api/dictation/feedback` && req.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          let body: { lang?: unknown; engine?: unknown; rows?: unknown };
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            res.statusCode = 400;
            res.end();
            return true;
          }
          const rows = Array.isArray(body.rows) ? body.rows.slice(0, 5000) : [];
          const clean = rows.flatMap((r: { p?: unknown; dis?: unknown; kept?: unknown }) =>
            typeof r?.p === "number" && r.p >= 0 && r.p <= 1
              ? [
                  {
                    p: Math.round(r.p * 10_000) / 10_000,
                    dis: r.dis === true,
                    kept: r.kept === true,
                  },
                ]
              : [],
          );
          if (typeof body.lang !== "string" || clean.length === 0) {
            res.statusCode = 400;
            res.end();
            return true;
          }
          fs.appendFileSync(
            path.join(process.env.HOME ?? "", ".openclaw/data/dictation-calibration.jsonl"),
            `${JSON.stringify({
              ts: Date.now(),
              lang: body.lang.slice(0, 16),
              engine: typeof body.engine === "string" ? body.engine.slice(0, 64) : "",
              rows: clean,
            })}\n`,
            { mode: 0o600 },
          );
          res.statusCode = 204;
          res.end();
          return true;
        }

        // ── FORK 2026-05-14: Kit file save endpoint ──
        // POST /tinker/api/save-file { path: string, content: string }
        // Returns { ok: true } or { error: string }
        if (pathname === `${PREFIX}/api/save-file` && req.method === "POST") {
          const HOME = process.env.HOME ?? "/home/user";
          const TINKERCLAW_ROOT = path.resolve(HOME, "src/tinkerclaw");
          const WORKSPACE_KITS = path.resolve(HOME, ".openclaw/workspace/kits");
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          let body: { path?: unknown; content?: unknown };
          try {
            body = JSON.parse(Buffer.concat(chunks).toString());
          } catch {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "Invalid JSON" }));
            return true;
          }
          if (typeof body.path !== "string" || typeof body.content !== "string") {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "path and content required" }));
            return true;
          }
          const OVERLAY_DIR = path.resolve(HOME, ".openclaw/recipes");
          // Recipe overlay redirect: a save of recipe.md / kit.md whose parent
          // dir is a slug is rewritten to live under the overlay as recipe.md.
          let targetPath = body.path;
          const base = path.basename(body.path);
          if (base === "recipe.md" || base === "kit.md") {
            const slug = path.basename(path.dirname(body.path));
            if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) {
              targetPath = path.join(OVERLAY_DIR, slug, "recipe.md");
            }
          }
          const resolved = resolveInsideRoots(targetPath, [
            TINKERCLAW_ROOT,
            WORKSPACE_KITS,
            OVERLAY_DIR,
          ]);
          if (!resolved) {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "Path outside allowed kit directories" }));
            return true;
          }
          // Atomic write: write to .tmp then rename
          const tmpPath = resolved + ".tmp";
          try {
            fs.mkdirSync(path.dirname(resolved), { recursive: true });
            fs.writeFileSync(tmpPath, body.content, "utf-8");
            fs.renameSync(tmpPath, resolved);
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: true }));
          } catch (err: any) {
            try {
              fs.unlinkSync(tmpPath);
            } catch {}
            res.statusCode = 500;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: err.message ?? "Write failed" }));
          }
          return true;
        }

        // API: read local file contents
        if (pathname.startsWith(`${PREFIX}/api/`)) {
          const rawPath = url.searchParams.get("path") ?? "";
          if (!rawPath || !path.isAbsolute(rawPath)) {
            res.statusCode = 400;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "Absolute path required" }));
            return true;
          }
          // Try the exact path first, then common workspace prefixes
          const HOME = process.env.HOME ?? "/home/user";
          const candidates = [
            rawPath,
            path.join(HOME, ".openclaw/workspace/memory", rawPath),
            path.join(HOME, ".openclaw/workspace", rawPath),
            path.join(HOME, rawPath),
          ];
          let resolved: string | null = null;
          for (const c of candidates) {
            try {
              if (fs.statSync(c).isFile()) {
                resolved = c;
                break;
              }
            } catch {}
          }
          if (!resolved) {
            res.statusCode = 404;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: `File not found: ${rawPath}` }));
            return true;
          }
          // ── FORK 2026-08-22 SECURITY: confine the generic reader ──
          // This catch-all matched ANY /tinker/api/* pathname and returned the
          // contents of ANY absolute path under 512KB — `?path=/etc/passwd`
          // returned /etc/passwd, and ~/.ssh/id_rsa was equally reachable. The
          // sibling kit-content route has always been allowlisted; this one was
          // not. Same roots as the media route and openExternalFile. realpath
          // first so a symlink inside an allowed root cannot escape it.
          try {
            resolved = fs.realpathSync(resolved);
          } catch {
            res.statusCode = 404;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "File not found" }));
            return true;
          }
          if (!isInsideAllowedRoots(resolved)) {
            res.statusCode = 403;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: "Path outside allowed roots" }));
            return true;
          }
          try {
            const stat = fs.statSync(resolved);
            if (stat.size > 512 * 1024) {
              res.statusCode = 413;
              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify({ error: "File too large (>512KB)" }));
              return true;
            }
            const content = fs.readFileSync(resolved, "utf-8");
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Cache-Control", "no-cache");
            res.end(JSON.stringify({ path: resolved, content }));
          } catch (err: any) {
            res.statusCode = 404;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: err.message ?? "File not found" }));
          }
          return true;
        }

        // Check if the dist directory exists
        if (!fs.existsSync(TINKER_DIST)) {
          res.statusCode = 503;
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end("Tinker UI not built. Run: cd tinker-ui && npx vite build");
          return true;
        }

        // Strip prefix to get relative path
        let rel = pathname.slice(PREFIX.length);
        if (!rel || rel === "/") {
          rel = "/index.html";
        }

        // Security: resolve and check path stays within dist
        const filePath = path.resolve(TINKER_DIST, "." + rel);
        if (!filePath.startsWith(TINKER_DIST + path.sep) && filePath !== TINKER_DIST) {
          res.statusCode = 403;
          res.setHeader("Content-Type", "text/plain");
          res.end("Forbidden");
          return true;
        }

        // Serve index.html — house token required even when device-auth is off.
        if (rel === "/index.html") {
          if (!hasHouseToken(req)) {
            sendLogin(res);
            return true;
          }
          try {
            const html = getIndexHtml(presentedToken(req) ?? "", res);
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.setHeader("Cache-Control", "no-cache");
            res.end(html);
          } catch {
            res.statusCode = 500;
            res.setHeader("Content-Type", "text/plain");
            res.end("Failed to read index.html");
          }
          return true;
        }

        // Serve static files. A top-level picture may also sit in ~/.openclaw/tinker/diagrams; the newest copy
        // wins (scripts/lib/diagram-file.mjs, FORK 2026-12-26).
        try {
          const picked = pickDiagramFile(rel, TINKER_DIST);
          const stat = picked?.stat ?? fs.statSync(filePath);
          if (stat.isFile()) {
            const data = fs.readFileSync(picked?.file ?? filePath);
            res.statusCode = 200;
            res.setHeader("Content-Type", contentType(filePath));
            // Hashed assets get long cache; everything else no-cache
            if (rel.startsWith("/assets/")) {
              res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
            } else {
              res.setHeader("Cache-Control", "no-cache");
            }
            res.end(data);
            return true;
          }
        } catch {
          // File not found — fall through
        }

        // SPA fallback: serve index.html for non-asset routes
        const ext = path.extname(rel);
        if (!ext || ext === ".html") {
          if (!hasHouseToken(req)) {
            sendLogin(res);
            return true;
          }
          try {
            const html = getIndexHtml(presentedToken(req) ?? "", res);
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.setHeader("Cache-Control", "no-cache");
            res.end(html);
          } catch {
            res.statusCode = 500;
            res.setHeader("Content-Type", "text/plain");
            res.end("Failed to read index.html");
          }
          return true;
        }

        // Unknown static asset → 404
        res.statusCode = 404;
        res.setHeader("Content-Type", "text/plain");
        res.end("Not found");
        return true;
      },
    });

    api.logger.info(`Tinker Command Center registered at ${PREFIX}/ (with context-anatomy API)`);
  },
};

export default plugin;
