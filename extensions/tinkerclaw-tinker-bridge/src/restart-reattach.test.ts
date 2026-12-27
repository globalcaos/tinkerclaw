import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The lines this module logs, to read the `source=` of a decision back.
const logged = vi.hoisted(() => [] as string[]);
vi.mock("openclaw/plugin-sdk/runtime-env", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/runtime-env")>(
    "openclaw/plugin-sdk/runtime-env",
  );
  return {
    ...actual,
    createSubsystemLogger: () => ({
      info: (line: string) => logged.push(line),
      warn: (line: string) => logged.push(line),
      error: () => {},
      debug: () => {},
    }),
  };
});
import { createEvictSeam } from "./evict-seam.js";
import { registerInflightWorker, unregisterInflightWorker } from "./inflight-worker-registry.js";
import {
  __resetAdoptionScanForTest,
  ADOPTION_MAX_RESCANS,
  ADOPTION_RESCAN_MS,
  adoptLeftoverWorkers,
  armAdoptionScan,
  createBridgeDrainParticipant,
  ensureAdoptionScan,
  markReattachClaimed,
  registerBridgeDrainParticipant,
  resumedTurnFields,
  UNCLAIMED_TURN_WARN_MS,
} from "./restart-reattach.js";
import { createRewindSeam } from "./rewind-seam.js";
import { clearSessionMap, setResumeSessionId } from "./session-map.js";
import { createClaudeCodeStreamFn } from "./stream.js";
import { setSystemdUnitAnswerForTest } from "./systemd-run.js";
import {
  parseUnpromptedWakeMarker,
  setUnpromptedWakeSender,
  type UnpromptedWakeRequest,
} from "./unprompted-turn.js";
import { getPool, SessionWorkerPool } from "./worker-pool.js";
import {
  FileChannel,
  prepareWorkerDir,
  readWorkerMeta,
  type UnitCommand,
  type WorkerMeta,
  workersRoot,
  writeWorkerMeta,
} from "./worker-transport.js";
import type { ClaudeCodeWorker, WorkerEvent, WorkerTurnMetaWithRun } from "./worker.js";

