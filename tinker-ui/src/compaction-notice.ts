// FORK 2026-12-22 (owner request, 07:48): a chat shows openly, for the whole time, that it is compacting.
//
// The chat's own notice for a compaction, drawn as one row of the thinking indicator (the stack of the
// turn row and the job rows, longjob-rows.ts), so it shows in every chat view the indicator shows in:
// ordinary chats, mega-chats and phone mode. Until now a compaction showed only as a pulse on the
// context panel's buttons and a toast at its end, so a chat that compacted for two minutes looked frozen.
//
// The source is the A1 `stream:"compaction"` contract every executor emits (src/infra/
// compaction-telemetry.ts for the gateway, the bridge's A3 for the Claude Code CLI's own auto-compact
// and a typed /compact): `start`, then `end` with `completed`. app.ts keeps the live start per session
// (compactionStartedAt, bounded by COMPACTION_LIVE_MAX_MS so a lost `end` cannot hold the row forever)
// and the last end per session; this module only turns those into a row.
//
//   live   dots, "Compacting the conversation…", and a clock that ticks (the page's one clock updates
//          `.job-run[data-started-at]` rows), so it reads as work in progress, never as a hang.
//   ended  no dots, no ticking: "Conversation compacted" (or that it did not finish) and how long it
//          took, for COMPACTED_NOTICE_MS, then the row goes. The transcript keeps its own record.

import { longjobDuration, type IndicatorLayer } from "./longjob-rows.js";

/** How long the ended row stays before it goes. */
export const COMPACTED_NOTICE_MS = 12_000;

/** The dots' colour: the chat's muted accent, the same family as the context panel's pulse. */
const NOTICE_COLOR = "#8FA9C9";

/** A compaction start that has had no end yet. */
export type CompactionNoticeLive = { at: number; trigger?: string };

/** The last end seen for a session, read off its A1 `end` payload. */
export type CompactionNoticeEnd = {
  at: number;
  completed: boolean;
  willRetry: boolean;
  durationMs?: number;
  tokensBefore?: number;
  tokensAfter?: number;
};

function count(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * The end record of one A1 payload, or null when it is not an `end`. Token counts are kept only when
 * the payload says they are exact (provenance "exact"): the engram path sends a store-wide total.
 * Duration: the payload's own, else the time since the start this page saw, else unknown.
 */
export function readCompactionEnd(
  data: unknown,
  now: number,
  startedAt: number | undefined,
): CompactionNoticeEnd | null {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  if (d.phase !== "end") {
    return null;
  }
  const exact = d.provenance === "exact";
  const durationMs =
    count(d.durationMs) ??
    (startedAt !== undefined && Number.isFinite(startedAt) && now >= startedAt
      ? now - startedAt
      : undefined);
  const end: CompactionNoticeEnd = {
    at: now,
    completed: d.completed === true,
    willRetry: d.willRetry === true,
  };
  if (durationMs !== undefined) {
    end.durationMs = durationMs;
  }
  if (exact) {
    const before = count(d.tokensBefore);
    const after = count(d.tokensAfter);
    if (before !== undefined && after !== undefined) {
      end.tokensBefore = before;
      end.tokensAfter = after;
    }
  }
  return end;
}

function kTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n));
}

/**
 * The notice row for the viewed chat, as one indicator layer, or null when there is nothing to say.
 * A live start wins over an older end (a retry after a failed attempt shows as running again).
 */
export function compactionNoticeLayer(input: {
  live?: CompactionNoticeLive;
  ended?: CompactionNoticeEnd;
  now: number;
  esc: (s: string) => string;
}): IndicatorLayer | null {
  const { live, ended, now, esc } = input;
  if (live && Number.isFinite(live.at)) {
    const head =
      live.trigger === "manual"
        ? "🗜️ Compacting the conversation… (asked by hand)"
        : "🗜️ Compacting the conversation…";
    const html = `<div class="thinking-run job-run compaction-run" data-compaction="live" data-started-at="${live.at}" title="Older turns are being summarised so the chat fits its context. It goes on by itself when this ends; nothing is lost." style="--thinking-dot-color:${NOTICE_COLOR}">
  <div class="thinking-dots"><span></span><span></span><span></span></div>
  <span class="thinking-model">${esc(head)}</span>
  <span class="thinking-elapsed">${longjobDuration(Math.max(0, now - live.at) / 1000)}</span>
</div>`;
    return { startedAt: live.at, html };
  }
  if (ended && now - ended.at < COMPACTED_NOTICE_MS) {
    let head: string;
    if (ended.completed) {
      const sizes =
        ended.tokensBefore !== undefined && ended.tokensAfter !== undefined
          ? ` · ${kTokens(ended.tokensBefore)} → ${kTokens(ended.tokensAfter)} tokens`
          : "";
      head = `✅ Conversation compacted${sizes}`;
    } else if (ended.willRetry) {
      head = "🗜️ Compaction did not finish · trying again";
    } else {
      head = "⚠️ Compaction did not finish · the chat goes on as before";
    }
    const took = ended.durationMs !== undefined ? longjobDuration(ended.durationMs / 1000) : "";
    const html = `<div class="thinking-run job-run job-run-ended compaction-run" data-compaction="${ended.completed ? "done" : "failed"}">
  <span class="thinking-model">${esc(head)}</span>
  <span class="thinking-elapsed">${took}</span>
</div>`;
    return { startedAt: ended.at, html };
  }
  return null;
}
