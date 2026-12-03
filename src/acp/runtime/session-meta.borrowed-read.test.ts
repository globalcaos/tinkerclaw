import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { normalizeLowercaseStringOrEmpty } from "../../shared/string-coerce.js";
import { readAcpSessionEntry } from "./session-meta.js";

/**
 * FORK 2026-11-29 (perf/preflight): readAcpSessionEntry borrows the cached store and copies out one entry,
 * where it deep-cloned the whole store. Held to the code it replaced: a cloned load, then the same key rules.
 */
const KEY = "agent:main:tinker:0be0c0de-0000-4000-8000-000000000001";
const ACP_KEY = "agent:main:acp:0be0c0de-0000-4000-8000-000000000002";
const LEGACY = "Agent:Main:Tinker:Legacy-Mixed-Case";

function referenceRead(storePath: string, sessionKey: string) {
  const store = loadSessionStore(storePath);
  const normalized = sessionKey.trim();
  const lower = normalizeLowercaseStringOrEmpty(normalized);
  const storeSessionKey = store[normalized]
    ? normalized
    : store[lower]
      ? lower
      : (Object.keys(store).find((key) => normalizeLowercaseStringOrEmpty(key) === lower) ?? lower);
  const entry = store[storeSessionKey];
  return { storeSessionKey, entry, acp: entry?.acp };
}

let dir: string;
let storePath: string;
let cfg: OpenClawConfig;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-borrow-"));
  storePath = path.join(dir, "sessions.json");
  const store: Record<string, SessionEntry> = {
    [KEY]: { sessionId: "s-1", updatedAt: 1, label: "plain tab" } as SessionEntry,
    [ACP_KEY]: {
      sessionId: "s-2",
      updatedAt: 2,
      acp: { backend: "acpx", agent: "codex", runtimeSessionName: "r-1", mode: "persistent" },
    } as unknown as SessionEntry,
    [LEGACY]: { sessionId: "s-3", updatedAt: 3, label: "legacy key" } as SessionEntry,
  };
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2));
  cfg = { session: { store: storePath } } as OpenClawConfig;
  clearSessionStoreCacheForTest();
});

afterEach(() => {
  clearSessionStoreCacheForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("readAcpSessionEntry (borrowed store)", () => {
  it.each([
    ["a plain session", KEY],
    ["an ACP session", ACP_KEY],
    ["a key that only matches a legacy mixed-case entry", "agent:main:tinker:legacy-mixed-case"],
    ["a key with no entry", "agent:main:tinker:missing"],
  ])("returns what the cloned read returned, for %s", (_label, sessionKey) => {
    const expected = referenceRead(storePath, sessionKey);
    const got = readAcpSessionEntry({ sessionKey, cfg });
    expect(got?.storePath).toBe(storePath);
    expect(got?.storeReadFailed).toBe(false);
    expect(got?.storeSessionKey).toBe(expected.storeSessionKey);
    expect(got?.entry).toEqual(expected.entry);
    expect(got?.acp).toEqual(expected.acp);
    // `acp` is still the entry's own field, as before.
    expect(got?.acp).toBe(got?.entry?.acp);
  });

  it("hands back a private copy: mutating it leaves the cached store as it was", () => {
    const got = readAcpSessionEntry({ sessionKey: ACP_KEY, cfg });
    const cached = loadSessionStore(storePath, { clone: false });
    expect(got?.entry).not.toBe(cached[ACP_KEY]);
    (got!.acp as { agent: string }).agent = "changed by the caller";
    expect(
      (loadSessionStore(storePath, { clone: false })[ACP_KEY]?.acp as { agent: string }).agent,
    ).toBe("codex");
  });
});
