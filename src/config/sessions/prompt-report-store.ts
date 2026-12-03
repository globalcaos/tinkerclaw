import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createSubsystemLogger } from "../../logging/subsystem.js";

/**
 * FORK 2026-11-29 — `systemPromptReport` sidecars.
 *
 * MEASURED (live Pi store, 2026-11-29): `systemPromptReport` was 4.74 MB of a 12.6 MB
 * sessions.json (68.5 %), one ~9 KB report per entry. It is diagnostic data: the readers are the
 * active session's run (bootstrap-warning dedup, CLI compaction sizing), `/context` and
 * `sessions.usage` with `includeContextWeight`. No listing, lookup or save needs it.
 *
 * LAYOUT: one immutable file per distinct report, named by a 16-hex sha256 prefix of its JSON:
 * `<agentDir>/session-prompt-reports/<store name>/<ref>.json`. A sibling of `sessions/`, like
 * the skills sidecars, so the transcript sweepers scoped to the store directory never see them;
 * one sub-directory per store file, so the collector below can only ever see one store's refs.
 *
 * Every run writes a new report (its `generatedAt` changes), so superseded files are collected:
 * a file is removed only when no entry of the hot or cold file references it AND its mtime is
 * older than the grace period. A save touches the files it supersedes, so the grace counts from
 * the moment a report stopped being current, and a process still holding the old ref (a clone
 * taken before the run) can read it for that long. Superseded diagnostics are what the single
 * file overwrote in place before: no chat, entry or transcript is ever removed here.
 */

const log = createSubsystemLogger("sessions/prompt-report");

export const PROMPT_REPORT_DIR_NAME = "session-prompt-reports";

const REF_HEX_LENGTH = 16;
const REF_PATTERN = /^[0-9a-f]{16}$/;

/** Parsed reports kept in memory; the hot file holds ~130 live sessions on the Pi. */
const PARSED_CACHE_MAX_ENTRIES = 256;
/** JSON text -> ref, so an unchanged report is hashed once. */
const CONTENT_REF_MEMO_MAX_ENTRIES = 256;

const PARSED_CACHE = new Map<string, unknown>();
const CONTENT_REF_MEMO = new Map<string, string>();
const WRITTEN = new Set<string>();

export const DEFAULT_PROMPT_REPORT_GC_GRACE_MS = 24 * 60 * 60 * 1000;
const GC_MIN_INTERVAL_MS = 60 * 60 * 1000;
const lastGcAtByDir = new Map<string, number>();

export function clearPromptReportCachesForTest(): void {
  PARSED_CACHE.clear();
  CONTENT_REF_MEMO.clear();
  WRITTEN.clear();
  lastGcAtByDir.clear();
}

export function isValidPromptReportRef(ref: unknown): ref is string {
  return typeof ref === "string" && REF_PATTERN.test(ref);
}

function sanitizeStoreName(storePath: string): string {
  const base = path.basename(storePath).replace(/\.json$/i, "");
  const safe = base.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
  return safe.length > 0 ? safe : "store";
}

