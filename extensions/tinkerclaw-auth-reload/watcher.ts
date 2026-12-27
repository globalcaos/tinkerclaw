/**
 * FORK: notices a login that another program wrote (a login in the terminal, Claude Code, a backup put back).
 *
 * The gateway keeps the login store of every agent in memory. Each second the files are compared with what they were.
 * After a change the copies in memory are dropped, so the next request reads the file, and the connected pages are told
 * when the text is another one.
 *
 * FORK 2026-12-22: by stat, not by a file watch. A watch belongs to one folder that exists now. It went deaf, without a
 * word, when that folder was made later, moved away or not readable for a moment, when the target of a linked file was
 * replaced, and when the system had no watch left; from then on a renewed login was ignored until the next restart.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  listAgentIds,
  resolveAgentDir,
} from "openclaw/plugin-sdk/agent-runtime";
import { resolveAuthStorePath } from "openclaw/plugin-sdk/fork-auth-admin";
import type { GatewayBroadcastFn } from "openclaw/plugin-sdk/fork-gateway-broadcast";
import {
  getRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/runtime-config-snapshot";

const CHECK_EVERY_MS = 1000;
/** Time for a program that writes the file in several steps. */
const SETTLE_MS = 500;

/** Module-level broadcast ref: that of the running gateway, since a restart can happen inside the process. */
let broadcastFn: GatewayBroadcastFn | null = null;

export function setBroadcast(fn: GatewayBroadcastFn): void {
  broadcastFn = fn;
}

export function getBroadcast(): GatewayBroadcastFn | null {
  return broadcastFn;
}

let checkTimer: ReturnType<typeof setInterval> | null = null;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
/** Each store's path with what its file looked like at the last check. */
const seen = new Map<string, string>();
/** Each store's path with a hash of the text that the pages know of. */
const told = new Map<string, string>();

/** Whether the text is another one than at the last call. */
function hasNewText(file: string): boolean {
  let hash = "not there";
  try {
    hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {}
  const isNew = told.get(file) !== hash;
  told.set(file, hash);
  return isNew;
}

function dropMemory(): void {
  settleTimer = null;
  // Always: between two looks the text may have been another one, and somebody may have read it.
  clearRuntimeAuthProfileStoreSnapshots();
  // The gateway writes the store again after each run, with the same text. Every open page would read all its numbers anew.
  if ([...seen.keys()].filter(hasNewText).length === 0) {
    return;
  }
  console.log("[auth-reload] a login store changed, next request reads it from disk");
  broadcastFn?.("auth.profiles.updated", { source: "file-watcher", clearAll: true });
}

function look(file: string): string {
  try {
    const { dev, ino, size, mtimeMs, ctimeMs } = fs.statSync(file);
    return [dev, ino, size, mtimeMs, ctimeMs].join(" ");
  } catch {
    return "not there";
  }
}

function check(startConfig: OpenClawConfig): void {
  const config = getRuntimeConfigSnapshot() ?? startConfig;
  const agentDirs = listAgentIds(config).map((id) => resolveAgentDir(config, id));
  // The first one, without an agent's folder, is the main store.
  for (const file of new Set([undefined, ...agentDirs].map((dir) => resolveAuthStorePath(dir)))) {
    const before = seen.get(file);
    const now = look(file);
    seen.set(file, now);
    if (before === undefined) {
      hasNewText(file);
    } else if (before !== now) {
      clearTimeout(settleTimer ?? undefined);
      settleTimer = setTimeout(dropMemory, SETTLE_MS);
    }
  }
}

/** Runs once per process, however often it is called: register() runs once per plugin-registry build, 5x per boot. */
export function startAuthProfileWatcher(config: OpenClawConfig): void {
  if (checkTimer) {
    return;
  }
  check(config);
  checkTimer = setInterval(check, CHECK_EVERY_MS, config);
  checkTimer.unref();
  console.log(`[auth-reload] checking every second: ${[...seen.keys()].join(", ")}`);
}

export function stopAuthProfileWatcher(): void {
  clearInterval(checkTimer ?? undefined);
  clearTimeout(settleTimer ?? undefined);
  checkTimer = null;
  settleTimer = null;
  seen.clear();
  told.clear();
}
