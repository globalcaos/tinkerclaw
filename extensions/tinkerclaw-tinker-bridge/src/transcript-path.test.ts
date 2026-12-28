import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  encodeProjectDir,
  isTranscriptOversized,
  resolveTranscriptPath,
  transcriptExists,
} from "./transcript-path.js";

describe("encodeProjectDir", () => {
  it("replaces every non-alphanumeric char with '-' (matches claude-cli layout)", () => {
    // Verified against the live host layout:
    // /home/user/.openclaw -> -home-user--openclaw
    expect(encodeProjectDir("/home/user/.openclaw")).toBe("-home-user--openclaw");
  });

  it("collapses nothing — each separator/dot is its own dash", () => {
    expect(encodeProjectDir("/a.b/c")).toBe("-a-b-c");
  });
});

describe("resolveTranscriptPath", () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tp-home-"));
    vi.spyOn(os, "homedir").mockReturnValue(tmpHome);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it("builds ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl", () => {
    const p = resolveTranscriptPath("/work/dir", "abc-123");
    expect(p).toBe(path.join(tmpHome, ".claude", "projects", "-work-dir", "abc-123.jsonl"));
  });

  // FORK 2026-12-22: claude-cli names the folder after the directory it finds itself in, and getcwd() never answers
  // with a symlink. Under the symlink's name no transcript was ever found, so every cold start began a new session.
  it("looks under the real directory when the cwd is a symlink to it", () => {
    const real = path.join(tmpHome, "work");
    fs.mkdirSync(real);
    const link = path.join(tmpHome, "current");
    fs.symlinkSync(real, link);
    const seenByChild = spawnSync(process.execPath, ["-p", "process.cwd()"], { cwd: link });
    const cwdOfChild = seenByChild.stdout.toString().trim();
    expect(resolveTranscriptPath(link, "s1")).toBe(
      path.join(tmpHome, ".claude", "projects", encodeProjectDir(cwdOfChild), "s1.jsonl"),
    );
  });

  it("resolves a relative cwd to absolute before encoding", () => {
    const expectedEncoded = encodeProjectDir(path.resolve("rel/sub"));
    const p = resolveTranscriptPath("rel/sub", "s1");
    expect(p).toBe(path.join(tmpHome, ".claude", "projects", expectedEncoded, "s1.jsonl"));
  });

  it("encodes the symlink's target, the directory claude-cli actually writes under", () => {
    // 2026-12-22: `~/.openclaw/jarvis-workspace` was a symlink to `~/.openclaw/workspace`; claude wrote under the
    // target and every resume guard looked under the link, so 40 of 40 resumes in two days started fresh.
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "tp-real-"));
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    try {
      const p = resolveTranscriptPath(link, "s2");
      const expectedEncoded = encodeProjectDir(fs.realpathSync(real));
      expect(p).toBe(path.join(tmpHome, ".claude", "projects", expectedEncoded, "s2.jsonl"));
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(real, { recursive: true, force: true });
    }
  });
});

describe("isTranscriptOversized", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-size-"));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns true when file size strictly exceeds maxBytes", () => {
    const f = path.join(tmpDir, "big.jsonl");
    fs.writeFileSync(f, Buffer.alloc(1024));
    expect(isTranscriptOversized(f, 1023)).toBe(true);
  });

  it("returns false when file size equals maxBytes (strict >)", () => {
    const f = path.join(tmpDir, "exact.jsonl");
    fs.writeFileSync(f, Buffer.alloc(1000));
    expect(isTranscriptOversized(f, 1000)).toBe(false);
  });

  it("returns false (fail-open) for a missing file", () => {
    expect(isTranscriptOversized(path.join(tmpDir, "nope.jsonl"), 1)).toBe(false);
  });
});

describe("transcriptExists (dead-resume guard)", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-exists-"));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns true for a present transcript", () => {
    const f = path.join(tmpDir, "live.jsonl");
    fs.writeFileSync(f, "{}\n");
    expect(transcriptExists(f)).toBe(true);
  });

  it("returns true for an empty-but-present transcript", () => {
    const f = path.join(tmpDir, "empty.jsonl");
    fs.writeFileSync(f, "");
    expect(transcriptExists(f)).toBe(true);
  });

  // The live wedge: `claude --resume <id>` on a deleted transcript exits 1 with
  // "No conversation found with session ID" and mutes the brain permanently.
  it("returns false for a missing transcript (fail-fresh, NOT fail-open)", () => {
    expect(transcriptExists(path.join(tmpDir, "deleted.jsonl"))).toBe(false);
  });

  it("returns false for a directory standing where the transcript should be", () => {
    const d = path.join(tmpDir, "weird.jsonl");
    fs.mkdirSync(d);
    expect(transcriptExists(d)).toBe(false);
  });

  it("returns false when a parent of the path is a file", () => {
    const f = path.join(tmpDir, "file");
    fs.writeFileSync(f, "");
    expect(transcriptExists(path.join(f, "inside.jsonl"))).toBe(false);
  });

  // FORK 2026-12-22: "could not look" is not "gone". The caller drops every binding of a missing transcript.
  it.each(["EIO", "EACCES", "ESTALE", "EMFILE"])("does not call it missing on %s", (code) => {
    const f = path.join(tmpDir, "live.jsonl");
    fs.writeFileSync(f, "{}\n");
    const stat = vi.spyOn(fs, "statSync").mockImplementation(() => {
      throw Object.assign(new Error(`${code}: stat '${f}'`), { code });
    });
    try {
      expect(transcriptExists(f)).toBe(true);
    } finally {
      stat.mockRestore();
    }
  });
});
