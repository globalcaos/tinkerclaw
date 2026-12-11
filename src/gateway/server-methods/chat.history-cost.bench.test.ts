import fs from "node:fs";
import { Session } from "node:inspector/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions.js";
import { __resetCliHistoryMergeMemoForTest } from "../cli-session-history.js";
import { __resetTranscriptReadCacheForTest } from "../session-utils.fs.js";
import * as chatModule from "./chat.js";
import { __resetChatHistoryProjectionMemoForTest, chatHandlers } from "./chat.js";

// Seams the lane-H fix adds; absent on the base commit, so the same bench runs before and after.
const seams = chatModule as unknown as {
  __setTailProjectionMinRowsForTest?: (rows?: number) => void;
  __chatHistoryProjectedRowsForTest?: () => number;
};
const projectedRows = () => seams.__chatHistoryProjectedRowsForTest?.() ?? Number.NaN;
import type { GatewayRequestContext, RespondFn } from "./types.js";

// FORK 2026-12-08 (offload v2, lane H) — the cost of one chat.history call on a REAL big transcript,
// measured the way the Tinker page, the tickets rail and the wake-on-finish watchers call it. Skipped
// unless CHAT_HISTORY_BENCH_DIR names a folder of `<sessionId>.jsonl` files (private transcripts:
// run it on a machine allowed to hold them, never in CI). The files are copied to a temp state dir,
// so the appended rows never touch the originals. Prints ms per call and response bytes; with
// CHAT_HISTORY_BENCH_PROFILE=1 also the hottest functions of the turn cycle (self time).
//
//   CHAT_HISTORY_BENCH_DIR=~/bench/data pnpm vitest run --project gateway-methods \
//     src/gateway/server-methods/chat.history-cost.bench.test.ts

const BENCH_DIR = process.env.CHAT_HISTORY_BENCH_DIR?.replace(/^~(?=\/)/, os.homedir());
const PROFILE = process.env.CHAT_HISTORY_BENCH_PROFILE === "1";
const REPEAT = Number(process.env.CHAT_HISTORY_BENCH_REPEAT ?? 5);
const CYCLES = Number(process.env.CHAT_HISTORY_BENCH_CYCLES ?? 20);

type Answer = { ok: boolean; payload: Record<string, unknown> | undefined };
type Timed = { ms: number; ser: number; bytes: number; answer: Answer };

function resetAllReadCaches(): void {
  __resetChatHistoryProjectionMemoForTest();
  __resetTranscriptReadCacheForTest();
  __resetCliHistoryMergeMemoForTest();
  clearSessionStoreCacheForTest();
}

const context = {
  logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  loadGatewayModelCatalog: async () => [],
} as unknown as GatewayRequestContext;

async function call(params: Record<string, unknown>): Promise<Timed> {
  let answer: Answer = { ok: false, payload: undefined };
  const respond = ((ok: boolean, payload: unknown) => {
    answer = { ok, payload: payload as Record<string, unknown> | undefined };
  }) as unknown as RespondFn;
  const t0 = performance.now();
  await chatHandlers["chat.history"]!({
    req: { id: "bench" } as never,
    params,
    respond,
    context,
    client: null,
    isWebchatConnect: () => false,
  });
  const t1 = performance.now();
  // The ws layer serialises the frame on the event loop too.
  const text = JSON.stringify(answer.payload ?? null);
  const t2 = performance.now();
  return { ms: t1 - t0, ser: t2 - t1, bytes: Buffer.byteLength(text), answer };
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

type CpuProfile = {
  nodes: Array<{
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number };
  }>;
  samples?: number[];
  timeDeltas?: number[];
};

function hottest(profiles: readonly CpuProfile[]): string[] {
  const self = new Map<string, number>();
  for (const profile of profiles) {
    const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    const samples = profile.samples ?? [];
    const deltas = profile.timeDeltas ?? [];
    for (let i = 0; i < samples.length; i++) {
      const node = byId.get(samples[i]!);
      if (!node) {
        continue;
      }
      const f = node.callFrame;
      const where = `${f.functionName || "(anon)"} ${path.basename(f.url || "")}:${f.lineNumber + 1}`;
      self.set(where, (self.get(where) ?? 0) + (deltas[i] ?? 0) / 1000);
    }
  }
  const total = [...self.values()].reduce((a, b) => a + b, 0);
  return [...self.entries()]
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, 30)
    .map(
      ([k, ms]) =>
        `${ms.toFixed(0).padStart(7)} ms ${((100 * ms) / total).toFixed(1).padStart(5)}%  ${k}`,
    );
}

