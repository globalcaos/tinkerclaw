import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exitStatusToCodeSignal,
  FileChannel,
  freezeUnit,
  prepareWorkerDir,
  readUnitState,
  readUnitStates,
  readWorkerMeta,
  resolveBridgeTransport,
  signalPipeUnit,
  systemctlUser,
  thawUnit,
  type UnitCommand,
  workersRoot,
  writeWorkerMeta,
} from "./worker-transport.js";

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) {
      throw new Error("condition not met in time");
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

function fakeSystemctl(state = "ActiveState=active\nFreezerState=running\n") {
  const calls: string[][] = [];
  const run: UnitCommand = async (args) => {
    calls.push(args);
    return { ok: true, stdout: args[0] === "show" ? state : "" };
  };
  return { calls, run };
}

/** A systemctl that answers `show` for any number of units, one block each, from `states`. */
function fakeUnits(states: Record<string, string>) {
  const calls: string[][] = [];
  const sys = {
    calls,
    states,
    fail: false,
    run: (async () => ({ ok: true, stdout: "" })) as UnitCommand,
  };
  sys.run = async (args) => {
    calls.push(args);
    if (sys.fail) {
      return { ok: false, stdout: "" };
    }
    if (args[0] !== "show") {
      return { ok: true, stdout: "" };
    }
    const units = args.slice(7);
    const blocks = units.map((u) => `ActiveState=${states[u] ?? "inactive"}\nFreezerState=running`);
    return { ok: true, stdout: `${blocks.join("\n\n")}\n` };
  };
  return sys;
}

/**
 * systemd that lost track of a unit's freezer (no inotify watch on its `cgroup.events`, 2026-10-18):
 * `show` answers `props` (and the bare ControlGroup for `--value`), and the verbs in `refuse` fail.
 */
function systemdLostTrack(props: string, refuse: string[] = []) {
  const calls: string[][] = [];
  const cg = /ControlGroup=(\S+)/.exec(props)?.[1] ?? "";
  const run: UnitCommand = async (args) => {
    calls.push(args);
    if (args[0] === "show") {
      return { ok: true, stdout: args.includes("--value") ? `${cg}\n` : props };
    }
    return { ok: !refuse.includes(args[0]), stdout: "" };
  };
  return { calls, run };
}

let runtimeDir: string;
let previousRuntime: string | undefined;
let cgroupDir: string;
let previousCgroupRoot: string | undefined;
const channels: FileChannel[] = [];

/** A unit's cgroup under the fake cgroup root, its `cgroup.freeze` set to `freeze`. */
function fakeCgroup(unit: string, freeze: "0" | "1"): string {
  const cg = `/user.slice/app.slice/${unit}.service`;
  fs.mkdirSync(path.join(cgroupDir, cg), { recursive: true });
  fs.writeFileSync(path.join(cgroupDir, cg, "cgroup.freeze"), freeze);
  return cg;
}

const freezeFile = (cg: string) =>
  fs.readFileSync(path.join(cgroupDir, cg, "cgroup.freeze"), "utf8").trim();

beforeEach(() => {
  runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-transport-"));
  previousRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = runtimeDir;
  // Never the host's /sys/fs/cgroup: a test that wrote a real cgroup.freeze would freeze a real unit.
  cgroupDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-cgroup-"));
  previousCgroupRoot = process.env.TINKERCLAW_CGROUP_ROOT;
  process.env.TINKERCLAW_CGROUP_ROOT = cgroupDir;
});

afterEach(() => {
  for (const ch of channels.splice(0)) {
    ch.detach();
  }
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

describe("worker file transport", () => {
  it("defaults to the pipe, and the env var wins over the config", () => {
    const prev = process.env.TINKERCLAW_BRIDGE_TRANSPORT;
    delete process.env.TINKERCLAW_BRIDGE_TRANSPORT;
    expect(resolveBridgeTransport(undefined)).toBe("pipe");
    expect(resolveBridgeTransport("file")).toBe("file");
    process.env.TINKERCLAW_BRIDGE_TRANSPORT = "pipe";
    expect(resolveBridgeTransport("file")).toBe("pipe");
    if (prev === undefined) {
      delete process.env.TINKERCLAW_BRIDGE_TRANSPORT;
    } else {
      process.env.TINKERCLAW_BRIDGE_TRANSPORT = prev;
    }
  });

  it("reads a shell exit status as code or signal", () => {
    expect(exitStatusToCodeSignal(0)).toEqual({ code: 0, signal: null });
    expect(exitStatusToCodeSignal(1)).toEqual({ code: 1, signal: null });
    expect(exitStatusToCodeSignal(143)).toEqual({ code: null, signal: "SIGTERM" });
    expect(exitStatusToCodeSignal(137)).toEqual({ code: null, signal: "SIGKILL" });
    expect(exitStatusToCodeSignal(null)).toEqual({ code: null, signal: null });
  });

  it("reads a unit's active and freezer state", async () => {
    const { run } = fakeSystemctl("ActiveState=active\nFreezerState=frozen\n");
    expect(await readUnitState("u", run)).toEqual({ active: true, frozen: true });
    const gone = fakeSystemctl("ActiveState=inactive\nFreezerState=running\n");
    expect(await readUnitState("u", gone.run)).toEqual({ active: false, frozen: false });
  });

  it("keeps a worker's meta beside its FIFO and output files", () => {
    const dir = prepareWorkerDir("tinkerclaw-worker-t1");
    expect(fs.statSync(path.join(dir, "in")).isFIFO()).toBe(true);
    expect(readWorkerMeta(dir)).toBeNull();
    writeWorkerMeta(dir, {
      version: 1,
      unit: "tinkerclaw-worker-t1",
      sessionKey: "tinker-sp-1",
      cwd: "/",
      createdAt: 1,
      turn: { startOffset: 42, startedAt: 2 },
    });
    expect(readWorkerMeta(dir)?.turn?.startOffset).toBe(42);
  });

  // FORK 2026-12-22: without XDG_RUNTIME_DIR the workers' folder has a known name in the shared temp folder. Whoever makes
  // it first can replace the FIFO and the output files in it.
  it.each([
    ["others can write to it", (root: string) => fs.chmodSync((fs.mkdirSync(root), root), 0o777)],
    ["it is a link", (root: string) => fs.symlinkSync(fs.mkdtempSync(`${root}-`), root)],
  ])("starts no worker in a workers' folder that is not private: %s", (_why, make) => {
    vi.stubEnv("XDG_RUNTIME_DIR", "");
    vi.stubEnv("TMPDIR", runtimeDir);
    try {
      fs.chmodSync(runtimeDir, 0o777); // as /tmp is
      const root = workersRoot();
      expect(path.dirname(root)).toBe(runtimeDir);
      make(root);
      expect(() => prepareWorkerDir("tinkerclaw-worker-aa")).toThrow(root);
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("writes stdin into the FIFO, tails stdout, and exits only after the last line is read", async () => {
    const unit = "tinkerclaw-worker-t2";
    const dir = prepareWorkerDir(unit);
    const { run } = fakeSystemctl();
    const ch = FileChannel.attach(unit, dir, 0, run);
    channels.push(ch);

    // stdin reaches the FIFO (read back through a second read-write descriptor)
    const reader = fs.openSync(path.join(dir, "in"), fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    ch.stdin.write("hello\n");
    let got = "";
    await waitFor(() => {
      try {
        const b = Buffer.alloc(64);
        got += b.subarray(0, fs.readSync(reader, b)).toString();
      } catch {
        // EAGAIN: not there yet
      }
      return got === "hello\n";
    });
    fs.closeSync(reader);

    const events: string[] = [];
    ch.stdout.setEncoding("utf8");
    ch.stdout.on("data", (c: string) => events.push(`data:${c.trim()}`));
    ch.on("exit", (code, signal) => events.push(`exit:${code}:${signal}`));
    fs.appendFileSync(path.join(dir, "out"), '{"type":"a"}\n');
    await waitFor(() => events.includes('data:{"type":"a"}'));

    // the last line and the exit land together: the line must still come first
    fs.appendFileSync(path.join(dir, "out"), '{"type":"result"}\n');
    fs.writeFileSync(path.join(dir, "exit"), "143");
    await waitFor(() => events.some((e) => e.startsWith("exit")));
    expect(events).toEqual(['data:{"type":"a"}', 'data:{"type":"result"}', "exit:null:SIGTERM"]);
    expect(fs.existsSync(dir)).toBe(false);
  });

  // FORK 2026-12-22. A pipe holds 64 KiB: the end of a longer prompt waits in the gateway until the worker reads.
  // Letting go of the worker dropped it, so the CLI had half a JSON line, and what came next was added to it.
  it.each([1, 2])(
    "hands the unread end of a long prompt to the next gateway (restarts before the worker reads: %i)",
    async (restarts) => {
      const unit = "tinkerclaw-worker-t6";
      const dir = prepareWorkerDir(unit);
      const { run } = fakeSystemctl();
      // the worker's own end of the FIFO, which the unit's shell keeps open
      const worker = fs.openSync(
        path.join(dir, "in"),
        fs.constants.O_RDWR | fs.constants.O_NONBLOCK,
      );
      try {
        const prompt = `${JSON.stringify({ text: "añ€ ".repeat(40_000) })}\n`;
        let ch = FileChannel.attach(unit, dir, 0, run);
        ch.stdin.write(prompt);
        for (let i = 0; i < restarts; i++) {
          ch.detach();
          ch = FileChannel.attach(unit, dir, 0, run);
        }
        channels.push(ch);
        ch.stdin.write("next\n");

        const got: Buffer[] = [];
        const chunk = Buffer.alloc(65_536);
        await waitFor(() => {
          try {
            for (;;) {
              got.push(Buffer.from(chunk.subarray(0, fs.readSync(worker, chunk))));
            }
          } catch {
            // EAGAIN: all of it read for now
          }
          return got.at(-1)?.toString().endsWith("next\n") === true;
        });
        const lines = Buffer.concat(got).toString().split("\n");
        expect(lines.map((l) => l.length)).toEqual([prompt.length - 1, 4, 0]);
        expect(lines[0] === prompt.slice(0, -1)).toBe(true);
      } finally {
        fs.closeSync(worker);
      }
    },
  );

  // FORK 2026-12-22 (bug id stop-lost-at-restart): a frozen cgroup holds back SIGTERM. Thawed for it, the worker goes on until the
  // signal is there, with the tool call that a Stop was meant to prevent.
  it("kills a frozen worker as it is, with the one signal a freeze does not hold back", async () => {
    const unit = "tinkerclaw-worker-t9";
    const dir = prepareWorkerDir(unit);
    const { calls, run } = systemdLostTrack("ActiveState=active\nFreezerState=frozen\n", []);
    const ch = FileChannel.attach(unit, dir, 0, run);
    channels.push(ch);
    ch.frozen = true;
    ch.kill("SIGTERM");
    await waitFor(() => calls.some((c) => c[0] === "kill"));
    expect(calls).toEqual([["kill", "--signal=SIGKILL", unit]]);
  });

  // FORK 2026-12-23 (bug id stop-blocks-the-chat): SIGKILL takes its shell along, which writes the `exit`. Only the second unit check
  // saw that it was gone, up to 20 s later, and the next prompt waited.
  it.each([
    ["was frozen", true, "SIGTERM"],
    ["hung", false, "SIGKILL"],
  ] as const)(
    "a worker that %s and is killed whole has ended at once",
    async (_how, frozen, signal) => {
      const unit = "tinkerclaw-worker-t10";
      const { run } = fakeUnits({ [unit]: "active" });
      const ch = FileChannel.attach(unit, prepareWorkerDir(unit), 0, run);
      channels.push(ch);
      ch.frozen = frozen;
      const ended = vi.fn();
      ch.on("exit", ended);
      ch.kill(signal);
      await waitFor(() => ended.mock.calls.length > 0);
      expect(ended).toHaveBeenCalledWith(null, null);
    },
  );

  // FORK 2026-12-22 (bug id failed-stop-not-repeated): the pool has let go of the worker by then, so nobody else asks again.
  it("asks again when systemd did not take the stop, until it did", async () => {
    const unit = "tinkerclaw-worker-t8";
    const sys = fakeUnits({ [unit]: "active" });
    const kills: string[][] = [];
    const ch = FileChannel.attach(unit, prepareWorkerDir(unit), 0, async (args) => {
      if (args[0] !== "kill") {
        return sys.run(args);
      }
      kills.push(args);
      return { ok: kills.length === 3, stdout: "" };
    });
    channels.push(ch);
    ch.kill("SIGTERM");
    for (let i = 0; i < 5; i++) {
      await FileChannel.checkUnits();
      await new Promise((r) => setImmediate(r));
    }
    expect(kills).toEqual(Array(3).fill(["kill", "--signal=SIGTERM", unit]));
  });

  // FORK 2026-12-23 (bug-log `stop-does-not-reach-claude`): a Stop can come before systemd has the unit of a worker on pipes.
  it("ends the client of a unit that is not there yet, and then the unit that came meanwhile", async () => {
    const unit = "tinkerclaw-worker-t11";
    const calls: string[][] = [];
    const client = Object.assign(new EventEmitter(), { kill: vi.fn() });
    await signalPipeUnit(unit, client, "SIGTERM", {
      run: async (args) => {
        calls.push(args);
        return { ok: false, stdout: "" };
      },
    });
    expect(client.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(calls).toHaveLength(1);
    client.emit("exit");
    expect(calls).toEqual(Array(2).fill(["kill", "--signal=SIGTERM", unit]));
  });

  it("answers 'not ok' when systemctl cannot even be started, instead of throwing", async () => {
    // a NUL byte in an argument is one of the ways node refuses to start a child at once
    await expect(systemctlUser(["show", "bad\0unit"])).resolves.toEqual({ ok: false, stdout: "" });
  });

  // FORK 2026-12-22 (bug id prompt-rest-only-in-memory): a gateway that is killed lets go of nothing. The end of the prompt has
  // to be on disk while it waits, or the CLI gets half a line and the next prompt behind it.
  it("has the unread end of a long prompt on disk at every moment", async () => {
    const unit = "tinkerclaw-worker-t8";
    const dir = prepareWorkerDir(unit);
    const rest = path.join(dir, "in.rest");
    const worker = fs.openSync(path.join(dir, "in"), fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    try {
      const ch = FileChannel.attach(unit, dir, 0, fakeSystemctl().run);
      channels.push(ch);
      const text = `${"0123456789".repeat(20_000)}\n`;
      const prompt = Buffer.from(text);
      const chunk = Buffer.alloc(65_536);
      ch.stdin.write(text);
      let read = 0;
      while (read < prompt.length) {
        // what the pipe holds, and behind it what is on disk: together all the worker has not read
        await waitFor(() => !fs.existsSync(rest) || fs.statSync(rest).size + read < prompt.length);
        const waiting = fs.existsSync(rest) ? fs.readFileSync(rest) : Buffer.alloc(0);
        const inPipe = prompt.length - read - waiting.length;
        expect(inPipe).toBeGreaterThan(0);
        expect(inPipe).toBeLessThanOrEqual(65_536);
        expect(waiting.equals(prompt.subarray(read + inPipe))).toBe(true);
        for (let taken = 0; taken < inPipe; ) {
          taken += fs.readSync(worker, chunk);
        }
        read += inPipe;
      }
      expect(fs.existsSync(rest)).toBe(false);
    } finally {
      fs.closeSync(worker);
    }
  });

  // FORK 2026-12-22: the unit runs before the gateway tails its files, and the tail of stderr began at the file's end.
  // The CLI's "No conversation found with session ID" was lost there, and the dead id was tried again every time.
  it("reads what a new worker wrote to stderr before its files were tailed", async () => {
    const unit = "tinkerclaw-worker-t7";
    const dir = prepareWorkerDir(unit);
    const bin = path.join(runtimeDir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "systemd-run"),
      `#!/bin/sh\necho 'No conversation found with session ID: 0a1b' >> '${dir}/err'\n`,
      { mode: 0o755 },
    );
    const ch = await FileChannel.spawn({
      unit,
      dir,
      argv: [],
      cwd: "/",
      env: { PATH: `${bin}:/usr/bin:/bin` },
      run: fakeSystemctl().run,
    });
    channels.push(ch);
    let err = "";
    ch.stderr.setEncoding("utf8");
    ch.stderr.on("data", (c: string) => {
      err += c;
    });
    await waitFor(() => err.includes("No conversation found with session ID: 0a1b"));
  });

  it("reports no exit once it is detached", async () => {
    const unit = "tinkerclaw-worker-t3";
    const dir = prepareWorkerDir(unit);
    const ch = FileChannel.attach(unit, dir, 0, fakeSystemctl().run);
    channels.push(ch);

    let exited = false;
    ch.on("exit", () => {
      exited = true;
    });
    ch.detach();
    fs.writeFileSync(path.join(dir, "exit"), "0");
    await new Promise((r) => setTimeout(r, 400));
    expect(exited).toBe(false);
    expect(fs.existsSync(dir)).toBe(true); // the unit's dir stays for the next gateway
  });

  it("reads several units from one call; a failed or misaligned answer is unknown", async () => {
    const two: UnitCommand = async () => ({
      ok: true,
      stdout:
        "ActiveState=active\nFreezerState=frozen\n\nActiveState=inactive\nFreezerState=running\n",
    });
    expect(await readUnitStates(["u1", "u2"], two)).toEqual(
      new Map([
        ["u1", { active: true, frozen: true }],
        ["u2", { active: false, frozen: false }],
      ]),
    );
    expect(await readUnitStates(["u1", "u2", "u3"], two)).toBeNull();
    expect(await readUnitStates(["u1"], async () => ({ ok: false, stdout: "" }))).toBeNull();
  });

  it("checks every attached unit with ONE systemctl call, and only two real misses end a channel", async () => {
    const sys = fakeUnits({ "tinkerclaw-worker-a": "active", "tinkerclaw-worker-b": "active" });
    const a = FileChannel.attach(
      "tinkerclaw-worker-a",
      prepareWorkerDir("tinkerclaw-worker-a"),
      0,
      sys.run,
    );
    const b = FileChannel.attach(
      "tinkerclaw-worker-b",
      prepareWorkerDir("tinkerclaw-worker-b"),
      0,
      sys.run,
    );
    channels.push(a, b);
    const exits: string[] = [];
    a.on("exit", () => exits.push("a"));
    b.on("exit", () => exits.push("b"));

    await FileChannel.checkUnits();
    expect(sys.calls.filter((c) => c[0] === "show")).toEqual([
      [
        "show",
        "-p",
        "ActiveState",
        "-p",
        "FreezerState",
        "-p",
        "ControlGroup",
        "tinkerclaw-worker-a",
        "tinkerclaw-worker-b",
      ],
    ]);

    // a systemctl that fails (a timeout under load) is no answer, not a miss
    sys.states["tinkerclaw-worker-a"] = "inactive";
    sys.fail = true;
    await FileChannel.checkUnits();
    await FileChannel.checkUnits();
    sys.fail = false;
    await new Promise((r) => setTimeout(r, 600));
    expect(exits).toEqual([]);

    // two real misses in a row end that channel and only that one
    await FileChannel.checkUnits();
    await FileChannel.checkUnits();
    await waitFor(() => exits.length > 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(exits).toEqual(["a"]);
  });

  // FORK 2026-12-22: a CLI that needs more than two checks (20 s) to shut down is `deactivating`. Taken
  // for gone, its folder went while it still wrote, and the pool started a second one on its session.
  it("a unit that is still shutting down is not gone: its channel ends when the unit has ended", async () => {
    const unit = "tinkerclaw-worker-slow";
    const sys = fakeUnits({ [unit]: "deactivating" });
    const dir = prepareWorkerDir(unit);
    const channel = FileChannel.attach(unit, dir, 0, sys.run);
    channels.push(channel);
    const exits: string[] = [];
    channel.on("exit", () => exits.push(unit));

    for (let i = 0; i < 4; i++) {
      await FileChannel.checkUnits();
    }
    await new Promise((r) => setTimeout(r, 600));
    expect(exits).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);

    sys.states[unit] = "failed";
    await FileChannel.checkUnits();
    await FileChannel.checkUnits();
    await waitFor(() => exits.length > 0);
  });
});

// FORK 2026-10-18 (bible bug-log `freeze-stuck-freezing`): with the user's inotify budget spent,
// systemd could not watch a worker unit's cgroup.events, kept it at FreezerState=freezing after the
// kernel froze it, and refused its thaw. The adopted turn then waited out the 600 s idle timeout.
describe("the kernel's freezer is the truth, systemd's FreezerState only a cache", () => {
  it("reads a unit's freeze from its cgroup, not from a FreezerState systemd stopped updating", async () => {
    const cg = fakeCgroup("u", "1");
    const frozenBehindSystemd = systemdLostTrack(
      `ActiveState=active\nFreezerState=running\nControlGroup=${cg}\n`,
    );
    expect(await readUnitState("u", frozenBehindSystemd.run)).toEqual({
      active: true,
      frozen: true,
    });
    expect(frozenBehindSystemd.calls[0]).toEqual([
      "show",
      "-p",
      "ActiveState",
      "-p",
      "FreezerState",
      "-p",
      "ControlGroup",
      "u",
    ]);

    fs.writeFileSync(path.join(cgroupDir, cg, "cgroup.freeze"), "0");
    const stuckFreezing = systemdLostTrack(
      `ActiveState=active\nFreezerState=freezing\nControlGroup=${cg}\n`,
    );
    expect(await readUnitState("u", stuckFreezing.run)).toEqual({ active: true, frozen: false });
  });

  it("thaws through the cgroup when systemd refuses the thaw of a unit it left at freezing", async () => {
    const cg = fakeCgroup("u", "1");
    const sys = systemdLostTrack(
      `ActiveState=active\nFreezerState=freezing\nControlGroup=${cg}\n`,
      ["thaw"],
    );
    expect(await thawUnit("u", sys.run)).toBe(true);
    expect(freezeFile(cg)).toBe("0");
    expect(sys.calls[0]).toEqual(["thaw", "u"]); // systemd is still asked first
  });

  it("a freeze systemd never confirmed but the kernel took is a freeze; one systemd refused is written", async () => {
    // systemd wrote cgroup.freeze, then systemctl timed out waiting for an event it could not see
    const taken = fakeCgroup("a", "1");
    const timedOut = systemdLostTrack(`ActiveState=active\nControlGroup=${taken}\n`, ["freeze"]);
    expect(await freezeUnit("a", timedOut.run)).toBe(true);
    expect(freezeFile(taken)).toBe("1");

    // systemd refused before asking the kernel (a unit it believes is mid-thaw)
    const loose = fakeCgroup("b", "0");
    const refused = systemdLostTrack(`ActiveState=active\nControlGroup=${loose}\n`, ["freeze"]);
    expect(await freezeUnit("b", refused.run)).toBe(true);
    expect(freezeFile(loose)).toBe("1");
  });

  it("with no cgroup to read (another host's layout), systemd's answer stands", async () => {
    const refusing = systemdLostTrack("ActiveState=active\nFreezerState=freezing\n", [
      "thaw",
      "freeze",
    ]);
    expect(await thawUnit("u", refusing.run)).toBe(false);
    expect(await freezeUnit("u", refusing.run)).toBe(false);
    const fine = systemdLostTrack("ActiveState=active\nFreezerState=frozen\n");
    expect(await thawUnit("u", fine.run)).toBe(true);
  });

  it("a channel whose freeze systemd has lost track of is killed as it is, with no thaw to wait for", async () => {
    const unit = "tinkerclaw-worker-t4";
    const cg = fakeCgroup(unit, "1");
    const sys = systemdLostTrack(
      `ActiveState=active\nFreezerState=freezing\nControlGroup=${cg}\n`,
      ["thaw"],
    );
    const ch = FileChannel.attach(unit, prepareWorkerDir(unit), 0, sys.run);
    channels.push(ch);
    ch.frozen = true;
    expect(ch.kill("SIGTERM")).toBe(true);
    await waitFor(() => sys.calls.some((c) => c[0] === "kill"));
    expect(sys.calls.filter((c) => c[0] !== "show")).toEqual([["kill", "--signal=SIGKILL", unit]]);
    expect(freezeFile(cg)).toBe("1");
  });
});
