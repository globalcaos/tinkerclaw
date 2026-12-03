import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __computeSessionCostSummaryForTest as fullScan,
  flushSessionCostFoldsForTest,
  loadSessionCostSummary,
  resetSessionCostSummaryCacheForTest,
  setSessionCostFoldPersistPathForTest,
} from "./session-cost-usage.js";

// FORK 2026-11-28 — loadSessionCostSummary keeps each transcript's fold and steps it over the
// appended bytes only (in 1 MiB slices; here a few bytes, to cross every boundary), and persists the
// folds so a restart does not re-read every transcript. Contract: after any sequence of appends,
// torn last lines, in-place rewrites and rotations, the summary equals the readline full scan of the
// same bytes, and a fold read back from disk serves the same.

const T0 = Date.UTC(2026, 10, 20, 8, 0, 0);

function rng(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

function transcriptLines(rand: () => number, from: number, count: number): string[] {
  const out: string[] = [];
  for (let i = from; i < from + count; i++) {
    const ms = T0 + i * 90_000 + Math.floor(rand() * 60_000);
    const r = rand();
    if (r < 0.04) {
      out.push("{not json");
      continue;
    }
    if (r < 0.07) {
      out.push("");
      continue;
    }
    if (r < 0.1) {
      out.push(JSON.stringify([1, 2, 3]));
      continue;
    }
    if (i % 2 === 0) {
      out.push(
        JSON.stringify({
          type: "message",
          timestamp: r < 0.15 ? undefined : new Date(ms).toISOString(),
          message: { role: "user", content: `q${i}`, timestamp: r < 0.15 ? ms : undefined },
        }),
      );
      continue;
    }
    const provider = r < 0.5 ? "anthropic" : r < 0.8 ? "openai" : undefined;
    const model = provider === "anthropic" ? "claude-sonnet-4-6" : provider ? "gpt-5.4" : "x";
    out.push(
      JSON.stringify({
        type: "message",
        timestamp: new Date(ms).toISOString(),
        message: {
          role: "assistant",
          provider,
          model,
          stopReason: r < 0.6 ? "stop" : r < 0.65 ? "error" : "toolUse",
          durationMs: r < 0.3 ? Math.floor(rand() * 9000) : undefined,
          content: [
            { type: "text", text: "a".repeat(Math.floor(rand() * 300)) },
            ...(r > 0.65
              ? [{ type: "toolCall", id: `t${i}`, name: r > 0.8 ? "exec" : "read" }]
              : []),
          ],
          usage: {
            input: Math.floor(rand() * 5000),
            output: Math.floor(rand() * 900),
            cacheRead: Math.floor(rand() * 20000),
            cacheWrite: Math.floor(rand() * 300),
            totalTokens: Math.floor(rand() * 30000),
            ...(r < 0.7
              ? { cost: { total: rand() / 10, input: rand() / 50, output: rand() / 50 } }
              : {}),
          },
        },
      }),
    );
  }
  return out;
}

const dirs: string[] = [];
let persistFile = "";
beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cost-fold-"));
  dirs.push(dir);
  persistFile = path.join(dir, "cache", "session-cost-folds.json");
  resetSessionCostSummaryCacheForTest();
  setSessionCostFoldPersistPathForTest(null);
});
afterEach(() => {
  resetSessionCostSummaryCacheForTest();
  setSessionCostFoldPersistPathForTest(undefined);
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const slices = { sliceBytes: 97, pause: async () => {} };

describe("loadSessionCostSummary incremental fold", () => {
  for (const seed of [1, 2, 3]) {
    it(`equals the full readline scan after every change (seed ${seed})`, async () => {
      const rand = rng(seed);
      const file = path.join(dirs[0] ?? os.tmpdir(), `s${seed}.jsonl`);
      const windows = [{}, { startMs: T0 + 30 * 90_000, endMs: T0 + 400 * 90_000 }];
      let next = 0;
      const append = (n: number, eol: string) => {
        const lines = transcriptLines(rand, next, n);
        next += n;
        fs.appendFileSync(file, lines.join(eol) + eol);
      };
      fs.writeFileSync(file, "");
      const check = async (label: string) => {
        for (const w of windows) {
          const params = { sessionId: `s${seed}`, sessionFile: file, ...w };
          const got = await loadSessionCostSummary(params, slices);
          expect(got, label).toStrictEqual(await fullScan(params));
        }
      };
      append(40, "\n");
      await check("first fold");
      append(25, "\r\n");
      await check("CRLF append");
      // A torn last line: served as readline reads it at EOF, then completed.
      const torn = transcriptLines(rand, next, 1)[0] ?? "{}";
      next += 1;
      fs.appendFileSync(file, torn.slice(0, Math.floor(torn.length / 2)));
      await check("torn last line");
      fs.appendFileSync(file, torn.slice(Math.floor(torn.length / 2)) + "\n");
      await check("torn line completed");
      // A whole last line whose newline has not landed yet: readline counts it at EOF.
      const whole = transcriptLines(rand, next, 2).filter((l) => l.startsWith('{"type'));
      next += 2;
      fs.appendFileSync(file, whole.join("\n"));
      await check("last line without its newline");
      fs.appendFileSync(file, "\n");
      await check("newline landed");
      append(300, "\n");
      await check("long append");
      // In place (same inode), shorter, different bytes: a full fold from byte 0.
      const fd = fs.openSync(file, "r+");
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, transcriptLines(rand, 0, 60).join("\n") + "\n");
      fs.closeSync(fd);
      await check("rewrite in place");
      // Rotation: a new inode under the same name.
      const tmp = `${file}.next`;
      fs.writeFileSync(tmp, transcriptLines(rand, 500, 80).join("\n") + "\n");
      fs.renameSync(tmp, file);
      await check("rotation");
      append(10, "\n");
      await check("append after rotation");
    });
  }

  it("a fold read back from disk after a restart serves the same, and only reads the tail", async () => {
    setSessionCostFoldPersistPathForTest(persistFile);
    const rand = rng(11);
    const file = path.join(dirs[0] ?? os.tmpdir(), "p.jsonl");
    fs.writeFileSync(file, transcriptLines(rand, 0, 200).join("\n") + "\n");
    const params = { sessionId: "p", sessionFile: file };
    await loadSessionCostSummary(params, slices);
    await flushSessionCostFoldsForTest();
    expect(fs.existsSync(persistFile)).toBe(true);

    // "Restart": the in-memory folds are gone; the file on disk stays.
    resetSessionCostSummaryCacheForTest();
    setSessionCostFoldPersistPathForTest(persistFile);
    const sizeBefore = fs.statSync(file).size;
    fs.appendFileSync(file, transcriptLines(rand, 200, 20).join("\n") + "\n");
    const read: number[] = [];
    const got = await loadSessionCostSummary(params, {
      ...slices,
      runSlice: <T>(fn: () => T): T => {
        read.push(1);
        return fn();
      },
    });
    expect(got).toStrictEqual(await fullScan(params));
    // Only the appended bytes were folded: a handful of 97-byte slices, not the whole file.
    const appended = fs.statSync(file).size - sizeBefore;
    expect(read.length).toBeLessThan(Math.ceil(sizeBefore / 97) / 2);
    expect(read.length).toBeGreaterThan(0);
    expect(appended).toBeGreaterThan(0);
  });

  it("does not write anything under vitest unless a test names the file", async () => {
    const file = path.join(dirs[0] ?? os.tmpdir(), "n.jsonl");
    fs.writeFileSync(file, transcriptLines(rng(3), 0, 5).join("\n") + "\n");
    setSessionCostFoldPersistPathForTest(undefined);
    await loadSessionCostSummary({ sessionFile: file }, slices);
    await flushSessionCostFoldsForTest();
    expect(fs.existsSync(persistFile)).toBe(false);
  });
});
