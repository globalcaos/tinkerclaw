import type { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-22 (bug ids start-without-a-record, adopted-starts-bare). On the file transport a worker outlives its gateway,
// so the next one must find it from its first moment on, and must be able to go on when its process ends. The real pool,
// worker and adoption; systemd-run is a stand-in that returns when the test says so.

type Start = EventEmitter & { args: string[] };
const harness = vi.hoisted(() => ({ starts: [] as Start[], returns: true }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: Emitter } = await import("node:events");
  return {
    ...actual,
    spawn: (_file: string, args: string[]) => {
      const stderr = Object.assign(new Emitter(), { setEncoding: () => undefined });
      const start: Start = Object.assign(new Emitter(), { args, stderr });
      harness.starts.push(start);
      if (harness.returns) {
        setImmediate(() => start.emit("exit", 0));
      }
      return start;
    },
  };
});

vi.mock("./moral-code-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./moral-code-delivery.js")>()),
  resolveCorePluginDir: () => "/nonexistent/tinkerclaw-core-fixture",
  readMaterializedMoralCode: () => "",
}));

vi.mock("./prompt-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prompt-loader.js")>()),
  loadPromptFile: () => "",
}));

import { adoptLeftoverWorkers } from "./restart-reattach.js";
import { setSystemdUnitAnswerForTest } from "./systemd-run.js";
import { resolveTranscriptPath } from "./transcript-path.js";
import { SessionWorkerPool } from "./worker-pool.js";
import {
  ownedUnits,
  setBridgeTransport,
  type UnitCommand,
  workerDirFor,
  workersRoot,
} from "./worker-transport.js";
import type { WorkerSpawnParams } from "./worker.js";

const KEY = "tinker-sp-start";
const systemctl: UnitCommand = async (args) => ({
  ok: true,
  stdout: args[0] === "show" ? "ActiveState=active\nFreezerState=running\n" : "",
});

let dir: string;
const pools: SessionWorkerPool[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-file-start-"));
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SEATS", path.join(dir, "claude-seats.json"));
  vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(dir, "session-map.json"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
  vi.stubEnv("HOME", dir);
  vi.stubEnv("XDG_RUNTIME_DIR", dir);
  setSystemdUnitAnswerForTest(true);
  setBridgeTransport("file");
  harness.starts.length = 0;
  harness.returns = true;
  // The conversation that the chat's workers go on with.
  const transcript = resolveTranscriptPath(dir, "cli-1");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "{}\n");
});

afterEach(() => {
  for (const pool of pools.splice(0)) {
    pool.killAll(); // lets go of its workers
  }
  ownedUnits().clear();
  setSystemdUnitAnswerForTest(null);
  setBridgeTransport("pipe");
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A gateway starts; the one before it is gone, whatever it was at. */
function gateway(): SessionWorkerPool {
  ownedUnits().clear();
  const pool = new SessionWorkerPool({ sweepIntervalMs: 0 });
  pools.push(pool);
  return pool;
}

const chat = (over: Partial<WorkerSpawnParams> = {}): WorkerSpawnParams => ({
  sessionKey: KEY,
  cwd: dir,
  openclawSessionKey: "agent:main:tinker:x",
  openclawSessionId: "oc-1",
  resumeSessionId: "cli-1",
  ...over,
});

const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

/** A gateway has started the chat's worker and is gone. In this one process it would still take the files away at the worker's end. */
async function leaveWorker(params: WorkerSpawnParams): Promise<void> {
  const pool = gateway();
  await pool.getOrCreate(params).start();
  pool.killAll(); // lets go of it; the worker stays
}

/** The worker's process ends, and it is asked for the next one, as with a prompt that waits behind the end. */
async function nextProcess(pool: SessionWorkerPool): Promise<string[]> {
  const worker = pool.get(KEY);
  fs.writeFileSync(path.join(workerDirFor(fs.readdirSync(workersRoot())[0]), "exit"), "143");
  await vi.waitFor(() => expect(worker?.isAlive()).toBe(false));
  await worker?.start();
  return harness.starts.at(-1)?.args ?? [];
}

describe("a worker whose gateway goes while systemd-run starts it", () => {
  it("is found by the next gateway", async () => {
    harness.returns = false;
    const lost = gateway().getOrCreate(chat()).start();
    await vi.waitFor(() => expect(harness.starts).toHaveLength(1));

    const next = gateway();
    const report = await adoptLeftoverWorkers(next, { run: systemctl });
    expect(report).toEqual({ adopted: 1, pendingTurns: 0, removed: 0 });
    expect(next.get(KEY)?.isAlive()).toBe(true);

    harness.starts[0].emit("exit", 0); // in this process the old start still waits for it
    await lost.catch(() => undefined);
  });

  it("CONTROL: one that systemd-run could not start leaves nothing", async () => {
    harness.returns = false;
    const refused = gateway().getOrCreate(chat()).start();
    await vi.waitFor(() => expect(harness.starts).toHaveLength(1));
    harness.starts[0].emit("exit", 1);
    await expect(refused).rejects.toThrow("systemd-run exited 1");
    expect(fs.readdirSync(workersRoot())).toEqual([]);
    expect(ownedUnits().size).toBe(0);
  });
});

describe("the next process of a worker the last gateway left", () => {
  it("goes on with the conversation, also when claude had not said its first word", async () => {
    await leaveWorker(chat());
    const next = gateway();
    await adoptLeftoverWorkers(next, { run: systemctl });
    expect(valueOf(await nextProcess(next), "--resume")).toBe("cli-1");
  });

  it("has the settings of the run it serves", async () => {
    const settings = {
      binary: "/opt/other/claude",
      systemPromptAppend: "House rules.",
      disallowedTools: ["SomeTool"],
    };
    await leaveWorker(chat(settings));
    const next = gateway();
    await adoptLeftoverWorkers(next, { run: systemctl });
    next.getOrCreate(chat(settings));

    const args = await nextProcess(next);
    expect(args).toContain("/opt/other/claude");
    expect(valueOf(args, "--disallowedTools")).toBe("SomeTool");
    const rules = fs.readFileSync(valueOf(args, "--append-system-prompt-file"), "utf8");
    expect(rules).toContain("House rules.");
  });
});
