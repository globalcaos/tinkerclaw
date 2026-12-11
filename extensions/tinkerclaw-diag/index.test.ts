import type { OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterAll, describe, expect, it } from "vitest";
import plugin from "./index.js";

type Handler = (arg: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown, error?: { code: string; message: string }) => void;
}) => Promise<void> | void;

const methods = new Map<string, { handler: Handler; scope?: string }>();
const services: OpenClawPluginService[] = [];

plugin.register(
  createTestPluginApi({
    id: "tinkerclaw-diag",
    registerGatewayMethod(method, handler, opts) {
      methods.set(method, { handler: handler as unknown as Handler, scope: opts?.scope });
    },
    registerService(service) {
      services.push(service);
    },
  }),
);

const serviceCtx = {} as Parameters<OpenClawPluginService["start"]>[0];
afterAll(async () => {
  for (const s of services) {
    await s.stop?.(serviceCtx);
  }
});

async function call(method: string, params?: Record<string, unknown>) {
  let answer: { ok: boolean; payload?: unknown; error?: { code: string; message: string } } = {
    ok: false,
  };
  await methods.get(method)!.handler({
    params,
    respond: (ok, payload, error) => {
      answer = { ok, payload, error };
    },
  });
  return answer;
}

describe("tinkerclaw-diag registration", () => {
  it("registers the methods with read scope, admin for the profiles", () => {
    expect(Object.fromEntries([...methods].map(([m, v]) => [m, v.scope]))).toEqual({
      "diag.eventLoop": "operator.read",
      "diag.cpuProfile": "operator.admin",
      "diag.heap": "operator.read",
      "diag.heapSample": "operator.admin",
      "diag.stalls": "operator.read",
      "diag.caches": "operator.read",
      "diag.sideRuns": "operator.read",
    });
    expect(services.map((s) => s.id)).toEqual(["diag-event-loop"]);
  });

  it("diag.eventLoop answers a summary once the service started", async () => {
    await services[0].start(serviceCtx);
    const res = await call("diag.eventLoop", { reset: true });
    expect(res.ok).toBe(true);
    expect(res.payload).toMatchObject({ resolution_ms: 10 });
    expect(Object.keys(res.payload as object)).toEqual(
      expect.arrayContaining([
        "window_s",
        "mean_ms",
        "p50_ms",
        "p90_ms",
        "p99_ms",
        "max_ms",
        "utilization",
      ]),
    );
  });

  it("diag.heap answers numbers only", async () => {
    const res = await call("diag.heap");
    expect(res.ok).toBe(true);
    const p = res.payload as Record<string, Record<string, unknown>>;
    expect(p.heap.used_heap_size).toBeGreaterThan(0);
    expect(p.memory.rss).toBeGreaterThan(0);
    expect(p.resource.userCPUTime).toBeGreaterThan(0);
    expect(Array.isArray(p.heap_spaces)).toBe(true);
    expect(typeof p.active_handles).toBe("object");
  });

  it("diag.heap lists every registered worker with its own heap (FORK 2026-12-09)", async () => {
    const { Worker } = await import("node:worker_threads");
    const key = Symbol.for("openclaw.workerRegistry");
    const g = globalThis as Record<symbol, unknown>;
    const saved = g[key];
    const w = new Worker("setInterval(() => {}, 1000)", { eval: true });
    try {
      await new Promise((resolve) => w.once("online", resolve));
      g[key] = { workers: new Map([[w, { name: "test-worker", threadId: w.threadId }]]) };
      const res = await call("diag.heap");
      const p = res.payload as {
        workers: Array<{ name: string; heap?: { used_heap_size: number } }>;
        breakdown: unknown;
      };
      expect(p.workers).toHaveLength(1);
      expect(p.workers[0].name).toBe("test-worker");
      expect(p.workers[0].heap?.used_heap_size).toBeGreaterThan(0);
      expect("breakdown" in p).toBe(true);
    } finally {
      g[key] = saved;
      await w.terminate();
    }
  });

  it.each([
    [{ seconds: 0 }, /seconds must be an integer from 1 to 120/],
    [{ seconds: 121 }, /seconds must be an integer from 1 to 120/],
    [{ seconds: "30" }, /seconds must be an integer/],
    [{ seconds: 1.5 }, /seconds must be an integer/],
    [{ top: 0 }, /top must be an integer from 1 to 500/],
  ])("diag.cpuProfile refuses %j before profiling", async (params, message) => {
    const res = await call("diag.cpuProfile", params);
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("INVALID_REQUEST");
    expect(res.error?.message).toMatch(message);
  });
});

describe("tinkerclaw-diag stall and heap-sample methods (FORK 2026-11-28)", () => {
  it("diag.stalls answers the threshold and the kept stalls", async () => {
    const res = await call("diag.stalls");
    expect(res.ok).toBe(true);
    expect(res.payload).toMatchObject({ threshold_ms: 500, stalls: [] });
  });

  it.each([
    [{ seconds: 0 }, /seconds must be an integer from 1 to 300/],
    [{ seconds: 301 }, /seconds must be an integer from 1 to 300/],
    [{ intervalBytes: 10 }, /intervalBytes must be an integer/],
  ])("diag.heapSample refuses %j before sampling", async (params, message) => {
    const res = await call("diag.heapSample", params);
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("INVALID_REQUEST");
    expect(res.error?.message).toMatch(message);
  });
});
