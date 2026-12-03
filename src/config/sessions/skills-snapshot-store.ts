import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Skill } from "@mariozechner/pi-coding-agent";
import { writeTextAtomic } from "../../infra/json-files.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { copySessionEntry, getLazyFieldState } from "./store-lazy-fields.js";
import type { SessionEntry, SessionSkillSnapshot } from "./types.js";

/**
 * FORK 2026-09-03 — content-addressed skills snapshots.
 *
 * PROBLEM (measured on the live store, 2026-09-03): `sessions.json` was 10.32 MB
 * across 138 entries and 7.02 MB of that was `skillsSnapshot`, copied
 * near-verbatim into 106 of them — only **13 distinct** snapshot objects existed,
 * so 6.16 MB was pure duplication (`resolvedSkills` 5.67 MB, `prompt` 1.09 MB).
 * Every session-store update re-serialises and rewrites the whole file while
 * holding `sessions.json.lock`; that lock was observed held 80–141 s six times in
 * one day (cap: 15 000 ms), and sends waited 1–4 min before reaching the model
 * (stage=bootstrap-routing ms=119209, stage=mcp-catalog ms=144384).
 *
 * FIX: at the store layer only, replace the two heavy fields with a 16-hex
 * content address and keep each distinct payload once under
 * `<agentDir>/skills-snapshots/` — `prompt` in `<sha>.txt`, `resolvedSkills` in
 * `<sha>.json`. Hydration puts them back on load, so **no reader changes**.
 * Measured on the live store: 10.32 MB -> 2.18 MB (-78.9 %), 7 sidecars totalling
 * 0.24 MB. Externalising `prompt` alone would have recovered only 10.5 %.
 *
 * INVARIANT: `hydrate(externalize(x))` deep-equals `x`. A legacy entry with an
 * inline `prompt` is returned by identity from both directions, and a ref whose
 * sidecar is missing hydrates to `prompt: ""` with one warning — never a throw,
 * because a session store that fails to load takes the gateway with it.
 *
 * Sidecars are immutable and content-addressed: writes are idempotent, and two
 * processes racing on the same address write identical bytes through
 * `writeTextAtomic`'s tmp+rename. They are never garbage-collected here — the set
 * is bounded by the number of distinct skill catalogues (7 live, ~35 KB each).
 * A sweeper belongs with session pruning, not on the write path.
 *
 * FORK 2026-09-21 — default ON, hydrated at the raw loader, shared arrays.
 *
 * MEASURED (live gateway, 2026-09-21, flag never set): `sessions.json` had grown
 * to 16 MB / 180 entries, 11 MB of it `skillsSnapshot` (~95 KB each, 145 entries,
 * only 26 distinct). Every save re-serialised it and every chat.history
 * structuredCloned the whole store; two `sessions.delete` calls took 70–75 s and
 * event-loop p99 reached 4.7 s.
 *
 * CHANGES: (1) `store-load.ts`'s raw `loadSessionStore` now hydrates too, so the
 * reason this was opt-in (direct importers of the raw loader seeing empty
 * prompts) is gone, and externalisation is ON by default. (2) The PARSED
 * `resolvedSkills` array is memoised per sidecar, so every entry that shares a ref
 * gets the SAME array object. structuredClone preserves shared identity, so a
 * 180-entry store whose snapshots share 26 arrays clones 26 arrays instead of
 * 145, and the per-chat.history clone cost collapses. `prompt` is not memoised:
 * it is a string, and strings are already shared by reference.
 *
 * READ-ONLY CONTRACT: hydrated `resolvedSkills` arrays are shared across entries,
 * loads and (with `clone: false`) callers. Never mutate one in place. Replace
 * the snapshot or copy the array instead.
 *
 * FORK 2026-09-24 — content addresses are memoised across saves.
 *
 * MEASURED (copy of the live store, 2026-09-24): 198 entries, 163 with a snapshot,
 * but only 17 distinct `resolvedSkills` arrays and 15 distinct prompts. Every save
 * still stringified and sha256-hashed each entry's payloads (10.4 MB of skills
 * JSON, 1.9 MB of prompts): ~65 ms of a ~154 ms update, all under the store lock.
 *
 * Both memos are keyed by CONTENT, so a memo hit can never be stale:
 * - `prompt` is a string, and strings are immutable: the key is the prompt.
 * - `resolvedSkills` is a mutable array. Nothing mutates one in place today (see
 *   the contract above), but a memo keyed by array identity would turn such a
 *   mutation into a stale ref on disk, i.e. lost data. So each distinct array is
 *   still stringified once per save, and the key is that JSON text. The sha256
 *   and the per-entry repeats are what is skipped. Content keys also match the
 *   fresh arrays of a structuredClone'd store (every `clone: true` loader).
 */

