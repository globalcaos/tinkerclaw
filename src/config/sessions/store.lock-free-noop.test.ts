import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../config.js", async () => ({
  ...(await vi.importActual<typeof import("../config.js")>("../config.js")),
  getRuntimeConfig: vi.fn().mockReturnValue({ session: { maintenance: { mode: "warn" } } }),
}));
vi.mock("../../infra/events/emit.js", () => ({ emitEvent: vi.fn() }));

import { clearSessionStoreCaches } from "./store-cache.js";
import {
  loadSessionStore,
  loadSessionStoreEntry,
  recordSessionMetaFromInbound,
  resetSessionStoreLockRuntimeForTests,
  saveSessionStore,
  sessionStoreWriteStats,
  setSessionWriteLockAcquirerForTests,
  updateLastRoute,
} from "./store.js";
import type { SessionEntry } from "./types.js";

// FORK 2026-11-29 — the two per-message writers skip the lock when they would change nothing.

let dir = "";
let storePath = "";

function observe(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "store-noop-"));
  storePath = path.join(dir, "sessions.json");
  clearSessionStoreCaches();
});

afterEach(() => {
  setSessionWriteLockAcquirerForTests(null);
  clearSessionStoreCaches();
  resetSessionStoreLockRuntimeForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("lock-free no-op writes", () => {
  it("an inbound message and a route update that change nothing take no lock", async () => {
    const key = "agent:main:whatsapp:direct:+10000000000";
    const ctx = {
      Provider: "whatsapp",
      Surface: "whatsapp",
      ChatType: "direct",
      From: "+10000000000",
      To: "+10000000001",
      SessionKey: key,
    } as unknown as Parameters<typeof recordSessionMetaFromInbound>[0]["ctx"];
    await recordSessionMetaFromInbound({ storePath, sessionKey: key, ctx });
    await updateLastRoute({ storePath, sessionKey: key, channel: "whatsapp", to: "+10000000000" });
    const entryBefore = loadSessionStoreEntry(storePath, key);

    let acquisitions = 0;
    const { acquireSessionWriteLock } = await import("../../agents/session-write-lock.js");
    setSessionWriteLockAcquirerForTests(async (params) => {
      acquisitions += 1;
      return await acquireSessionWriteLock(params);
    });
    const noopsBefore = sessionStoreWriteStats.lockFreeNoops;
    const meta = await recordSessionMetaFromInbound({ storePath, sessionKey: key, ctx });
    const route = await updateLastRoute({
      storePath,
      sessionKey: key,
      channel: "whatsapp",
      to: "+10000000000",
    });
    expect(acquisitions).toBe(0);
    expect(sessionStoreWriteStats.lockFreeNoops - noopsBefore).toBe(2);
    expect(observe(meta)).toEqual(observe(entryBefore));
    expect(observe(route)).toEqual(observe(entryBefore));

    // A real change still takes the lock and writes.
    await updateLastRoute({ storePath, sessionKey: key, channel: "whatsapp", to: "+19999999999" });
    expect(acquisitions).toBe(1);
    expect(loadSessionStoreEntry(storePath, key)?.lastTo).toBe("+19999999999");
  });

  it("the returned entry is a private copy", async () => {
    const key = "agent:main:main";
    await saveSessionStore(storePath, {
      [key]: {
        sessionId: "s",
        updatedAt: Date.now(),
        deliveryContext: { channel: "webchat", to: "t" },
        lastChannel: "webchat",
        lastTo: "t",
      } as SessionEntry,
    });
    const result = await updateLastRoute({
      storePath,
      sessionKey: key,
      channel: "webchat",
      to: "t",
    });
    expect(result?.deliveryContext).toEqual({ channel: "webchat", to: "t" });
    if (result?.deliveryContext) {
      result.deliveryContext.to = "mutated";
    }
    expect(loadSessionStore(storePath, { clone: false })[key]?.deliveryContext?.to).toBe("t");
  });
});
