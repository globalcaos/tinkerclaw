/**
 * FORK 2026-12-09 (gateway RAM, megachat root lane): pi's `SessionManager.open` with one parse of
 * the file instead of two. Kept apart from transcript-tail.ts, which stays free of pi (config code
 * loads pi lazily).
 */
import fs from "node:fs";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { probeTranscriptHeaderCwd, transcriptTailStats } from "./transcript-tail.js";

type SessionManagerCtor = {
  new (cwd: string, sessionDir: string, sessionFile: string, persist: boolean): SessionManager;
  prototype?: { setSessionFile?: unknown };
};

/**
 * `SessionManager.open(file, sessionDir, cwdOverride)`, same instance, ONE whole-file parse: pi's
 * static `open` parses the whole file only to read the header's cwd, then its constructor parses
 * it again. The cwd comes from the first line here. Whatever the first line cannot settle (and any
 * SessionManager that is not pi's class, such as a test double) goes to pi's `open`.
 */
export function openSessionManagerOnce(
  sessionFile: string,
  sessionDir?: string,
  cwdOverride?: string,
): SessionManager {
  const Ctor = SessionManager as unknown as SessionManagerCtor;
  if (typeof Ctor !== "function" || typeof Ctor.prototype?.setSessionFile !== "function") {
    return SessionManager.open(sessionFile, sessionDir, cwdOverride);
  }
  let cwd = cwdOverride;
  if (cwd === undefined) {
    const probe = fs.existsSync(sessionFile)
      ? probeTranscriptHeaderCwd(sessionFile)
      : { settled: true as const, cwd: undefined };
    if (!probe.settled) {
      return SessionManager.open(sessionFile, sessionDir, cwdOverride);
    }
    cwd = probe.cwd ?? process.cwd();
  }
  transcriptTailStats.opensOnce++;
  return new Ctor(cwd, sessionDir ?? path.resolve(sessionFile, ".."), sessionFile, true);
}
