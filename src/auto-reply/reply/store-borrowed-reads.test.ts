import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveSessionStoreEntry } from "../../config/sessions/store-entry.js";
import { clearSessionStoreCacheForTest, loadSessionStore } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { FinalizedMsgContext } from "../templating.js";
import { __testing as dispatchTesting } from "./dispatch-from-config.js";
import { initSessionState } from "./session.js";

/**
 * FORK 2026-11-29 (perf/preflight): the two per-prompt session reads of the reply path borrow the cached store
 * instead of deep-cloning all of it. These hold them to the code they replaced: the same values as a cloned
 * read, and a result the caller can mutate without touching the cache.
 */
const NOW = 1_764_400_000_000;
const KEY = "agent:main:tinker:0be0c0de-0000-4000-8000-000000000001";
const OTHER = "agent:main:tinker:0be0c0de-0000-4000-8000-000000000002";
const LEGACY = "Agent:Main:Tinker:Legacy-Mixed-Case";

function entry(sessionId: string, updatedAt: number, label: string): SessionEntry {
  return {
    sessionId,
    updatedAt,
    label,
    chatType: "direct",
    origin: { label, provider: "webchat", surface: "tinker", chatType: "direct" },
    deliveryContext: { channel: "webchat", to: `tab-${sessionId}` },
    lastChannel: "webchat",
  } as SessionEntry;
}

let dir: string;
let storePath: string;
let cfg: OpenClawConfig;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-borrow-"));
  storePath = path.join(dir, "sessions.json");
  const store: Record<string, SessionEntry> = {
    [KEY]: entry("s-1", NOW - 1_000, "first tab"),
    [OTHER]: entry("s-2", NOW - 2_000, "second tab"),
    [LEGACY]: entry("s-3", NOW - 3_000, "legacy key"),
  };
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2));
  cfg = { session: { store: storePath } } as OpenClawConfig;
  clearSessionStoreCacheForTest();
});

afterEach(() => {
  clearSessionStoreCacheForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

function ctxFor(sessionKey: string): FinalizedMsgContext {
  return {
    Body: "hello",
    BodyForAgent: "hello",
    BodyForCommands: "hello",
    RawBody: "hello",
    CommandBody: "hello",
    SessionKey: sessionKey,
    Provider: "webchat",
    Surface: "webchat",
    ChatType: "direct",
    CommandAuthorized: true,
  } as FinalizedMsgContext;
}

describe("dispatch session lookup (borrowed store)", () => {
  it.each([
    ["an exact key", KEY],
    ["a key that only matches a legacy mixed-case entry", "agent:main:tinker:legacy-mixed-case"],
    ["a key with no entry", "agent:main:tinker:missing"],
  ])("returns what the cloned read returned, for %s", (_label, sessionKey) => {
    // The code it replaced: a cloned load, then the same lookup.
    const expected = resolveSessionStoreEntry({
      store: loadSessionStore(storePath),
      sessionKey,
    }).existing;
    const got = dispatchTesting.resolveSessionStoreLookup(ctxFor(sessionKey), cfg);
    expect(got.storePath).toBe(storePath);
    expect(got.sessionKey).toBe(sessionKey);
    expect(got.entry).toEqual(expected);
  });

  it("hands back a private copy: mutating it leaves the cached store as it was", () => {
    const got = dispatchTesting.resolveSessionStoreLookup(ctxFor(KEY), cfg);
    const cached = loadSessionStore(storePath, { clone: false });
    expect(got.entry).not.toBe(cached[KEY]);
    got.entry!.label = "changed by the caller";
    got.entry!.origin!.label = "changed by the caller";
    const again = loadSessionStore(storePath, { clone: false });
    expect(again[KEY]?.label).toBe("first tab");
    expect(again[KEY]?.origin?.label).toBe("first tab");
  });
});

describe("initSessionState store read (fresh parse, no second clone)", () => {
  it("keeps every other entry as a cloned read sees it and persists the turn", async () => {
    const before = loadSessionStore(storePath, { skipCache: true });
    const result = await initSessionState({ ctx: ctxFor(KEY), cfg, commandAuthorized: true });
    expect(result.sessionKey).toBe(KEY);
    expect(result.sessionStore[OTHER]).toEqual(before[OTHER]);
    expect(result.sessionStore[LEGACY]).toEqual(before[LEGACY]);
    const onDisk = loadSessionStore(storePath, { skipCache: true });
    expect(onDisk[KEY]?.sessionId).toBe(result.sessionEntry.sessionId);
    expect(onDisk[OTHER]).toEqual(before[OTHER]);
  });

  it("returns a store the caller owns: no object is shared with the cache", async () => {
    const result = await initSessionState({ ctx: ctxFor(KEY), cfg, commandAuthorized: true });
    const cached = loadSessionStore(storePath, { clone: false });
    expect(result.sessionStore).not.toBe(cached);
    expect(result.sessionStore[OTHER]).not.toBe(cached[OTHER]);
    expect(result.sessionStore[OTHER]?.origin).not.toBe(cached[OTHER]?.origin);
    result.sessionStore[OTHER]!.label = "changed by the caller";
    expect(loadSessionStore(storePath, { clone: false })[OTHER]?.label).toBe("second tab");
  });
});
