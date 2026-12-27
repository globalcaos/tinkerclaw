/**
 * FORK: prefrontal/persistence — Atomic JSON save/load for topology snapshots
 *
 * Provides `saveState()` and `loadState()` for persisting the Prefrontal topology
 * graph (`TopologySnapshot`) to disk as JSON. Writes use a tmp+rename pattern to
 * prevent corruption on crash; the temporary file is always a new one, so nothing
 * that waits at its path (a link to another file) is written through. Called by the plugin's `gateway_start` (restore)
 * and `gateway_stop` (persist) hooks so agent topology survives gateway restarts.
 *
 * Wired in by: imported from `./persistence.js` in `extensions/prefrontal/index.ts`
 */
import { randomUUID } from "node:crypto";
import { writeFileSync, readFileSync, renameSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { TopologySnapshot } from "./topology.js";

export function saveState(filePath: string, snapshot: TopologySnapshot): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(snapshot), { encoding: "utf-8", flag: "wx" });
    renameSync(tmp, filePath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function loadState(filePath: string): TopologySnapshot | null {
  try {
    if (!existsSync(filePath)) {
      return null;
    }
    const raw = readFileSync(filePath, "utf-8");
    const data = JSON.parse(raw);
    if (data && Array.isArray(data.nodes) && Array.isArray(data.edges)) {
      return data as TopologySnapshot;
    }
    return null;
  } catch {
    return null;
  }
}
