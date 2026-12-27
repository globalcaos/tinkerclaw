import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { BRIDGE_BACKGROUND_TASKS_SLOT } from "./src/background-tasks.js";
import { __resetAdoptionScanForTest } from "./src/restart-reattach.js";
import { createClaudeCodeStreamFn } from "./src/stream.js";
import { setSystemdUnitAnswerForTest } from "./src/systemd-run.js";
import {
  __resetAnsweredUnpromptedTurnsForTest,
  setUnpromptedWakeSender,
  unpromptedTurnLostText,
  type UnpromptedWakeRequest,
} from "./src/unprompted-turn.js";
import { DEFAULT_WORKER_IDLE_MS, setWorkerIdleMs, workerIdleMs } from "./src/worker-idle.js";
import {
  deriveWorkerTokenKey,
  JARVIS_MCP_PATH,
  mintWorkerToken,
  resetWorkerEndpointForTest,
  WORKER_RPC_PATH,
  workerMcpForSpawn,
} from "./src/worker-mcp.js";
import { getPool } from "./src/worker-pool.js";
import {
  getBridgeTransport,
  prepareWorkerDir,
  setBridgeTransport,
  type WorkerMeta,
  writeWorkerMeta,
} from "./src/worker-transport.js";
import { ClaudeCodeWorker, setWorkerMcpMode } from "./src/worker.js";

// The plugin as the gateway registers it: which routes it serves, and what it does at `gateway_start` and `session_end`.

type Route = Parameters<OpenClawPluginApi["registerHttpRoute"]>[0];

const SHARED = "gateway-shared-fixture-77bd";
const CHAT = "agent:main:tinker:x";

let server: http.Server;
let port: number;
let routes: Route[];
let listed: number;
let globals: Set<symbol>;

