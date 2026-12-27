import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consumeToolEventsForRun,
  discardToolEventsForRun,
  expireToolEventsForRunLater,
  recordToolEvent,
  toolBufferStats,
  type ToolBufferedEvent,
} from "./tool-buffer.js";

// FORK 2026-12-09 (gateway RAM, lane CHURN): a run's buffered tool events used to stay for the life
// of the process when no turn-end drain came. The stream's end now arms an expiry that drops them,
// unless the drain took them or the run recorded again since.

const ev = (id: string): ToolBufferedEvent =>
  ({ phase: "start", toolCallId: id, name: "Bash" }) as unknown as ToolBufferedEvent;

describe("tool-buffer orphan expiry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    for (const id of [
      "r-orphan",
      "r-drained",
      "r-retry",
      "r-none",
      "r-keep",
      "r-gone",
      "r-twice",
    ]) {
      discardToolEventsForRun(id);
    }
    vi.useRealTimers();
  });

  it("drops a buffer no drain came for, after the grace, and says how many events", () => {
    recordToolEvent("r-orphan", ev("a"));
    recordToolEvent("r-orphan", ev("b"));
    const onDrop = vi.fn();
    const before = toolBufferStats();
    expireToolEventsForRunLater("r-orphan", { graceMs: 1_000, onDrop });
    vi.advanceTimersByTime(999);
    expect(onDrop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onDrop).toHaveBeenCalledWith("r-orphan", 2);
    expect(consumeToolEventsForRun("r-orphan")).toEqual([]);
    expect(toolBufferStats().eventsDropped - before.eventsDropped).toBe(2);
  });

  it("leaves a buffer the drain already took, and the drain still gets everything", () => {
    recordToolEvent("r-drained", ev("a"));
    const onDrop = vi.fn();
    expireToolEventsForRunLater("r-drained", { graceMs: 1_000, onDrop });
    expect(consumeToolEventsForRun("r-drained")).toHaveLength(1);
    vi.advanceTimersByTime(5_000);
    expect(onDrop).not.toHaveBeenCalled();
  });

  it("keeps a buffer the run recorded into after the stream ended (a retry still running)", () => {
    recordToolEvent("r-retry", ev("a"));
    const onDrop = vi.fn();
    expireToolEventsForRunLater("r-retry", { graceMs: 1_000, onDrop });
    vi.advanceTimersByTime(10);
    recordToolEvent("r-retry", ev("b"));
    vi.advanceTimersByTime(2_000);
    expect(onDrop).not.toHaveBeenCalled();
    expect(consumeToolEventsForRun("r-retry")).toHaveLength(2);
  });

  // FORK 2026-12-22 (bug id tool-expiry-by-clock): "since the stream ended" was read off the wall clock, which can go back.
  it("keeps what a retry recorded when the clock was set back in between", () => {
    recordToolEvent("r-retry", ev("a"));
    const onDrop = vi.fn();
    expireToolEventsForRunLater("r-retry", { graceMs: 1_000, onDrop });
    vi.advanceTimersByTime(10);
    vi.setSystemTime(Date.now() - 60_000);
    recordToolEvent("r-retry", ev("b"));
    vi.advanceTimersByTime(2_000);
    expect(consumeToolEventsForRun("r-retry")).toEqual([ev("a"), ev("b")]);
    expect(onDrop).not.toHaveBeenCalled();
  });

  it("keeps a second buffer of the run, begun after the drain took the first", () => {
    recordToolEvent("r-drained", ev("a"));
    const onDrop = vi.fn();
    expireToolEventsForRunLater("r-drained", { graceMs: 1_000, onDrop });
    consumeToolEventsForRun("r-drained");
    vi.advanceTimersByTime(10);
    vi.setSystemTime(Date.now() - 60_000);
    recordToolEvent("r-drained", ev("b"));
    vi.advanceTimersByTime(2_000);
    expect(consumeToolEventsForRun("r-drained")).toEqual([ev("b")]);
    expect(onDrop).not.toHaveBeenCalled();
  });

  // 2026-12-22 (bug-log `tool-buffer-timer-retains-turn`): the 30-minute timer stayed armed after the
  // drain and kept `opts.onDrop` alive, and with it the bridge stream's scope (the turn's whole
  // message list). CONTROL: on develop the first test fails, one timer is still pending.
  it("the drain cancels the pending expiry, so nothing keeps the callback after the turn", () => {
    recordToolEvent("r-keep", ev("a"));
    expireToolEventsForRunLater("r-keep", { onDrop: vi.fn() });
    expect(vi.getTimerCount()).toBe(1);
    expect(consumeToolEventsForRun("r-keep")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(toolBufferStats().armedExpiries).toBe(0);
  });

  it("a discard cancels the pending expiry too", () => {
    recordToolEvent("r-gone", ev("a"));
    expireToolEventsForRunLater("r-gone", { onDrop: vi.fn() });
    discardToolEventsForRun("r-gone");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a run whose stream ends twice keeps one expiry, and it still drops an orphan", () => {
    recordToolEvent("r-twice", ev("a"));
    const onDrop = vi.fn();
    expireToolEventsForRunLater("r-twice", { graceMs: 1_000, onDrop });
    expireToolEventsForRunLater("r-twice", { graceMs: 1_000, onDrop });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(toolBufferStats().armedExpiries).toBe(0);
  });

  it("arms nothing for a run with no buffer or no id", () => {
    const onDrop = vi.fn();
    expireToolEventsForRunLater("r-none", { graceMs: 1, onDrop });
    expireToolEventsForRunLater(undefined, { graceMs: 1, onDrop });
    vi.advanceTimersByTime(10);
    expect(onDrop).not.toHaveBeenCalled();
  });
});