async function waitFor(check: () => boolean, ms = 4000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) {
      throw new Error("condition not met in time");
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

type Reattach = {
  pending: Map<string, { unit: string; state: string }>;
  ready?: Promise<void>;
  endedSubagentTurns?: Set<string>;
  stop?: (openclawSessionKey: string) => void;
};
function reattachRegistry(): Reattach {
  return (globalThis as Record<symbol, Reattach>)[Symbol.for("openclaw.bridgeReattach")];
}

/** The look for workers on pipes whose gateway is gone, with which each scan begins: there are none. */
const NO_ORPHANS = { ok: true, stdout: "" };

/** A fake `systemctl --user`: unit states by name, every other call recorded. */
function fakeSystemctl(states: Record<string, { active: boolean; frozen?: boolean }>) {
  const calls: string[][] = [];
  const run: UnitCommand = async (args) => {
    if (args[0] === "list-units") {
      return NO_ORPHANS;
    }
    calls.push(args);
    if (args[0] === "show") {
      const s = states[args[args.length - 1]] ?? { active: false };
      return {
        ok: true,
        stdout: `ActiveState=${s.active ? "active" : "inactive"}\nFreezerState=${s.frozen ? "frozen" : "running"}\n`,
      };
    }
    return { ok: true, stdout: "" };
  };
  return { calls, run };
}

const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const MESSAGE_START = line({
  type: "stream_event",
  event: { type: "message_start", message: { id: "m1" } },
});
const MESSAGE_STOP_TOOL = line({
  type: "stream_event",
  event: { type: "message_delta", delta: { stop_reason: "tool_use" } },
});
const RESULT = line({ type: "result", subtype: "success", is_error: false, result: "done" });

function meta(unit: string, over: Partial<WorkerMeta> = {}): WorkerMeta {
  return {
    version: 1,
    unit,
    sessionKey: `tinker-sp-${unit.slice(-2)}`,
    openclawSessionKey: `agent:main:tinker:${unit.slice(-2)}`,
    cwd: "/",
    createdAt: 1,
    turn: null,
    ...over,
  };
}

type CliLine = { type: string; request_id?: string; request?: unknown };
/** The CLI's end of a worker's FIFO: the lines it was given, and its yes to the control requests among them. */
function fakeCli(dir: string) {
  const fd = fs.openSync(path.join(dir, "in"), fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
  let text = "";
  let answered = 0;
  const lines = (): CliLine[] => {
    try {
      const b = Buffer.alloc(65_536);
      for (;;) {
        text += b.subarray(0, fs.readSync(fd, b)).toString();
      }
    } catch {
      // EAGAIN: all of it read for now
    }
    return text
      .split("\n")
      .slice(0, -1)
      .map((l) => JSON.parse(l) as CliLine);
  };
  return {
    lines,
    answerControls: () => {
      const asked = lines().filter((l) => l.type === "control_request");
      for (const { request_id } of asked.slice(answered)) {
        const response = { subtype: "success", request_id };
        fs.appendFileSync(path.join(dir, "out"), line({ type: "control_response", response }));
      }
      answered = asked.length;
    },
    close: () => fs.closeSync(fd),
  };
}

function leftover(unit: string, over: Partial<WorkerMeta> = {}, out = ""): string {
  const dir = prepareWorkerDir(unit);
  writeWorkerMeta(dir, meta(unit, over));
  if (out) {
    fs.appendFileSync(path.join(dir, "out"), out);
  }
  return dir;
}

/**
 * systemd that lost track of a unit's freezer (2026-10-18, bug-log `freeze-stuck-freezing`): every
 * unit reads `FreezerState=freezing`, freeze and thaw are refused, and `ControlGroup` is
 * `controlGroup` (none: a host where there is no cgroup file to fall back on).
 */
function systemdLostTrack(controlGroup: string | null) {
  const calls: string[][] = [];
  const run: UnitCommand = async (args) => {
    if (args[0] === "list-units") {
      return NO_ORPHANS;
    }
    calls.push(args);
    if (args[0] === "show") {
      if (args.includes("--value")) {
        return { ok: true, stdout: `${controlGroup ?? ""}\n` };
      }
      const cg = controlGroup ? `ControlGroup=${controlGroup}\n` : "";
      return { ok: true, stdout: `ActiveState=active\nFreezerState=freezing\n${cg}` };
    }
    return { ok: args[0] !== "freeze" && args[0] !== "thaw", stdout: "" };
  };
  return { calls, run };
}

let runtimeDir: string;
let previousRuntime: string | undefined;
let cgroupDir: string;
let previousCgroupRoot: string | undefined;
let pool: SessionWorkerPool;

beforeEach(() => {
  setSystemdUnitAnswerForTest(true); // the systemd start, whatever machine runs the test
  runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-reattach-"));
  previousRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = runtimeDir;
  // Never the host's /sys/fs/cgroup: a test that wrote a real cgroup.freeze would freeze a real unit.
  cgroupDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-reattach-cgroup-"));
  previousCgroupRoot = process.env.TINKERCLAW_CGROUP_ROOT;
  process.env.TINKERCLAW_CGROUP_ROOT = cgroupDir;
  reattachRegistry()?.pending.clear();
  reattachRegistry()?.endedSubagentTurns?.clear();
  logged.length = 0;
  pool = new SessionWorkerPool();
});

afterEach(() => {
  setSystemdUnitAnswerForTest(null);
  pool.killAll(); // detaches the adopted units (file transport): nothing is killed
  if (previousRuntime === undefined) {
    delete process.env.XDG_RUNTIME_DIR;
  } else {
    process.env.XDG_RUNTIME_DIR = previousRuntime;
  }
  if (previousCgroupRoot === undefined) {
    delete process.env.TINKERCLAW_CGROUP_ROOT;
  } else {
    process.env.TINKERCLAW_CGROUP_ROOT = previousCgroupRoot;
  }
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.rmSync(cgroupDir, { recursive: true, force: true });
});

describe("cc-bridge restart reattach", () => {
  // FORK 2026-12-22: a `meta.json` names the unit the scan thaws, stops or kills. In a folder others can write to, anybody
  // could name any service of this user.
  it("believes nothing it finds in a workers' folder that others can write to", async () => {
    leftover("ssh-agent.service");
    fs.chmodSync(runtimeDir, 0o777); // as /tmp is
    fs.chmodSync(workersRoot(), 0o777);
    const sys = fakeSystemctl({ "ssh-agent.service": { active: true, frozen: true } });
    await expect(adoptLeftoverWorkers(pool, { run: sys.run })).rejects.toThrow(workersRoot());
    expect(sys.calls).toEqual([]);
  });

  it("adopts live workers, lists a turn in flight for recovery, and clears the dead", async () => {
    leftover("tinkerclaw-worker-aa");
    leftover("tinkerclaw-worker-bb", { turn: { startOffset: 0, startedAt: 1 } });
    const dead = leftover("tinkerclaw-worker-cc");
    const { run } = fakeSystemctl({
      "tinkerclaw-worker-aa": { active: true },
      "tinkerclaw-worker-bb": { active: true, frozen: true },
    });

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(report).toEqual({ adopted: 2, pendingTurns: 1, removed: 1 });
    expect(fs.existsSync(dead)).toBe(false);
    expect(pool.get("tinker-sp-aa")?.hasPendingTurn()).toBe(false);
    expect(pool.get("tinker-sp-bb")?.hasPendingTurn()).toBe(true);
    expect(pool.get("tinker-sp-bb")?.isBusy()).toBe(true); // never evicted while it waits
    expect(reattachRegistry().pending.get("agent:main:tinker:bb")).toEqual({
      unit: "tinkerclaw-worker-bb",
      state: "pending",
    });
    markReattachClaimed("agent:main:tinker:bb");
    expect(reattachRegistry().pending.get("agent:main:tinker:bb")?.state).toBe("claimed");
  });

  // FORK 2026-12-22 (bug id held-turn-on-another-model): a chat on Auto names no model, and the run started on the default one.
  it("says on which model a turn in flight runs, for the run that goes on with it", async () => {
    const turn = { startOffset: 0, startedAt: 1 };
    leftover("tinkerclaw-worker-bb", { turn, model: "claude-opus-5-5" });
    const { run } = fakeSystemctl({ "tinkerclaw-worker-bb": { active: true, frozen: true } });
    await adoptLeftoverWorkers(pool, { run });
    expect(reattachRegistry().pending.get("agent:main:tinker:bb")).toEqual({
      unit: "tinkerclaw-worker-bb",
      state: "pending",
      runsOn: { provider: "claude-code", model: "claude-opus-5-5" },
    });
  });

  it("replays a frozen turn from its start, thaws it, and settles on its result", async () => {
    leftover(
      "tinkerclaw-worker-dd",
      { turn: { startOffset: 0, startedAt: 1 }, frozenAt: 5 },
      MESSAGE_START + MESSAGE_STOP_TOOL,
    );
    const { calls, run } = fakeSystemctl({
      "tinkerclaw-worker-dd": { active: true, frozen: true },
    });
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-dd") as ClaudeCodeWorker;

    const seen: string[] = [];
    worker.on("stream_line", (e: WorkerEvent) => {
      if (e.type === "stream_line") {
        const l = e.line as { type: string; event?: { type: string } };
        seen.push(l.event?.type ?? l.type);
      }
    });
    const result = worker.resumeTurn();
    // the unit goes on after the thaw: its next output arrives as it would have
    fs.appendFileSync(
      path.join(runtimeDir, "tinkerclaw-workers", "tinkerclaw-worker-dd", "out"),
      RESULT,
    );
    await expect(result).resolves.toMatchObject({ type: "result", result: "done" });
    expect(seen).toEqual(["message_start", "message_delta", "result"]);
    expect(calls.some((c) => c[0] === "thaw" && c[1] === "tinkerclaw-worker-dd")).toBe(true);
    expect(worker.hasPendingTurn()).toBe(false);
  });

  // Live 2026-10-18 22:11:59, the humor/pitch tab: adopted `frozen=true`, `resuming … from byte 665`,
  // then `claude silent … lines=0` until `LLM idle timeout (600s)`. systemd had refused the thaw.
  it("thaws through its cgroup a turn systemd lost track of (left at freezing, thaw refused), and settles it", async () => {
    const unit = "tinkerclaw-worker-pp";
    const dir = leftover(
      unit,
      { turn: { startOffset: 0, startedAt: 1 } },
      MESSAGE_START + MESSAGE_STOP_TOOL,
    );
    const cg = `/user.slice/app.slice/${unit}.service`;
    const freezeFile = path.join(cgroupDir, cg, "cgroup.freeze");
    fs.mkdirSync(path.dirname(freezeFile), { recursive: true });
    fs.writeFileSync(freezeFile, "1");
    const { run } = systemdLostTrack(cg);
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-pp") as ClaudeCodeWorker;
    expect(worker.isHeld()).toBe(true);

    const result = worker.resumeTurn();
    await waitFor(() => fs.readFileSync(freezeFile, "utf8").trim() === "0");
    fs.appendFileSync(path.join(dir, "out"), RESULT);
    await expect(result).resolves.toMatchObject({ type: "result", result: "done" });
    expect(worker.isHeld()).toBe(false);
  });

  it("ends at once, naming the cause, a turn whose unit nothing can thaw (not at the 600 s idle timeout)", async () => {
    const unit = "tinkerclaw-worker-qq";
    const dir = leftover(unit, { turn: { startOffset: 0, startedAt: 1 } });
    const { calls, run } = systemdLostTrack(null);
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-qq") as ClaudeCodeWorker;

    const result = worker.resumeTurn();
    // SIGKILL, because a frozen cgroup holds every other signal until a thaw that will not come
    await waitFor(() => calls.some((c) => c[0] === "kill" && c[1] === "--signal=SIGKILL"));
    fs.writeFileSync(path.join(dir, "exit"), "137");
    await expect(result).rejects.toThrow(/reason=\[frozen worker could not be thawed\]/);
  });

  // FORK 2026-12-22: a signal that has already fired never calls a listener added to it.
  it("stops a frozen turn whose run was stopped before it could take it", async () => {
    const unit = "tinkerclaw-worker-st";
    const dir = leftover(unit, { turn: { startOffset: 0, startedAt: 1 }, frozenAt: 5 });
    const { calls, run } = fakeSystemctl({ [unit]: { active: true, frozen: true } });
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-st") as ClaudeCodeWorker;

    const stopped = AbortSignal.abort(new Error("stopped by the user"));
    const result = worker.resumeTurn({ signal: stopped });
    await waitFor(() => calls.some((c) => c.join(" ") === `kill --signal=SIGKILL ${unit}`));
    fs.writeFileSync(path.join(dir, "exit"), "137");
    await expect(result).rejects.toThrow(/reason=\[Error: stopped by the user\]/);
    expect(calls.some((c) => c[0] === "thaw")).toBe(false); // it would go on until the signal is there
  });

  // Live 2026-12-05: a restart froze a sub-agent mid-turn; the next gateway adopted its unit "with a
  // turn in flight (frozen=true)" and no line named it again. Nothing dispatches a run for a
  // sub-agent after a restart, so the unit stayed frozen 26 minutes, holding a file lock and 607 MiB.
  it("ends a sub-agent's turn the restart cut instead of keeping it: thawed, stopped, dir gone, one line with source=", async () => {
    const child = "agent:main:subagent:0b5c9e1a-1111-4222-8333-944455556666";
    const dir = leftover("tinkerclaw-worker-s1", {
      openclawSessionKey: child,
      turn: { startOffset: 0, startedAt: 1 },
      frozenAt: 5,
    });
    const { calls, run } = fakeSystemctl({
      "tinkerclaw-worker-s1": { active: true, frozen: true },
    });

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(report).toEqual({ adopted: 0, pendingTurns: 0, removed: 1 });
    expect(reattachRegistry()?.pending.has(child)).toBeFalsy();
    expect(reattachRegistry().endedSubagentTurns?.has(child)).toBe(true); // core tells its parent
    expect(pool.get("tinker-sp-s1")).toBeUndefined();
    expect(calls.filter((c) => c[0] !== "show").map((c) => c.join(" "))).toEqual([
      "thaw tinkerclaw-worker-s1",
      "stop --no-block tinkerclaw-worker-s1",
    ]);
    expect(fs.existsSync(dir)).toBe(false);
    const decided = logged.filter(
      (l) => l.includes("tinkerclaw-worker-s1") && l.includes("source="),
    );
    expect(decided).toHaveLength(1);
    expect(decided[0]).toContain(child);
    expect(decided[0]).toContain("source=adoption-scan");
  });

  // FORK 2026-12-23 (bug id restart-kills-held-turns): the cron service starts a job anew that a restart has cut. Its first claude
  // went on beside that where systemd cannot freeze, and stayed frozen for good where it can.
  it.each([
    ["at work", { active: true }, ["stop --no-block tinkerclaw-worker-c1"]],
    [
      "frozen",
      { active: true, frozen: true },
      ["thaw tinkerclaw-worker-c1", "stop --no-block tinkerclaw-worker-c1"],
    ],
    ["done, with claude gone", { active: false }, []],
  ])("ends a scheduled job's turn the restart cut: %s", async (_how, state, asked) => {
    const job = "agent:main:cron:job-1:run:r-1";
    const turn = { startOffset: 0, startedAt: 1, runId: "r-1" };
    const dir = leftover("tinkerclaw-worker-c1", { openclawSessionKey: job, turn }, RESULT);
    const { calls, run } = fakeSystemctl({ "tinkerclaw-worker-c1": state });

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(report).toEqual({ adopted: 0, pendingTurns: 0, removed: 1 });
    expect(reattachRegistry()?.pending.has(job)).toBeFalsy();
    expect(reattachRegistry()?.endedSubagentTurns?.has(job)).toBeFalsy(); // it has no parent to tell
    expect(calls.filter((c) => c[0] !== "show").map((c) => c.join(" "))).toEqual(asked);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it.each([
    ["at work", { active: true }],
    ["frozen", { active: true, frozen: true }],
    ["done, with claude gone", { active: false }],
  ])(
    "keeps the turn of a person in a job's chat, which nothing starts anew: %s",
    async (_how, state) => {
      const chat = "agent:main:cron:job-1:run:r-1";
      const turn = { startOffset: 0, startedAt: 1, runId: "typed-1" };
      leftover("tinkerclaw-worker-c2", { openclawSessionKey: chat, turn }, RESULT);
      const { run } = fakeSystemctl({ "tinkerclaw-worker-c2": state });

      const report = await adoptLeftoverWorkers(pool, { run });

      expect(report).toEqual({ adopted: 1, pendingTurns: 1, removed: 0 });
      expect(reattachRegistry()?.pending.has(chat)).toBe(true);
    },
  );

  it("kills a sub-agent's cut turn whose unit will not thaw, so its stop never waits on a frozen cgroup", async () => {
    const dir = leftover("tinkerclaw-worker-s2", {
      openclawSessionKey: "agent:main:subagent:5e6f7a8b-2222-4333-8444-a55566667777",
      turn: { startOffset: 0, startedAt: 1 },
    });
    const { calls, run } = systemdLostTrack(null); // thaw refused, no cgroup file to fall back on

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(report.removed).toBe(1);
    expect(calls.filter((c) => c[0] !== "show").map((c) => c.join(" "))).toEqual([
      "thaw tinkerclaw-worker-s2",
      "kill --signal=SIGKILL tinkerclaw-worker-s2",
      "stop --no-block tinkerclaw-worker-s2",
    ]);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("keeps a chat's frozen turn for its run while the same scan ends a sub-agent's", async () => {
    leftover(
      "tinkerclaw-worker-m1",
      { turn: { startOffset: 0, startedAt: 1 }, frozenAt: 5 },
      MESSAGE_START + MESSAGE_STOP_TOOL,
    );
    leftover("tinkerclaw-worker-s3", {
      openclawSessionKey: "agent:main:subagent:9a8b7c6d-3333-4444-8555-b66677778888",
      turn: { startOffset: 0, startedAt: 1 },
    });
    const { calls, run } = fakeSystemctl({
      "tinkerclaw-worker-m1": { active: true, frozen: true },
      "tinkerclaw-worker-s3": { active: true, frozen: true },
    });

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(report).toEqual({ adopted: 1, pendingTurns: 1, removed: 1 });
    expect(reattachRegistry().endedSubagentTurns?.has("agent:main:tinker:m1")).toBeFalsy();
    expect(reattachRegistry().pending.get("agent:main:tinker:m1")).toEqual({
      unit: "tinkerclaw-worker-m1",
      state: "pending",
    });
    const worker = pool.get("tinker-sp-m1") as ClaudeCodeWorker;
    expect(worker.hasPendingTurn()).toBe(true);
    expect(calls.some((c) => c[0] === "stop" && c.includes("tinkerclaw-worker-m1"))).toBe(false);
    // its run takes it: replayed from the start, thawed, settled on its result
    const result = worker.resumeTurn();
    fs.appendFileSync(
      path.join(runtimeDir, "tinkerclaw-workers", "tinkerclaw-worker-m1", "out"),
      RESULT,
    );
    await expect(result).resolves.toMatchObject({ type: "result", result: "done" });
    expect(calls.some((c) => c[0] === "thaw" && c[1] === "tinkerclaw-worker-m1")).toBe(true);
    expect(worker.hasPendingTurn()).toBe(false);
  });

  it("warns once per unit, and stops nothing, when an adopted turn is still untaken 5 minutes after the scan", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      leftover("tinkerclaw-worker-w1", { turn: { startOffset: 0, startedAt: 1 } });
      leftover("tinkerclaw-worker-w2", { turn: { startOffset: 0, startedAt: 1 } });
      leftover("tinkerclaw-worker-w3", { turn: { startOffset: 0, startedAt: 1 } });
      const { calls, run } = fakeSystemctl({
        "tinkerclaw-worker-w1": { active: true, frozen: true },
        "tinkerclaw-worker-w2": { active: true, frozen: true },
        "tinkerclaw-worker-w3": { active: true, frozen: true },
      });
      await adoptLeftoverWorkers(pool, { run });
      // w3's run takes its turn in time: no warning for it
      void (pool.get("tinker-sp-w3") as ClaudeCodeWorker).resumeTurn().catch(() => undefined);
      const warnings = () => logged.filter((l) => l.includes("source=pending-turn-watch"));

      vi.advanceTimersByTime(UNCLAIMED_TURN_WARN_MS - 1);
      expect(warnings()).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(warnings()).toHaveLength(2);
      expect(warnings().find((l) => l.includes("tinkerclaw-worker-w1"))).toMatch(
        /session agent:main:tinker:w1, age 300 s/,
      );
      expect(warnings().some((l) => l.includes("tinkerclaw-worker-w2"))).toBe(true);
      vi.advanceTimersByTime(UNCLAIMED_TURN_WARN_MS * 3);
      expect(warnings()).toHaveLength(2);
      expect(calls.some((c) => c[0] === "stop" || c[0] === "kill")).toBe(false);
      expect((pool.get("tinker-sp-w1") as ClaudeCodeWorker).hasPendingTurn()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a live turn at the end of the API call that is streaming, then releases it", async () => {
    const dir = leftover("tinkerclaw-worker-ee");
    const { calls, run } = fakeSystemctl({ "tinkerclaw-worker-ee": { active: true } });
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-ee") as ClaudeCodeWorker;
    const out = path.join(dir, "out");

    const turn = worker.send({ userText: "go" });
    await waitFor(() => worker.isBusy());
    fs.appendFileSync(out, MESSAGE_START);
    // the call is streaming: the drain waits for its end instead of cutting it
    await new Promise((r) => setTimeout(r, 400));
    const drain = createBridgeDrainParticipant(() => pool).drain(3000);
    await new Promise((r) => setTimeout(r, 300));
    expect(calls.some((c) => c[0] === "freeze")).toBe(false);
    fs.appendFileSync(out, MESSAGE_STOP_TOOL);
    await expect(drain).resolves.toEqual({
      held: ["agent:main:tinker:ee"],
      ended: [],
      unfinished: [],
    });
    expect(calls.some((c) => c[0] === "freeze" && c[1] === "tinkerclaw-worker-ee")).toBe(true);

    await createBridgeDrainParticipant(() => pool).release();
    expect(calls.some((c) => c[0] === "thaw")).toBe(true);
    fs.appendFileSync(out, RESULT);
    await expect(turn).resolves.toMatchObject({ type: "result" });
  });

  // FORK 2026-12-22 (bug id restart-kills-held-turns): a restart that has run out of time freezes a turn in the middle of its
  // call, and the closing server asks for the same again.
  it("a turn frozen in a call outlives the gateway, and the next drain does not wait for the end of that call", async () => {
    const unit = "tinkerclaw-worker-o1";
    const dir = leftover(unit);
    const { run } = fakeSystemctl({ [unit]: { active: true } });
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-o1") as ClaudeCodeWorker;
    void worker.send({ userText: "go" }).catch(() => undefined);
    await waitFor(() => worker.isBusy());
    fs.appendFileSync(path.join(dir, "out"), MESSAGE_START);
    await new Promise((r) => setTimeout(r, 400));
    registerInflightWorker("oc-o1", worker);
    try {
      const { drain, outlives } = createBridgeDrainParticipant(() => pool);
      const cut = { held: [], ended: [], unfinished: ["agent:main:tinker:o1"] };
      await expect(drain(20)).resolves.toEqual(cut);
      expect([outlives("oc-o1"), outlives("oc-other")]).toEqual([true, false]);

      const waits = new Promise((r) => setTimeout(r, 1_000, "it waits"));
      await expect(Promise.race([drain(60_000), waits])).resolves.toEqual(cut);
    } finally {
      unregisterInflightWorker("oc-o1", worker);
    }
  });

  // FORK 2026-12-23 (bug id restart-kills-held-turns): systemd before 246 cannot freeze a unit. A chat's turn goes on in it all the
  // same, and recovery takes it. The closing server asks once more, and waited for the end of the call.
  it.each([
    ["a chat", "agent:main:tinker:o2", true],
    ["a sub-agent, whose parent starts another one", "agent:main:subagent:o2", false],
    ["a scheduled job, which starts anew", "agent:main:cron:job-1:run:typed-1", false],
    ["a person in the chat of a job", "agent:main:cron:job-1:run:r-1", true],
  ])("a turn that could not be frozen, of %s", async (_whose, openclawSessionKey, goesOn) => {
    const unit = "tinkerclaw-worker-o2";
    const dir = leftover(unit, { openclawSessionKey });
    const { run } = fakeSystemctl({ [unit]: { active: true } });
    const cannotFreeze: UnitCommand = async (args) =>
      args[0] === "freeze" ? { ok: false, stdout: "" } : run(args);
    await adoptLeftoverWorkers(pool, { run: cannotFreeze });
    const worker = pool.get("tinker-sp-o2") as ClaudeCodeWorker;
    void worker.send({ userText: "go", runId: "typed-1" }).catch(() => undefined);
    await waitFor(() => worker.isBusy());
    fs.appendFileSync(path.join(dir, "out"), MESSAGE_START);
    await new Promise((r) => setTimeout(r, 400));
    registerInflightWorker("oc-o2", worker);
    try {
      const { drain, outlives, release } = createBridgeDrainParticipant(() => pool);
      const cut = { held: [], ended: [], unfinished: [openclawSessionKey] };
      await expect(drain(20)).resolves.toEqual(cut);
      expect(worker.isHeld()).toBe(false);
      expect([outlives("oc-o2"), outlives("oc-other")]).toEqual([goesOn, false]);

      const waits = new Promise((r) => setTimeout(r, 1_000, "it waits"));
      await expect(Promise.race([drain(60_000), waits])).resolves.toEqual(cut);

      await release(); // the restart was called off
      const later = drain(50);
      const soon = new Promise((r) => setTimeout(r, 25, "it waits"));
      await expect(Promise.race([later, soon])).resolves.toBe("it waits");
      await later;
    } finally {
      unregisterInflightWorker("oc-o2", worker);
    }
  });

  // FORK 2026-12-22: the exit handler drops the channel, and the code after the wait read it again: the
  // drain ended in a TypeError, and a freeze nobody waited for took the whole gateway down.
  it("a worker that exits while systemd freezes it ends its turn, not the restart drain", async () => {
    const unit = "tinkerclaw-worker-h1";
    const dir = leftover(unit);
    const { run: answering } = fakeSystemctl({ [unit]: { active: true } });
    let answerFreeze: (() => void) | undefined;
    const run: UnitCommand = async (args) => {
      if (args[0] === "freeze") {
        await new Promise<void>((resolve) => {
          answerFreeze = resolve;
        });
      }
      return answering(args);
    };
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-h1") as ClaudeCodeWorker;
    const turn = worker.send({ userText: "go" });
    const ended = expect(turn).rejects.toThrow(/claude subprocess exited \(code=1 /);
    await waitFor(() => worker.isBusy() && fs.statSync(path.join(dir, "in")).isFIFO());

    const drain = createBridgeDrainParticipant(() => pool).drain(3000);
    await waitFor(() => answerFreeze !== undefined);
    fs.writeFileSync(path.join(dir, "exit"), "1");
    await ended;
    answerFreeze?.();

    await expect(drain).resolves.toEqual({
      held: [],
      ended: ["agent:main:tinker:h1"],
      unfinished: [],
    });
  });

  // FORK 2026-12-22: the turn is open, but its prompt waits for the CLI's answer to the effort setting. Frozen then,
  // it was reported as held, and the next gateway found an idle worker with no turn to take up.
  it("holds a turn only once its prompt is written, not while its effort is being applied", async () => {
    const unit = "tinkerclaw-worker-e1";
    const dir = leftover(unit, { model: "claude-opus-5-5" });
    const { calls, run } = fakeSystemctl({ [unit]: { active: true } });
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-e1") as ClaudeCodeWorker;
    const cli = fakeCli(dir);
    try {
      void worker.send({ userText: "go", thinkLevel: "high" }).catch(() => undefined);
      await waitFor(() => cli.lines().length === 1);

      const drain = createBridgeDrainParticipant(() => pool).drain(3000);
      await new Promise((r) => setTimeout(r, 50));
      expect(calls.filter((c) => c[0] === "freeze")).toEqual([]);
      cli.answerControls();
      await expect(drain).resolves.toEqual({
        held: ["agent:main:tinker:e1"],
        ended: [],
        unfinished: [],
      });
      expect(readWorkerMeta(dir)?.turn).toMatchObject({ startOffset: expect.any(Number) });
    } finally {
      cli.close();
    }
  });

  it("reports a turn whose prompt could not be written within the budget as unfinished", async () => {
    const unit = "tinkerclaw-worker-e2";
    leftover(unit, { model: "claude-opus-5-5" });
    const { run } = fakeSystemctl({ [unit]: { active: true } });
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-e2") as ClaudeCodeWorker;
    void worker.send({ userText: "go", thinkLevel: "high" }).catch(() => undefined);
    await waitFor(() => worker.isBusy());

    await expect(createBridgeDrainParticipant(() => pool).drain(20)).resolves.toEqual({
      held: [],
      ended: [],
      unfinished: ["agent:main:tinker:e2"],
    });
  });

  // FORK 2026-12-22: a turn that starts while a restart drains is frozen by its own send(), which nobody waits for.
  // Called off at that moment, the restart found nothing frozen yet, and the freeze came after the release.
  it("thaws a turn whose freeze was still under way when the restart was called off", async () => {
    const unit = "tinkerclaw-worker-c1";
    leftover(unit);
    const { calls, run: answering } = fakeSystemctl({ [unit]: { active: true } });
    let answerFreeze: (() => void) | undefined;
    const run: UnitCommand = async (args) => {
      if (args[0] === "freeze") {
        await new Promise<void>((resolve) => {
          answerFreeze = resolve;
        });
      }
      return answering(args);
    };
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-c1") as ClaudeCodeWorker;
    registerBridgeDrainParticipant(() => pool);
    const drain = (globalThis as Record<symbol, { active: boolean }>)[
      Symbol.for("openclaw.restartDrain")
    ];
    drain.active = true;
    try {
      void worker.send({ userText: "go" }).catch(() => undefined);
      await waitFor(() => answerFreeze !== undefined);
    } finally {
      drain.active = false;
    }

    const released = createBridgeDrainParticipant(() => pool).release();
    answerFreeze?.();
    await released;
    await waitFor(() => calls.some((c) => c[0] === "freeze"));
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c[0] !== "show").map((c) => c[0])).toEqual(["freeze", "thaw"]);
    expect(worker.isHeld()).toBe(false);
  });

  // FORK 2026-12-22: the CLI keeps the effort of its last turn over a restart, and the new gateway took it for none.
  it("does not let the first turn after a restart run on the effort of the turn before", async () => {
    const unit = "tinkerclaw-worker-c2";
    const dir = leftover(unit, { model: "claude-opus-5-5" });
    const { run } = fakeSystemctl({ [unit]: { active: true } });
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-c2") as ClaudeCodeWorker;
    const cli = fakeCli(dir);
    try {
      void worker.send({ userText: "go" }).catch(() => undefined); // names no level of its own
      await waitFor(() => cli.lines().length > 0);
      expect(cli.lines()[0]).toMatchObject({
        type: "control_request",
        request: {
          subtype: "apply_flag_settings",
          settings: { effortLevel: null, ultracode: false },
        },
      });
    } finally {
      cli.close();
    }
  });

  it("a freeze that cannot even be asked for leaves the turn unfinished and the drain goes on", async () => {
    leftover("tinkerclaw-worker-h2");
    const { run: answering } = fakeSystemctl({ "tinkerclaw-worker-h2": { active: true } });
    const run: UnitCommand = async (args) => {
      if (args[0] === "freeze") {
        throw new Error("spawn ENOMEM");
      }
      return answering(args);
    };
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-h2") as ClaudeCodeWorker;
    void worker.send({ userText: "go" }).catch(() => undefined);
    await waitFor(() => worker.isBusy());

    await expect(createBridgeDrainParticipant(() => pool).drain(3000)).resolves.toEqual({
      held: [],
      ended: [],
      unfinished: ["agent:main:tinker:h2"],
    });
  });

  // FORK 2026-12-22: a gateway that crashed froze nothing, so a worker can finish its answer and then end (the kernel took it for
  // memory, somebody stopped it) before the run that takes the turn has come. The answer was deleted with its files.
  describe("an answer nobody has read when its worker ends", () => {
    const UNIT = "tinkerclaw-worker-u2";
    const cut = { turn: { startOffset: 5, startedAt: 1 } };
    const poll = () => new Promise((r) => setTimeout(r, 600)); // two looks of the channel at its files
    const adopted = () => pool.get("tinker-sp-u2") as ClaudeCodeWorker;

    /** Adopt a worker in the middle of a turn. */
    async function adopt(over: Partial<WorkerMeta> = {}, out = `old\n\n${MESSAGE_START}`) {
      const dir = leftover(UNIT, { ...cut, ...over }, out);
      const states = { [UNIT]: { active: true } };
      await adoptLeftoverWorkers(pool, { run: fakeSystemctl(states).run });
      return { dir, states };
    }

    it("waits for the run that takes it; the prompt after it goes to a new process", async () => {
      const { dir } = await adopt();
      fs.appendFileSync(path.join(dir, "out"), RESULT);
      fs.writeFileSync(path.join(dir, "exit"), "137");
      await poll();
      const worker = adopted();
      expect(worker.hasPendingTurn()).toBe(true);
      const start = vi.spyOn(worker, "start").mockRejectedValue(new Error("fixture: new process"));
      await expect(worker.resumeTurn()).resolves.toMatchObject({ result: "done" });
      await expect(worker.send({ userText: "next" })).rejects.toThrow("fixture: new process");
      expect(start).toHaveBeenCalledTimes(1);
      expect(worker.isAlive()).toBe(false);
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("waits also when the unit was killed whole and left no exit status", async () => {
      const { dir, states } = await adopt();
      fs.appendFileSync(path.join(dir, "out"), RESULT);
      states[UNIT] = { active: false };
      for (let i = 0; i < 3; i++) {
        await FileChannel.checkUnits();
      }
      await poll();
      await expect(adopted().resumeTurn()).resolves.toMatchObject({ result: "done" });
      await waitFor(() => !fs.existsSync(dir));
    });

    // The unit check would need 20 s to notice a unit that left no exit status, and a prompt sent until then is never read.
    it.each([
      ["ended", "137"],
      ["was killed whole, with no exit status,", null],
    ])(
      "is there for the next gateway too, when the worker %s while none was running",
      async (_how, exit) => {
        const dir = leftover(UNIT, cut, `old\n\n${MESSAGE_START}${RESULT}`);
        if (exit) {
          fs.writeFileSync(path.join(dir, "exit"), exit);
        }
        const report = await adoptLeftoverWorkers(pool, { run: fakeSystemctl({}).run });
        expect(report).toEqual({ adopted: 1, pendingTurns: 1, removed: 0 });
        await poll();
        await expect(adopted().resumeTurn()).resolves.toMatchObject({ result: "done" });
        await waitFor(() => !adopted().isAlive());
        expect(fs.existsSync(dir)).toBe(false);
      },
    );

    it("goes with a kill", async () => {
      const { dir } = await adopt();
      fs.appendFileSync(path.join(dir, "out"), RESULT);
      fs.writeFileSync(path.join(dir, "exit"), "137");
      await poll();
      adopted().kill("SIGTERM");
      await waitFor(() => !fs.existsSync(dir));
      expect(adopted().hasPendingTurn()).toBe(false);
    });

    it("goes with a kill that came while it was still being written", async () => {
      const { dir } = await adopt();
      adopted().kill("SIGTERM");
      fs.appendFileSync(path.join(dir, "out"), RESULT);
      fs.writeFileSync(path.join(dir, "exit"), "143");
      await waitFor(() => !fs.existsSync(dir));
    });

    it.each([
      ["with half an answer", {}, `old\n\n${MESSAGE_START}${RESULT.slice(0, 40)}`],
      ["with only the answer of the turn before", {}, `${RESULT}${MESSAGE_START}`],
      ["of a sub-agent", { openclawSessionKey: "agent:main:subagent:x" }, `old\n\n${RESULT}`],
    ])("CONTROL: a worker that ended %s is cleared as before", async (_what, over, out) => {
      const startOffset = out.startsWith(RESULT) ? Buffer.byteLength(RESULT) : 5;
      const dir = leftover(UNIT, { turn: { startOffset, startedAt: 1 }, ...over }, out);
      const report = await adoptLeftoverWorkers(pool, { run: fakeSystemctl({}).run });
      expect(report).toEqual({ adopted: 0, pendingTurns: 0, removed: 1 });
      expect(fs.existsSync(dir)).toBe(false);
    });
  });

  // FORK 2026-12-22 (bug ids background-reply-lost, adopted-forgets-background-jobs): an adopted idle worker was read from the end
  // of its output, so what the CLI had printed between two turns was gone: the answers it gave on its own, and which of its
  // background jobs still ran.
  describe("what the CLI did on its own around a restart", () => {
    const UNIT = "tinkerclaw-worker-o1";
    const TAB = { openclawSessionKey: "agent:main:tinker:o1" };
    const INIT = line({ type: "system", subtype: "init", session_id: "cli-1" });
    const REPLY = line({ type: "result", subtype: "success", is_error: false, result: "built" });
    const jobs = (...ids: string[]) =>
      line({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: ids.map((task_id) => ({ task_id, description: `job ${task_id}` })),
      });
    let wakes: UnpromptedWakeRequest[];
    beforeEach(() => {
      wakes = [];
      setUnpromptedWakeSender(async (req) => {
        wakes.push(req);
      });
    });
    afterEach(() => setUnpromptedWakeSender(null));

    /** A new gateway takes the worker in. */
    async function gateway(): Promise<ClaudeCodeWorker> {
      pool.killAll(); // the last one lets go of it
      pool = new SessionWorkerPool();
      await adoptLeftoverWorkers(pool, { run: fakeSystemctl({ [UNIT]: { active: true } }).run });
      return pool.get("tinker-sp-o1") as ClaudeCodeWorker;
    }
    const print = (dir: string, text: string) => fs.appendFileSync(path.join(dir, "out"), text);
    /** One prompt of the chat, answered. */
    async function turn(worker: ClaudeCodeWorker, dir: string): Promise<void> {
      const answer = worker.send({ userText: "go" });
      await waitFor(() => readWorkerMeta(dir)?.turn != null);
      print(dir, INIT + RESULT);
      await answer;
    }

    it("keeps an answer no run has taken yet, under the id its wake carries", async () => {
      const dir = leftover(UNIT);
      await gateway();
      print(dir, INIT + REPLY);
      await waitFor(() => wakes.length === 1);
      const id = parseUnpromptedWakeMarker(wakes[0].message) ?? "";

      await gateway();

      const worker = pool.get("tinker-sp-o1") as ClaudeCodeWorker;
      expect(pool.findUnpromptedHolder(id, TAB) === worker).toBe(true);
      await expect(worker.takeUnpromptedTurn({ id })).resolves.toMatchObject({ result: "built" });
      expect(new Set(wakes.map((w) => w.idempotencyKey)).size).toBe(1); // asked again, never twice
      expect((await gateway()).unpromptedTurn()).toBeNull(); // taken: the gateway after that has none
    });

    it("keeps one that was still running at the restart", async () => {
      const dir = leftover(UNIT);
      await gateway();
      print(dir, INIT);
      await waitFor(() => wakes.length === 1);
      const id = parseUnpromptedWakeMarker(wakes[0].message) ?? "";
      const worker = await gateway();
      await waitFor(() => worker.unpromptedTurn() !== null);
      print(dir, REPLY);
      await expect(worker.takeUnpromptedTurn({ id })).resolves.toMatchObject({ result: "built" });
    });

    it("finds one that the CLI gave while no gateway ran, and wakes the chat for it", async () => {
      const dir = leftover(UNIT);
      await turn(await gateway(), dir);
      pool.killAll();
      print(dir, INIT + REPLY);
      const worker = await gateway();
      await waitFor(() => wakes.length === 1);
      const id = parseUnpromptedWakeMarker(wakes[0].message) ?? "";
      await expect(worker.takeUnpromptedTurn({ id })).resolves.toMatchObject({ result: "built" });
    });

    // FORK 2026-12-22 (bug id own-turn-answers-prompt): the poll reads `out` four times a second. A prompt written between
    // the end of such a turn and that read got its answer.
    it("does not give its answer to a prompt that comes in the moment it ends", async () => {
      const dir = leftover(UNIT);
      const worker = await gateway();
      print(dir, INIT);
      await waitFor(() => wakes.length === 1);
      const id = parseUnpromptedWakeMarker(wakes[0].message) ?? "";
      print(dir, REPLY);
      const answer = worker.send({ userText: "go" }); // the same tick: nobody has read that line yet
      print(dir, INIT + RESULT);
      await expect(answer).resolves.toMatchObject({ result: "done" });
      await expect(worker.takeUnpromptedTurn({ id })).resolves.toMatchObject({ result: "built" });
    });

    it("leaves one a run was following to the run that comes after the restart", async () => {
      const dir = leftover(UNIT);
      const before = await gateway();
      print(dir, INIT);
      await waitFor(() => wakes.length === 1);
      const id = parseUnpromptedWakeMarker(wakes[0].message) ?? "";
      void before.takeUnpromptedTurn({ id }).catch(() => undefined);
      const worker = await gateway();
      expect(worker.hasPendingTurn()).toBe(true);
      print(dir, REPLY);
      await expect(worker.resumeTurn()).resolves.toMatchObject({ result: "built" });
    });

    it("knows the jobs that still run in the background, also in the middle of a turn", async () => {
      const dir = leftover(UNIT);
      const first = await gateway();
      const names = (w: ClaudeCodeWorker) => w.backgroundTasks().map((t) => t.description);
      print(dir, jobs("a", "b"));
      await waitFor(() => first.backgroundTasks().length === 2);
      const [, startedB] = first.backgroundTasks().map((t) => t.startedAt);
      print(dir, jobs("b"));
      await waitFor(() => first.backgroundTasks().length === 1);

      const second = await gateway();
      expect(names(second)).toEqual(["job b"]);
      expect(second.backgroundTasks()[0].startedAt).toBe(startedB);
      expect(second.isBusy()).toBe(true); // the pool's sweep leaves it alone
      void second.send({ userText: "go" }).catch(() => undefined);
      await waitFor(() => readWorkerMeta(dir)?.turn != null);

      const third = await gateway();
      expect(third.hasPendingTurn()).toBe(true);
      expect(names(third)).toEqual(["job b"]);
      pool.killAll();
      print(dir, INIT + jobs() + RESULT); // the job and the turn end while no gateway runs
      const fourth = await gateway();
      await fourth.resumeTurn();
      expect(fourth.isBusy()).toBe(false);
    });
  });

  it("stops a leftover whose session already has a live worker, rather than run two claudes", async () => {
    const dir = leftover("tinkerclaw-worker-gg", { turn: { startOffset: 0, startedAt: 1 } });
    const { calls, run } = fakeSystemctl({
      "tinkerclaw-worker-gg": { active: true, frozen: true },
    });
    const live = {
      sessionKey: "tinker-sp-gg",
      sessionId: null,
      isAlive: () => true,
      isBusy: () => true,
      kill: () => undefined,
      on: () => undefined,
    };
    pool.adopt(live, {});

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(report).toEqual({ adopted: 0, pendingTurns: 0, removed: 1 });
    expect(pool.get("tinker-sp-gg")).toBe(live);
    expect(calls.filter((c) => c[0] !== "show").map((c) => c[0])).toEqual(["thaw", "stop"]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(reattachRegistry()?.pending.has("agent:main:tinker:gg")).toBeFalsy();
  });

  it("also stops a leftover whose session is live under another pool key (the prompt hash moved)", async () => {
    leftover("tinkerclaw-worker-hh", { turn: { startOffset: 0, startedAt: 1 } });
    const { calls, run } = fakeSystemctl({
      "tinkerclaw-worker-hh": { active: true, frozen: true },
    });
    const live = {
      sessionKey: "tinker-sp-other-hash",
      openclawSessionKey: "agent:main:tinker:hh",
      sessionId: null,
      isAlive: () => true,
      isBusy: () => true,
      kill: () => undefined,
      on: () => undefined,
    };
    pool.adopt(live, {});

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(report.removed).toBe(1);
    expect(calls.some((c) => c[0] === "stop")).toBe(true);
    expect(pool.get("tinker-sp-hh")).toBeUndefined();
  });

  it("keeps the worker holding the frozen turn when its session also left an idle duplicate", async () => {
    // directory order puts the idle one first (live 2026-09-30 05:50: the turn's worker was stopped)
    const idle = leftover("tinkerclaw-worker-a1", { openclawSessionKey: "agent:main:tinker:same" });
    leftover("tinkerclaw-worker-z9", {
      openclawSessionKey: "agent:main:tinker:same",
      turn: { startOffset: 0, startedAt: 1 },
    });
    const { calls, run } = fakeSystemctl({
      "tinkerclaw-worker-a1": { active: true },
      "tinkerclaw-worker-z9": { active: true, frozen: true },
    });

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(report).toMatchObject({ adopted: 1, pendingTurns: 1, removed: 1 });
    expect(pool.get("tinker-sp-z9")?.hasPendingTurn()).toBe(true);
    expect(calls.some((c) => c[0] === "stop" && c.includes("tinkerclaw-worker-a1"))).toBe(true);
    expect(fs.existsSync(idle)).toBe(false);
    expect(reattachRegistry().pending.get("agent:main:tinker:same")?.unit).toBe(
      "tinkerclaw-worker-z9",
    );
  });

  // FORK 2026-12-22 (bug id adopted-by-tab-key): `/new` keeps the tab key and starts another conversation. The scan took the
  // worker of the conversation the tab had left for the tab's live one, and stopped the worker of the new one.
  it("adopts the workers of both conversations of a tab, the one before /new and the one after", async () => {
    const tab = { openclawSessionKey: "agent:main:tinker:reset" };
    leftover("tinkerclaw-worker-c1", { ...tab, openclawSessionId: "conv-before" });
    leftover("tinkerclaw-worker-c2", { ...tab, openclawSessionId: "conv-after" });
    const { calls, run } = fakeSystemctl({
      "tinkerclaw-worker-c1": { active: true },
      "tinkerclaw-worker-c2": { active: true },
    });

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(calls.filter((c) => c[0] === "stop")).toEqual([]);
    expect(report).toEqual({ adopted: 2, pendingTurns: 0, removed: 0 });
    expect(pool.liveWorkerFor(tab.openclawSessionKey, "conv-after")?.sessionKey).toBe(
      "tinker-sp-c2",
    );
  });

  it("no longer lists a held turn once its worker has ended; a turn a run took stays listed", async () => {
    const cut = { turn: { startOffset: 0, startedAt: 1 } };
    const dirs = [leftover("tinkerclaw-worker-e1", cut), leftover("tinkerclaw-worker-e2", cut)];
    const { run } = fakeSystemctl({
      "tinkerclaw-worker-e1": { active: true },
      "tinkerclaw-worker-e2": { active: true },
    });
    await adoptLeftoverWorkers(pool, { run });
    markReattachClaimed("agent:main:tinker:e2");
    for (const dir of dirs) {
      fs.writeFileSync(path.join(dir, "exit"), "143");
    }
    await waitFor(() => !dirs.some((dir) => fs.existsSync(dir)));

    expect(reattachRegistry().pending.has("agent:main:tinker:e1")).toBe(false);
    expect(reattachRegistry().pending.get("agent:main:tinker:e2")?.state).toBe("claimed");
  });

  // FORK 2026-12-22: `systemctl show` that times out prints nothing. Read as "not active", it cost a
  // live worker its FIFO, output and metadata while its unit stayed frozen with a turn in it.
  it("keeps a worker's files when systemctl cannot say whether it runs, and adopts it at the next scan", async () => {
    const unit = "tinkerclaw-worker-u1";
    const dir = leftover(
      unit,
      { turn: { startOffset: 0, startedAt: 1 }, frozenAt: 5 },
      MESSAGE_START + MESSAGE_STOP_TOOL,
    );
    const { run: answering } = fakeSystemctl({ [unit]: { active: true, frozen: true } });
    let busDown = true;
    const run: UnitCommand = async (args) =>
      busDown ? { ok: false, stdout: "" } : answering(args);

    const first = await adoptLeftoverWorkers(pool, { run });
    expect(fs.existsSync(path.join(dir, "meta.json"))).toBe(true);
    expect(first).toMatchObject({ adopted: 0, removed: 0, deferred: [unit] });

    busDown = false;
    const second = await adoptLeftoverWorkers(pool, { run });
    expect(second).toEqual({ adopted: 1, pendingTurns: 1, removed: 0 });
    const result = (pool.get("tinker-sp-u1") as ClaudeCodeWorker).resumeTurn();
    fs.appendFileSync(path.join(dir, "out"), RESULT);
    await expect(result).resolves.toMatchObject({ type: "result", result: "done" });
  });

  it("does not take an answer without an ActiveState for a dead unit", async () => {
    const dir = leftover("tinkerclaw-worker-u2");
    const run: UnitCommand = async () => ({ ok: true, stdout: "\n" });
    await adoptLeftoverWorkers(pool, { run });
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("neither adopts nor deletes a worker that is still shutting down; a later scan clears it", async () => {
    const unit = "tinkerclaw-worker-u3";
    const dir = leftover(unit);
    let activeState = "deactivating";
    const run: UnitCommand = async () => ({
      ok: true,
      stdout: `ActiveState=${activeState}\nFreezerState=running\n`,
    });

    const first = await adoptLeftoverWorkers(pool, { run });
    expect(first).toEqual({ adopted: 0, pendingTurns: 0, removed: 0, deferred: [unit] });
    expect(fs.existsSync(dir)).toBe(true);

    activeState = "inactive";
    const second = await adoptLeftoverWorkers(pool, { run });
    expect(second).toEqual({ adopted: 0, pendingTurns: 0, removed: 1 });
    expect(fs.existsSync(dir)).toBe(false);
  });

  // FORK 2026-12-22: the thaw's answer was ignored here. The stop's SIGTERM then waits on the frozen
  // cgroup, the folder is gone, and nothing can name the unit again: it holds its memory and locks.
  it("kills a leftover that will not thaw, so its stop never waits on a frozen cgroup", async () => {
    const dir = leftover("tinkerclaw-worker-t1", { turn: { startOffset: 0, startedAt: 1 } });
    const { calls, run } = systemdLostTrack(null); // thaw refused, no cgroup file to fall back on
    pool.adopt(
      {
        sessionKey: "tinker-sp-t1",
        sessionId: null,
        isAlive: () => true,
        isBusy: () => true,
        kill: () => undefined,
        on: () => undefined,
      },
      {},
    );

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(report.removed).toBe(1);
    expect(calls.filter((c) => c[0] !== "show").map((c) => c.join(" "))).toEqual([
      "thaw tinkerclaw-worker-t1",
      "kill --signal=SIGKILL tinkerclaw-worker-t1",
      "stop --no-block tinkerclaw-worker-t1",
    ]);
    expect(fs.existsSync(dir)).toBe(false);
  });

  // FORK 2026-12-22: the folder is the only record of the unit. With its stop refused as well, deleting
  // it lost a unit that was still there, and the parent was told its sub-agent had ended.
  it("keeps the folder of a leftover whose stop systemd refused, and calls no sub-agent ended", async () => {
    const child = "agent:main:subagent:7d8e9f0a-4444-4555-8666-c77788889999";
    const dir = leftover("tinkerclaw-worker-s4", {
      openclawSessionKey: child,
      turn: { startOffset: 0, startedAt: 1 },
    });
    const run: UnitCommand = async (args) =>
      args[0] === "show"
        ? { ok: true, stdout: "ActiveState=active\nFreezerState=frozen\n" }
        : { ok: false, stdout: "" };

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(fs.existsSync(path.join(dir, "meta.json"))).toBe(true);
    expect(report).toEqual({
      adopted: 0,
      pendingTurns: 0,
      removed: 0,
      deferred: ["tinkerclaw-worker-s4"],
    });
    expect(reattachRegistry()?.endedSubagentTurns?.has(child)).toBeFalsy();
  });

  // FORK 2026-12-22: a worker frozen between two turns stayed in the pool after a refused thaw. The
  // chat's next prompt then went into a process that cannot read, and waited for the idle timeout.
  it("does not adopt an idle worker that will not thaw: the next prompt resumes from disk", async () => {
    const dir = leftover("tinkerclaw-worker-t2", { frozenAt: 5 });
    const { calls, run } = systemdLostTrack(null);

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(pool.get("tinker-sp-t2")).toBeUndefined();
    expect(report).toEqual({ adopted: 0, pendingTurns: 0, removed: 1 });
    expect(calls.some((c) => c.join(" ") === "kill --signal=SIGKILL tinkerclaw-worker-t2")).toBe(
      true,
    );
    expect(fs.existsSync(dir)).toBe(false);
  });

  // FORK 2026-12-22: one unit's failure ended the loop, and every worker after it in the folder was
  // never adopted: its frozen turn waited for the life of the gateway.
  it("goes on with the other workers when one of them throws, and leaves that one for a later scan", async () => {
    const bad = "tinkerclaw-worker-v1";
    const badDir = leftover(bad, { turn: { startOffset: 0, startedAt: 1 } });
    leftover("tinkerclaw-worker-v2", { turn: { startOffset: 0, startedAt: 2 } });
    const { run: answering } = fakeSystemctl({
      "tinkerclaw-worker-v2": { active: true, frozen: true },
    });
    const run: UnitCommand = async (args) => {
      if (args.includes(bad)) {
        throw new Error("spawn ENOMEM");
      }
      return answering(args);
    };

    const report = await adoptLeftoverWorkers(pool, { run });

    expect(report).toEqual({ adopted: 1, pendingTurns: 1, removed: 0, deferred: [bad] });
    expect(pool.get("tinker-sp-v2")?.hasPendingTurn()).toBe(true);
    expect(fs.existsSync(badDir)).toBe(true);
    expect(logged.some((l) => l.includes(bad) && l.includes("spawn ENOMEM"))).toBe(true);
  });

  // FORK 2026-12-22: the scan ran once per process, whatever came out of it. A worker it could not
  // read then stayed frozen, and unknown to the pool, until the next restart.
  describe("a scan that leaves something behind", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      __resetAdoptionScanForTest();
    });
    afterEach(() => {
      __resetAdoptionScanForTest();
      vi.useRealTimers();
    });

    it("scans again on its own for the worker it could not read, and then stops scanning", async () => {
      const unit = "tinkerclaw-worker-r1";
      leftover(unit, { turn: { startOffset: 0, startedAt: 1 } });
      const { run: answering } = fakeSystemctl({ [unit]: { active: true, frozen: true } });
      let busDown = true;
      let shows = 0;
      armAdoptionScan(() => pool, {
        run: async (args) => {
          shows += args[0] === "show" ? 1 : 0;
          return busDown ? { ok: false, stdout: "" } : answering(args);
        },
      });

      await ensureAdoptionScan();
      expect(pool.get("tinker-sp-r1")).toBeUndefined();
      await vi.advanceTimersByTimeAsync(ADOPTION_RESCAN_MS);
      expect(shows).toBe(2);
      busDown = false;
      await vi.advanceTimersByTimeAsync(ADOPTION_RESCAN_MS);

      expect(pool.get("tinker-sp-r1")?.hasPendingTurn()).toBe(true);
      expect(reattachRegistry().pending.get("agent:main:tinker:r1")?.state).toBe("pending");
      const settled = shows;
      await vi.advanceTimersByTimeAsync(ADOPTION_RESCAN_MS * 20);
      expect(shows).toBe(settled);
    });

    it("gives up after ADOPTION_MAX_RESCANS and never makes a turn wait for a later scan", async () => {
      leftover("tinkerclaw-worker-r2");
      let shows = 0;
      armAdoptionScan(() => pool, {
        run: async (args) => {
          shows += args[0] === "show" ? 1 : 0;
          return { ok: false, stdout: "" };
        },
      });
      const first = ensureAdoptionScan();
      await first;
      expect(ensureAdoptionScan()).toBe(first); // a later turn gets the finished scan, at once
      await vi.advanceTimersByTimeAsync(ADOPTION_RESCAN_MS * (ADOPTION_MAX_RESCANS + 5));
      expect(shows).toBe(1 + ADOPTION_MAX_RESCANS);
      expect(logged.some((l) => l.includes("tinkerclaw-worker-r2") && l.includes("gave up"))).toBe(
        true,
      );
    });

    it("scans again after the whole scan failed", async () => {
      const unit = "tinkerclaw-worker-r3";
      leftover(unit);
      const { run } = fakeSystemctl({ [unit]: { active: true } });
      const readdir = vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
        throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
      });
      try {
        armAdoptionScan(() => pool, { run });
        await ensureAdoptionScan();
        expect(pool.get("tinker-sp-r3")).toBeUndefined();
        await vi.advanceTimersByTimeAsync(ADOPTION_RESCAN_MS);
        expect(pool.get("tinker-sp-r3")?.isAlive()).toBe(true);
      } finally {
        readdir.mockRestore();
      }
    });
  });

  // FORK 2026-12-22 (bug id rewind-before-adoption): both answered "done" while the chat's worker of before the restart was not in
  // the pool yet. The scan then brought it back, with the whole old conversation in its memory.
  describe("Rewind and eviction before the workers of before a restart are back", () => {
    let unit = "tinkerclaw-worker-rw";
    let calls: string[][];
    let run: UnitCommand;
    const rewind = createRewindSeam(() => pool);
    const evict = createEvictSeam({ pool: () => pool });
    const notYet = { ok: false, reason: expect.stringContaining("restart") };

    beforeEach(() => {
      vi.stubEnv("OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(runtimeDir, "map.json"));
      clearSessionMap();
      setResumeSessionId("tinker-sp-rw", "cli-old", "conv-rw");
      setResumeSessionId("tinker-sp-other", "cli-other", "conv-other");
      unit += "+"; // a unit adopted once belongs to this process
      leftover(unit, {
        sessionKey: "tinker-sp-rw",
        cliSessionId: "cli-old",
        openclawSessionId: "conv-rw",
      });
      ({ calls, run } = fakeSystemctl({ [unit]: { active: true } }));
      __resetAdoptionScanForTest();
    });
    afterEach(() => {
      __resetAdoptionScanForTest();
      vi.useRealTimers();
      clearSessionMap();
      vi.unstubAllEnvs();
    });

    it("are asked to wait, and then stop that worker", async () => {
      let answer = () => {};
      const systemd = new Promise<void>((resolve) => {
        answer = resolve;
      });
      armAdoptionScan(() => pool, { run: (args) => systemd.then(() => run(args)) });

      expect(rewind.busy("cli-old")).toBe(true); // the first to need the scan starts it
      expect(rewind.rebind("cli-old", "cli-fork")).toEqual(notYet);
      expect(evict.evict("conv-rw", 0.5)).toEqual(notYet);
      answer();
      await ensureAdoptionScan();

      expect(rewind.busy("cli-old")).toBe(false);
      expect(rewind.rebind("cli-old", "cli-fork")).toEqual({ ok: true });
      await waitFor(() => calls.some((c) => c[0] === "kill" && c.at(-1) === unit));
      expect(pool.get("tinker-sp-rw")).toBeUndefined();
    });

    it("wait on for a worker the scan left behind, and for no other chat", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let busDown = true;
      armAdoptionScan(() => pool, {
        run: async (args) => (busDown ? { ok: false, stdout: "" } : run(args)),
      });
      await ensureAdoptionScan();

      expect(rewind.busy("cli-old")).toBe(true);
      expect(rewind.busy("cli-other")).toBe(false);
      busDown = false;
      await vi.advanceTimersByTimeAsync(ADOPTION_RESCAN_MS);
      expect(rewind.busy("cli-old")).toBe(false);
      expect(pool.get("tinker-sp-rw")?.sessionId).toBe("cli-old");
    });
  });

  it("scans once per process, on first need, whoever asks", async () => {
    setSystemdUnitAnswerForTest(false, "pipe"); // new workers go on pipes, without a unit: the old ones are still there
    leftover("tinkerclaw-worker-ii");
    const scan = await import("./restart-reattach.js");
    let scans = 0;
    const counting = () => {
      scans += 1;
      return pool;
    };
    scan.armAdoptionScan(counting, { run: fakeSystemctl({}).run });
    const registry = (globalThis as Record<symbol, { scan?: () => Promise<unknown> }>)[
      Symbol.for("openclaw.bridgeReattach")
    ];
    expect(typeof registry.scan).toBe("function");
    await Promise.all([scan.ensureAdoptionScan(), registry.scan?.(), scan.ensureAdoptionScan()]);
    expect(scans).toBe(1);
  });

  it("leaves a dir it cannot read yet alone: it may be a spawn of this very process", async () => {
    const young = path.join(workersRoot(), "tinkerclaw-worker-ff");
    fs.mkdirSync(young, { recursive: true });
    const { run } = fakeSystemctl({});
    await adoptLeftoverWorkers(pool, { run });
    expect(fs.existsSync(young)).toBe(true);
  });

  // FORK 2026-12-22 (bug id start-without-a-record): an older gateway wrote the record after the start. One that went in
  // between left a claude that waits for input for good, and the next start deleted the folder under it.
  describe("a folder without a record that is not young any more", () => {
    const unit = "tinkerclaw-worker-nr";
    const stray = () => {
      const dir = prepareWorkerDir(unit);
      const old = new Date(Date.now() - 6 * 60_000);
      fs.utimesSync(dir, old, old);
      return dir;
    };

    it.each([
      ["a claude that runs, which is stopped first", { active: true }, [`stop --no-block ${unit}`]],
      [
        "a frozen one, which no other signal reaches",
        { active: true, frozen: true },
        [`kill --signal=SIGKILL ${unit}`, `stop --no-block ${unit}`],
      ],
      ["CONTROL: one that has ended", { active: false }, []],
    ])("goes with %s", async (_what, state, asked) => {
      const dir = stray();
      const { calls, run } = fakeSystemctl({ [unit]: state });
      const report = await adoptLeftoverWorkers(pool, { run });
      expect(calls.filter((c) => c[0] !== "show").map((c) => c.join(" "))).toEqual(asked);
      expect(report).toEqual({ adopted: 0, pendingTurns: 0, removed: 1 });
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("stays while systemctl cannot say whether its claude runs", async () => {
      const dir = stray();
      await adoptLeftoverWorkers(pool, { run: async () => ({ ok: false, stdout: "" }) });
      expect(fs.existsSync(dir)).toBe(true);
    });
  });

  // FORK 2026-12-22 (bug id foreign-worker-adopted): a second gateway of the same user (its own state folder), or `openclaw
  // agent --local` beside the gateway, scans the same folder. It stopped the sub-agents of the gateway at work and took its chats.
  describe.runIf(process.platform === "linux")("a worker that another process has", () => {
    const unit = "tinkerclaw-worker-ow";
    const child = "tinkerclaw-worker-os";
    const turn = { startOffset: 0, startedAt: 1 };
    const nothing = { adopted: 0, pendingTurns: 0, removed: 0 };
    /** A process that runs beside this one; `since` of another start: its number was given out again. */
    const process_ = (since?: string) => {
      const stat = fs.readFileSync(`/proc/${process.ppid}/stat`, "utf8");
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      return { pid: process.ppid, since: since ?? start };
    };
    const asked = (calls: string[][]) => calls.filter((c) => c[0] !== "show");
    beforeEach(() => vi.stubEnv("OPENCLAW_STATE_DIR", runtimeDir));
    afterEach(() => vi.unstubAllEnvs());

    it("is left alone while that gateway runs, a sub-agent at work too", async () => {
      const owner = { stateDir: "/home/rescue", ...process_() };
      const dir = leftover(unit, { turn, owner });
      leftover(child, { turn, owner, openclawSessionKey: "agent:main:subagent:1" });
      const { calls, run } = fakeSystemctl({ [unit]: { active: true }, [child]: { active: true } });
      expect(await adoptLeftoverWorkers(pool, { run })).toEqual(nothing);
      expect(asked(calls)).toEqual([]);
      expect(pool.all()).toEqual([]);
      expect(readWorkerMeta(dir)).toMatchObject({ turn, owner });
    });

    it("waits a day for a gateway that is down, and is stopped then", async () => {
      const dir = leftover(unit, { turn, owner: { stateDir: "/home/rescue", ...process_("1") } });
      const { calls, run } = fakeSystemctl({ [unit]: { active: true } });
      expect(await adoptLeftoverWorkers(pool, { run })).toEqual(nothing);
      expect(asked(calls)).toEqual([]);

      const old = new Date(Date.now() - 25 * 60 * 60_000);
      fs.utimesSync(dir, old, old);
      expect(await adoptLeftoverWorkers(pool, { run })).toEqual({ ...nothing, removed: 1 });
      expect(asked(calls)).toEqual([["stop", "--no-block", unit]]);
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("is taken over once the process of this state folder that has it is gone", async () => {
      const stateDir = fs.realpathSync(runtimeDir);
      const dir = leftover(unit, { turn, owner: { stateDir, ...process_() } });
      const { calls, run } = fakeSystemctl({ [unit]: { active: true } });
      expect(await adoptLeftoverWorkers(pool, { run })).toEqual({ ...nothing, deferred: [unit] });
      expect(asked(calls)).toEqual([]);

      writeWorkerMeta(dir, meta(unit, { turn, owner: { stateDir, ...process_("1") } }));
      const second = await adoptLeftoverWorkers(pool, { run });
      expect(second).toEqual({ adopted: 1, pendingTurns: 1, removed: 0 });
      expect(readWorkerMeta(dir)?.owner).toMatchObject({ stateDir, pid: process.pid });
    });
  });

  // FORK 2026-12-23 (bug-log `stop-does-not-reach-claude`): a gateway that was killed leaves its claudes on pipes at work.
  it("stops a worker on pipes whose gateway is gone, and no other", async () => {
    const nobody = 4_194_305; // above every process id there can be
    const lost = `tinkerclaw-worker-${nobody}-a1-p1`;
    const onFiles = `tinkerclaw-worker-${nobody}-a2-p2`; // its folder is in the runtime folder of another gateway
    const { calls, run } = fakeSystemctl({});
    const listed = [lost, `tinkerclaw-worker-${process.pid}-a3-p3`, onFiles];
    await adoptLeftoverWorkers(pool, {
      run: async (args) => {
        if (args[0] === "list-units") {
          const lines = listed.map((unit) => `${unit}.service loaded active running claude\n`);
          return { ok: true, stdout: lines.join("") };
        }
        return args[0] === "show" && args.includes(onFiles)
          ? { ok: true, stdout: `Environment=TC_WORKER_DIR=/elsewhere/${onFiles}\n` }
          : run(args);
      },
    });
    expect(calls.filter((c) => c[0] !== "show")).toEqual([["stop", "--no-block", lost]]);
  });

  // FORK 2026-12-22 (bug id stop-lost-at-restart): the gateway goes before the signal of a Stop is through. The next one thawed
  // the turn and went on with the work the user had stopped.
  describe("a turn the user stopped in the last moment of the gateway", () => {
    const unit = "tinkerclaw-worker-go";
    const tab = "agent:main:tinker:go";
    const turn = { startOffset: 0, startedAt: 1 };

    it("does not go on", async () => {
      const dir = leftover(unit, { turn, frozenAt: 5 }, MESSAGE_START);
      const { calls, run } = fakeSystemctl({ [unit]: { active: true, frozen: true } });
      const slow: UnitCommand = (args) =>
        args[0] === "show" || args[0] === "list-units" ? run(args) : new Promise(() => {});
      const last = new SessionWorkerPool();
      await adoptLeftoverWorkers(last, { run: slow });
      (last.get("tinker-sp-go") as ClaudeCodeWorker).kill("SIGTERM", "stopped by the user");
      last.killAll(); // the gateway goes
      reattachRegistry().pending.clear();

      const report = await adoptLeftoverWorkers(pool, { run });
      expect(report).toEqual({ adopted: 0, pendingTurns: 0, removed: 1 });
      expect(reattachRegistry().pending.has(tab)).toBe(false);
      expect(calls.filter((c) => c[0] !== "show").map((c) => c.join(" "))).toEqual([
        `kill --signal=SIGKILL ${unit}`, // never thawed: it would do some of the work before the signal reached it
        `stop --no-block ${unit}`,
      ]);
      expect(fs.existsSync(dir)).toBe(false);
    });

    it("does not show its answer either", async () => {
      leftover(unit, { turn, toldToGo: true }, MESSAGE_START + RESULT);
      const { run } = fakeSystemctl({ [unit]: { active: false } });
      const report = await adoptLeftoverWorkers(pool, { run });
      expect(report).toEqual({ adopted: 0, pendingTurns: 0, removed: 1 });
    });

    it("is still reported to the parent when it was a sub-agent's", async () => {
      const child = "agent:main:subagent:1a2b3c4d-4444-4555-8666-d88899990000";
      leftover(unit, { turn, toldToGo: true, openclawSessionKey: child });
      const { run } = fakeSystemctl({ [unit]: { active: true } });
      expect((await adoptLeftoverWorkers(pool, { run })).removed).toBe(1);
      expect(reattachRegistry().endedSubagentTurns?.has(child)).toBe(true);
    });
  });

  // FORK 2026-12-22 (bug id stop-lost-at-restart): in the first seconds of a gateway a Stop finds no run, so core asks the bridge.
  // The turn went on as soon as recovery's run or the next prompt took it.
  describe("a turn the user stops before any run has taken it", () => {
    const unit = "tinkerclaw-worker-ns";
    const tab = "agent:main:tinker:ns";
    const turn = { startOffset: 0, startedAt: 1 };
    const asked = (calls: string[][]) =>
      calls.filter((c) => c[0] !== "show").map((c) => c.join(" "));
    beforeEach(() => __resetAdoptionScanForTest());
    afterEach(() => __resetAdoptionScanForTest());

    it.each([
      ["frozen", { active: true, frozen: true }, "SIGKILL"],
      ["running, after a crash of the gateway", { active: true }, "SIGTERM"],
    ])("is ended as it is: %s", async (_how, state, signal) => {
      const dir = leftover(unit, { turn }, MESSAGE_START);
      const { calls, run } = fakeSystemctl({ [unit]: state });
      armAdoptionScan(() => pool, { run });
      await ensureAdoptionScan();
      expect(reattachRegistry().pending.has(tab)).toBe(true);

      reattachRegistry().stop?.(tab);
      expect(reattachRegistry().pending.has(tab)).toBe(false); // recovery finds nothing to go on with
      expect(pool.all()).toEqual([]); // and the next prompt gets a new worker
      await waitFor(() => asked(calls).length > 0);
      expect(asked(calls)).toEqual([`kill --signal=${signal} ${unit}`]);
      expect(readWorkerMeta(dir)?.toldToGo).toBe(true); // for the next gateway, should this one go now
      fs.appendFileSync(path.join(dir, "out"), RESULT); // its last words, which nobody waits for
      fs.writeFileSync(path.join(dir, "exit"), "137");
      await waitFor(() => !fs.existsSync(dir));
    });

    it("is not taken back by a scan that comes after the Stop; its idle worker is", async () => {
      const dir = leftover(unit, { turn });
      const { calls, run } = fakeSystemctl({ [unit]: { active: true, frozen: true } });
      armAdoptionScan(() => pool, { run });
      reattachRegistry().stop?.(tab);
      expect(await ensureAdoptionScan()).toEqual({ adopted: 0, pendingTurns: 0, removed: 1 });
      expect(asked(calls)).toEqual([`kill --signal=SIGKILL ${unit}`, `stop --no-block ${unit}`]);
      expect(fs.existsSync(dir)).toBe(false);

      leftover(unit);
      expect((await adoptLeftoverWorkers(pool, { run })).adopted).toBe(1);
    });

    it("CONTROL: is its run's to stop once one has it, and a Stop in another tab does not touch it", async () => {
      leftover(unit, { turn });
      const { calls, run } = fakeSystemctl({ [unit]: { active: true, frozen: true } });
      armAdoptionScan(() => pool, { run });
      await ensureAdoptionScan();
      reattachRegistry().stop?.("agent:main:tinker:other");
      expect(reattachRegistry().pending.get(tab)?.state).toBe("pending");
      markReattachClaimed(tab);
      reattachRegistry().stop?.(tab);
      expect(pool.get("tinker-sp-ns")?.hasPendingTurn()).toBe(true);
      expect(asked(calls)).toEqual([]);
    });
  });

  // FORK 2026-10-01 (TINKER_UI_DESIGN_BIBLE/bug-log.md [chat-divergence], cause 4): the run that
  // takes a frozen turn has a NEW id and the worker replays the turn from its first byte. Unless that
  // run names the turn, the webchat cannot tie the replay to the prompt it already shows, and a
  // history fill writes the turn's rows a second time (tinker-ui live-continuation.ts ResumedTurn).

  it("records the run a turn belongs to in meta.json, beside the turn's start", async () => {
    const dir = leftover("tinkerclaw-worker-jj");
    const { run } = fakeSystemctl({ "tinkerclaw-worker-jj": { active: true } });
    await adoptLeftoverWorkers(pool, { run });
    const worker = pool.get("tinker-sp-jj") as ClaudeCodeWorker;

    const turn = worker.send({ userText: "go", runId: "run-before-restart" });
    await waitFor(() => readWorkerMeta(dir)?.turn != null);
    expect(readWorkerMeta(dir)?.turn).toMatchObject({
      startOffset: 0,
      runId: "run-before-restart",
    });

    fs.appendFileSync(path.join(dir, "out"), RESULT);
    await expect(turn).resolves.toMatchObject({ type: "result" });
    expect(readWorkerMeta(dir)?.turn).toBeNull();
  });

  it("an adopted turn names its run and its start; one an older gateway left names its start", async () => {
    const recorded: WorkerTurnMetaWithRun = {
      startOffset: 0,
      startedAt: 1_234,
      runId: "run-frozen",
    };
    leftover("tinkerclaw-worker-ll", { turn: recorded });
    leftover("tinkerclaw-worker-mm", { turn: { startOffset: 0, startedAt: 5_678 } });
    const { run } = fakeSystemctl({
      "tinkerclaw-worker-ll": { active: true, frozen: true },
      "tinkerclaw-worker-mm": { active: true, frozen: true },
    });
    await adoptLeftoverWorkers(pool, { run });

    const named = pool.get("tinker-sp-ll") as ClaudeCodeWorker;
    expect(named.frozenTurn()).toEqual({ runId: "run-frozen", startedAt: 1_234 });
    expect(resumedTurnFields(named.frozenTurn())).toEqual({
      resumesRunId: "run-frozen",
      resumesTurnStartedAt: 1_234,
    });
    const older = pool.get("tinker-sp-mm") as ClaudeCodeWorker;
    expect(resumedTurnFields(older.frozenTurn())).toEqual({ resumesTurnStartedAt: 5_678 });
    // No frozen turn, nothing to name: every other run's events are unchanged.
    expect(resumedTurnFields(null)).toEqual({});
    expect(resumedTurnFields({ runId: "", startedAt: Number.NaN })).toEqual({});
  });

  it("the run that takes a frozen turn names it on its lifecycle start and on its later events", async () => {
    const recorded: WorkerTurnMetaWithRun = {
      startOffset: 0,
      startedAt: 1_234,
      runId: "run-frozen",
    };
    leftover(
      "tinkerclaw-worker-nn",
      { turn: recorded, model: "claude-opus-5" },
      MESSAGE_START + RESULT,
    );
    const { run } = fakeSystemctl({ "tinkerclaw-worker-nn": { active: true, frozen: true } });
    const shared = getPool();
    await adoptLeftoverWorkers(shared, { run });

    const starts: Array<Record<string, unknown>> = [];
    const efforts: Array<Record<string, unknown>> = [];
    const unsubscribe = onAgentEvent((event) => {
      if (event.runId !== "run-after-restart") {
        return;
      }
      if (event.stream === "lifecycle" && event.data.phase === "start") {
        starts.push(event.data);
      } else if (event.stream === "effort") {
        efforts.push(event.data);
      }
    });
    try {
      const stream = await createClaudeCodeStreamFn()(
        { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5" } as never,
        {
          systemPrompt: "reattach naming test",
          messages: [{ role: "user", content: "hi" }],
        } as never,
        {
          __openclawRunId: "run-after-restart",
          __openclawSessionKey: "agent:main:tinker:nn",
          // boot recovery's promptless continue (attempt.ts continueFromTranscript)
          __openclawContinuation: { fallbackText: "resume" },
        } as never,
      );
      await stream.result();
    } finally {
      unsubscribe();
      shared.killAll();
    }
    const named = { resumesRunId: "run-frozen", resumesTurnStartedAt: 1_234 };
    expect(starts).toEqual([expect.objectContaining(named)]);
    // ...and on the run's later events, for a page that reconnected after the start.
    expect(efforts.length).toBeGreaterThan(0);
    for (const data of efforts) {
      expect(data).toMatchObject(named);
    }
  });

  it("CONTROL: a run that takes no frozen turn names none, and records its own run with its turn", async () => {
    const dir = leftover("tinkerclaw-worker-oo", { model: "claude-opus-5" });
    const cli = fakeCli(dir);
    const { run } = fakeSystemctl({ "tinkerclaw-worker-oo": { active: true } });
    const shared = getPool();
    await adoptLeftoverWorkers(shared, { run });

    const seen: Array<Record<string, unknown>> = [];
    const unsubscribe = onAgentEvent((event) => {
      if (
        event.runId === "run-ordinary" &&
        (event.stream === "lifecycle" || event.stream === "effort")
      ) {
        seen.push(event.data);
      }
    });
    try {
      const stream = await createClaudeCodeStreamFn()(
        { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5" } as never,
        {
          systemPrompt: "reattach naming control",
          messages: [{ role: "user", content: "hi" }],
        } as never,
        { __openclawRunId: "run-ordinary", __openclawSessionKey: "agent:main:tinker:oo" } as never,
      );
      await waitFor(() => {
        cli.answerControls();
        const turn = readWorkerMeta(dir)?.turn as WorkerTurnMetaWithRun | null | undefined;
        return turn?.runId === "run-ordinary";
      });
      fs.appendFileSync(path.join(dir, "out"), RESULT);
      await stream.result();
    } finally {
      cli.close();
      unsubscribe();
      shared.killAll();
    }
    expect(seen.filter((data) => data.phase === "start")).toHaveLength(1);
    for (const data of seen) {
      expect(data).not.toHaveProperty("resumesRunId");
      expect(data).not.toHaveProperty("resumesTurnStartedAt");
    }
  });
});
