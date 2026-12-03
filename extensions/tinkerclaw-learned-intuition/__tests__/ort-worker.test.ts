/**
 * FORK 2026-11-28: ONNX sessions in a worker thread answer as in-thread sessions do.
 * Uses the projection model tracked in the repo (models/amygdala/projection.onnx, 384 -> 512).
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadOrtForInference,
  ortWorkerActive,
  resetOrtForInferenceForTest,
} from "../src/ort-worker.js";

const MODEL = path.resolve(__dirname, "../../../models/amygdala/projection.onnx");
const haveModel = existsSync(MODEL);

function input(seed: number): Float32Array {
  const a = new Float32Array(384);
  for (let i = 0; i < a.length; i++) {
    a[i] = Math.sin(seed * 31 + i) * 0.5;
  }
  return a;
}

afterEach(async () => {
  delete process.env.OPENCLAW_ORT_IN_WORKER;
  await resetOrtForInferenceForTest();
});

describe.skipIf(!haveModel)("loadOrtForInference", () => {
  it("runs a session in the worker and matches the in-thread runtime", async () => {
    const ort = await import("onnxruntime-node");
    const local = await ort.InferenceSession.create(MODEL, { executionProviders: ["cpu"] });
    const viaWorker = await loadOrtForInference();
    expect(viaWorker).not.toBeNull();
    expect(ortWorkerActive()).toBe(true);
    const session = await viaWorker!.InferenceSession.create(MODEL, {
      executionProviders: ["cpu"],
    });
    expect(session.inputNames).toEqual(local.inputNames);
    for (const seed of [1, 2, 3]) {
      const data = input(seed);
      const a = await local.run({ input: new ort.Tensor("float32", data, [1, 384]) });
      const b = await session.run({ input: new viaWorker!.Tensor("float32", data, [1, 384]) });
      expect(b.output.dims).toEqual([...a.output.dims]);
      const x = a.output.data as Float32Array;
      const y = b.output.data as Float32Array;
      expect(y).toBeInstanceOf(Float32Array);
      let maxDiff = 0;
      for (let i = 0; i < x.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs((x[i] ?? 0) - (y[i] ?? 0)));
      }
      expect(maxDiff).toBeLessThan(1e-5);
    }
    // Concurrent runs each get their own answer.
    const [r1, r2] = await Promise.all([
      session.run({ input: new viaWorker!.Tensor("float32", input(1), [1, 384]) }),
      session.run({ input: new viaWorker!.Tensor("float32", input(2), [1, 384]) }),
    ]);
    expect(Array.from(r1.output.data as Float32Array)).not.toEqual(
      Array.from(r2.output.data as Float32Array),
    );
    await session.release();
    await local.release();
  });

  it("rejects a missing model instead of hiding it", async () => {
    const viaWorker = await loadOrtForInference();
    await expect(
      viaWorker!.InferenceSession.create(path.join(__dirname, "no-such-model.onnx")),
    ).rejects.toThrow();
  });

  it("stays on the main thread when switched off", async () => {
    process.env.OPENCLAW_ORT_IN_WORKER = "0";
    const inThread = await loadOrtForInference();
    expect(ortWorkerActive()).toBe(false);
    const session = await inThread!.InferenceSession.create(MODEL, { executionProviders: ["cpu"] });
    const out = await session.run({ input: new inThread!.Tensor("float32", input(1), [1, 384]) });
    expect((out.output.data as Float32Array).length).toBe(512);
    await session.release();
  });

  it("returns null when the runtime cannot be imported", async () => {
    const none = await loadOrtForInference(async () => {
      throw new Error("no addon");
    });
    expect(none).toBeNull();
  });
});
