import fs from "node:fs";
import path from "node:path";
import { writeTextAtomic, type JsonFileReadError } from "../../infra/json-files.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  collectUnreferencedPromptReports,
  ensurePromptReportSidecars,
  isValidPromptReportRef,
  loadPromptReportByRef,
  promptReportContentRef,
  resolvePromptReportDir,
  touchSupersededPromptReports,
  writeSidecarFilesDurably,
} from "./prompt-report-store.js";
import {
  externalizeSessionStoreSkillsSnapshots,
  isValidSkillsSnapshotRef,
  loadHydratedSkillsSnapshotByRef,
  loadPersistedSkillsSnapshotByRef,
  noteWholeSkillsSnapshotSidecarWritten,
  planWholeSkillsSnapshotSidecar,
  resolveSkillsSnapshotDir,
} from "./skills-snapshot-store.js";
import {
  createLazyFieldState,
  getLazyFieldState,
  hasLazyFields,
  installLazyField,
  type LazyFieldState,
} from "./store-lazy-fields.js";
import type { SessionEntry } from "./types.js";

/**
 * FORK 2026-11-29 — the split session store: a small hot file, a cold file, sidecars.
 *
 * MEASURED (live Pi store, 2026-11-29, `evidence/session-store-shape.txt`): sessions.json was
 * 12.6 MB for 520 entries. `systemPromptReport` 4.74 MB and `skillsSnapshot` 1.81 MB; 390 entries
 * marked deleted, 328 not updated for over 30 days. Saves ran 409 an hour (182 changed nothing),
 * each one parsing and rewriting the whole file under the cross-process lock, mean 1.2 s, worst
 * 30 s; the store's deep clones were 24 % of sampled gateway allocation.
 *
 * LAYOUT on disk, for a store file `<dir>/sessions.json`:
 * - `<dir>/sessions.json`, the HOT file: open chats. Same record shape as before; an entry holds
 *   `systemPromptReportRef` / `skillsSnapshotRef` instead of the two heavy fields.
 * - `<dir>/sessions.cold.json`, the COLD file, same shape: entries marked deleted and not used
 *   since, and entries idle longer than `OPENCLAW_SESSION_STORE_COLD_AFTER_DAYS` (30). Nothing is
 *   removed: a cold entry is still in the store. Its existence marks the layout as split.
 * - report sidecars (prompt-report-store.ts) and whole skills-snapshot sidecars
 *   (skills-snapshot-store.ts), content-addressed.
 *
 * IN MEMORY nothing changes: the loader returns ONE record, hot entries then cold ones, so every
 * reader, listing, maintenance pass, disk budget and transcript-reference check sees the same
 * entries as before. The two heavy fields are lazy (store-lazy-fields.ts).
 *
 * WRITE ORDER of a save that moves entries (each step is one atomic tmp+rename write):
 *   1. cold file = new cold entries + the entries leaving it (their new value),
 *   2. hot file  = new hot entries (always rewritten when the cold file changed, so the hot file's
 *      mtime and size stay the store's version for every cache keyed on them),
 *   3. cold file = new cold entries, only when entries left it.
 * Sidecars are written before the file that first references them. A key found in both files
 * reads from the hot one. So a kill between any two writes leaves a store that loads with every
 * entry present, each one at its old or its new value.
 *
 * SWITCHES (environment, read on every save):
 * - default: split. The first save of a single-file store writes a dated copy of it
 *   (`sessions.json.pre-split-<stamp>`) and then the split layout.
 * - `OPENCLAW_SESSION_STORE_SPLIT=0`: never split. A single-file store keeps the old
 *   single-file behaviour exactly (same bytes as before this change); a store already split
 *   stays split.
 * - `OPENCLAW_SESSION_STORE_JOIN=1`: convert back. The next save writes a dated copy of the hot
 *   file (`sessions.json.pre-join-<stamp>`), the whole store into one file with every field
 *   inline, and renames the cold file to `sessions.cold.json.joined-<stamp>`. Then single-file.
 * Reading always understands both layouts.
 */

const log = createSubsystemLogger("sessions/store-layout");

export type SessionStoreLayoutMode = "split" | "keep" | "join";

