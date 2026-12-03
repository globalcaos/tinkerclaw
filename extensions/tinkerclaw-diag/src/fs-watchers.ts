/**
 * FORK 2026-11-29: who holds the gateway's file watchers.
 *
 * On the Pi the active FSEventWrap handles (one per fs.watch, so one per directory chokidar
 * watches) grew from 12 to 526 in 24 minutes, and nothing named their owner. This wraps fs.watch
 * once, from the plugin's register(), and keeps each live watcher with the first caller outside
 * node's internals and node_modules (and the node_modules package it went through, if any), until
 * the watcher emits "close". diag.caches reports the live count by owner, beside the process's own
 * FSEventWrap count: the difference is watchers opened before the plugin loaded.
 *
 * Cost: one captured stack per fs.watch call, and one Map entry per live watcher.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const INSTALLED = Symbol.for("openclaw.diag.fsWatchers");

type Live = { owner: string; via: string | null; path: string };

export type FsWatcherOwnerRow = { owner: string; via: string | null; live: number; sample: string };

export type FsWatchersReport = {
  /** False when the wrapper is not installed (the plugin's watchAccounting is off). */
  tracking: boolean;
  /** Watchers opened since the wrapper was installed and not closed yet. */
  live: number;
  /** process.getActiveResourcesInfo() entries of type FSEventWrap: every fs.watch handle. */
  fs_event_handles: number;
  opened: number;
  closed: number;
  by_owner: FsWatcherOwnerRow[];
};

type State = { live: Map<fs.FSWatcher, Live>; opened: number; closed: number };

function state(): State | undefined {
  return (globalThis as Record<symbol, State | undefined>)[INSTALLED];
}

/** "dir/file.js:line" of a stack frame, or null for node's own frames. */
function frameLocation(frame: string): string | null {
  const match = /\(?((?:file:\/\/)?[^\s()]+):(\d+):\d+\)?$/.exec(frame.trim());
  if (!match) {
    return null;
  }
  const file = match[1]!.replace(/^file:\/\//, "");
  if (file.startsWith("node:") || !file.includes("/")) {
    return null;
  }
  return `${file}:${match[2]}`;
}

function shortLocation(location: string): string {
  const parts = location.split("/");
  return parts.slice(-2).join("/");
}

/** The first caller outside node and this file, and the node_modules package on the way. */
export function attributeWatcher(
  stack: string,
  self: string,
): { owner: string; via: string | null } {
  let via: string | null = null;
  for (const frame of stack.split("\n").slice(1)) {
    const location = frameLocation(frame);
    if (!location || location.includes(self)) {
      continue;
    }
    // The last node_modules in the path names the package; a gateway installed from npm is the
    // caller we look for, not a library it goes through.
    const pkg = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(location);
    if (pkg && pkg[1] !== "openclaw") {
      via ??= pkg[1]!;
      continue;
    }
    return { owner: shortLocation(location), via };
  }
  return { owner: "(unknown)", via };
}

/** Wraps fs.watch once per process. Returns false when it was already wrapped. */
export function installFsWatcherAccounting(): boolean {
  const g = globalThis as Record<symbol, State | undefined>;
  if (g[INSTALLED]) {
    return false;
  }
  const s: State = { live: new Map(), opened: 0, closed: 0 };
  g[INSTALLED] = s;
  const original = fs.watch;
  // This module's own frames (the wrapper): its file in source, the plugin's bundle in dist.
  const self = fileURLToPath(import.meta.url);
  const wrapped = function watch(this: unknown, ...args: unknown[]) {
    const watcher = (original as (...a: unknown[]) => fs.FSWatcher).apply(this, args);
    const { owner, via } = attributeWatcher(new Error().stack ?? "", self);
    s.opened++;
    s.live.set(watcher, { owner, via, path: String(args[0]) });
    watcher.once("close", () => {
      if (s.live.delete(watcher)) {
        s.closed++;
      }
    });
    return watcher;
  } as typeof fs.watch;
  fs.watch = wrapped;
  // ESM `import { watch } from "node:fs"` bindings follow the patched export only after this.
  syncBuiltinESMExports();
  return true;
}

export function fsWatchersReport(top = 20): FsWatchersReport {
  const s = state();
  const handles = process.getActiveResourcesInfo().filter((type) => type === "FSEventWrap").length;
  if (!s) {
    return {
      tracking: false,
      live: 0,
      fs_event_handles: handles,
      opened: 0,
      closed: 0,
      by_owner: [],
    };
  }
  const rows = new Map<string, FsWatcherOwnerRow>();
  for (const { owner, via, path } of s.live.values()) {
    const key = `${owner}\u0000${via ?? ""}`;
    const row = rows.get(key);
    if (row) {
      row.live++;
    } else {
      rows.set(key, { owner, via, live: 1, sample: path });
    }
  }
  return {
    tracking: true,
    live: s.live.size,
    fs_event_handles: handles,
    opened: s.opened,
    closed: s.closed,
    by_owner: [...rows.values()].toSorted((a, b) => b.live - a.live).slice(0, top),
  };
}
