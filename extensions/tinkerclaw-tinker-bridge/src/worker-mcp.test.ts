import { execFile } from "node:child_process";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  createJarvisToolsMcpServer,
  DEFAULT_JARVIS_TOOLS_SESSION_KEY as CORE_SESSION_KEY,
} from "../../../src/mcp/jarvis-tools-serve.js";
import {
  buildWorkerMcpConfig,
  configureWorkerEndpoint,
  DEFAULT_JARVIS_TOOLS_SESSION_KEY,
  deriveWorkerTokenKey,
  handleJarvisMcpRequest,
  handleWorkerRpcRequest,
  isLoopbackPeer,
  JARVIS_MCP_PATH,
  mintWorkerToken,
  probeWorkerEndpoint,
  resetWorkerEndpointForTest,
  resolveWorkerMcpMode,
  setWorkerEndpointResolver,
  verifyWorkerToken,
  WORKER_RPC_PATH,
  workerMcpForSpawn,
} from "./worker-mcp.js";

// FORK 2026-11-29: the gateway serves each worker's `jarvis` tools and plan calls (worker-mcp.ts).
// One loopback server here plays the gateway: the two bridge routes, the upstream /tools/list and
// /tools/invoke they forward to (the same two the stdio server forwards to), and the WebSocket the
// plan calls go to. The parity block runs the old stdio server (src/mcp/jarvis-tools-serve.ts)
// and the new route side by side against that same upstream, through the MCP SDK's own clients.

const here = path.dirname(fileURLToPath(import.meta.url));
const TC_RPC = path.resolve(here, "..", "bin", "tc-rpc.mjs");
const SHARED = "gateway-shared-fixture-7c1d";
const CHAT = "agent:main:main";

const TOOLS = [
  {
    name: "memory_search",
    description: "Search memory",
    parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
  },
  { name: "cron", description: "Schedule", parameters: { type: "object", properties: {} } },
];

type Upstream = {
  listCalls: Array<{ auth: string | undefined; sessionKey: string | null }>;
  invokeCalls: Array<{ auth: string | undefined; body: Record<string, unknown> }>;
  listStatus: number;
  wsFrames: Array<{ method?: string; params?: Record<string, unknown> }>;
  /** The shared token the gateway takes. */
  shared: string;
};

const upstream: Upstream = {
  listCalls: [],
  invokeCalls: [],
  listStatus: 200,
  wsFrames: [],
  shared: SHARED,
};
let server: http.Server;
let port = 0;

