// FORK 2026-12-08 (offload v2 review): the codex thread is shown the transcript rows it has not
// seen. The transcript below has the shape of the live ones (2026-12-08, 40 newest session files):
// Claude turns with thinking, tool calls and tool results, runtime-context custom messages, and
// codex turns mirrored with `codex-app-server:<thread>:<turn>:<role>:<index>` idempotency keys.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexAppServerRpcError } from "./client.js";
import {
  CODEX_REPLAY_PREAMBLE,
  collectCodexThreadHistoryGap,
  renderCodexReplayItems,
  syncCodexThreadHistory,
} from "./history-sync.js";
import {
  readCodexAppServerBinding,
  writeCodexAppServerBinding,
  type CodexAppServerThreadBinding,
} from "./session-binding.js";

const USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(text: string, extra: Record<string, unknown> = {}) {
  return {
    role: "user" as const,
    content: [{ type: "text" as const, text }],
    timestamp: 1,
    ...extra,
  };
}

function claude(content: unknown[]) {
  return {
    role: "assistant" as const,
    content,
    api: "anthropic-messages",
    provider: "claude-code",
    model: "claude-opus-5-5",
    usage: USAGE,
    stopReason: "stop" as const,
    timestamp: 2,
  };
}

function codex(text: string, idempotencyKey: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "openai-codex-responses",
    provider: "codex",
    model: "gpt-6.1-terra",
    usage: USAGE,
    stopReason: "stop" as const,
    timestamp: 3,
    idempotencyKey,
  };
}

