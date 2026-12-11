import fs from "node:fs";
import { registerCache } from "../infra/cache-accounting.js";
import {
  loadSubagentRegistryFromDisk,
  resolveSubagentRegistryPath,
  saveSubagentRegistryToDisk,
} from "./subagent-registry.store.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function persistSubagentRunsToDisk(runs: Map<string, SubagentRunRecord>) {
  // This process's own write: the parsed copy below is stale from here on, whatever the stat says.
  diskCopy = undefined;
  try {
    saveSubagentRegistryToDisk(runs);
  } catch {
    // ignore persistence failures
  }
}

export function restoreSubagentRunsFromDisk(params: {
  runs: Map<string, SubagentRunRecord>;
  mergeOnly?: boolean;
}) {
  const restored = loadSubagentRegistryFromDisk();
  if (restored.size === 0) {
    return 0;
  }
  let added = 0;
  for (const [runId, entry] of restored.entries()) {
    if (!runId || !entry) {
      continue;
    }
    if (params.mergeOnly && params.runs.has(runId)) {
      continue;
    }
    params.runs.set(runId, entry);
    added += 1;
  }
  return added;
}

/**
 * FORK 2026-12-08 (offload v2, lane H hotfix; bug-log `sessions-list-rereads-subagent-runs`) — every
 * snapshot below re-read and re-parsed `subagents/runs.json`, and sessions.list takes several per
 * session row (the row's own run, its controller's runs, each child's latest run and descendants).
 * With 642 sessions and 15-19 Tinker tabs calling sessions.list every ~12 s, that re-read was the
 * gateway's top allocator on 2026-12-08 (684 MB per 30 s at 21:30) while the loop sat 52-62 %
 * blocked. A read scope reads the file ONCE for one synchronous pass (one sessions.list call, one
 * row rebuild); every snapshot inside it merges that one read. Inside a synchronous pass the
 * in-memory runs cannot change, and the file is read once instead of being read part-way through a
 * write by a later row, so the rows are what they were or more consistent. Outside a scope nothing
 * changes.
 */
let diskReadScope: { runs: Map<string, SubagentRunRecord> | null } | null = null;
let diskReads = 0;
let readScopeEnabled = true;

/** Test seam: false = every snapshot reads the file again (the reference the parity test compares). */
export function __setSubagentRunsReadScopeEnabledForTest(enabled: boolean): void {
  readScopeEnabled = enabled;
}

export function withSubagentRunsReadScope<T>(fn: () => T): T {
  if (diskReadScope || !readScopeEnabled) {
    return fn();
  }
  diskReadScope = { runs: null };
  try {
    return fn();
  } finally {
    diskReadScope = null;
  }
}

/** Test seam: how many times the snapshot read `runs.json` since the process started. */
export function __subagentRunsDiskReadsForTest(): number {
  return diskReads;
}

/**
 * FORK 2026-12-09 (gateway RAM, lane CHURN; bug-log `subagent-runs-reparsed-per-row`) — the read
 * scope above made it one parse per pass, but a pass runs for every `sessions.changed` row rebuild,
 * i.e. on every transcript append of every session, and the file rarely changes between two of them.
 * The parsed map is kept while the file's (inode, size, mtime) are unchanged; any write moves one of
 * them. A write in the same clock tick as the read could keep all three (same size, coarse mtime),
 * so a read made less than RACY_MS after the file's mtime is not trusted on the next call (the
 * "racy git" rule): the file is read again until it has been quiet that long. This process's own
 * writes (persistSubagentRunsToDisk) drop the copy at once. One parsed copy, replaced, never grown.
 * Snapshot readers treat the records as read-only, as they already did inside one read scope.
 */
const RACY_MS = 2_000;
let diskCopy:
  | {
      path: string;
      ino: number;
      size: number;
      mtimeMs: number;
      readAtMs: number;
      runs: Map<string, SubagentRunRecord>;
    }
  | undefined;
let diskCopyHits = 0;

registerCache("subagents.runs-json", () => ({
  entries: diskCopy?.runs.size ?? 0,
  bytes: diskCopy?.size ?? 0,
  bytesBasis: "file",
  limitBytes: null,
  limitEntries: null,
  hits: diskCopyHits,
  misses: diskReads,
  note: "one parsed copy of subagents/runs.json, kept while its inode, size and mtime hold",
}));

/** Test seam: forget the parsed copy. */
export function __resetSubagentRunsDiskCopyForTest(): void {
  diskCopy = undefined;
  diskCopyHits = 0;
}

function statRegistryFile(pathname: string): fs.Stats | undefined {
  try {
    return fs.statSync(pathname);
  } catch {
    return undefined;
  }
}

function readSubagentRunsFromDisk(): Map<string, SubagentRunRecord> {
  const pathname = resolveSubagentRegistryPath();
  const st = statRegistryFile(pathname);
  const held = diskCopy;
  if (
    st &&
    held &&
    held.path === pathname &&
    held.ino === st.ino &&
    held.size === st.size &&
    held.mtimeMs === st.mtimeMs &&
    held.readAtMs - held.mtimeMs >= RACY_MS
  ) {
    diskCopyHits += 1;
    return held.runs;
  }
  diskReads += 1;
  const readAtMs = Date.now();
  const runs = loadSubagentRegistryFromDisk();
  // Kept only when the file did not move during the read (a stat after it agrees with the one
  // before), so the copy is exactly the bytes the key names.
  const after = st ? statRegistryFile(pathname) : undefined;
  diskCopy =
    st && after && after.ino === st.ino && after.size === st.size && after.mtimeMs === st.mtimeMs
      ? { path: pathname, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, readAtMs, runs }
      : undefined;
  return runs;
}

function loadSubagentRunsFromDiskForRead(): Map<string, SubagentRunRecord> {
  if (diskReadScope?.runs) {
    return diskReadScope.runs;
  }
  if (!readScopeEnabled) {
    // The parity reference (seam above): a fresh read for every snapshot, no copy kept or used.
    diskReads += 1;
    return loadSubagentRegistryFromDisk();
  }
  const runs = readSubagentRunsFromDisk();
  if (diskReadScope) {
    diskReadScope.runs = runs;
  }
  return runs;
}

export function getSubagentRunsSnapshotForRead(
  inMemoryRuns: Map<string, SubagentRunRecord>,
): Map<string, SubagentRunRecord> {
  const merged = new Map<string, SubagentRunRecord>();
  const shouldReadDisk =
    process.env.OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_DISK === "1" ||
    !(process.env.VITEST || process.env.NODE_ENV === "test");
  if (shouldReadDisk) {
    try {
      // Persisted state lets other worker processes observe active runs.
      for (const [runId, entry] of loadSubagentRunsFromDiskForRead().entries()) {
        merged.set(runId, entry);
      }
    } catch {
      // Ignore disk read failures and fall back to local memory.
    }
  }
  for (const [runId, entry] of inMemoryRuns.entries()) {
    merged.set(runId, entry);
  }
  return merged;
}