function invokeAnswer(tool: string): { status: number; body: unknown } {
  switch (tool) {
    case "ok_array":
      return {
        status: 200,
        body: { ok: true, result: { content: [{ type: "text", text: "hi" }] } },
      };
    case "ok_string":
      return { status: 200, body: { ok: true, result: { content: "plain text" } } };
    case "ok_object":
      return { status: 200, body: { ok: true, result: { details: { n: 1 } } } };
    case "denied":
      return { status: 403, body: { ok: false, error: { message: "tool denied by policy" } } };
    default:
      return {
        status: 404,
        body: { ok: false, error: { type: "not_found", message: `Tool not available: ${tool}` } },
      };
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === JARVIS_MCP_PATH) {
    await handleJarvisMcpRequest(req, res);
    return;
  }
  if (url.pathname === WORKER_RPC_PATH) {
    await handleWorkerRpcRequest(req, res);
    return;
  }
  if (url.pathname === "/tools/list") {
    upstream.listCalls.push({
      auth: req.headers.authorization,
      sessionKey: url.searchParams.get("sessionKey"),
    });
    res.writeHead(upstream.listStatus, { "content-type": "application/json" });
    res.end(
      upstream.listStatus === 200
        ? JSON.stringify({ ok: true, tools: TOOLS })
        : JSON.stringify({ ok: false, error: { message: "unauthorized" } }),
    );
    return;
  }
  if (url.pathname === "/tools/invoke") {
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    upstream.invokeCalls.push({ auth: req.headers.authorization, body });
    const answer = invokeAnswer(String(body.tool));
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
    return;
  }
  res.writeHead(404);
  res.end();
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void route(req, res);
  });
  // The plan calls' WebSocket: a gateway that takes only the shared token, as a backend client.
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    socket.send(
      JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "n" } }),
    );
    socket.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as {
        id: string;
        method: string;
        params: Record<string, unknown> & {
          auth?: { token?: string };
          client?: { id?: string; mode?: string };
        };
      };
      upstream.wsFrames.push({ method: frame.method, params: frame.params });
      if (frame.method === "connect") {
        const ok =
          frame.params.auth?.token === upstream.shared &&
          frame.params.client?.id === "gateway-client" &&
          frame.params.client?.mode === "backend";
        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok,
            ...(ok ? { payload: {} } : { error: { message: "bad auth" } }),
          }),
        );
        return;
      }
      socket.send(
        JSON.stringify({
          type: "res",
          id: frame.id,
          ok: true,
          payload: { plan: { method: frame.method, params: frame.params } },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  resetWorkerEndpointForTest();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  upstream.listCalls.length = 0;
  upstream.invokeCalls.length = 0;
  upstream.wsFrames.length = 0;
  upstream.listStatus = 200;
  upstream.shared = SHARED;
  configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
});

const mcpUrl = () => `http://127.0.0.1:${port}${JARVIS_MCP_PATH}`;
const key = () => deriveWorkerTokenKey(SHARED);

async function httpClient(token: string): Promise<Client> {
  const client = new Client({ name: "parity", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl()), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

async function stdioClient(): Promise<Client> {
  const server = createJarvisToolsMcpServer({
    baseUrl: `http://127.0.0.1:${port}`,
    headers: { authorization: `Bearer ${SHARED}` },
    sessionKey: CORE_SESSION_KEY,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "parity", version: "1" });
  await client.connect(b);
  return client;
}

async function post(
  urlPath: string,
  body: unknown,
  headers: Record<string, string> = {},
  method = "POST",
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as unknown) : undefined };
}

describe("worker tokens", () => {
  it("bind a chat key, and refuse another chat's key, a tampered token and another gateway's key", () => {
    const token = mintWorkerToken(key(), CHAT);
    expect(verifyWorkerToken(key(), token)).toBe(CHAT);
    // Stable across a gateway restart: the key is derived again from the same secret.
    expect(verifyWorkerToken(deriveWorkerTokenKey(SHARED), token)).toBe(CHAT);
    const [prefix, , mac] = token.split(".");
    const forged = `${prefix}.${Buffer.from("agent:main:other").toString("base64url")}.${mac}`;
    expect(verifyWorkerToken(key(), forged)).toBeNull();
    expect(verifyWorkerToken(key(), `${token.slice(0, -2)}AA`)).toBeNull();
    expect(verifyWorkerToken(deriveWorkerTokenKey("another-gateway-secret"), token)).toBeNull();
    expect(verifyWorkerToken(key(), SHARED)).toBeNull();
    expect(verifyWorkerToken(key(), "")).toBeNull();
  });

  it("never carry the gateway secret", () => {
    const token = mintWorkerToken(key(), CHAT);
    expect(token).not.toContain(SHARED);
    expect(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()).toBe(CHAT);
  });
});

describe("the jarvis route: same tools and answers as the stdio server", () => {
  it("runs as the stdio server's session identity", () => {
    expect(DEFAULT_JARVIS_TOOLS_SESSION_KEY).toBe(CORE_SESSION_KEY);
  });

  it("lists the same tools", async () => {
    const viaHttp = await httpClient(mintWorkerToken(key(), CHAT));
    const viaStdio = await stdioClient();
    const a = await viaHttp.listTools();
    const b = await viaStdio.listTools();
    expect(a.tools).toEqual(b.tools);
    expect(a.tools.map((t) => t.name)).toEqual(["memory_search", "cron"]);
    // Both asked the upstream as the same identity, with the gateway's shared secret.
    expect(upstream.listCalls).toHaveLength(2);
    for (const call of upstream.listCalls) {
      expect(call).toEqual({ auth: `Bearer ${SHARED}`, sessionKey: CORE_SESSION_KEY });
    }
    expect(viaHttp.getServerVersion()?.name).toBe("jarvis");
    await viaHttp.close();
    await viaStdio.close();
  });

  it.each(["ok_array", "ok_string", "ok_object", "denied", "missing"])(
    "answers a call of kind %s as the stdio server does, with the same upstream request",
    async (tool) => {
      const viaHttp = await httpClient(mintWorkerToken(key(), CHAT));
      const viaStdio = await stdioClient();
      const args = { q: "x", n: 2 };
      const a = await viaHttp.callTool({ name: tool, arguments: args });
      const b = await viaStdio.callTool({ name: tool, arguments: args });
      expect(a).toEqual(b);
      expect(upstream.invokeCalls).toHaveLength(2);
      expect(upstream.invokeCalls[0]).toEqual(upstream.invokeCalls[1]);
      expect(upstream.invokeCalls[0]?.body).toEqual({ tool, args, sessionKey: CORE_SESSION_KEY });
      await viaHttp.close();
      await viaStdio.close();
    },
  );

  it("passes a failed upstream list on as an error, as the stdio server does", async () => {
    upstream.listStatus = 401;
    const viaHttp = await httpClient(mintWorkerToken(key(), CHAT));
    const viaStdio = await stdioClient();
    const a = await viaHttp.listTools().then(
      () => "listed",
      (err: Error) => err.message,
    );
    const b = await viaStdio.listTools().then(
      () => "listed",
      (err: Error) => err.message,
    );
    expect(a).toContain("gateway /tools/list failed: unauthorized");
    expect(b).toContain("gateway /tools/list failed: unauthorized");
    await viaHttp.close();
    await viaStdio.close();
  });
});

describe("the jarvis route refuses what is not a worker of this gateway", () => {
  const init = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  };

  it("without a token, with the gateway's own secret, or with another gateway's token", async () => {
    expect((await post(JARVIS_MCP_PATH, init)).status).toBe(401);
    expect((await post(JARVIS_MCP_PATH, init, { authorization: `Bearer ${SHARED}` })).status).toBe(
      401,
    );
    const foreign = mintWorkerToken(deriveWorkerTokenKey("other"), CHAT);
    expect((await post(JARVIS_MCP_PATH, init, { authorization: `Bearer ${foreign}` })).status).toBe(
      401,
    );
    expect(upstream.listCalls).toHaveLength(0);
  });

  it("from a browser page, even with a valid token", async () => {
    const token = mintWorkerToken(key(), CHAT);
    const res = await post(JARVIS_MCP_PATH, init, {
      authorization: `Bearer ${token}`,
      origin: "http://127.0.0.1:18793",
    });
    expect(res.status).toBe(403);
  });

  // FORK 2026-12-22 (bug id worker-route-unread-body): the rest of such a request stayed unread, so the next one on the same
  // connection got no answer.
  it("with a request over the size limit, and answers the next one on that connection", async () => {
    const send = (body: string) =>
      [
        `POST ${JARVIS_MCP_PATH} HTTP/1.1`,
        "Host: 127.0.0.1",
        `Authorization: Bearer ${mintWorkerToken(key(), CHAT)}`,
        `Content-Length: ${body.length}`,
        "",
        body,
      ].join("\r\n");
    const socket = net.connect(port, "127.0.0.1");
    let answers = "";
    socket.on("data", (data) => (answers += String(data)));
    socket.write(send("x".repeat(3_000_000)));
    socket.write(send('{"jsonrpc":"2.0","id":1,"method":"ping"}'));
    await vi
      .waitFor(() => expect(answers).toContain('"id":1'), { timeout: 4_000 })
      .finally(() => socket.destroy());
    expect(answers.match(/HTTP\/1\.1 \d+/g)).toEqual(["HTTP/1.1 413", "HTTP/1.1 200"]);
  });

  it("off loopback", () => {
    expect(isLoopbackPeer("127.0.0.1")).toBe(true);
    expect(isLoopbackPeer("::1")).toBe(true);
    expect(isLoopbackPeer("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackPeer("192.168.1.5")).toBe(false);
    expect(isLoopbackPeer("100.64.0.10")).toBe(false);
    expect(isLoopbackPeer("::ffff:10.0.0.1")).toBe(false);
    expect(isLoopbackPeer(undefined)).toBe(false);
  });

  it("answers GET with 405, a notification with 202, ping and unknown methods as JSON-RPC", async () => {
    const auth = { authorization: `Bearer ${mintWorkerToken(key(), CHAT)}` };
    expect((await post(JARVIS_MCP_PATH, undefined, auth, "GET")).status).toBe(405);
    expect(
      (await post(JARVIS_MCP_PATH, { jsonrpc: "2.0", method: "notifications/initialized" }, auth))
        .status,
    ).toBe(202);
    expect(
      (await post(JARVIS_MCP_PATH, { jsonrpc: "2.0", id: 7, method: "ping" }, auth)).json,
    ).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: {},
    });
    expect(
      (await post(JARVIS_MCP_PATH, { jsonrpc: "2.0", id: 8, method: "server/discover" }, auth))
        .json,
    ).toEqual({
      jsonrpc: "2.0",
      id: 8,
      error: { code: -32601, message: "Method not found" },
    });
  });

  // FORK 2026-12-22: `String()` throws on an object whose toString is not a function, and the request then got no answer.
  it.each([
    ["an object that cannot become a string", { toString: 1 }],
    ["a list", ["read"]],
    ["a number", 5],
    ["nothing", undefined],
  ])(
    "answers a tools/call whose name is %s with Invalid params, as the SDK does",
    async (_, name) => {
      const auth = { authorization: `Bearer ${mintWorkerToken(key(), CHAT)}` };
      const answer = await post(
        JARVIS_MCP_PATH,
        { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: {} } },
        auth,
      );
      expect(answer.status).toBe(200);
      expect(answer.json).toMatchObject({ jsonrpc: "2.0", id: 9, error: { code: -32602 } });
    },
    10_000,
  );

  it("answers an initialize whose version is not a string with the version it speaks", async () => {
    const auth = { authorization: `Bearer ${mintWorkerToken(key(), CHAT)}` };
    const ask = (protocolVersion: unknown) =>
      post(
        JARVIS_MCP_PATH,
        { jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion } },
        auth,
      );
    const usual = await ask("no-such-version");
    expect(usual.json).toMatchObject({ id: 10, result: { capabilities: { tools: {} } } });
    expect(await ask({ toString: 1 })).toEqual(usual);
  }, 10_000);
});

