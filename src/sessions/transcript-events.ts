import { normalizeOptionalString } from "../shared/string-coerce.js";

export type SessionTranscriptUpdate = {
  sessionFile: string;
  sessionKey?: string;
  message?: unknown;
  messageId?: string;
};

type SessionTranscriptListener = (update: SessionTranscriptUpdate) => void;

const SESSION_TRANSCRIPT_LISTENERS = new Set<SessionTranscriptListener>();

export function onSessionTranscriptUpdate(listener: SessionTranscriptListener): () => void {
  SESSION_TRANSCRIPT_LISTENERS.add(listener);
  return () => {
    SESSION_TRANSCRIPT_LISTENERS.delete(listener);
  };
}

export function emitSessionTranscriptUpdate(update: string | SessionTranscriptUpdate): void {
  const normalized =
    typeof update === "string"
      ? { sessionFile: update }
      : {
          sessionFile: update.sessionFile,
          sessionKey: update.sessionKey,
          message: update.message,
          messageId: update.messageId,
        };
  const trimmed = normalizeOptionalString(normalized.sessionFile);
  if (!trimmed) {
    return;
  }
  const nextUpdate: SessionTranscriptUpdate = {
    sessionFile: trimmed,
    ...(normalizeOptionalString(normalized.sessionKey)
      ? { sessionKey: normalizeOptionalString(normalized.sessionKey) }
      : {}),
    ...(normalized.message !== undefined ? { message: normalized.message } : {}),
    ...(normalizeOptionalString(normalized.messageId)
      ? { messageId: normalizeOptionalString(normalized.messageId) }
      : {}),
  };
  for (const listener of SESSION_TRANSCRIPT_LISTENERS) {
    try {
      listener(nextUpdate);
    } catch {
      /* ignore */
    }
  }
}

// FORK 2026-12-21: a run replaced answers it had already shown (local-model-grounding-supersede.ts).
// The gateway passes it to open pages as `session.redacted`, which makes them re-read held rows.
type AnswersSupersededListener = (sessionKey: string) => void;
const ANSWERS_SUPERSEDED_LISTENERS = new Set<AnswersSupersededListener>();

export function onSessionAnswersSuperseded(listener: AnswersSupersededListener): () => void {
  ANSWERS_SUPERSEDED_LISTENERS.add(listener);
  return () => {
    ANSWERS_SUPERSEDED_LISTENERS.delete(listener);
  };
}

export function emitSessionAnswersSuperseded(sessionKey: string): void {
  for (const listener of ANSWERS_SUPERSEDED_LISTENERS) {
    listener(sessionKey);
  }
}
