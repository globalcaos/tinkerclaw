/**
 * The routing calls of the most recent ORCA run, read from the end of the Conductor's log
 * (`~/.openclaw/orca-routes.jsonl`, one JSON row per routed unit). The log only grows and the panel
 * asks on every refresh, so the file is never read whole.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** The panel shows at most this many rows. */
const MAX_ROWS = 64;
/** Room for MAX_ROWS rows of 4 KB each; a row is a few hundred bytes. */
const TAIL_BYTES = MAX_ROWS * 4096;

export type RouteRow = Record<string, unknown>;

function readTail(file: string): string {
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    const text = buf.toString("utf-8", 0, readSync(fd, buf, 0, buf.length, start));
    // Unless the file starts here, the first line is the end of a longer one.
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    closeSync(fd);
  }
}

/** The rows of the latest run, or the last few when no row names one. Throws when there is no log. */
export function latestRoutes(file: string): RouteRow[] {
  const rows: RouteRow[] = [];
  for (const line of readTail(file).split("\n")) {
    if (!line.trim()) {
      continue;
    }
    try {
      rows.push(JSON.parse(line) as RouteRow);
    } catch {
      /* skip a torn line */
    }
  }
  const recent = rows.slice(-MAX_ROWS);
  const lastRun = recent.findLast((r) => r?.run)?.run;
  // The Conductor was invoked without --run (a manual `plan` call): no run to group by.
  return lastRun ? recent.filter((r) => r?.run === lastRun) : recent.slice(-8);
}
