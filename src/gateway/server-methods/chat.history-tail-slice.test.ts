import { afterEach, describe, expect, it } from "vitest";
import { HEARTBEAT_PROMPT } from "../../auto-reply/heartbeat.js";
import { listCaches } from "../../infra/cache-accounting.js";
import {
  limitChatDisplayMessages,
  projectChatDisplayMessages,
} from "../chat-display-projection.js";
import { buildChatHistoryCursor } from "../chat-history-cursor.js";
import {
  __chatHistoryProjectedRowsForTest,
  __resetChatHistoryProjectionMemoForTest,
  projectChatHistoryWindow,
} from "./chat.js";

// FORK 2026-12-08 (offload v2, lane H; bug-log `chat-history-tail-projects-whole-transcript`): a
// tail read projects only the transcript's last rows. What it serves, and the cursor it builds, must
// be exactly what the whole projection gives, wherever it stops: on a heartbeat pair, an abort echo
// and its resumed reply, an empty answer and the error after it. FORK 2026-12-23 (bug-log
// `chat-history-costs-whole-chat`): with claude-cli rows among them too, and each row once.

afterEach(() => {
  __resetChatHistoryProjectionMemoForTest();
});

const MAX_CHARS = 8_000;
const rowsProjected = (run: () => unknown): number => {
  const before = __chatHistoryProjectedRowsForTest();
  run();
  return __chatHistoryProjectedRowsForTest() - before;
};

const BASE_MS = Date.parse("2026-12-08T20:00:00.000Z");

/** `n` local rows with seqs 1..n, in pairs of eight shapes. */
function transcript(n: number, opts: { imported?: boolean } = {}): unknown[] {
  const rows: unknown[] = [];
  for (let k = 0; rows.length < n; k++) {
    const at = (i: number) => BASE_MS + (2 * k + i) * 1000;
    const shape = k % 8;
    if (shape === 0) {
      rows.push({ role: "user", content: HEARTBEAT_PROMPT, timestamp: at(0) });
      rows.push({
        role: "assistant",
        content: [{ type: "text", text: "HEARTBEAT_OK" }],
        timestamp: at(1),
      });
    } else if (shape === 3) {
      rows.push({
        role: "assistant",
        content: [{ type: "text", text: `partial answer ${k}` }],
        openclawAbort: { aborted: true },
        timestamp: at(0),
      });
      rows.push({
        role: "assistant",
        content: [{ type: "text", text: `partial answer ${k} and the rest` }],
        stopReason: "stop",
        timestamp: at(1),
      });
    } else if (shape === 5) {
      rows.push({ role: "assistant", content: [], stopReason: "stop", timestamp: at(0) });
      rows.push({
        role: "assistant",
        content: [{ type: "text", text: "the model failed" }],
        stopReason: "error",
        errorMessage: "boom",
        timestamp: at(1),
      });
    } else if (shape === 6) {
      rows.push({ role: "user", content: [{ type: "text", text: "   " }], timestamp: at(0) });
      rows.push({
        role: "assistant",
        content: `answer ${k}`,
        stopReason: "stop",
        timestamp: at(1),
      });
    } else {
      rows.push({
        role: "user",
        content: [{ type: "text", text: `prompt ${k}` }],
        timestamp: at(0),
      });
      rows.push({
        role: "assistant",
        content: [{ type: "text", text: `answer ${k}` }],
        stopReason: "stop",
        timestamp: at(1),
      });
    }
  }
  return rows.slice(0, n).map((row, i) => ({
    ...(row as object),
    __openclaw:
      opts.imported && i % 3 === 0
        ? { importedFrom: "claude-cli", externalId: `x${i}` }
        : { id: `e${i}`, seq: i + 1 },
  }));
}

/** What chat.history serves of `raw` for a tail of `limit`, from the rows `window` holds of it. */
function serve(
  raw: unknown[],
  window: { rows: Array<Record<string, unknown>>; from: number },
  limit: number,
) {
  const served = limitChatDisplayMessages(window.rows, limit);
  const cursor = buildChatHistoryCursor({
    plan: { kind: "tail", reset: false },
    epoch: "epoch-1",
    local: raw,
    window: window.rows,
    above: { rows: raw, end: window.from, maxChars: MAX_CHARS },
    served,
  });
  return { served: JSON.stringify(served), cursor };
}

const tail = (raw: unknown[], limit: number) =>
  projectChatHistoryWindow({ planKind: "tail", raw, maxChars: MAX_CHARS, limit });
const whole = (raw: unknown[]) => ({
  rows: projectChatDisplayMessages(raw, { maxChars: MAX_CHARS }),
  from: 0,
});

