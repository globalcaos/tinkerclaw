/**
 * FORK 2026-09-21 — the mtime+size-validated cache in tinker-bridge-session-map.ts.
 *
 * Contract under test: a second lookup against an unchanged file costs no disk read; a rewrite
 * (different mtime/size) is picked up on the next lookup. The map was 1.86 MB on the live gateway
 * and was re-read + re-parsed on EVERY chat.history call — twice, counting the [duprep-history]
 * logging branch — the same stall class store-cache.ts documents for sessions.json.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import { resolveClaudeCliProvenanceSessionIds } from "./cli-session-history.js";
import {
  __tinkerBridgeSessionMapCacheTesting as cache,
  resolveTinkerBridgeCliSessionIdForOpenclawSession,
} from "./tinker-bridge-session-map.js";

let homeDir = "";

function mapFile(): string {
  return path.join(homeDir, ".openclaw", "tinker-bridge", "session-map.json");
}

function legacyMapFile(): string {
  return path.join(homeDir, ".openclaw", "cc-bridge", "session-map.json");
}

function writeMap(map: Record<string, unknown>, file = mapFile()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(map), "utf-8");
}

/**
 * Set a file's mtime (and atime) to a whole second, so `statSync().mtimeMs` reads it back exactly.
 * A millisecond value goes through a float of seconds and comes back as `…782.999`, and
 * `new Date(…782.999)` truncates it to `…782`: one round trip loses a millisecond.
 */
function setMtime(p: string, ms: number): void {
  const seconds = Math.floor(ms / 1000);
  fs.utimesSync(p, seconds, seconds);
}

/** An unchanged file: written an hour ago, so no recheck window applies. */
function age(p: string): void {
  setMtime(p, Date.now() - 3_600_000);
}

/** A map shaped like the live one: `count` worker keys over 600 OpenClaw sessions. */
function liveShapedMap(count: number): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  for (let i = 0; i < count; i++) {
    map[`tinker-sp-${i.toString(16).padStart(8, "0")}`] = {
      sessionId: `cli-${String(i).padStart(6, "0")}`,
      updatedAt: 1_765_000_000_000 + i,
      openclawSessionId: `oc-${i % 600}`,
    };
  }
  return map;
}

/** Bump mtime past clock granularity so a rewrite is observable even at equal size. */
function touchLater(p: string, plusMs = 2_000): void {
  const st = fs.statSync(p);
  const later = new Date(st.mtimeMs + plusMs);
  fs.utimesSync(p, later, later);
}

function resolve(openclawSessionId: string): string | undefined {
  return resolveTinkerBridgeCliSessionIdForOpenclawSession({ openclawSessionId, homeDir });
}

beforeEach(() => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tinker-bridge-map-cache-"));
  cache.clear();
});

afterEach(() => {
  fs.rmSync(homeDir, { recursive: true, force: true });
});

describe("tinker-bridge session-map cache", () => {
  it("serves a repeat lookup from the parsed cache — no second disk read", () => {
    writeMap({
      "tinker-sp-a": { sessionId: "cli-1", updatedAt: 10, openclawSessionId: "oc-1" },
    });
    expect(resolve("oc-1")).toBe("cli-1");
    const readsAfterFirst = cache.diskReads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    expect(resolve("oc-1")).toBe("cli-1");
    expect(resolve("oc-1")).toBe("cli-1");
    expect(cache.diskReads).toBe(readsAfterFirst);
  });

  it("picks up a rewrite of the file (mtime/size changed)", () => {
    writeMap({
      "tinker-sp-a": { sessionId: "cli-1", updatedAt: 10, openclawSessionId: "oc-1" },
    });
    expect(resolve("oc-1")).toBe("cli-1");
    writeMap({
      "tinker-sp-a": { sessionId: "cli-2-rewritten", updatedAt: 20, openclawSessionId: "oc-1" },
    });
    touchLater(mapFile());
    expect(resolve("oc-1")).toBe("cli-2-rewritten");
  });

  it("a missing file resolves undefined and does not poison later lookups", () => {
    expect(resolve("oc-1")).toBeUndefined();
    writeMap({
      "tinker-sp-a": { sessionId: "cli-1", updatedAt: 10, openclawSessionId: "oc-1" },
    });
    expect(resolve("oc-1")).toBe("cli-1");
  });
});

