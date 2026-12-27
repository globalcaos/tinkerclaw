import { describe, expect, it } from "vitest";
import { prewarmMergeMemos } from "./cli-session-history.merge.js";

// FORK 2026-12-23 (bug-log `chat-history-costs-whole-chat`): every chat.history call of a chat with
// claude-cli rows went through all its rows ahead of the merge and gave the event loop a turn per
// 1,000 of them. On a busy gateway those turns are most of what a poll of an unchanged chat waits for.

/** `count` rows whose text is only ever read once, and how often it was read. */
function chatRows(count: number) {
  const reads = { count: 0 };
  const rows = Array.from({ length: count }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    timestamp: i,
    get content() {
      reads.count += 1;
      return `text ${i}`;
    },
  }));
  return { rows, reads };
}

async function prewarm(rows: readonly unknown[], sliceMs?: number) {
  let turns = 0;
  let slices = 0;
  await prewarmMergeMemos(rows, {
    ...(sliceMs === undefined ? {} : { sliceMs }),
    pause: async () => {
      turns += 1;
    },
    runSlice: (fn) => {
      slices += 1;
      return fn();
    },
  });
  return { turns, slices };
}

describe("prewarmMergeMemos", () => {
  it("looks at a row once, and an unchanged chat costs no turn of the event loop", async () => {
    const { rows, reads } = chatRows(5000);
    await prewarm(rows);
    const first = reads.count;
    expect(first).toBeGreaterThanOrEqual(5000);
    expect(await prewarm(rows)).toEqual({ turns: 0, slices: 1 });
    expect(reads.count).toBe(first);
  });

  it("only looks at the new rows of a chat that grew, wherever they are", async () => {
    const { rows, reads } = chatRows(5000);
    await prewarm(rows);
    const more = chatRows(3);
    const grown = [
      ...rows.slice(0, 2500),
      more.rows[0],
      ...rows.slice(2500),
      ...more.rows.slice(1),
    ];
    const before = reads.count;
    expect((await prewarm(grown)).turns).toBe(0);
    expect(reads.count).toBe(before);
    expect(more.reads.count).toBeGreaterThanOrEqual(3);
  });

  it("gives the loop a turn when a slice has had its time", async () => {
    const { rows, reads } = chatRows(50);
    // No time at all: a slice does one row.
    expect(await prewarm(rows, 0)).toEqual({ turns: 49, slices: 50 });
    expect(reads.count).toBeGreaterThanOrEqual(50);
  });
});
