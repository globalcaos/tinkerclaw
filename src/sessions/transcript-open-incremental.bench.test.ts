/**
 * s20 bench (2026-12-25). Off by default:
 *   node scripts/bench/synthetic-transcript.mjs /tmp/mega.jsonl
 *   S20_BENCH_FILE=/tmp/mega.jsonl S20_VARIANT=old|cold|warm pnpm test src/sessions/transcript-open-incremental.bench.test.ts
 * Measures the run-side open of a big SYNTHETIC transcript: the longest event-loop block, wall
 * time, heap right after the open, heap held after a GC, and the process's peak RSS. One variant
 * per process so the peak RSS belongs to that variant.
 */
import fs from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import v8 from "node:v8";
import vm from "node:vm";
import { describe, it } from "vitest";
import { openSessionManagerForRun, transcriptOpenStats } from "./transcript-open-incremental.js";
import { openSessionManagerOnce } from "./transcript-open-once.js";

const FILE = process.env.S20_BENCH_FILE ?? "";
const VARIANT = process.env.S20_VARIANT ?? "cold";
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;
const mb = (n: number) => Math.round(n / 1024 / 1024);

async function measure(label: string, fn: () => unknown) {
  gc();
  const before = process.memoryUsage().heapUsed;
  const h = monitorEventLoopDelay({ resolution: 1 });
  h.enable();
  // Let the monitor's first tick land before the work starts.
  await new Promise((r) => setTimeout(r, 20));
  const t0 = performance.now();
  const value = await fn();
  const wallMs = performance.now() - t0;
  await new Promise((r) => setTimeout(r, 20));
  h.disable();
  const afterOpen = process.memoryUsage().heapUsed;
  gc();
  const held = process.memoryUsage().heapUsed;
  const row = {
    label,
    wallMs: Math.round(wallMs),
    maxLoopBlockMs: Math.round(h.max / 1e6),
    heapRightAfterMB: mb(afterOpen - before),
    heapHeldAfterGcMB: mb(held - before),
    yields: transcriptOpenStats.lastYields,
    maxSliceMs: Math.round(transcriptOpenStats.lastMaxSliceMs),
    bytesParsedMB: mb(transcriptOpenStats.lastBytesParsed),
  };
  console.log(`[s20-bench] ${JSON.stringify(row)}`);
  return value;
}

describe.skipIf(!FILE)("s20 run-side open bench", () => {
  it(`variant ${VARIANT}`, { timeout: 600_000 }, async () => {
    const size = fs.statSync(FILE).size;
    console.log(`[s20-bench] file=${FILE} sizeMB=${mb(size)} variant=${VARIANT}`);
    let keep: unknown;
    if (VARIANT === "old") {
      keep = await measure("old sync open", () => openSessionManagerOnce(FILE));
    } else {
      keep = await measure("new cold open", () => openSessionManagerForRun(FILE));
      if (VARIANT === "warm") {
        keep = undefined;
        // One turn's worth of appended entries, as a run writes them.
        const tail = Array.from({ length: 12 }, (_, i) =>
          JSON.stringify({
            type: "custom",
            customType: "tinker-bridge-tool",
            id: `bench${i}`,
            parentId: i === 0 ? null : `bench${i - 1}`,
            timestamp: new Date().toISOString(),
            data: { output: "x".repeat(4000) },
          }),
        ).join("\n");
        fs.appendFileSync(FILE, `${tail}\n`);
        keep = await measure("new warm open (+1 turn)", () => openSessionManagerForRun(FILE));
        keep = await measure("new warm open (no change)", () => openSessionManagerForRun(FILE));
        fs.truncateSync(FILE, size);
      }
    }
    void keep;
    console.log(`[s20-bench] maxRssMB=${mb(process.resourceUsage().maxRSS * 1024)}`);
  });
});