// FORK 2026-12-08 (perf/ov2-r4) — what one lookup may cost. The parse was already cached; the
// cost left was `for (const _key in map)` on every call, which collects all ~25k keys of the
// parsed map before its first turn (1.38 s of a 47.7 s main-thread profile of the live gateway).
describe("tinker-bridge session-map: per-call cost and invalidation (2026-12-08)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("100 chat.history provenance lookups on an unchanged 25k-entry map: 1 read, 1 parse, 1 key scan", () => {
    writeMap(liveShapedMap(25_000));
    age(mapFile());
    const stats = vi.spyOn(fs, "statSync");
    const reads = vi.spyOn(fs, "readFileSync");
    const entry = { sessionId: "oc-7", updatedAt: 1 } as SessionEntry;
    for (let i = 0; i < 100; i++) {
      // oc-7 holds keys 7, 607, …, 24607; the newest binding is the last one.
      expect(resolveClaudeCliProvenanceSessionIds({ entry, homeDir })).toEqual(["cli-024607"]);
    }
    expect(cache.diskReads).toBe(1);
    expect(cache.parses).toBe(1);
    expect(cache.keyScans).toBe(1);
    expect(reads.mock.calls.filter(([p]) => p === mapFile())).toHaveLength(1);
    // What one call still costs: one stat of the map file.
    expect(stats.mock.calls.filter(([p]) => p === mapFile())).toHaveLength(100);
  });

  it("an empty map falls back to the legacy file, decided once per parse", () => {
    writeMap({});
    writeMap(
      { "cc-sp-a": { sessionId: "legacy-cli", updatedAt: 5, openclawSessionId: "oc-1" } },
      legacyMapFile(),
    );
    age(mapFile());
    age(legacyMapFile());
    for (let i = 0; i < 100; i++) {
      expect(resolve("oc-1")).toBe("legacy-cli");
    }
    expect(cache.parses).toBe(2);
    expect(cache.keyScans).toBe(2);
  });

  it("an in-place rewrite by the bridge is seen by the next call", () => {
    writeMap({ "tinker-sp-a": { sessionId: "cli-1", updatedAt: 10, openclawSessionId: "oc-1" } });
    age(mapFile());
    const inode = fs.statSync(mapFile()).ino;
    expect(resolve("oc-1")).toBe("cli-1");
    writeMap({
      "tinker-sp-a": { sessionId: "cli-1", updatedAt: 10, openclawSessionId: "oc-1" },
      "tinker-sp-b": { sessionId: "cli-2", updatedAt: 20, openclawSessionId: "oc-1" },
    });
    expect(fs.statSync(mapFile()).ino).toBe(inode);
    expect(resolve("oc-1")).toBe("cli-2");
    expect(cache.parses).toBe(2);
  });

  it("an atomic rename write is seen by the next call even at equal size and equal mtime", () => {
    writeMap({ "tinker-sp-a": { sessionId: "cli-1", updatedAt: 10, openclawSessionId: "oc-1" } });
    age(mapFile());
    const before = fs.statSync(mapFile());
    expect(resolve("oc-1")).toBe("cli-1");
    const tmp = `${mapFile()}.tmp`;
    writeMap(
      { "tinker-sp-a": { sessionId: "cli-9", updatedAt: 90, openclawSessionId: "oc-1" } },
      tmp,
    );
    setMtime(tmp, before.mtimeMs);
    fs.renameSync(tmp, mapFile());
    const after = fs.statSync(mapFile());
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).not.toBe(before.ino);
    expect(resolve("oc-1")).toBe("cli-9");
    expect(cache.parses).toBe(2);
  });

  it("an in-place rewrite inside the same mtime tick is seen once the recheck window has passed", () => {
    const mtime = Date.UTC(2026, 11, 8, 22, 0, 0);
    writeMap({ "tinker-sp-a": { sessionId: "cli-1", updatedAt: 10, openclawSessionId: "oc-1" } });
    setMtime(mapFile(), mtime);
    cache.now = () => mtime + 100; // read 100 ms after the write
    expect(resolve("oc-1")).toBe("cli-1");
    // A rebind of the same size in the same tick: same inode, same size, same mtime.
    writeMap({ "tinker-sp-a": { sessionId: "cli-2", updatedAt: 20, openclawSessionId: "oc-1" } });
    setMtime(mapFile(), mtime);
    cache.now = () => mtime + 500;
    expect(resolve("oc-1")).toBe("cli-1"); // inside the window the stat cannot tell
    expect(cache.parses).toBe(1);
    cache.now = () => mtime + 1_500;
    expect(resolve("oc-1")).toBe("cli-2"); // read once more after it
    expect(cache.parses).toBe(2);
    cache.now = () => mtime + 1_600;
    expect(resolve("oc-1")).toBe("cli-2");
    expect(cache.parses).toBe(2); // and not again: the window is behind that read
  });

  it("a torn read keeps the last good map instead of falling back to the legacy file", () => {
    writeMap(
      { "cc-sp-a": { sessionId: "legacy-cli", updatedAt: 5, openclawSessionId: "oc-1" } },
      legacyMapFile(),
    );
    writeMap({ "tinker-sp-a": { sessionId: "cli-1", updatedAt: 10, openclawSessionId: "oc-1" } });
    age(mapFile());
    expect(resolve("oc-1")).toBe("cli-1");
    // The bridge's in-place write, caught half way (aged so no recheck window applies to it).
    fs.writeFileSync(mapFile(), '{"tinker-sp-a": {"sessionId": "cli-', "utf-8");
    age(mapFile());
    expect(resolve("oc-1")).toBe("cli-1");
    expect(resolve("oc-1")).toBe("cli-1");
    expect(cache.diskReads).toBe(2); // the torn read is not repeated per call
    // The write finishes.
    writeMap({ "tinker-sp-a": { sessionId: "cli-3", updatedAt: 30, openclawSessionId: "oc-1" } });
    touchLater(mapFile());
    expect(resolve("oc-1")).toBe("cli-3");
  });
});