const log = createSubsystemLogger("sessions/skills-snapshot");

/**
 * On-disk shape of a snapshot: the heavy fields may be absent, replaced by a ref.
 * The in-memory {@link SessionSkillSnapshot} is deliberately unchanged — `prompt`
 * stays a required string for every reader.
 */
export type PersistedSessionSkillSnapshot = Omit<SessionSkillSnapshot, "prompt"> & {
  prompt?: string;
};

export const SKILLS_SNAPSHOT_DIR_NAME = "skills-snapshots";

/** Length of the sha256 hex prefix used as the content address. */
const REF_HEX_LENGTH = 16;
const REF_PATTERN = /^[0-9a-f]{16}$/;

/**
 * Below this a sidecar costs more than it saves (a filesystem block, an inode, a
 * stat on every save). Empty prompts and small test fixtures stay inline. Every
 * distinct payload on the live store is far above it (smallest ~8 KB).
 */
export const MIN_EXTERNALIZED_SNAPSHOT_BYTES = 1024;

/** Distinct payloads are few (7 on the live store); this only has to beat re-reads. */
const REF_CACHE_MAX_ENTRIES = 32;

/** filePath -> payload text. "" also caches a *known-missing* ref, so we warn once. */
const REF_CACHE = new Map<string, string>();

/** filePaths of sidecars this process has already confirmed present on disk. */
const WRITTEN_REFS = new Set<string>();

/**
 * filePath -> parsed `resolvedSkills` (undefined caches an unusable sidecar, so it
 * warns once). Sidecars are immutable and content-addressed, so a parse is valid
 * forever. Sharing ONE array per ref is the point: see the 2026-09-21 note above.
 * The arrays are read-only.
 */
const PARSED_SKILLS_CACHE = new Map<string, Skill[] | undefined>();

/** Distinct payloads are few (15–17 of each kind live); the cap only bounds memory. */
const CONTENT_REF_MEMO_MAX_ENTRIES = 64;

/** prompt text -> ref. Only payloads that were externalised are remembered. */
const PROMPT_REF_MEMO = new Map<string, string>();

/** `JSON.stringify(resolvedSkills)` -> ref. Only externalised payloads. */
const SKILLS_REF_MEMO = new Map<string, string>();

export function clearSkillsSnapshotRefCacheForTest(): void {
  REF_CACHE.clear();
  WRITTEN_REFS.clear();
  PARSED_SKILLS_CACHE.clear();
  PROMPT_REF_MEMO.clear();
  SKILLS_REF_MEMO.clear();
  clearWholeSkillsSnapshotCachesForTest();
}

/**
 * Externalisation is ON by default (FORK 2026-09-21). It used to be opt-in
 * because modules that import `loadSessionStore` from `store-load.js` directly
 * (e.g. `agents/command/session.ts` -> `agent-command.ts`) bypassed `store.ts`'s
 * hydrating wrapper and would have lost the skills prompt. `store-load.ts` now
 * hydrates itself, so every reader, raw or wrapped, sees plain values.
 *
 * `OPENCLAW_SESSIONS_SKILLS_SNAPSHOT_REFS` remains as a KILL SWITCH: set it to
 * 0/false/off/no to write snapshots inline again. Hydration is ALWAYS on, so a
 * store written with refs still reads back correctly after the switch is thrown,
 * and a rollback never strands data.
 */
