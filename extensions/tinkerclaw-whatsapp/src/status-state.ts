// FORK 2026-12-13: one named WhatsApp state for the Tinker Channels tab, with
// "since when" and the last real error kept on disk.
//
// The runtime fields (lastConnectedAt, lastDisconnect, lastError) live in
// memory and a gateway restart wipes them, so after a restart the tab could
// only say "not linked" with no time and no cause. This file remembers when
// the state last changed and the last error that was not just "not linked".
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export type WhatsAppLinkState =
  | "connected"
  | "connecting"
  | "needs-relink"
  | "client-outdated"
  | "disconnected";

type Stored = { state: WhatsAppLinkState; since: number; lastError?: string; lastErrorAt?: number };

export function deriveWhatsAppState(input: {
  linked: boolean;
  running: boolean;
  connected: boolean;
  lastError?: string | null;
}): WhatsAppLinkState {
  if (input.connected) {
    return "connected";
  }
  if (input.lastError?.includes("err-client-outdated")) {
    return "client-outdated";
  }
  if (!input.linked) {
    return "needs-relink";
  }
  return input.running ? "connecting" : "disconnected";
}

function statusFile(authDir: string, accountId: string): string {
  return path.join(path.dirname(authDir), `tinker-status-${accountId}.json`);
}

/** Returns the state plus when it began and the last real error, and records a change. */
export function trackWhatsAppState(input: {
  authDir: string;
  accountId: string;
  linked: boolean;
  running: boolean;
  connected: boolean;
  lastError?: string | null;
  now?: number;
}): {
  state: WhatsAppLinkState;
  stateSince: number;
  lastRealError: string | null;
  lastRealErrorAt: number | null;
} {
  const now = input.now ?? Date.now();
  const state = deriveWhatsAppState(input);
  const file = statusFile(input.authDir, input.accountId);
  let stored: Stored | null = null;
  try {
    stored = JSON.parse(readFileSync(file, "utf8")) as Stored;
  } catch {
    stored = null;
  }
  const realError = input.lastError && input.lastError !== "not linked" ? input.lastError : null;
  const next: Stored = {
    state,
    since: stored && stored.state === state ? stored.since : now,
    lastError: realError ?? stored?.lastError,
    lastErrorAt: realError && realError !== stored?.lastError ? now : stored?.lastErrorAt,
  };
  if (
    !stored ||
    stored.state !== next.state ||
    stored.since !== next.since ||
    stored.lastError !== next.lastError
  ) {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(next));
    } catch (err) {
      console.error("[whatsapp] could not record channel state", err);
    }
  }
  return {
    state,
    stateSince: next.since,
    lastRealError: next.lastError ?? null,
    lastRealErrorAt: next.lastErrorAt ?? null,
  };
}
