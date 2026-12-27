import { describe, expect, it } from "vitest";
import {
  COMPACTED_NOTICE_MS,
  compactionNoticeLayer,
  readCompactionEnd,
} from "./compaction-notice.js";

const NOW = 1_800_000_000_000;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

describe("compactionNoticeLayer", () => {
  it("says it is compacting while a start has no end, with a clock the page ticks", () => {
    const layer = compactionNoticeLayer({ live: { at: NOW - 65_000 }, now: NOW, esc });
    expect(layer?.startedAt).toBe(NOW - 65_000);
    expect(layer?.html).toContain("Compacting the conversation…");
    expect(layer?.html).toContain('data-compaction="live"');
    expect(layer?.html).toContain(`data-started-at="${NOW - 65_000}"`);
    expect(layer?.html).toContain("thinking-dots");
    expect(layer?.html).toContain("job-run");
  });

  it("names a compaction asked by hand", () => {
    const layer = compactionNoticeLayer({
      live: { at: NOW, trigger: "manual" },
      now: NOW,
      esc,
    });
    expect(layer?.html).toContain("(asked by hand)");
  });

  it("turns into 'compacted' after a completed end, with no dots and no ticking clock", () => {
    const end = readCompactionEnd(
      { phase: "end", completed: true, durationMs: 42_000 },
      NOW,
      undefined,
    );
    const layer = compactionNoticeLayer({ ended: end ?? undefined, now: NOW + 1000, esc });
    expect(layer?.html).toContain("Conversation compacted");
    expect(layer?.html).toContain('data-compaction="done"');
    expect(layer?.html).not.toContain("thinking-dots");
    expect(layer?.html).not.toContain("data-started-at");
  });

  it("goes away after COMPACTED_NOTICE_MS", () => {
    const end = readCompactionEnd({ phase: "end", completed: true }, NOW, NOW - 5000);
    expect(
      compactionNoticeLayer({ ended: end!, now: NOW + COMPACTED_NOTICE_MS - 1, esc }),
    ).not.toBeNull();
    expect(compactionNoticeLayer({ ended: end!, now: NOW + COMPACTED_NOTICE_MS, esc })).toBeNull();
  });

  it("says plainly when a compaction did not finish, and when it will retry", () => {
    const failed = readCompactionEnd({ phase: "end", completed: false }, NOW, undefined)!;
    expect(compactionNoticeLayer({ ended: failed, now: NOW, esc })?.html).toContain(
      "did not finish · the chat goes on as before",
    );
    const retry = readCompactionEnd(
      { phase: "end", completed: false, willRetry: true },
      NOW,
      undefined,
    )!;
    expect(compactionNoticeLayer({ ended: retry, now: NOW, esc })?.html).toContain("trying again");
  });

  it("a live start wins over an older end", () => {
    const end = readCompactionEnd(
      { phase: "end", completed: false, willRetry: true },
      NOW,
      undefined,
    )!;
    const layer = compactionNoticeLayer({
      live: { at: NOW + 500 },
      ended: end,
      now: NOW + 1000,
      esc,
    });
    expect(layer?.html).toContain('data-compaction="live"');
  });

  it("draws nothing with no start and no end", () => {
    expect(compactionNoticeLayer({ now: NOW, esc })).toBeNull();
  });
});

describe("readCompactionEnd", () => {
  it("ignores anything but an end", () => {
    expect(readCompactionEnd({ phase: "start" }, NOW, undefined)).toBeNull();
    expect(readCompactionEnd(null, NOW, undefined)).toBeNull();
  });

  it("keeps token counts only when they are exact", () => {
    const exact = readCompactionEnd(
      {
        phase: "end",
        completed: true,
        provenance: "exact",
        tokensBefore: 182_000,
        tokensAfter: 38_400,
      },
      NOW,
      undefined,
    )!;
    expect(compactionNoticeLayer({ ended: exact, now: NOW, esc })?.html).toContain(
      "182k → 38k tokens",
    );
    const store = readCompactionEnd(
      {
        phase: "end",
        completed: true,
        provenance: "store",
        tokensBefore: 9_000_000,
        tokensAfter: 1,
      },
      NOW,
      undefined,
    )!;
    expect(store.tokensBefore).toBeUndefined();
  });

  it("takes the duration from the payload, else from the start this page saw", () => {
    expect(
      readCompactionEnd({ phase: "end", durationMs: 7000 }, NOW, NOW - 99_000)?.durationMs,
    ).toBe(7000);
    expect(readCompactionEnd({ phase: "end" }, NOW, NOW - 21_000)?.durationMs).toBe(21_000);
    expect(readCompactionEnd({ phase: "end" }, NOW, undefined)?.durationMs).toBeUndefined();
  });
});
