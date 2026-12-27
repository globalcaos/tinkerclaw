import fs from "node:fs";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@mariozechner/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { limitChatDisplayMessages } from "../chat-display-projection.js";
import { __claudeCliTranscriptCacheTesting as cliCache } from "../cli-session-history.claude.js";
import { __resetCliHistoryMergeMemoForTest } from "../cli-session-history.js";
import { __resetTranscriptReadCacheForTest } from "../session-utils.fs.js";
import {
  __chatHistoryProjectedRowsForTest,
  __resetChatHistoryProjectionMemoForTest,
  chatHandlers,
} from "./chat.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

// FORK 2026-12-23 (bug-log `chat-history-costs-whole-chat`): what one chat.history call projects,
// through the real handler, the real session store, a tree transcript and a claude-cli one. A call
// costs about the rows it serves, or the rows that are new, never the chat.

const SESSION_KEY = "agent:main:main";
const SESSION_ID = "sess-page-cost";
const CLI_ID = "0b6c1f0e-2222-4222-8333-944455556666";
const T0 = Date.UTC(2026, 11, 23, 9, 0, 0);
const TURNS = 300;
/** Turns from here on ran on claude-cli: their steps are rows of its transcript. */
const CLI_FROM = 200;
const CONTRACT = "\n\n<!-- TINKERCLAW chat-row contract -->\nEnd the row with a list.";
const ORIGINAL_HOME = process.env.HOME;

const iso = (ms: number) => new Date(T0 + ms).toISOString();
const lines = (entries: object[]) => entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
const text = (value: string) => [{ type: "text", text: value }];

type Payload = {
  messages: Array<Record<string, unknown>>;
  cursor: { epoch: string; lastSeq: number; reset: boolean; userRowsBefore?: number };
};
type Chat = {
  /** One more entry on the branch of the tree transcript. */
  append: (message: Record<string, unknown>) => void;
  history: (params: Record<string, unknown>) => Promise<Payload>;
  /** The rows `run` made chat.history project. */
  projected: (run: () => Promise<unknown>) => Promise<number>;
};

function cliTurn(turn: number): object[] {
  const at = (ms: number) => iso(turn * 60_000 + ms);
  const step = (n: number) => [
    {
      type: "assistant",
      uuid: `ct${turn}-${n}`,
      timestamp: at(100 + n * 20),
      message: {
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "tool_use", id: `t${turn}-${n}`, name: "Bash", input: { n } }],
        stop_reason: "tool_use",
      },
    },
    {
      type: "user",
      uuid: `cr${turn}-${n}`,
      timestamp: at(110 + n * 20),
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `t${turn}-${n}`, content: "ok" }],
      },
    },
  ];
  return [
    {
      type: "user",
      uuid: `cu${turn}`,
      timestamp: at(10),
      message: { role: "user", content: `question ${turn}${CONTRACT}` },
    },
    // A prompt only claude-cli has: it is served from there, with the contract cut off.
    ...(turn % 5 === 0
      ? [
          {
            type: "user",
            uuid: `cn${turn}`,
            timestamp: at(20),
            message: { role: "user", content: `carry on with part ${turn}${CONTRACT}` },
          },
        ]
      : []),
    ...step(1),
    ...step(2),
    {
      type: "assistant",
      uuid: `ca${turn}`,
      timestamp: at(900),
      message: {
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: text(`answer ${turn} as claude-cli has it`),
        stop_reason: "end_turn",
      },
    },
  ];
}

async function withChat(run: (chat: Chat) => Promise<void>): Promise<void> {
  await withStateDirEnv("chat-history-page-cost-", async ({ tempRoot, stateDir }) => {
    process.env.HOME = tempRoot;
    const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
    const claudeDir = path.join(tempRoot, ".claude", "projects", "workspace");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    const cfg = {
      session: {
        mainKey: "main",
        store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
      },
      agents: { list: [{ id: "main", default: true }] },
    } as OpenClawConfig;
    setRuntimeConfigSnapshot(cfg, cfg);
    fs.writeFileSync(
      path.join(sessionsDir, "sessions.json"),
      JSON.stringify({
        [SESSION_KEY]: {
          sessionId: SESSION_ID,
          updatedAt: T0,
          thinkingLevel: "low",
          cliSessionBindings: { "claude-cli": { sessionId: CLI_ID } },
        },
      }),
    );
    const transcript = path.join(sessionsDir, `${SESSION_ID}.jsonl`);
    let leaf: string | null = null;
    let next = 0;
    const entry = (message: Record<string, unknown>): object => {
      const id = `e${next++}`;
      const made = {
        type: "message",
        id,
        parentId: leaf,
        timestamp: new Date(message.timestamp as number).toISOString(),
        message,
      };
      leaf = id;
      return made;
    };
    const turns = Array.from({ length: TURNS }, (_, turn) => {
      const at = T0 + turn * 60_000;
      return [
        entry({ role: "user", content: text(`question ${turn}`), timestamp: at }),
        entry({
          role: "assistant",
          content: text(`answer ${turn}`),
          stopReason: "stop",
          timestamp: at + 1000,
        }),
      ];
    }).flat();
    fs.writeFileSync(
      transcript,
      lines([
        {
          type: "session",
          version: CURRENT_SESSION_VERSION,
          id: SESSION_ID,
          timestamp: iso(0),
          cwd: "/tmp",
        },
        ...turns,
      ]),
    );
    fs.writeFileSync(
      path.join(claudeDir, `${CLI_ID}.jsonl`),
      lines(Array.from({ length: TURNS - CLI_FROM }, (_, i) => cliTurn(CLI_FROM + i)).flat()),
    );
    const context = {
      logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      loadGatewayModelCatalog: async () => [],
    } as unknown as GatewayRequestContext;
    await run({
      append: (message) => fs.appendFileSync(transcript, lines([entry(message)])),
      history: async (params) => {
        const respond = vi.fn();
        await chatHandlers["chat.history"]({
          req: { id: "req" } as never,
          params: { sessionKey: SESSION_KEY, ...params },
          respond: respond as unknown as RespondFn,
          context,
          client: null,
          isWebchatConnect: () => false,
        });
        expect(respond.mock.calls[0]?.[0]).toBe(true);
        return respond.mock.calls[0]?.[1] as Payload;
      },
      projected: async (read) => {
        const before = __chatHistoryProjectedRowsForTest();
        await read();
        return __chatHistoryProjectedRowsForTest() - before;
      },
    });
    // Let the fire-and-forget managed-image cleanup settle inside the temp state dir.
    await new Promise((resolve) => setImmediate(resolve));
  });
}

