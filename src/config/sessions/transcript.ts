import fs from "node:fs";
import path from "node:path";
import type { SessionManager } from "@mariozechner/pi-coding-agent";
import { formatErrorMessage } from "../../infra/errors.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import {
  appendTranscriptEntriesAtTail,
  jsonStringBody,
  readTranscriptLinesFromEnd,
  scanTranscriptLinesContaining,
} from "../../sessions/transcript-tail.js";
import { extractAssistantVisibleText } from "../../shared/chat-message-content.js";
import {
  resolveDefaultSessionStorePath,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  resolveSessionTranscriptPath,
} from "./paths.js";
import { resolveAndPersistSessionFile } from "./session-file.js";
import { loadSessionStore, normalizeStoreSessionKey } from "./store.js";
import { parseSessionThreadInfo } from "./thread-info.js";
import { resolveMirroredTranscriptText } from "./transcript-mirror.js";
import type { SessionEntry } from "./types.js";

let piCodingAgentModulePromise: Promise<typeof import("@mariozechner/pi-coding-agent")> | null =
  null;

async function loadPiCodingAgentModule(): Promise<typeof import("@mariozechner/pi-coding-agent")> {
  piCodingAgentModulePromise ??= import("@mariozechner/pi-coding-agent");
  return await piCodingAgentModulePromise;
}

