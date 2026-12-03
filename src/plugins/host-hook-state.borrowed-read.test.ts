import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { __testing, drainPluginNextTurnInjections } from "./host-hook-state.js";

/**
 * FORK 2026-11-29 (perf/preflight): the host-hook session lookup (every drain before an embedded run's prompt
 * hooks, every enqueue) borrows the cached store and copies out the selected entry, where it deep-cloned the
 * whole store. Held to the code it replaced: the entry a cloned read holds at the selected key.
 */
const KEY = "agent:main:tinker:0be0c0de-0000-4000-8000-000000000001";
const LEGACY = "Agent:Main:Tinker:Legacy-Mixed-Case";

let dir: string;
let storePath: string;
let cfg: OpenClawConfig;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-hook-borrow-"));
  storePath = path.join(dir, "sessions.json");
  const store: Record<string, SessionEntry> = {
    [KEY]: {
      sessionId: "s-1",
      updatedAt: 10,
      label: "plain tab",
      origin: { label: "plain tab", provider: "webchat" },
    } as SessionEntry,
    [LEGACY]: { sessionId: "s-3", updatedAt: 30, label: "legacy key" } as SessionEntry,
  };
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2));
  cfg = { session: { store: storePath } } as OpenClawConfig;
  clearSessionStoreCacheForTest();
});

afterEach(() => {
  clearSessionStoreCacheForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("loadPluginHostHookSessionEntry (borrowed store)", () => {
  it.each([
    ["an exact key", KEY, KEY],
    [
      "a key that only matches a legacy mixed-case entry",
      "agent:main:tinker:legacy-mixed-case",
      LEGACY,
    ],
  ])("returns the entry a cloned read holds, for %s", (_label, sessionKey, storeKey) => {
    const got = __testing.loadPluginHostHookSessionEntry({ cfg, sessionKey });
    expect(got.storePath).toBe(storePath);
    expect(got.storeKey).toBe(storeKey);
    expect(got.entry).toEqual(loadSessionStore(storePath)[storeKey]);
  });

  it("returns no entry for a key with none", () => {
    const got = __testing.loadPluginHostHookSessionEntry({
      cfg,
      sessionKey: "agent:main:tinker:missing",
    });
    expect(got.entry).toBeUndefined();
  });

  it("hands back a private copy: mutating it leaves the cached store as it was", () => {
    const got = __testing.loadPluginHostHookSessionEntry({ cfg, sessionKey: KEY });
    const cached = loadSessionStore(storePath, { clone: false });
    expect(got.entry).not.toBe(cached[KEY]);
    got.entry!.origin!.label = "changed by the caller";
    expect(loadSessionStore(storePath, { clone: false })[KEY]?.origin?.label).toBe("plain tab");
  });

  it("a drain with nothing queued returns nothing and writes nothing", async () => {
    const before = fs.statSync(storePath).mtimeMs;
    await expect(drainPluginNextTurnInjections({ cfg, sessionKey: KEY })).resolves.toEqual([]);
    expect(fs.statSync(storePath).mtimeMs).toBe(before);
  });
});
