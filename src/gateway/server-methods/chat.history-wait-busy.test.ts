import fs from "node:fs";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@mariozechner/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { __claudeCliTranscriptCacheTesting as cliCache } from "../cli-session-history.claude.js";
import { __resetCliHistoryMergeMemoForTest } from "../cli-session-history.js";
import { __resetTranscriptReadCacheForTest } from "../session-utils.fs.js";
import { __tinkerBridgeSessionMapCacheTesting } from "../tinker-bridge-session-map.js";
import {
  __chatHistoryWithoutPrewarmForTest,
  __resetChatHistoryProjectionMemoForTest,
  chatHandlers,
  formatPrewarmBusy,
} from "./chat.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

// FORK 2026-12-28: a slow [history-wait] line names each prewarm step's sync busy ms and slice
// count. prewarmMs minus their sum is unattributed (shared waits, async I/O, work outside the
// slices), never pure loop wait. Drives the real chatHandlers["chat.history"] on the parity
// fixture (files > 2 MiB, so the sliced steps run) with a fake Date.now for the 1 s gate.

const SESSION_KEY = "agent:main:main";
const SESSION_ID = "sess-waitbusy";
const CLI_ID = "0b6c1f0e-1111-4222-8333-944455556666";
const T0 = Date.UTC(2026, 10, 28, 9, 0, 0);
const iso = (ms: number) => new Date(T0 + ms).toISOString();

function localTranscript(turns: number, seed: string, pad: number): string {
  const lines = [
    JSON.stringify({
      type: "session",
      version: CURRENT_SESSION_VERSION,
      id: SESSION_ID,
      cwd: "/tmp",
      timestamp: iso(0),
    }),
  ];
  let parent: string | null = null;
  for (let i = 0; i < turns; i++) {
    const ms = i * 60_000;
    const u = `${seed}-u${i}`;
    lines.push(
      JSON.stringify({
        type: "message",
        id: u,
        parentId: parent,
        timestamp: iso(ms),
        message: { role: "user", content: `question ${seed} ${i}`, timestamp: T0 + ms },
      }),
    );
    const a = `${seed}-a${i}`;
    lines.push(
      JSON.stringify({
        type: "message",
        id: a,
        parentId: u,
        timestamp: iso(ms + 1000),
        message: {
          role: "assistant",
          content: [{ type: "text", text: `answer ${seed} ${i} ${"x".repeat(pad)}` }],
          timestamp: T0 + ms + 1000,
        },
      }),
    );
    parent = a;
  }
  return lines.join("\n") + "\n";
}

function cliTranscript(count: number, seed: string, pad: number): string {
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    const ms = i * 60_000;
    lines.push(
      JSON.stringify({
        type: "user",
        uuid: `${seed}-cu${i}`,
        timestamp: iso(ms + 10),
        message: { role: "user", content: `question ${seed} ${i}` },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: `${seed}-ca${i}`,
        timestamp: iso(ms + 900),
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: `segment ${seed} ${i} ${"y".repeat(pad)}` }],
          stop_reason: "end_turn",
        },
      }),
    );
  }
  return lines.join("\n") + "\n";
}

function withoutEpochs(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutEpochs);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = k === "epoch" ? typeof v : withoutEpochs(v);
    }
    return out;
  }
  return value;
}

function resetAllReadCaches() {
  __resetChatHistoryProjectionMemoForTest();
  __resetTranscriptReadCacheForTest();
  cliCache.reset();
  __resetCliHistoryMergeMemoForTest();
  __tinkerBridgeSessionMapCacheTesting.clear();
  clearSessionStoreCacheForTest();
}

type Run = { payload: unknown; lines: string[]; secrets: string[] };

