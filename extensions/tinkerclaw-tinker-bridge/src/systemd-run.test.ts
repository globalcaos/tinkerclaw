import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const warnings = vi.hoisted(() => [] as string[]);
vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>()),
  createSubsystemLogger: () => ({
    info: () => undefined,
    warn: (m: string) => warnings.push(m),
    error: () => undefined,
  }),
}));

import {
  canStartSystemdUnit,
  isExecutableOnPath,
  setSystemdUnitAnswerForTest,
  warnDirectStartOnce,
} from "./systemd-run.js";
import { setBridgeTransport } from "./worker-transport.js";

// FORK 2026-12-02 — TINKER_UI_DESIGN_BIBLE/bug-log.md `bridge-no-systemd`: the one question a worker
// start asks about the machine. The directories are fixtures, so the host's own systemd-run (or its
// absence) decides nothing here.

let dir: string;
let previousPath: string | undefined;
let sockets: net.Server[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-systemd-run-"));
  previousPath = process.env.PATH;
  sockets = [];
  warnings.length = 0;
  vi.stubEnv("XDG_RUNTIME_DIR", undefined);
  vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", undefined);
  setSystemdUnitAnswerForTest(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.env.PATH = previousPath;
  setSystemdUnitAnswerForTest(null);
  setBridgeTransport("pipe");
  for (const socket of sockets) {
    socket.close();
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A runtime dir holding the given sockets: `bus` (the session bus), `systemd/private` (the user manager). */
async function runtimeDir(...names: string[]): Promise<string> {
  const runtime = fs.mkdtempSync(path.join(dir, "run-"));
  for (const name of names) {
    const file = path.join(runtime, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const server = net.createServer();
    sockets.push(server);
    await new Promise<void>((resolve) => server.listen(file, resolve));
  }
  return runtime;
}

function writeProgram(mode: number): void {
  fs.writeFileSync(path.join(dir, "systemd-run"), "#!/bin/sh\n", { mode });
}

describe("isExecutableOnPath", () => {
  it("finds an executable file in any directory of PATH", () => {
    writeProgram(0o755);
    const searchPath = ["/nonexistent/first", dir].join(path.delimiter);
    expect(isExecutableOnPath("systemd-run", searchPath)).toBe(true);
  });

  it("says no when PATH has no such file, a file nobody may execute, or only a directory", () => {
    expect(isExecutableOnPath("systemd-run", dir)).toBe(false);
    expect(isExecutableOnPath("systemd-run", "")).toBe(false);
    writeProgram(0o644);
    expect(isExecutableOnPath("systemd-run", dir)).toBe(false);
    fs.rmSync(path.join(dir, "systemd-run"));
    fs.mkdirSync(path.join(dir, "systemd-run"));
    expect(isExecutableOnPath("systemd-run", dir)).toBe(false);
  });

  // The worker is spawned in the chat's workspace, and execvp reads a relative entry from there.
  it("does not count a relative PATH entry, which names another directory for the worker", () => {
    writeProgram(0o755);
    expect(isExecutableOnPath("systemd-run", path.relative(process.cwd(), dir))).toBe(false);
  });
});

describe("canStartSystemdUnit", () => {
  it("looks at PATH once per process and keeps the answer", async () => {
    vi.stubEnv("XDG_RUNTIME_DIR", await runtimeDir("bus", "systemd/private"));
    process.env.PATH = dir;
    expect(canStartSystemdUnit()).toBe(false);
    writeProgram(0o755);
    expect(canStartSystemdUnit()).toBe(false); // remembered, not looked up again
    setSystemdUnitAnswerForTest(null);
    expect(canStartSystemdUnit()).toBe(true);
  });

  it("takes a test's answer without touching PATH", () => {
    process.env.PATH = dir;
    setSystemdUnitAnswerForTest(true);
    expect(canStartSystemdUnit()).toBe(true);
    setSystemdUnitAnswerForTest(false);
    expect(canStartSystemdUnit()).toBe(false);
  });

  // FORK 2026-12-22: which sockets `systemd-run --user` needs was measured on systemd 245. With `--pipe` it speaks
  // to the session bus and to nothing else; without it, the manager's own socket is enough.
  it.each([
    { name: "nothing names a runtime dir or a bus", sockets: null, transport: "pipe" },
    { name: "the runtime dir is empty", sockets: [], transport: "pipe" },
    { name: "a bus runs without a user manager", sockets: ["bus"], transport: "pipe" },
    { name: "a bus runs without a user manager", sockets: ["bus"], transport: "file" },
    {
      name: "the manager has no bus to pipe over",
      sockets: ["systemd/private"],
      transport: "pipe",
    },
  ] as const)("says no when $name ($transport)", async ({ sockets: names, transport }) => {
    writeProgram(0o755);
    process.env.PATH = dir;
    setBridgeTransport(transport);
    if (names) {
      vi.stubEnv("XDG_RUNTIME_DIR", await runtimeDir(...names));
    }
    expect(canStartSystemdUnit()).toBe(false);
    warnDirectStartOnce();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("no systemd user manager");
    expect(warnings[0]).not.toContain("not on PATH");
  });

  it("says yes on the file transport with the manager's socket alone", async () => {
    writeProgram(0o755);
    process.env.PATH = dir;
    setBridgeTransport("file");
    vi.stubEnv("XDG_RUNTIME_DIR", await runtimeDir("systemd/private"));
    expect(canStartSystemdUnit()).toBe(true);
  });

  // `dbus-run-session`, and `dbus-launch` in a remote desktop, start a bus of their own, with no systemd on it. With
  // `--pipe` systemd-run asks there and fails, while the user's own manager runs beside it.
  it.each([
    ["an abstract address", () => "unix:abstract=/tmp/dbus-K8pypbgHN9,guid=0"],
    ["a socket elsewhere", () => "unix:path=/tmp/dbus-K8pypbgHN9,guid=0"],
    ["another socket beside the manager", (run: string) => `unix:path=${run}/session-bus,guid=0`],
  ])("says no for pipes and yes for files when the session's bus is %s", async (_name, address) => {
    writeProgram(0o755);
    process.env.PATH = dir;
    const runtime = await runtimeDir("bus", "session-bus", "systemd/private");
    vi.stubEnv("XDG_RUNTIME_DIR", runtime);
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", address(runtime));
    expect(canStartSystemdUnit("pipe")).toBe(false);
    expect(canStartSystemdUnit("file")).toBe(true);
    expect(canStartSystemdUnit()).toBe(false); // each transport keeps its own answer
  });

  it("finds the manager through the bus address when there is no runtime dir", async () => {
    writeProgram(0o755);
    process.env.PATH = dir;
    const runtime = await runtimeDir("bus", "systemd/private");
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", `unix:path=${runtime}/bus,guid=0123456789abcdef`);
    expect(canStartSystemdUnit()).toBe(true);
  });
});
