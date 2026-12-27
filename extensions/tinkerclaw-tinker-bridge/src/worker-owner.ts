/**
 * FORK 2026-12-22 (bug id foreign-worker-adopted): whose a worker on the file transport is. Every gateway of one Linux
 * user keeps its workers in the same runtime folder: also a second one with its own state folder
 * (docs/gateway/multiple-gateways.md), and `openclaw agent --local` beside the gateway. An adoption scan took every
 * worker it found there for a leftover, also those a running gateway was at work with. So `meta.json` names the owner.
 */
import fs from "node:fs";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";

export type WorkerOwner = {
  /** The state folder its process serves. Another folder is another gateway. */
  stateDir: string;
  pid: number;
  /** When that process started: a process id is given out again. Null where the system does not say. */
  since: string | null;
};

/** The start time of a process in ticks since the boot (proc(5), field 22). Null: there is none, or it has ended. */
function startOf(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const [state, ...rest] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return state === "Z" || state === "X" ? null : (rest[18] ?? null);
  } catch {
    return null;
  }
}

export function isRunning(pid: number): boolean {
  return startOf(pid) !== null;
}

export function thisOwner(): WorkerOwner {
  let stateDir = resolveStateDir();
  try {
    stateDir = fs.realpathSync(stateDir);
  } catch {
    // not made yet: its name has to do
  }
  return { stateDir, pid: process.pid, since: startOf(process.pid) };
}

/**
 * What a scan of this process may do with a worker: take it (`ours`: this gateway or the one before it started it), look
 * again later (`busy`: a process of this state folder still has it), or leave it to another gateway (`foreign`).
 * `abandoned`: another gateway's, which no longer runs.
 */
export type WorkerClaim = "ours" | "busy" | "foreign" | "abandoned";

/** One without an owner is of an older version: ours, as before. */
export function claimOn(owner: WorkerOwner | undefined): WorkerClaim {
  if (!owner) {
    return "ours";
  }
  const me = thisOwner();
  const lives = owner.since !== null && startOf(owner.pid) === owner.since;
  if (owner.stateDir !== me.stateDir) {
    return lives ? "foreign" : "abandoned";
  }
  return lives && owner.pid !== me.pid ? "busy" : "ours";
}
