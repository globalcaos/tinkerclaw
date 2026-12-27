import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatEmitter } from "../chat-emitter.js";
import type { PrefrontalNode } from "../topology.js";

const node = (label: string) => ({ label, model: "claude-sonnet-5-5" }) as PrefrontalNode;

describe("ChatEmitter", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("tells what happened in the order it happened", () => {
    const sent: string[] = [];
    const emitter = new ChatEmitter({
      minIntervalMs: 10,
      maxIntervalMs: 1000,
      emitFn: (markdown) => sent.push(markdown),
    });
    emitter.onSpawned(node("first"));
    emitter.onStuck(node("first"));
    emitter.onEnded(node("first"), "ok");
    emitter.onSpawned(node("second"));
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);
    expect(sent[0].split("\n").filter((line) => /first|second/.test(line))).toEqual([
      "▸ **first** started (claude-sonnet-5-5)",
      "⚠ **first** appears stuck",
      "✓ **first** finished — ok",
      "▸ **second** started (claude-sonnet-5-5)",
    ]);
  });
});

describe("ChatEmitter.destroy", () => {
  let sent: string[];
  let emitter: ChatEmitter;
  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    emitter = new ChatEmitter({
      minIntervalMs: 30_000,
      maxIntervalMs: 180_000,
      emitFn: (markdown) => void sent.push(markdown),
    });
  });
  afterEach(() => vi.useRealTimers());

  it("sends what is still queued", () => {
    emitter.onSpawned(node("first"));
    vi.runAllTimers();
    emitter.onEnded(node("first"), "ok"); // waits for the interval
    expect(sent).toHaveLength(1);
    emitter.destroy();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("**first** finished — ok");
  });

  it("sends nothing after that, and nothing when nothing is queued", () => {
    emitter.destroy();
    emitter.onSpawned(node("late"));
    emitter.onStuck(node("late"));
    vi.runAllTimers();
    emitter.destroy();
    expect(sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
