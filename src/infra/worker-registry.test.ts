/**
 * The worker registry (FORK 2026-12-09): a worker created anywhere is seen through node's
 * `worker_threads` diagnostics channel and named after its creator's file:line, a registered name
 * wins, an exited worker leaves, its heap is read, and a worker that never answers is a row with
 * an error. The last test runs a child node to show enforceWorkerHeapLimits() makes resourceLimits
 * bind under a process-wide --max-old-space-size.
 */
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import {
  readWorkerHeaps,
  registerWorker,
  workerNameFromStack,
  workerRegistryState,
} from "./worker-registry.js";

const started: Worker[] = [];

function idleWorkerCreatedInThisTestFile(): Worker {
  const w = new Worker("setInterval(() => {}, 1000)", { eval: true });
  started.push(w);
  return w;
}

async function online(w: Worker): Promise<void> {
  await new Promise<void>((resolve) => w.once("online", () => resolve()));
}

afterEach(async () => {
  await Promise.all(started.splice(0).map((w) => w.terminate()));
});

describe("worker registry", () => {
  it("names a worker after its creator's file:line, with no host path", () => {
    // Bundled: the subscriber sits in a shared chunk with any name; the creator is below the ctor.
    const stack = [
      "Error",
      "    at Channel.subscribers (file:///opt/app/dist/diagnostic-XyZ789.js:120:9)",
      "    at Channel.publish (node:diagnostics_channel:143:9)",
      "    at new Worker (node:internal/worker:254:5)",
      "    at constructWorker (file:///opt/app/dist/fts-worker-client-AbC123.js:209:50)",
      "    at main (file:///opt/app/dist/index.js:9:1)",
    ].join("\n");
    expect(workerNameFromStack(stack, 7)).toBe("fts-worker-client-AbC123.js:209");
    // No constructor frame: the first frame (the subscriber's own) is dropped.
    expect(
      workerNameFromStack(
        "Error\n    at sub (/opt/app/src/infra/worker-registry.ts:9:1)\n    at /opt/app/src/memory/x.ts:3:1",
        7,
      ),
    ).toBe("x.ts:3");
    expect(workerNameFromStack("Error\n    at new Worker (node:internal/worker:1:1)", 7)).toBe(
      "worker#7",
    );
    expect(workerNameFromStack(undefined, 3)).toBe("worker#3");
  });

  it("sees a worker created with no call at its site, reads its heap, forgets it on exit", async () => {
    const w = idleWorkerCreatedInThisTestFile();
    await online(w);
    const entry = workerRegistryState().workers.get(w);
    expect(entry?.name).toMatch(/^worker-registry\.test\.ts:\d+$/);

    registerWorker("test-idle", w);
    const rows = await readWorkerHeaps();
    const row = rows.find((r) => r.threadId === w.threadId);
    expect(row?.name).toBe("test-idle");
    expect(row?.error).toBeUndefined();
    expect(row?.physicalBytes).toBeGreaterThan(0);
    expect(row?.limitBytes).toBeGreaterThan(0);

    await w.terminate();
    started.splice(started.indexOf(w), 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(workerRegistryState().workers.has(w)).toBe(false);
  });

  it("a worker that never answers is a row with an error, and the read still returns", async () => {
    const silent = Object.assign(new EventEmitter(), {
      threadId: 4242,
      getHeapStatistics: () => new Promise<never>(() => {}),
    }) as unknown as Worker;
    registerWorker("silent", silent);
    try {
      const rows = await readWorkerHeaps(30);
      const row = rows.find((r) => r.name === "silent");
      expect(row).toMatchObject({ physicalBytes: 0, error: "no answer in 30 ms" });
    } finally {
      (silent as unknown as EventEmitter).emit("exit", 0);
    }
    expect([...workerRegistryState().workers.values()].some((e) => e.name === "silent")).toBe(
      false,
    );
  });

  it("enforceWorkerHeapLimits makes resourceLimits bind under --max-old-space-size", () => {
    const registry = fileURLToPath(new URL("./worker-registry.ts", import.meta.url));
    const script = `
      const { Worker } = await import("node:worker_threads");
      const v8 = (await import("node:v8")).default;
      const reg = await import(${JSON.stringify(registry)});
      // No inherited --input-type, so the eval source is CommonJS. The heap flag is a process-wide
      // V8 flag, so the worker meets it with an empty execArgv too (node refuses it in execArgv).
      const execArgv = [];
      const limitOf = (resourceLimits) => new Promise((resolve) => {
        const w = new Worker("require('node:worker_threads').parentPort.postMessage(require('node:v8').getHeapStatistics().heap_size_limit)", { eval: true, resourceLimits, execArgv });
        w.once("message", (m) => { w.terminate(); resolve(m); });
      });
      const before = await limitOf({ maxOldGenerationSizeMb: 32 });
      const result = reg.enforceWorkerHeapLimits();
      const after = await limitOf({ maxOldGenerationSizeMb: 32 });
      console.log(JSON.stringify({ before, after, main: v8.getHeapStatistics().heap_size_limit, applied: result.applied }));
    `;
    const out = execFileSync(
      process.execPath,
      [
        "--max-old-space-size=3072",
        "--experimental-strip-types",
        "--no-warnings",
        "--input-type=module",
        "-e",
        script,
      ],
      { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } },
    );
    const { before, after, main, applied } = JSON.parse(out.trim().split("\n").pop()!);
    const MB = 1024 * 1024;
    expect(applied).toBe(true);
    // The global flag overrode the 32 MB ask; after the call the ask binds (old + young gen).
    expect(before).toBeGreaterThan(2048 * MB);
    expect(after).toBeLessThan(256 * MB);
    // The main heap keeps the flag's limit.
    expect(main).toBeGreaterThan(2048 * MB);
  });
});
