/**
 * FORK 2026-06-23: pure helpers for locating + sizing a claude-cli transcript.
 *
 * The claude CLI persists each conversation to
 *   ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl
 * where <encoded-cwd> is the ABSOLUTE working directory with every
 * non-alphanumeric character replaced by '-'. Verified against the live
 * layout on this host, e.g. `/home/user/.openclaw` ->
 * `-home-user--openclaw` (the leading '/' and the '.' each become '-').
 *
 * Both functions are pure / side-effect-free aside from the explicit
 * `fs.statSync` in `isTranscriptOversized`, so they unit-test trivially.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Encode an absolute path the way claude-cli names its projects/ dir:
 *  every non-alphanumeric character becomes '-'. */
export function encodeProjectDir(absCwd: string): string {
  return absCwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Resolve the transcript .jsonl path claude-cli would write/resume for a
 *  given cwd + sessionId. `cwd` is resolved to absolute first so a relative
 *  cwd encodes identically to how claude-cli (which runs --same-dir) sees it. */
export function resolveTranscriptPath(cwd: string, sessionId: string): string {
  let absCwd = path.resolve(cwd);
  try {
    // FORK 2026-12-22: claude-cli names the folder after getcwd(), which never answers with a symlink.
    absCwd = fs.realpathSync(absCwd);
  } catch {
    // no such directory: nothing to resolve
  }
  const encoded = encodeProjectDir(absCwd);
  return path.join(os.homedir(), ".claude", "projects", encoded, `${sessionId}.jsonl`);
}

/** True iff the transcript file exists AND is strictly larger than maxBytes.
 *  A missing file (ENOENT) or any stat failure returns false (NOT oversized) —
 *  callers fail open into a normal resume. */
export function isTranscriptOversized(filePath: string, maxBytes: number): boolean {
  try {
    const st = fs.statSync(filePath);
    return st.size > maxBytes;
  } catch {
    return false;
  }
}

/**
 * FORK 2026-07-27 (dead-resume guard): true iff the transcript file is present.
 *
 * `claude --resume <id>` on an id whose .jsonl is gone exits code=1 with
 * `No conversation found with session ID: <id>` BEFORE emitting a single
 * stream event. The bridge then surfaces "ended with an incomplete terminal
 * response" and — because nothing purges the dead binding — every retry
 * re-derives the same id from session-map.json. That is a PERMANENT wedge of
 * one tab, immune to changing model or effort (observed live 2026-07-27 on
 * `agent:main:tinker:mqqfw691`, resume id 04f52934-…, transcript absent from
 * every ~/.claude/projects/* dir).
 *
 * FORK 2026-12-22: only a path that is not there, or not a file, counts as missing. The caller drops every binding of
 * the id on `false`, so a stat that failed for another reason (EIO, EACCES, EMFILE) must not say it: one bad moment of
 * the disk erased a chat that was still there. Such an id is resumed. If the CLI cannot read the transcript either, it
 * gives the same "No conversation found" answer (CLI 2.1.355, file or folder without read permission), and the worker's
 * exit handler then purges the id: that costs one turn, not every turn.
 */
export function transcriptExists(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}