describe("a worker the bridge keeps across a gateway restart", () => {
  it("still reaches its tools with the token it was started with", async () => {
    const spawn = await workerMcpForSpawn(CHAT, "http");
    expect(spawn.ok).toBe(true);
    const token = spawn.ok ? (spawn.env.TC_MCP_TOKEN ?? "") : "";
    // The next gateway process: nothing carried over in memory, the same shared secret on disk.
    resetWorkerEndpointForTest();
    configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
    const client = await httpClient(token);
    expect((await client.listTools()).tools).toHaveLength(2);
    await client.close();
  });

  it("is refused once the gateway's secret changed (it needs a new spawn)", async () => {
    const token = mintWorkerToken(key(), CHAT);
    configureWorkerEndpoint({ port, authMode: "token", token: "rotated-secret" });
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    expect((await post(JARVIS_MCP_PATH, init, { authorization: `Bearer ${token}` })).status).toBe(
      401,
    );
  });
});

describe("the plan-call route", () => {
  const callRoute = (token: string, body: unknown) =>
    post(WORKER_RPC_PATH, body, { authorization: `Bearer ${token}` });

  it("sends a plan call for the worker's own chat to the gateway as tc-rpc does, with the shared token", async () => {
    const token = mintWorkerToken(key(), CHAT);
    const res = await callRoute(token, {
      method: "prefrontal.plan.step",
      params: { sessionKey: CHAT, stepIndex: 0, status: "done" },
    });
    expect(res.status).toBe(200);
    const answer = res.json as { code: number; out: string };
    expect(answer.code).toBe(0);
    expect(JSON.parse(answer.out)).toEqual({
      plan: {
        method: "prefrontal.plan.step",
        params: { sessionKey: CHAT, stepIndex: 0, status: "done" },
      },
    });
    const connect = upstream.wsFrames.find((f) => f.method === "connect");
    expect(connect?.params?.scopes).toEqual(["operator.admin"]);
    expect(JSON.stringify(res.json)).not.toContain(SHARED);
  });

  it("refuses a plan call for another chat and an unknown method before connecting (NOT_SENT)", async () => {
    const token = mintWorkerToken(key(), CHAT);
    const other = await callRoute(token, {
      method: "prefrontal.plan.set",
      params: { sessionKey: "agent:main:other" },
    });
    expect((other.json as { code: number }).code).toBe(3);
    const unknown = await callRoute(token, { method: "sessions.send", params: {} });
    expect((unknown.json as { code: number }).code).toBe(3);
    expect(upstream.wsFrames).toHaveLength(0);
  });

  // FORK 2026-12-22 (bug id worker-route-null-body): the handler threw, and the caller waited for an answer until its time was up.
  it("answers a body that is `null`", async () => {
    const token = mintWorkerToken(key(), CHAT);
    expect(await callRoute(token, null)).toMatchObject({ status: 200, json: { code: 3 } });
  });

  it("says that a call over the size limit was not sent, and why", async () => {
    const call = { method: "prefrontal.plan.set", params: { intent: "x".repeat(3_000_000) } };
    expect(await callRoute(mintWorkerToken(key(), CHAT), call)).toEqual({
      status: 200,
      json: { code: 3, err: expect.stringContaining("too large") },
    });
  });

  // FORK 2026-12-22 (bug id redaction-breaks-json)
  it("hands on an answer that is still JSON when the shared token is a number", async () => {
    upstream.shared = "123456";
    configureWorkerEndpoint({ port, authMode: "token", token: upstream.shared });
    const res = await callRoute(mintWorkerToken(deriveWorkerTokenKey(upstream.shared), CHAT), {
      method: "prefrontal.plan.set",
      params: { sessionKey: CHAT, count: 123456, note: "token 123456" },
    });
    const { out } = res.json as { out: string };
    expect(JSON.parse(out).plan.params).toEqual({
      sessionKey: CHAT,
      count: 123456,
      note: "token <redacted>",
    });
  });

  it("serves tc-rpc in a worker that has only its own token and the route URL (exit 0)", async () => {
    const token = mintWorkerToken(key(), CHAT);
    const params = JSON.stringify({ sessionKey: CHAT, intent: "i", steps: [{ title: "a" }] });
    const run = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [TC_RPC, "prefrontal.plan.set", params],
        {
          env: {
            PATH: process.env.PATH,
            TC_RPC_URL: `http://127.0.0.1:${port}${WORKER_RPC_PATH}`,
            TC_MCP_TOKEN: token,
          },
        },
        (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr }),
      );
    });
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout).plan.method).toBe("prefrontal.plan.set");
  });

  it("makes tc-rpc exit NOT_SENT with a token of another gateway, without printing it", async () => {
    const token = mintWorkerToken(deriveWorkerTokenKey("other"), CHAT);
    const run = await new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [TC_RPC, "health"],
        {
          env: {
            PATH: process.env.PATH,
            TC_RPC_URL: `http://127.0.0.1:${port}${WORKER_RPC_PATH}`,
            TC_MCP_TOKEN: token,
          },
        },
        (err, _stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stderr }),
      );
    });
    expect(run.code).toBe(3);
    expect(run.stderr).toContain("HTTP 401");
    expect(run.stderr).not.toContain(token);
  });
});

