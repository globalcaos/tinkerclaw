// FORK 2026-12-23 (bug-log `sessions-usage-window-reread`) — one sessions.usage call took 31 minutes on the live gateway.
// Each transcript's fold was kept under the window it was asked for, and every window a panel asks for ends today: past
// midnight nothing was kept for the new window, so every transcript of the week was read again from byte 0, and after a
// restart all but the 128 folds used last. A transcript is now read once, into rows any window is folded from.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withEnvAsync } from "../test-utils/env.js";
import { listCaches } from "./cache-accounting.js";
import { COST_PARSER_VERSION } from "./session-cost-rows.js";
import {
  __computeSessionCostSummaryForTest as fullScan,
  discoverAllSessions,
  flushSessionCostFoldsForTest,
  loadSessionCostSummary,
  resetSessionCostSummaryCacheForTest,
  setSessionCostFoldPersistPathForTest,
} from "./session-cost-usage.js";

const DAY = 24 * 60 * 60 * 1000;
const MONDAY = Date.UTC(2026, 11, 14);
/** The seat's week as a panel asks for it on Tuesday the 22nd, and on Wednesday the 23rd. */
const TUESDAY_WINDOW = { startMs: MONDAY + DAY, endMs: MONDAY + 9 * DAY - 1 };
const WEDNESDAY_WINDOW = { startMs: MONDAY + 2 * DAY, endMs: MONDAY + 10 * DAY - 1 };

