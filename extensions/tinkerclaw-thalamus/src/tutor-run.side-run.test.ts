import { fileURLToPath } from "node:url";
import { acquireSideRun } from "openclaw/plugin-sdk/fork-side-runs";
import { beforeEach, describe, expect, it, vi } from "vitest";
// Test-only reset of the shared governor state.
import { __testing } from "../../../src/infra/side-run-governor.js";
import { embeddedTutorRun } from "./tutor-run.js";

const fakeApi = (run: (p: Record<string, unknown>) => Promise<unknown>) => ({
  currentConfig: () => ({}),
  runEmbeddedPiAgent: run,
  resolveAgentDir: () => "/tmp",
  resolveAgentWorkspaceDir: () => "/tmp",
});

describe("embeddedTutorRun and the side-run governor", () => {
  beforeEach(() => {
    __testing.reset({ readFiles: () => ({}) });
  });

  it("starts the run only once it holds a slot, and frees the slot after", async () => {
    const run = vi.fn(async () => ({ payloads: [{ text: "ok" }] }));
    const busy = await acquireSideRun({ kind: "fractal" });
    const p = embeddedTutorRun(fakeApi(run), 1000)(
      "prompt",
      "prov/model",
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(run).not.toHaveBeenCalled();
    busy!.release();
    expect(await p).toBe("ok");
    expect(run).toHaveBeenCalledTimes(1);
    expect((run.mock.calls[0] as unknown[])[0]).toMatchObject({
      runId: expect.stringMatching(/^(jev-explain|thalamus-tutor)-/),
    });
    expect(await acquireSideRun({ kind: "thalamus-tutor" })).not.toBeNull();
  });

  it("frees the slot when the run's folder cannot be made", async () => {
    const run = vi.fn(async () => ({ payloads: [{ text: "ok" }] }));
    const aFile = fileURLToPath(import.meta.url);
    const p = embeddedTutorRun(fakeApi(run), 1000, aFile)(
      "prompt",
      "prov/model",
      new AbortController().signal,
    );
    await expect(p).rejects.toThrow("EEXIST");
    expect(run).not.toHaveBeenCalled();
    const next = await acquireSideRun({ kind: "announce", signal: AbortSignal.timeout(100) });
    expect(next).not.toBeNull();
  });

  it("a wait the caller's clock ends fails the rung like a timeout, without starting the run", async () => {
    const run = vi.fn(async () => ({ payloads: [{ text: "ok" }] }));
    await acquireSideRun({ kind: "fractal" });
    const ac = new AbortController();
    const p = embeddedTutorRun(fakeApi(run), 1000)("prompt", "prov/model", ac.signal);
    ac.abort(new Error("rung timeout"));
    await expect(p).rejects.toThrow("rung timeout");
    expect(run).not.toHaveBeenCalled();
  });
});