/** `<agentDir>/sessions/sessions.json` -> `<agentDir>/session-prompt-reports/sessions`. */
export function resolvePromptReportDir(storePath: string): string {
  const storeDir = path.dirname(path.resolve(storePath));
  const base = path.basename(storeDir) === "sessions" ? path.dirname(storeDir) : storeDir;
  return path.join(base, PROMPT_REPORT_DIR_NAME, sanitizeStoreName(storePath));
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

export function promptReportContentRef(json: string): string {
  const cached = CONTENT_REF_MEMO.get(json);
  if (cached !== undefined) {
    remember(CONTENT_REF_MEMO, json, cached, CONTENT_REF_MEMO_MAX_ENTRIES);
    return cached;
  }
  const ref = createHash("sha256").update(json, "utf8").digest("hex").slice(0, REF_HEX_LENGTH);
  remember(CONTENT_REF_MEMO, json, ref, CONTENT_REF_MEMO_MAX_ENTRIES);
  return ref;
}

/**
 * The SHARED parsed report for `ref`, or undefined (missing or unreadable sidecar: warned once
 * per process). Callers must not mutate it; the lazy field hands out a private copy.
 */
export function loadPromptReportByRef(dir: string, ref: string): unknown {
  const filePath = path.join(dir, `${ref}.json`);
  if (PARSED_CACHE.has(filePath)) {
    const cached = PARSED_CACHE.get(filePath);
    remember(PARSED_CACHE, filePath, cached, PARSED_CACHE_MAX_ENTRIES);
    return cached;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      log.warn("prompt report sidecar is not an object; reading it as absent", { filePath });
      parsed = undefined;
    }
  } catch (err) {
    log.warn("prompt report sidecar missing or unreadable; reading it as absent", {
      filePath,
      code: (err as NodeJS.ErrnoException | null)?.code,
    });
    parsed = undefined;
  }
  remember(PARSED_CACHE, filePath, parsed, PARSED_CACHE_MAX_ENTRIES);
  return parsed;
}

/**
 * Concurrent sidecar writes in one save; the migration writes one per entry (520 on the Pi).
 * FORK 2026-11-29 (integration): 64, was 16. Every round of the batch is several awaited file
 * operations, and on a busy main thread each await waits behind the other work. A copy of the live
 * store (449 reports, 164 whole snapshots), main thread shared with 20 ms tasks, on the Spark: the
 * first save took 7.9 s at 16 and 4.9 s at 64, twice each.
 */
const SIDECAR_WRITE_CONCURRENCY = 64;

/**
 * Write every sidecar of one save that is not already on disk: tmp file, fsync, rename, with
 * bounded concurrency, then ONE fsync of the directory. Resolves only when all of them are
 * durable, so the store file that references them can be written next. `writeOne` replaces the
 * per-file write (tests inject faults through it).
 */
export async function ensurePromptReportSidecars(
  dir: string,
  items: ReadonlyArray<{ ref: string; json: string }>,
  beforeEach?: (filePath: string) => void,
): Promise<number> {
  const pending: Array<{ filePath: string; json: string }> = [];
  const seen = new Set<string>();
  for (const item of items) {
    const filePath = path.join(dir, `${item.ref}.json`);
    if (seen.has(filePath) || WRITTEN.has(filePath)) {
      continue;
    }
    seen.add(filePath);
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile() && stat.size > 0) {
        WRITTEN.add(filePath);
        continue;
      }
    } catch {
      // Missing: write it below.
    }
    pending.push({ filePath, json: item.json });
  }
  return await writeSidecarFilesDurably(dir, pending, {
    beforeEach,
    onWritten: (filePath) => {
      WRITTEN.add(filePath);
      PARSED_CACHE.delete(filePath);
    },
  });
}

/**
 * The durable batch write behind ensurePromptReportSidecars, for any sidecar files of one
 * directory: each one tmp + fsync + rename, SIDECAR_WRITE_CONCURRENCY at a time, then ONE fsync of
 * the directory. Resolves when all of them are durable. Also used for the whole skills-snapshot
 * sidecars (store-layout.ts): written one by one, each through its own directory fsync, they were
 * ~12 awaited file operations apiece, and on a busy main thread every one of those waits behind
 * the other work (integration review 2026-11-29: the first save of the real store took 52 s on the
 * Spark with the main thread shared with 20 ms tasks, almost all of it those sequential awaits).
 */
export async function writeSidecarFilesDurably(
  dir: string,
  pending: ReadonlyArray<{ filePath: string; json: string }>,
  hooks: {
    /** Runs before each file's write (tests inject faults through it). */
    beforeEach?: (filePath: string) => void;
    /** Runs once a file is renamed into place (before the directory fsync). */
    onWritten?: (filePath: string) => void;
  } = {},
): Promise<number> {
  if (pending.length === 0) {
    return 0;
  }
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const item = pending[next++];
      if (!item) {
        continue;
      }
      hooks.beforeEach?.(item.filePath);
      await writeDurableNoDirSync(item.filePath, item.json);
      hooks.onWritten?.(item.filePath);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SIDECAR_WRITE_CONCURRENCY, pending.length) }, worker),
  );
  try {
    const handle = await fs.promises.open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    // Best effort: some filesystems cannot sync a directory.
  }
  return pending.length;
}