export function isSkillsSnapshotExternalizationEnabled(): boolean {
  const raw = process.env.OPENCLAW_SESSIONS_SKILLS_SNAPSHOT_REFS?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off" || raw === "no");
}

/**
 * `<agentDir>/sessions/sessions.json` -> `<agentDir>/skills-snapshots`.
 *
 * A SIBLING of `sessions/` on purpose: the transcript archive/prune sweepers are
 * scoped to the store directory (`restrictToStoreDir`), so sidecars parked next
 * to the store would eventually look like orphaned session files. Any layout that
 * is not `<dir>/sessions/<file>` keeps the sidecars beside the store instead of
 * escaping into its parent — an ad-hoc test store must never write to `/tmp`.
 */
export function resolveSkillsSnapshotDir(storePath: string): string {
  const storeDir = path.dirname(path.resolve(storePath));
  const base = path.basename(storeDir) === "sessions" ? path.dirname(storeDir) : storeDir;
  return path.join(base, SKILLS_SNAPSHOT_DIR_NAME);
}

/**
 * The content-address hash, behind an object so tests can count the sha256 work
 * with `vi.spyOn`. Production never replaces it.
 */
export const skillsSnapshotContentHash = {
  contentRef(text: string): string {
    return createHash("sha256").update(text, "utf8").digest("hex").slice(0, REF_HEX_LENGTH);
  },
};

/**
 * Content address of a payload worth externalising, or undefined when it is below
 * the inline threshold. `memo` is keyed by the payload text itself (see the
 * 2026-09-24 note above), so a hit is exact.
 */
function memoizedContentRef(memo: Map<string, string>, text: string): string | undefined {
  const cached = memo.get(text);
  if (cached !== undefined) {
    // Touch for LRU recency.
    memo.delete(text);
    memo.set(text, cached);
    return cached;
  }
  if (Buffer.byteLength(text, "utf8") < MIN_EXTERNALIZED_SNAPSHOT_BYTES) {
    return undefined;
  }
  const ref = skillsSnapshotContentHash.contentRef(text);
  memo.set(text, ref);
  while (memo.size > CONTENT_REF_MEMO_MAX_ENTRIES) {
    const oldest = memo.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    memo.delete(oldest);
  }
  return ref;
}

function isValidRef(ref: unknown): ref is string {
  return typeof ref === "string" && REF_PATTERN.test(ref);
}

function rememberRefPayload(filePath: string, text: string): void {
  REF_CACHE.delete(filePath);
  REF_CACHE.set(filePath, text);
  while (REF_CACHE.size > REF_CACHE_MAX_ENTRIES) {
    const oldest = REF_CACHE.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    REF_CACHE.delete(oldest);
  }
}

function readRefPayload(filePath: string): string {
  const cached = REF_CACHE.get(filePath);
  if (cached !== undefined) {
    // Touch for LRU recency.
    REF_CACHE.delete(filePath);
    REF_CACHE.set(filePath, cached);
    return cached;
  }
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    // Caching the miss is what makes this warn once per ref per process rather
    // than once per entry per load (106 entries share 7 payloads).
    log.warn("skills snapshot sidecar missing; hydrating empty", {
      filePath,
      code: (err as NodeJS.ErrnoException | null)?.code,
    });
    text = "";
  }
  rememberRefPayload(filePath, text);
  return text;
}

async function ensureRefFile(filePath: string, text: string): Promise<void> {
  if (WRITTEN_REFS.has(filePath)) {
    return;
  }
  try {
    const stat = fs.statSync(filePath);
    if (stat.isFile() && stat.size > 0) {
      WRITTEN_REFS.add(filePath);
      return;
    }
  } catch {
    // Missing or unreadable — (re)write it below.
  }
  await writeTextAtomic(filePath, text, { mode: 0o600, ensureDirMode: 0o700 });
  WRITTEN_REFS.add(filePath);
  rememberRefPayload(filePath, text);
  // A sidecar that was missing (cached as an unusable parse) now exists: re-parse
  // it on the next hydrate instead of serving the stale `undefined`.
  PARSED_SKILLS_CACHE.delete(filePath);
}

