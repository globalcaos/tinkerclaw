import fs from "node:fs";
import { JsonFileReadError } from "../../infra/json-files.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeSessionDeliveryFields } from "../../utils/delivery-context.shared.js";
import { getFileStatSnapshot } from "../cache-utils.js";
import { hydrateSessionStoreSkillsSnapshots } from "./skills-snapshot-store.js";
import {
  isSessionStoreCacheEnabled,
  readColdParseCache,
  readSessionStoreCache,
  setSerializedSessionStore,
  writeColdParseCache,
  writeSessionStoreCache,
} from "./store-cache.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import {
  installSessionStoreLazyFields,
  markSessionStoreUnion,
  markSessionStoreUnread,
  recordColdFileState,
  recordReportRefs,
  resolveColdStorePath,
  sameColdStat,
  statColdFile,
  type ColdFileStat,
} from "./store-layout.js";
import { cloneSessionEntry, cloneSessionStore, copySessionEntry } from "./store-lazy-fields.js";
import { resolveMaintenanceConfig } from "./store-maintenance-runtime.js";
import {
  capEntryCount,
  pruneStaleEntries,
  shouldRunSessionEntryMaintenance,
  type ResolvedSessionMaintenanceConfig,
} from "./store-maintenance.js";
import { applySessionStoreMigrations } from "./store-migrations.js";
import { normalizeSessionRuntimeModelFields, type SessionEntry } from "./types.js";

export type LoadSessionStoreOptions = {
  skipCache?: boolean;
  maintenanceConfig?: ResolvedSessionMaintenanceConfig;
  clone?: boolean;
};

const log = createSubsystemLogger("sessions/store");

function isSessionStoreRecord(value: unknown): value is Record<string, SessionEntry> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeSessionEntryDelivery(entry: SessionEntry): SessionEntry {
  const normalized = normalizeSessionDeliveryFields({
    channel: entry.channel,
    lastChannel: entry.lastChannel,
    lastTo: entry.lastTo,
    lastAccountId: entry.lastAccountId,
    lastThreadId: entry.lastThreadId ?? entry.deliveryContext?.threadId ?? entry.origin?.threadId,
    deliveryContext: entry.deliveryContext,
  });
  const nextDelivery = normalized.deliveryContext;
  const sameDelivery =
    (entry.deliveryContext?.channel ?? undefined) === nextDelivery?.channel &&
    (entry.deliveryContext?.to ?? undefined) === nextDelivery?.to &&
    (entry.deliveryContext?.accountId ?? undefined) === nextDelivery?.accountId &&
    (entry.deliveryContext?.threadId ?? undefined) === nextDelivery?.threadId;
  const sameLast =
    entry.lastChannel === normalized.lastChannel &&
    entry.lastTo === normalized.lastTo &&
    entry.lastAccountId === normalized.lastAccountId &&
    entry.lastThreadId === normalized.lastThreadId;
  if (sameDelivery && sameLast) {
    return entry;
  }
  // FORK 2026-11-29: a copy that keeps lazy fields lazy (was `{ ...entry, ... }`).
  const next = copySessionEntry(entry);
  next.deliveryContext = nextDelivery;
  next.lastChannel = normalized.lastChannel;
  next.lastTo = normalized.lastTo;
  next.lastAccountId = normalized.lastAccountId;
  next.lastThreadId = normalized.lastThreadId;
  return next;
}

/** One entry as normalizeSessionStore leaves it. */
export function normalizeSessionStoreEntry(entry: SessionEntry): SessionEntry {
  return normalizeSessionEntryDelivery(normalizeSessionRuntimeModelFields(entry));
}

export function normalizeSessionStore(store: Record<string, SessionEntry>): void {
  for (const key of Object.keys(store)) {
    const entry = store[key];
    if (!entry) {
      continue;
    }
    const normalized = normalizeSessionEntryDelivery(normalizeSessionRuntimeModelFields(entry));
    if (normalized !== entry) {
      store[key] = normalized;
    }
  }
}

