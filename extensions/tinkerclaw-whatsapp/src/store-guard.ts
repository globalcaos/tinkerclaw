// FORK 2026-12-13 — a WhatsApp pairing is never deleted while it may still work.
//
// Relink and Logout both delete whatsmeow.db. Twice on 12-13 that was the wrong
// cure: the real fault was an outdated client, and a Relink at 15:00 wiped a
// pairing that had just come back by itself after a binary rebuild (it took a
// restore from a backup at 20:43 to get it back without a QR). So:
//   1. While the store still holds a device, Relink and Logout are refused
//      unless the latest self-test (scripts/whatsmeow-selftest.mjs, under one
//      hour old) shows WhatsApp accepts this client, i.e. the fault is NOT the
//      client, and the channel is not connected.
//   2. Before any code path deletes the store, it is copied with SQLite's online
//      backup to ~/.openclaw/backups/whatsapp-store-before-relink-<time>/.
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { readWhatsmeowDeviceIdentity } from "./identity-whatsmeow-db.js";

export const PAIRING_STILL_VALID =
  "Pairing is still valid; run the self-test first (node scripts/whatsmeow-selftest.mjs).";
const SELFTEST_MAX_AGE_MS = 60 * 60_000;

function openclawHome(): string {
  return process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
}

export function selftestResultPath(): string {
  return path.join(openclawHome(), "state", "whatsmeow-selftest.json");
}

export type SelftestResult = {
  result: "pass" | "fail";
  reason?: string;
  binary?: string;
  at: number;
};

export function readSelftestResult(): SelftestResult | null {
  try {
    const r = JSON.parse(fsSync.readFileSync(selftestResultPath(), "utf8")) as SelftestResult;
    return typeof r?.at === "number" ? r : null;
  } catch {
    return null;
  }
}

/** True when whatsmeow.db still holds a device row (a pairing that may still work). */
export function storeHoldsDevice(authDir: string): boolean {
  try {
    return Boolean(readWhatsmeowDeviceIdentity(authDir)?.jid);
  } catch {
    // Unreadable store: treat it as holding a device; deleting it is the irreversible side.
    return fsSync.existsSync(path.join(authDir, "whatsmeow.db"));
  }
}

/** Null when deleting the store is allowed; otherwise the reason it is refused. */
export function pairingDeleteRefusal(params: {
  authDir: string;
  connected: boolean;
  now?: number;
}): string | null {
  if (!storeHoldsDevice(params.authDir)) {
    return null;
  }
  if (params.connected) {
    return `WhatsApp is connected. ${PAIRING_STILL_VALID}`;
  }
  const st = readSelftestResult();
  const fresh = st && (params.now ?? Date.now()) - st.at < SELFTEST_MAX_AGE_MS;
  if (!fresh) {
    return PAIRING_STILL_VALID;
  }
  if (st.result !== "pass") {
    return st.reason === "err-client-outdated"
      ? "The self-test failed (err-client-outdated): the client is the fault, and a new pairing will not fix it. Rebuild whatsmeow-node (scripts/build-whatsmeow-node.sh)."
      : `The self-test failed (${st.reason ?? "unknown"}): WhatsApp could not be reached, so a new pairing will not fix it. Fix that first.`;
  }
  return null;
}

/** Copies whatsmeow.db with SQLite's online backup before it is deleted. Returns the copy's path. */
export async function backupStoreBeforeDelete(authDir: string): Promise<string | null> {
  const src = path.join(authDir, "whatsmeow.db");
  if (!fsSync.existsSync(src)) {
    return null;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(openclawHome(), "backups", `whatsapp-store-before-relink-${stamp}`);
  fsSync.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, "whatsmeow.db");
  const db = new Database(src, { readonly: true, fileMustExist: true });
  try {
    await db.backup(dest);
  } finally {
    db.close();
  }
  return dest;
}
