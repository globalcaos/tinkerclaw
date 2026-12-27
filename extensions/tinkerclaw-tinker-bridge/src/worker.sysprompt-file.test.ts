import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeSystemPromptFile, writeSystemPromptFile } from "./worker.js";

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-sysprompt-test-"));
  vi.stubEnv("TMPDIR", tmp);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Regression: a system prompt over 128 KB of UTF-8 on argv killed the spawn
// with E2BIG (2026-09-22). It now travels by --append-system-prompt-file.
describe("writeSystemPromptFile", () => {
  it("round-trips a prompt far beyond the 128 KB argv cap", () => {
    const prompt = "🎛️ persona ñ ".repeat(20_000); // ~340 KB of UTF-8
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(131_072);
    const file = writeSystemPromptFile("agent:main:tinker:test", prompt);
    expect(file).not.toBeNull();
    try {
      expect(fs.readFileSync(file!, "utf8")).toBe(prompt);
      expect(fs.statSync(file!).mode & 0o777).toBe(0o600);
    } finally {
      fs.unlinkSync(file!);
    }
  });

  it("drops NUL bytes exactly like the argv route", () => {
    const file = writeSystemPromptFile("k", "a\u0000b");
    try {
      expect(fs.readFileSync(file!, "utf8")).toBe("ab");
    } finally {
      fs.unlinkSync(file!);
    }
  });

  // FORK 2026-12-22: the temp folder may belong to everybody. Whoever made the one known folder in it first could replace
  // the prompt before Claude read it.
  it("never uses a folder that somebody else may have made", () => {
    const known = path.join(tmp, "tinkerclaw-sysprompt");
    fs.mkdirSync(known);
    fs.chmodSync(known, 0o777);
    const dir = path.dirname(writeSystemPromptFile("k", "the prompt")!);
    expect(dir).not.toBe(known);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(known)).toEqual([]);
  });

  it("takes its folder away with the file, and leaves the files of other workers alone", () => {
    const mine = writeSystemPromptFile("k", "mine")!;
    const other = writeSystemPromptFile("k", "other")!;
    // A worker adopted from an older gateway: its file lies in one folder with those of others.
    const shared = path.join(tmp, "tinkerclaw-sysprompt");
    fs.mkdirSync(shared, { mode: 0o700 });
    const old = path.join(shared, "old.md");
    fs.writeFileSync(old, "old");
    fs.writeFileSync(path.join(shared, "neighbor.md"), "neighbor");
    removeSystemPromptFile(mine);
    removeSystemPromptFile(old);
    expect(fs.existsSync(path.dirname(mine))).toBe(false);
    expect(fs.readFileSync(other, "utf8")).toBe("other");
    expect(fs.readdirSync(shared)).toEqual(["neighbor.md"]);
  });
});