/** A transcript in the live shape: two Claude turns (one with a tool), one codex turn, one Claude. */
function buildTranscript(sessionManager: SessionManager) {
  sessionManager.appendMessage(user("My first message: the code word is PELICAN-42.") as never);
  sessionManager.appendMessage(
    claude([
      { type: "thinking", thinking: "private reasoning", thinkingSignature: "sig" },
      { type: "text", text: "Noted. Let me look at the folder." },
      { type: "toolCall", id: "call-1", name: "exec", arguments: { command: "ls" } },
    ]) as never,
  );
  sessionManager.appendMessage({
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "exec",
    content: [
      { type: "text", text: "notes.txt" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ],
    isError: false,
    timestamp: 2,
  } as never);
  sessionManager.appendMessage(claude([{ type: "text", text: "There is one file." }]) as never);
  sessionManager.appendCustomMessageEntry("openclaw.runtime-context", "runtime noise", false);
  sessionManager.appendCustomEntry("tinker-bridge-tool", { tool: "exec" });
  const codexUser = sessionManager.appendMessage(
    user("What is in it?", { idempotencyKey: "codex-app-server:thread-1:turn-1:user:0" }) as never,
  );
  const codexReply = sessionManager.appendMessage(
    codex("A shopping list.", "codex-app-server:thread-1:turn-1:assistant:1") as never,
  );
  sessionManager.appendMessage(user("Thanks. Add milk.") as never);
  sessionManager.appendMessage(claude([{ type: "text", text: "Milk added." }]) as never);
  return { codexUser, codexReply };
}

function texts(items: ReturnType<typeof renderCodexReplayItems>) {
  return items.map((item) => {
    const content = item.content as Array<{ type: string; text: string }>;
    return `${String(item.role)}: ${content.map((part) => part.text).join("")}`;
  });
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-codex-history-"));
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe("collectCodexThreadHistoryGap", () => {
  it("shows a new thread the whole conversation, minus what it wrote itself", () => {
    const sessionManager = SessionManager.inMemory("/repo");
    buildTranscript(sessionManager);

    const gap = collectCodexThreadHistoryGap({
      sessionManager,
      threadId: "thread-1",
      prompt: "what did I say first?",
    });

    expect(gap.source).toBe("whole-context");
    expect(gap.leafEntryId).toBe(sessionManager.getLeafId());
    const items = renderCodexReplayItems(gap.messages);
    expect(texts(items)).toEqual([
      `developer: ${CODEX_REPLAY_PREAMBLE}`,
      "user: My first message: the code word is PELICAN-42.",
      'assistant: Noted. Let me look at the folder.\n[tool call exec] {"command":"ls"}\n[tool result exec] notes.txt\n[image]\nThere is one file.',
      "user: Thanks. Add milk.",
      "assistant: Milk added.",
    ]);
    // Thinking is never replayed, nor the runtime-context noise.
    expect(JSON.stringify(items)).not.toContain("private reasoning");
    expect(JSON.stringify(items)).not.toContain("runtime noise");
    expect(items.map((item) => item.type)).toEqual(Array(5).fill("message"));
    expect(items[1]?.content).toEqual([
      { type: "input_text", text: "My first message: the code word is PELICAN-42." },
    ]);
    expect(items[2]?.content).toEqual([expect.objectContaining({ type: "output_text" })]);
  });

  it("a thread of another id (a new thread after a tool change) sees the old thread's turns", () => {
    const sessionManager = SessionManager.inMemory("/repo");
    buildTranscript(sessionManager);
    const gap = collectCodexThreadHistoryGap({
      sessionManager,
      threadId: "thread-2",
      prompt: "next",
    });
    expect(texts(renderCodexReplayItems(gap.messages))).toEqual(
      expect.arrayContaining(["user: What is in it?", "assistant: A shopping list."]),
    );
  });

  it("after a codex turn, shows only the rows another model wrote since", () => {
    const sessionManager = SessionManager.inMemory("/repo");
    const { codexReply } = buildTranscript(sessionManager);

    const gap = collectCodexThreadHistoryGap({
      sessionManager,
      threadId: "thread-1",
      historyEntryId: codexReply,
      prompt: "and now?",
    });

    expect(gap.source).toBe("since-cursor");
    expect(texts(renderCodexReplayItems(gap.messages))).toEqual([
      `developer: ${CODEX_REPLAY_PREAMBLE}`,
      "user: Thanks. Add milk.",
      "assistant: Milk added.",
    ]);
  });

  it("skips the codex turn's own rows after the cursor and the prompt already in the transcript", () => {
    const sessionManager = SessionManager.inMemory("/repo");
    sessionManager.appendMessage(user("hello") as never);
    const cursor = sessionManager.appendMessage(claude([{ type: "text", text: "hi" }]) as never);
    sessionManager.appendMessage(
      user("own ask", { idempotencyKey: "codex-app-server:thread-1:turn-2:user:0" }) as never,
    );
    sessionManager.appendMessage(
      codex("own answer", "codex-app-server:thread-1:turn-2:assistant:1") as never,
    );
    sessionManager.appendMessage(user("the live prompt") as never);

    const gap = collectCodexThreadHistoryGap({
      sessionManager,
      threadId: "thread-1",
      historyEntryId: cursor,
      prompt: "the live prompt",
    });

    expect(gap.messages).toEqual([]);
    expect(renderCodexReplayItems(gap.messages)).toEqual([]);
  });

  it("keeps the newest whole user turns that fit the context budget", () => {
    const sessionManager = SessionManager.inMemory("/repo");
    for (let i = 0; i < 6; i += 1) {
      sessionManager.appendMessage(user(`question ${i} ${"x".repeat(4_000)}`) as never);
      sessionManager.appendMessage(claude([{ type: "text", text: `answer ${i}` }]) as never);
    }

    const gap = collectCodexThreadHistoryGap({
      sessionManager,
      threadId: "thread-1",
      prompt: "next",
      contextTokenBudget: 16_384 + 3_000,
    });

    expect(gap.droppedForBudget).toBeGreaterThan(0);
    expect(gap.messages[0]?.role).toBe("user");
    expect(texts(renderCodexReplayItems(gap.messages)).at(-1)).toBe("assistant: answer 5");
  });
});

describe("syncCodexThreadHistory", () => {
  async function bindingFor(sessionFile: string, historyEntryId?: string) {
    await writeCodexAppServerBinding(sessionFile, {
      threadId: "thread-1",
      cwd: "/repo",
      model: "gpt-6.1-terra",
      ...(historyEntryId ? { historyEntryId } : {}),
    });
    return (await readCodexAppServerBinding(sessionFile)) as CodexAppServerThreadBinding;
  }

  it("injects the unseen rows into the thread, then moves the cursor to the transcript leaf", async () => {
    const sessionFile = path.join(tempDir, "session.jsonl");
    const sessionManager = SessionManager.inMemory("/repo");
    buildTranscript(sessionManager);
    const binding = await bindingFor(sessionFile);
    const request = vi.fn(async () => ({}));

    const result = await syncCodexThreadHistory({
      client: { request },
      sessionFile,
      binding,
      sessionManager,
      attempt: {},
      prompt: "what did I say first?",
      warn: vi.fn(),
    });

    expect(result).toMatchObject({ replayed: 6, via: "inject_items" });
    expect(result.promptText).toBeUndefined();
    expect(request).toHaveBeenCalledWith(
      "thread/inject_items",
      {
        threadId: "thread-1",
        items: expect.arrayContaining([
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "My first message: the code word is PELICAN-42." },
            ],
          },
        ]),
      },
      expect.anything(),
    );
    expect((await readCodexAppServerBinding(sessionFile))?.historyEntryId).toBe(
      sessionManager.getLeafId(),
    );
  });

  it("sends nothing when the thread has seen every row, and still moves the cursor", async () => {
    const sessionFile = path.join(tempDir, "session.jsonl");
    const sessionManager = SessionManager.inMemory("/repo");
    sessionManager.appendMessage(
      user("own", { idempotencyKey: "codex-app-server:thread-1:turn-1:user:0" }) as never,
    );
    sessionManager.appendMessage(
      codex("own reply", "codex-app-server:thread-1:turn-1:assistant:1") as never,
    );
    const binding = await bindingFor(sessionFile);
    const request = vi.fn(async () => ({}));

    const result = await syncCodexThreadHistory({
      client: { request },
      sessionFile,
      binding,
      sessionManager,
      attempt: {},
      prompt: "next",
      warn: vi.fn(),
    });

    expect(result.replayed).toBe(0);
    expect(request).not.toHaveBeenCalled();
    expect((await readCodexAppServerBinding(sessionFile))?.historyEntryId).toBe(
      sessionManager.getLeafId(),
    );
  });

  it("puts the rows in front of the prompt when codex does not know thread/inject_items", async () => {
    const sessionFile = path.join(tempDir, "session.jsonl");
    const sessionManager = SessionManager.inMemory("/repo");
    buildTranscript(sessionManager);
    const binding = await bindingFor(sessionFile);
    const warn = vi.fn();
    const request = vi.fn(async () => {
      throw new CodexAppServerRpcError(
        { code: -32601, message: "method not found" },
        "thread/inject_items",
      );
    });

    const result = await syncCodexThreadHistory({
      client: { request },
      sessionFile,
      binding,
      sessionManager,
      attempt: {},
      prompt: "what did I say first?",
      warn,
    });

    expect(result.via).toBe("prompt");
    expect(result.promptText).toContain("PELICAN-42");
    expect(result.promptText?.trim().endsWith("what did I say first?")).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    // The cursor waits until the prompt carrying the rows is accepted.
    expect((await readCodexAppServerBinding(sessionFile))?.historyEntryId).toBeUndefined();
    await result.commit();
    expect((await readCodexAppServerBinding(sessionFile))?.historyEntryId).toBe(
      sessionManager.getLeafId(),
    );
  });
});
