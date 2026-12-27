import type { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-22 (bug id worker-token-after-rotation). A worker reaches the gateway's tools at the port and with the token it was
// started with, and the token is signed with the gateway's shared secret. A worker that a restart keeps still has the old ones
// when the secret or the port changed meanwhile: every tool call and plan call of the chat failed. Real pool, worker and
// endpoint; the subprocess and systemd are stand-ins.

type FakeChild = EventEmitter & { args: string[]; written: string[]; stdout: EventEmitter };

const harness = vi.hoisted(() => ({ children: [] as FakeChild[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: Emitter } = await import("node:events");
  const stream = (written: string[] = []) =>
    Object.assign(new Emitter(), {
      setEncoding: () => undefined,
      write: (chunk: string) => written.push(chunk) > 0,
      end: () => undefined,
    });
  return {
    ...actual,
    spawn: (file: string, args: string[]) => {
      const written: string[] = [];
      const child: FakeChild = Object.assign(new Emitter(), {
        args,
        written,
        pid: 4242,
        stdin: stream(written),
        stdout: stream(),
        stderr: stream(),
        kill: () => true,
      });
      harness.children.push(child);
      if (file === "systemd-run") {
        setImmediate(() => child.emit("exit", 0, null)); // the unit is started
      }
      return child;
    },
  };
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

import { adoptLeftoverWorkers } from "./restart-reattach.js";
import { setSystemdUnitAnswerForTest } from "./systemd-run.js";
import { resolveTranscriptPath } from "./transcript-path.js";
import {
  configureWorkerEndpoint,
  handleJarvisMcpRequest,
  JARVIS_MCP_PATH,
  resetWorkerEndpointForTest,
  setWorkerEndpointResolver,
} from "./worker-mcp.js";
import { SessionWorkerPool } from "./worker-pool.js";
import {
  readWorkerMeta,
  setBridgeTransport,
  type UnitCommand,
  workerDirFor,
  type WorkerMeta,
  workersRoot,
  writeWorkerMeta,
} from "./worker-transport.js";

const KEY = "tinker-sp-endpoint";
const servers: http.Server[] = [];
const ports: number[] = [];
let dir: string;
/** What the bridge asked of systemd, without its questions. */
let units: string[];
/** How often the gateway's config was read. */
let reads: number;

beforeAll(async () => {
  for (let i = 0; i < 2; i++) {
    const server = http.createServer((req, res) => {
      if (req.url === JARVIS_MCP_PATH) {
        void handleJarvisMcpRequest(req, res);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, tools: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    ports.push((server.address() as AddressInfo).port);
  }
});

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-endpoint-"));
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SEATS", path.join(dir, "claude-seats.json"));
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(dir, "session-map.json"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("XDG_RUNTIME_DIR", dir);
  harness.children.length = 0;
  units = [];
});

afterEach(() => {
  resetWorkerEndpointForTest();
  setSystemdUnitAnswerForTest(null);
  setBridgeTransport("pipe");
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A gateway starts, with this shared secret, on this port. */
const gatewayStarts = (token: string, port = ports[0]) => {
  resetWorkerEndpointForTest();
  reads = 0;
  setWorkerEndpointResolver(async () => {
    reads += 1;
    return { port, authMode: "token", token };
  });
  return new SessionWorkerPool({ sweepIntervalMs: 0 });
};

const params = () => ({
  sessionKey: KEY,
  cwd: dir,
  openclawSessionKey: "agent:main:tinker:x",
  openclawSessionId: "oc-1",
});

describe("a worker the last gateway left", () => {
  const systemctl: UnitCommand = async (args) => {
    if (args[0] === "show") {
      return { ok: true, stdout: "ActiveState=active\nFreezerState=running\n" };
    }
    if (args[0] === "list-units") {
      return { ok: true, stdout: "" };
    }
    units.push(args.slice(0, 2).join(" "));
    return { ok: true, stdout: "" };
  };

  /** A gateway starts a chat's worker and goes; `over` is what the chat did with it. Its transcript is on disk. */
  async function left(over: Partial<WorkerMeta> = {}): Promise<void> {
    const transcript = resolveTranscriptPath(dir, "cli-1");
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, "{}\n");
    setSystemdUnitAnswerForTest(true);
    setBridgeTransport("file");
    const gateway = gatewayStarts("first-secret");
    await gateway.getOrCreate(params()).start();
    gateway.killAll(); // detaches: the unit runs on
    const at = workerDirFor(fs.readdirSync(workersRoot())[0]);
    writeWorkerMeta(at, { ...(readWorkerMeta(at) as WorkerMeta), cliSessionId: "cli-1", ...over });
  }

  async function adopt(gateway: SessionWorkerPool) {
    expect((await adoptLeftoverWorkers(gateway, { run: systemctl })).adopted).toBe(1);
    return gateway.get(KEY);
  }

  it.each([
    ["secret", "second-secret", 0],
    ["port", "first-secret", 1],
  ])(
    "is replaced before its next prompt when the gateway's %s changed, and the conversation goes on",
    async (_what, token, at) => {
      await left();
      const pool = gatewayStarts(token, ports[at]);
      const adopted = await adopt(pool);

      const next = pool.getOrCreate(params());

      expect(next === adopted).toBe(false);
      await vi.waitFor(() => expect(units).toEqual(["kill --signal=SIGTERM"]));
      await next.start();
      const args = harness.children.at(-1)?.args ?? [];
      expect(args[args.indexOf("--resume") + 1]).toBe("cli-1");
      expect(pool.getOrCreate(params()) === next).toBe(true); // once, not for every prompt
      pool.killAll();
    },
  );

  it("CONTROL: stays when the gateway came back as it was", async () => {
    await left();
    const pool = gatewayStarts("first-secret");
    const adopted = await adopt(pool);
    expect(pool.getOrCreate(params()) === adopted).toBe(true);
    pool.killAll();
  });

  it("CONTROL: is not stopped while it holds a turn", async () => {
    await left({ turn: { startOffset: 0, startedAt: 1 } });
    const pool = gatewayStarts("second-secret");
    const adopted = await adopt(pool);
    expect(pool.getOrCreate(params()) === adopted).toBe(true);
    expect(units).toEqual([]);
    pool.killAll();
  });

  it("UPGRADE: one that does not say where its tools are stays, and nothing is read for it", async () => {
    await left({ toolsEndpoint: undefined });
    const pool = gatewayStarts("second-secret");
    const adopted = await adopt(pool);
    expect(pool.getOrCreate(params()) === adopted).toBe(true);
    expect(reads).toBe(0);
    pool.killAll();
  });
});

describe("a gateway that starts again in the same process", () => {
  it("gives a chat a new worker once its secret has changed", async () => {
    setSystemdUnitAnswerForTest(false); // a direct child
    const pool = gatewayStarts("first-secret");
    const worker = pool.getOrCreate(params());
    const answer = worker.send({ userText: "hello" });
    await vi.waitFor(() => expect(harness.children[0]?.written.join("")).toContain("hello"));
    for (const line of [
      { type: "system", subtype: "init", session_id: "cli-1" },
      { type: "result", subtype: "success", session_id: "cli-1", is_error: false, result: "hi" },
    ]) {
      harness.children[0].stdout.emit("data", `${JSON.stringify(line)}\n`);
    }
    await answer;
    expect(pool.getOrCreate(params()) === worker).toBe(true);
    configureWorkerEndpoint({ port: ports[0], authMode: "token", token: "second-secret" });
    expect(pool.getOrCreate(params()) === worker).toBe(false);
    pool.killAll();
  });
});
