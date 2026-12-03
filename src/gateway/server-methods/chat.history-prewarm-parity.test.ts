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
} from "./chat.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

// FORK 2026-11-28 — chat.history now prewarms its reads in slices (the transcript index's full
// build, a claude-cli transcript's full or long read) and reuses its last import merge while
// nothing it was computed from has changed. Contract under test: every answer is the answer the
// same call gives with every cache cold, across appends, a long claude-cli tail, an in-place edit,
// a rotation of either file and the claude-cli 15-minute re-verify. Files are > 2 MiB so the
// sliced paths really run.

const SESSION_KEY = "agent:main:main";
const SESSION_ID = "sess-parity";
const CLI_ID = "0b6c1f0e-1111-4222-8333-944455556666";
const BIG = 2.5 * 1024 * 1024;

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

function cliTranscript(from: number, count: number, seed: string, pad: number): string {
  const lines: string[] = [];
  for (let i = from; i < from + count; i++) {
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
        uuid: `${seed}-ct${i}`,
        timestamp: iso(ms + 20),
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "tool_use", id: `tool-${seed}-${i}`, name: "Bash", input: { i } }],
          stop_reason: "tool_use",
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: `${seed}-cr${i}`,
        timestamp: iso(ms + 30),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `tool-${seed}-${i}`, content: "ok" }],
        },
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

/** Cursor epochs are per process and per index build by design; everything else must match. */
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

type Step = { name: string; mutate: (ctx: Files) => void; params?: Record<string, unknown> };
type Files = { local: string; cli: string; touch: (file: string) => void };

const STEPS: Step[] = [
  { name: "first read", mutate: () => {} },
  { name: "unchanged", mutate: () => {} },
  { name: "unchanged, limit 20", mutate: () => {}, params: { limit: 20 } },
  {
    name: "local append",
    mutate: ({ local }) => {
      const extra = localTranscript(3, "more", 10).split("\n").slice(1).join("\n");
      // Re-parent the first appended entry onto the current leaf: rewrite the tail ids only.
      fs.appendFileSync(local, extra.replace('"parentId":null', '"parentId":"base-a59"'));
    },
  },
  {
    name: "cli short append",
    mutate: ({ cli }) => fs.appendFileSync(cli, cliTranscript(60, 2, "cli2", 10)),
  },
  {
    name: "cli long append (sliced tail)",
    mutate: ({ cli }) => fs.appendFileSync(cli, cliTranscript(62, 40, "cli3", 60_000)),
  },
  {
    name: "local edit in place (same inode)",
    mutate: ({ local, touch }) => {
      const fd = fs.openSync(local, "r+");
      try {
        fs.ftruncateSync(fd, 0);
        fs.writeSync(
          fd,
          localTranscript(60, "base", 48_000).replace("question base 3", "QUESTION base 3"),
        );
      } finally {
        fs.closeSync(fd);
      }
      touch(local);
    },
  },
  {
    name: "local rotated (new inode)",
    mutate: ({ local }) => {
      const next = `${local}.next`;
      fs.writeFileSync(next, localTranscript(70, "rot", 48_000));
      fs.renameSync(next, local);
    },
  },
  {
    name: "cli rotated (new inode)",
    mutate: ({ cli }) => {
      const next = `${cli}.next`;
      fs.writeFileSync(next, cliTranscript(0, 70, "rot", 48_000));
      fs.renameSync(next, cli);
    },
  },
  {
    name: "cli re-verify due",
    mutate: ({ cli }) => {
      cliCache.expireVerification(cli);
    },
  },
  { name: "unchanged after all", mutate: () => {} },
];

async function runSequence(cold: boolean): Promise<unknown[]> {
  const answers: unknown[] = [];
  await withStateDirEnv("chat-history-prewarm-", async ({ tempRoot, stateDir }) => {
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
          "tinker-sp-2": { sessionId: "other", updatedAt: 9, openclawSessionId: "someone-else" },
        }),
      );
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          [SESSION_KEY]: { sessionId: SESSION_ID, updatedAt: 3, thinkingLevel: "low" },
        }),
      );
      fs.writeFileSync(local, localTranscript(60, "base", 48_000));
      fs.writeFileSync(cli, cliTranscript(0, 60, "cli", 48_000));
      expect(fs.statSync(local).size).toBeGreaterThan(BIG);
      expect(fs.statSync(cli).size).toBeGreaterThan(BIG);
      let tick = 0;
      const files: Files = {
        local,
        cli,
        touch: (file) => {
          tick += 1;
          const t = new Date(Date.UTC(2026, 10, 28, 12, 0, tick));
          fs.utimesSync(file, t, t);
        },
      };
      const cfg = {
        session: {
          mainKey: "main",
          store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
        },
        agents: { list: [{ id: "main", default: true }] },
      } as OpenClawConfig;
      setRuntimeConfigSnapshot(cfg, cfg);
      resetAllReadCaches();
      const context = {
        logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
        loadGatewayModelCatalog: async () => [],
      } as unknown as GatewayRequestContext;
      for (const step of STEPS) {
        step.mutate(files);
        if (cold) {
          resetAllReadCaches();
        }
        const respond = vi.fn() as unknown as RespondFn;
        // The cold reference is the handler as it was: no prewarm, one-piece reads, no memo hit.
        const handler = cold ? __chatHistoryWithoutPrewarmForTest : chatHandlers["chat.history"];
        await handler({
          req: { id: `req-${step.name}` } as never,
          params: { sessionKey: SESSION_KEY, ...step.params },
          respond,
          context,
          client: null,
          isWebchatConnect: () => false,
        });
        const call = (respond as unknown as { mock: { calls: unknown[][] } }).mock.calls[0];
        expect(call?.[0], step.name).toBe(true);
        answers.push({ step: step.name, payload: withoutEpochs(call?.[1]) });
      }
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.env.HOME = prevHome;
    }
  });
  return answers;
}

describe("chat.history prewarm + merge memo serve what a cold read serves", () => {
  afterEach(() => {
    resetAllReadCaches();
    resetConfigRuntimeState();
  });

  test("answers match a cold read at every step", async () => {
    const warm = await runSequence(false);
    const warmStats = cliCache.stats();
    const cold = await runSequence(true);
    expect(warm).toHaveLength(STEPS.length);
    for (let i = 0; i < STEPS.length; i++) {
      expect(warm[i], STEPS[i]?.name).toStrictEqual(cold[i]);
    }
    // The served history really carries imported rows (the merge ran), and the warm run used the
    // cache rather than re-reading every call.
    const first = warm[0] as { payload: { messages: unknown[] } };
    expect(first.payload.messages.length).toBeGreaterThan(20);
    expect(warmStats.hits).toBeGreaterThan(0);
  }, 120_000);
});