describe("what a worker spawn gets", () => {
  it("the HTTP entry and its own token once the probe passed", async () => {
    const spawn = await workerMcpForSpawn(CHAT, "http");
    expect(spawn.ok).toBe(true);
    if (!spawn.ok) {
      return;
    }
    expect(spawn.args[0]).toBe("--mcp-config");
    const config = JSON.parse(spawn.args[1] ?? "{}") as {
      mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }>;
    };
    expect(config.mcpServers.jarvis).toEqual({
      type: "http",
      url: mcpUrl(),
      headers: { Authorization: "Bearer ${TC_MCP_TOKEN}" },
    });
    // No secret on the command line, which every user can read.
    expect(spawn.args.join(" ")).not.toContain("tcw1.");
    expect(verifyWorkerToken(key(), spawn.env.TC_MCP_TOKEN ?? "")).toBe(CHAT);
    expect(spawn.env.TC_RPC_URL).toBe(`http://127.0.0.1:${port}${WORKER_RPC_PATH}`);
    expect(Object.values(spawn.env).join(" ")).not.toContain(SHARED);
    expect(buildWorkerMcpConfig(port)).toBe(spawn.args[1]);
  });

  it("nothing, with the reason, when the probe fails, the mode is stdio, or the gateway has no secret", async () => {
    upstream.listStatus = 401;
    configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
    const failed = await workerMcpForSpawn(CHAT, "http");
    expect(failed).toEqual({ ok: false, reason: expect.stringContaining("tools/list failed") });
    // A failed probe is remembered for a while rather than asked again at every spawn.
    upstream.listStatus = 200;
    expect((await probeWorkerEndpoint()).ok).toBe(false);
    expect((await probeWorkerEndpoint(Date.now() + 61_000)).ok).toBe(true);

    expect(await workerMcpForSpawn(CHAT, "stdio")).toEqual({
      ok: false,
      reason: expect.stringContaining("stdio"),
    });
    configureWorkerEndpoint({ port, authMode: "none" });
    expect(await workerMcpForSpawn(CHAT, "http")).toEqual({
      ok: false,
      reason: expect.stringContaining("no shared token"),
    });
    configureWorkerEndpoint({ port: 1, authMode: "token", token: SHARED });
    expect(await workerMcpForSpawn(CHAT, "http")).toEqual({
      ok: false,
      reason: expect.stringContaining("probe"),
    });
  });

  it("reads the mode from the env first", () => {
    expect(resolveWorkerMcpMode(undefined, {})).toBe("http");
    expect(resolveWorkerMcpMode("stdio", {})).toBe("stdio");
    expect(resolveWorkerMcpMode("http", { TINKERCLAW_WORKER_MCP: "stdio" })).toBe("stdio");
    expect(resolveWorkerMcpMode("stdio", { TINKERCLAW_WORKER_MCP: "http" })).toBe("http");
  });
});

