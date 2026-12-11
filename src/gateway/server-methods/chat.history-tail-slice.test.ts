import { afterEach, describe, expect, it } from "vitest";
import { HEARTBEAT_PROMPT } from "../../auto-reply/heartbeat.js";
import {
  limitChatDisplayMessages,
  projectChatDisplayMessages,
} from "../chat-display-projection.js";
import { buildChatHistoryCursor } from "../chat-history-cursor.js";
import {
  __chatHistoryProjectedRowsForTest,
  __resetChatHistoryProjectionMemoForTest,
  projectChatHistoryWindow,
  TAIL_PROJECTION_MIN_ROWS,
} from "./chat.js";

// FORK 2026-12-08 (offload v2, lane H; bug-log `chat-history-tail-projects-whole-transcript`): a
// tail read projects only the transcript's last rows. What it serves, and the cursor it builds, must
// be exactly what the whole projection gives, wherever the slice starts: on a heartbeat pair, an
// abort echo and its resumed reply, an empty answer and the error after it.

afterEach(() => {
  __resetChatHistoryProjectionMemoForTest();
});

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
    __openclaw: {
      id: `e${i}`,
      seq: i + 1,
      ...(opts.imported && i % 3 === 0 ? { importedFrom: "claude-cli" } : {}),
    },
  }));
}

function serve(raw: unknown[], window: Array<Record<string, unknown>>, limit: number) {
  const served = limitChatDisplayMessages(window, limit);
  const cursor = buildChatHistoryCursor({
    plan: { kind: "tail", reset: false },
    epoch: "epoch-1",
    local: raw,
    window,
    served,
  });
  return { served: JSON.stringify(served), cursor };
}

describe("chat.history tail: the slice projection equals the whole projection", () => {
  it("serves the same rows and cursor wherever the slice starts", () => {
    let sliced = 0;
    for (const n of [
      ...Array.from({ length: 16 }, (_, i) => 300 + i),
      ...Array.from({ length: 16 }, (_, i) => 600 + i),
    ]) {
      const raw = transcript(n);
      const whole = projectChatDisplayMessages(raw);
      for (const limit of [1, 12, 40, 100]) {
        const before = __chatHistoryProjectedRowsForTest();
        const window = projectChatHistoryWindow({
          sessionKey: `k${n}`,
          planKind: "tail",
          raw,
          noImports: true,
          maxChars: undefined,
          limit,
        });
        if (__chatHistoryProjectedRowsForTest() - before < raw.length) {
          sliced += 1;
        }
        expect(serve(raw, window, limit)).toEqual(serve(raw, whole, limit));
      }
    }
    // The cases above really ran on slices, not on the whole-projection fallback.
    expect(sliced).toBeGreaterThan(80);
  });

  it("projects only the slice, once, and again after an append", () => {
    const raw = transcript(2000);
    const params = {
      sessionKey: "big",
      planKind: "tail" as const,
      noImports: true,
      maxChars: undefined,
    };
    const rows = () => __chatHistoryProjectedRowsForTest();
    let before = rows();
    projectChatHistoryWindow({ ...params, raw, limit: 40 });
    expect(rows() - before).toBe(TAIL_PROJECTION_MIN_ROWS);
    // limit 1 and 100 share limit 40's slice and memo entry: nothing is projected again.
    before = rows();
    projectChatHistoryWindow({ ...params, raw, limit: 1 });
    projectChatHistoryWindow({ ...params, raw, limit: 40 });
    expect(rows() - before).toBe(0);
    const grown = [...raw, ...transcript(2001).slice(2000)];
    before = rows();
    projectChatHistoryWindow({ ...params, raw: grown, limit: 40 });
    expect(rows() - before).toBe(TAIL_PROJECTION_MIN_ROWS);
  });

  it("doubles the slice while it projects no more rows than the limit", () => {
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
    const whole = projectChatDisplayMessages(raw);
    for (const limit of [1, 40]) {
      const window = projectChatHistoryWindow({
        sessionKey: `hb${limit}`,
        planKind: "tail",
        raw,
        noImports: true,
        maxChars: undefined,
        limit,
      });
      expect(window.length).toBeGreaterThan(limit);
      expect(serve(raw, window, limit)).toEqual(serve(raw, whole, limit));
    }
  });

  it("keeps the whole projection for imported rows and for cursor pages", () => {
    const raw = transcript(1200, { imported: true });
    const rows = () => __chatHistoryProjectedRowsForTest();
    let before = rows();
    projectChatHistoryWindow({
      sessionKey: "imp",
      planKind: "tail",
      raw,
      noImports: false,
      maxChars: undefined,
      limit: 40,
    });
    expect(rows() - before).toBe(raw.length);
    const local = transcript(1200);
    before = rows();
    projectChatHistoryWindow({
      sessionKey: "page",
      planKind: "before",
      raw: local,
      noImports: true,
      maxChars: undefined,
      limit: 40,
    });
    expect(rows() - before).toBe(local.length);
    // A delta and a tail of one session keep separate memo entries: neither evicts the other.
    before = rows();
    for (let i = 0; i < 3; i++) {
      projectChatHistoryWindow({
        sessionKey: "page",
        planKind: "after",
        raw: local.slice(1190),
        noImports: true,
        maxChars: undefined,
        limit: 1000,
      });
      projectChatHistoryWindow({
        sessionKey: "page",
        planKind: "tail",
        raw: local,
        noImports: true,
        maxChars: undefined,
        limit: 1,
      });
    }
    expect(rows() - before).toBe(10 + TAIL_PROJECTION_MIN_ROWS);
  });
});
