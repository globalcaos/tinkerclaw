import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const emitEventMock = vi.hoisted(() => vi.fn());
vi.mock("../../../infra/events/emit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/events/emit.js")>()),
  emitEvent: (...args: unknown[]) => emitEventMock(...args),
}));

import { getCatalogEvent } from "../../../infra/events/catalog.js";
import contextPruningExtension, { CONTEXT_EVICT_EVENT } from "./extension.js";
import { setContextPruningRuntime } from "./runtime.js";
import { DEFAULT_CONTEXT_PRUNING_SETTINGS } from "./settings.js";
import { resetStickyReplacementsForTest } from "./sticky.js";

// FORK 2026-12-13 (Thalamus economy, lane B): the pruner's replacements are STICKY (every later
// call sends the same trimmed prefix the provider cached) and each pass that changed something
// writes ONE `context.evict` row. Synthetic messages; only the shape matters.

type Handler = (
  event: { messages: AgentMessage[] },
  ctx: ExtensionContext,
) => { messages: AgentMessage[] } | undefined;

function register(): Handler {
  let handler: Handler | undefined;
  contextPruningExtension({
    on: (name: string, fn: Handler) => {
      if (name === "context") {
        handler = fn;
      }
    },
  } as unknown as ExtensionAPI);
  if (!handler) {
    throw new Error("no context handler");
  }
  return handler;
}

const user = (text: string): AgentMessage =>
  ({ role: "user", content: text, timestamp: 1 }) as AgentMessage;
const assistant = (text: string): AgentMessage =>
  ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
    stopReason: "stop",
    timestamp: 1,
  }) as unknown as AgentMessage;
const toolResult = (id: string, chars: number): AgentMessage =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text: "R".repeat(chars) }],
    timestamp: 1,
  }) as unknown as AgentMessage;

// 5k-token window = 20k chars: a 10k-char result puts the fill at ~0.5, over softTrim (0.3);
// trimmed to ~3.1k it falls under hardClear (0.5), so one result is trimmed, none cleared.
const HISTORY = [
  user("start"),
  toolResult("call_big", 10_000),
  assistant("a1"),
  assistant("a2"),
  assistant("a3"),
];
const ctx = { model: { contextWindow: 5_000 } } as unknown as ExtensionContext;

function sessionWith(stickyKey: string, lastCacheTouchAt: number) {
  const sessionManager = {};
  setContextPruningRuntime(sessionManager as never, {
    settings: { ...DEFAULT_CONTEXT_PRUNING_SETTINGS, ttlMs: 60 * 60 * 1000 },
    isToolPrunable: () => true,
    lastCacheTouchAt,
    sessionKey: "agent:main:tinker:lane-b",
    stickyKey,
  });
  return { ...ctx, sessionManager } as unknown as ExtensionContext;
}

const textOf = (message: AgentMessage | undefined) =>
  ((message as { content: Array<{ text: string }> } | undefined)?.content ?? [])[0]?.text ?? "";

describe("context pruning: sticky replacements and the context.evict row", () => {
  beforeEach(() => {
    emitEventMock.mockReset();
    resetStickyReplacementsForTest();
  });

  it("prunes on a cold cache, writes one row, and re-sends the same trimmed result while warm", () => {
    const handler = register();
    const cold = sessionWith("session-1", Date.now() - 2 * 60 * 60 * 1000);
    const first = handler({ messages: HISTORY }, cold);
    const trimmed = textOf(first?.messages[1]);
    expect(trimmed).toContain("[Tool result trimmed:");
    expect(trimmed.length).toBeLessThan(4_000);

    expect(emitEventMock).toHaveBeenCalledTimes(1);
    const [name, record] = emitEventMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(name).toBe(CONTEXT_EVICT_EVENT);
    expect(record).toMatchObject({
      sessionKey: "agent:main:tinker:lane-b",
      label: "tool-evict",
      n1: 1,
      fields: {
        trimmed: 1,
        cleared: 0,
        reason: "cache-cold",
        lane: "embedded",
        provenance: "estimated",
        recoverable: "transcript",
      },
    });
    const { n2, n3, n4 } = record as { n2: number; n3: number; n4: number };
    expect(n3).toBeGreaterThan(n4);
    expect(n2).toBe(n3 - n4);
    const declared = getCatalogEvent(CONTEXT_EVICT_EVENT);
    expect(Object.keys(record.fields as object).filter((k) => !declared?.fields[k])).toEqual([]);

    // A new attempt inside the TTL (a fresh runtime, the untouched transcript plus a new turn):
    // before the fix this sent the full 10k result again and missed the cache just written.
    const warm = sessionWith("session-1", Date.now());
    const next = handler({ messages: [...HISTORY, user("more")] }, warm);
    expect(textOf(next?.messages[1])).toBe(trimmed);
    expect(next?.messages[5]).toEqual(user("more"));
    expect(emitEventMock).toHaveBeenCalledTimes(1);
  });

  it("never touches the input array, and another chat keeps its full result", () => {
    const handler = register();
    const original = textOf(HISTORY[1]);
    handler({ messages: HISTORY }, sessionWith("session-1", Date.now() - 2 * 60 * 60 * 1000));
    expect(textOf(HISTORY[1])).toBe(original);
    const other = handler({ messages: HISTORY }, sessionWith("session-2", Date.now()));
    expect(other).toBeUndefined();
  });

  it("writes no row and changes nothing when a cold pass has nothing to prune", () => {
    const handler = register();
    const small = [
      user("start"),
      toolResult("call_small", 100),
      assistant("a1"),
      assistant("a2"),
      assistant("a3"),
    ];
    expect(handler({ messages: small }, sessionWith("session-3", 1))).toBeUndefined();
    expect(emitEventMock).not.toHaveBeenCalled();
  });
});