function parseResolvedSkills(raw: string, filePath: string): Skill[] | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed as Skill[];
    }
    log.warn("skills snapshot sidecar is not an array; dropping resolvedSkills", { filePath });
    return undefined;
  } catch {
    log.warn("skills snapshot sidecar is not valid JSON; dropping resolvedSkills", { filePath });
    return undefined;
  }
}

/**
 * Memoised parse of one `resolvedSkills` sidecar: every caller that shares a ref
 * gets the SAME array object. That array is read-only.
 */
function readResolvedSkills(filePath: string): Skill[] | undefined {
  if (PARSED_SKILLS_CACHE.has(filePath)) {
    const cached = PARSED_SKILLS_CACHE.get(filePath);
    // Touch for LRU recency.
    PARSED_SKILLS_CACHE.delete(filePath);
    PARSED_SKILLS_CACHE.set(filePath, cached);
    return cached;
  }
  const parsed = parseResolvedSkills(readRefPayload(filePath), filePath);
  PARSED_SKILLS_CACHE.set(filePath, parsed);
  while (PARSED_SKILLS_CACHE.size > REF_CACHE_MAX_ENTRIES) {
    const oldest = PARSED_SKILLS_CACHE.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    PARSED_SKILLS_CACHE.delete(oldest);
  }
  return parsed;
}

/**
 * Replace the heavy fields of one snapshot with refs, writing each distinct
 * payload exactly once. Returns the input by identity when there is nothing worth
 * externalising, so callers can cheaply detect "no change".
 */
export async function externalizeSkillsSnapshot(params: {
  storePath: string;
  snapshot: SessionSkillSnapshot | PersistedSessionSkillSnapshot;
  /**
   * Scratch for ONE whole-store save: resolvedSkills array -> ref (null = stays
   * inline). An array shared by N entries is then stringified once, not N times.
   * Never reuse it across saves: that would trust array identity.
   */
  skillsRefsThisSave?: Map<unknown, string | null>;
}): Promise<PersistedSessionSkillSnapshot> {
  const snapshot = params.snapshot as PersistedSessionSkillSnapshot;
  const dir = resolveSkillsSnapshotDir(params.storePath);
  let next: PersistedSessionSkillSnapshot | null = null;

  const prompt = snapshot.prompt;
  if (typeof prompt === "string") {
    const ref = memoizedContentRef(PROMPT_REF_MEMO, prompt);
    if (ref) {
      await ensureRefFile(path.join(dir, `${ref}.txt`), prompt);
      next = { ...snapshot, promptRef: ref };
      delete next.prompt;
    }
  }

  const resolvedSkills = snapshot.resolvedSkills;
  if (Array.isArray(resolvedSkills) && resolvedSkills.length > 0) {
    const ref = await externalizeResolvedSkills(dir, resolvedSkills, params.skillsRefsThisSave);
    if (ref) {
      next = { ...(next ?? snapshot), resolvedSkillsRef: ref };
      delete next.resolvedSkills;
    }
  }

  return next ?? snapshot;
}

async function externalizeResolvedSkills(
  dir: string,
  resolvedSkills: Skill[],
  thisSave: Map<unknown, string | null> | undefined,
): Promise<string | undefined> {
  const known = thisSave?.get(resolvedSkills);
  if (known !== undefined) {
    return known ?? undefined;
  }
  const json = JSON.stringify(resolvedSkills);
  const ref = memoizedContentRef(SKILLS_REF_MEMO, json);
  if (ref) {
    await ensureRefFile(path.join(dir, `${ref}.json`), json);
  }
  thisSave?.set(resolvedSkills, ref ?? null);
  return ref;
}

