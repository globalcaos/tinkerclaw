/**
 * FORK (2026-04-25): per-run tool-event buffer for tinker-bridge.
 *
 * tinker-bridge cannot put tool_use blocks in the assistant message (the comment
 * around `buildContent` in `stream.ts` explains why — pi-agent-core would
 * re-execute them via OpenClaw's exec tool and trip the prefrontal gate).
 * That keeps live LLM context clean but leaves the OpenClaw session
 * transcript with no record of the tool calls — so when Tinker reloads
 * `agent:main:main` from history, every tinker-bridge turn looks empty.
 *
 * This module buffers tool start/result events keyed by the OpenClaw
 * `runId`. The fork's `onTurnComplete` hook drains the buffer at the end of
 * the turn and persists each event as a `customType: "tinker-bridge-tool"`
 * entry on the active session via `sessionManager.appendCustomEntry`.
 * Tinker's session-history loader picks those up and renders the same
 * single-line-collapsed / expandable bubble it shows for live tool events.
 *
 * The buffer is in-process state — it is not persisted to disk. If the
 * gateway crashes mid-turn the events are lost, but the user already lost
 * the turn at that point so this is a tolerable failure mode.
 */
import type { ToolBufferedEvent } from "./tool-buffer.types.js";

const buffers = new Map<string, ToolBufferedEvent[]>();
/**
 * The number of each run's last recorded event (the orphan expiry below compares against it).
 * FORK 2026-12-22 (bug id tool-expiry-by-clock): a counter, not the wall clock. Two readings of the clock
 * told "recorded since the stream ended" before, and a clock that was set back in between made new events
 * look old. The number also tells a new buffer of the run from the one the stream left.
 */
const lastRecordedAt = new Map<string, number>();
let recordCount = 0;

/**
 * FORK 2026-12-09 (gateway RAM, lane CHURN; bug-log `tinker-bridge-tool-buffer-orphans`): how long a
 * run's buffer may outlive the stream that filled it before it is dropped unread. The turn-end drain
 * (`onTurnComplete`) runs seconds after the stream ends, a compaction in between at most minutes;
 * a buffer still here after this is one no drain will come for (an attempt that threw before its
 * turn-end hooks), and until now it stayed for the life of the process, tool results included.
 */
export const TOOL_BUFFER_ORPHAN_GRACE_MS = 30 * 60_000;

const orphanStats = { runsDropped: 0, eventsDropped: 0 };

/**
 * 2026-12-22 (bug-log `tool-buffer-timer-retains-turn`): the pending expiry of each run. The drain
 * and the discard cancel it. A timer left armed for its 30 minutes kept `opts` alive, and with it
 * whatever scope the caller's `onDrop` closed over: for the bridge's stream, the turn's whole message
 * list (a 205 MB mega-chat transcript is ~350 MB of rows), once per tool-bearing turn.
 */
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

function cancelExpiry(runId: string): void {
  const timer = expiryTimers.get(runId);
  if (timer !== undefined) {
    clearTimeout(timer);
    expiryTimers.delete(runId);
  }
}

// FORK (Mechanism A): `event` is stored verbatim, so a START event's optional
// `textOffset` (the assistant-text char count before the tool fired) is
// threaded straight through to the drain in `onTurnComplete` with no extra
// handling here — the field rides along inside the discriminated union.
export function recordToolEvent(runId: string | undefined, event: ToolBufferedEvent): void {
  if (!runId) {
    return;
  }
  let arr = buffers.get(runId);
  if (!arr) {
    arr = [];
    buffers.set(runId, arr);
  }
  arr.push(event);
  lastRecordedAt.set(runId, ++recordCount);
}

/** Atomically read + clear all buffered events for a runId. */
export function consumeToolEventsForRun(runId: string): ToolBufferedEvent[] {
  const arr = buffers.get(runId);
  if (!arr) {
    return [];
  }
  buffers.delete(runId);
  lastRecordedAt.delete(runId);
  cancelExpiry(runId);
  return arr;
}

/**
 * Called when a stream that recorded into `runId` ends, however it ended. After the grace, the
 * buffer is dropped if it is still there AND nothing was recorded into it since the stream ended
 * (a retry of the run that is still recording keeps it; the drain having run leaves nothing to
 * drop). The timer never holds the process open. `onDrop` gets the count, for the caller's log.
 */
export function expireToolEventsForRunLater(
  runId: string | undefined,
  opts: { graceMs?: number; onDrop?: (runId: string, events: number) => void } = {},
): void {
  if (!runId || !buffers.has(runId)) {
    return;
  }
  const endedAt = lastRecordedAt.get(runId);
  const onDrop = opts.onDrop;
  cancelExpiry(runId);
  const timer = setTimeout(() => {
    expiryTimers.delete(runId);
    const arr = buffers.get(runId);
    if (!arr) {
      return;
    }
    if (lastRecordedAt.get(runId) !== endedAt) {
      return;
    }
    discardToolEventsForRun(runId);
    orphanStats.runsDropped += 1;
    orphanStats.eventsDropped += arr.length;
    onDrop?.(runId, arr.length);
  }, opts.graceMs ?? TOOL_BUFFER_ORPHAN_GRACE_MS);
  timer.unref?.();
  expiryTimers.set(runId, timer);
}

/** Runs buffered now, and what the orphan expiry dropped since start (diagnostics and tests). */
export function toolBufferStats(): {
  runs: number;
  runsDropped: number;
  eventsDropped: number;
  armedExpiries: number;
} {
  return { runs: buffers.size, ...orphanStats, armedExpiries: expiryTimers.size };
}

/**
 * FORK 2026-10-09 (fractal-ledger.ts): read a run's buffered events WITHOUT clearing them. The
 * Fractal ledger snapshots a `fractal-<P>` run's tool calls at its result line, before the
 * turn-end drain above persists and clears them; the drain must still find every event.
 */
export function peekToolEventsForRun(runId: string): ToolBufferedEvent[] {
  return [...(buffers.get(runId) ?? [])];
}

/** Drop a buffer without reading it (called when a turn aborts). */
export function discardToolEventsForRun(runId: string): void {
  buffers.delete(runId);
  lastRecordedAt.delete(runId);
  cancelExpiry(runId);
}

export type { ToolBufferedEvent };
