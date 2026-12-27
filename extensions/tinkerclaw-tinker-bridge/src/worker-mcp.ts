/**
 * FORK 2026-11-29: the `jarvis` MCP server and the plan-call RPC of a chat worker, served by the
 * gateway itself on loopback. No helper process per worker.
 *
 * Before: every `claude` the bridge started read `jarvis` from Claude Code's user config, a stdio
 * server (`tinkerclaw mcp tools`, src/mcp/jarvis-tools-serve.ts). That is two Node processes per
 * worker (the CLI launcher and its respawned child, titled `<cli>-mcp`): 313 MB RSS and 0.68 s to
 * the first answer on the build machine, 107 to 159 MB on the reference host, where under load it
 * missed Claude Code's 30 s MCP connect limit. Each of them only forwards to the gateway's
 * `GET /tools/list` and `POST /tools/invoke`.
 *
 * Now the bridge registers JARVIS_MCP_PATH on the gateway's HTTP server and hands each worker a
 * `--mcp-config` naming `jarvis` as an HTTP server there. Claude Code then lets that entry win over
 * the user-scope one of the same name, so the stdio helper is never started. The route does what the
 * stdio server did, call for call: tools/list from `/tools/list`, tools/call through
 * `/tools/invoke`, as the same session identity (DEFAULT_JARVIS_TOOLS_SESSION_KEY), so execution,
 * owner policy, before_tool_call hooks and the HTTP deny list stay where they were.
 *
 * Each worker gets its own token, bound to its chat key (mintWorkerToken). A token opens only these
 * two routes, only from loopback, and the RPC route refuses a plan call for another chat. The key
 * that signs the tokens is derived from the gateway's own shared secret, so no new secret is
 * written anywhere, and tokens stay valid across a gateway restart: the workers the bridge keeps and
 * adopts again carry on with the token they were started with. After a restart with another secret or
 * port they cannot, and the pool replaces them (servedEndpointId).
 *
 * Fail safe: the route answers a probe (initialize, then a tools/list through the real upstream)
 * before any worker is told to use it. If the probe fails, or the mode is "stdio", the worker starts
 * the old way, with no `--mcp-config`, and the log says why.
 *
 * FORK 2026-12-08 (bug-log `worker-mcp-never-armed`): the gateway serves plugin routes only from
 * the plugin registry it loaded at startup, and runs gateway_start only for the plugins in it. The
 * bridge's manifest declared only `activation.onProviders`, so it was loaded later, on the first
 * claude-code turn, into another registry: the route answered 404 and gateway_start mostly never
 * reached it. Every worker from 2026-11-29 to 2026-12-08 started the stdio helper. The manifest now
 * says `activation.onStartup: true` (pinned by gateway-startup.test.ts).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { callGateway, METHOD_SCOPES, redactJson, EXIT as TC_RPC_EXIT } from "../bin/tc-rpc.mjs";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

export const JARVIS_MCP_PATH = "/tinker-bridge/mcp";
export const WORKER_RPC_PATH = "/tinker-bridge/rpc";
/** The MCP server name the workers already know: their tools are `mcp__jarvis__<tool>`. */
export const JARVIS_MCP_SERVER_NAME = "jarvis";
/** Same as DEFAULT_JARVIS_TOOLS_SESSION_KEY in src/mcp/jarvis-tools-serve.ts (pinned by the test). */
export const DEFAULT_JARVIS_TOOLS_SESSION_KEY = "agent:main:claude-code";
export const WORKER_TOKEN_ENV = "TC_MCP_TOKEN";
export const WORKER_RPC_URL_ENV = "TC_RPC_URL";
/** "stdio" turns the HTTP path off without a config edit. */
export const WORKER_MCP_MODE_ENV = "TINKERCLAW_WORKER_MCP";

const TOKEN_PREFIX = "tcw1";
const TOKEN_KEY_LABEL = "tinkerclaw-tinker-bridge/worker-token/v1";
const MAX_BODY_BYTES = 1_048_576;
/** A probe answer older than this is asked again when it failed. */
const PROBE_RETRY_MS = 60_000;
/** How long a spawn waits for the first probe before it starts the old way. */
export const SPAWN_PROBE_WAIT_MS = 2_000;
/**
 * The protocol versions the stdio server's MCP SDK (1.29) accepts, newest first: it answers a
 * client with the version it asked for when that is one of these, and with the first otherwise.
 */
const MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
];

