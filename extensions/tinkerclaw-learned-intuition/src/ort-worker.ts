/**
 * FORK 2026-11-28: ONNX inference off the gateway's main thread.
 *
 * onnxruntime-node 1.26 runs `InferenceSession.run` (and model loading) synchronously on the
 * calling thread, inside a setImmediate. On the Pi that held the gateway's event loop for 0.5 to
 * 2.2 s per call (4 to 11 % of its busy time). Here the sessions live in one worker thread and
 * the main thread only posts tensors and awaits results.
 *
 * `loadOrtForInference()` returns an object shaped like the part of `onnxruntime-node` the gate
 * and the embedding pipeline use: `Tensor` (the real class, pure JS) and
 * `InferenceSession.create(path, options)`, whose sessions answer `run(feeds)` with
 * `{ [output]: { type, data, dims } }` and `release()`. If the worker cannot start or cannot load
 * the native addon, every session falls back to the in-thread runtime, as before. Set
 * `OPENCLAW_ORT_IN_WORKER=0` to keep inference on the main thread.
 */
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

type OrtModule = typeof import("onnxruntime-node");
type SessionOptions = import("onnxruntime-node").InferenceSession.SessionOptions;

/** What crosses the thread boundary for one tensor. */
export type WireTensor = { type: string; data: unknown; dims: readonly number[] };

export type InferenceSessionLike = {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, WireTensor>): Promise<Record<string, WireTensor>>;
  release(): Promise<void>;
};

export type OrtLike = {
  Tensor: OrtModule["Tensor"];
  InferenceSession: {
    create(path: string, options?: SessionOptions): Promise<InferenceSessionLike>;
  };
};