export function loadSessionStore(
  storePath: string,
  opts: LoadSessionStoreOptions = {},
): Record<string, SessionEntry> {
  if (!opts.skipCache && isSessionStoreCacheEnabled()) {
    const currentFileStat = getFileStatSnapshot(storePath);
    const cached = readSessionStoreCache({
      storePath,
      mtimeMs: currentFileStat?.mtimeMs,
      sizeBytes: currentFileStat?.sizeBytes,
      clone: opts.clone,
    });
    if (cached) {
      return markSessionStoreUnion(cached);
    }
  }

  // Retry a few times on Windows because readers can briefly observe empty or
  // transiently invalid content while another process is swapping the file.
  let store: Record<string, SessionEntry> = {};
  let fileStat = getFileStatSnapshot(storePath);
  let mtimeMs = fileStat?.mtimeMs;
  let serializedFromDisk: string | undefined;
  const maxReadAttempts = process.platform === "win32" ? 3 : 1;
  const retryBuf = maxReadAttempts > 1 ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
  // FORK 2026-11-29 — split layout (store-layout.ts): the cold file is read FIRST and stat'ed
  // again after the hot file. A writer writes cold, hot, cold; a reader that saw the cold file
  // change around its hot read retries, so it never misses an entry that is moving between them.
  const coldPath = resolveColdStorePath(storePath);
  let cold: LoadedColdFile | undefined;
  // FORK 2026-12-23: a file that is there but could not be read or parsed is not an empty one.
  let coldUnread = false;
  let hotError: JsonFileReadError | undefined;
  for (let coldAttempt = 0; coldAttempt < MAX_COLD_CONSISTENCY_ATTEMPTS; coldAttempt += 1) {
    const coldStatBefore = statColdFile(coldPath);
    cold = coldStatBefore
      ? readColdFile(storePath, coldPath, coldStatBefore, opts.skipCache === true)
      : undefined;
    coldUnread = coldStatBefore !== undefined && cold?.raw === undefined;
    store = {};
    serializedFromDisk = undefined;
    hotError = undefined;
    for (let attempt = 0; attempt < maxReadAttempts; attempt += 1) {
      try {
        const raw = fs.readFileSync(storePath, "utf-8");
        if (raw.length === 0 && attempt < maxReadAttempts - 1) {
          Atomics.wait(retryBuf!, 0, 0, 50);
          continue;
        }
        const parsed = JSON.parse(raw);
        if (isSessionStoreRecord(parsed)) {
          store = parsed;
          serializedFromDisk = raw;
        }
        fileStat = getFileStatSnapshot(storePath) ?? fileStat;
        mtimeMs = fileStat?.mtimeMs;
        break;
      } catch (err) {
        if (attempt < maxReadAttempts - 1) {
          Atomics.wait(retryBuf!, 0, 0, 50);
          continue;
        }
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          const reason = err instanceof SyntaxError ? "parse" : "read";
          hotError = new JsonFileReadError(storePath, reason, err);
        }
      }
    }
    if (sameColdStat(coldStatBefore, statColdFile(coldPath))) {
      break;
    }
  }

  if (serializedFromDisk !== undefined) {
    setSerializedSessionStore(storePath, serializedFromDisk);
  } else {
    setSerializedSessionStore(storePath, undefined);
  }

  const reportRefs = new Set<string>(cold?.reportRefs ?? []);
  installSessionStoreLazyFields({
    storePath,
    store: store as Record<string, unknown>,
    reportRefs,
  });
  if (cold) {
    // Hot entries first, then cold ones; a key in both files reads from the hot file.
    for (const key of Object.keys(cold.entries)) {
      if (!Object.hasOwn(store, key)) {
        Object.defineProperty(store, key, {
          value: cold.entries[key],
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
  }
  recordColdFileState(storePath, {
    stat: cold?.stat,
    raw: cold?.raw,
    keys: new Set(cold ? Object.keys(cold.entries) : []),
  });
  recordReportRefs(storePath, reportRefs);

  applySessionStoreMigrations(store);
  normalizeSessionStore(store);
  // FORK 2026-09-21 — hydrate content-addressed skills snapshots HERE, not only in
  // store.ts's wrapper: ~12 modules import this raw loader directly and would
  // otherwise read `prompt: undefined`. In place, before the cache write, so the
  // object cache (and every clone:false hit) holds the hydrated store.
  // `serializedFromDisk` stays the on-disk text: the save path externalises
  // before stringify, so an unchanged store still compares equal and skips the
  // write. Idempotent; an identity no-op for legacy inline entries.
  hydrateSessionStoreSkillsSnapshots({ storePath, store });
  const maintenance = opts.maintenanceConfig ?? resolveMaintenanceConfig();
  const beforeCount = Object.keys(store).length;
  if (maintenance.mode === "enforce" && beforeCount > maintenance.maxEntries) {
    const pruned = pruneStaleEntries(store, maintenance.pruneAfterMs, { log: false });
    const countAfterPrune = Object.keys(store).length;
    const capped = shouldRunSessionEntryMaintenance({
      entryCount: countAfterPrune,
      maxEntries: maintenance.maxEntries,
    })
      ? capEntryCount(store, maintenance.maxEntries, { log: false })
      : 0;
    const afterCount = Object.keys(store).length;
    if (pruned > 0 || capped > 0) {
      serializedFromDisk = undefined;
      setSerializedSessionStore(storePath, undefined);
      log.info("applied load-time maintenance to oversized session store", {
        storePath,
        before: beforeCount,
        after: afterCount,
        pruned,
        capped,
        maxEntries: maintenance.maxEntries,
      });
    }
  }

  if (hotError || coldUnread) {
    // Not cached: the mtime and size of a healthy file would vouch for a store without its chats.
    return markSessionStoreUnread(opts.clone === false ? store : cloneSessionStore(store), {
      hotError,
    });
  }

  if (!opts.skipCache && isSessionStoreCacheEnabled()) {
    writeSessionStoreCache({
      storePath,
      store,
      mtimeMs,
      sizeBytes: fileStat?.sizeBytes,
      serialized: serializedFromDisk,
      // FORK 2026-11-28: `store` is a fresh parse nothing else holds yet, so the cache adopts it.
      // A `clone: false` caller gets the same object a later cache hit would hand back; a default
      // caller gets its own clone below. Was a second deep clone of a 12 MB store on every reload.
      adopt: true,
    });
  }

  // FORK 2026-11-29: marked as holding the cold entries too (see markSessionStoreUnion).
  markSessionStoreUnion(store);
  return opts.clone === false ? store : markSessionStoreUnion(cloneSessionStore(store));
}

const MAX_COLD_CONSISTENCY_ATTEMPTS = 3;

type LoadedColdFile = {
  stat: ColdFileStat;
  /** Undefined when the file is not valid JSON: `entries` is empty, what it holds is not known. */
  raw: string | undefined;
  /** Migrated, normalised entries with lazy fields. Shared (read-only) when from the cache. */
  entries: Record<string, SessionEntry>;
  reportRefs: ReadonlySet<string>;
};

/**
 * The cold file changes only when entries move in or out, so readers keep its processed parse
 * (store-cache.ts) while its stat (mtime, size, inode) is unchanged. A writer (`skipCache`)
 * always parses it fresh: its mutator may change the objects, and they must never be the cached
 * ones.
 */
function readColdFile(
  storePath: string,
  coldPath: string,
  stat: ColdFileStat,
  fresh: boolean,
): LoadedColdFile | undefined {
  const cached = readColdParseCache(coldPath) as LoadedColdFile | undefined;
  // A file that is not valid JSON has no entries to share: read, and warned about, once.
  if (cached && (!fresh || cached.raw === undefined) && sameColdStat(cached.stat, stat)) {
    return cached;
  }
  let raw: string | undefined;
  try {
    raw = fs.readFileSync(coldPath, "utf-8");
  } catch {
    return undefined;
  }
  let entries: Record<string, SessionEntry> = {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (isSessionStoreRecord(parsed)) {
      entries = parsed;
    }
  } catch {
    raw = undefined;
    log.warn("cold session store file is not valid JSON; leaving it as it is", { coldPath });
  }
  const reportRefs = new Set<string>();
  installSessionStoreLazyFields({
    storePath,
    store: entries as Record<string, unknown>,
    reportRefs,
  });
  applySessionStoreMigrations(entries);
  normalizeSessionStore(entries);
  hydrateSessionStoreSkillsSnapshots({ storePath, store: entries });
  const loaded: LoadedColdFile = { stat, raw, entries, reportRefs };
  if (!fresh || raw === undefined) {
    writeColdParseCache(coldPath, loaded);
  }
  return loaded;
}

export type LoadSessionStoreEntryOptions = Omit<LoadSessionStoreOptions, "clone">;

// FORK 2026-09-23 — single-entry reads. `loadSessionStore(path)[key]` deep-clones
// the WHOLE store to hand back one entry; a live profile had ~20% of the gateway
// main thread in that clone (3.6 MB store). These run the exact same load
// (cache, mtime+size freshness, skills-snapshot hydration) with clone:false and
// never let the shared cached object escape. Keys are OWN properties only.

/** One entry as a private deep copy (callers may mutate it), or undefined. */
export function loadSessionStoreEntry(
  storePath: string,
  sessionKey: string,
  opts: LoadSessionStoreEntryOptions = {},
): SessionEntry | undefined {
  // READ-ONLY borrow of the cached object: only the entry is copied out.
  const store = loadSessionStore(storePath, { ...opts, clone: false });
  const entry = Object.hasOwn(store, sessionKey) ? store[sessionKey] : undefined;
  return entry === undefined ? undefined : cloneSessionEntry(entry);
}

/**
 * Membership without any clone. `ignoreCase` falls back, after an exact miss, to
 * the first key equal under normalizeStoreSessionKey (trim + lowercase).
 */
export function hasSessionStoreEntry(
  storePath: string,
  sessionKey: string,
  opts: LoadSessionStoreEntryOptions & { ignoreCase?: boolean } = {},
): boolean {
  const { ignoreCase, ...loadOpts } = opts;
  // READ-ONLY borrow of the cached object; only a boolean leaves this function.
  const store = loadSessionStore(storePath, { ...loadOpts, clone: false });
  if (Object.hasOwn(store, sessionKey) && store[sessionKey]) {
    return true;
  }
  if (!ignoreCase) {
    return false;
  }
  const normalized = normalizeStoreSessionKey(sessionKey);
  for (const key of Object.keys(store)) {
    if (normalizeStoreSessionKey(key) === normalized) {
      return Boolean(store[key]);
    }
  }
  return false;
}
