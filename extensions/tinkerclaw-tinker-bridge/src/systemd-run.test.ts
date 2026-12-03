import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canStartSystemdUnit,
  isExecutableOnPath,
  setSystemdUnitAnswerForTest,
} from "./systemd-run.js";

// FORK 2026-12-02 — TINKER_UI_DESIGN_BIBLE/bug-log.md `bridge-no-systemd`: the one question a worker
// start asks about the machine. The directories are fixtures, so the host's own systemd-run (or its
// absence) decides nothing here.

let dir: string;
let previousPath: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-systemd-run-"));
  previousPath = process.env.PATH;
  setSystemdUnitAnswerForTest(null);
});

afterEach(() => {
  process.env.PATH = previousPath;
  setSystemdUnitAnswerForTest(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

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
});

describe("canStartSystemdUnit", () => {
  it("looks at PATH once per process and keeps the answer", () => {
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
});
