/**
 * FORK (2026-04-22): persist the sessionKey → claude CLI sessionId map to
 * disk so that when the gateway restarts, new worker spawns can pass
 * `--resume <sessionId>` and pick up the running claude CLI conversation
 * state. Without this file the in-memory worker pool is empty at boot and
 * every spawned claude subprocess starts fresh, giving Jarvis amnesia for
 * anything that wasn't already in SOUL.md / MEMORY.md / bootstrap files.
 *
 * Layout: `~/.openclaw/tinker-bridge/session-map.json`
 *   {
 *     "tinker-sp-<32 hex>": { "sessionId": "...", "updatedAt": 1234567890, "openclawSessionId": "..." },
 *     "agent:main:main": { "sessionId": "...", "updatedAt": 1234567890 }
 *   }
 *
 * Keys are the same sessionKey strings the worker-pool uses. Values are the
 * claude CLI session-id strings (UUIDs) and the timestamp of the last update.
 * Updates are best-effort writes of the whole map (writeMap). It is read at the first use, and again when another
 * process has written it (loadSessionMap).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

/**
 * Resolved at CALL time, not module load.
 *
 * FORK 2026-07-27: this used to be a module-load `const`, which made the map
 * path unmockable — a test that redirects $HOME still gets the real path if any
 * sibling test file already evaluated this module in the same vitest worker
 * (module registries are shared; vi.resetModules() does not un-cache it). That
 * bit for real: a suite calling clearSessionMap() unlinked the LIVE map and its
 * 4,641 resume bindings. Call-time resolution + an explicit env override make
 * the state file redirectable by construction, so no test can reach the real one.
 */
const SESSION_MAP_PATH_ENV = "OPENCLAW_TINKER_BRIDGE_SESSION_MAP";

function mapPath(): string {
  const override = process.env[SESSION_MAP_PATH_ENV];
  if (override) {
    return override;
  }
  return path.join(os.homedir(), ".openclaw", "tinker-bridge", "session-map.json");
}
// FORK 2026-06-20 (cc-bridge → tinker-bridge rename): the pre-rename state dir + worker-pool
// prefix. loadSessionMap() runs a ONE-TIME migration that copies the legacy map to MAP_PATH and
// rekeys cc-sp- → tinker-sp-, so existing claude-cli --resume bindings survive the rename
// (no amnesia for in-flight conversations).
const LEGACY_MAP_PATH = path.join(os.homedir(), ".openclaw", "cc-bridge", "session-map.json");
const LEGACY_KEY_PREFIX = "cc-sp-";
const KEY_PREFIX = "tinker-sp-";

interface MapEntry {
  sessionId: string;
  updatedAt: number;
  /**
   * FORK 2026-05-10: openclaw-side session id (the agent session UUID, e.g.
   * `adf1152b-…`). Recorded so we can find the latest tinker-bridge claude-cli
   * session for a given agent across tinker-bridge sessionKey hash drift. The
   * tinker-bridge sessionKey embeds the systemPrompt hash, which can change
   * across an interrupted-then-resumed turn (resume injects a [System]
   * message into the prefix). Without this fallback index, the resume
   * starts a fresh claude-cli session and Jarvis appears to forget the
   * task that was just interrupted.
   */
  openclawSessionId?: string;
}

type SessionMap = Record<string, MapEntry>;

let cache: SessionMap | null = null;
/**
 * FORK 2026-12-22 (bug id session-map-only-plain-files): the version of the file that the cache knows (versionOf); null
 * while the file cannot be read. What this process has not read, it does not write over.
 */
let known: string | null = null;
/** The file is there but its text is no map; writeMap keeps it aside. */
let damaged = false;
/** The cache holds a binding that the file does not. */
let unsaved = false;

const NO_FILE = "none";

