import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, vi } from "vitest";

export function useTempSessionsFixture(prefix: string) {
  let tempDir = "";
  let storePath = "";
  let sessionsDir = "";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    sessionsDir = path.join(tempDir, "agents", "main", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    storePath = path.join(sessionsDir, "sessions.json");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  return {
    storePath: () => storePath,
    sessionsDir: () => sessionsDir,
  };
}

/**
 * `storePath` is there, but every read of it fails until a writer holds the store lock: code that
 * looks a chat up first and saves it later misses the chat, and its save can read the file again.
 * `mockRestore()` on the result makes the file readable for everyone.
 */
export function failStoreReadsUntilLocked(storePath: string) {
  const real = fs.readFileSync as unknown as (...args: unknown[]) => unknown;
  return vi.spyOn(fs, "readFileSync").mockImplementation(((...args: unknown[]) => {
    if (args[0] === storePath && !fs.existsSync(`${storePath}.lock`)) {
      throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    }
    return real(...args);
  }) as never);
}