describe.skipIf(!BENCH_DIR)("chat.history cost on real transcripts (bench)", () => {
  afterAll(() => {
    resetAllReadCaches();
    resetConfigRuntimeState();
  });

  test("cold, warm, delta, append and the turn cycle", async () => {
    const files = fs
      .readdirSync(BENCH_DIR!)
      .filter((f) => f.endsWith(".jsonl"))
      .toSorted();
    expect(files.length).toBeGreaterThan(0);
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chat-history-bench-"));
    const prevState = process.env.OPENCLAW_STATE_DIR;
    const prevHome = process.env.HOME;
    const lines: string[] = [];
    const log = (s: string) => {
      lines.push(s);
      console.log(s);
    };
    const session = new Session();
    session.connect();
    let profiling = false;
    const profiles: CpuProfile[] = [];
    try {
      const stateDir = path.join(tempRoot, "state");
      process.env.OPENCLAW_STATE_DIR = stateDir;
      process.env.HOME = tempRoot;
      const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
      fs.mkdirSync(sessionsDir, { recursive: true });
      const store: Record<string, unknown> = {};
      for (const [i, f] of files.entries()) {
        fs.copyFileSync(path.join(BENCH_DIR!, f), path.join(sessionsDir, f));
        store[`agent:main:tinker:bench${i}`] = {
          sessionId: f.replace(/\.jsonl$/, ""),
          updatedAt: 1,
          model: "gpt-6.2-sol",
          modelProvider: "openai-codex",
        };
      }
      fs.writeFileSync(path.join(sessionsDir, "sessions.json"), JSON.stringify(store));
      const cfg = {
        session: {
          mainKey: "main",
          store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
        },
        agents: { list: [{ id: "main", default: true }] },
      } as OpenClawConfig;
      setRuntimeConfigSnapshot(cfg, cfg);
      if (PROFILE) {
        await session.post("Profiler.enable");
        await session.post("Profiler.setSamplingInterval", { interval: 200 });
      }
      for (const [i, f] of files.entries()) {
        const sessionKey = `agent:main:tinker:bench${i}`;
        const file = path.join(sessionsDir, f);
        log(`\n== ${f} ${(fs.statSync(file).size / 1e6).toFixed(1)} MB`);
        const row = (name: string, r: Timed[]) => {
          const ms = r.map((x) => x.ms);
          const rows = (r[0]?.answer.payload?.messages as unknown[] | undefined)?.length;
          log(
            `${name.padEnd(38)} median ${median(ms).toFixed(1).padStart(7)} ms  max ${Math.max(
              ...ms,
            )
              .toFixed(1)
              .padStart(7)} ms  ser ${median(r.map((x) => x.ser))
              .toFixed(1)
              .padStart(
                5,
              )} ms  ${String(r[0]?.bytes ?? 0).padStart(8)} B  rows ${String(rows ?? "-").padStart(4)}`,
          );
        };
        const repeat = async (params: Record<string, unknown>, n = REPEAT) => {
          const out: Timed[] = [];
          for (let k = 0; k < n; k++) {
            out.push(await call(params));
          }
          return out;
        };
        // Cold: every cache empty (a gateway restart, or an evicted transcript).
        resetAllReadCaches();
        const cold = await call({ sessionKey, limit: 100 });
        expect(cold.answer.ok).toBe(true);
        row("cold tail limit 100 (page first)", [cold]);
        const cursor = cold.answer.payload?.cursor as
          | { epoch?: string; lastSeq?: number }
          | undefined;
        row("warm tail limit 100", await repeat({ sessionKey, limit: 100 }));
        row("warm tail limit 200 (default)", await repeat({ sessionKey }));
        row("warm tail limit 40 (rail)", await repeat({ sessionKey, limit: 40 }));
        row("warm tail limit 1 (watcher)", await repeat({ sessionKey, limit: 1 }));
        const delta = { sessionKey, afterSeq: cursor?.lastSeq, epoch: cursor?.epoch, limit: 1000 };
        row("warm delta afterSeq, no change", await repeat(delta));
        // Page and watchers interleaved: the page's delta, then a watcher's tail, in turn.
        const mixed: Timed[] = [];
        const mixedTail: Timed[] = [];
        for (let k = 0; k < REPEAT; k++) {
          mixed.push(await call(delta));
          mixedTail.push(await call({ sessionKey, limit: 1 }));
        }
        row("interleaved: delta", mixed);
        row("interleaved: tail limit 1", mixedTail);
        // Parity on real data: every tail the slice serves must equal the whole projection's.
        const parity = async (when: string) => {
          if (!seams.__setTailProjectionMinRowsForTest) {
            return;
          }
          for (const limit of [1, 12, 40, 100, 200, 1000]) {
            const sliced = await call({ sessionKey, limit });
            seams.__setTailProjectionMinRowsForTest(Number.POSITIVE_INFINITY);
            const whole = await call({ sessionKey, limit });
            seams.__setTailProjectionMinRowsForTest();
            const a = sliced.answer.payload;
            const b = whole.answer.payload;
            expect(JSON.stringify(a?.messages)).toBe(JSON.stringify(b?.messages));
            expect(a?.cursor).toEqual(b?.cursor);
          }
          log(`parity ${when}: tail limit 1/12/40/100/200/1000 equal to the whole projection`);
        };
        await parity("warm");
        // A turn writes rows on the current leaf; every read after it sees a changed file. The bench
        // reads the file's last line once and then remembers the id it appended.
        let leafId: string | null = null;
        {
          const size = fs.statSync(file).size;
          const fd = fs.openSync(file, "r");
          const buf = Buffer.alloc(Math.min(size, 8 * 1024 * 1024));
          fs.readSync(fd, buf, 0, buf.length, size - buf.length);
          fs.closeSync(fd);
          const last = buf.toString("utf8").trimEnd().split("\n").at(-1) ?? "{}";
          leafId = (JSON.parse(last) as { id?: string }).id ?? null;
        }
        const appendOnce = (n: number) => {
          const id = `bench-${n}-${Date.now().toString(36)}`;
          fs.appendFileSync(
            file,
            `${JSON.stringify({
              type: "message",
              id,
              parentId: leafId,
              timestamp: new Date().toISOString(),
              message: {
                role: "assistant",
                content: [{ type: "text", text: `bench row ${n}` }],
                timestamp: Date.now(),
              },
            })}\n`,
          );
          leafId = id;
        };
        const appendDelta: Timed[] = [];
        const appendTail: Timed[] = [];
        let lastSeq = cursor?.lastSeq;
        for (let k = 0; k < REPEAT; k++) {
          appendOnce(k);
          const d = await call({
            sessionKey,
            afterSeq: lastSeq,
            epoch: cursor?.epoch,
            limit: 1000,
          });
          appendDelta.push(d);
          lastSeq =
            (d.answer.payload?.cursor as { lastSeq?: number } | undefined)?.lastSeq ?? lastSeq;
          appendOnce(k + 1000);
          appendTail.push(await call({ sessionKey, limit: 100 }));
        }
        row("append 1 row, then delta", appendDelta);
        row("append 1 row, then tail limit 100", appendTail);
        // The live pattern during a GPT turn: a row lands, the page reads its delta, two watchers
        // read limit 1, the rail reads limit 40 once the run ends (here: every 5th row).
        const cyc = { delta: [] as Timed[], watcher: [] as Timed[], rail: [] as Timed[] };
        if (PROFILE && !profiling) {
          await session.post("Profiler.start");
          profiling = true;
        }
        const tCycle = performance.now();
        const rowsBefore = projectedRows();
        for (let k = 0; k < CYCLES; k++) {
          appendOnce(k + 2000);
          const d = await call({
            sessionKey,
            afterSeq: lastSeq,
            epoch: cursor?.epoch,
            limit: 1000,
          });
          cyc.delta.push(d);
          lastSeq =
            (d.answer.payload?.cursor as { lastSeq?: number } | undefined)?.lastSeq ?? lastSeq;
          cyc.watcher.push(await call({ sessionKey, limit: 1 }));
          cyc.watcher.push(await call({ sessionKey, limit: 1 }));
          if (k % 5 === 4) {
            cyc.rail.push(await call({ sessionKey, limit: 40 }));
          }
        }
        const cycleMs = performance.now() - tCycle;
        if (profiling) {
          const { profile } = await session.post("Profiler.stop");
          profiling = false;
          profiles.push(profile as unknown as CpuProfile);
        }
        row("cycle: page delta after a row", cyc.delta);
        row("cycle: watcher limit 1", cyc.watcher);
        row("cycle: rail limit 40", cyc.rail);
        log(`cycle total ${(cycleMs / CYCLES).toFixed(1)} ms per appended row (${CYCLES} rows)`);
        log(
          `cycle projected ${((projectedRows() - rowsBefore) / CYCLES).toFixed(0)} raw rows per appended row`,
        );
        await parity("after the appends");
      }
      if (profiles.length > 0) {
        log(`\nprofile of the turn cycles, hottest (self time):`);
        for (const l of hottest(profiles)) {
          log(l);
        }
      }
    } finally {
      if (profiling) {
        await session.post("Profiler.stop").catch(() => undefined);
      }
      session.disconnect();
      process.env.OPENCLAW_STATE_DIR = prevState;
      process.env.HOME = prevHome;
      fs.rmSync(tempRoot, { recursive: true, force: true });
      const report = process.env.CHAT_HISTORY_BENCH_REPORT;
      if (report) {
        fs.writeFileSync(report.replace(/^~(?=\/)/, os.homedir()), lines.join("\n") + "\n");
      }
    }
  }, 900_000);
});
