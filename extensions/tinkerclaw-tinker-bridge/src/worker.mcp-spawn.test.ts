import type { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-11-29 (worker-mcp.ts): what a chat worker is started with. With the gateway's `jarvis`
// route ready, the claude argv names it with --mcp-config (so the user-scope stdio helper never
// starts), the env carries the worker's own token and the plan-call route, and TC_RPC is on even
// though the gateway's env has no token. When the route is not ready, the worker starts exactly as
// before and the log says why.

const harness = vi.hoisted(() => ({
  spawns: [] as Array<{ file: string; args: string[] }>,
  info: [] as string[],
}));

vi.mock("openclaw/plugin-sdk/runtime-env", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/runtime-env")>(
    "openclaw/plugin-sdk/runtime-env",
  );
  return {
    ...actual,
    createSubsystemLogger: () => ({
      info: (line: string) => harness.info.push(line),
      warn: (line: string) => harness.info.push(line),
      error: () => {},
      debug: () => {},
    }),
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: Emitter } = await import("node:events");
  type FakeStream = EventEmitter & { writes: string[] };
  const stream = (): FakeStream =>
    Object.assign(new Emitter(), {
      writes: [] as string[],
      setEncoding: () => undefined,
      write: () => true,
      end: () => undefined,
    });
  const spawn = (file: string, args: string[]) => {
    if (file !== "systemd-run") {
      throw new Error(`this test starts no real program, and the worker asked for ${file}`);
    }
    harness.spawns.push({ file, args });
    return Object.assign(new Emitter(), {
      pid: 4242,
      stdin: stream(),
      stdout: stream(),
      stderr: stream(),
      kill: () => true,
    });
  };
  return { ...actual, spawn };
});

vi.mock("./moral-code-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./moral-code-delivery.js")>()),
  resolveCorePluginDir: () => "/nonexistent/tinkerclaw-core-fixture",
  readMaterializedMoralCode: () => "",
}));

vi.mock("./prompt-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prompt-loader.js")>()),
  loadPromptFile: () => "",
}));

