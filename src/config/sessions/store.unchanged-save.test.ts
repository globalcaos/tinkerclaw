import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "./types.js";

// Deterministic: never read a real openclaw.json. Warn-mode maintenance never prunes the fixture.
vi.mock("../config.js", async () => ({
  ...(await vi.importActual<typeof import("../config.js")>("../config.js")),
  getRuntimeConfig: vi.fn().mockReturnValue({ session: { maintenance: { mode: "warn" } } }),
}));

const emitEventMock = vi.hoisted(() => vi.fn());
vi.mock("../../infra/events/emit.js", () => ({ emitEvent: emitEventMock }));

import { clearSessionStoreCaches } from "./store-cache.js";
import {
  loadSessionStore,
  resetSessionStoreLockRuntimeForTests,
  updateSessionStore,
  updateSessionStoreEntry,
} from "./store.js";

// FORK 2026-11-28 — a save that changed nothing (45% of the Pi's saves) used to deep-clone the
// whole store into the object cache anyway. While the file's mtime and size still validate the
// cached object, that object stays. And an untagged writer is labelled with its caller.

const KEY = "agent:main:main";
let dir = "";
let storePath = "";

// FORK 2026-11-29: this file pins the SINGLE-FILE layout, which the split store keeps behind
// OPENCLAW_SESSION_STORE_SPLIT=0 (store-layout.ts). The split layout has its own tests.
beforeEach(() => {
  vi.stubEnv("OPENCLAW_SESSION_STORE_SPLIT", "0");
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "store-unchanged-"));
  storePath = path.join(dir, "sessions.json");
  const store: Record<string, SessionEntry> = {
    [KEY]: { sessionId: "s-main", updatedAt: 1, label: "main" } as SessionEntry,
    "agent:main:other": { sessionId: "s-other", updatedAt: 2, label: "other" } as SessionEntry,
  };
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2));
  clearSessionStoreCaches();
  emitEventMock.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearSessionStoreCaches();
  resetSessionStoreLockRuntimeForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

const wholeStoreClones = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(([arg]) => !!arg && typeof arg === "object" && Object.hasOwn(arg, KEY))
    .length;

describe("an unchanged save keeps the cached store", () => {
  it("makes no store-wide clone and leaves the cached object in place", async () => {
    const cached = loadSessionStore(storePath, { clone: false });
    const bytesBefore = fs.readFileSync(storePath, "utf8");
    const spy = vi.spyOn(globalThis, "structuredClone");

    await updateSessionStore(storePath, () => undefined);

    expect(wholeStoreClones(spy)).toBe(0);
    expect(loadSessionStore(storePath, { clone: false })).toBe(cached);
    expect(fs.readFileSync(storePath, "utf8")).toBe(bytesBefore);
  });

  it("a real change still writes and refreshes the cache", async () => {
    const cached = loadSessionStore(storePath, { clone: false });
    await updateSessionStore(storePath, (store) => {
      const entry = store[KEY];
      if (entry) {
        entry.label = "renamed";
      }
    });
    const after = loadSessionStore(storePath, { clone: false });
    expect(after).not.toBe(cached);
    expect(after[KEY]?.label).toBe("renamed");
    expect(JSON.parse(fs.readFileSync(storePath, "utf8"))[KEY].label).toBe("renamed");
  });

  it("an unchanged save on a cold cache fills it, as before", async () => {
    await updateSessionStore(storePath, () => undefined);
    expect(loadSessionStore(storePath)[KEY]?.label).toBe("main");
  });
});

describe("untagged writers are labelled with their caller", () => {
  it("names the function that called updateSessionStore / updateSessionStoreEntry", async () => {
    async function persistSomethingForTest() {
      await updateSessionStore(storePath, () => undefined);
    }
    async function patchEntryForTest() {
      await updateSessionStoreEntry({ storePath, sessionKey: KEY, update: async () => null });
    }
    await persistSomethingForTest();
    await patchEntryForTest();
    // Let the post-release lock rows land.
    await new Promise((resolve) => setImmediate(resolve));
    const labels = emitEventMock.mock.calls
      .filter((call) => call[0] === "store.lock.held")
      .map((call) => (call[1] as { label?: string }).label);
    // `<writer><<caller>@<file>`, capped at the 64 characters a lock-site label may carry.
    expect(labels).toHaveLength(2);
    expect(labels[0]).toMatch(/^updateSessionStore<persistSomethingForTest@store\.unchanged/);
    expect(labels[1]).toMatch(/^updateSessionStoreEntry<patchEntryForTest@store\.unchanged/);
    expect(labels.every((label) => (label ?? "").length <= 64)).toBe(true);
  });
});