export type WorkerMcpMode = "http" | "stdio";

export function resolveWorkerMcpMode(
  configured: unknown,
  env: NodeJS.ProcessEnv = process.env,
): WorkerMcpMode {
  const fromEnv = env[WORKER_MCP_MODE_ENV]?.trim().toLowerCase();
  if (fromEnv === "stdio" || fromEnv === "http") {
    return fromEnv;
  }
  return configured === "stdio" ? "stdio" : "http";
}

// ── tokens ──────────────────────────────────────────────────────────────────────────────────────

/** The signing key, from the gateway's shared secret. Never stored. */
export function deriveWorkerTokenKey(gatewaySecret: string): Buffer {
  return createHmac("sha256", gatewaySecret).update(TOKEN_KEY_LABEL).digest();
}

function sign(key: Buffer, chatKey: string): Buffer {
  return createHmac("sha256", key).update(`${TOKEN_PREFIX}\0${chatKey}`).digest();
}

/** `tcw1.<chat key, base64url>.<HMAC, base64url>`: the chat key is readable, the HMAC binds it. */
export function mintWorkerToken(key: Buffer, chatKey: string): string {
  const id = Buffer.from(chatKey, "utf8").toString("base64url");
  return `${TOKEN_PREFIX}.${id}.${sign(key, chatKey).toString("base64url")}`;
}

/** The chat key a token was minted for, or null when it is not one of ours. */
export function verifyWorkerToken(key: Buffer, token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return null;
  }
  const chatKey = Buffer.from(parts[1], "base64url").toString("utf8");
  if (!chatKey || Buffer.from(chatKey, "utf8").toString("base64url") !== parts[1]) {
    return null;
  }
  const want = sign(key, chatKey);
  const got = Buffer.from(parts[2], "base64url");
  return got.length === want.length && timingSafeEqual(got, want) ? chatKey : null;
}

// ── the endpoint state the gateway sets ─────────────────────────────────────────────────────────

export type WorkerEndpoint = {
  port: number;
  /** "token" or "password": the secret upstream calls send as the gateway's own client. */
  authMode: string;
  secret: string | undefined;
  key: Buffer;
  fetchImpl: typeof fetch;
};

type Probe = { ok: true } | { ok: false; reason: string };

let endpoint: WorkerEndpoint | null = null;
let endpointOff = "the gateway has not configured the worker endpoint yet";
let probe: { at: number; result: Promise<Probe>; settled: Probe | null } | null = null;
/** True once configureWorkerEndpoint ran: gateway_start's answer is never overwritten from config. */
let configured = false;

export type WorkerEndpointParams = {
  port: number;
  authMode: string;
  token?: string;
  password?: string;
  fetchImpl?: typeof fetch;
};

/**
 * FORK 2026-12-08 (bug-log `worker-mcp-never-armed`): where the endpoint comes from before
 * gateway_start. gateway_start runs only after every channel and sidecar has started ("[gateway]
 * ready"), 3 to 78 s after the HTTP server listens on the reference host, and workers spawned in
 * that window (the boot's own resumes among them) would all start the stdio helper. index.ts sets a
 * resolver that reads the port and the shared secret the way the gateway does; the first spawn with
 * no endpoint uses it once, and the probe still decides. gateway_start's port wins when it comes.
 *
 * FORK 2026-12-22 (bug-log `worker-route-off-until-first-spawn`): so does the first request. A
 * worker adopted at boot goes on with the token it has and spawns nothing, so in that window its
 * tools and plan calls got a 503 unless another chat had started a worker (admit()).
 */
let endpointResolver: (() => Promise<WorkerEndpointParams>) | null = null;
let resolverRun: Promise<void> | null = null;

export function setWorkerEndpointResolver(
  resolver: (() => Promise<WorkerEndpointParams>) | null,
): void {
  endpointResolver = resolver;
  resolverRun = null;
}

/** Arm the endpoint from the resolver, once, unless gateway_start has already configured it. Never throws. */
export async function armFromResolver(): Promise<void> {
  if (configured || !endpointResolver) {
    return;
  }
  if (!resolverRun) {
    const resolver = endpointResolver;
    resolverRun = (async () => {
      let params: WorkerEndpointParams;
      try {
        params = await resolver();
      } catch (err) {
        endpointOff = `the gateway config gave no worker endpoint: ${err instanceof Error ? err.message : String(err)}`;
        return;
      }
      if (configured) {
        return;
      }
      configureWorkerEndpoint(params);
      if (endpoint) {
        log.info(
          `[jarvis-mcp] worker endpoint armed from the gateway config on 127.0.0.1:${params.port} before gateway_start`,
        );
      }
    })();
  }
  await resolverRun;
}

