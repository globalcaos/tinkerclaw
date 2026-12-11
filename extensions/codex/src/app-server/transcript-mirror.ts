import fs from "node:fs/promises";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import {
  acquireSessionWriteLock,
  appendTranscriptEntriesAtTail,
  emitSessionTranscriptUpdate,
  jsonStringBody,
  runAgentHarnessBeforeMessageWriteHook,
  scanTranscriptLinesContaining,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";

export async function mirrorCodexAppServerTranscript(params: {
  sessionFile: string;
  sessionKey?: string;
  agentId?: string;
  messages: AgentMessage[];
  idempotencyScope?: string;
}): Promise<void> {
  const messages = params.messages.filter(
    (message) => message.role === "user" || message.role === "assistant",
  );
  if (messages.length === 0) {
    return;
  }

  await fs.mkdir(path.dirname(params.sessionFile), { recursive: true });
  const lock = await acquireSessionWriteLock({
    sessionFile: params.sessionFile,
    timeoutMs: 10_000,
  });
  try {
    const existingIdempotencyKeys = params.idempotencyScope
      ? readTranscriptIdempotencyKeys(params.sessionFile, params.idempotencyScope)
      : new Set<string>();
    const toAppend: Array<Parameters<SessionManager["appendMessage"]>[0]> = [];
    for (const [index, message] of messages.entries()) {
      const idempotencyKey = params.idempotencyScope
        ? `${params.idempotencyScope}:${message.role}:${index}`
        : undefined;
      if (idempotencyKey && existingIdempotencyKeys.has(idempotencyKey)) {
        continue;
      }
      const transcriptMessage = {
        ...message,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      } as Parameters<SessionManager["appendMessage"]>[0];
      const nextMessage = runAgentHarnessBeforeMessageWriteHook({
        message: transcriptMessage,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
      });
      if (!nextMessage) {
        continue;
      }
      const messageToAppend = (idempotencyKey
        ? {
            ...(nextMessage as unknown as Record<string, unknown>),
            idempotencyKey,
          }
        : nextMessage) as unknown as Parameters<SessionManager["appendMessage"]>[0];
      toAppend.push(messageToAppend);
      if (idempotencyKey) {
        existingIdempotencyKeys.add(idempotencyKey);
      }
    }
    // FORK 2026-12-09 (gateway RAM, megachat root lane): chained from the leaf read at the end of
    // the file; pi's whole-file open only when the ends cannot prove the leaf or pi's assistant gate.
    if (toAppend.length > 0) {
      const atTail = appendTranscriptEntriesAtTail(
        params.sessionFile,
        toAppend.map((message) => ({
          kind: "message" as const,
          message: message as unknown as Record<string, unknown>,
        })),
      );
      if (!atTail.ok) {
        const sessionManager = SessionManager.open(params.sessionFile);
        for (const message of toAppend) {
          sessionManager.appendMessage(message);
        }
      }
    }
  } finally {
    await lock.release();
  }

  if (params.sessionKey) {
    emitSessionTranscriptUpdate({ sessionFile: params.sessionFile, sessionKey: params.sessionKey });
  } else {
    emitSessionTranscriptUpdate(params.sessionFile);
  }
}

/**
 * The idempotency keys of this scope already in the transcript. Only lines whose bytes hold the
 * scope are parsed (every key this mirror writes starts with it); was every line of the file, per
 * GPT turn.
 */
function readTranscriptIdempotencyKeys(sessionFile: string, scope: string): Set<string> {
  const keys = new Set<string>();
  scanTranscriptLinesContaining(sessionFile, jsonStringBody(scope), (line) => {
    try {
      const parsed = JSON.parse(line) as { message?: { idempotencyKey?: unknown } };
      if (typeof parsed.message?.idempotencyKey === "string") {
        keys.add(parsed.message.idempotencyKey);
      }
    } catch {
      // a malformed line is skipped
    }
    return false;
  });
  return keys;
}