beforeEach(async () => {
  globals = new Set(Object.getOwnPropertySymbols(globalThis));
  routes = [];
  listed = 0;
  // The gateway's HTTP server: the plugin's routes, and the tool list they pass on.
  server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
    const route = routes.find((r) => r.path === pathname);
    if (route) {
      void route.handler(req, res);
      return;
    }
    listed += pathname === "/tools/list" ? 1 : 0;
    res.writeHead(pathname === "/tools/list" ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, tools: [{ name: "t", description: "d", parameters: {} }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  resetWorkerEndpointForTest();
  __resetAdoptionScanForTest();
  setWorkerMcpMode("http");
  for (const seam of Object.getOwnPropertySymbols(globalThis)) {
    if (!globals.has(seam)) {
      delete (globalThis as unknown as Record<symbol, unknown>)[seam];
    }
  }
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const register = (pluginConfig: Record<string, unknown>) =>
  plugin.register(
    createTestPluginApi({
      pluginConfig,
      config: { gateway: { port, auth: { mode: "token", token: SHARED } } },
      registerHttpRoute: (route) => void routes.push(route),
    }),
  );

/** A tool call or plan call of a worker the last gateway started for this route, with the token it got then. */
const ask = async (route: string, body: unknown) => {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${mintWorkerToken(deriveWorkerTokenKey(SHARED), CHAT)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};

describe.each(["http", "stdio"])("the routes of the workers, workerMcp %s", (workerMcp) => {
  it("serve a worker of the gateway before", async () => {
    register({ workerMcp });
    const tools = await ask(JARVIS_MCP_PATH, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(tools).toMatchObject({ status: 200, json: { result: { tools: [{ name: "t" }] } } });
    const plan = await ask(WORKER_RPC_PATH, { method: "no.such.method" });
    expect(plan).toMatchObject({ status: 200, json: { err: expect.stringContaining("no.such") } });
  });
});

describe("a new worker", () => {
  it("starts the stdio helper when the config says so, although the routes are there", async () => {
    register({ workerMcp: "stdio" });
    expect((await workerMcpForSpawn(CHAT, "stdio")).ok).toBe(false);
    expect(listed).toBe(0);
  });
});

// FORK 2026-12-23 (bug id transport-falls-back-to-pipes): after a failed turn the core loads every provider once more, with an empty
// config, only to ask what the error means. From then on new workers started on pipes, and the next restart cut their turns.
describe("a load that only looks something up", () => {
  it("offers the provider and leaves the settings of the running gateway alone", () => {
    const seam = () =>
      (globalThis as Record<symbol, unknown>)[Symbol.for(BRIDGE_BACKGROUND_TASKS_SLOT)];
    register({ transport: "file", idleMs: 7_200_000, workerMcp: "stdio" });
    const atWork = { transport: getBridgeTransport(), idleMs: workerIdleMs(), jobs: seam() };
    expect(atWork).toMatchObject({ transport: "file", idleMs: 7_200_000 });
    try {
      const providers: string[] = [];
      plugin.register(
        createTestPluginApi({
          registrationMode: "discovery",
          registerProvider: (provider) => void providers.push(provider.id),
        }),
      );
      expect(providers).toEqual(["claude-code"]);
      expect({ transport: getBridgeTransport(), idleMs: workerIdleMs(), jobs: seam() }).toEqual(
        atWork,
      );
    } finally {
      setBridgeTransport("pipe");
      setWorkerIdleMs(DEFAULT_WORKER_IDLE_MS);
    }
  });
});

// FORK 2026-12-22 (bug id first-prompt-lost-at-restart): in a container the next gateway is the same process. A first prompt that
// was stopped or failed in it would otherwise be kept, and come along with the next one.
describe("a gateway that starts again in its process", () => {
  it("is not going any more", async () => {
    vi.stubEnv("OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME", path.join(os.tmpdir(), "none", "none.json"));
    setSystemdUnitAnswerForTest(false);
    try {
      const starts: Array<(event: object) => unknown> = [];
      plugin.register(
        createTestPluginApi({
          config: { gateway: { port, auth: { mode: "token", token: SHARED } } },
          on: ((name: string, handler: (event: object) => unknown) => {
            if (name === "gateway_start") {
              starts.push(handler);
            }
          }) as OpenClawPluginApi["on"],
        }),
      );
      getPool().killAll({ keepFileWorkers: true }); // as at SIGTERM
      expect(getPool().going).toBe(true);
      for (const start of starts) {
        await start({ port });
      }
      expect(getPool().going).toBe(false);
    } finally {
      setSystemdUnitAnswerForTest(null);
      vi.unstubAllEnvs();
    }
  });
});

// FORK 2026-12-22 (bug id daily-reset-counts-as-new): the gateway gives a chat a new session also without `/new`: with its first
// message after four in the morning, or after an idle time. The wake for a job that has ended is such a message. The worker
// is a real one that the last gateway left, with a job that still runs and an answer that nobody has seen.
describe("when a chat gets a new session", () => {
  const ANSWER = "The backup is complete.";
  let dir: string;
  let wake: UnpromptedWakeRequest;
  /** What the plugin does at `session_end`. */
  let ends = async (_event: object): Promise<void> => {};

  beforeEach(async () => {
    // The cases above take the kept turn, and a taken turn stays noted as answered: without this the cases below
    // passed only because they ran after them.
    __resetAnsweredUnpromptedTurnsForTest();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-session-end-"));
    vi.stubEnv("XDG_RUNTIME_DIR", dir);
    vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(dir, "session-map.json"));
    setSystemdUnitAnswerForTest(false);
    setUnpromptedWakeSender(async (request) => {
      wake = request;
    });
    plugin.register(
      createTestPluginApi({
        config: { session: { store: path.join(dir, "sessions.json") } },
        on: ((name: string, handler: typeof ends) => {
          ends = name === "session_end" ? handler : ends;
        }) as OpenClawPluginApi["on"],
      }),
    );
    const unit = "u-evening";
    const left = prepareWorkerDir(unit);
    const lines = [
      { type: "system", subtype: "init", session_id: "cli-evening" },
      { type: "assistant", message: { id: "m1", content: [{ type: "text", text: ANSWER }] } },
      { type: "result", subtype: "success", is_error: false, num_turns: 1, result: ANSWER },
    ];
    fs.writeFileSync(path.join(left, "out"), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    const meta: WorkerMeta = {
      version: 1,
      unit,
      sessionKey: "key-evening",
      openclawSessionKey: CHAT,
      openclawSessionId: "evening",
      cliSessionId: "cli-evening",
      cwd: "/",
      createdAt: 1,
      turn: null,
      ownTurns: [{ id: "bgt-backup-1", startOffset: 0, startedAt: 1 }],
      backgroundTasks: [["b2", { description: "upload", startedAt: 1 }]],
    };
    writeWorkerMeta(left, meta);
    getPool().adopt(
      ClaudeCodeWorker.adopt(meta, left, false, async () => ({ ok: true, stdout: "" })),
      {},
    );
    fs.writeFileSync(
      path.join(dir, "sessions.json"),
      JSON.stringify({ [CHAT]: { sessionId: "morning", updatedAt: Date.now() } }),
    );
  });
  afterEach(() => {
    getPool().killAll(); // lets go of the left worker
    setUnpromptedWakeSender(null);
    setSystemdUnitAnswerForTest(null);
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const rows = () => {
    const list = (globalThis as Record<symbol, unknown>)[Symbol.for(BRIDGE_BACKGROUND_TASKS_SLOT)];
    return (list as (chat: string) => { label: string }[])(CHAT).map((job) => job.label);
  };
  const answerOfTheWake = async () => {
    const stream = await createClaudeCodeStreamFn()(
      { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5" } as never,
      { systemPrompt: "x", messages: [{ role: "user", content: wake.message }] } as never,
      {
        __openclawRunId: wake.idempotencyKey,
        __openclawSessionKey: CHAT,
        __openclawSessionId: "morning",
      } as never,
    );
    const { content } = (await stream.result()) as { content: { text?: string }[] };
    return content.map((block) => block.text ?? "").join("");
  };
  const evening = { sessionId: "evening", sessionKey: CHAT, messageCount: 0 };

  it.each(["daily", "idle", "compaction", undefined])(
    "that the gateway itself began (%s), its jobs stay on the page and their answers come",
    async (reason) => {
      await ends({ ...evening, reason, nextSessionId: "morning" });
      expect(rows()).toEqual(["upload"]);
      expect(await answerOfTheWake()).toBe(ANSWER);
    },
  );

  it.each(["new", "reset", "deleted"])(
    "that the user asked for (%s), it has left them behind",
    async (reason) => {
      await ends({ ...evening, reason, nextSessionId: "morning" });
      expect(rows()).toEqual([]);
      // No run of this gateway took the left conversation's kept turn, so the chat is told it was lost (develop
      // 734869bef8d, bug-log `bg-wake-lost-as-answered`), as in stream.pool-key.test.ts.
      expect(await answerOfTheWake()).toBe(unpromptedTurnLostText(wake.message));
    },
  );
});