/**
 * Set at gateway_start with the port the gateway really listens on, or earlier from the gateway
 * config (setWorkerEndpointResolver). A gateway with no shared secret (auth "none") gets no key:
 * the old way stays.
 */
export function configureWorkerEndpoint(params: WorkerEndpointParams): void {
  configured = true;
  const secret = params.authMode === "password" ? params.password : params.token;
  if (!Number.isInteger(params.port) || params.port <= 0) {
    endpoint = null;
    endpointOff = `no gateway port (${String(params.port)})`;
  } else if (!secret?.trim()) {
    endpoint = null;
    endpointOff = `the gateway has no shared ${params.authMode === "password" ? "password" : "token"} to derive worker tokens from (auth mode ${params.authMode})`;
  } else {
    endpoint = {
      port: params.port,
      authMode: params.authMode,
      secret,
      key: deriveWorkerTokenKey(secret),
      fetchImpl: params.fetchImpl ?? fetch,
    };
  }
  probe = null;
}

/** For tests. */
export function resetWorkerEndpointForTest(): void {
  endpoint = null;
  endpointOff = "the gateway has not configured the worker endpoint yet";
  probe = null;
  configured = false;
  endpointResolver = null;
  resolverRun = null;
}

export function workerEndpoint(): WorkerEndpoint | null {
  return endpoint;
}

/**
 * FORK 2026-12-22 (bug id worker-token-after-rotation): a name for the port and the signing key a worker was started with. It says
 * nothing about the secret, so it can stand in the worker's metadata.
 */
function endpointId(ep: WorkerEndpoint): string {
  return createHash("sha256").update(`${ep.port}\0`).update(ep.key).digest("hex").slice(0, 16);
}

/** The endpoint this gateway serves; null when it serves none, undefined while that is not known yet. */
export function servedEndpointId(): string | null | undefined {
  return endpoint ? endpointId(endpoint) : configured ? null : undefined;
}

function baseUrl(ep: WorkerEndpoint): string {
  return `http://127.0.0.1:${ep.port}`;
}

// ── upstream: the same two calls the stdio server makes (src/mcp/jarvis-tools-serve.ts) ────────

type GatewayToolDescriptor = { name: string; description: string; parameters: unknown };
type McpContent = Array<{ type: string; text?: string; [k: string]: unknown }>;

function upstreamHeaders(ep: WorkerEndpoint): Record<string, string> {
  return ep.secret ? { authorization: `Bearer ${ep.secret}` } : {};
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, error: { message: `HTTP ${res.status}: ${text.slice(0, 300)}` } };
  }
}

function errorMessage(body: Record<string, unknown>, status: number): string {
  const err = body.error as { message?: string } | string | undefined;
  const msg = typeof err === "string" ? err : err?.message;
  return msg || `HTTP ${status}`;
}

export async function listUpstreamTools(
  ep: WorkerEndpoint,
  sessionKey: string = DEFAULT_JARVIS_TOOLS_SESSION_KEY,
): Promise<GatewayToolDescriptor[]> {
  const url = `${baseUrl(ep)}/tools/list?sessionKey=${encodeURIComponent(sessionKey)}`;
  const res = await ep.fetchImpl(url, { method: "GET", headers: upstreamHeaders(ep) });
  const body = await readJson(res);
  if (!res.ok || body.ok !== true || !Array.isArray(body.tools)) {
    throw new Error(`gateway /tools/list failed: ${errorMessage(body, res.status)}`);
  }
  return body.tools as GatewayToolDescriptor[];
}

export async function invokeUpstreamTool(
  ep: WorkerEndpoint,
  name: string,
  args: unknown,
  sessionKey: string = DEFAULT_JARVIS_TOOLS_SESSION_KEY,
): Promise<{ content: McpContent; isError?: boolean }> {
  const res = await ep.fetchImpl(`${baseUrl(ep)}/tools/invoke`, {
    method: "POST",
    headers: { ...upstreamHeaders(ep), "content-type": "application/json" },
    body: JSON.stringify({
      tool: name,
      args: args && typeof args === "object" ? args : {},
      sessionKey,
    }),
  });
  const body = await readJson(res);
  if (!res.ok || body.ok !== true) {
    return {
      content: [{ type: "text", text: `Tool error: ${errorMessage(body, res.status)}` }],
      isError: true,
    };
  }
  const result = body.result as { content?: unknown } | undefined;
  const content = result?.content;
  if (Array.isArray(content)) {
    return { content: content as McpContent };
  }
  return {
    content: [
      {
        type: "text",
        text: typeof content === "string" ? content : JSON.stringify(result ?? null),
      },
    ],
  };
}

