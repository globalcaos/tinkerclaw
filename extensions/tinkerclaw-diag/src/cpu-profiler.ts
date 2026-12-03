/**
 * FORK 2026-11-28: CPU profile of this process, taken from inside it.
 *
 * Uses an in-process `node:inspector` Session and the Profiler domain: no
 * inspector port, no flag, no signal (SIGUSR1 means "restart" to the gateway).
 * The wait between start and stop is a timer, so the loop keeps serving chats
 * while the profile runs. One profile at a time per process.
 */
import fs from "node:fs/promises";
import { Session } from "node:inspector/promises";
import path from "node:path";
import { writeDump } from "./dump-dir.js";
import { type CpuProfile, type ProfileSummary, summarizeProfile } from "./profile-summary.js";

export const DEFAULT_PROFILE_DIR = "/tmp/openclaw-diag";
export const DEFAULT_SECONDS = 30;
export const MAX_SECONDS = 120;
export const DEFAULT_TOP = 40;
export const KEEP_FILES = 5;
/** Profiler.setSamplingInterval takes microseconds: 1 ms. */
const SAMPLING_INTERVAL_US = 1000;

export type CpuProfileResult = ProfileSummary & { file: string };

export class ProfileBusyError extends Error {
  readonly code = "busy";
  constructor(running: { startedAt: number; seconds: number }) {
    super(
      `a CPU profile is already running (started ${new Date(running.startedAt).toISOString()}, ` +
        `${running.seconds}s); wait for it to finish`,
    );
    this.name = "ProfileBusyError";
  }
}

let running: { startedAt: number; seconds: number } | undefined;

export function profileInFlight(): boolean {
  return running !== undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `2026-11-28T18:47:00.123Z` -> `cpu-2026-11-28T18-47-00-123Z.cpuprofile`, sortable by name. */
function profileFileName(now: Date): string {
  return `cpu-${now.toISOString().replace(/[:.]/g, "-")}.cpuprofile`;
}

/** Removes `cpu-*.cpuprofile` files beyond the newest `keep`. Returns the removed names. */
export async function pruneProfiles(dir: string, keep: number): Promise<string[]> {
  const names = (await fs.readdir(dir))
    .filter((n) => n.startsWith("cpu-") && n.endsWith(".cpuprofile"))
    .toSorted()
    .toReversed();
  const stale = names.slice(keep);
  for (const name of stale) {
    await fs.rm(path.join(dir, name), { force: true });
  }
  return stale;
}

export async function takeCpuProfile(
  opts: { seconds?: number; top?: number; dir?: string; keep?: number } = {},
): Promise<CpuProfileResult> {
  const seconds = opts.seconds ?? DEFAULT_SECONDS;
  if (running) {
    throw new ProfileBusyError(running);
  }
  // Claimed before the first await, so a second call in the same tick is refused.
  running = { startedAt: Date.now(), seconds };
  const dir = opts.dir ?? DEFAULT_PROFILE_DIR;
  const session = new Session();
  try {
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: SAMPLING_INTERVAL_US });
    await session.post("Profiler.start");
    await sleep(seconds * 1000);
    const { profile } = (await session.post("Profiler.stop")) as { profile: CpuProfile };
    await session.post("Profiler.disable");

    const file = await writeDump(dir, profileFileName(new Date()), JSON.stringify(profile));
    await pruneProfiles(dir, opts.keep ?? KEEP_FILES);

    return { file, ...summarizeProfile(profile, { top: opts.top ?? DEFAULT_TOP }) };
  } finally {
    try {
      session.disconnect();
    } catch {
      // already closed
    }
    running = undefined;
  }
}
