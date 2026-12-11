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
    for (const id of ["r-orphan", "r-drained", "r-retry", "r-none"]) {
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

  it("arms nothing for a run with no buffer or no id", () => {
    const onDrop = vi.fn();
    expireToolEventsForRunLater("r-none", { graceMs: 1, onDrop });
    expireToolEventsForRunLater(undefined, { graceMs: 1, onDrop });
    vi.advanceTimersByTime(10);
    expect(onDrop).not.toHaveBeenCalled();
  });
});
