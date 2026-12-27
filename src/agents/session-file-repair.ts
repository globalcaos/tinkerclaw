import fs from "node:fs/promises";
import path from "node:path";
import { STREAM_ERROR_FALLBACK_TEXT } from "./stream-message-shared.js";

type RepairReport = {
  repaired: boolean;
  droppedLines: number;
  rewrittenAssistantMessages?: number;
  droppedBlankUserMessages?: number;
  rewrittenUserMessages?: number;
  backupPath?: string;
  reason?: string;
};

// Persisted assistant entries with `content: []` (written by older builds when
// a stream/provider error fired before any block was produced) are valid JSON
// but not valid for AWS Bedrock Converse replay; rewriting them on disk lets a
// poisoned session recover across gateway restarts instead of needing a fresh
// session. The sentinel text is shared with stream-message-shared.ts and
// replay-history.ts so a session repaired offline reads byte-identically to a
// live stream-error turn — that byte-identity is what makes the repair pass
// idempotent (a healed entry is then indistinguishable from a fresh one).

type SessionMessageEntry = {
  type: "message";
  message: { role: string; content?: unknown } & Record<string, unknown>;
} & Record<string, unknown>;

function isSessionHeader(entry: unknown): entry is { type: string; id: string } {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  const record = entry as { type?: unknown; id?: unknown };
  return record.type === "session" && typeof record.id === "string" && record.id.length > 0;
}

function isAssistantEntryWithEmptyContent(entry: unknown): entry is SessionMessageEntry {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  const record = entry as { type?: unknown; message?: unknown };
  if (record.type !== "message" || !record.message || typeof record.message !== "object") {
    return false;
  }
  const message = record.message as {
    role?: unknown;
    content?: unknown;
    stopReason?: unknown;
  };
  if (message.role !== "assistant") {
    return false;
  }
  if (!Array.isArray(message.content) || message.content.length !== 0) {
    return false;
  }
  // Only error turns are eligible for on-disk rewrite. A clean stop with
  // empty content (silent-reply / NO_REPLY path documented in
  // run.empty-error-retry.test.ts) is a valid historical assistant turn —
  // mutating it into a synthetic failure message would permanently corrupt
  // the transcript and replay fabricated failure text on future requests.
  return message.stopReason === "error";
}

function rewriteAssistantEntryWithEmptyContent(entry: SessionMessageEntry): SessionMessageEntry {
  return {
    ...entry,
    message: {
      ...entry.message,
      content: [{ type: "text", text: STREAM_ERROR_FALLBACK_TEXT }],
    },
  };
}

type UserEntryRepair =
  | { kind: "drop" }
  | { kind: "rewrite"; entry: SessionMessageEntry }
  | { kind: "keep" };

function repairUserEntryWithBlankTextContent(entry: SessionMessageEntry): UserEntryRepair {
  const content = entry.message.content;
  if (typeof content === "string") {
    return content.trim() ? { kind: "keep" } : { kind: "drop" };
  }
  if (!Array.isArray(content)) {
    return { kind: "keep" };
  }

  let touched = false;
  const nextContent = content.filter((block) => {
    if (!block || typeof block !== "object") {
      return true;
    }
    if ((block as { type?: unknown }).type !== "text") {
      return true;
    }
    const text = (block as { text?: unknown }).text;
    if (typeof text !== "string" || text.trim().length > 0) {
      return true;
    }
    touched = true;
    return false;
  });
  if (nextContent.length === 0) {
    return { kind: "drop" };
  }
  if (!touched) {
    return { kind: "keep" };
  }
  return {
    kind: "rewrite",
    entry: {
      ...entry,
      message: {
        ...entry.message,
        content: nextContent,
      },
    },
  };
}

function buildRepairSummaryParts(params: {
  droppedLines: number;
  rewrittenAssistantMessages: number;
  droppedBlankUserMessages: number;
  rewrittenUserMessages: number;
}): string {
  const parts: string[] = [];
  if (params.droppedLines > 0) {
    parts.push(`dropped ${params.droppedLines} malformed line(s)`);
  }
  if (params.rewrittenAssistantMessages > 0) {
    parts.push(`rewrote ${params.rewrittenAssistantMessages} assistant message(s)`);
  }
  if (params.droppedBlankUserMessages > 0) {
    parts.push(`dropped ${params.droppedBlankUserMessages} blank user message(s)`);
  }
  if (params.rewrittenUserMessages > 0) {
    parts.push(`rewrote ${params.rewrittenUserMessages} user message(s)`);
  }
  // Caller only invokes this once at least one counter is non-zero, so the
  // empty-array branch is unreachable in production. Kept for defensive output.
  return parts.length > 0 ? parts.join(", ") : "no changes";
}