/**
 * Inverse of {@link externalizeSkillsSnapshot}. Returns the input by identity for
 * a legacy inline entry (or one whose refs are unusable), so callers can cheaply
 * detect "nothing to do".
 */
export function hydrateSkillsSnapshot(params: {
  storePath: string;
  snapshot: PersistedSessionSkillSnapshot;
}): SessionSkillSnapshot {
  const snapshot = params.snapshot;
  const needsPrompt = typeof snapshot.prompt !== "string" && isValidRef(snapshot.promptRef);
  const needsSkills =
    snapshot.resolvedSkills === undefined && isValidRef(snapshot.resolvedSkillsRef);
  if (!needsPrompt && !needsSkills) {
    return snapshot as SessionSkillSnapshot;
  }
  const dir = resolveSkillsSnapshotDir(params.storePath);
  const next: PersistedSessionSkillSnapshot = { ...snapshot };
  if (needsPrompt) {
    next.prompt = readRefPayload(path.join(dir, `${snapshot.promptRef}.txt`));
    delete next.promptRef;
  }
  if (needsSkills) {
    const filePath = path.join(dir, `${snapshot.resolvedSkillsRef}.json`);
    const parsed = readResolvedSkills(filePath);
    if (parsed) {
      next.resolvedSkills = parsed;
    } else {
      delete next.resolvedSkills;
    }
    delete next.resolvedSkillsRef;
  }
  // `prompt` is required by the in-memory type. A snapshot that never had one, or
  // whose sidecar vanished, hydrates to "" — never undefined.
  return { ...next, prompt: next.prompt ?? "" };
}

/**
 * Persist-view of a whole store: a shallow copy in which every entry's snapshot
 * has been externalised. The caller's `store` is NOT mutated, so the in-memory
 * object cache and every live reader keep the hydrated values.
 */
export async function externalizeSessionStoreSkillsSnapshots(params: {
  storePath: string;
  store: Record<string, SessionEntry>;
}): Promise<Record<string, SessionEntry>> {
  if (!isSkillsSnapshotExternalizationEnabled()) {
    return params.store;
  }
  let next: Record<string, SessionEntry> | null = null;
  const skillsRefsThisSave = new Map<unknown, string | null>();
  for (const [key, entry] of Object.entries(params.store)) {
    const snapshot = entry?.skillsSnapshot as PersistedSessionSkillSnapshot | undefined;
    if (!snapshot) {
      continue;
    }
    const persisted = await externalizeSkillsSnapshot({
      storePath: params.storePath,
      snapshot,
      skillsRefsThisSave,
    });
    if (persisted === snapshot) {
      continue;
    }
    next ??= { ...params.store };
    const persistedEntry = copySessionEntry(entry);
    persistedEntry.skillsSnapshot = persisted as SessionSkillSnapshot;
    next[key] = persistedEntry;
  }
  return next ?? params.store;
}

/**
 * Hydrate every entry of a freshly loaded store, in place. In place is
 * deliberate: `loadSessionStore(..., { clone: false })` hands back the cached
 * object itself, so hydrating once keeps every later cache hit hydrated. Called
 * from `store-load.ts` (every reader) and again, as an identity no-op, from
 * `store.ts`'s wrapper. Entries sharing a ref share one read-only
 * `resolvedSkills` array.
 */
export function hydrateSessionStoreSkillsSnapshots(params: {
  storePath: string;
  store: Record<string, SessionEntry>;
}): Record<string, SessionEntry> {
  for (const key of Object.keys(params.store)) {
    const entry = params.store[key];
    // FORK 2026-11-29: a lazy whole-snapshot field (split store) hydrates itself when read.
    if (!entry || getLazyFieldState(entry, "skillsSnapshot")) {
      continue;
    }
    const snapshot = entry.skillsSnapshot as PersistedSessionSkillSnapshot | undefined;
    if (!snapshot) {
      continue;
    }
    const hydrated = hydrateSkillsSnapshot({ storePath: params.storePath, snapshot });
    if (hydrated === snapshot) {
      continue;
    }
    const next = copySessionEntry(entry);
    next.skillsSnapshot = hydrated;
    params.store[key] = next;
  }
  return params.store;
}

