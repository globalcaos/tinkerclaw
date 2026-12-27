import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forgetVerifiedSessionFile } from "../agents/session-file-repair.js";
import { getRuntimeConfig } from "../config/io.js";
import { loadCombinedSessionStoreForGateway } from "../config/sessions/combined-store-gateway.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { forgetForensicSessionFile } from "../forensic/dump-writer.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { onSessionAnswersSuperseded } from "../sessions/transcript-events.js";
import { forgetTranscriptOpenCache } from "../sessions/transcript-open-incremental.js";
import {
  forgetClaudeCliTranscript,
  resolveClaudeCliBindingSessionId,
} from "./cli-session-history.claude.js";
import { resolveSessionKeyForTranscriptFile } from "./session-transcript-key.js";
import { forgetRewrittenTranscript } from "./session-utils.fs.js";
import { listOpenclawSessionIdsForTinkerBridgeCliSession } from "./tinker-bridge-session-map.js";

/** Both caches a rewritten transcript can sit in: the gateway's own (read cache + index) and the Claude CLI one. */
export function forgetEverywhere(filePath: string): void {
  forgetRewrittenTranscript(filePath);
  forgetClaudeCliTranscript(filePath);
  // turn 21: a forensic session file is rewritten whole from memory on the next dump; drop it so that dump reads disk
  forgetForensicSessionFile(filePath);
  forgetVerifiedSessionFile(filePath);
  // FORK 2026-12-25 (s20): the run-side open keeps a parse of big transcripts.
  forgetTranscriptOpenCache(filePath);
}

/**
 * The session keys that show `filePath`: the gateway's own transcript (agents/<id>/sessions), or a Claude Code
 * transcript (~/.claude/projects/<dir>/<cli session id>.jsonl) that a session imports.
 *
 * FORK 2026-11-29 (turn 21): a Tinker chat run by Claude Code (the Amazon tab) is linked to its transcript in the
 * bridge's session map, not in the session store. The store carries a binding only for a session the gateway
 * launched through claude-cli itself, and on the reference install no entry has one (0 of 528). A lookup through
 * the store alone named no chat, so a rewrite of the Claude Code copy raised no event. Both are asked now.
 * `deps` is for tests.
 */
export function sessionKeysForTranscript(
  filePath: string,
  deps: { store?: Record<string, SessionEntry>; homeDir?: string } = {},
): string[] {
  const isClaudeCode =
    filePath.includes(`${path.sep}.claude${path.sep}projects${path.sep}`) &&
    filePath.endsWith(".jsonl");
  if (!isClaudeCode) {
    const own = resolveSessionKeyForTranscriptFile(filePath);
    return own ? [own] : [];
  }
  const cliId = path.basename(filePath, ".jsonl");
  const bridged = new Set(
    listOpenclawSessionIdsForTinkerBridgeCliSession({ cliSessionId: cliId, homeDir: deps.homeDir }),
  );
  const store = deps.store ?? loadCombinedSessionStoreForGateway(getRuntimeConfig()).store;
  return Object.entries(store)
    .filter(
      ([, entry]) =>
        resolveClaudeCliBindingSessionId(entry) === cliId ||
        (typeof entry?.sessionId === "string" && bridged.has(entry.sessionId)),
    )
    .map(([key]) => key);
}

/**
 * FORK 2026-11-29 (secret keeper turn 20) — redaction must reach an open page.
 *
 * The scrubber rewrites old transcript lines IN PLACE (a pasted key becomes `[[SECRET:…]]`, same
 * length). Nothing told the gateway or the page: the gateway's parsed rows (the read cache and the
 * TranscriptIndex under it) kept the old text, and a page only asks for rows after its last seq, so
 * The owner saw his pasted Amazon codes on an open tab long after the file was clean.
 *
 * The scrubber now appends one line per rewritten transcript to `<keeper state>/rewritten.jsonl`
 * (`{"t": "...Z", "path": "/abs/file.jsonl"}`; a path, never a value). This watcher reads what was
 * appended since its last look, drops the gateway's parsed rows for each file (the next read is a
 * full build under a new epoch), and broadcasts `session.redacted {sessionKey}` so every open page
 * re-reads that session and replaces the rows it holds (tinker-ui redaction-refresh.ts).
 *
 * A poll, not fs.watch: one stat every POLL_MS of a file in the user's own state folder; the page
 * target is "within about a minute of the rewrite", and a watcher would add a handle per restart.
 * Starts at the file's current end: rewrites before this gateway started are already in the
 * fresh caches of this process, and every page re-reads its history on reconnect.
 */

