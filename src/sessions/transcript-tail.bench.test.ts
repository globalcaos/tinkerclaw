/**
 * Megachat root bench (gateway RAM, 2026-12-09). Off by default: `ROOT_BENCH=1 pnpm vitest run
 * src/sessions/transcript-tail.bench.test.ts`. Builds a synthetic ~90 MB tree transcript in the OS
 * temp folder (no real data), then measures, per operation, the bytes read from the file, the
 * heap allocated by the operation and the heap still held after a GC, old path against new path.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { describe, it } from "vitest";
import { openSessionManagerOnce } from "./transcript-open-once.js";
import {
  appendTranscriptEntriesAtTail,
  findTranscriptMessageIdByIdempotencyKey,
  jsonStringBody,
  readTranscriptLinesFromEnd,
  scanTranscriptLinesContaining,
} from "./transcript-tail.js";

const ENABLED = process.env.ROOT_BENCH === "1";
const TARGET_BYTES = Number(process.env.ROOT_BENCH_MB ?? "90") * 1024 * 1024;

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

let bytesRead = 0;
function countReads(): () => void {
  const origReadSync = fs.readSync;
  const origReadFileSync = fs.readFileSync;
  const origPromisesReadFile = fs.promises.readFile;
  (fs as { readSync: unknown }).readSync = (...args: unknown[]) => {
    const n = (origReadSync as (...a: unknown[]) => number)(...args);
    bytesRead += n;
    return n;
  };
  (fs as { readFileSync: unknown }).readFileSync = (...args: unknown[]) => {
    const out = (origReadFileSync as (...a: unknown[]) => string | Buffer)(...args);
    bytesRead += typeof out === "string" ? Buffer.byteLength(out) : out.length;
    return out;
  };
  (fs.promises as { readFile: unknown }).readFile = async (...args: unknown[]) => {
    const out = await (origPromisesReadFile as (...a: unknown[]) => Promise<string | Buffer>)(
      ...args,
    );
    bytesRead += typeof out === "string" ? Buffer.byteLength(out) : out.length;
    return out;
  };
  return () => {
    (fs as { readSync: unknown }).readSync = origReadSync;
    (fs as { readFileSync: unknown }).readFileSync = origReadFileSync;
    (fs.promises as { readFile: unknown }).readFile = origPromisesReadFile;
  };
}

type Row = {
  op: string;
  path: string;
  ms: number;
  readMB: number;
  allocMB: number;
  heldMB: number;
};

async function measure(op: string, which: string, fn: () => unknown, keep = false): Promise<Row> {
  gc();
  gc();
  const before = process.memoryUsage().heapUsed;
  bytesRead = 0;
  const t0 = performance.now();
  let result: unknown = await fn();
  const ms = performance.now() - t0;
  const peak = process.memoryUsage().heapUsed;
  if (!keep) {
    result = undefined;
  }
  gc();
  gc();
  const held = process.memoryUsage().heapUsed - before;
  void result;
  return {
    op,
    path: which,
    ms: Math.round(ms * 10) / 10,
    readMB: Math.round((bytesRead / 1e6) * 100) / 100,
    allocMB: Math.round(((peak - before) / 1e6) * 10) / 10,
    heldMB: Math.round((held / 1e6) * 10) / 10,
  };
}

function buildRoot(file: string): { lines: number } {
  const header = { type: "session", version: 3, id: "root", timestamp: "t", cwd: "/w" };
  const fd = fs.openSync(file, "w");
  fs.writeSync(fd, `${JSON.stringify(header)}\n`);
  let size = 0;
  let parent: string | null = null;
  let n = 0;
  const filler = "lorem ipsum dolor sit amet ".repeat(100);
  while (size < TARGET_BYTES) {
    const id = n.toString(16).padStart(8, "0");
    const role = n % 3 === 0 ? "user" : n % 3 === 1 ? "assistant" : "toolResult";
    const entry = {
      type: "message",
      id,
      parentId: parent,
      timestamp: new Date(1_700_000_000_000 + n * 1000).toISOString(),
      message: {
        role,
        content: [{ type: "text", text: `${role} ${n} ${filler.slice(0, 1500 + (n % 7) * 300)}` }],
        ...(role === "assistant"
          ? {
              provider: "p",
              model: "m",
              api: "a",
              stopReason: "stop",
              usage: { input: 1, output: 1 },
            }
          : {}),
        ...(role === "user" ? { idempotencyKey: `key-${n}` } : {}),
        timestamp: n,
      },
    };
    const line = `${JSON.stringify(entry)}\n`;
    fs.writeSync(fd, line);
    size += line.length;
    parent = id;
    n++;
  }
  fs.closeSync(fd);
  return { lines: n + 1 };
}

const assistant = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "openai-responses",
  provider: "openclaw",
  model: "gateway-injected",
  stopReason: "stop",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
  timestamp: Date.now(),
});

describe.skipIf(!ENABLED)("megachat root transcript bench", () => {
  it("old vs new per append, per turn, per lookup", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "root-bench-"));
    const file = path.join(dir, "root.jsonl");
    const { lines } = buildRoot(file);
    const size = fs.statSync(file).size;
    const restore = countReads();
    const rows: Row[] = [];
    try {
      // Warm the page cache and the module code once.
      fs.readFileSync(file);
      SessionManager.open(file);
      rows.push(
        await measure("inject append (assistant)", "old: pi open + append", () =>
          SessionManager.open(file).appendMessage(assistant("old") as never),
        ),
        await measure("inject append (assistant)", "new: tail append", () =>
          appendTranscriptEntriesAtTail(file, [{ kind: "message", message: assistant("new") }]),
        ),
        await measure("prompt-key marker (custom)", "old: pi open + gate + append", () => {
          const sm = SessionManager.open(file);
          sm.getEntries().some((e) => e.type === "message" && e.message.role === "assistant");
          return sm.appendCustomEntry("k", { idempotencyKey: "x" });
        }),
        await measure("prompt-key marker (custom)", "new: tail append", () =>
          appendTranscriptEntriesAtTail(file, [
            { kind: "custom", customType: "k", data: { idempotencyKey: "y" } },
          ]),
        ),
        await measure("durable prompt key lookup (miss)", "old: readFileSync string", () =>
          fs.readFileSync(file, "utf-8").includes("never-there"),
        ),
        await measure("durable prompt key lookup (miss)", "new: byte scan", () =>
          scanTranscriptLinesContaining(file, "never-there", () => true),
        ),
        await measure("idempotency key lookup (hit, early)", "old: read + parse every line", () => {
          for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
            if (!line.trim()) continue;
            const p = JSON.parse(line) as { message?: { idempotencyKey?: string } };
            if (p.message?.idempotencyKey === "key-3") return true;
          }
          return false;
        }),
        await measure("idempotency key lookup (hit, early)", "new: byte scan", () =>
          findTranscriptMessageIdByIdempotencyKey(file, "key-3"),
        ),
        await measure(
          "codex mirror (user + assistant)",
          "old: parse all for keys + pi open + 2 appends",
          () => {
            const keys = new Set<string>();
            for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
              if (!line.trim()) continue;
              try {
                const p = JSON.parse(line) as { message?: { idempotencyKey?: unknown } };
                if (typeof p.message?.idempotencyKey === "string")
                  keys.add(p.message.idempotencyKey);
              } catch {}
            }
            const sm = SessionManager.open(file);
            sm.appendMessage({
              role: "user",
              content: [{ type: "text", text: "q" }],
              timestamp: 1,
            } as never);
            sm.appendMessage(assistant("r") as never);
          },
        ),
        await measure("codex mirror (user + assistant)", "new: scope scan + tail append", () => {
          scanTranscriptLinesContaining(file, jsonStringBody("codex-app-server:t:u"), () => false);
          return appendTranscriptEntriesAtTail(file, [
            {
              kind: "message",
              message: { role: "user", content: [{ type: "text", text: "q" }], timestamp: 1 },
            },
            { kind: "message", message: assistant("r") },
          ]);
        }),
        await measure("latest assistant text", "old: read whole + split", () => {
          const ls = fs.readFileSync(file, "utf-8").split(/\r?\n/);
          for (let i = ls.length - 1; i >= 0; i--) {
            if (!ls[i]?.trim()) continue;
            const p = JSON.parse(ls[i] as string) as { message?: { role?: string } };
            if (p.message?.role === "assistant") return p;
          }
          return undefined;
        }),
        await measure("latest assistant text", "new: backward lines", () => {
          let hit: unknown;
          readTranscriptLinesFromEnd(file, (line) => {
            const p = JSON.parse(line) as { message?: { role?: string } };
            if (p.message?.role === "assistant") {
              hit = p;
              return true;
            }
            return false;
          });
          return hit;
        }),
        await measure(
          "per-turn session open (kept for the turn)",
          "old: SessionManager.open",
          () => SessionManager.open(file),
          true,
        ),
        await measure(
          "per-turn session open (kept for the turn)",
          "new: openSessionManagerOnce",
          () => openSessionManagerOnce(file),
          true,
        ),
      );
    } finally {
      restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log(
      `ROOT_BENCH file=${(size / 1e6).toFixed(1)}MB lines=${lines} heapLimit=${(v8.getHeapStatistics().heap_size_limit / 1e6).toFixed(0)}MB`,
    );
    for (const r of rows) {
      console.log(
        `ROOT_BENCH | ${r.op} | ${r.path} | ${r.ms} ms | read ${r.readMB} MB | alloc ${r.allocMB} MB | held ${r.heldMB} MB`,
      );
    }
  }, 600_000);
});
