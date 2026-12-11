import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type RawData } from "ws";
import { CodexAppServerClient } from "./client.js";
import { createWebSocketTransport } from "./transport-websocket.js";

describe("Codex app-server websocket transport", () => {
  const clients: CodexAppServerClient[] = [];
  const servers: WebSocketServer[] = [];

  afterEach(async () => {
    for (const client of clients) {
      client.close();
    }
    clients.length = 0;
    await Promise.all(
      servers.splice(0).map((server) => {
        for (const socket of server.clients) {
          socket.terminate();
        }
        return new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }),
    );
  });

  it("can speak JSON-RPC over websocket transport", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    const authHeaders: Array<string | undefined> = [];
    server.on("connection", (socket, request) => {
      authHeaders.push(request.headers.authorization);
      socket.on("message", (data) => {
        const message = JSON.parse(rawDataToText(data)) as { id?: number; method?: string };
        if (message.method === "initialize") {
          socket.send(
            JSON.stringify({ id: message.id, result: { userAgent: "openclaw/0.125.0" } }),
          );
          return;
        }
        if (message.method === "model/list") {
          socket.send(JSON.stringify({ id: message.id, result: { data: [] } }));
        }
      });
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected websocket test server port");
    }
    const client = CodexAppServerClient.start({
      transport: "websocket",
      url: `ws://127.0.0.1:${address.port}`,
      authToken: "secret",
    });
    clients.push(client);

    await expect(client.initialize()).resolves.toBeUndefined();
    await expect(client.request("model/list", {})).resolves.toEqual({ data: [] });
    expect(authHeaders).toEqual(["Bearer secret"]);
  });

  // FORK 2026-12-08 (offload v2): the app-server is its own systemd unit, so a turn can start while
  // it restarts. A refused connect is retried until the deadline; frames written meanwhile wait.
  it("retries a refused connect until the restarted server listens", async () => {
    const port = await freePort();
    const transport = createWebSocketTransport(
      {
        transport: "websocket",
        command: "codex",
        args: [],
        url: `ws://127.0.0.1:${port}`,
        headers: {},
      },
      { connectDeadlineMs: 5_000 },
    );
    const exits: unknown[] = [];
    transport.once("exit", (...args) => exits.push(args));
    transport.stdin.write(`${JSON.stringify({ id: 1, method: "initialize" })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const server = new WebSocketServer({ host: "127.0.0.1", port });
    servers.push(server);
    const received = new Promise<string>((resolve) =>
      server.on("connection", (socket) =>
        socket.once("message", (data) => resolve(rawDataToText(data))),
      ),
    );
    await expect(received).resolves.toContain('"initialize"');
    expect(exits).toEqual([]);
    transport.kill?.();
  });

  it("gives up after the connect deadline and reports the exit", async () => {
    const port = await freePort();
    const transport = createWebSocketTransport(
      {
        transport: "websocket",
        command: "codex",
        args: [],
        url: `ws://127.0.0.1:${port}`,
        headers: {},
      },
      { connectDeadlineMs: 300 },
    );
    const errors: unknown[] = [];
    transport.once("error", (error) => errors.push(error));
    const exited = new Promise<void>((resolve) => transport.once("exit", () => resolve()));
    await expect(exited).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(transport.killed).toBe(true);
  });

  it("ends a pending retry when killed", async () => {
    const port = await freePort();
    const transport = createWebSocketTransport(
      {
        transport: "websocket",
        command: "codex",
        args: [],
        url: `ws://127.0.0.1:${port}`,
        headers: {},
      },
      { connectDeadlineMs: 60_000 },
    );
    const exited = new Promise<void>((resolve) => transport.once("exit", () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 150));
    transport.kill?.();
    await expect(exited).resolves.toBeUndefined();
  });

  it("closes the client when the server drops an open connection", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    server.on("connection", (socket) => {
      socket.on("message", (data) => {
        const message = JSON.parse(rawDataToText(data)) as { id?: number; method?: string };
        if (message.method === "initialize") {
          socket.send(
            JSON.stringify({ id: message.id, result: { userAgent: "openclaw/0.172.0" } }),
          );
          return;
        }
        if (message.method === "thread/start") {
          socket.terminate();
        }
      });
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected websocket test server port");
    }
    const client = CodexAppServerClient.start({
      transport: "websocket",
      url: `ws://127.0.0.1:${address.port}`,
    });
    clients.push(client);
    const closed = new Promise<void>((resolve) => client.addCloseHandler(() => resolve()));
    await client.initialize();
    await expect(client.request("thread/start", {})).rejects.toThrow(/exited|closed/);
    await expect(closed).resolves.toBeUndefined();
  });
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") {
    throw new Error("expected a free port");
  }
  return address.port;
}

function rawDataToText(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(data)).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}