// Plain CommonJS: an eval worker needs no file of its own in the build output.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const ort = require(workerData.ortPath);
const sessions = new Map();
let next = 1;
const copyOut = (out) => {
  const res = {};
  const transfer = [];
  for (const [name, t] of Object.entries(out)) {
    const data = ArrayBuffer.isView(t.data) ? t.data.slice() : t.data;
    if (ArrayBuffer.isView(data)) transfer.push(data.buffer);
    res[name] = { type: t.type, data, dims: Array.from(t.dims) };
  }
  return { res, transfer };
};
parentPort.on("message", async (m) => {
  try {
    if (m.op === "create") {
      const s = await ort.InferenceSession.create(m.path, m.options);
      const id = next++;
      sessions.set(id, s);
      parentPort.postMessage({ id: m.id, ok: true, value: { session: id, inputNames: s.inputNames, outputNames: s.outputNames } });
    } else if (m.op === "run") {
      const s = sessions.get(m.session);
      if (!s) throw new Error("session released");
      const feeds = {};
      for (const [name, t] of Object.entries(m.feeds)) feeds[name] = new ort.Tensor(t.type, t.data, t.dims);
      const { res, transfer } = copyOut(await s.run(feeds));
      parentPort.postMessage({ id: m.id, ok: true, value: res }, transfer);
    } else if (m.op === "release") {
      const s = sessions.get(m.session);
      sessions.delete(m.session);
      if (s) await s.release();
      parentPort.postMessage({ id: m.id, ok: true });
    }
  } catch (e) {
    parentPort.postMessage({ id: m.id, ok: false, error: String((e && e.message) || e) });
  }
});
parentPort.postMessage({ ready: true });
`;

/**
 * FORK 2026-12-09: the worker's V8 old generation cap, a safety ceiling. The worker's JS holds the
 * session map and one run's tensors (128 x 384 float32, about 200 KB); the model weights and ORT's
 * buffers are native memory, which no V8 limit bounds. Effective only once the process-wide
 * --max-old-space-size stops overriding worker limits (enforceWorkerHeapLimits in core
 * src/infra/worker-registry.ts; measured 2026-12-09: with the flag a 64 MB cap became 8,240 MB).
 */
export const ORT_WORKER_MAX_OLD_GENERATION_MB = 64;

/** Name in the gateway's memory breakdown (core src/infra/worker-registry.ts, via globalThis). */
const ORT_WORKER_NAME = "learned-intuition-onnx";

function registerWithGatewayWorkerRegistry(worker: Worker): void {
  const registry = (
    globalThis as Record<symbol, { register?: (name: string, worker: Worker) => void } | undefined>
  )[Symbol.for("openclaw.workerRegistry")];
  try {
    registry?.register?.(ORT_WORKER_NAME, worker);
  } catch {
    // Accounting only; the worker runs the same without it.
  }
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

/** Raised when the worker itself is gone (as opposed to a model or input error inside it). */
class OrtWorkerUnavailable extends Error {}

class OrtWorkerClient {
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private dead: Error | null = null;
  readonly ready: Promise<void>;

  constructor(ortPath: string) {
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { ortPath },
      resourceLimits: { maxOldGenerationSizeMb: ORT_WORKER_MAX_OLD_GENERATION_MB },
    });
    this.worker.unref();
    registerWithGatewayWorkerRegistry(this.worker);
    this.ready = new Promise<void>((resolve, reject) => {
      const onFirst = (m: { ready?: boolean }) => {
        if (m?.ready) {
          this.worker.off("message", onFirst);
          resolve();
        }
      };
      this.worker.on("message", onFirst);
      this.worker.once("error", reject);
      this.worker.once("exit", (code) => reject(new Error(`ort worker exited (${code})`)));
    });
    // The rejection is handled by whoever awaits `ready`; keep an unawaited copy quiet.
    this.ready.catch(() => {});
    this.worker.on(
      "message",
      (m: { id?: number; ok?: boolean; value?: unknown; error?: string }) => {
        if (typeof m?.id !== "number") {
          return;
        }
        const p = this.pending.get(m.id);
        if (!p) {
          return;
        }
        this.pending.delete(m.id);
        if (m.ok) {
          p.resolve(m.value);
        } else {
          p.reject(new Error(m.error ?? "ort worker error"));
        }
      },
    );
    const fail = (err: Error) => {
      this.dead ??= err;
      for (const p of this.pending.values()) {
        p.reject(new OrtWorkerUnavailable(err.message));
      }
      this.pending.clear();
    };
    this.worker.on("error", fail);
    this.worker.on("exit", (code) => fail(new Error(`ort worker exited (${code})`)));
  }

  call<T>(msg: Record<string, unknown>): Promise<T> {
    if (this.dead) {
      return Promise.reject(new OrtWorkerUnavailable(this.dead.message));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window.postMessage
      this.worker.postMessage({ ...msg, id });
    });
  }

  terminate(): Promise<number> {
    return this.worker.terminate();
  }
}

let shared: { ort: OrtModule; client: OrtWorkerClient | null } | null = null;

function toWire(feeds: Record<string, WireTensor>): Record<string, WireTensor> {
  const out: Record<string, WireTensor> = {};
  for (const [name, t] of Object.entries(feeds)) {
    out[name] = { type: t.type, data: t.data, dims: Array.from(t.dims) };
  }
  return out;
}

async function startClient(ortPath: string): Promise<OrtWorkerClient | null> {
  if (process.env.OPENCLAW_ORT_IN_WORKER === "0") {
    return null;
  }
  try {
    const client = new OrtWorkerClient(ortPath);
    await client.ready;
    return client;
  } catch (err) {
    console.error(
      `[learned-intuition] ONNX worker unavailable, inference stays on the main thread: ${String(err)}`,
    );
    return null;
  }
}

/**
 * The runtime for the gate and the embedding pipeline: worker-backed when possible. `null` when
 * onnxruntime-node cannot be imported at all (the callers' stub / rule-based mode).
 */
export async function loadOrtForInference(
  importOrt: () => Promise<OrtModule> = async () => (await import("onnxruntime-node")) as OrtModule,
): Promise<OrtLike | null> {
  if (!shared) {
    let ort: OrtModule;
    try {
      ort = await importOrt();
    } catch {
      return null;
    }
    let ortPath: string | null = null;
    try {
      ortPath = createRequire(import.meta.url).resolve("onnxruntime-node");
    } catch {
      ortPath = null;
    }
    shared = { ort, client: ortPath ? await startClient(ortPath) : null };
  }
  const { ort } = shared;
  return {
    Tensor: ort.Tensor,
    InferenceSession: {
      async create(path, options) {
        const client = shared?.client;
        if (client) {
          try {
            const made = await client.call<{
              session: number;
              inputNames: string[];
              outputNames: string[];
            }>({ op: "create", path, options: options ?? {} });
            return {
              inputNames: made.inputNames,
              outputNames: made.outputNames,
              run: (feeds) =>
                client.call<Record<string, WireTensor>>({
                  op: "run",
                  session: made.session,
                  feeds: toWire(feeds),
                }),
              release: async () => {
                await client.call({ op: "release", session: made.session }).catch(() => {});
              },
            };
          } catch (err) {
            if (!(err instanceof OrtWorkerUnavailable)) {
              throw err;
            }
          }
        }
        // In-thread, as before the worker existed.
        return (await ort.InferenceSession.create(
          path,
          options ?? {},
        )) as unknown as InferenceSessionLike;
      },
    },
  };
}

/** Whether sessions created now go to the worker thread (false: in-thread, or not loaded yet). */
export function ortWorkerActive(): boolean {
  return Boolean(shared?.client);
}

/** Test seam: stop the worker and forget the shared runtime. */
export async function resetOrtForInferenceForTest(): Promise<void> {
  const client = shared?.client;
  shared = null;
  await client?.terminate();
}
