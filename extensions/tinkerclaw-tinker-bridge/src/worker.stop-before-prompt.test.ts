import type { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-22. A cold worker takes seconds to start (its MCP probe, systemd, the CLI). send() heard
// the run's Stop only after that wait, and a signal that has already fired never calls a listener: the
// stopped prompt was written all the same, and Claude ran it with its tools. The subprocess is a
// stand-in (node:child_process.spawn is mocked) and the start waits on a gate the test opens.

type FakeStream = EventEmitter & { writes: string[] };
type FakeChild = EventEmitter & {
  args: string[];
  pid: number | undefined;
  stdin: FakeStream;
  stdout: FakeStream;
  stderr: FakeStream;
  signals: string[];
};

const harness = vi.hoisted(() => ({
  children: [] as FakeChild[],
  startGate: Promise.resolve(),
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
    spawn: (_file: string, args: string[]) => {
      const signals: string[] = [];
      const child: FakeChild = Object.assign(new Emitter(), {
        args,
        pid: 4242,
        stdin: stream(),
        stdout: stream(),
        stderr: stream(),
        signals,
        kill: (signal: string) => {
          signals.push(signal);
          return true;
        },
      });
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

vi.mock("./worker-mcp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./worker-mcp.js")>()),
  workerMcpForSpawn: async () => {
    await harness.startGate;
    return { ok: false, reason: "test" };
  },
}));

import { setSystemdUnitAnswerForTest } from "./systemd-run.js";
import { resolveTranscriptPath } from "./transcript-path.js";
import { SessionWorkerPool } from "./worker-pool.js";
import { ClaudeCodeWorker, type WorkerSpawnParams } from "./worker.js";

const RESULT = {
  type: "result",
  subtype: "success",
  session_id: "s",
  is_error: false,
  result: "ok",
};
const STOPPED = /exited \(code=143 signal=SIGTERM reason=\[Error: stopped by the user\]\)/;

/** Hold every start until the returned function is called. */
function holdStarts(): () => void {
  let open!: () => void;
  harness.startGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return open;
}

/** Let the worker's promise chain run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

/** The prompts written to a child, without its control requests. */
function prompts(child: FakeChild | undefined): unknown[] {
  return (child?.stdin.writes ?? [])
    .map((w) => JSON.parse(w) as { type: string; message?: { content?: unknown } })
    .filter((l) => l.type === "user")
    .map((l) => l.message?.content);
}

const emit = (child: FakeChild, line: object): void => {
  child.stdout.emit("data", `${JSON.stringify(line)}\n`);
};

const params = (over: Partial<WorkerSpawnParams> = {}): WorkerSpawnParams => ({
  sessionKey: "tinker-sp-stop",
  cwd: os.tmpdir(),
  model: "claude-sonnet-4-6",
  ...over,
});

beforeEach(() => {
  setSystemdUnitAnswerForTest(true); // the systemd start, whatever machine runs the test
  harness.children.length = 0;
  harness.startGate = Promise.resolve();
});

afterEach(() => {
  setSystemdUnitAnswerForTest(null);
});

describe("Stop before the prompt is written", () => {
  it("never writes the prompt of a turn stopped while its worker starts", async () => {
    const open = holdStarts();
    const worker = new ClaudeCodeWorker(params());
    const stop = new AbortController();
    const turn = worker.send({ userText: "delete the old build", signal: stop.signal });
    const ended = expect(turn).rejects.toThrow(STOPPED);
    await settle();
    stop.abort(new Error("stopped by the user"));
    open();
    await settle();

    expect(harness.children).toHaveLength(1); // the start was not cut
    expect(prompts(harness.children[0])).toEqual([]);
    await ended;
  });

  it("ends the turn at once, and keeps the worker for the next prompt", async () => {
    const open = holdStarts();
    const worker = new ClaudeCodeWorker(params());
    const stop = new AbortController();
    let endedWith: unknown;
    worker
      .send({ userText: "first", signal: stop.signal })
      .catch((err: unknown) => (endedWith = err));
    await settle();
    stop.abort(new Error("stopped by the user"));
    await settle();
    expect(String(endedWith)).toMatch(STOPPED); // the start is still waiting

    const next = worker.send({ userText: "second" });
    open();
    await settle();
    expect(harness.children).toHaveLength(1);
    expect(harness.children[0].signals).toEqual([]);
    expect(prompts(harness.children[0])).toEqual(["second"]);
    emit(harness.children[0], RESULT);
    await expect(next).resolves.toMatchObject({ result: "ok" });
  });

  it("starts nothing for a turn that was stopped before it reached the worker", async () => {
    const worker = new ClaudeCodeWorker(params());
    const turn = worker.send({
      userText: "never",
      signal: AbortSignal.abort(new Error("stopped by the user")),
    });
    const ended = expect(turn).rejects.toThrow(STOPPED);
    await settle();
    expect(harness.children).toHaveLength(0);
    await ended;
  });

  it("never writes the prompt of a turn stopped while its effort is applied", async () => {
    const worker = new ClaudeCodeWorker(params({ model: "claude-opus-5-5" }));
    const stop = new AbortController();
    const turn = worker.send({ userText: "go", thinkLevel: "high", signal: stop.signal });
    const ended = expect(turn).rejects.toThrow(/reason=\[Error: stopped by the user\]/);
    await settle();
    const child = harness.children[0];
    const request = JSON.parse(child.stdin.writes[0]) as { type: string; request_id: string };
    expect(request.type).toBe("control_request");

    stop.abort(new Error("stopped by the user"));
    emit(child, {
      type: "control_response",
      response: { subtype: "success", request_id: request.request_id, response: {} },
    });
    await settle();
    expect(prompts(child)).toEqual([]);
    // systemd knows no such unit, and says so before the child gets the signal itself.
    await vi.waitFor(() => expect(child.signals).toEqual(["SIGTERM"]), { timeout: 10_000 });
    child.emit("exit", null, "SIGTERM");
    await ended;
  });

  // The pool took a worker that is still starting for a dead one: a prompt sent right after a Stop got a
  // second process on the same conversation, and the first came up with nobody holding it.
  it("gives the next prompt the worker that is still starting, not a second process", async () => {
    const open = holdStarts();
    const pool = new SessionWorkerPool({ sweepIntervalMs: 0, freeMemBytes: () => 2 ** 40 });
    try {
      const stop = new AbortController();
      const first = pool.getOrCreate(params());
      const turn = first.send({ userText: "first", signal: stop.signal });
      const ended = expect(turn).rejects.toThrow(STOPPED);
      await settle();
      stop.abort(new Error("stopped by the user"));
      const second = pool.getOrCreate(params());
      const next = second.send({ userText: "second" });
      open();
      await settle();

      expect(harness.children).toHaveLength(1);
      expect(prompts(harness.children[0])).toEqual(["second"]);
      expect(second).toBe(first);
      emit(harness.children[0], RESULT);
      await expect(next).resolves.toMatchObject({ result: "ok" });
      await ended;
    } finally {
      open();
      pool.killAll();
    }
  });
});

// FORK 2026-12-22: a prompt can wait behind the turn before it, and that turn can end with the process. A second process
// knew only the session the worker was made with: none for a new chat, the parent's for a copy.
describe("a prompt whose process ended before it was written", () => {
  const PARENT = "9a3e0000-0000-4000-8000-000000000001";
  const OWN = "9a3e0000-0000-4000-8000-000000000002";
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "tc-next-process-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(home, "session-map.json"));
    for (const id of [PARENT, OWN]) {
      const transcript = resolveTranscriptPath(home, id);
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, "{}\n");
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ["a new chat", {}, []],
    [
      "a copy of another session",
      { resumeSessionId: PARENT, forkSession: true },
      ["--resume", PARENT, "--fork-session"],
    ],
  ])("goes to a process on the same conversation: %s", async (_what, over, resumedWith) => {
    const resumed = ({ args }: FakeChild) =>
      args.filter(
        (a, i) => a === "--resume" || args[i - 1] === "--resume" || a === "--fork-session",
      );
    const worker = new ClaudeCodeWorker(params({ cwd: home, ...over }));
    const first = worker.send({ userText: "first" });
    const ended = expect(first).rejects.toThrow(/exited/);
    await settle();
    const second = worker.send({ userText: "second" });
    expect(resumed(harness.children[0])).toEqual(resumedWith);
    emit(harness.children[0], { type: "system", subtype: "init", session_id: OWN });
    harness.children[0].emit("exit", 1, null);
    await ended;
    await settle();

    expect(harness.children).toHaveLength(2);
    expect(resumed(harness.children[1])).toEqual(["--resume", OWN]);
    expect(prompts(harness.children[1])).toEqual(["second"]);
    emit(harness.children[1], RESULT);
    await expect(second).resolves.toMatchObject({ result: "ok" });
  });
});
