import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WORKER_SECRET_ENV_KEYS,
  WORKER_SHELL,
  writeWorkerSecretFiles,
} from "./worker-transport.js";

// FORK 2026-12-08 (bug-log `worker-tc-rpc-never-armed`): on the file transport a worker's
// credentials reach claude through 0600 files in its private dir, which the unit's shell exports
// and deletes, instead of `--setenv`, where they sat in the unit's properties for its whole life.

const here = path.dirname(fileURLToPath(import.meta.url));
const dirs: string[] = [];

function workerDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-worker-secrets-"));
  fs.chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("writeWorkerSecretFiles", () => {
  it("moves each credential into a 0600 file and out of the env, and leaves the rest", () => {
    const dir = workerDir();
    const env: NodeJS.ProcessEnv = {
      TC_MCP_TOKEN: "tcw1.Y2hhdA.mac",
      CLAUDE_CODE_OAUTH_TOKEN: "seat-token-fixture",
      TC_RPC_URL: "http://127.0.0.1:1/tinker-bridge/rpc",
      PATH: "/usr/bin",
    };
    const result = writeWorkerSecretFiles(dir, env);
    expect(result).toEqual({ moved: ["TC_MCP_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"], failed: [] });
    expect(env).toEqual({ TC_RPC_URL: "http://127.0.0.1:1/tinker-bridge/rpc", PATH: "/usr/bin" });
    for (const key of result.moved) {
      const file = path.join(dir, `secret.${key}`);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(path.join(dir, "secret.TC_MCP_TOKEN"), "utf8")).toBe("tcw1.Y2hhdA.mac");
  });

  it("keeps in the env what a file cannot carry or cannot be written", () => {
    const env: NodeJS.ProcessEnv = { TC_MCP_TOKEN: "a\nb", OPENCLAW_GATEWAY_TOKEN: "t" };
    const result = writeWorkerSecretFiles(path.join(os.tmpdir(), "no-such-worker-dir-x9"), env);
    expect(result).toEqual({ moved: [], failed: ["TC_MCP_TOKEN", "OPENCLAW_GATEWAY_TOKEN"] });
    expect(env).toEqual({ TC_MCP_TOKEN: "a\nb", OPENCLAW_GATEWAY_TOKEN: "t" });
  });

  it("covers the worker token, a seat's login and a forwarded gateway token", () => {
    expect([...WORKER_SECRET_ENV_KEYS].toSorted()).toEqual([
      "CLAUDE_CODE_OAUTH_TOKEN",
      "OPENCLAW_GATEWAY_TOKEN",
      "TC_MCP_TOKEN",
    ]);
  });
});

describe("the unit's shell", () => {
  // FORK 2026-12-22: a full tmpfs stops the write in the middle. The intact value went with --setenv, and the shell then
  // exported the half that was in the file over it.
  it("does not put a half-written credential file over the intact value in the env", () => {
    const dir = workerDir();
    expect(spawnSync("mkfifo", ["-m", "600", path.join(dir, "in")]).status).toBe(0);
    const env: NodeJS.ProcessEnv = { TC_MCP_TOKEN: "tcw1.Y2hhdA.mac" };
    const real = fs.writeFileSync;
    const write = vi.spyOn(fs, "writeFileSync").mockImplementationOnce((file) => {
      real(file, "tcw1.Y2");
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    });
    try {
      expect(writeWorkerSecretFiles(dir, env)).toEqual({ moved: [], failed: ["TC_MCP_TOKEN"] });
    } finally {
      write.mockRestore();
    }
    const run = spawnSync(
      "/bin/sh",
      ["-c", WORKER_SHELL, "tc-worker", "/bin/sh", "-c", 'printf %s "$TC_MCP_TOKEN"'],
      { env: { PATH: process.env.PATH, TC_WORKER_DIR: dir, ...env }, timeout: 10_000 },
    );
    expect(run.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "out"), "utf8")).toBe("tcw1.Y2hhdA.mac");
  });

  it("exports each secret file to the command it runs, deletes the files, and still records the exit", () => {
    const dir = workerDir();
    const fifo = path.join(dir, "in");
    expect(spawnSync("mkfifo", ["-m", "600", fifo]).status).toBe(0);
    const env: NodeJS.ProcessEnv = {
      TC_MCP_TOKEN: "tcw1.Y2hhdA.mac-with-$-and-'quote'",
      CLAUDE_CODE_OAUTH_TOKEN: "seat-token-fixture",
    };
    writeWorkerSecretFiles(dir, env);
    const run = spawnSync(
      "/bin/sh",
      [
        "-c",
        WORKER_SHELL,
        "tc-worker",
        "/bin/sh",
        "-c",
        'printf "%s|%s|%s|%s" "$TC_MCP_TOKEN" "$CLAUDE_CODE_OAUTH_TOKEN" "${f-unset}" "$(ls "$TC_WORKER_DIR" | grep -c secret)"',
      ],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TC_WORKER_DIR: dir }, timeout: 10_000 },
    );
    expect(run.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "out"), "utf8")).toBe(
      "tcw1.Y2hhdA.mac-with-$-and-'quote'|seat-token-fixture|unset|0",
    );
    expect(fs.readFileSync(path.join(dir, "exit"), "utf8")).toBe("0");
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("secret."))).toEqual([]);
  });

  it("is a no-op for a worker dir with no secret file", () => {
    const dir = workerDir();
    expect(spawnSync("mkfifo", ["-m", "600", path.join(dir, "in")]).status).toBe(0);
    const run = spawnSync(
      "/bin/sh",
      ["-c", WORKER_SHELL, "tc-worker", "/bin/sh", "-c", 'printf "[%s]" "${TC_MCP_TOKEN-unset}"'],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TC_WORKER_DIR: dir }, timeout: 10_000 },
    );
    expect(run.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "out"), "utf8")).toBe("[unset]");
  });
});

describe("the worker writes the files after the last credential is set, before the argv (source check)", () => {
  it("orders the seat token, the secret files and the --setenv list", () => {
    const worker = fs.readFileSync(path.join(here, "worker.ts"), "utf8");
    const seat = worker.indexOf("cleanEnv.CLAUDE_CODE_OAUTH_TOKEN = token;");
    const tcRpc = worker.indexOf("tcRpcEnvFor(cleanEnv, resolveTcRpcPath())");
    const moved = worker.indexOf("writeWorkerSecretFiles(secretDir, cleanEnv)");
    const argv = worker.indexOf("setenvArgs.push(`--setenv=${k}=${v}`)");
    expect(seat).toBeGreaterThan(-1);
    expect(moved).toBeGreaterThan(seat);
    expect(moved).toBeGreaterThan(tcRpc);
    expect(argv).toBeGreaterThan(moved);
  });
});
