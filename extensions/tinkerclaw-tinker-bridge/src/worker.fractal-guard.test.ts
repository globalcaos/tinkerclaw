import type { EventEmitter } from "node:events";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-10-25 (fractal-guard.ts): the spawn of a background Fractal's worker carries TC_FRACTAL_GUARD, which arms
// the tinkerclaw-core PreToolUse hook; a chat worker's spawn carries nothing new. Same spawn harness as
// worker.thalamus-seam.test.ts.

type FakeStream = EventEmitter & { writes: string[] };

const harness = vi.hoisted(() => ({
  spawns: [] as Array<{ file: string; args: string[] }>,
  corePluginDir: undefined as string | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: Emitter } = await import("node:events");
  const stream = (): FakeStream => {
    const writes: string[] = [];
    return Object.assign(new Emitter(), {
      writes,
      setEncoding: () => undefined,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
      end: () => undefined,
    });
  };
  return {
    ...actual,
    spawn: (file: string, args: string[]) => {
      harness.spawns.push({ file, args });
      return Object.assign(new Emitter(), {
        pid: 4242,
        stdin: stream(),
        stdout: stream(),
        stderr: stream(),
        kill: () => true,
      });
    },
  };
});

vi.mock("./moral-code-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./moral-code-delivery.js")>()),
  resolveCorePluginDir: () => harness.corePluginDir,
  readMaterializedMoralCode: () => "",
}));

vi.mock("./prompt-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prompt-loader.js")>()),
  loadPromptFile: () => "",
}));

import { setSystemdUnitAnswerForTest } from "./systemd-run.js";
import { ClaudeCodeWorker, type WorkerSpawnParams } from "./worker.js";

beforeEach(() => {
  setSystemdUnitAnswerForTest(true); // the systemd start, whatever machine runs the test
  harness.spawns.length = 0;
  harness.corePluginDir = "/nonexistent/tinkerclaw-core-fixture";
});

afterEach(() => {
  setSystemdUnitAnswerForTest(null);
});

async function spawnArgs(extra: Partial<WorkerSpawnParams>): Promise<string[]> {
  harness.spawns.length = 0;
  const worker = new ClaudeCodeWorker({
    sessionKey: "tinker-sp-fixture",
    cwd: os.tmpdir(),
    ...extra,
  });
  await worker.start();
  return harness.spawns[0].args;
}

const guardArgs = (args: string[]) => args.filter((a) => a.startsWith("--setenv=TC_FRACTAL_GUARD"));

describe("the worker's spawn and the Fractal guard", () => {
  it("arms the guard on a background Fractal's worker, enforcing by default", async () => {
    const args = await spawnArgs({ openclawSessionKey: "agent:main:fractal:run-1" });
    expect(args).toContain("--setenv=TC_FRACTAL_GUARD=enforce");
    expect(args.some((a) => /^--setenv=TC_FRACTAL_GUARD_SINCE=\d+$/.test(a))).toBe(true);
    expect(args).toContain("--setenv=TC_SESSION_KEY=agent:main:fractal:run-1");
  });

  it("passes watch through, and adds nothing when the guard is off", async () => {
    expect(
      guardArgs(
        await spawnArgs({ openclawSessionKey: "agent:main:fractal:run-1", fractalGuard: "watch" }),
      ),
    ).toContain("--setenv=TC_FRACTAL_GUARD=watch");
    expect(
      guardArgs(
        await spawnArgs({ openclawSessionKey: "agent:main:fractal:run-1", fractalGuard: "off" }),
      ),
    ).toEqual([]);
  });

  // FORK 2026-12-22: the hook that enforces the guard lives in the tinkerclaw-core plugin. Without it the worker got the
  // variable, a warning in the log, and every tool with no permission asked.
  it("does not start an enforced Fractal without the plugin that carries the guard", async () => {
    harness.corePluginDir = undefined;
    const fractal = { openclawSessionKey: "agent:main:fractal:run-1" };
    await expect(spawnArgs(fractal)).rejects.toThrow(/tinkerclaw-core plugin/);
    expect(harness.spawns).toEqual([]);
    // Nothing to enforce: watching, switched off, no tools at all, or a chat.
    await spawnArgs({ ...fractal, fractalGuard: "watch" });
    await spawnArgs({ ...fractal, fractalGuard: "off" });
    await spawnArgs({ ...fractal, toolsOff: true });
    await spawnArgs({ openclawSessionKey: "agent:main:main" });
  });

  it("leaves a chat worker's spawn without the guard", async () => {
    expect(guardArgs(await spawnArgs({ openclawSessionKey: "agent:main:main" }))).toEqual([]);
    expect(guardArgs(await spawnArgs({ openclawSessionKey: "agent:main:tinker:abc" }))).toEqual([]);
    expect(guardArgs(await spawnArgs({}))).toEqual([]);
  });

  // The guard is a hook of the tinkerclaw-core plugin: without the plugin the variable arms nothing.
  it("does not start an enforced Fractal worker when the plugin with the hook is missing", async () => {
    harness.corePluginDir = undefined;
    await expect(spawnArgs({ openclawSessionKey: "agent:main:fractal:run-1" })).rejects.toThrow(
      /tinkerclaw-core plugin not found.*fractalGuard/,
    );
    expect(harness.spawns).toEqual([]);
  });

  it("still starts a watched Fractal worker and a chat worker without the plugin", async () => {
    harness.corePluginDir = undefined;
    expect(
      guardArgs(
        await spawnArgs({ openclawSessionKey: "agent:main:fractal:run-1", fractalGuard: "watch" }),
      ),
    ).toContain("--setenv=TC_FRACTAL_GUARD=watch");
    expect(guardArgs(await spawnArgs({ openclawSessionKey: "agent:main:main" }))).toEqual([]);
  });
});