async function ensureSessionHeader(params: {
  sessionFile: string;
  sessionId: string;
}): Promise<void> {
  if (fs.existsSync(params.sessionFile)) {
    return;
  }
  const { CURRENT_SESSION_VERSION } = await loadPiCodingAgentModule();
  await fs.promises.mkdir(path.dirname(params.sessionFile), { recursive: true });
  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: params.sessionId,
    timestamp: new Date().toISOString(),
    cwd: process.cwd(),
  };
  await fs.promises.writeFile(params.sessionFile, `${JSON.stringify(header)}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });
}

export type SessionTranscriptAppendResult =
  | { ok: true; sessionFile: string; messageId: string }
  | { ok: false; reason: string };

export type SessionTranscriptUpdateMode = "inline" | "file-only" | "none";

export type SessionTranscriptAssistantMessage = Parameters<SessionManager["appendMessage"]>[0] & {
  role: "assistant";
};

export type LatestAssistantTranscriptText = {
  id?: string;
  text: string;
  timestamp?: number;
};

export async function resolveSessionTranscriptFile(params: {
  sessionId: string;
  sessionKey: string;
  sessionEntry: SessionEntry | undefined;
  sessionStore?: Record<string, SessionEntry>;
  storePath?: string;
  agentId: string;
  threadId?: string | number;
}): Promise<{ sessionFile: string; sessionEntry: SessionEntry | undefined }> {
  const sessionPathOpts = resolveSessionFilePathOptions({
    agentId: params.agentId,
    storePath: params.storePath,
  });
  let sessionFile = resolveSessionFilePath(params.sessionId, params.sessionEntry, sessionPathOpts);
  let sessionEntry = params.sessionEntry;

  if (params.sessionStore && params.storePath) {
    const threadIdFromSessionKey = parseSessionThreadInfo(params.sessionKey).threadId;
    const fallbackSessionFile = !sessionEntry?.sessionFile
      ? resolveSessionTranscriptPath(
          params.sessionId,
          params.agentId,
          params.threadId ?? threadIdFromSessionKey,
        )
      : undefined;
    const resolvedSessionFile = await resolveAndPersistSessionFile({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionStore: params.sessionStore,
      storePath: params.storePath,
      sessionEntry,
      agentId: sessionPathOpts?.agentId,
      sessionsDir: sessionPathOpts?.sessionsDir,
      fallbackSessionFile,
    });
    sessionFile = resolvedSessionFile.sessionFile;
    sessionEntry = resolvedSessionFile.sessionEntry;
  }

  return {
    sessionFile,
    sessionEntry,
  };
}

export async function readLatestAssistantTextFromSessionTranscript(
  sessionFile: string | undefined,
): Promise<LatestAssistantTranscriptText | undefined> {
  if (!sessionFile?.trim()) {
    return undefined;
  }

  // FORK 2026-12-09 (gateway RAM, megachat root lane): backward from the end, stopping at the
  // latest assistant text (was the whole file as one string).
  let result: LatestAssistantTranscriptText | undefined;
  try {
    readTranscriptLinesFromEnd(sessionFile, (line) => {
      let parsed: { id?: unknown; message?: unknown };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        return false;
      }
      const message = parsed?.message as { role?: unknown; timestamp?: unknown } | undefined;
      if (!message || message.role !== "assistant") {
        return false;
      }
      const text = extractAssistantVisibleText(message)?.trim();
      if (!text) {
        return false;
      }
      result = {
        ...(typeof parsed.id === "string" && parsed.id ? { id: parsed.id } : {}),
        text,
        ...(typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
          ? { timestamp: message.timestamp }
          : {}),
      };
      return true;
    });
  } catch {
    return undefined;
  }
  return result;
}

export async function appendAssistantMessageToSessionTranscript(params: {
  agentId?: string;
  sessionKey: string;
  text?: string;
  mediaUrls?: string[];
  idempotencyKey?: string;
  /** Optional override for store path (mostly for tests). */
  storePath?: string;
  updateMode?: SessionTranscriptUpdateMode;
}): Promise<SessionTranscriptAppendResult> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return { ok: false, reason: "missing sessionKey" };
  }

  const mirrorText = resolveMirroredTranscriptText({
    text: params.text,
    mediaUrls: params.mediaUrls,
  });
  if (!mirrorText) {
    return { ok: false, reason: "empty text" };
  }

  return appendExactAssistantMessageToSessionTranscript({
    agentId: params.agentId,
    sessionKey,
    storePath: params.storePath,
    idempotencyKey: params.idempotencyKey,
    updateMode: params.updateMode,
    message: {
      role: "assistant" as const,
      content: [{ type: "text", text: mirrorText }],
      api: "openai-responses",
      provider: "openclaw",
      model: "delivery-mirror",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
        },
      },
      stopReason: "stop" as const,
      timestamp: Date.now(),
    },
  });
}

/**
 * FORK 2026-09-06 — persist a STEERED user turn.
 *
 * A prompt typed mid-turn is folded into the running turn by writing it to the
 * live claude-cli stdin (runs.ts tryInflightSteer -> worker.steer). That path
 * bypasses pi entirely, so it never wrote a user row: the message was answered
 * but left no trace in the transcript. The Tinker UI outbox retires an entry
 * ONLY on transcript proof (tinker-ui/src/outbox.ts) and re-arms every unproven
 * entry on reconnect, so a successfully-steered prompt replayed on every tab
 * reload until one landed while idle and ran as a duplicate turn. Measured
 * 2026-09-06: one prompt answered three times, the last 1h47m after it was typed.
 *
 * Stamping the client's idempotencyKey is the point — chat.ts documents that the
 * key is what makes the outbox replay exact rather than a text-match guess.
 * The dedupe below makes this safe to call unconditionally.
 */
type SessionManagerAppendMessage = SessionManager["appendMessage"];

export async function appendUserMessageToSessionTranscript(params: {
  agentId?: string;
  sessionKey: string;
  text: string;
  idempotencyKey?: string;
  storePath?: string;
  updateMode?: SessionTranscriptUpdateMode;
}): Promise<SessionTranscriptAppendResult> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return { ok: false, reason: "missing sessionKey" };
  }
  const text = params.text;
  if (!text.trim()) {
    return { ok: false, reason: "empty message" };
  }

  const storePath = params.storePath ?? resolveDefaultSessionStorePath(params.agentId);
  const store = loadSessionStore(storePath, { skipCache: true });
  const normalizedKey = normalizeStoreSessionKey(sessionKey);
  const entry = (store[normalizedKey] ?? store[sessionKey]) as SessionEntry | undefined;
  if (!entry?.sessionId) {
    return { ok: false, reason: `unknown sessionKey: ${sessionKey}` };
  }

  let sessionFile: string;
  try {
    const resolved = await resolveAndPersistSessionFile({
      sessionId: entry.sessionId,
      sessionKey,
      sessionStore: store,
      storePath,
      sessionEntry: entry,
      agentId: params.agentId,
      sessionsDir: path.dirname(storePath),
    });
    sessionFile = resolved.sessionFile;
  } catch (err) {
    return { ok: false, reason: formatErrorMessage(err) };
  }

  await ensureSessionHeader({ sessionFile, sessionId: entry.sessionId });

  if (params.idempotencyKey) {
    const existingMessageId = await transcriptHasIdempotencyKey(sessionFile, params.idempotencyKey);
    if (existingMessageId) {
      return { ok: true, sessionFile, messageId: existingMessageId };
    }
  }

  const message = {
    role: "user" as const,
    content: [{ type: "text" as const, text }],
    timestamp: Date.now(),
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
  } as Parameters<SessionManagerAppendMessage>[0];
  const messageId = await appendMessageAtLeaf(sessionFile, message);

  switch (params.updateMode ?? "inline") {
    case "inline":
      emitSessionTranscriptUpdate({ sessionFile, sessionKey, message, messageId });
      break;
    case "file-only":
      emitSessionTranscriptUpdate(sessionFile);
      break;
    case "none":
      break;
  }
  return { ok: true, sessionFile, messageId };
}

/**
 * FORK 2026-12-09 (gateway RAM, megachat root lane): one message hung off the current leaf, read
 * from the end of the file; pi's whole-file open only when the ends cannot prove the leaf or pi's
 * assistant gate (a file whose tail shows no assistant reply keeps pi's buffer-and-drop behaviour).
 */
async function appendMessageAtLeaf(
  sessionFile: string,
  message: Parameters<SessionManager["appendMessage"]>[0],
): Promise<string> {
  const atTail = appendTranscriptEntriesAtTail(sessionFile, [
    { kind: "message", message: message as unknown as Record<string, unknown> },
  ]);
  if (atTail.ok) {
    return atTail.ids[0] as string;
  }
  const { SessionManager } = await loadPiCodingAgentModule();
  return SessionManager.open(sessionFile).appendMessage(message);
}

export async function appendExactAssistantMessageToSessionTranscript(params: {
  agentId?: string;
  sessionKey: string;
  message: SessionTranscriptAssistantMessage;
  idempotencyKey?: string;
  storePath?: string;
  updateMode?: SessionTranscriptUpdateMode;
}): Promise<SessionTranscriptAppendResult> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return { ok: false, reason: "missing sessionKey" };
  }
  if (params.message.role !== "assistant") {
    return { ok: false, reason: "message role must be assistant" };
  }

  const storePath = params.storePath ?? resolveDefaultSessionStorePath(params.agentId);
  const store = loadSessionStore(storePath, { skipCache: true });
  const normalizedKey = normalizeStoreSessionKey(sessionKey);
  const entry = (store[normalizedKey] ?? store[sessionKey]) as SessionEntry | undefined;
  if (!entry?.sessionId) {
    return { ok: false, reason: `unknown sessionKey: ${sessionKey}` };
  }

  let sessionFile: string;
  try {
    const resolvedSessionFile = await resolveAndPersistSessionFile({
      sessionId: entry.sessionId,
      sessionKey,
      sessionStore: store,
      storePath,
      sessionEntry: entry,
      agentId: params.agentId,
      sessionsDir: path.dirname(storePath),
    });
    sessionFile = resolvedSessionFile.sessionFile;
  } catch (err) {
    return {
      ok: false,
      reason: formatErrorMessage(err),
    };
  }

  await ensureSessionHeader({ sessionFile, sessionId: entry.sessionId });

  const explicitIdempotencyKey =
    params.idempotencyKey ??
    ((params.message as { idempotencyKey?: unknown }).idempotencyKey as string | undefined);
  const existingMessageId = explicitIdempotencyKey
    ? await transcriptHasIdempotencyKey(sessionFile, explicitIdempotencyKey)
    : undefined;
  if (existingMessageId) {
    return { ok: true, sessionFile, messageId: existingMessageId };
  }

  const latestEquivalentAssistantId = isRedundantDeliveryMirror(params.message)
    ? await findLatestEquivalentAssistantMessageId(sessionFile, params.message)
    : undefined;
  if (latestEquivalentAssistantId) {
    return { ok: true, sessionFile, messageId: latestEquivalentAssistantId };
  }

  const message = {
    ...params.message,
    ...(explicitIdempotencyKey ? { idempotencyKey: explicitIdempotencyKey } : {}),
  } as Parameters<SessionManager["appendMessage"]>[0];
  const messageId = await appendMessageAtLeaf(sessionFile, message);

  switch (params.updateMode ?? "inline") {
    case "inline":
      emitSessionTranscriptUpdate({ sessionFile, sessionKey, message, messageId });
      break;
    case "file-only":
      emitSessionTranscriptUpdate(sessionFile);
      break;
    case "none":
      break;
  }
  return { ok: true, sessionFile, messageId };
}

async function transcriptHasIdempotencyKey(
  transcriptPath: string,
  idempotencyKey: string,
): Promise<string | undefined> {
  // FORK 2026-12-09 (gateway RAM, megachat root lane): only lines holding the key are parsed.
  let found: string | undefined;
  try {
    scanTranscriptLinesContaining(transcriptPath, jsonStringBody(idempotencyKey), (line) => {
      try {
        const parsed = JSON.parse(line) as {
          id?: unknown;
          message?: { idempotencyKey?: unknown };
        };
        if (
          parsed.message?.idempotencyKey === idempotencyKey &&
          typeof parsed.id === "string" &&
          parsed.id
        ) {
          found = parsed.id;
          return true;
        }
      } catch {
        // a malformed line is skipped
      }
      return false;
    });
  } catch {
    return undefined;
  }
  return found;
}

function isRedundantDeliveryMirror(message: SessionTranscriptAssistantMessage): boolean {
  return message.provider === "openclaw" && message.model === "delivery-mirror";
}

function extractAssistantMessageText(message: SessionTranscriptAssistantMessage): string | null {
  if (!Array.isArray(message.content)) {
    return null;
  }

  const parts = message.content
    .filter(
      (
        part,
      ): part is {
        type: "text";
        text: string;
      } => part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0,
    )
    .map((part) => part.text.trim());

  return parts.length > 0 ? parts.join("\n").trim() : null;
}

async function findLatestEquivalentAssistantMessageId(
  transcriptPath: string,
  message: SessionTranscriptAssistantMessage,
): Promise<string | undefined> {
  const expectedText = extractAssistantMessageText(message);
  if (!expectedText) {
    return undefined;
  }

  // FORK 2026-12-09 (gateway RAM, megachat root lane): read backward to the latest assistant
  // message only (was the whole file as one string, split, per delivery mirror).
  let result: string | undefined;
  try {
    readTranscriptLinesFromEnd(transcriptPath, (line) => {
      let parsed: { id?: unknown; message?: SessionTranscriptAssistantMessage };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        return false;
      }
      const candidate = parsed.message;
      if (!candidate || candidate.role !== "assistant") {
        return false;
      }
      const candidateText = extractAssistantMessageText(candidate);
      if (candidateText === expectedText && typeof parsed.id === "string" && parsed.id) {
        result = parsed.id;
      }
      return true;
    });
  } catch {
    return undefined;
  }
  return result;
}