// ── HTTP plumbing shared by the two routes ──────────────────────────────────────────────────────

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

export function isLoopbackPeer(address: string | undefined): boolean {
  if (!address) {
    return false;
  }
  const a = address.startsWith("::ffff:") ? address.slice(7) : address;
  return a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

function header(req: IncomingMessage, name: string): string {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

/** Loopback, no browser, a worker token: the chat key, or null after answering the refusal. */
async function admit(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<{ ep: WorkerEndpoint; chatKey: string } | null> {
  if (!isLoopbackPeer(req.socket?.remoteAddress)) {
    sendJson(res, 403, { error: "loopback only" });
    return null;
  }
  // A browser page could reach loopback; a worker's client never sends an Origin.
  if (header(req, "origin")) {
    sendJson(res, 403, { error: "browser requests are refused" });
    return null;
  }
  if (!endpoint) {
    // Reads the config at most once per gateway process, also when that fails.
    await armFromResolver();
  }
  const ep = endpoint;
  if (!ep) {
    sendJson(res, 503, { error: endpointOff });
    return null;
  }
  const auth = header(req, "authorization");
  const chatKey = auth.startsWith("Bearer ")
    ? verifyWorkerToken(ep.key, auth.slice(7).trim())
    : null;
  if (!chatKey) {
    sendJson(res, 401, { error: "unauthorized" });
    return null;
  }
  return { ep, chatKey };
}

/**
 * The body, or null when it is over the limit. FORK 2026-12-22 (bug id worker-route-unread-body): read to its end all the same,
 * or the connection gives no answer to the request after it.
 */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    if (size <= MAX_BODY_BYTES) {
      chunks.push(buf);
    }
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString("utf8");
}

// ── the MCP route ───────────────────────────────────────────────────────────────────────────────

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const rpcResult = (id: JsonRpcMessage["id"], result: unknown) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  result,
});
const rpcError = (id: JsonRpcMessage["id"], code: number, message: string) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