const { ClaudeCodeWorker, setWorkerMcpMode } = await import("./worker.js");
const mcp = await import("./worker-mcp.js");
const { setSystemdUnitAnswerForTest } = await import("./systemd-run.js");
const { workersRoot } = await import("./worker-transport.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(here, "..", "bin", "tc-rpc.mjs");
const SHARED = "gateway-shared-fixture-31aa";
let listStatus = 200;
let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === mcp.JARVIS_MCP_PATH) {
      void mcp.handleJarvisMcpRequest(req, res);
      return;
    }
    if (url.pathname === "/tools/list") {
      res.writeHead(listStatus, { "content-type": "application/json" });
      res.end(
        JSON.stringify(listStatus === 200 ? { ok: true, tools: [] } : { ok: false, error: "no" }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  mcp.resetWorkerEndpointForTest();
  setWorkerMcpMode("http");
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const saved = new Map<string, string | undefined>();
let runtimeDir: string;
beforeEach(() => {
  runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-mcp-spawn-"));
  harness.spawns.length = 0;
  harness.info.length = 0;
  listStatus = 200;
  setWorkerMcpMode("http");
  for (const k of [
    "OPENCLAW_GATEWAY_URL",
    "OPENCLAW_GATEWAY_TOKEN",
    "TINKERCLAW_TC_RPC_BIN",
    "XDG_RUNTIME_DIR",
  ]) {
    if (!saved.has(k)) {
      saved.set(k, process.env[k]);
    }
    delete process.env[k];
  }
  process.env.XDG_RUNTIME_DIR = runtimeDir;
  setSystemdUnitAnswerForTest(true); // the systemd start, whatever machine runs the test
  return () => {
    setSystemdUnitAnswerForTest(null);
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    for (const [k, v] of saved) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  };
});

async function spawnArgs(extra: { toolsOff?: boolean } = {}): Promise<string[]> {
  const worker = new ClaudeCodeWorker({
    sessionKey: "tinker-sp-fixture",
    openclawSessionKey: "agent:main:main",
    cwd: os.tmpdir(),
    ...extra,
  });
  await worker.start();
  return harness.spawns[0]?.args ?? [];
}

const setenv = (args: string[], key: string) =>
  args.find((a) => a.startsWith(`--setenv=${key}=`))?.slice(`--setenv=${key}=`.length);

/** A credential of the one worker started, which its unit reads from a file. */
const secret = (key: string) => {
  const [dir] = fs.readdirSync(workersRoot());
  return fs.readFileSync(path.join(workersRoot(), dir, `secret.${key}`), "utf8");
};

describe("a chat worker's MCP wiring", () => {
  it("names the gateway's jarvis route and gets its own token when the route is ready", async () => {
    mcp.configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
    const args = await spawnArgs();
    const at = args.indexOf("--mcp-config");
    expect(at).toBeGreaterThan(-1);
    // A flag follows the JSON: the CLI reads --mcp-config as a list up to the next flag.
    expect(args[at + 2]).toBe("--permission-mode");
    expect(JSON.parse(args[at + 1] ?? "{}").mcpServers.jarvis.url).toBe(
      `http://127.0.0.1:${port}${mcp.JARVIS_MCP_PATH}`,
    );
    const token = secret("TC_MCP_TOKEN");
    expect(args.join("\n")).not.toContain(token);
    expect(mcp.verifyWorkerToken(mcp.deriveWorkerTokenKey(SHARED), token)).toBe("agent:main:main");
    expect(setenv(args, "TC_RPC_URL")).toBe(`http://127.0.0.1:${port}${mcp.WORKER_RPC_PATH}`);
    // The plan-call client is on without the gateway's token in the worker.
    expect(setenv(args, "TC_RPC")).toBe(SCRIPT);
    expect(setenv(args, "OPENCLAW_GATEWAY_TOKEN")).toBeUndefined();
    expect(args.join("\n")).not.toContain(SHARED);
  });

  it("starts the old way and says why when the route failed its probe", async () => {
    listStatus = 401;
    mcp.configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
    const args = await spawnArgs();
    expect(args).not.toContain("--mcp-config");
    expect(setenv(args, "TC_MCP_TOKEN")).toBeUndefined();
    expect(setenv(args, "TC_RPC")).toBeUndefined();
    // The spawn still happened, with the env it always had.
    expect(setenv(args, "TC_SESSION_KEY")).toBe("agent:main:main");
    expect(
      harness.info.some(
        (l) =>
          l.includes("[jarvis-mcp] tinker-sp-fixture: worker starts the stdio helper") &&
          l.includes("tools/list failed"),
      ),
    ).toBe(true);
  });

  it("starts the old way when the mode is stdio, and keeps TC_RPC on the shared token if the env has it", async () => {
    mcp.configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
    setWorkerMcpMode("stdio");
    process.env.OPENCLAW_GATEWAY_URL = "ws://127.0.0.1:18789";
    process.env.OPENCLAW_GATEWAY_TOKEN = SHARED;
    const args = await spawnArgs();
    expect(args).not.toContain("--mcp-config");
    expect(setenv(args, "TC_RPC")).toBe(SCRIPT);
    expect(harness.info.some((l) => l.includes("worker starts the stdio helper"))).toBe(true);
  });
});

// FORK 2026-12-05: the guard's stand-in judge runs on a worker that can only answer in text.
describe("a toolless one-shot worker", () => {
  it("starts with no built-in tool and no MCP server, even when the jarvis route is ready", async () => {
    mcp.configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
    const args = await spawnArgs({ toolsOff: true });
    const at = args.indexOf("--tools");
    expect(at).toBeGreaterThan(-1);
    expect(args[at + 1]).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--mcp-config");
    expect(setenv(args, "TC_MCP_TOKEN")).toBeUndefined();
    expect(harness.info.some((l) => l.includes("worker starts the stdio helper"))).toBe(false);
  });

  it("a chat worker keeps its tools", async () => {
    mcp.configureWorkerEndpoint({ port, authMode: "token", token: SHARED });
    const args = await spawnArgs();
    expect(args).not.toContain("--tools");
    expect(args).not.toContain("--strict-mcp-config");
  });
});
