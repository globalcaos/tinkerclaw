// FORK 2026-12-08 (offload v2, lane G) — the LEAN native hook relay.
//
// WHY. Codex runs one hook command per tool call event (PreToolUse, PostToolUse, Stop) and waits for
// its answer. Until now that command was the whole TinkerClaw CLI (`openclaw hooks relay …`), which
// on the reference Pi took 16-18 s wall, 9.4-9.8 CPU-s and 340 MB just to load (measured
// 2026-12-08, `hooks relay --help`), so it could never answer inside codex's 5 s hook timeout:
// every relayed `before_tool_call` refusal was lost, and each tool call paid two CLI starts.
//
// WHAT. The gateway listens on a user-only unix socket and writes, beside it, a client script on
// Node built-ins only. The hook command runs that client: it sends one JSON line (provider, relay
// id, event, raw payload), the gateway answers through the same `invokeNativeHookRelay` the
// `nativeHook.invoke` RPC uses, and the client prints the answer.
//
// The deadline includes client startup. A missed deadline, missing socket or unknown
// registration must produce the same refusal. A late answer cannot authorize a call.
//
// AUTH. The socket lives in a 0700 directory under $XDG_RUNTIME_DIR and is itself 0600: only the
// owner's processes reach it, and those can already read the gateway token in the config. The
// relay id stays the per-run capability, as on the RPC path.
//
// One owner: the request handling is `invokeNativeHookRelay` (native-hook-relay.ts); this module
// only carries bytes. The client is generated from this file at gateway start, so it always
// matches the gateway that serves it.

import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const NATIVE_HOOK_RELAY_SOCKET_MAX_REQUEST_BYTES = 2 * 1024 * 1024;

export type NativeHookRelaySocketAnswer = { stdout: string; stderr: string; exitCode: number };

export type NativeHookRelaySocketDeps = {
  invoke: (params: {
    provider: unknown;
    relayId: unknown;
    event: unknown;
    rawPayload: unknown;
  }) => Promise<NativeHookRelaySocketAnswer>;
  /** The answer the client prints, per event, when the gateway cannot be reached. */
  fallbacks: Record<string, NativeHookRelaySocketAnswer>;
  env?: NodeJS.ProcessEnv;
  pid?: number;
  /** Told after every answer, with its timing, so the owner can log refusals and late answers. */
  onServed?: (served: NativeHookRelaySocketServed) => void;
};

/** One answered request. Client times are this host's clock, so they compare with ours. */
export type NativeHookRelaySocketServed = {
  provider: unknown;
  relayId: unknown;
  event: unknown;
  ok: boolean;
  error?: string;
  /** When the hook client process started (its deadline counts from here); absent from old clients. */
  clientStartedAt?: number;
  /** When the client wrote the request; absent from old clients. */
  sentAt?: number;
  receivedAt: number;
  answeredAt: number;
};

export type NativeHookRelaySocketHandle = {
  socketPath: string;
  clientPath: string;
  close: () => void;
};

let current: NativeHookRelaySocketHandle | undefined;
let failure: string | undefined;

/** The 0700 directory holding the socket and its client. `OPENCLAW_NATIVE_HOOK_RELAY_DIR` overrides. */
export function resolveNativeHookRelaySocketDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OPENCLAW_NATIVE_HOOK_RELAY_DIR?.trim();
  if (override) {
    return override;
  }
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return path.join(runtimeDir || path.join(os.tmpdir(), `openclaw-${uid}`), "openclaw-hook-relay");
}

/** `cli` keeps the old `openclaw hooks relay` command (the kill switch); anything else = socket. */
export function nativeHookRelaySocketEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENCLAW_NATIVE_HOOK_RELAY_TRANSPORT?.trim().toLowerCase() !== "cli";
}

/**
 * Start the socket once per gateway process. Undefined when it cannot start (no unix sockets, a
 * directory we cannot own): the caller then builds the CLI command as before.
 */