export const POLL_MS = 10_000;
/** Turn 23: one info line per session.redacted sent (the master could not tell from the log whether one went out). */
export const rewriteWatchLog = createSubsystemLogger("gateway/rewrite-watch");
const MAX_READ = 1_000_000; // a burst of rewrites is a few KB; a larger tail is read in steps

export function rewriteSignalPath(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.KEEPER_REWRITE_SIGNAL ||
    path.join(os.homedir(), ".local", "state", "keeper", "rewritten.jsonl")
  );
}

/** Pure: the transcript paths named by complete lines of `text` (a partial last line is left for later). */
export function parseRewriteLines(text: string): { paths: string[]; consumed: number } {
  const end = text.lastIndexOf("\n");
  if (end < 0) {
    return { paths: [], consumed: 0 };
  }
  const paths: string[] = [];
  for (const line of text.slice(0, end).split("\n")) {
    try {
      const rec = JSON.parse(line) as { path?: unknown };
      if (typeof rec.path === "string" && path.isAbsolute(rec.path)) {
        paths.push(rec.path);
      }
    } catch {
      /* a malformed line is skipped, never fatal */
    }
  }
  return { paths: [...new Set(paths)], consumed: Buffer.byteLength(text.slice(0, end + 1)) };
}

export type RewriteWatchDeps = {
  broadcast: (event: string, payload: unknown) => void;
  forget?: (filePath: string) => void;
  keysOf?: (filePath: string) => string[];
  signalPath?: string;
};

/** One look at the signal file from `offset`. Returns the new offset. Exported for tests. */
export function pollRewrites(offset: number, deps: RewriteWatchDeps): number {
  const file = deps.signalPath ?? rewriteSignalPath();
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return 0; // not there yet: start from its beginning when it appears
  }
  if (size < offset) {
    offset = 0; // truncated or replaced
  }
  if (size === offset) {
    return offset;
  }
  const len = Math.min(size - offset, MAX_READ);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, len, offset);
  } finally {
    fs.closeSync(fd);
  }
  const { paths, consumed } = parseRewriteLines(buf.toString("utf8"));
  const forget = deps.forget ?? forgetEverywhere;
  const keysOf = deps.keysOf ?? sessionKeysForTranscript;
  const keys = new Map<string, number>(); // session key -> rewritten files that show in it
  for (const p of paths) {
    forget(p);
    for (const key of keysOf(p)) {
      keys.set(key, (keys.get(key) ?? 0) + 1);
    }
  }
  for (const [sessionKey, files] of keys) {
    deps.broadcast("session.redacted", { sessionKey });
    rewriteWatchLog.info(`session.redacted sent: session=${sessionKey} files=${files}`);
  }
  return offset + consumed;
}

/** Start the poll. Returns its stop. */
export function startTranscriptRewriteWatch(deps: RewriteWatchDeps): () => void {
  const file = deps.signalPath ?? rewriteSignalPath();
  let offset = 0;
  try {
    offset = fs.statSync(file).size;
  } catch {
    offset = 0;
  }
  const timer = setInterval(() => {
    try {
      offset = pollRewrites(offset, { ...deps, signalPath: file });
    } catch (err) {
      console.error("transcript-rewrite-watch: poll failed", err);
    }
  }, POLL_MS);
  timer.unref?.();
  const stopSuperseded = onSessionAnswersSuperseded((sessionKey) => {
    deps.broadcast("session.redacted", { sessionKey });
    rewriteWatchLog.info(`session.redacted sent: session=${sessionKey} reason=answers-superseded`);
  });
  return () => {
    clearInterval(timer);
    stopSuperseded();
  };
}