/** One cold call on a fresh fixture. `slowMs` set: Date.now jumps by it after the first call. */
async function runOnce(mode: "slow" | "fast" | "reference", slowMs = 0): Promise<Run> {
  let run: Run = { payload: undefined, lines: [], secrets: [] };
  await withStateDirEnv("chat-history-waitbusy-", async ({ tempRoot, stateDir }) => {
    const prevHome = process.env.HOME;
    process.env.HOME = tempRoot;
    try {
      const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
      fs.mkdirSync(sessionsDir, { recursive: true });
      const storePath = path.join(sessionsDir, "sessions.json");
      const local = path.join(sessionsDir, `${SESSION_ID}.jsonl`);
      const projectDir = path.join(tempRoot, ".claude", "projects", "-tmp-proj");
      fs.mkdirSync(projectDir, { recursive: true });
      const cli = path.join(projectDir, `${CLI_ID}.jsonl`);
      fs.mkdirSync(path.join(tempRoot, ".openclaw", "tinker-bridge"), { recursive: true });
      fs.writeFileSync(
        path.join(tempRoot, ".openclaw", "tinker-bridge", "session-map.json"),
        JSON.stringify({
          "tinker-sp-1": { sessionId: CLI_ID, updatedAt: 5, openclawSessionId: SESSION_ID },
        }),
      );
      fs.writeFileSync(
        storePath,
        JSON.stringify({ [SESSION_KEY]: { sessionId: SESSION_ID, updatedAt: 3 } }),
      );
      fs.writeFileSync(local, localTranscript(60, "base", 48_000));
      fs.writeFileSync(cli, cliTranscript(60, "cli", 48_000));
      expect(fs.statSync(local).size).toBeGreaterThan(2 * 1024 * 1024);
      const cfg = {
        session: {
          mainKey: "main",
          store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
        },
        agents: { list: [{ id: "main", default: true }] },
      } as OpenClawConfig;
      setRuntimeConfigSnapshot(cfg, cfg);
      resetAllReadCaches();
      const info = vi.fn();
      const context = {
        logGateway: { info, warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
        loadGatewayModelCatalog: async () => [],
      } as unknown as GatewayRequestContext;
      const respond = vi.fn() as unknown as RespondFn;
      const realNow = Date.now.bind(Date);
      const base = realNow();
      let calls = 0;
      // Fake clock: "fast" never advances; "slow" advances slowMs after the handler's first read.
      const spy =
        mode === "reference"
          ? undefined
          : vi.spyOn(Date, "now").mockImplementation(() => {
              calls += 1;
              return mode === "slow" && calls > 1 ? base + slowMs : base;
            });
      try {
        const handler =
          mode === "reference" ? __chatHistoryWithoutPrewarmForTest : chatHandlers["chat.history"];
        await handler({
          req: { id: "req-waitbusy" } as never,
          params: { sessionKey: SESSION_KEY },
          respond,
          context,
          client: null,
          isWebchatConnect: () => false,
        });
      } finally {
        spy?.mockRestore();
      }
      const call = (respond as unknown as { mock: { calls: unknown[][] } }).mock.calls[0];
      expect(call?.[0]).toBe(true);
      const lines = info.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.startsWith("[history-wait]"));
      run = {
        payload: withoutEpochs(call?.[1]),
        lines,
        secrets: [SESSION_KEY, SESSION_ID, CLI_ID, tempRoot, "question", "answer", "segment"],
      };
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.env.HOME = prevHome;
    }
  });
  return run;
}

describe("chat.history [history-wait] busy breakdown", () => {
  afterEach(() => {
    resetAllReadCaches();
    resetConfigRuntimeState();
  });

  test("formatPrewarmBusy: empty map adds nothing; step names only", () => {
    expect(formatPrewarmBusy(new Map())).toBe("");
    const busy = new Map([
      ["cli file", { ms: 812.4, n: 40 }],
      ["load entry", { ms: 3.2, n: 1 }],
    ]);
    expect(formatPrewarmBusy(busy)).toBe(" busy=cli-file:812/40,load-entry:3/1");
  });

  test("slow call logs one line with phases; fast call logs none; answers unchanged", async () => {
    const reference = await runOnce("reference");
    const slow = await runOnce("slow", 1500);
    const fast = await runOnce("fast");

    expect(slow.lines).toHaveLength(1);
    const line = slow.lines[0]!;
    console.log(`slow line: ${line}`);
    const m = line.match(
      /^\[history-wait\] prewarmMs=(\d+) handlerMs=(\d+) tail=(true|false) busy=(\S+)$/,
    );
    expect(m, line).not.toBeNull();
    expect(Number(m![1]) + Number(m![2])).toBeGreaterThanOrEqual(1000);
    const phases = Object.fromEntries(
      m![4].split(",").map((part) => {
        const pm = part.match(/^([a-z-]+):(\d+)\/(\d+)$/);
        expect(pm, part).not.toBeNull();
        return [pm![1], { ms: Number(pm![2]), n: Number(pm![3]) }];
      }),
    );
    console.log(`phases: ${JSON.stringify(phases)}`);
    expect(phases["load-entry"]?.n).toBe(1);
    expect(Object.keys(phases).length).toBeGreaterThan(1);
    for (const s of slow.secrets) {
      expect(line.includes(s), `log leaks ${s}`).toBe(false);
    }

    expect(fast.lines).toHaveLength(0);
    expect(slow.payload).toStrictEqual(reference.payload);
    expect(fast.payload).toStrictEqual(reference.payload);
    expect((reference.payload as { messages: unknown[] }).messages.length).toBeGreaterThan(20);
  }, 120_000);
});