const isImported = (row: Record<string, unknown>) =>
  (row.__openclaw as { importedFrom?: unknown } | undefined)?.importedFrom != null;

describe("chat.history projects about the rows it serves", () => {
  afterEach(() => {
    if (ORIGINAL_HOME === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = ORIGINAL_HOME;
    }
    __resetChatHistoryProjectionMemoForTest();
    __resetTranscriptReadCacheForTest();
    __resetCliHistoryMergeMemoForTest();
    cliCache.reset();
    clearSessionStoreCacheForTest();
    resetConfigRuntimeState();
  });

  it("a tail of a chat with claude-cli rows", async () => {
    await withChat(async ({ history, projected }) => {
      const whole = await history({ limit: 1000 });
      // The merge ran. Local: 300 prompts, and the answers of the 200 turns claude-cli does not have.
      // Imported: 100 answers, two tool steps for each of them, and the 20 prompts only it has.
      expect(whole.messages.filter((row) => !isImported(row))).toHaveLength(500);
      expect(whole.messages.filter(isImported)).toHaveLength(320);
      __resetChatHistoryProjectionMemoForTest();
      // The 24 newest local rows and answers are protected, so a tail reaches back that far; and the
      // 20 prompts only claude-cli has are looked at once, for the count of prompts before the page.
      for (const [limit, most] of [
        [1, 60],
        [40, 160],
        [40, 0],
      ]) {
        const read = await projected(async () => {
          const page = await history({ limit });
          expect(page.messages).toEqual(limitChatDisplayMessages(whole.messages, limit));
        });
        expect(read, `limit ${limit}`).toBeLessThanOrEqual(most);
      }
    });
  });

  it("an unchanged chat that once met a passing failure", async () => {
    await withChat(async ({ append, history, projected }) => {
      append({
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "429 rate_limit_error: This request would exceed the rate limit",
        timestamp: T0 + TURNS * 60_000,
      });
      append({ role: "user", content: text("again"), timestamp: T0 + TURNS * 60_000 + 5000 });
      const first = await history({ limit: 200 });
      expect(
        first.messages.filter((row) => (row.outcome as { recoverable?: boolean })?.recoverable),
      ).toHaveLength(1);
      // Its `retryAfter` is counted from the clock, so that one row is made anew.
      expect(await projected(() => history({ limit: 200 }))).toBe(1);
    });
  });

  it("a chat that grew: the new rows", async () => {
    await withChat(async ({ append, history, projected }) => {
      const first = await history({ limit: 1000 });
      const { epoch, lastSeq } = first.cursor;
      append({ role: "user", content: text("one more"), timestamp: T0 + TURNS * 60_000 });
      append({
        role: "assistant",
        content: text("and its answer"),
        stopReason: "stop",
        timestamp: T0 + TURNS * 60_000 + 1000,
      });
      const read = await projected(async () => {
        const delta = await history({ afterSeq: lastSeq, epoch, limit: 1000 });
        expect(delta.cursor.reset).toBe(false);
        expect(delta.messages.filter((row) => !isImported(row))).toHaveLength(2);
        await history({ limit: 1 });
        await history({ limit: 200 });
      });
      // The two new rows, and what the merge made anew around them.
      expect(read).toBeLessThanOrEqual(4);
    });
  });

  it("and measures them once: a row that was served before is not written as JSON for its size", async () => {
    await withChat(async ({ append, history }) => {
      await history({ limit: 200 });
      append({ role: "user", content: text("one more"), timestamp: T0 + TURNS * 60_000 });
      const write = vi.spyOn(JSON, "stringify");
      try {
        const page = await history({ limit: 200 });
        expect(page.messages).toHaveLength(200);
        const rows = write.mock.calls
          .flatMap(([value]) => (Array.isArray(value) ? value : [value]))
          .filter((value) => page.messages.includes(value));
        expect(rows).toEqual([page.messages.at(-1)]);
      } finally {
        write.mockRestore();
      }
    });
  });
});