/** Every write of the file gives it another one. */
function versionOf(stat: fs.Stats | undefined): string {
  return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` : NO_FILE;
}

/** When an entry was made; one without a readable date counts as the oldest. */
function stampOf(entry: MapEntry | undefined): number {
  const at = entry?.updatedAt;
  return typeof at === "number" && Number.isFinite(at) ? at : 0;
}

/** The file itself when `file` is a link, so that a rename replaces the file and not the link. */
function fileBehind(file: string): string {
  let at = file;
  for (let hops = 0; hops < 40; hops++) {
    try {
      at = path.resolve(fs.realpathSync(path.dirname(at)), fs.readlinkSync(at));
    } catch {
      return at; // no link, or nothing there
    }
  }
  return at;
}

/** Why no other file can take the map's name: it is a mount of its own, or its folder takes no new file. */
const ONLY_IN_PLACE = new Set(["EACCES", "EBUSY", "EPERM", "EROFS"]);

/**
 * FORK 2026-12-22 (bug id session-map-written-in-place): the one writer of the file. The new map goes to a temporary
 * file beside it, which then takes its name, so that name always holds a whole map: a full disk or a kill in the
 * middle costs this one write, not the binding of every chat. Returns whether the map was saved.
 */
function writeMap(map: SessionMap): boolean {
  unsaved = true;
  if (known === null) {
    return false; // loadSessionMap has said why
  }
  const file = fileBehind(mapPath());
  const tmp = `${file}.${process.pid}.tmp`;
  const text = JSON.stringify(map, null, 2);
  try {
    fs.mkdirSync(path.dirname(mapPath()), { recursive: true });
    try {
      // A new file under the old name: give it the old one's permissions.
      const mode = fs.statSync(file, { throwIfNoEntry: false })?.mode;
      fs.writeFileSync(tmp, text, {
        encoding: "utf8",
        ...(mode === undefined ? {} : { mode: mode & 0o777 }),
      });
      const written = versionOf(fs.statSync(tmp)); // the rename keeps it
      if (damaged && fs.existsSync(file)) {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      }
      fs.renameSync(tmp, file);
      known = written;
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // nobody reads it
      }
      if (!ONLY_IN_PLACE.has((err as NodeJS.ErrnoException).code ?? "")) {
        throw err;
      }
      fs.writeFileSync(file, text, "utf8");
      known = versionOf(fs.statSync(file));
    }
    damaged = false;
    unsaved = false;
    return true;
  } catch (err) {
    log.warn(`[session-map] could not save ${file}: ${String(err)}`);
    return false;
  }
}

function parseMap(text: string): SessionMap | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as SessionMap)
      : null;
  } catch {
    return null;
  }
}

/** Another process wrote the file since we did: of each entry the newer one, so neither loses the other's bindings. */
function mergeSaved(own: SessionMap, saved: SessionMap): SessionMap {
  for (const [key, entry] of Object.entries(own)) {
    if (!Object.hasOwn(saved, key) || stampOf(entry) > stampOf(saved[key])) {
      saved[key] = entry;
      unsaved = true;
    }
  }
  return saved;
}

export function loadSessionMap(): SessionMap {
  const file = mapPath();
  let version: string;
  let text: string | null;
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    version = versionOf(stat);
    if (cache && version === known) {
      return cache;
    }
    text = stat ? fs.readFileSync(file, "utf8") : null;
  } catch (err) {
    // Too many open files, no permission, a volume that does not answer: that says nothing about the map, so it is
    // neither missing nor damaged. The next call asks again; until then this process goes on with what it knows.
    if (known !== null || !cache) {
      log.warn(`[session-map] ${file} cannot be read now, nothing is saved: ${String(err)}`);
    }
    known = null;
    cache ??= {};
    return cache;
  }
  known = version;
  damaged = false;
  if (text === null) {
    // No map yet: the one-time cc-bridge → tinker-bridge migration, or a fresh install. A link that leads nowhere is
    // neither: its volume is not there yet.
    const link = fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
    cache ??= (link ? null : migrateLegacyMap()) ?? {};
    return cache;
  }
  const saved = parseMap(text);
  if (!saved) {
    // FORK 2026-12-22: the file is there but cut or damaged. The legacy map used to be written over it, and chats went
    // back to the sessions they had before the rename. Go on without it and leave the file for writeMap to keep aside.
    damaged = true;
    log.warn(`[session-map] ${file} is not readable as a map; going on without its sessions`);
    cache ??= {};
    return cache;
  }
  cache = cache ? mergeSaved(cache, saved) : saved;
  return cache;
}

// FORK 2026-06-20: one-time migration of the pre-rename ~/.openclaw/cc-bridge/session-map.json.
// Copies it to MAP_PATH, rekeying the worker-pool prefix cc-sp- → tinker-sp- so live claude-cli
// --resume bindings are preserved across the rename. Best-effort: returns null when there is no
// legacy file (a genuinely fresh install) or it is unreadable.
function migrateLegacyMap(): SessionMap | null {
  let txt: string;
  try {
    txt = fs.readFileSync(LEGACY_MAP_PATH, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(txt);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const migrated: SessionMap = {};
  for (const [k, v] of Object.entries(parsed as SessionMap)) {
    const nk = k.startsWith(LEGACY_KEY_PREFIX) ? KEY_PREFIX + k.slice(LEGACY_KEY_PREFIX.length) : k;
    migrated[nk] = v;
  }
  // even if the write fails, return the in-memory migrated map so THIS boot resumes correctly
  writeMap(migrated);
  return migrated;
}

/**
 * The absolute path this module currently reads/writes — the override when
 * OPENCLAW_TINKER_BRIDGE_SESSION_MAP is set, else the real ~/.openclaw path.
 * Exported so a test can ASSERT it is sandboxed BEFORE mutating anything;
 * clearSessionMap() unlinks this file, so getting it wrong destroys live state.
 */
export function getSessionMapPath(): string {
  return mapPath();
}

/**
 * The claude-cli session saved under a pool key. FORK 2026-12-22 (bug id pool-key-32-bit): a caller that names its
 * conversation gets nothing when the entry records another one, so a key that two conversations meet on never hands
 * one of them the session of the other.
 */
export function getResumeSessionId(
  sessionKey: string,
  openclawSessionId?: string,
): string | undefined {
  const entry = loadSessionMap()[sessionKey];
  const savedFor = entry?.openclawSessionId;
  if (openclawSessionId && savedFor && savedFor !== openclawSessionId) {
    return undefined;
  }
  return entry?.sessionId;
}

/**
 * FORK 2026-05-10 — fallback resume lookup by openclaw agent sessionId.
 *
 * Use case: a turn was interrupted by a gateway restart. On resume the
 * agent dispatches `[System] continue ...` with the same openclaw sessionId
 * but a slightly different systemPrompt prefix (the [System] message
 * itself), which produces a different tinker-bridge sessionKey hash. The new
 * sessionKey has no entry in the map, so the worker would spawn claude-cli
 * fresh and lose the prior conversation. This helper scans the map for the
 * most recently updated entry with a matching `openclawSessionId` and
 * returns its `sessionId` so the new worker can `--resume` it.
 *
 * Returns undefined when there's no prior entry to recover (e.g. first
 * turn of a session, or session-map was cleared).
 */
export function getLatestResumeSessionIdByOpenclawSessionId(
  openclawSessionId: string,
): string | undefined {
  if (!openclawSessionId) {
    return undefined;
  }
  const map = loadSessionMap();
  let bestSessionId: string | undefined;
  let bestUpdatedAt = -1;
  for (const entry of Object.values(map)) {
    // `?.`: a damaged entry (null) must not stop the lookup of every other chat.
    if (entry?.openclawSessionId !== openclawSessionId) {
      continue;
    }
    if (entry.updatedAt > bestUpdatedAt) {
      bestUpdatedAt = entry.updatedAt;
      bestSessionId = entry.sessionId;
    }
  }
  return bestSessionId;
}

/**
 * FORK 2026-12-22 (bug id session-map-clock-back): the time stamp of a new binding. The newest one of a conversation is the
 * one it goes on with, so a new one is newer than all others, also after the clock went back.
 */
function newestStamp(map: SessionMap): number {
  return Object.values(map).reduce((at, entry) => Math.max(at, stampOf(entry) + 1), Date.now());
}

export function setResumeSessionId(
  sessionKey: string,
  sessionId: string,
  openclawSessionId?: string,
): void {
  const map = loadSessionMap();
  const existing = map[sessionKey];
  // Without a conversation the caller does not know it, which is no reason to forget the one saved with this session.
  const sameConversation = !openclawSessionId || existing?.openclawSessionId === openclawSessionId;
  if (existing?.sessionId !== sessionId || !sameConversation) {
    map[sessionKey] = {
      sessionId,
      updatedAt: newestStamp(map),
      ...(openclawSessionId ? { openclawSessionId } : {}),
    };
  } else if (!unsaved) {
    return;
  }
  // a failed write is made good by the next binding, or by the next turn of any chat
  writeMap(map);
}

/**
 * FORK 2026-07-27 (dead-resume purge): drop EVERY binding pointing at a
 * claude-cli sessionId that the CLI has rejected as non-existent.
 *
 * Must purge by sessionId, not by sessionKey: `getLatestResumeSessionIdByOpenclawSessionId`
 * scans the whole map for the newest entry sharing an `openclawSessionId`, and a
 * long-lived tab accumulates hundreds of keys all pointing at the same id (the
 * live wedge had 20+ keys on 04f52934-…). Removing one key would just let the
 * next-newest twin resurrect the same dead id on the following turn.
 *
 * Returns the number of entries removed (0 = nothing matched, nothing written).
 */
export function forgetResumeSessionId(sessionId: string): number {
  if (!sessionId) {
    return 0;
  }
  const map = loadSessionMap();
  const doomed = Object.keys(map).filter((k) => map[k]?.sessionId === sessionId);
  if (doomed.length === 0) {
    return 0;
  }
  for (const k of doomed) {
    delete map[k];
  }
  // the in-memory cache is already purged, so THIS boot stops resuming the dead id even if the write fails
  writeMap(map);
  return doomed.length;
}

/**
 * FORK 2026-10-22 (Rewind): point every binding of one claude-cli session at another (the fork a Rewind wrote, or the
 * original for Undo), in the cache this process uses AND on disk. `updatedAt` is bumped so the lookup by openclaw
 * session id (newest entry wins) returns the new id. Returns the number of entries moved (0 = nothing was bound, or
 * the new binding could not be saved).
 */
export function rebindResumeSessionId(from: string, to: string): number {
  if (!from || !to || from === to) {
    return 0;
  }
  const map = loadSessionMap();
  const moved = Object.keys(map).filter((k) => map[k]?.sessionId === from);
  if (moved.length === 0) {
    return 0;
  }
  const before = moved.map((k) => [k, map[k]] as const);
  const now = newestStamp(map);
  for (const [k, entry] of before) {
    map[k] = { ...entry, sessionId: to, updatedAt: now };
  }
  if (!writeMap(map)) {
    // FORK 2026-12-22: not saved is not moved. The cache used to follow the fork while the file kept the old id, so
    // Rewind and eviction reported a success that the next restart undid.
    for (const [k, entry] of before) {
      map[k] = entry;
    }
    return 0;
  }
  return moved.length;
}

/** FORK 2026-12-22: does a saved binding still name this claude-cli session? (retireIdleOnSession) */
export function isResumeSessionBound(sessionId: string): boolean {
  return Object.values(loadSessionMap()).some((entry) => entry?.sessionId === sessionId);
}

/**
 * FORK 2026-11-13 (Rewind of a whole conversation): the amygdala points a tab at an id with this prefix when the owner
 * rewinds the first exchange of its claude-cli session, so nothing is left to resume. No transcript is ever written
 * under such an id. The worker reads it as "start fresh" (worker.ts), and the binding stays until the fresh session
 * reports its own id, so an Undo can still point the tab back. Must equal `REWOUND_ALL_PREFIX` in
 * extensions/tinkerclaw-amygdala/src/rewind.ts; rewind-seam.test.ts compares them (extensions cannot import each other).
 */
export const REWOUND_ALL_PREFIX = "rewound-";

export function isRewoundAllSessionId(sessionId: string | undefined): boolean {
  return typeof sessionId === "string" && sessionId.startsWith(REWOUND_ALL_PREFIX);
}

export function clearSessionMap(): void {
  cache = {};
  known = NO_FILE;
  unsaved = false;
  try {
    fs.unlinkSync(mapPath());
  } catch {
    // fine if missing
  }
}
