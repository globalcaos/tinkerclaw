/**
 * A stand-in for the REAL gateway behind real-proxy.mjs (2026-12-06), so the scratch door and the
 * live choice-tap driver can be tried on a machine with no gateway. It speaks the upstream side of
 * the protocol: the connect handshake (and keeps what the proxy asked for), `chat.history` and
 * `sessions.list` from what it holds, `sessions.subscribe`, and `chat.send`, which it answers like
 * the gateway (ack `{runId, status: "started"}`) and then plays a scripted agent: a prompt holding a
 * ```choices block is answered with that block, streamed in pieces so the fence is open for a while;
 * anything else is answered "ok". Both turns land in its history with the page's idempotencyKey.
 * Binds to 127.0.0.1 only and connects to nothing.
 *
 * Control (HTTP, same port): GET /__fake/log   every request it got, and the connect params.
 *                            POST /__fake/reset forgets the log (not the history).
 *
 * Usage: node fake-gateway.mjs --port 0 --port-file <file> [--step-ms 400]
 */
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../../package.json", import.meta.url));
const { WebSocketServer } = require("ws");
const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []),
);
const STEP_MS = Number(args["step-ms"] ?? 400);

const history = new Map();
let log = { connects: [], requests: [] };
let rowN = 0;
const sockets = new Set();
const seqOf = new WeakMap();
const emit = (event, payload) => {
  for (const ws of sockets) {
    const seq = (seqOf.get(ws) ?? 0) + 1;
    seqOf.set(ws, seq);
    ws.send(JSON.stringify({ type: "event", event, payload, seq }));
  }
};
const row = (role, text, extra = {}) => ({
  role,
  content: [{ type: "text", text }],
  timestamp: Date.now(),
  __openclaw: { id: `fake-${++rowN}`, seq: rowN },
  ...extra,
});

/** The scripted agent: the choices block it was asked for, in pieces, or "ok". */
function play(sessionKey, runId, prompt) {
  const fence = /```choices\n[\s\S]*?\n```/.exec(prompt);
  const reply = fence ? fence[0] : "ok";
  const cut = fence ? [12, Math.floor(reply.length / 2), reply.length - 2, reply.length] : [2];
  cut.forEach((end, i) =>
    setTimeout(
      () => {
        const message = {
          role: "assistant",
          content: [{ type: "text", text: reply.slice(0, end) }],
        };
        if (i < cut.length - 1 || !fence) {
          emit("chat", {
            runId,
            sessionKey,
            seq: i + 1,
            state: "delta",
            message: { ...message, timestamp: Date.now() },
          });
        }
        if (i === cut.length - 1) {
          const final = row("assistant", reply);
          history.get(sessionKey).push(final);
          emit("chat", { runId, sessionKey, seq: i + 2, state: "final", message: final });
        }
      },
      STEP_MS * (i + 1),
    ),
  );
}

function answer(method, params) {
  if (method === "chat.history") {
    return { sessionKey: params?.sessionKey, messages: history.get(params?.sessionKey) ?? [] };
  }
  if (method === "sessions.list") {
    return { sessions: [...history.keys()].map((key) => ({ key, updatedAt: Date.now() })) };
  }
  if (method === "sessions.subscribe") {
    return {};
  }
  if (method === "chat.send") {
    const { sessionKey, message, idempotencyKey } = params ?? {};
    if (!history.has(sessionKey)) history.set(sessionKey, []);
    history.get(sessionKey).push(row("user", String(message), { idempotencyKey }));
    play(sessionKey, idempotencyKey, String(message));
    return { runId: idempotencyKey, status: "started" };
  }
  throw new Error(`fake gateway: ${method} not served`);
}

const server = createServer((req, res) => {
  const json = (body) =>
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.url === "/__fake/log") return json(log);
  if (req.url === "/__fake/reset") {
    log = { connects: [], requests: [] };
    return json({});
  }
  res.writeHead(404).end();
});
const wss = new WebSocketServer({ server });
wss.on("connection", (ws, req) => {
  ws.send(
    JSON.stringify({
      type: "event",
      event: "connect.challenge",
      payload: { nonce: "n", ts: Date.now() },
    }),
  );
  ws.on("close", () => sockets.delete(ws));
  ws.on("message", (raw) => {
    const f = JSON.parse(String(raw));
    if (f.type !== "req") return;
    if (f.method === "connect") {
      log.connects.push({ params: f.params, authorization: req.headers.authorization ?? null });
      sockets.add(ws);
      ws.send(
        JSON.stringify({
          type: "res",
          id: f.id,
          ok: true,
          payload: { type: "hello-ok", protocol: 3 },
        }),
      );
      return;
    }
    log.requests.push({ method: f.method, params: f.params });
    try {
      ws.send(
        JSON.stringify({ type: "res", id: f.id, ok: true, payload: answer(f.method, f.params) }),
      );
    } catch (e) {
      ws.send(
        JSON.stringify({
          type: "res",
          id: f.id,
          ok: false,
          error: { code: "UNAVAILABLE", message: String(e.message) },
        }),
      );
    }
  });
});
server.listen(Number(args.port ?? 0), "127.0.0.1", () => {
  const { port } = server.address();
  if (args["port-file"]) writeFileSync(args["port-file"], String(port));
  console.log(`fake gateway on ws://127.0.0.1:${port}`);
});
