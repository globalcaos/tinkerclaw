// FORK 2026-12-08 — the sessions.usage freeze on the Pi: 3-5 calls of 444-1,422 s each in flight,
// main thread pinned, every chat stuck. The tickets rail asks for up to 2,000 sessions of one week
// (876 transcripts on the Pi), the per-file fold memo held 512, and an LRU walked in order over more
// keys than it holds hits nothing: every call re-parsed the whole week. Discovery also opened every
// in-window transcript for a first user message the RPC never reads.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../test-utils/env.js";
import {
  discoverAllSessions,
  loadSessionCostSummary,
  resetSessionCostSummaryCacheForTest,
} from "./session-cost-usage.js";

const line = (timestamp: string, message: Record<string, unknown>): string =>
  `${JSON.stringify({ type: "message", timestamp, message })}\n`;

const userLine = (text: string) =>
  line("2026-12-03T10:00:00.000Z", { role: "user", content: text });
const assistantLine = (output: number, timestamp = "2026-12-03T10:00:05.000Z") =>
  line(timestamp, {
    role: "assistant",
    provider: "openai",
    model: "gpt-5.4",
    usage: { input: 10, output, totalTokens: 10 + output, cost: { total: 0.001 } },
  });

const WINDOW = {
  startMs: Date.UTC(2026, 11, 2),
  endMs: Date.UTC(2026, 11, 8) + 24 * 60 * 60 * 1000 - 1,
};

describe("sessions.usage over a large window (FORK 2026-12-08)", () => {
  let root: string;
  const opened: string[] = [];
  const readPositions: number[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-usage-window-"));
    resetSessionCostSummaryCacheForTest();
    opened.length = 0;
    readPositions.length = 0;
    const realOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, "open").mockImplementation((async (
      filePath: fs.PathLike,
      ...rest: Parameters<typeof fs.promises.open> extends [unknown, ...infer R] ? R : never
    ) => {
      opened.push(String(filePath));
      const handle = await realOpen(filePath, ...rest);
      const realRead = handle.read.bind(handle) as (...args: unknown[]) => Promise<unknown>;
      (handle as unknown as { read: unknown }).read = (...args: unknown[]) => {
        if (typeof args[3] === "number") {
          readPositions.push(args[3]);
        }
        return realRead(...args);
      };
      return handle;
    }) as typeof fs.promises.open);
    const realCreateReadStream = fs.createReadStream.bind(fs);
    vi.spyOn(fs, "createReadStream").mockImplementation(((
      filePath: fs.PathLike,
      options?: Parameters<typeof fs.createReadStream>[1],
    ) => {
      opened.push(String(filePath));
      return realCreateReadStream(filePath, options);
    }) as typeof fs.createReadStream);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSessionCostSummaryCacheForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps a 600-session window in memory: the second pass opens no transcript", async () => {
    const files: string[] = [];
    for (let i = 0; i < 600; i++) {
      const file = path.join(root, `s-${i}.jsonl`);
      fs.writeFileSync(file, userLine(`hi ${i}`) + assistantLine(i + 1));
      files.push(file);
    }
    const first = [];
    for (const sessionFile of files) {
      first.push(await loadSessionCostSummary({ sessionFile, ...WINDOW }));
    }
    expect(new Set(opened).size).toBe(600);

    opened.length = 0;
    const second = [];
    for (const sessionFile of files) {
      second.push(await loadSessionCostSummary({ sessionFile, ...WINDOW }));
    }
    // Under the old 512 cap this pass re-opened all 600 (an in-order walk over an LRU too small).
    expect(opened).toHaveLength(0);
    expect(second).toEqual(first);
  });

  it("reads an appended transcript from where its fold stopped, not from byte 0", async () => {
    const sessionFile = path.join(root, "grows.jsonl");
    fs.writeFileSync(sessionFile, userLine("hello") + assistantLine(5));
    const sizeBefore = fs.statSync(sessionFile).size;
    const before = await loadSessionCostSummary({ sessionFile, ...WINDOW });
    expect(before?.output).toBe(5);

    fs.appendFileSync(sessionFile, assistantLine(7, "2026-12-03T10:01:00.000Z"));
    readPositions.length = 0;
    const after = await loadSessionCostSummary({ sessionFile, ...WINDOW });
    expect(after?.output).toBe(12);
    expect(readPositions.length).toBeGreaterThan(0);
    expect(Math.min(...readPositions)).toBeGreaterThanOrEqual(sizeBefore);
  });

  it("discovery skips a transcript last written before the window without opening it", async () => {
    const sessionsDir = path.join(root, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const recent = path.join(sessionsDir, "recent.jsonl");
    const old = path.join(sessionsDir, "old.jsonl");
    fs.writeFileSync(recent, userLine("recent") + assistantLine(1));
    fs.writeFileSync(old, userLine("old") + assistantLine(1));
    const inWindow = new Date(WINDOW.startMs + 60_000);
    const beforeWindow = new Date(WINDOW.startMs - 24 * 60 * 60 * 1000);
    fs.utimesSync(recent, inWindow, inWindow);
    fs.utimesSync(old, beforeWindow, beforeWindow);

    await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
      // As sessions.usage asks: no transcript is opened at all.
      const lean = await discoverAllSessions({
        agentId: "main",
        startMs: WINDOW.startMs,
        endMs: WINDOW.endMs,
        readFirstUserMessage: false,
      });
      expect(lean.map((s) => s.sessionId)).toEqual(["recent"]);
      expect(lean[0]?.firstUserMessage).toBeUndefined();
      expect(opened).toHaveLength(0);

      // The default still reads the label, and still never opens the out-of-window file.
      const full = await discoverAllSessions({
        agentId: "main",
        startMs: WINDOW.startMs,
        endMs: WINDOW.endMs,
      });
      expect(full.map((s) => s.sessionId)).toEqual(["recent"]);
      expect(full[0]?.firstUserMessage).toBe("recent");
      expect(opened).toEqual([recent]);
    });
  });
});