const OFF_VALUES = new Set(["0", "false", "off", "no"]);
const ON_VALUES = new Set(["1", "true", "on", "yes"]);

export function resolveSessionStoreLayoutMode(
  env: NodeJS.ProcessEnv = process.env,
): SessionStoreLayoutMode {
  if (ON_VALUES.has(env.OPENCLAW_SESSION_STORE_JOIN?.trim().toLowerCase() ?? "")) {
    return "join";
  }
  if (OFF_VALUES.has(env.OPENCLAW_SESSION_STORE_SPLIT?.trim().toLowerCase() ?? "")) {
    return "keep";
  }
  return "split";
}

export const DEFAULT_COLD_AFTER_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function resolveColdAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const days = Number(env.OPENCLAW_SESSION_STORE_COLD_AFTER_DAYS);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_COLD_AFTER_DAYS) * DAY_MS;
}

/** `<dir>/sessions.json` -> `<dir>/sessions.cold.json`. */
export function resolveColdStorePath(storePath: string): string {
  const resolved = path.resolve(storePath);
  const base = path.basename(resolved);
  const stem = base.toLowerCase().endsWith(".json") ? base.slice(0, -".json".length) : base;
  return path.join(path.dirname(resolved), `${stem}.cold.json`);
}

/**
 * Closed chat: marked deleted and not used since the mark (a run on a deleted key updates
 * `updatedAt`, so a still-open tab stays hot), or idle longer than `coldAfterMs`. An entry with no
 * usable `updatedAt` stays hot.
 */
export function isColdSessionEntry(
  entry: SessionEntry | undefined,
  nowMs: number,
  coldAfterMs: number,
): boolean {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  const updatedAt = entry.updatedAt;
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) {
    return false;
  }
  const deletedAt = entry.deletedAt;
  if (typeof deletedAt === "number" && Number.isFinite(deletedAt) && updatedAt <= deletedAt) {
    return true;
  }
  return nowMs - updatedAt > coldAfterMs;
}