/**
 * FORK 2026-11-29 — one sidecar per distinct WHOLE snapshot.
 *
 * MEASURED (live Pi store, 2026-11-29): after the 2026-09 field refs, `skillsSnapshot` was still
 * 1.81 MB of a 12.6 MB sessions.json (26.1 %): the `skills` name list, `skillFilter`, `version`
 * and the two refs, repeated in ~520 entries that hold a few dozen distinct values.
 *
 * The split store (store-layout.ts) persists the snapshot as it did before (field refs and all),
 * but as one content-addressed file `<skills-snapshots>/<ref>.snapshot.json`, and the entry holds
 * only `skillsSnapshotRef`. The lazy entry field (store-lazy-fields.ts) loads it when a caller
 * reads `entry.skillsSnapshot`. Immutable and never collected, like the field sidecars.
 */
const WHOLE_SNAPSHOT_SUFFIX = ".snapshot.json";
const WHOLE_SNAPSHOT_REF_MEMO = new Map<string, string>();
const HYDRATED_WHOLE_SNAPSHOT_CACHE = new Map<string, SessionSkillSnapshot | undefined>();

export function clearWholeSkillsSnapshotCachesForTest(): void {
  WHOLE_SNAPSHOT_REF_MEMO.clear();
  HYDRATED_WHOLE_SNAPSHOT_CACHE.clear();
}

export function isValidSkillsSnapshotRef(ref: unknown): ref is string {
  return isValidRef(ref);
}

function wholeSnapshotRef(json: string): string {
  const cached = WHOLE_SNAPSHOT_REF_MEMO.get(json);
  if (cached !== undefined) {
    WHOLE_SNAPSHOT_REF_MEMO.delete(json);
    WHOLE_SNAPSHOT_REF_MEMO.set(json, cached);
    return cached;
  }
  const ref = skillsSnapshotContentHash.contentRef(json);
  WHOLE_SNAPSHOT_REF_MEMO.set(json, ref);
  while (WHOLE_SNAPSHOT_REF_MEMO.size > CONTENT_REF_MEMO_MAX_ENTRIES) {
    const oldest = WHOLE_SNAPSHOT_REF_MEMO.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    WHOLE_SNAPSHOT_REF_MEMO.delete(oldest);
  }
  return ref;
}

/**
 * Persist one in-memory snapshot as a whole-snapshot sidecar and return its ref. The prompt and
 * `resolvedSkills` still go to their own field sidecars first (shared by every snapshot), so the
 * whole-snapshot file is small. Externalisation of the fields follows the existing kill switch.
 */
export async function externalizeWholeSkillsSnapshot(params: {
  storePath: string;
  snapshot: SessionSkillSnapshot | PersistedSessionSkillSnapshot;
  skillsRefsThisSave?: Map<unknown, string | null>;
  write?: (filePath: string, text: string) => Promise<void>;
}): Promise<string> {
  const planned = await planWholeSkillsSnapshotSidecar(params);
  if (planned.write) {
    await (params.write ?? writeWholeSnapshotFile)(planned.write.filePath, planned.write.json);
    noteWholeSkillsSnapshotSidecarWritten(planned.write.filePath);
  }
  return planned.ref;
}

/**
 * The first half of externalizeWholeSkillsSnapshot, for a caller that writes many sidecars in one
 * batch (store-layout.ts): the field sidecars are made durable here as before, the whole-snapshot
 * sidecar is only named. `write` is set when that file is not on disk yet; the caller writes it
 * durably and then calls noteWholeSkillsSnapshotSidecarWritten. Until then nothing records it as
 * written, so a batch that fails leaves the next save to write it again.
 */