/**
 * FORK 2026-12-21: what a pass already found clean, so the next turn checks only the lines added since. Every turn of
 * every chat runs this repair; it read and parsed the whole transcript in one synchronous piece (199 MB in the largest
 * chat: up to 24 s with the event loop held, and both the text and every parsed entry in the heap at once).
 */
type VerifiedPrefix = { ino: number; size: number; end: number; mtimeMs: number; guard: Buffer };
const verifiedPrefixes = new Map<string, VerifiedPrefix>();
/** Counts rewrite signals, so a check that one overtook does not store what it read before the rewrite. */
let rewriteSignals = 0;
const VERIFIED_PREFIXES_MAX = 512;
const VERIFIED_GUARD_BYTES = 4096;
const SCAN_CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;

/** A known in-place rewrite (the secret scrubber's signal): check the whole file again next time. */
export function forgetVerifiedSessionFile(sessionFile: string): void {
  rewriteSignals++;
  verifiedPrefixes.delete(sessionFile);
}

function lineNeedsRepair(entry: unknown): boolean {
  if (isAssistantEntryWithEmptyContent(entry)) {
    return true;
  }
  const record = entry as { type?: unknown; message?: { role?: unknown } } | null;
  return (
    !!record &&
    typeof record === "object" &&
    record.type === "message" &&
    !!record.message &&
    typeof record.message === "object" &&
    record.message.role === "user" &&
    repairUserEntryWithBlankTextContent(entry as SessionMessageEntry).kind !== "keep"
  );
}

async function readGuard(handle: fs.FileHandle, end: number): Promise<Buffer> {
  const length = Math.min(VERIFIED_GUARD_BYTES, end);
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, end - length);
  return buffer.subarray(0, bytesRead);
}

/**
 * True when nothing in the file needs a repair. Reads it in 1 MB pieces and gives the event loop back between them;
 * keeps no entry. Any doubt (a bad line, a wrong header, a read error) answers false, and the full pass decides.
 */
