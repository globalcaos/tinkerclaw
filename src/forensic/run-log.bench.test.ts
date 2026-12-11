/**
 * Opt-in measure (FORENSIC_BENCH=1) of what a long chat's forensic run costs the gateway heap per call, on a busy
 * process where other chats call in between (bug id `forensic-run-whole-reads`). Synthetic data only. Uses only the
 * calls every version of the writer has (captureForensicDump, getDumpForSession), so the same file measures the
 * code before and after. FORENSIC_BENCH_MB sets the chat's size (default 100), FORENSIC_BENCH_OTHERS the chats in
 * between (default 25: past the 20 sessions the store of before kept).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const RUN = process.env.FORENSIC_BENCH === "1";
const MB = Number(process.env.FORENSIC_BENCH_MB ?? 100);
const OTHERS = Number(process.env.FORENSIC_BENCH_OTHERS ?? 25);
const ROUNDS = Number(process.env.FORENSIC_BENCH_ROUNDS ?? 6);
const MSG_CHARS = 40_000;
const BIG = "agent:main:tinker:bench-big";

let stateDir = "";
let previousStateDir: string | undefined;
let gc: () => void = () => {};

beforeAll(() => {
  v8.setFlagsFromString("--expose-gc");
  gc = vm.runInNewContext("gc") as () => void;
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "forensic-bench-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
  vi.resetModules();
});

afterAll(() => {
  if (previousStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function message(i: number) {
  const body = `message ${i} `.padEnd(MSG_CHARS, "abcdefghij klmnopqrst uvwxyz ");
  return i % 2 === 0
    ? { role: "user", content: body }
    : { role: "assistant", content: [{ type: "text", text: body }] };
}

/** The chat's run as the writer of 2026-12-03 left it: a pool, and calls pointing into it. */
function writeBigRun(n: number, calls: number): string {
  const dir = path.join(stateDir, "forensic-sessions");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "forensic-agent_main_tinker_bench-big.json");
  const fd = fs.openSync(file, "w");
  fs.writeSync(
    fd,
    `{"v":2,"runId":"run-old","startedAt":"2026-12-09T00:00:00.000Z","_currentRunStart":0,"pool":[`,
  );
  for (let i = 0; i < n; i++) {
    fs.writeSync(fd, (i ? "," : "") + JSON.stringify(message(i)));
  }
  fs.writeSync(fd, `],"dumps":[`);
  for (let c = 0; c < calls; c++) {
    const upTo = Math.max(1, Math.floor(((c + 1) * n) / calls));
    const call = {
      meta: {
        timestamp: new Date(Date.UTC(2026, 11, 9, 0, c)).toISOString(),
        runId: "run-old",
        sessionKey: BIG,
        model: "m",
        provider: "p",
        modelApi: "messages",
      },
      conversation_history: {
        message_count: upTo,
        chars: upTo * MSG_CHARS,
        by_role: {},
        messages: { $pool: Array.from({ length: upTo }, (_u, i) => i) },
      },
      current_prompt: { text: `prompt ${c}`, chars: 9 },
      totals: { chars: upTo * MSG_CHARS, estimated_tokens: (upTo * MSG_CHARS) / 4 },
    };
    fs.writeSync(fd, (c ? "," : "") + JSON.stringify(call));
  }
  fs.writeSync(fd, "]}");
  fs.closeSync(fd);
  return file;
}

const input = (sk: string, runId: string, messages: unknown[]) => ({
  runId,
  sessionKey: sk,
  model: "m",
  provider: "p",
  modelApi: "messages",
  systemPrompt: "## Standing\n" + "standing words of the prompt ".repeat(40),
  messages,
  tools: [{ name: "read", description: "reads a file" }],
  effectivePrompt: "go on",
});

const heapMB = () => Math.round(process.memoryUsage().heapUsed / 1e5) / 10;

describe.runIf(RUN)("forensic run: heap and time per call of a long chat on a busy process", () => {
  it(
    "measures",
    async () => {
      const n = Math.round((MB * 1e6) / MSG_CHARS);
      const file = writeBigRun(n, 40);
      const startSize = fs.statSync(file).size;
      const mod = await import("./dump-writer.js");
      const live = Array.from({ length: n }, (_u, i) => message(i));
      const others = Array.from({ length: OTHERS }, (_u, k) => ({
        sk: `agent:main:subagent:bench-${k}`,
        msgs: [{ role: "user", content: `small task ${k} `.repeat(200) }],
      }));
      gc();
      const base = heapMB();
      const rows: unknown[] = [];
      for (let r = 0; r < ROUNDS; r++) {
        live.push({ role: "user", content: `round ${r} `.repeat(50) });
        const t0 = performance.now();
        await mod.captureForensicDump(input(BIG, "run-new", live));
        const appendMs = performance.now() - t0;
        const heapAfterCall = heapMB();
        gc();
        const retainedWithBigHot = heapMB() - base;
        const t1 = performance.now();
        // read in a function of its own, so the bench holds no call while it measures
        const count = (() => mod.getDumpForSession(BIG).conversation_history.messages.length)();
        const readMs = performance.now() - t1;
        expect(count).toBe(live.length);
        const t2 = performance.now();
        for (const o of others) {
          await mod.captureForensicDump(input(o.sk, `run-${o.sk}-${r}`, o.msgs));
        }
        const othersMs = performance.now() - t2;
        gc();
        rows.push({
          round: r,
          appendMs: Math.round(appendMs),
          heapAfterCallMB: Math.round((heapAfterCall - base) * 10) / 10,
          retainedMB: Math.round(retainedWithBigHot * 10) / 10,
          readLatestMs: Math.round(readMs),
          othersMs: Math.round(othersMs),
          retainedAfterOthersMB: Math.round((heapMB() - base) * 10) / 10,
          fileMB: Math.round(fs.statSync(file).size / 1e5) / 10,
        });
      }
      console.log(
        `[forensic-bench] ${JSON.stringify({ messages: n, startFileMB: Math.round(startSize / 1e5) / 10, others: OTHERS, heapLimitMB: Math.round(v8.getHeapStatistics().heap_size_limit / 1e6), rows })}`,
      );
    },
    30 * 60_000,
  );
});
