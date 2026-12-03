/**
 * FORK 2026-11-28: where the gateway's heap grows, from V8's sampling heap profiler.
 *
 * No heap snapshot: a snapshot walks and serializes the whole heap (several GB on the Pi) and can
 * take the process down. The sampling profiler records about one allocation per `intervalBytes`
 * with its stack and drops a sample when its object is collected, so after the window the profile
 * shows what was allocated in the window and is still alive: what is accumulating. With
 * `includeCollected`, collected objects stay in, which shows allocation volume instead (what makes
 * garbage). Starting it does not walk the heap. In-process `node:inspector` Session, like the CPU
 * profile. The file opens in Chrome DevTools (Memory tab, Load).
 */
import fs from "node:fs/promises";
import { Session } from "node:inspector/promises";
import path from "node:path";
import { DEFAULT_PROFILE_DIR, KEEP_FILES } from "./cpu-profiler.js";
import { writeDump } from "./dump-dir.js";

export const DEFAULT_HEAP_SECONDS = 30;
export const MAX_HEAP_SECONDS = 300;
/** V8's default sampling interval. */
export const DEFAULT_INTERVAL_BYTES = 32 * 1024;
export const DEFAULT_HEAP_TOP = 30;

type CallFrame = { functionName: string; url: string; lineNumber: number; columnNumber: number };
export type SamplingHeapProfileNode = {
  callFrame: CallFrame;
  selfSize: number;
  id: number;
  children: SamplingHeapProfileNode[];
};
export type SamplingHeapProfile = {
  head: SamplingHeapProfileNode;
  samples?: Array<{ size: number; nodeId: number; ordinal: number }>;
};

export type HeapSampleRow = { name: string; where: string; self_mb: number; self_pct: number };
export type HeapSampleSummary = {
  seconds: number;
  interval_bytes: number;
  include_collected: boolean;
  sampled_mb: number;
  top_functions: HeapSampleRow[];
  top_files: Array<{ file: string; self_mb: number; self_pct: number }>;
};

export class HeapSampleBusyError extends Error {
  readonly code = "busy";
  constructor() {
    super("a heap sample is already running; wait for it to finish");
    this.name = "HeapSampleBusyError";
  }
}

let running = false;

const mb = (bytes: number) => Math.round((bytes / 1048576) * 10) / 10;
const pct = (part: number, total: number) =>
  total > 0 ? Math.round((1000 * part) / total) / 10 : 0;

function shortUrl(url: string): string {
  const u = url.replace(/^file:\/\//, "");
  const i = u.lastIndexOf("/dist/");
  if (i !== -1) {
    return u.slice(i + 1);
  }
  const e = u.lastIndexOf("/extensions/");
  return e !== -1 ? u.slice(e + 1) : u;
}

/** Self size by function and by file, largest first. Pure. */
export function summarizeHeapProfile(
  profile: SamplingHeapProfile,
  opts: { top?: number; seconds: number; intervalBytes: number; includeCollected: boolean },
): HeapSampleSummary {
  const byFn = new Map<string, { name: string; where: string; bytes: number }>();
  const byFile = new Map<string, number>();
  let total = 0;
  const stack: SamplingHeapProfileNode[] = [profile.head];
  while (stack.length > 0) {
    const node = stack.pop()!;
    stack.push(...node.children);
    if (node.selfSize <= 0) {
      continue;
    }
    total += node.selfSize;
    const f = node.callFrame;
    const file = f.url ? shortUrl(f.url) : "(native)";
    const where = f.url ? `${file}:${f.lineNumber + 1}` : "(native)";
    const name = f.functionName || "(anonymous)";
    const key = `${name}\u0000${where}`;
    const row = byFn.get(key) ?? { name, where, bytes: 0 };
    row.bytes += node.selfSize;
    byFn.set(key, row);
    byFile.set(file, (byFile.get(file) ?? 0) + node.selfSize);
  }
  const top = opts.top ?? DEFAULT_HEAP_TOP;
  return {
    seconds: opts.seconds,
    interval_bytes: opts.intervalBytes,
    include_collected: opts.includeCollected,
    sampled_mb: mb(total),
    top_functions: [...byFn.values()]
      .toSorted((a, b) => b.bytes - a.bytes)
      .slice(0, top)
      .map((r) => ({
        name: r.name,
        where: r.where,
        self_mb: mb(r.bytes),
        self_pct: pct(r.bytes, total),
      })),
    top_files: [...byFile]
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, top)
      .map(([file, bytes]) => ({ file, self_mb: mb(bytes), self_pct: pct(bytes, total) })),
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function takeHeapSample(opts: {
  seconds?: number;
  intervalBytes?: number;
  includeCollected?: boolean;
  top?: number;
  dir?: string;
}): Promise<HeapSampleSummary & { file: string }> {
  if (running) {
    throw new HeapSampleBusyError();
  }
  running = true;
  const seconds = opts.seconds ?? DEFAULT_HEAP_SECONDS;
  const intervalBytes = opts.intervalBytes ?? DEFAULT_INTERVAL_BYTES;
  const includeCollected = opts.includeCollected === true;
  const dir = opts.dir ?? DEFAULT_PROFILE_DIR;
  const session = new Session();
  try {
    session.connect();
    await session.post("HeapProfiler.startSampling", {
      samplingInterval: intervalBytes,
      includeObjectsCollectedByMajorGC: includeCollected,
      includeObjectsCollectedByMinorGC: includeCollected,
    });
    await sleep(seconds * 1000);
    const { profile } = (await session.post("HeapProfiler.stopSampling")) as unknown as {
      profile: SamplingHeapProfile;
    };
    const file = await writeDump(
      dir,
      `heap-${new Date().toISOString().replace(/[:.]/g, "-")}.heapprofile`,
      JSON.stringify(profile),
    );
    const names = (await fs.readdir(dir))
      .filter((n) => n.startsWith("heap-") && n.endsWith(".heapprofile"))
      .toSorted()
      .toReversed();
    for (const stale of names.slice(KEEP_FILES)) {
      await fs.rm(path.join(dir, stale), { force: true });
    }
    return {
      file,
      ...summarizeHeapProfile(profile, { top: opts.top, seconds, intervalBytes, includeCollected }),
    };
  } finally {
    try {
      session.disconnect();
    } catch {
      // already closed
    }
    running = false;
  }
}
