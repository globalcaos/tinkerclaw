/**
 * FORK 2026-12-11 — the composer's unsent draft in the gateway (../tinker-draft-store.ts), so a browser kill, a
 * machine restart or a second device does not lose it. `tinker.draft.set` / `tinker.draft.get` are WRITE (the
 * tier of `chat.send`, which the page's chat connection holds); `tinker.draft.recent` is READ and never answers
 * text. Errors never carry the draft's text.
 */
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { loadSessionEntry } from "../session-utils.js";
import { DraftStoreError, getDraftStore } from "../tinker-draft-store.js";
import type { GatewayRequestHandlers } from "./types.js";

/** The canonical form, so "tinker:x" and "agent:main:tinker:x" (and the key chat.send clears) are one record. */
export function canonicalDraftKey(sessionKey: string): string {
  try {
    return loadSessionEntry(sessionKey).canonicalKey || sessionKey;
  } catch {
    return sessionKey;
  }
}

function keyOf(params: unknown): string | undefined {
  const v = (params as { sessionKey?: unknown } | null)?.sessionKey;
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export const tinkerDraftHandlers: GatewayRequestHandlers = {
  "tinker.draft.set": ({ params, respond }) => {
    const p = (params ?? {}) as { text?: unknown; clientAt?: unknown };
    const sessionKey = keyOf(params);
    if (!sessionKey || typeof p.text !== "string") {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tinker.draft.set needs a sessionKey and a text"),
      );
      return;
    }
    try {
      const out = getDraftStore().set({
        sessionKey: canonicalDraftKey(sessionKey),
        text: p.text,
        clientAt: typeof p.clientAt === "number" ? p.clientAt : 0,
      });
      respond(true, out);
    } catch (err) {
      // Both error kinds are built by the store from the key and the length only.
      respond(
        false,
        undefined,
        errorShape(
          err instanceof DraftStoreError ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
          err instanceof Error ? err.message : "draft write failed",
        ),
      );
    }
  },
  "tinker.draft.get": ({ params, respond }) => {
    const sessionKey = keyOf(params);
    if (!sessionKey) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tinker.draft.get needs a sessionKey"),
      );
      return;
    }
    // `now` (additive): the page compares the record's age with its own copy's age, so neither side's clock has
    // to agree with the other's.
    respond(true, { ...getDraftStore().get(canonicalDraftKey(sessionKey)), now: Date.now() });
  },
  "tinker.draft.recent": ({ params, respond }) => {
    const w = (params as { withinMs?: unknown } | null)?.withinMs;
    if (typeof w !== "number" || !Number.isFinite(w) || w < 0) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "tinker.draft.recent needs withinMs >= 0"),
      );
      return;
    }
    respond(true, { sessions: getDraftStore().recent(w) });
  },
};