describe("chat.history tail: the rows it stops at equal the end of the whole projection", () => {
  it.each([
    ["local rows", false],
    ["local and claude-cli rows", true],
  ])("serves the same rows and cursor wherever it stops: %s", (_name, imported) => {
    let stopped = 0;
    for (const n of [
      ...Array.from({ length: 16 }, (_, i) => 100 + i),
      ...Array.from({ length: 16 }, (_, i) => 300 + i),
    ]) {
      const raw = transcript(n, { imported });
      const all = whole(raw);
      for (const limit of [1, 2, 3, 12, 40, 100]) {
        const window = tail(raw, limit);
        stopped += window.from > 0 ? 1 : 0;
        expect(serve(raw, window, limit)).toEqual(serve(raw, all, limit));
      }
    }
    // The cases above really stopped early, all but the longest tails of the shortest chats.
    expect(stopped).toBeGreaterThan(150);
  });

  it("looks at about the rows it serves, once each, and after an append at the new ones", () => {
    const raw = transcript(2000);
    expect(rowsProjected(() => tail(raw, 40))).toBeLessThan(80);
    // A shorter tail and the same one again find every row projected.
    expect(rowsProjected(() => [tail(raw, 1), tail(raw, 40)])).toBe(0);
    const grown = [...raw, ...transcript(2001).slice(2000)];
    expect(rowsProjected(() => tail(grown, 40))).toBe(1);
  });

  it("counts the prompts above the page as before, also with a row above it that was stored late", () => {
    const raw = transcript(300, { imported: true });
    // A row of the newest turns with an old time: the merge puts it far above the page.
    const [late] = raw.splice(295, 1);
    raw.splice(60, 0, late);
    for (const limit of [1, 12, 40]) {
      const window = tail(raw, limit);
      expect(window.from, `limit ${limit}`).toBeGreaterThan(60);
      expect(serve(raw, window, limit)).toEqual(serve(raw, whole(raw), limit));
    }
  });

  it("goes on past the rows the chat hides", () => {
    const raw = transcript(1500);
    // The newest 700 rows are heartbeat pairs, which the display hides.
    for (let i = 800; i < raw.length; i++) {
      const hb = i % 2 === 0;
      raw[i] = {
        role: hb ? "user" : "assistant",
        content: hb ? HEARTBEAT_PROMPT : [{ type: "text", text: "HEARTBEAT_OK" }],
        timestamp: BASE_MS + i * 1000,
        __openclaw: { id: `e${i}`, seq: i + 1 },
      };
    }
    for (const limit of [1, 40]) {
      const window = tail(raw, limit);
      expect(window.rows.length).toBeGreaterThan(limit);
      expect(serve(raw, window, limit)).toEqual(serve(raw, whole(raw), limit));
    }
  });

  it("asks the row before an empty reply whether it was a heartbeat's OK", () => {
    const empty = { role: "assistant", content: [], stopReason: "stop", timestamp: BASE_MS + 2 };
    const answer = { role: "assistant", content: "an answer", timestamp: BASE_MS + 3 };
    const row = (role: string, content: string) => ({ role, content, timestamp: BASE_MS + 1 });
    // One row more than the tail of 1 is the empty reply; the row before it decides if it shows.
    const texts = (rows: unknown[]) => rows.map((r) => (r as { content: unknown }).content);
    expect(texts(tail([row("user", HEARTBEAT_PROMPT), empty, answer], 1).rows)).toEqual([
      "an answer",
    ]);
    expect(texts(tail([row("user", "hello"), empty, answer], 1).rows)).toEqual([
      "hello",
      [],
      "an answer",
    ]);
    expect(texts(tail([empty, answer], 1).rows)).toEqual([[], "an answer"]);
  });

  it("projects a cursor page whole, and its rows serve the tail as well", () => {
    const raw = transcript(1200, { imported: true });
    const page = (rows: unknown[]) =>
      projectChatHistoryWindow({ planKind: "before", raw: rows, maxChars: MAX_CHARS, limit: 40 });
    expect(rowsProjected(() => page(raw))).toBe(raw.length);
    expect(page(raw)).toEqual(whole(raw));
    expect(rowsProjected(() => [page(raw), tail(raw, 1), tail(raw, 1000)])).toBe(0);
  });

  it("counts weak projections once and replaces their byte estimate when the cut changes", () => {
    const report = () =>
      listCaches().find((r) => r.name === "gateway.chat-history-projection-memo");
    __resetChatHistoryProjectionMemoForTest();
    expect(report()).toMatchObject({ entries: 0, bytes: 0 });
    const raw = [
      { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(12000) }] },
    ];
    const project = (maxChars: number) =>
      projectChatHistoryWindow({ planKind: "tail", raw, maxChars, limit: 1 });
    project(100);
    const small = report();
    expect(small).toMatchObject({ entries: 1, bytesBasis: "estimate" });
    expect(small!.bytes).toBeGreaterThan(100);
    project(100);
    expect(report()).toEqual(small);
    project(6000);
    expect(report()?.entries).toBe(1);
    expect(report()!.bytes).toBeGreaterThan(small!.bytes + 5000);
    __resetChatHistoryProjectionMemoForTest();
    expect(report()).toMatchObject({ entries: 0, bytes: 0 });
  });

  it("projects a row again when it is cut to another length, or counts from the clock", () => {
    const raw = transcript(50);
    tail(raw, 40);
    const cut = () =>
      projectChatHistoryWindow({ planKind: "tail", raw, maxChars: 10, limit: 1000 });
    expect(rowsProjected(cut)).toBe(raw.length);
    // `retryAfter` counts down, so that row alone is made anew at every read.
    const limited = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "429 rate_limit_error: This request would exceed the rate limit",
      timestamp: BASE_MS,
    };
    const rows = [...raw.slice(0, 25), limited, ...raw.slice(25)];
    const outcomes = tail(rows, 1000).rows.map((r) => r.outcome as { recoverable?: boolean });
    expect(outcomes.filter((outcome) => outcome?.recoverable)).toHaveLength(1);
    expect(rowsProjected(() => tail(rows, 1000))).toBe(1);
  });
});