async function handleMcpMessage(
  ep: WorkerEndpoint,
  chatKey: string,
  message: JsonRpcMessage,
): Promise<object | null> {
  const isNotification = message.id === undefined;
  if (typeof message.method !== "string") {
    return isNotification ? null : rpcError(message.id, -32600, "Invalid Request");
  }
  if (message.method.startsWith("notifications/")) {
    return null;
  }
  switch (message.method) {
    case "initialize": {
      const asked = message.params?.protocolVersion;
      return rpcResult(message.id, {
        protocolVersion:
          typeof asked === "string" && MCP_PROTOCOL_VERSIONS.includes(asked)
            ? asked
            : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: JARVIS_MCP_SERVER_NAME, version: "tinker-bridge" },
      });
    }
    case "ping":
      return rpcResult(message.id, {});
    case "tools/list":
      try {
        const tools = await listUpstreamTools(ep);
        return rpcResult(message.id, {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.parameters,
          })),
        });
      } catch (err) {
        return rpcError(message.id, -32603, err instanceof Error ? err.message : String(err));
      }
    case "tools/call": {
      // FORK 2026-12-22: checked, not converted: `String()` throws on an object whose toString is not a function, and
      // the request then ended with no answer. The MCP SDK's server gives this same error.
      const name = message.params?.name;
      if (typeof name !== "string") {
        return rpcError(message.id, -32602, "Invalid tools/call request: name must be a string");
      }
      const started = Date.now();
      let result: { content: McpContent; isError?: boolean };
      try {
        result = await invokeUpstreamTool(ep, name, message.params?.arguments);
      } catch (err) {
        result = {
          content: [
            {
              type: "text",
              text: `Tool error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
      // FORK 2026-12-17 — name the error, or the next reproduction is a bare "error in N ms".
      const errorText = result.isError
        ? `: ${JSON.stringify(
            (Array.isArray(result.content) ? result.content : [])
              .map((c) => (c && typeof c === "object" && "text" in c ? String(c.text) : ""))
              .join(" ")
              .replace(/\s+/g, " ")
              .slice(0, 200),
          )}`
        : "";
      log.info(
        `[jarvis-mcp] tools/call ${name} for ${chatKey}: ${result.isError ? "error" : "ok"} in ${Date.now() - started} ms${errorText}`,
      );
      return rpcResult(message.id, result);
    }
    default:
      return isNotification ? null : rpcError(message.id, -32601, "Method not found");
  }
}

export async function handleJarvisMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const admitted = await admit(req, res);
  if (!admitted) {
    return true;
  }
  if (req.method !== "POST") {
    // Stateless server: no SSE stream to open, no session to delete.
    res.statusCode = 405;
    res.setHeader("allow", "POST");
    res.end();
    return true;
  }
  const body = await readBody(req);
  if (body === null) {
    sendJson(res, 413, rpcError(null, -32600, "request too large"));
    return true;
  }
  let parsed: JsonRpcMessage | JsonRpcMessage[];
  try {
    parsed = JSON.parse(body) as JsonRpcMessage | JsonRpcMessage[];
  } catch {
    sendJson(res, 400, rpcError(null, -32700, "Parse error"));
    return true;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const answers: object[] = [];
  for (const message of messages) {
    const answer = await handleMcpMessage(admitted.ep, admitted.chatKey, message ?? {});
    if (answer) {
      answers.push(answer);
    }
  }
  if (answers.length === 0) {
    res.statusCode = 202;
    res.end();
    return true;
  }
  sendJson(res, 200, Array.isArray(parsed) ? answers : answers[0]);
  return true;
}

// ── the plan-call RPC route (bin/tc-rpc.mjs, TC_RPC_URL) ────────────────────────────────────────

/**
 * POST { method, params, timeoutMs } → 200 { code, out | err }, `code` being tc-rpc's exit code. The
 * call itself goes from here to the gateway's own WebSocket exactly as tc-rpc sends it from a
 * worker (callGateway, same client id, mode and least-privilege scopes), so the gateway sees the same
 * request as before; only the shared token no longer has to be in the worker.
 */
export async function handleWorkerRpcRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const admitted = await admit(req, res);
  if (!admitted) {
    return true;
  }
  const notSent = (err: string) => sendJson(res, 200, { code: TC_RPC_EXIT.NOT_SENT, err });
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("allow", "POST");
    res.end();
    return true;
  }
  const body = await readBody(req);
  if (body === null) {
    notSent(`the request is too large (over ${MAX_BODY_BYTES} bytes)`);
    return true;
  }
  let call: { method?: unknown; params?: unknown; timeoutMs?: unknown };
  try {
    call = (JSON.parse(body) ?? {}) as typeof call;
  } catch {
    notSent("the request is not JSON");
    return true;
  }
  const method = typeof call.method === "string" ? call.method : "";
  const scopes = (METHOD_SCOPES as Record<string, readonly string[]>)[method];
  if (!scopes || !Object.hasOwn(METHOD_SCOPES, method)) {
    notSent(
      `the worker RPC route sends no ${method || "unnamed method"}; send it with \`openclaw gateway call\``,
    );
    return true;
  }
  const params =
    call.params && typeof call.params === "object" && !Array.isArray(call.params)
      ? (call.params as Record<string, unknown>)
      : {};
  // A worker's token is for its own chat: a plan call naming another chat goes through the CLI line.
  if (method.startsWith("prefrontal.plan.") && params.sessionKey !== admitted.chatKey) {
    notSent("this worker's token is for another chat's plan");
    return true;
  }
  const { ep } = admitted;
  if (ep.authMode !== "token" || !ep.secret) {
    notSent(`the gateway uses ${ep.authMode} auth; tc-rpc speaks only the token handshake`);
    return true;
  }
  const timeoutMs =
    typeof call.timeoutMs === "number" && Number.isSafeInteger(call.timeoutMs) && call.timeoutMs > 0
      ? Math.min(call.timeoutMs, 2_147_483_647)
      : 60_000;
  const url = `ws://127.0.0.1:${ep.port}`;
  const result = (await callGateway({
    url,
    origin: `http://127.0.0.1:${ep.port}`,
    token: ep.secret,
    method,
    params,
    scopes,
    timeoutMs,
  })) as { code: number; out?: string; err?: string };
  sendJson(res, 200, {
    code: result.code,
    out: result.out === undefined ? undefined : redactJson(result.out, ep.secret),
    err: result.err?.split(ep.secret).join("<redacted>"),
  });
  return true;
}

// ── readiness and what a spawn gets ─────────────────────────────────────────────────────────────

async function runProbe(ep: WorkerEndpoint): Promise<Probe> {
  const token = mintWorkerToken(ep.key, "tinker-bridge:probe");
  const post = async (message: object) => {
    const res = await ep.fetchImpl(`${baseUrl(ep)}${JARVIS_MCP_PATH}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (res.status !== 200) {
      throw new Error(`HTTP ${res.status} ${text.slice(0, 120)}`);
    }
    return JSON.parse(text) as { result?: Record<string, unknown>; error?: { message?: string } };
  };
  try {
    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "tinker-bridge-probe", version: "1" },
      },
    });
    if (!init.result?.serverInfo) {
      return { ok: false, reason: `initialize answered ${JSON.stringify(init).slice(0, 160)}` };
    }
    const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    if (!Array.isArray(list.result?.tools)) {
      return {
        ok: false,
        reason: `tools/list failed: ${list.error?.message ?? JSON.stringify(list).slice(0, 160)}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: `probe of ${JARVIS_MCP_PATH} failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Probe once; a failed probe is asked again after PROBE_RETRY_MS. */
export function probeWorkerEndpoint(now: number = Date.now()): Promise<Probe> {
  const ep = endpoint;
  if (!ep) {
    return Promise.resolve({ ok: false, reason: endpointOff });
  }
  if (probe && (probe.settled?.ok !== false || now - probe.at < PROBE_RETRY_MS)) {
    return probe.result;
  }
  const entry: NonNullable<typeof probe> = {
    at: now,
    settled: null,
    result: Promise.resolve({ ok: true }),
  };
  entry.result = runProbe(ep).then((result) => {
    entry.settled = result;
    if (result.ok) {
      log.info(`[jarvis-mcp] worker endpoint ready on 127.0.0.1:${ep.port}${JARVIS_MCP_PATH}`);
    } else {
      log.warn(
        `[jarvis-mcp] worker endpoint not usable, workers start the stdio helper: ${result.reason}`,
      );
    }
    return result;
  });
  probe = entry;
  return entry.result;
}

export type WorkerMcpSpawn =
  | { ok: true; args: string[]; env: Record<string, string>; endpointId: string }
  | { ok: false; reason: string };

/** The JSON for `--mcp-config`. The token is an env reference: argv is readable by every user. */
export function buildWorkerMcpConfig(port: number): string {
  return JSON.stringify({
    mcpServers: {
      [JARVIS_MCP_SERVER_NAME]: {
        type: "http",
        url: `http://127.0.0.1:${port}${JARVIS_MCP_PATH}`,
        headers: { Authorization: `Bearer \${${WORKER_TOKEN_ENV}}` },
      },
    },
  });
}

