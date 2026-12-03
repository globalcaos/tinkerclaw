import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSessionStoreCaches } from "./store-cache.js";
import { loadSessionStore } from "./store-load.js";

// FORK 2026-11-28 — a reload from disk used to deep-clone the fresh parse into the object cache
// even for a `clone: false` reader (and clone it twice for a default reader). The cache adopts the
// parse now; these tests pin the number of clones and that readers stay isolated as promised.
describe("loadSessionStore — the cache adopts a fresh parse", () => {
  let dir = "";
  let storePath = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "store-load-adopt-"));
    storePath = path.join(dir, "sessions.json");
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        "agent:main:a": { sessionId: "s-a", updatedAt: 1 },
        "agent:main:b": { sessionId: "s-b", updatedAt: 2 },
      }),
    );
    clearSessionStoreCaches();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearSessionStoreCaches();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a clone:false reload clones nothing and later hits return the same object", () => {
    const spy = vi.spyOn(globalThis, "structuredClone");
    const first = loadSessionStore(storePath, { clone: false });
    expect(spy).not.toHaveBeenCalled();
    expect(loadSessionStore(storePath, { clone: false })).toBe(first);
    expect(first["agent:main:b"]?.sessionId).toBe("s-b");
  });

  it("a default reload clones once, and the caller's copy does not reach the cache", () => {
    const spy = vi.spyOn(globalThis, "structuredClone");
    const mine = loadSessionStore(storePath);
    expect(spy).toHaveBeenCalledTimes(1);
    const entryA = mine["agent:main:a"];
    expect(entryA).toBeDefined();
    if (entryA) {
      entryA.sessionId = "changed-by-caller";
    }
    delete mine["agent:main:b"];
    const cached = loadSessionStore(storePath, { clone: false });
    expect(cached["agent:main:a"]?.sessionId).toBe("s-a");
    expect(cached["agent:main:b"]?.sessionId).toBe("s-b");
  });

  it("a file changed on disk is read again", () => {
    const before = loadSessionStore(storePath, { clone: false });
    fs.writeFileSync(
      storePath,
      JSON.stringify({ "agent:main:c": { sessionId: "s-c", updatedAt: 3 } }) + "\n".repeat(7),
    );
    const after = loadSessionStore(storePath, { clone: false });
    expect(after).not.toBe(before);
    expect(Object.keys(after)).toEqual(["agent:main:c"]);
  });
});