// FORK 2026-12-08 (bug-log `worker-mcp-never-armed`): gateway_start comes only after every channel
// and sidecar started, up to 78 s after the server listens on the reference host. A spawn in that
// window arms the endpoint from the gateway config (index.ts sets the resolver), once.
describe("a spawn before gateway_start", () => {
  beforeEach(() => {
    resetWorkerEndpointForTest();
  });
  afterEach(() => {
    resetWorkerEndpointForTest();
  });

  it("with no resolver starts the stdio helper and says the gateway has not configured it", async () => {
    expect(await workerMcpForSpawn(CHAT, "http")).toEqual({
      ok: false,
      reason: "the gateway has not configured the worker endpoint yet",
    });
  });

  it("arms the endpoint from the gateway config, once, and the worker gets the HTTP entry", async () => {
    let calls = 0;
    setWorkerEndpointResolver(async () => {
      calls += 1;
      return { port, authMode: "token", token: SHARED };
    });
    const first = await workerMcpForSpawn(CHAT, "http");
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(verifyWorkerToken(key(), first.env.TC_MCP_TOKEN ?? "")).toBe(CHAT);
      expect(first.env.TC_RPC_URL).toBe(`http://127.0.0.1:${port}${WORKER_RPC_PATH}`);
    }
    expect((await workerMcpForSpawn("agent:main:other", "http")).ok).toBe(true);
    expect(calls).toBe(1);
    // The probe really went through the route to the upstream list.
    expect(upstream.listCalls.length).toBeGreaterThan(0);
  });

  it("never overrides what gateway_start configured", async () => {
    let calls = 0;
    setWorkerEndpointResolver(async () => {
      calls += 1;
      return { port: 1, authMode: "token", token: "another-secret" };
    });
    configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
    const spawn = await workerMcpForSpawn(CHAT, "http");
    expect(spawn.ok).toBe(true);
    expect(calls).toBe(0);
  });

  it("a config with no usable endpoint leaves the stdio helper, with the reason", async () => {
    setWorkerEndpointResolver(async () => {
      throw new Error("no gateway config");
    });
    expect(await workerMcpForSpawn(CHAT, "http")).toEqual({
      ok: false,
      reason: expect.stringContaining("no gateway config"),
    });
    resetWorkerEndpointForTest();
    setWorkerEndpointResolver(async () => ({ port, authMode: "none" }));
    expect(await workerMcpForSpawn(CHAT, "http")).toEqual({
      ok: false,
      reason: expect.stringContaining("no shared token"),
    });
  });

  it("the stdio mode never runs the resolver", async () => {
    let calls = 0;
    setWorkerEndpointResolver(async () => {
      calls += 1;
      return { port, authMode: "token", token: SHARED };
    });
    expect((await workerMcpForSpawn(CHAT, "stdio")).ok).toBe(false);
    expect(calls).toBe(0);
  });
});