function rng(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

/** Lines of every shape the scan tells apart, and some it ignores, from `fromMs` on. */
function transcriptLines(rand: () => number, fromMs: number, spanMs: number, n: number): string[] {
  const pick = <T>(...options: T[]): T => options[Math.floor(rand() * options.length)];
  const out: string[] = [];
  let parentId: string | null = null;
  for (let i = 0; i < n; i++) {
    const ms = Math.floor(fromMs + (spanMs * i) / n + rand() * 1000);
    const id = `e${i}`;
    const entry = (message: Record<string, unknown>, more: Record<string, unknown> = {}) =>
      out.push(
        JSON.stringify({
          type: "message",
          id,
          parentId,
          timestamp: rand() < 0.95 ? new Date(ms).toISOString() : undefined,
          ...more,
          message: { ...message, timestamp: rand() < 0.9 ? ms : undefined },
        }),
      );
    const kind = rand();
    if (kind < 0.03) {
      out.push(pick("", "{not json", "[1,2]", '"text"', '{"type":"session"}'));
    } else if (kind < 0.35) {
      // Written by pi, and by a hand that orders the keys another way.
      const result = {
        role: "toolResult",
        toolCallId: `c${i}`,
        content: [{ type: "text", text: 'a "role":"user" in the text \u2028 and "x"' }],
      };
      if (rand() < 0.8) {
        entry(result);
      } else {
        out.push(JSON.stringify({ message: result, type: "message", id, parentId }));
      }
    } else if (kind < 0.5) {
      entry({
        role: "user",
        content: pick<unknown>(
          `question ${i}`,
          [{ type: "text", text: `question ${i}` }],
          [
            { type: "tool_result", is_error: rand() < 0.5 },
            { type: "tool_result_error", is_error: true },
          ],
        ),
      });
    } else {
      const tokens = () => Math.floor(rand() * 9000);
      entry(
        {
          role: "assistant",
          provider: pick("anthropic", "openai", undefined),
          model: pick("claude-sonnet-4-6", "gpt-5.4", undefined),
          stopReason: pick("stop", "toolUse", "error", "aborted", undefined),
          durationMs: pick(undefined, Math.floor(rand() * 9000), 1.5),
          content: pick<unknown>(
            [{ type: "text", text: "answer" }],
            [
              { type: "toolCall", id: `c${i}`, name: pick("exec", "read", " edit ") },
              { type: "tool_use", id: `d${i}`, name: "exec" },
            ],
          ),
          usage: pick<unknown>(
            undefined,
            { input: tokens(), output: tokens(), cacheRead: tokens(), totalTokens: tokens() },
            { input_tokens: tokens(), output_tokens: tokens(), cost: { total: rand() / 7 } },
            {
              input: tokens(),
              output: tokens(),
              cacheWrite: tokens(),
              cost: { input: rand() / 9, output: rand() / 9, cacheRead: rand() / 9, total: rand() },
            },
            { total: tokens(), cost: { total: -1 } },
          ),
        },
        rand() < 0.1 ? { provider: "openai", model: "gpt-5.4", durationMs: 250 } : {},
      );
    }
    parentId = id;
  }
  return out;
}

describe("sessions.usage when its window moves (FORK 2026-12-23)", () => {
  let root: string;
  /** Transcripts opened to be read, by any API, and the positions a range read started from. */
  const opened: string[] = [];
  const readFrom: number[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-usage-midnight-"));
    resetSessionCostSummaryCacheForTest();
    setSessionCostFoldPersistPathForTest(null);
    opened.length = 0;
    readFrom.length = 0;
    const note = (file: unknown) => {
      if (String(file).endsWith(".jsonl")) {
        opened.push(String(file));
      }
    };
    const realOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, "open").mockImplementation((async (
      ...args: Parameters<typeof fs.promises.open>
    ) => {
      note(args[0]);
      const handle = await realOpen(...args);
      const realRead = handle.read.bind(handle) as (...a: unknown[]) => Promise<unknown>;
      (handle as unknown as { read: unknown }).read = (...a: unknown[]) => {
        readFrom.push(a[3] as number);
        return realRead(...a);
      };
      return handle;
    }) as typeof fs.promises.open);
    const realOpenSync = fs.openSync.bind(fs);
    vi.spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      note(args[0]);
      return realOpenSync(...args);
    }) as typeof fs.openSync);
    const realStream = fs.createReadStream.bind(fs);
    vi.spyOn(fs, "createReadStream").mockImplementation(((
      ...args: Parameters<typeof fs.createReadStream>
    ) => {
      note(args[0]);
      return realStream(...args);
    }) as typeof fs.createReadStream);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSessionCostSummaryCacheForTest();
    setSessionCostFoldPersistPathForTest(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Transcripts of the week: some begin before the window, some end on its last day. */
  function writeWeek(count: number, linesEach: number): string[] {
    const rand = rng(count);
    return Array.from({ length: count }, (_, i) => {
      const file = path.join(root, `s-${i}.jsonl`);
      const from = MONDAY + rand() * 8 * DAY;
      const span = Math.min(rand() * 4 * DAY, MONDAY + 9 * DAY - 1000 - from);
      fs.writeFileSync(file, `${transcriptLines(rand, from, span, linesEach).join("\n")}\n`);
      return file;
    });
  }

  function footprint() {
    const reports = listCaches();
    const rows = reports.find((r) => r.name === "infra.session-cost-rows")!;
    const heap = reports.find((r) => r.name === "infra.session-cost-usage")!;
    return { rows, heap, total: rows.bytes + heap.bytes };
  }

  it("charges open rows, both latency arrays, names and only the four retained windows", async () => {
    const sessionFile = path.join(root, "s.jsonl");
    const line = (i: number, name: string) =>
      JSON.stringify({
        message: {
          role: "assistant",
          timestamp: MONDAY + i,
          durationMs: 25,
          toolName: name,
          provider: "test",
          model: name,
          usage: { output: 1, cost: { total: 0.01 } },
        },
      });
    fs.writeFileSync(sessionFile, line(0, "a") + "\n");
    await loadSessionCostSummary({ sessionFile });
    const first = footprint();
    expect(first.rows).toMatchObject({ entries: 1, space: "native" });
    expect(first.heap).toMatchObject({ entries: 1, bytesBasis: "estimate" });
    fs.appendFileSync(
      sessionFile,
      Array.from({ length: 100 }, (_, i) => line(i + 1, "a") + "\n").join(""),
    );
    await loadSessionCostSummary({ sessionFile });
    const many = footprint();
    expect(many.heap.bytes - first.heap.bytes).toBeGreaterThanOrEqual(100 * 2 * 8);
    fs.appendFileSync(sessionFile, line(102, "x".repeat(4096)));
    await loadSessionCostSummary({ sessionFile });
    const open = footprint();
    expect(open.rows.bytes).toBeGreaterThan(many.rows.bytes);
    expect(open.heap.bytes - many.heap.bytes).toBeGreaterThan(2 * 4096);
    for (let i = 1; i <= 6; i++) {
      const params = { sessionFile, startMs: MONDAY + i };
      expect(await loadSessionCostSummary(params)).toStrictEqual(await fullScan(params));
    }
    const cut = footprint();
    expect(cut.heap.note).toContain("4 window folds");
    expect(cut.rows.bytes).toBe(open.rows.bytes);
    expect(cut.heap.bytes).toBeGreaterThan(open.heap.bytes);
    await loadSessionCostSummary({ sessionFile, startMs: MONDAY + 6 });
    expect(footprint()).toEqual(cut);
    resetSessionCostSummaryCacheForTest();
    expect(footprint().total).toBe(0);
  });

  it("evicts rows, their folds and pending saves together, even for one oversized fold", async () => {
    const files = ["a", "b", "c"].map((id) => path.join(root, id + ".jsonl"));
    const body = JSON.stringify({ message: { role: "user", content: "q".repeat(270_000) } }) + "\n";
    for (const file of files) {
      fs.writeFileSync(file, body);
    }
    const ask = (i: number) => loadSessionCostSummary({ sessionFile: files[i] });
    const expected = await ask(0);
    const one = footprint().total;
    resetSessionCostSummaryCacheForTest(2 * one);
    const saved = path.join(root, "saved");
    setSessionCostFoldPersistPathForTest(saved);
    await ask(0);
    await ask(1);
    await ask(0); // touch a, so b leaves
    await ask(2);
    expect(footprint().heap).toMatchObject({ entries: 2, evictions: 1, limitBytes: 2 * one });
    expect(footprint().total).toBe(2 * one);
    await flushSessionCostFoldsForTest();
    expect(fs.readdirSync(saved)).toHaveLength(2);
    opened.length = 0;
    await ask(0);
    await ask(2);
    expect(opened).toEqual([]);
    await ask(1);
    expect(opened).toContain(files[1]);
    setSessionCostFoldPersistPathForTest(null);
    resetSessionCostSummaryCacheForTest(one - 1);
    expect(await ask(0)).toStrictEqual(expected);
    expect(footprint().total).toBe(0);
    expect(footprint().heap.evictions).toBe(1);
  });

  it("reads no transcript again when every window ends one day later", async () => {
    const files = writeWeek(40, 60);
    for (const sessionFile of files) {
      await loadSessionCostSummary({ sessionFile, ...TUESDAY_WINDOW });
    }
    expect(new Set(opened).size).toBe(files.length);

    opened.length = 0;
    const next = [];
    for (const sessionFile of files) {
      next.push(await loadSessionCostSummary({ sessionFile, ...WEDNESDAY_WINDOW }));
    }
    expect(opened).toEqual([]);
    for (const [i, sessionFile] of files.entries()) {
      expect(next[i]).toStrictEqual(await fullScan({ sessionFile, ...WEDNESDAY_WINDOW }));
    }
  });

  it("after a restart reads only what was written since, for more transcripts than 128", async () => {
    setSessionCostFoldPersistPathForTest(path.join(root, "saved"));
    const files = writeWeek(150, 12);
    for (const sessionFile of files) {
      await loadSessionCostSummary({ sessionFile, ...TUESDAY_WINDOW });
    }
    await flushSessionCostFoldsForTest();
    resetSessionCostSummaryCacheForTest(); // the restart: nothing in memory, the saved copies on disk

    const rand = rng(7);
    let lastRead = -1;
    for (const sessionFile of files) {
      const sizeBefore = fs.statSync(sessionFile).size;
      fs.appendFileSync(
        sessionFile,
        `${transcriptLines(rand, MONDAY + 9 * DAY, DAY / 2, 3).join("\n")}\n`,
      );
      readFrom.length = 0;
      const got = await loadSessionCostSummary({ sessionFile, ...WEDNESDAY_WINDOW });
      lastRead = Math.min(...readFrom);
      expect(lastRead).toBeGreaterThanOrEqual(sizeBefore);
      expect(got).toStrictEqual(await fullScan({ sessionFile, ...WEDNESDAY_WINDOW }));
    }
    expect(lastRead).toBeGreaterThan(0);
  });

  it("reparses a checksummed copy with a missing, old or unknown cost parser", async () => {
    const saved = path.join(root, "saved");
    setSessionCostFoldPersistPathForTest(saved);
    const [sessionFile] = writeWeek(1, 60);
    const params = { sessionFile };
    const expected = await fullScan(params);
    await loadSessionCostSummary(params);
    await flushSessionCostFoldsForTest();
    const copy = path.join(saved, fs.readdirSync(saved)[0]);
    const bytes = fs.readFileSync(copy);
    const start = bytes.indexOf(10) + 1;
    const end = bytes.indexOf(10, start);
    const head = JSON.parse(bytes.toString("utf8", start, end)) as { parserVersion: number };
    expect(head.parserVersion).toBe(COST_PARSER_VERSION);
    for (const parserVersion of [undefined, COST_PARSER_VERSION - 1, COST_PARSER_VERSION + 1]) {
      // Retain a valid checksum and matching file probes, so only the parser check rejects it.
      const payload = Buffer.concat([
        Buffer.from(`${JSON.stringify({ ...head, parserVersion })}\n`),
        bytes.subarray(end + 1),
      ]);
      const checksum = createHash("sha1").update(payload).digest("hex");
      fs.writeFileSync(copy, Buffer.concat([Buffer.from(`${checksum}\n`), payload]));
      resetSessionCostSummaryCacheForTest();
      readFrom.length = 0;
      expect(await loadSessionCostSummary(params)).toStrictEqual(expected);
      expect(readFrom[0]).toBe(0);
    }
  });

  it("ignores a saved copy that is damaged, or that another transcript under the name left", async () => {
    const saved = path.join(root, "saved");
    setSessionCostFoldPersistPathForTest(saved);
    const [sessionFile = ""] = writeWeek(1, 80);
    const params = { sessionFile, ...TUESDAY_WINDOW };
    await loadSessionCostSummary(params);
    await flushSessionCostFoldsForTest();
    const [name = ""] = fs.readdirSync(saved);
    const copy = path.join(saved, name);
    const whole = fs.readFileSync(copy);
    const damaged: Array<[string, () => void]> = [
      ["cut short", () => fs.writeFileSync(copy, whole.subarray(0, -8))],
      [
        "zeroes at the end",
        () => fs.writeFileSync(copy, Buffer.from(whole).fill(0, whole.length - 8)),
      ],
      ["not a copy at all", () => fs.writeFileSync(copy, "garbage")],
      ["empty", () => fs.writeFileSync(copy, "")],
      [
        "with another model's name in it",
        () =>
          fs.writeFileSync(copy, whole.toString("latin1").replace("gpt-5.4", "gpt-5.5"), "latin1"),
      ],
      [
        "of a transcript since replaced",
        () => {
          fs.writeFileSync(copy, whole);
          const other = `${sessionFile}.next`;
          fs.writeFileSync(
            other,
            `${transcriptLines(rng(99), MONDAY + DAY, DAY, 90).join("\n")}\n`,
          );
          fs.renameSync(other, sessionFile);
        },
      ],
    ];
    for (const [label, damage] of damaged) {
      damage();
      resetSessionCostSummaryCacheForTest();
      expect(await loadSessionCostSummary(params), label).toStrictEqual(await fullScan(params));
    }
  });

  it("equals the full scan for any window, asked in any order while the transcript grows", async () => {
    for (const seed of [1, 2, 3, 4]) {
      const rand = rng(seed);
      const sessionFile = path.join(root, `any-${seed}.jsonl`);
      fs.writeFileSync(sessionFile, "");
      let from = MONDAY;
      for (let round = 0; round < 12; round++) {
        const lines = transcriptLines(rand, from, DAY / 2, 1 + Math.floor(rand() * 40));
        from += DAY / 2;
        // Now and then the last line has no newline yet, or a carriage return before it.
        fs.appendFileSync(
          sessionFile,
          lines.join(rand() < 0.2 ? "\r\n" : "\n") + (rand() < 0.7 ? "\n" : ""),
        );
        for (let ask = 0; ask < 3; ask++) {
          const startMs = rand() < 0.2 ? undefined : Math.floor(MONDAY + rand() * 6 * DAY);
          const endMs = rand() < 0.2 ? undefined : Math.floor(MONDAY + rand() * 7 * DAY);
          const params = { sessionId: `any-${seed}`, sessionFile, startMs, endMs };
          const slices = { sliceBytes: 700, sliceMs: 0, pause: async () => {} };
          expect(await loadSessionCostSummary(params, slices)).toStrictEqual(
            await fullScan(params),
          );
        }
        fs.appendFileSync(sessionFile, "\n");
      }
    }
  });

  it("makes a summary again when a model's price changed, without reading the transcript", async () => {
    const sessionFile = path.join(root, "priced.jsonl");
    const usage = { input: 1_000_000, output: 0, totalTokens: 1_000_000 };
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({
        type: "message",
        timestamp: new Date(MONDAY + 2 * DAY).toISOString(),
        message: { role: "assistant", provider: "acme", model: "acme-1", usage },
      })}\n`,
    );
    const pricedAt = (input: number) =>
      ({
        models: {
          providers: {
            acme: {
              models: [{ id: "acme-1", cost: { input, output: 0, cacheRead: 0, cacheWrite: 0 } }],
            },
          },
        },
      }) as unknown as OpenClawConfig;
    const ask = async (config: OpenClawConfig) =>
      (await loadSessionCostSummary({ sessionFile, config, ...TUESDAY_WINDOW }))?.totalCost;
    expect(await ask(pricedAt(3))).toBeCloseTo(3);
    opened.length = 0;
    expect(await ask(pricedAt(5))).toBeCloseTo(5);
    expect(opened).toEqual([]);
  });

  it("walks a folder of thousands of transcripts in a few loop turns, and opens small ones in none", async () => {
    const sessionsDir = path.join(root, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    for (let i = 0; i < 3000; i++) {
      fs.writeFileSync(path.join(sessionsDir, `t-${i}.jsonl`), "{}\n");
    }
    // Each turn of the loop does 2 ms of other work, as a busy gateway's does: an idle loop would
    // spin while a read is on its way, and count that as turns.
    let turns = 0;
    let counting = true;
    const tick = () => {
      turns++;
      const until = performance.now() + 2;
      while (performance.now() < until) {
        // other work
      }
      if (counting) {
        setImmediate(tick);
      }
    };
    setImmediate(tick);
    try {
      await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
        const found = await discoverAllSessions({ agentId: "main", readFirstUserMessage: false });
        expect(found).toHaveLength(3000);
      });
      // Batches of 16 awaited one after another took 188 turns, whatever the machine's speed.
      expect(turns).toBeLessThan(120);

      const files = writeWeek(20, 30);
      const before = turns;
      for (const sessionFile of files) {
        await loadSessionCostSummary(
          { sessionFile, ...TUESDAY_WINDOW },
          { sliceBytes: 4 * 1024 * 1024, sliceMs: 60_000, syncBytes: 256 * 1024 },
        );
      }
      expect(turns).toBe(before);
    } finally {
      counting = false;
    }
  });
});