async function sessionFileIsClean(sessionFile: string): Promise<boolean> {
  let handle: fs.FileHandle | undefined;
  const signalsAtStart = rewriteSignals;
  try {
    handle = await fs.open(sessionFile, "r");
    const stat = await handle.stat();
    const known = verifiedPrefixes.get(sessionFile);
    // Same file, not shorter, and the bytes before the verified end unchanged; at equal size also the same mtime.
    const resume =
      known !== undefined &&
      known.ino === stat.ino &&
      (stat.size > known.size || (stat.size === known.size && stat.mtimeMs === known.mtimeMs)) &&
      known.guard.equals(await readGuard(handle, known.end));
    let end = resume ? known.end : 0;
    let headerSeen = resume;
    let position = end;
    let carry: Buffer[] = [];
    const checkLine = (line: string): boolean => {
      if (!line.trim()) {
        return true;
      }
      const entry: unknown = JSON.parse(line);
      if (!headerSeen) {
        headerSeen = true;
        return isSessionHeader(entry);
      }
      return !lineNeedsRepair(entry);
    };
    while (position < stat.size) {
      const want = Math.min(SCAN_CHUNK_BYTES, stat.size - position);
      const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(want), 0, want, position);
      if (bytesRead === 0) {
        return false;
      }
      const chunk = buffer.subarray(0, bytesRead);
      let from = 0;
      for (let nl = chunk.indexOf(NEWLINE); nl !== -1; nl = chunk.indexOf(NEWLINE, from)) {
        const piece = chunk.subarray(from, nl);
        const line = carry.length > 0 ? Buffer.concat([...carry, piece]) : piece;
        carry = [];
        if (!checkLine(line.toString("utf-8"))) {
          return false;
        }
        from = nl + 1;
        end = position + from;
      }
      if (from < chunk.length) {
        carry.push(chunk.subarray(from));
      }
      position += bytesRead;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // A last line with no newline is checked now and again next time: an append can still extend it.
    if (carry.length > 0 && !checkLine(Buffer.concat(carry).toString("utf-8"))) {
      return false;
    }
    if (!headerSeen) {
      return false;
    }
    const guard = await readGuard(handle, end);
    if (rewriteSignals !== signalsAtStart) {
      return false;
    }
    verifiedPrefixes.delete(sessionFile);
    verifiedPrefixes.set(sessionFile, {
      ino: stat.ino,
      size: stat.size,
      end,
      mtimeMs: stat.mtimeMs,
      guard,
    });
    if (verifiedPrefixes.size > VERIFIED_PREFIXES_MAX) {
      verifiedPrefixes.delete(verifiedPrefixes.keys().next().value!);
    }
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function repairSessionFileIfNeeded(params: {
  sessionFile: string;
  warn?: (message: string) => void;
}): Promise<RepairReport> {
  const sessionFile = params.sessionFile.trim();
  if (!sessionFile) {
    return { repaired: false, droppedLines: 0, reason: "missing session file" };
  }

  if (await sessionFileIsClean(sessionFile)) {
    return { repaired: false, droppedLines: 0 };
  }

  let content: string;
  try {
    content = await fs.readFile(sessionFile, "utf-8");
  } catch (err) {
    const code = (err as { code?: unknown } | undefined)?.code;
    if (code === "ENOENT") {
      return { repaired: false, droppedLines: 0, reason: "missing session file" };
    }
    const reason = `failed to read session file: ${err instanceof Error ? err.message : "unknown error"}`;
    params.warn?.(`session file repair skipped: ${reason} (${path.basename(sessionFile)})`);
    return { repaired: false, droppedLines: 0, reason };
  }

  const lines = content.split(/\r?\n/);
  const entries: unknown[] = [];
  let droppedLines = 0;
  let rewrittenAssistantMessages = 0;
  let droppedBlankUserMessages = 0;
  let rewrittenUserMessages = 0;

  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    try {
      const entry: unknown = JSON.parse(line);
      if (isAssistantEntryWithEmptyContent(entry)) {
        entries.push(rewriteAssistantEntryWithEmptyContent(entry));
        rewrittenAssistantMessages += 1;
        continue;
      }
      if (
        entry &&
        typeof entry === "object" &&
        (entry as { type?: unknown }).type === "message" &&
        typeof (entry as { message?: unknown }).message === "object" &&
        ((entry as { message: { role?: unknown } }).message?.role ?? undefined) === "user"
      ) {
        const repairedUser = repairUserEntryWithBlankTextContent(entry as SessionMessageEntry);
        if (repairedUser.kind === "drop") {
          droppedBlankUserMessages += 1;
          continue;
        }
        if (repairedUser.kind === "rewrite") {
          entries.push(repairedUser.entry);
          rewrittenUserMessages += 1;
          continue;
        }
      }
      entries.push(entry);
    } catch {
      droppedLines += 1;
    }
  }

  if (entries.length === 0) {
    return { repaired: false, droppedLines, reason: "empty session file" };
  }

  if (!isSessionHeader(entries[0])) {
    params.warn?.(
      `session file repair skipped: invalid session header (${path.basename(sessionFile)})`,
    );
    return { repaired: false, droppedLines, reason: "invalid session header" };
  }

  if (
    droppedLines === 0 &&
    rewrittenAssistantMessages === 0 &&
    droppedBlankUserMessages === 0 &&
    rewrittenUserMessages === 0
  ) {
    return { repaired: false, droppedLines: 0 };
  }

  const cleaned = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  const backupPath = `${sessionFile}.bak-${process.pid}-${Date.now()}`;
  const tmpPath = `${sessionFile}.repair-${process.pid}-${Date.now()}.tmp`;
  try {
    const stat = await fs.stat(sessionFile).catch(() => null);
    await fs.writeFile(backupPath, content, "utf-8");
    if (stat) {
      await fs.chmod(backupPath, stat.mode);
    }
    await fs.writeFile(tmpPath, cleaned, "utf-8");
    if (stat) {
      await fs.chmod(tmpPath, stat.mode);
    }
    await fs.rename(tmpPath, sessionFile);
  } catch (err) {
    try {
      await fs.unlink(tmpPath);
    } catch (cleanupErr) {
      params.warn?.(
        `session file repair cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : "unknown error"} (${path.basename(
          tmpPath,
        )})`,
      );
    }
    return {
      repaired: false,
      droppedLines,
      rewrittenAssistantMessages,
      droppedBlankUserMessages,
      rewrittenUserMessages,
      reason: `repair failed: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  }

  params.warn?.(
    `session file repaired: ${buildRepairSummaryParts({
      droppedLines,
      rewrittenAssistantMessages,
      droppedBlankUserMessages,
      rewrittenUserMessages,
    })} (${path.basename(sessionFile)})`,
  );
  return {
    repaired: true,
    droppedLines,
    rewrittenAssistantMessages,
    droppedBlankUserMessages,
    rewrittenUserMessages,
    backupPath,
  };
}