/**
 * What a worker spawn adds for the HTTP path, or why it starts the old way. Waits at most
 * `waitMs` for the first probe.
 */
export async function workerMcpForSpawn(
  chatKey: string,
  mode: WorkerMcpMode,
  waitMs: number = SPAWN_PROBE_WAIT_MS,
): Promise<WorkerMcpSpawn> {
  if (mode === "stdio") {
    return {
      ok: false,
      reason: `${WORKER_MCP_MODE_ENV} or the plugin config chose the stdio helper`,
    };
  }
  await armFromResolver();
  const ep = endpoint;
  if (!ep) {
    return { ok: false, reason: endpointOff };
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Probe>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({ ok: false, reason: `the endpoint probe had not answered after ${waitMs} ms` }),
      waitMs,
    );
    timer.unref?.();
  });
  const ready = await Promise.race([probeWorkerEndpoint(), timeout]);
  clearTimeout(timer);
  if (!ready.ok) {
    return { ok: false, reason: ready.reason };
  }
  const env: Record<string, string> = { [WORKER_TOKEN_ENV]: mintWorkerToken(ep.key, chatKey) };
  if (ep.authMode === "token") {
    env[WORKER_RPC_URL_ENV] = `${baseUrl(ep)}${WORKER_RPC_PATH}`;
  }
  return {
    ok: true,
    args: ["--mcp-config", buildWorkerMcpConfig(ep.port)],
    env,
    endpointId: endpointId(ep),
  };
}