export function ensureNativeHookRelaySocket(
  deps: NativeHookRelaySocketDeps,
): NativeHookRelaySocketHandle | undefined {
  if (current) {
    return current;
  }
  if (failure || process.platform === "win32") {
    return undefined;
  }
  try {
    const dir = resolveNativeHookRelaySocketDir(deps.env);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (
      !stat.isDirectory() ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())
    ) {
      throw new Error(`${dir} is not a directory owned by this user`);
    }
    fs.chmodSync(dir, 0o700);
    const socketPath = path.join(dir, `relay-${deps.pid ?? process.pid}.sock`);
    const clientSource = renderNativeHookRelayClientSource(deps.fallbacks);
    const clientHash = createHash("sha256").update(clientSource).digest("hex").slice(0, 12);
    const clientPath = path.join(dir, `relay-client-${clientHash}.mjs`);
    if (!fs.existsSync(clientPath)) {
      const tmp = `${clientPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, clientSource, { mode: 0o600 });
      fs.renameSync(tmp, clientPath);
    }
    fs.rmSync(socketPath, { force: true });
    const server = net.createServer((socket) => serveConnection(socket, deps));
    server.on("error", (error) => {
      failure = error instanceof Error ? error.message : String(error);
      if (current?.socketPath === socketPath) {
        current = undefined;
      }
    });
    server.listen(socketPath, () => {
      try {
        fs.chmodSync(socketPath, 0o600);
      } catch {
        // The 0700 directory already keeps other users out.
      }
    });
    server.unref();
    const cleanup = () => {
      try {
        fs.rmSync(socketPath, { force: true });
      } catch {
        // best effort at exit
      }
    };
    process.once("exit", cleanup);
    current = {
      socketPath,
      clientPath,
      close: () => {
        process.off("exit", cleanup);
        server.close();
        cleanup();
        if (current?.socketPath === socketPath) {
          current = undefined;
        }
      },
    };
    return current;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    return undefined;
  }
}

function serveConnection(socket: net.Socket, deps: NativeHookRelaySocketDeps): void {
  const served = (
    request: {
      provider?: unknown;
      relayId?: unknown;
      event?: unknown;
      clientStartedAt?: unknown;
      sentAt?: unknown;
    },
    receivedAt: number,
    ok: boolean,
    error?: string,
  ) => {
    if (!deps.onServed) {
      return;
    }
    const time = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) ? value : undefined;
    try {
      deps.onServed({
        provider: request.provider,
        relayId: request.relayId,
        event: request.event,
        ok,
        error,
        clientStartedAt: time(request.clientStartedAt),
        sentAt: time(request.sentAt),
        receivedAt,
        answeredAt: Date.now(),
      });
    } catch {
      // A logging failure must never change an answer that has already gone out.
    }
  };
  let buffered = "";
  let answered = false;
  socket.setEncoding("utf8");
  const answer = (payload: unknown) => {
    if (answered) {
      return;
    }
    answered = true;
    socket.end(`${JSON.stringify(payload)}\n`);
  };
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk: string) => {
    if (answered) {
      return;
    }
    buffered += chunk;
    if (buffered.length > NATIVE_HOOK_RELAY_SOCKET_MAX_REQUEST_BYTES) {
      answer({ ok: false, error: "native hook relay request too large" });
      return;
    }
    const newline = buffered.indexOf("\n");
    if (newline < 0) {
      return;
    }
    const receivedAt = Date.now();
    let request: {
      provider?: unknown;
      relayId?: unknown;
      event?: unknown;
      rawPayload?: unknown;
      clientStartedAt?: unknown;
      sentAt?: unknown;
    };
    try {
      request = JSON.parse(buffered.slice(0, newline)) as typeof request;
    } catch {
      answer({ ok: false, error: "native hook relay request is not JSON" });
      return;
    }
    void deps
      .invoke({
        provider: request.provider,
        relayId: request.relayId,
        event: request.event,
        rawPayload: request.rawPayload,
      })
      .then(
        (response) => {
          answer({ ok: true, response });
          served(request, receivedAt, true);
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          answer({ ok: false, error: message });
          served(request, receivedAt, false, message);
        },
      );
  });
}

/** The client the hook command runs. Node built-ins only; generated so it matches this gateway. */
export function renderNativeHookRelayClientSource(
  fallbacks: Record<string, NativeHookRelaySocketAnswer>,
): string {
  return `// Written by the TinkerClaw gateway (src/agents/harness/native-hook-relay-socket.ts). Do not edit.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
const FALLBACK = ${JSON.stringify(fallbacks)};
const MAX_STDIN_BYTES = 1024 * 1024;
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf("--" + name);
  return i >= 0 ? args[i + 1] : undefined;
};
const socketPath = opt("socket");
const provider = opt("provider");
const relayId = opt("relay-id");
const event = opt("event");
const parsedTimeout = Number(opt("timeout"));
const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? Math.floor(parsedTimeout) : 5000;
// The deadline counts from this process's start, node's own boot included: the hook runner's
// timeout started when it spawned us, not when our code began to run.
const startedAt = Date.now() - Math.round(process.uptime() * 1000);
const deadline = startedAt + timeoutMs;
const finish = (r) => {
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  process.exitCode = Number.isInteger(r.exitCode) ? r.exitCode : 0;
};
const fallback = (why) => {
  process.stderr.write("native hook relay unavailable: " + why + "\\n");
  finish(FALLBACK[event] ?? { stdout: "", stderr: "", exitCode: 0 });
};
const denyOnTimeout = () => {
  const line = new Date().toISOString() + " " + provider + " " + event + " relay=" + relayId + " waited_ms=" + (Date.now() - startedAt) + " answer=deny (gateway did not answer in time)";
  process.stderr.write("native hook relay timed out; denied: " + line + "\\n");
  try {
    if (socketPath) fs.appendFileSync(path.join(path.dirname(socketPath), "relay-timeouts.log"), line + "\\n", { mode: 0o600 });
  } catch {}
  fallback("deadline exceeded");
};
const readStdin = async () => {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_STDIN_BYTES) throw new Error("native hook input exceeds " + MAX_STDIN_BYTES + " bytes");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};
const askOnce = (line) =>
  new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buf = "";
    let done = false;
    const settle = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      fn(value);
    };
    const timer = setTimeout(() => {
      const e = new Error("timed out");
      e.code = "RELAY_TIMEOUT";
      settle(reject, e);
    }, Math.max(1, deadline - Date.now()));
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(line() + "\\n"));
    sock.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\\n");
      if (nl < 0) return;
      try {
        settle(resolve, JSON.parse(buf.slice(0, nl)));
      } catch (e) {
        settle(reject, e);
      }
    });
    sock.on("error", (e) => settle(reject, e));
    sock.on("close", () => settle(reject, new Error("closed without an answer")));
  });
try {
  const raw = await readStdin();
  const input = raw.trim() ? JSON.parse(raw) : null;
  if (!socketPath || !provider || !relayId || !event) throw new Error("missing --socket/--provider/--relay-id/--event");
  const request = { provider, relayId, event, rawPayload: input, clientStartedAt: startedAt };
  let answer;
  for (;;) {
    try {
      // Stamped at the write, so the gateway's loopWaitMs is its own delay, not our connect.
      answer = await askOnce(() => JSON.stringify({ ...request, sentAt: Date.now() }));
      break;
    } catch (e) {
      const code = e && e.code;
      if ((code === "ENOENT" || code === "ECONNREFUSED") && Date.now() + 100 < deadline) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      throw e;
    }
  }
  if (answer && answer.ok && answer.response) finish(answer.response);
  else fallback((answer && answer.error) || "no answer");
} catch (e) {
  if (e && e.code === "RELAY_TIMEOUT") denyOnTimeout();
  else fallback(e && e.message ? e.message : String(e));
}
`;
}

export const __testing = {
  reset(): void {
    current?.close();
    current = undefined;
    failure = undefined;
  },
};
