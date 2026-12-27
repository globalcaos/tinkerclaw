import { spawnSync } from "node:child_process";
import type { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildErrorEnvelope } from "openclaw/plugin-sdk/fork-error-envelope";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-02 — TINKER_UI_DESIGN_BIBLE/bug-log.md `bridge-no-systemd`: a machine with no
// systemd-run (a container) starts claude as a direct child, with the command and the environment
// the systemd unit would have given it. The subprocess is a stand-in and the prompt loaders are
// stubbed, as in worker.lifecycle-events.test.ts; `systemd-run` is never looked for (the seam).
//
// CONTROL. Before this change every start below spawned `systemd-run`, whatever the machine had.

type SpawnOptions = { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: unknown };
type FakeStream = EventEmitter & { writes: string[] };
type FakeChild = EventEmitter & { stdout: FakeStream; stdin: FakeStream; kills: string[] };

const harness = vi.hoisted(() => ({
  noteWorkerSpawn: vi.fn(),
  noteWorkerExit: vi.fn(),
  warnings: [] as string[],
  infos: [] as string[],
  spawns: [] as Array<{ file: string; args: string[]; options: SpawnOptions }>,
  children: [] as FakeChild[],
  execFiles: [] as string[],
}));

vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>()),
  createSubsystemLogger: () => ({
    info: (m: string) => harness.infos.push(m),
    warn: (m: string) => harness.warnings.push(m),
    error: () => undefined,
  }),
}));