export async function planWholeSkillsSnapshotSidecar(params: {
  storePath: string;
  snapshot: SessionSkillSnapshot | PersistedSessionSkillSnapshot;
  skillsRefsThisSave?: Map<unknown, string | null>;
}): Promise<{ ref: string; write: { filePath: string; json: string } | null }> {
  const persisted = isSkillsSnapshotExternalizationEnabled()
    ? await externalizeSkillsSnapshot({
        storePath: params.storePath,
        snapshot: params.snapshot,
        skillsRefsThisSave: params.skillsRefsThisSave,
      })
    : (params.snapshot as PersistedSessionSkillSnapshot);
  const json = JSON.stringify(persisted);
  const ref = wholeSnapshotRef(json);
  const filePath = path.join(
    resolveSkillsSnapshotDir(params.storePath),
    `${ref}${WHOLE_SNAPSHOT_SUFFIX}`,
  );
  if (WRITTEN_REFS.has(filePath)) {
    return { ref, write: null };
  }
  try {
    const stat = fs.statSync(filePath);
    if (stat.isFile() && stat.size > 0) {
      WRITTEN_REFS.add(filePath);
      return { ref, write: null };
    }
  } catch {
    // Missing: the caller writes it.
  }
  return { ref, write: { filePath, json } };
}

/** Records a whole-snapshot sidecar planned by planWholeSkillsSnapshotSidecar as on disk. */
export function noteWholeSkillsSnapshotSidecarWritten(filePath: string): void {
  REF_CACHE.delete(filePath);
  HYDRATED_WHOLE_SNAPSHOT_CACHE.delete(filePath);
  WRITTEN_REFS.add(filePath);
}

async function writeWholeSnapshotFile(filePath: string, text: string): Promise<void> {
  await writeTextAtomic(filePath, text, { mode: 0o600, ensureDirMode: 0o700 });
}

/**
 * The snapshot for `ref` exactly as persisted (field refs, not hydrated), or undefined. For
 * readers that never hydrated (store-read.ts). Shared: never mutate it.
 */
export function loadPersistedSkillsSnapshotByRef(
  storePath: string,
  ref: string,
): PersistedSessionSkillSnapshot | undefined {
  const filePath = path.join(resolveSkillsSnapshotDir(storePath), `${ref}${WHOLE_SNAPSHOT_SUFFIX}`);
  const raw = readRefPayload(filePath);
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as PersistedSessionSkillSnapshot)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The SHARED hydrated snapshot for `ref` (prompt and resolvedSkills filled in), or undefined when
 * the sidecar is missing or unreadable (warned once). Never mutate it: the lazy entry field hands
 * out a private copy.
 */
export function loadHydratedSkillsSnapshotByRef(
  storePath: string,
  ref: string,
): SessionSkillSnapshot | undefined {
  const filePath = path.join(resolveSkillsSnapshotDir(storePath), `${ref}${WHOLE_SNAPSHOT_SUFFIX}`);
  if (HYDRATED_WHOLE_SNAPSHOT_CACHE.has(filePath)) {
    const cached = HYDRATED_WHOLE_SNAPSHOT_CACHE.get(filePath);
    HYDRATED_WHOLE_SNAPSHOT_CACHE.delete(filePath);
    HYDRATED_WHOLE_SNAPSHOT_CACHE.set(filePath, cached);
    return cached;
  }
  const raw = readRefPayload(filePath);
  let hydrated: SessionSkillSnapshot | undefined;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        hydrated = hydrateSkillsSnapshot({
          storePath,
          snapshot: parsed as PersistedSessionSkillSnapshot,
        });
      } else {
        log.warn("skills snapshot sidecar is not an object; reading it as absent", { filePath });
      }
    } catch {
      log.warn("skills snapshot sidecar is not valid JSON; reading it as absent", { filePath });
    }
  }
  HYDRATED_WHOLE_SNAPSHOT_CACHE.set(filePath, hydrated);
  while (HYDRATED_WHOLE_SNAPSHOT_CACHE.size > REF_CACHE_MAX_ENTRIES) {
    const oldest = HYDRATED_WHOLE_SNAPSHOT_CACHE.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    HYDRATED_WHOLE_SNAPSHOT_CACHE.delete(oldest);
  }
  return hydrated;
}
