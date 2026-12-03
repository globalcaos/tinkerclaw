import fs from "node:fs";
import JSON5 from "json5";
import { resolveColdStorePath } from "../config/sessions/store-layout.js";

export type SessionEntryLike = {
  sessionId?: string;
  updatedAt?: number;
} & Record<string, unknown>;

export function safeReadDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function existsDir(dir: string): boolean {
  try {
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}

export function fileExists(p: string): boolean {
  try {
    return fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function isLegacyWhatsAppAuthFile(name: string): boolean {
  if (name === "creds.json" || name === "creds.json.bak") {
    return true;
  }
  if (!name.endsWith(".json")) {
    return false;
  }
  return /^(app-state-sync|session|sender-key|pre-key)-/.test(name);
}

export function readSessionStoreJson5(storePath: string): {
  store: Record<string, SessionEntryLike>;
  ok: boolean;
} {
  try {
    const raw = fs.readFileSync(storePath, "utf-8");
    const parsed = JSON5.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const store = parsed as Record<string, SessionEntryLike>;
      mergeColdSessionStoreEntries(storePath, store);
      return { store, ok: true };
    }
  } catch {
    // ignore
  }
  return { store: {}, ok: false };
}

/**
 * FORK 2026-11-29: the split session store keeps closed chats in `<store>.cold.json`
 * (config/sessions/store-layout.ts). A migration must canonicalize those keys too, and its save
 * must hand them back. Keys in both files read from the hot one, as the store's loader does.
 */
function mergeColdSessionStoreEntries(
  storePath: string,
  store: Record<string, SessionEntryLike>,
): void {
  let cold: unknown;
  try {
    cold = JSON5.parse(fs.readFileSync(resolveColdStorePath(storePath), "utf-8"));
  } catch {
    return;
  }
  if (!cold || typeof cold !== "object" || Array.isArray(cold)) {
    return;
  }
  for (const [key, entry] of Object.entries(cold as Record<string, SessionEntryLike>)) {
    if (!Object.hasOwn(store, key)) {
      store[key] = entry;
    }
  }
}
