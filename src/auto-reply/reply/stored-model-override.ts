import { resolvePersistedOverrideModelRef } from "../../agents/model-selection.js";
import { resolveSessionParentSessionKey } from "../../channels/plugins/session-conversation.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { normalizeOptionalString } from "../../shared/string-coerce.js";

export type StoredModelOverride = {
  provider?: string;
  model: string;
  source: "session" | "parent";
  /**
   * FORK 2026-09-08 — who WROTE the override: "user" (a `/model` pin, the picker), "auto" (the
   * failover runner persisting the candidate it landed on), undefined (a legacy entry, read as the
   * user's). model-selection.ts treats only the auto-sourced one as non-explicit.
   */
  overrideSource?: "auto" | "user";
  /** "agent" when an agent wrote the pin (code rule, 2026-12-17); absent on the owner's own pick. */
  pinnedBy?: "agent";
};

function resolveParentSessionKeyCandidate(params: {
  sessionKey?: string;
  parentSessionKey?: string;
}): string | null {
  const explicit = normalizeOptionalString(params.parentSessionKey);
  if (explicit && explicit !== params.sessionKey) {
    return explicit;
  }
  const derived = resolveSessionParentSessionKey(params.sessionKey);
  if (derived && derived !== params.sessionKey) {
    return derived;
  }
  return null;
}

export function resolveStoredModelOverride(params: {
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  parentSessionKey?: string;
  defaultProvider: string;
}): StoredModelOverride | null {
  const direct = resolvePersistedOverrideModelRef({
    defaultProvider: params.defaultProvider,
    overrideProvider: params.sessionEntry?.providerOverride,
    overrideModel: params.sessionEntry?.modelOverride,
  });
  if (direct) {
    return {
      ...direct,
      source: "session",
      overrideSource: params.sessionEntry?.modelOverrideSource,
      ...(params.sessionEntry?.modelOverrideBy === "agent" ? { pinnedBy: "agent" as const } : {}),
    };
  }
  const parentKey = resolveParentSessionKeyCandidate({
    sessionKey: params.sessionKey,
    parentSessionKey: params.parentSessionKey,
  });
  if (!parentKey || !params.sessionStore) {
    return null;
  }
  const parentEntry = params.sessionStore[parentKey];
  const parentOverride = resolvePersistedOverrideModelRef({
    defaultProvider: params.defaultProvider,
    overrideProvider: parentEntry?.providerOverride,
    overrideModel: parentEntry?.modelOverride,
  });
  if (!parentOverride) {
    return null;
  }
  return {
    ...parentOverride,
    source: "parent",
    overrideSource: parentEntry?.modelOverrideSource,
    ...(parentEntry?.modelOverrideBy === "agent" ? { pinnedBy: "agent" as const } : {}),
  };
}
