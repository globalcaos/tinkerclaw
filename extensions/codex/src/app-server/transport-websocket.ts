import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import WebSocket, { type RawData } from "ws";
import type { CodexAppServerStartOptions } from "./config.js";
import type { CodexAppServerTransport } from "./transport.js";

/**
 * FORK 2026-12-08 (offload v2, lane G): the app-server is a long-lived user unit
 * (`codex-app-server.service`), no longer a child of the gateway, so this socket can find it
 * restarting. A connect that is refused or reset BEFORE the socket opens is retried until this
 * deadline; after it opens, a drop closes the client, and the next turn opens a new one
 * (shared-client.ts clears itself on close). Nothing is retried after open: a request already on a
 * dead socket may have reached the server, and only the turn can decide what to do about it.
 */
export const CODEX_WEBSOCKET_CONNECT_DEADLINE_MS = 15_000;
const CODEX_WEBSOCKET_HANDSHAKE_TIMEOUT_MS = 10_000;
const CODEX_WEBSOCKET_RETRY_DELAYS_MS = [100, 250, 500, 1_000] as const;
const RETRYABLE_CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOENT",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);

export type CodexWebSocketTransportDeps = {
  connectDeadlineMs?: number;
  now?: () => number;
};

export function createWebSocketTransport(
  options: CodexAppServerStartOptions,
  deps: CodexWebSocketTransportDeps = {},
): CodexAppServerTransport {
  if (!options.url) {
    throw new Error(
      "codex app-server websocket transport requires plugins.entries.codex.config.appServer.url",
    );
  }
  const url = options.url;
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.connectDeadlineMs ?? CODEX_WEBSOCKET_CONNECT_DEADLINE_MS);
  const events = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const headers = {
    ...options.headers,
    ...(options.authToken ? { Authorization: `Bearer ${options.authToken}` } : {}),
  };
  const pendingFrames: string[] = [];
  let socket: WebSocket | undefined;
  let opened = false;
  let killed = false;
  let exited = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const emitExit = (code: unknown, reason: string) => {
    if (exited) {
      return;
    }
    exited = true;
    killed = true;
    events.emit("exit", code, reason);
  };

  const connect = () => {
    const current = new WebSocket(url, {
      headers,
      handshakeTimeout: CODEX_WEBSOCKET_HANDSHAKE_TIMEOUT_MS,
      // Loopback JSON-RPC: compression only spends CPU on the Pi.
      perMessageDeflate: false,
    });
    socket = current;
    let failedBeforeOpen = false;
    current.once("open", () => {
      if (killed) {
        current.terminate();
        return;
      }
      opened = true;
      // `initialize` can be written before the WebSocket open event fires. Buffer
      // whole JSON-RPC frames so stdio and websocket transports share call timing.
      for (const frame of pendingFrames.splice(0)) {
        current.send(frame);
      }
    });
    current.on("error", (error: Error & { code?: string }) => {
      if (opened) {
        events.emit("error", error);
        return;
      }
      failedBeforeOpen = true;
      const retryable = RETRYABLE_CONNECT_CODES.has(error.code ?? "");
      if (!killed && retryable && now() < deadline) {
        const delay =
          CODEX_WEBSOCKET_RETRY_DELAYS_MS[
            Math.min(attempt, CODEX_WEBSOCKET_RETRY_DELAYS_MS.length - 1)
          ];
        attempt += 1;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          if (!killed) {
            connect();
          }
        }, delay);
        retryTimer.unref?.();
        return;
      }
      if (!killed) {
        events.emit("error", error);
      }
      emitExit(null, error.message);
    });
    current.once("close", (code, reason) => {
      if (!opened) {
        // A refused, rejected or aborted connect: ws emits `error` first, and the handler above
        // already chose between a retry and the end. Only a close with no error ends it here.
        if (!failedBeforeOpen) {
          emitExit(code, reason.toString("utf8"));
        }
        return;
      }
      emitExit(code, reason.toString("utf8"));
    });
    current.on("message", (data) => {
      const text = websocketFrameToText(data);
      stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    });
  };

  const sendFrame = (frame: string) => {
    const trimmed = frame.trim();
    if (!trimmed) {
      return;
    }
    if (opened && socket?.readyState === WebSocket.OPEN) {
      socket.send(trimmed);
      return;
    }
    pendingFrames.push(trimmed);
  };

  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      for (const frame of chunk.toString("utf8").split("\n")) {
        sendFrame(frame);
      }
      callback();
    },
  });

  connect();

  return {
    stdin,
    stdout,
    stderr,
    get killed() {
      return killed;
    },
    kill: () => {
      killed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      const current = socket;
      if (!current) {
        emitExit(null, "killed");
        return;
      }
      if (current.readyState === WebSocket.CLOSED) {
        emitExit(null, "killed");
        return;
      }
      if (current.readyState === WebSocket.OPEN) {
        current.close();
        return;
      }
      // CONNECTING or CLOSING: abort the handshake; its close event (or this) ends the transport.
      current.terminate();
      if (!opened) {
        emitExit(null, "killed");
      }
    },
    once: (event, listener) => events.once(event, listener),
    off: (event, listener) => events.off(event, listener),
  };
}

function websocketFrameToText(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}