// FORK 2026-12-22 (bug-log `worker-route-off-until-first-spawn`): a worker the bridge adopts at boot
// carries on with its old token and spawns nothing, so its first request has to arm the endpoint.
describe("a request of an adopted worker before gateway_start and before any spawn", () => {
  const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const PLAN_GET = { method: "prefrontal.plan.get", params: { sessionKey: CHAT } };
  /** The token the worker was started with, by the gateway that is gone. */
  const auth = () => ({ authorization: `Bearer ${mintWorkerToken(key(), CHAT)}` });
  let calls: number;

  beforeEach(() => {
    resetWorkerEndpointForTest();
    calls = 0;
  });
  afterEach(() => {
    resetWorkerEndpointForTest();
  });

  it("reaches the gateway's tools and the plan calls", async () => {
    setWorkerEndpointResolver(async () => {
      calls += 1;
      return { port, authMode: "token", token: SHARED };
    });
    const tools = await post(JARVIS_MCP_PATH, LIST, auth());
    expect(tools.status).toBe(200);
    expect((tools.json as { result: { tools: unknown[] } }).result.tools).toHaveLength(2);
    const plan = await post(WORKER_RPC_PATH, PLAN_GET, auth());
    expect(plan).toMatchObject({ status: 200, json: { code: 0 } });
    expect(upstream.wsFrames.map((f) => f.method)).toEqual(["connect", "prefrontal.plan.get"]);
    expect(calls).toBe(1);
  });

  it("waits with the others while the first one reads the config, which is read once", async () => {
    let answer: () => void = () => undefined;
    const read = new Promise<void>((resolve) => {
      answer = resolve;
    });
    setWorkerEndpointResolver(async () => {
      calls += 1;
      await read;
      return { port, authMode: "token", token: SHARED };
    });
    const requests = [
      post(JARVIS_MCP_PATH, LIST, auth()),
      post(WORKER_RPC_PATH, PLAN_GET, auth()),
      post(JARVIS_MCP_PATH, LIST, auth()),
    ];
    await vi.waitFor(() => expect(calls).toBe(1));
    answer();
    expect((await Promise.all(requests)).map((r) => r.status)).toEqual([200, 200, 200]);
    expect(calls).toBe(1);
  });

  it("is refused with the reason when the config gives no endpoint, which is asked once, and served from gateway_start on", async () => {
    setWorkerEndpointResolver(async () => {
      calls += 1;
      throw new Error("no gateway config");
    });
    for (const path of [WORKER_RPC_PATH, JARVIS_MCP_PATH, WORKER_RPC_PATH]) {
      expect(await post(path, PLAN_GET, auth())).toEqual({
        status: 503,
        json: { error: "the gateway config gave no worker endpoint: no gateway config" },
      });
    }
    expect(calls).toBe(1);
    configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
    expect(await post(WORKER_RPC_PATH, PLAN_GET, auth())).toMatchObject({
      status: 200,
      json: { code: 0 },
    });
  });

  it("goes by gateway_start when that comes while the config is being read", async () => {
    let answer: () => void = () => undefined;
    const read = new Promise<void>((resolve) => {
      answer = resolve;
    });
    setWorkerEndpointResolver(async () => {
      calls += 1;
      await read;
      return { port: 1, authMode: "token", token: "another-secret" };
    });
    const request = post(WORKER_RPC_PATH, PLAN_GET, auth());
    await vi.waitFor(() => expect(calls).toBe(1));
    configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
    answer();
    expect(await request).toMatchObject({ status: 200, json: { code: 0 } });
  });

  it("is still refused without a token of this gateway, and a browser page does not even arm it", async () => {
    setWorkerEndpointResolver(async () => {
      calls += 1;
      return { port, authMode: "token", token: SHARED };
    });
    const page = await post(JARVIS_MCP_PATH, LIST, { ...auth(), origin: "http://127.0.0.1:18793" });
    expect(page.status).toBe(403);
    expect(calls).toBe(0);
    const foreign = mintWorkerToken(deriveWorkerTokenKey("other"), CHAT);
    const res = await post(JARVIS_MCP_PATH, LIST, { authorization: `Bearer ${foreign}` });
    expect(res.status).toBe(401);
    expect(upstream.listCalls).toHaveLength(0);
  });
});