vi.mock("openclaw/plugin-sdk/fork-telemetry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/fork-telemetry")>()),
  noteWorkerSpawn: (...args: unknown[]) => harness.noteWorkerSpawn(...args),
  noteWorkerExit: (...args: unknown[]) => harness.noteWorkerExit(...args),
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
    execFile: (file: string, args: string[]) => {
      harness.execFiles.push([file, ...args].join(" "));
    },
    spawn: (file: string, args: string[], options: SpawnOptions) => {
      const kills: string[] = [];
      const child = Object.assign(new Emitter(), {
        pid: 4242,
        stdin: stream(),
        stdout: stream(),
        stderr: stream(),
        kills,
        kill: (signal: string) => {
          kills.push(signal);
          return true;
        },
      });
      harness.spawns.push({ file, args, options });
      harness.children.push(child);
      return child;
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

import { armAdoptionScan, ensureAdoptionScan } from "./restart-reattach.js";
import { setSystemdUnitAnswerForTest } from "./systemd-run.js";
import { SessionWorkerPool } from "./worker-pool.js";
import { setBridgeTransport, workersRoot } from "./worker-transport.js";
import { workerUnitBaseArgs } from "./worker-unit-args.js";
import { ClaudeCodeWorker } from "./worker.js";

const NUL = String.fromCharCode(0);
let runtimeDir: string;

beforeEach(() => {
  runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-no-systemd-"));
  vi.stubEnv("XDG_RUNTIME_DIR", runtimeDir);
  vi.stubEnv("ANTHROPIC_API_KEY", "fixture-key-that-must-not-cross");
  harness.noteWorkerSpawn.mockClear();
  harness.noteWorkerExit.mockClear();
  for (const list of [
    harness.warnings,
    harness.infos,
    harness.spawns,
    harness.children,
    harness.execFiles,
  ]) {
    list.length = 0;
  }
});

afterEach(() => {
  setSystemdUnitAnswerForTest(null);
  setBridgeTransport("pipe");
  vi.unstubAllEnvs();
  fs.rmSync(runtimeDir, { recursive: true, force: true });
});

function makeWorker(
  params: Partial<ConstructorParameters<typeof ClaudeCodeWorker>[0]> = {},
): ClaudeCodeWorker {
  return new ClaudeCodeWorker({
    sessionKey: "tinker-sp-fixture",
    openclawSessionKey: "agent:main:main",
    cwd: os.tmpdir(),
    ...params,
  });
}

/** The environment a unit gets, read back from its `--setenv=K=V` flags. */
function unitEnv(args: string[]): Record<string, string> {
  const prefix = "--setenv=";
  return Object.fromEntries(
    args
      .filter((a) => a.startsWith(prefix))
      .map((a) => {
        const pair = a.slice(prefix.length);
        const at = pair.indexOf("=");
        return [pair.slice(0, at), pair.slice(at + 1)];
      }),
  );
}

async function startBoth(params: Parameters<typeof makeWorker>[0] = {}) {
  setSystemdUnitAnswerForTest(true);
  await makeWorker(params).start();
  setSystemdUnitAnswerForTest(false);
  await makeWorker(params).start();
  const [unit, direct] = harness.spawns;
  return { unit, direct };
}

describe("a worker start on a machine with systemd", () => {
  it("is the systemd-run command it always was, on the minimal environment", async () => {
    const { unit, direct } = await startBoth();
    const unitId = (harness.noteWorkerSpawn.mock.calls[0] as [{ workerId: string }])[0].workerId;
    expect(unit.file).toBe("systemd-run");
    expect(unit.args).toEqual([
      ...workerUnitBaseArgs({ unitId, workerDir: null, background: false }),
      ...unit.args.filter((a) => a.startsWith("--setenv=")),
      "claude",
      ...direct.args,
    ]);
    expect(Object.keys(unit.options.env ?? {})).toEqual([
      "PATH",
      "HOME",
      "DBUS_SESSION_BUS_ADDRESS",
      "XDG_RUNTIME_DIR",
    ]);
    expect(harness.noteWorkerSpawn.mock.calls[0]).toStrictEqual([
      { workerType: "tinker_bridge", workerId: unitId, resumed: false },
    ]);
  });
});

// FORK 2026-12-22: everybody on the machine can read a command line (`ps`), and systemd-run stays there with its own for
// the whole life of a worker on pipes.
describe("the credentials of a worker on pipes", () => {
  beforeEach(() => {
    setSystemdUnitAnswerForTest(true);
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "gateway-token-fixture");
  });

  it("reach claude by file: the command line names none of them, and the files are gone", async () => {
    const cli = path.join(runtimeDir, "claude");
    const print = 'printf "%s|%s|%s" "$OPENCLAW_GATEWAY_TOKEN" "$TC_SESSION_KEY" "$1"';
    fs.writeFileSync(cli, `#!/bin/sh\n${print}\n`, { mode: 0o755 });
    await makeWorker({ binary: cli }).start();
    const { args } = harness.spawns[0];
    expect(args.join("\n")).not.toContain("gateway-token-fixture");

    // The unit's own part, as systemd runs it: it reads `$$` as `$`.
    const command = args
      .slice(args.findLastIndex((a) => a.startsWith("--setenv=")) + 1)
      .map((a) => a.replaceAll("$$", () => "$"));
    const run = spawnSync(command[0], command.slice(1), { env: unitEnv(args), encoding: "utf8" });
    expect(run).toMatchObject({
      status: 0,
      stdout: "gateway-token-fixture|agent:main:main|--input-format",
      stderr: "",
    });
    expect(fs.readdirSync(workersRoot())).toEqual([]);
  });

  it.each([
    ["ended before its shell ran", "exit", 1],
    ["could not be started", "error", new Error("spawn systemd-run EACCES")],
  ])("do not stay on disk when the unit %s", async (_why, event, value) => {
    await makeWorker().start();
    const [dir] = fs.readdirSync(workersRoot());
    const file = path.join(workersRoot(), dir, "secret.OPENCLAW_GATEWAY_TOKEN");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    harness.children[0].emit(event, value, null);
    expect(fs.readdirSync(workersRoot())).toEqual([]);
  });

  // FORK 2026-12-24 (gap 1 of the bridge-check-1222 review): a refused folder used to send them back to `--setenv`,
  // where every user of the machine could read them for the worker's whole life.
  it.each([
    [
      "the workers' folder was made by somebody else, who can write to it",
      () => {
        fs.chmodSync(runtimeDir, 0o777); // as /tmp is
        fs.mkdirSync(workersRoot());
        fs.chmodSync(workersRoot(), 0o777);
      },
    ],
    [
      "there is no XDG_RUNTIME_DIR, and the folder in the shared temporary folder is somebody else's link",
      () => {
        vi.stubEnv("XDG_RUNTIME_DIR", "");
        vi.stubEnv("TMPDIR", runtimeDir);
        fs.chmodSync(runtimeDir, 0o1777); // as /tmp is
        fs.mkdirSync(path.join(runtimeDir, "elsewhere"));
        fs.symlinkSync(path.join(runtimeDir, "elsewhere"), workersRoot());
      },
    ],
  ])("go by a fresh private folder when %s", async (_why, arrange) => {
    arrange();
    await makeWorker().start();
    const { args } = harness.spawns[0];
    expect(args.join("\n")).not.toContain("gateway-token-fixture");
    const dir = args[args.indexOf("tc-worker") + 1];
    expect(path.basename(dir)).toMatch(/^tinkerclaw-secrets-/);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(path.join(dir, "secret.OPENCLAW_GATEWAY_TOKEN"), "utf8")).toBe(
      "gateway-token-fixture",
    );
    expect(harness.warnings.join("\n")).toMatch(
      /OPENCLAW_GATEWAY_TOKEN go by a fresh private folder/,
    );
    harness.children[0].emit("exit", 0, null);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("stop the start when one cannot go by file, and leave no folder behind", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "gateway-token-fixture\n"); // the unit's shell would cut the newline
    await expect(makeWorker().start()).rejects.toThrow(/OPENCLAW_GATEWAY_TOKEN.*not started/);
    expect(harness.spawns).toEqual([]);
    expect(fs.readdirSync(workersRoot())).toEqual([]);
  });
});