async function writeDurableNoDirSync(filePath: string, text: string): Promise<void> {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.promises.open(tmp, "w", 0o600);
    try {
      await handle.writeFile(text, { encoding: "utf8" });
      await handle.sync();
    } finally {
      await handle.close().catch(() => undefined);
    }
    await fs.promises.rename(tmp, filePath);
  } finally {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
  }
}

/** Mark superseded sidecars: their mtime starts the collector's grace period. Best effort. */
export async function touchSupersededPromptReports(
  dir: string,
  refs: Iterable<string>,
): Promise<void> {
  const now = new Date();
  for (const ref of refs) {
    await fs.promises.utimes(path.join(dir, `${ref}.json`), now, now).catch(() => undefined);
  }
}

export function resolvePromptReportGcGraceMs(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.OPENCLAW_SESSION_STORE_REPORT_GC?.trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") {
    return null;
  }
  const hours = Number(env.OPENCLAW_SESSION_STORE_REPORT_GC_GRACE_HOURS);
  return Number.isFinite(hours) && hours > 0
    ? hours * 60 * 60 * 1000
    : DEFAULT_PROMPT_REPORT_GC_GRACE_MS;
}

/**
 * Remove report sidecars that no entry references and that were last written or superseded
 * before the grace period. At most once an hour per directory unless `force`. Runs under the
 * store lock, after the store files that hold `referenced` are on disk.
 */
export async function collectUnreferencedPromptReports(params: {
  dir: string;
  referenced: ReadonlySet<string>;
  nowMs?: number;
  graceMs?: number | null;
  force?: boolean;
}): Promise<{ removed: number; kept: number }> {
  const graceMs = params.graceMs === undefined ? resolvePromptReportGcGraceMs() : params.graceMs;
  if (graceMs === null) {
    return { removed: 0, kept: 0 };
  }
  const nowMs = params.nowMs ?? Date.now();
  const dir = path.resolve(params.dir);
  const last = lastGcAtByDir.get(dir);
  if (!params.force && last !== undefined && nowMs - last < GC_MIN_INTERVAL_MS) {
    return { removed: 0, kept: 0 };
  }
  lastGcAtByDir.set(dir, nowMs);
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return { removed: 0, kept: 0 };
  }
  let removed = 0;
  let kept = 0;
  for (const name of names) {
    if (name.endsWith(".tmp")) {
      // A save killed mid-write leaves its temp file; it was never referenced.
      const tmpPath = path.join(dir, name);
      const stat = await fs.promises.stat(tmpPath).catch(() => undefined);
      if (stat && nowMs - stat.mtimeMs >= graceMs) {
        await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
      }
      continue;
    }
    if (!name.endsWith(".json")) {
      continue;
    }
    const ref = name.slice(0, -".json".length);
    if (!isValidPromptReportRef(ref) || params.referenced.has(ref)) {
      continue;
    }
    const filePath = path.join(dir, name);
    let mtimeMs: number;
    try {
      mtimeMs = (await fs.promises.stat(filePath)).mtimeMs;
    } catch {
      continue;
    }
    if (nowMs - mtimeMs < graceMs) {
      kept += 1;
      continue;
    }
    await fs.promises.rm(filePath, { force: true }).catch(() => undefined);
    WRITTEN.delete(filePath);
    PARSED_CACHE.delete(filePath);
    removed += 1;
  }
  if (removed > 0) {
    log.info("collected superseded prompt report sidecars", { dir, removed, kept });
  }
  return { removed, kept };
}