export function formatLayoutBackupStamp(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

/** `<file>.<kind>-<stamp>`, with `-2`, `-3`... if that name is taken. Never overwrites. */
export function resolveLayoutBackupPath(filePath: string, kind: string, nowMs: number): string {
  const base = `${filePath}.${kind}-${formatLayoutBackupStamp(nowMs)}`;
  let candidate = base;
  for (let n = 2; fs.existsSync(candidate); n += 1) {
    candidate = `${base}-${n}`;
  }
  return candidate;
}

// ---------------------------------------------------------------------------
// What the loader recorded about the files on disk, per store path.
// ---------------------------------------------------------------------------

export type ColdFileStat = { mtimeMs: number; sizeBytes: number; ino: number };

export type ColdFileState = {
  /** Undefined when the cold file does not exist. */
  stat: ColdFileStat | undefined;
  /**
   * The cold file's bytes as last read or written; undefined when it does not exist or, with a
   * `stat`, when it could not be read or parsed.
   */
  raw: string | undefined;
  keys: ReadonlySet<string>;
};

const COLD_STATE = new Map<string, ColdFileState>();
/** Report refs referenced by the store as last loaded or saved: the "before" of a save. */
const REPORT_REFS = new Map<string, Set<string>>();

export function clearSessionStoreLayoutStateForTest(): void {
  COLD_STATE.clear();
  REPORT_REFS.clear();
}

/** Same as no other stat, itself included: the file may be there, nothing is known about it. */
const UNKNOWN_COLD_STAT: ColdFileStat = {
  mtimeMs: Number.NaN,
  sizeBytes: Number.NaN,
  ino: Number.NaN,
};

/** Undefined only when there is no cold file. */
export function statColdFile(coldPath: string): ColdFileStat | undefined {
  try {
    const stat = fs.statSync(coldPath);
    return { mtimeMs: stat.mtimeMs, sizeBytes: stat.size, ino: stat.ino };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : UNKNOWN_COLD_STAT;
  }
}

export function sameColdStat(a: ColdFileStat | undefined, b: ColdFileStat | undefined): boolean {
  if (!a || !b) {
    return a === b;
  }
  return a.mtimeMs === b.mtimeMs && a.sizeBytes === b.sizeBytes && a.ino === b.ino;
}

export function recordColdFileState(storePath: string, state: ColdFileState): void {
  COLD_STATE.set(storePath, state);
}

export function getRecordedColdFileState(storePath: string): ColdFileState | undefined {
  return COLD_STATE.get(storePath);
}

export function recordReportRefs(storePath: string, refs: Set<string>): void {
  REPORT_REFS.set(storePath, refs);
}

/** The cold file as it is on disk now: the recorded copy when its stat still matches. */
function readColdFileNow(storePath: string): ColdFileState {
  const coldPath = resolveColdStorePath(storePath);
  const stat = statColdFile(coldPath);
  const recorded = COLD_STATE.get(storePath);
  if (recorded && sameColdStat(recorded.stat, stat)) {
    return recorded;
  }
  if (!stat) {
    return { stat: undefined, raw: undefined, keys: new Set() };
  }
  let raw: string | undefined;
  try {
    raw = fs.readFileSync(coldPath, "utf8");
    JSON.parse(raw);
  } catch {
    raw = undefined;
  }
  return { stat, raw, keys: new Set(Object.keys(parseRecord(raw))) };
}

/** There is a cold file, but not what it holds: a save leaves it as it is. */
function isColdFileUnread(cold: ColdFileState): boolean {
  return cold.stat !== undefined && cold.raw === undefined;
}

function readFileIfExists(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

export function parseRecord(raw: string | undefined): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Stores the loader built from BOTH files. A caller that saves one of them saw every closed chat,
 * so a key missing from it was removed on purpose. A store a caller assembled itself (a plain
 * parse of sessions.json, as some migrations and plugins do) never saw the cold file: its save
 * keeps the cold entries it does not hold instead of dropping them.
 */
const UNION_STORES = new WeakSet<object>();

export function markSessionStoreUnion<T extends object>(store: T): T {
  UNION_STORES.add(store);
  return store;
}

export function isSessionStoreUnion(store: object): boolean {
  return UNION_STORES.has(store);
}

/**
 * FORK 2026-12-23: a store the loader returned although a file of it is there and could not be read
 * or parsed. It lacks chats nobody removed, so it is no union, is never cached, and its save does
 * not rewrite that file.
 */
export type SessionStoreUnread = {
  /** Set when it was the hot file: such a store cannot be saved. */
  hotError: JsonFileReadError | undefined;
};

const UNREAD_STORES = new WeakMap<object, SessionStoreUnread>();

export function markSessionStoreUnread<T extends object>(store: T, unread: SessionStoreUnread): T {
  UNREAD_STORES.set(store, unread);
  return store;
}

export function getSessionStoreUnread(store: object): SessionStoreUnread | undefined {
  return UNREAD_STORES.get(store);
}

// ---------------------------------------------------------------------------
// Load side: persisted entry -> in-memory entry.
// ---------------------------------------------------------------------------

/**
 * Turn the refs of freshly parsed entries into lazy fields, in place on `store`, keeping each
 * field at its ref's position. An inline value wins over a ref (a store that older code wrote
 * after it had been split). Returns the report refs now referenced.
 */
export function installSessionStoreLazyFields(params: {
  storePath: string;
  store: Record<string, unknown>;
  reportRefs?: Set<string>;
  /** False: skills snapshots read back as persisted (field refs), for raw readers. */
  hydrateSkills?: boolean;
}): void {
  const loadSnapshot =
    params.hydrateSkills === false
      ? loadPersistedSkillsSnapshotByRef
      : loadHydratedSkillsSnapshotByRef;
  const reportDir = resolvePromptReportDir(params.storePath);
  for (const key of Object.keys(params.store)) {
    const entry = params.store[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const reportRef = rec.systemPromptReportRef;
    const snapshotRef = rec.skillsSnapshotRef;
    const hasReportRef = reportRef !== undefined;
    const hasSnapshotRef = snapshotRef !== undefined;
    if (!hasReportRef && !hasSnapshotRef) {
      continue;
    }
    const lazyReport =
      isValidPromptReportRef(reportRef) && !Object.hasOwn(rec, "systemPromptReport");
    const lazySnapshot =
      isValidSkillsSnapshotRef(snapshotRef) && !Object.hasOwn(rec, "skillsSnapshot");
    const out: Record<string, unknown> = {};
    for (const field of Object.keys(rec)) {
      if (field === "systemPromptReportRef" && hasReportRef) {
        if (lazyReport) {
          const ref = reportRef;
          params.reportRefs?.add(ref);
          installLazyField(
            out,
            createLazyFieldState({
              field: "systemPromptReport",
              ref,
              load: () => loadPromptReportByRef(reportDir, ref),
            }),
          );
        } else if (!isValidPromptReportRef(reportRef)) {
          defineData(out, field, rec[field]);
        }
        continue;
      }
      if (field === "skillsSnapshotRef" && hasSnapshotRef) {
        if (lazySnapshot) {
          const ref = snapshotRef;
          const storePath = params.storePath;
          installLazyField(
            out,
            createLazyFieldState({
              field: "skillsSnapshot",
              ref,
              load: () => loadSnapshot(storePath, ref),
            }),
          );
        } else if (!isValidSkillsSnapshotRef(snapshotRef)) {
          defineData(out, field, rec[field]);
        }
        continue;
      }
      defineData(out, field, rec[field]);
    }
    params.store[key] = out;
  }
}

function defineData(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

// ---------------------------------------------------------------------------
// Save side: in-memory store -> bytes on disk.
// ---------------------------------------------------------------------------

/** Fault injection for crash tests: throw from here to stop a save before a given write. */
export type SessionStoreWriteStep =
  | "backup"
  | "report-sidecar"
  | "snapshot-sidecar"
  | "cold-1"
  | "hot"
  | "cold-2"
  | "cold-rename";

let writeFaultForTest: ((step: SessionStoreWriteStep, filePath: string) => void) | null = null;

export function setSessionStoreWriteFaultForTest(
  fault: ((step: SessionStoreWriteStep, filePath: string) => void) | null,
): void {
  writeFaultForTest = fault;
}

async function writeStep(step: SessionStoreWriteStep, filePath: string, text: string) {
  writeFaultForTest?.(step, filePath);
  await writeTextAtomic(filePath, text, { mode: 0o600, ensureDirMode: 0o700 });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The current value of a lazy field without making a private copy. */
function peekLazyValue(state: LazyFieldState): unknown {
  return state.cell.done ? state.cell.value : state.load();
}

type SplitSaveScratch = {
  storePath: string;
  reportDir: string;
  reportRefs: Set<string>;
  skillsRefsThisSave: Map<unknown, string | null>;
  /** Report sidecars this save needs; written together before any store file. */
  reportWrites: Array<{ ref: string; json: string }>;
  /** Whole skills-snapshot sidecars not yet on disk, by path; written together before any store file. */
  snapshotWrites: Map<string, string>;
};

/** One entry in its split on-disk form; sidecars it needs are on disk when this resolves. */
async function persistEntrySplit(
  entry: SessionEntry,
  scratch: SplitSaveScratch,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const rec = entry as unknown as Record<string, unknown>;
  const hasReportField = Object.hasOwn(rec, "systemPromptReport");
  const hasSnapshotField = Object.hasOwn(rec, "skillsSnapshot");
  for (const key of Object.keys(rec)) {
    if (key === "systemPromptReportRef") {
      if (hasReportField) {
        continue;
      }
      // A raw ref (a store parsed by its caller): still references its sidecar.
      const rawRef = rec[key];
      if (isValidPromptReportRef(rawRef)) {
        scratch.reportRefs.add(rawRef);
      }
    }
    if (key === "skillsSnapshotRef" && hasSnapshotField) {
      continue;
    }
    if (key === "systemPromptReport") {
      const state = getLazyFieldState(entry, key);
      if (state && !state.cell.done) {
        scratch.reportRefs.add(state.ref);
        defineData(out, "systemPromptReportRef", state.ref);
        continue;
      }
      const value = state ? state.cell.value : rec[key];
      if (!isPlainObject(value)) {
        if (value !== undefined) {
          defineData(out, key, value);
        }
        continue;
      }
      const json = JSON.stringify(value);
      const ref = promptReportContentRef(json);
      scratch.reportWrites.push({ ref, json });
      scratch.reportRefs.add(ref);
      defineData(out, "systemPromptReportRef", ref);
      continue;
    }
    if (key === "skillsSnapshot") {
      const state = getLazyFieldState(entry, key);
      if (state && !state.cell.done) {
        defineData(out, "skillsSnapshotRef", state.ref);
        continue;
      }
      const value = state ? state.cell.value : rec[key];
      if (!isPlainObject(value)) {
        if (value !== undefined) {
          defineData(out, key, value);
        }
        continue;
      }
      // FORK 2026-11-29 (integration): named here, written in one batch with the others before
      // any store file (planSplit). One by one, each through its own writeTextAtomic, they were
      // the bulk of a migration's wall time on a busy main thread.
      const planned = await planWholeSkillsSnapshotSidecar({
        storePath: scratch.storePath,
        snapshot: value as unknown as SessionEntry["skillsSnapshot"] & object,
        skillsRefsThisSave: scratch.skillsRefsThisSave,
      });
      if (planned.write) {
        scratch.snapshotWrites.set(planned.write.filePath, planned.write.json);
      }
      defineData(out, "skillsSnapshotRef", planned.ref);
      continue;
    }
    defineData(out, key, rec[key]);
  }
  return out;
}

/**
 * The whole store as plain values (lazy fields read without a private copy), for the
 * single-file layout. Identity when no entry has a lazy field: a never-split store takes
 * exactly the old path.
 */
function resolveLazyFieldsForSingleFile(
  store: Record<string, SessionEntry>,
): Record<string, SessionEntry> {
  let out: Record<string, SessionEntry> | null = null;
  for (const key of Object.keys(store)) {
    const entry = store[key];
    const reportState = getLazyFieldState(entry, "systemPromptReport");
    const snapshotState = getLazyFieldState(entry, "skillsSnapshot");
    if (!reportState && !snapshotState) {
      continue;
    }
    const plain: Record<string, unknown> = {};
    for (const field of Object.keys(entry)) {
      if (field === "systemPromptReport" && reportState) {
        defineData(plain, field, peekLazyValue(reportState));
      } else if (field === "skillsSnapshot" && snapshotState) {
        defineData(plain, field, peekLazyValue(snapshotState));
      } else {
        defineData(plain, field, (entry as unknown as Record<string, unknown>)[field]);
      }
    }
    out ??= { ...store };
    out[key] = plain as unknown as SessionEntry;
  }
  return out ?? store;
}

export type SessionStorePersistPlan = {
  layout: "single" | "split";
  hotJson: string;
  /** Split only: the new cold file's bytes. */
  coldJson?: string;
  /** Whether nothing on disk needs to change (the caller skips every write). */
  unchanged: boolean;
  /** Whether the cold file holds chats the saved store lacks: then it is not cached. */
  partial: boolean;
  /** Runs the writes in crash-safe order. Resolves when the hot file is on disk. */
  write: () => Promise<void>;
  /** Split only: report refs the new files reference. */
  reportRefs?: Set<string>;
  coldState?: ColdFileState;
};

/**
 * Plan a save of `store` (already maintained and normalised) as the bytes the configured layout
 * puts on disk. `previousHotRaw` is the hot file as this process last read or wrote it.
 */
export async function planSessionStorePersist(params: {
  storePath: string;
  store: Record<string, SessionEntry>;
  previousHotRaw: string | undefined;
  writeHot: (json: string) => Promise<void>;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<SessionStorePersistPlan> {
  const env = params.env ?? process.env;
  const nowMs = params.nowMs ?? Date.now();
  const mode = resolveSessionStoreLayoutMode(env);
  const cold = readColdFileNow(params.storePath);
  const coldExists = cold.stat !== undefined;
  // On disk the store is split when it has a cold file or its entries hold refs.
  const isSplitOnDisk =
    coldExists || Object.keys(params.store).some((key) => hasLazyFields(params.store[key]));
  // A cold file that could not be read cannot be joined yet.
  const layout: "single" | "split" =
    mode === "join" && !isColdFileUnread(cold)
      ? "single"
      : mode === "keep"
        ? isSplitOnDisk
          ? "split"
          : "single"
        : "split";
  if (layout === "single") {
    return await planSingleFile({ ...params, cold, coldExists, nowMs });
  }
  return await planSplit({ ...params, cold, coldExists, nowMs, env });
}

async function planSingleFile(params: {
  storePath: string;
  store: Record<string, SessionEntry>;
  previousHotRaw: string | undefined;
  writeHot: (json: string) => Promise<void>;
  cold: ColdFileState;
  coldExists: boolean;
  nowMs: number;
}): Promise<SessionStorePersistPlan> {
  // The old path: field refs for skills snapshots, everything else inline.
  let source = params.store;
  if (params.coldExists && !isSessionStoreUnion(params.store) && params.cold.raw) {
    const onDiskCold = parseRecord(params.cold.raw);
    installSessionStoreLazyFields({ storePath: params.storePath, store: onDiskCold });
    for (const key of Object.keys(onDiskCold)) {
      if (!Object.hasOwn(source, key)) {
        if (source === params.store) {
          source = { ...params.store };
        }
        defineData(source, key, onDiskCold[key]);
      }
    }
  }
  const plain = resolveLazyFieldsForSingleFile(source);
  const convertingBack = params.coldExists || plain !== params.store;
  const persisted = await externalizeSessionStoreSkillsSnapshots({
    storePath: params.storePath,
    store: plain,
  });
  const hotJson = JSON.stringify(persisted, null, 2);
  const unchanged = !params.coldExists && params.previousHotRaw === hotJson;
  return {
    layout: "single",
    hotJson,
    unchanged,
    partial: source !== params.store,
    write: async () => {
      if (convertingBack) {
        // Converting back: keep the split hot file as it was, write one file, park the cold one.
        const coldPath = resolveColdStorePath(params.storePath);
        const onDisk = readFileIfExists(params.storePath);
        if (onDisk !== undefined) {
          const backup = resolveLayoutBackupPath(params.storePath, "pre-join", params.nowMs);
          await writeStep("backup", backup, onDisk);
          log.info("session store: wrote pre-join backup", { backup });
        }
        writeFaultForTest?.("hot", params.storePath);
        await params.writeHot(hotJson);
        if (!params.coldExists) {
          return;
        }
        writeFaultForTest?.("cold-rename", coldPath);
        const parked = resolveLayoutBackupPath(coldPath, "joined", params.nowMs);
        await fs.promises.rename(coldPath, parked);
        log.info("session store: joined into one file", { storePath: params.storePath, parked });
        COLD_STATE.set(params.storePath, { stat: undefined, raw: undefined, keys: new Set() });
        return;
      }
      writeFaultForTest?.("hot", params.storePath);
      await params.writeHot(hotJson);
    },
  };
}

async function planSplit(params: {
  storePath: string;
  store: Record<string, SessionEntry>;
  previousHotRaw: string | undefined;
  writeHot: (json: string) => Promise<void>;
  cold: ColdFileState;
  coldExists: boolean;
  nowMs: number;
  env: NodeJS.ProcessEnv;
}): Promise<SessionStorePersistPlan> {
  const coldAfterMs = resolveColdAfterMs(params.env);
  const scratch: SplitSaveScratch = {
    storePath: params.storePath,
    reportDir: resolvePromptReportDir(params.storePath),
    reportRefs: new Set(),
    skillsRefsThisSave: new Map(),
    reportWrites: [],
    snapshotWrites: new Map(),
  };
  // A single-file store is copied aside, as the bytes on disk, BEFORE its first sidecar, when
  // the split layout changes it: an entry has a report or snapshot to move out, or is closed.
  // (Without either, the split hot file is the single file, byte for byte.)
  const alreadySplit =
    params.coldExists || Object.keys(params.store).some((key) => hasLazyFields(params.store[key]));
  const splitChangesFile =
    !alreadySplit &&
    Object.keys(params.store).some((key) => {
      const entry = params.store[key];
      return (
        isPlainObject(entry?.systemPromptReport) ||
        isPlainObject(entry?.skillsSnapshot) ||
        isColdSessionEntry(entry, params.nowMs, coldAfterMs)
      );
    });
  if (splitChangesFile) {
    const onDisk = readFileIfExists(params.storePath);
    if (onDisk !== undefined) {
      const backup = resolveLayoutBackupPath(params.storePath, "pre-split", params.nowMs);
      await writeStep("backup", backup, onDisk);
      log.info("session store: wrote pre-split backup", { backup });
    }
  }

  // FORK 2026-12-23: then every chat of this store goes to the hot file, closed ones too.
  const coldUnread = isColdFileUnread(params.cold);
  let partial = coldUnread;
  const hot: Record<string, unknown> = {};
  const cold: Record<string, unknown> = {};
  const hotKeys: string[] = [];
  for (const key of Object.keys(params.store)) {
    const entry = params.store[key];
    const persisted =
      entry && typeof entry === "object" ? await persistEntrySplit(entry, scratch) : entry;
    if (!coldUnread && isColdSessionEntry(entry, params.nowMs, coldAfterMs)) {
      defineData(cold, key, persisted);
    } else {
      defineData(hot, key, persisted);
      hotKeys.push(key);
    }
  }
  if (!isSessionStoreUnion(params.store) && params.cold.raw) {
    const onDiskCold = parseRecord(params.cold.raw);
    for (const key of Object.keys(onDiskCold)) {
      if (Object.hasOwn(params.store, key)) {
        continue;
      }
      const kept = onDiskCold[key];
      partial = true;
      defineData(cold, key, kept);
      const ref = (kept as Record<string, unknown> | undefined)?.systemPromptReportRef;
      if (isValidPromptReportRef(ref)) {
        scratch.reportRefs.add(ref);
      }
    }
  }
  // Every report sidecar this save references is durable before either store file is written.
  await ensurePromptReportSidecars(scratch.reportDir, scratch.reportWrites, (filePath) =>
    writeFaultForTest?.("report-sidecar", filePath),
  );
  await writeSidecarFilesDurably(
    resolveSkillsSnapshotDir(params.storePath),
    [...scratch.snapshotWrites].map(([filePath, json]) => ({ filePath, json })),
    {
      beforeEach: (filePath) => writeFaultForTest?.("snapshot-sidecar", filePath),
      onWritten: noteWholeSkillsSnapshotSidecarWritten,
    },
  );
  const hotJson = JSON.stringify(hot, null, 2);
  const coldJson = JSON.stringify(cold, null, 2);
  // No cold file is created for a store without closed chats.
  const coldChanged =
    !coldUnread &&
    (params.coldExists ? params.cold.raw !== coldJson : Object.keys(cold).length > 0);
  const hotChanged = params.previousHotRaw !== hotJson;
  const unchanged = !coldChanged && !hotChanged;
  const movedToHot = hotKeys.filter((key) => params.cold.keys.has(key));
  const coldPath = resolveColdStorePath(params.storePath);
  const coldKeys = new Set(Object.keys(cold));

  return {
    layout: "split",
    hotJson,
    coldJson,
    unchanged,
    partial,
    reportRefs: scratch.reportRefs,
    write: async () => {
      if (coldChanged) {
        let firstColdJson = coldJson;
        if (movedToHot.length > 0) {
          const bridge: Record<string, unknown> = {};
          for (const key of Object.keys(cold)) {
            defineData(bridge, key, cold[key]);
          }
          for (const key of movedToHot) {
            defineData(bridge, key, hot[key]);
          }
          firstColdJson = JSON.stringify(bridge, null, 2);
        }
        await writeStep("cold-1", coldPath, firstColdJson);
      }
      writeFaultForTest?.("hot", params.storePath);
      await params.writeHot(hotJson);
      if (coldChanged && movedToHot.length > 0) {
        await writeStep("cold-2", coldPath, coldJson);
      }
      if (!coldUnread) {
        const stat = statColdFile(coldPath);
        COLD_STATE.set(params.storePath, { stat, raw: coldJson, keys: coldKeys });
      }
      const before = REPORT_REFS.get(params.storePath);
      REPORT_REFS.set(params.storePath, scratch.reportRefs);
      if (before) {
        const superseded = [...before].filter((ref) => !scratch.reportRefs.has(ref));
        if (superseded.length > 0) {
          await touchSupersededPromptReports(scratch.reportDir, superseded);
        }
      }
      if (coldUnread) {
        // The chats in it may still use any of these reports.
        return;
      }
      await collectUnreferencedPromptReports({
        dir: scratch.reportDir,
        referenced: scratch.reportRefs,
        nowMs: params.nowMs,
      });
    },
  };
}