describe("a worker start on a machine without systemd", () => {
  it("runs claude itself, with the arguments and the environment the unit would have had", async () => {
    const { unit, direct } = await startBoth();
    expect(direct.file).toBe("claude");
    expect(direct.args[0]).toBe("--input-format");
    expect(direct.options.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(direct.options.cwd).toBe(os.tmpdir());
    expect(direct.options.env).toEqual(unitEnv(unit.args));
    expect(direct.options.env?.TC_SESSION_KEY).toBe("agent:main:main");
    expect(direct.options.env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("stays on pipes when the file transport is configured: no worker dir, nothing to adopt", async () => {
    setBridgeTransport("file");
    setSystemdUnitAnswerForTest(false);
    const worker = makeWorker();
    await worker.start();
    expect(harness.spawns[0].file).toBe("claude");
    expect(worker.isFileTransport()).toBe(false);
    expect(fs.readdirSync(runtimeDir)).toEqual([]);
  });

  it("drops NUL bytes from the arguments and from the environment values", async () => {
    setSystemdUnitAnswerForTest(false);
    await makeWorker({
      openclawSessionKey: `agent:main${NUL}:main`,
      model: `claude-haiku-5-5${NUL}`,
    }).start();
    const { args, options } = harness.spawns[0];
    expect(args).toContain("claude-haiku-5-5");
    expect(options.env?.TC_SESSION_KEY).toBe("agent:main:main");
    expect(harness.warnings.some((w) => w.startsWith("stripped 2 NUL byte(s)"))).toBe(true);
  });

  it("warns once, in words, what the install does without", async () => {
    setSystemdUnitAnswerForTest(false);
    await makeWorker().start();
    await makeWorker().start();
    const said = harness.warnings.filter((w) => w.includes("systemd-run is not on PATH"));
    expect(said).toHaveLength(1);
    for (const missing of [
      "memory limit",
      "OOM score",
      "CPU weight",
      "survives a gateway restart",
    ]) {
      expect(said[0]).toContain(missing);
    }
    expect(harness.infos.some((m) => m.startsWith("spawning claude (direct child"))).toBe(true);
  });

  it("kills the child itself, and no path asks systemd about a unit that does not exist", async () => {
    setSystemdUnitAnswerForTest(false);
    const worker = makeWorker();
    await worker.start();
    expect(await worker.holdAtBoundary(0)).toBe("idle");
    expect(await worker.releaseHold()).toBe(true);
    expect(worker.isHeld()).toBe(false);
    worker.detach(); // the gateway goes: a worker that cannot outlive it is stopped
    expect(harness.children[0].kills).toEqual(["SIGTERM"]);
    worker.kill("SIGKILL", "fixture");
    expect(harness.children[0].kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(harness.execFiles).toEqual([]);
  });

  it("answers a turn over the pipes, and a restart drain calls it a pipe turn", async () => {
    setSystemdUnitAnswerForTest(false);
    const worker = makeWorker();
    const turn = worker.send({ userText: "hello" });
    await vi.waitFor(() => expect(harness.children[0]?.stdin.writes).toHaveLength(1));
    expect(await worker.holdAtBoundary(0)).toBe("pipe");
    const result = { type: "result", subtype: "success", is_error: false, result: "ok" };
    harness.children[0].stdout.emit("data", `${JSON.stringify(result)}\n`);
    expect((await turn).result).toBe("ok");
    harness.children[0].emit("exit", 0, null);
    expect(worker.isAlive()).toBe(false);
    expect(harness.execFiles).toEqual([]);
  });

  // bug id pipe-turn-cut-at-the-signal
  it("names the gateway's stop as what cut the turn, so that its card says the chat goes on", async () => {
    setSystemdUnitAnswerForTest(false);
    const pool = new SessionWorkerPool({
      sweepIntervalMs: 0,
      freeMemBytes: () => 64 * 2 ** 30,
      chooseSeat: () => "primary",
      liveLogin: () => undefined,
    });
    const worker = pool.getOrCreate({ sessionKey: "tinker-sp-fixture", cwd: os.tmpdir() });
    const headline = worker
      .send({ userText: "hello" })
      .catch((err: unknown) => buildErrorEnvelope({ raw: String(err) }).headline);
    await vi.waitFor(() => expect(harness.children[0]?.stdin.writes).toHaveLength(1));
    pool.killAll({ keepFileWorkers: true }); // as at SIGTERM
    harness.children[0].emit("exit", null, "SIGTERM");
    expect(await headline).toBe("Gateway restarted");
  });

  it("tells the worker-resources owner that no unit stands behind the id", async () => {
    setSystemdUnitAnswerForTest(false);
    await makeWorker().start();
    expect(harness.noteWorkerSpawn).toHaveBeenCalledWith({
      workerType: "tinker_bridge",
      workerId: expect.stringMatching(/^tinkerclaw-worker-\d+-[0-9a-z]+-[0-9a-z]+$/),
      resumed: false,
      hasUnit: false,
    });
  });

  it("adopts nothing at boot: the scan does not even open the pool", async () => {
    setSystemdUnitAnswerForTest(false);
    let opened = 0;
    armAdoptionScan(() => {
      opened += 1;
      return new SessionWorkerPool();
    });
    expect(await ensureAdoptionScan()).toEqual({ adopted: 0, pendingTurns: 0, removed: 0 });
    expect(opened).toBe(0);
    expect(harness.execFiles).toEqual([]);
  });
});
