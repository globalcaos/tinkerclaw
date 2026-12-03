import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import type { OpenClawConfig } from "../../config/config.js";
import { clearPromptReportCachesForTest } from "../../config/sessions/prompt-report-store.js";
import { clearSkillsSnapshotRefCacheForTest } from "../../config/sessions/skills-snapshot-store.js";
import { clearSessionStoreCaches } from "../../config/sessions/store-cache.js";
import { resolveColdStorePath } from "../../config/sessions/store-layout.js";
import {
  buildPiShapedStore,
  makePromptReport,
} from "../../config/sessions/store-layout.test-helpers.js";
import { getLazyFieldState } from "../../config/sessions/store-lazy-fields.js";
import {
  loadSessionStore,
  saveSessionStore,
  updateSessionStore,
} from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { __testing as hostHookTesting } from "../../plugins/host-hook-state.js";
import type { FinalizedMsgContext } from "../templating.js";
import { __testing as dispatchTesting } from "./dispatch-from-config.js";
import { initSessionState } from "./session.js";

/**
 * FORK 2026-11-29 (integration of perf/preflight with perf/session-store): the per-prompt session
 * reads borrow the cached store and copy out one entry (preflight); on a split store that entry
 * holds lazy accessor fields (session-store). Neither lane tested the two together. These hold the
 * borrowed reads on a split store to what they return on the single file, the two heavy fields
 * included, and check that a caller's copy never reaches the cache.
 */

let dir = "";
let storePath = "";
let cfg: OpenClawConfig;

function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null));
}

function resetCaches(): void {
  clearSessionStoreCaches();
  clearPromptReportCachesForTest();
  clearSkillsSnapshotRefCacheForTest();
}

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

function borrowedReads(sessionKey: string): Record<string, unknown> {
  return {
    dispatch: plain(dispatchTesting.resolveSessionStoreLookup(ctxFor(sessionKey), cfg).entry),
    acp: plain(readAcpSessionEntry({ cfg, sessionKey })?.entry),
    hostHook: plain(hostHookTesting.loadPluginHostHookSessionEntry({ cfg, sessionKey }).entry),
  };
}

let hotKey = "";
let coldKey = "";
let singleFileReads: Record<string, Record<string, unknown>> = {};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "borrow-split-"));
  const agentDir = path.join(dir, "agents", "main");
  fs.mkdirSync(path.join(agentDir, "sessions"), { recursive: true });
  storePath = path.join(agentDir, "sessions", "sessions.json");
  cfg = { session: { store: storePath } } as OpenClawConfig;
  resetCaches();
  const store = buildPiShapedStore({ entries: 24, idleDeleted: 10, recentDeleted: 2 });
  const keys = Object.keys(store);
  // An open chat and a closed one, each with both heavy fields.
  hotKey = keys[keys.length - 1] ?? "";
  coldKey = keys[0] ?? "";
  for (const key of [hotKey, coldKey]) {
    const entry = store[key];
    entry.systemPromptReport ??= makePromptReport(4242, key);
    expect(entry.skillsSnapshot).toBeTruthy();
  }
  vi.stubEnv("OPENCLAW_SESSION_STORE_SPLIT", "0");
  await saveSessionStore(storePath, store, { skipMaintenance: true });
  vi.unstubAllEnvs();
  resetCaches();
  singleFileReads = {
    [hotKey]: borrowedReads(hotKey),
    [coldKey]: borrowedReads(coldKey),
  };
  // Migrate: the first save of the split layout.
  await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
  expect(fs.existsSync(resolveColdStorePath(storePath))).toBe(true);
  resetCaches();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetCaches();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("borrowed per-prompt reads on a split session store", () => {
  it("return what they returned on the single file, hot and cold, heavy fields included", () => {
    const cached = loadSessionStore(storePath, { clone: false });
    expect(getLazyFieldState(cached[hotKey], "systemPromptReport")).toBeDefined();
    expect(getLazyFieldState(cached[coldKey], "skillsSnapshot")).toBeDefined();
    for (const key of [hotKey, coldKey]) {
      const reads = borrowedReads(key) as Record<string, Record<string, unknown>>;
      expect(reads).toEqual(singleFileReads[key]);
      for (const via of ["dispatch", "acp", "hostHook"]) {
        expect(reads[via]?.systemPromptReport).toBeTruthy();
        expect(reads[via]?.skillsSnapshot).toBeTruthy();
      }
    }
  });

  it("hand back private copies: mutating one leaves the cache and the next read as they were", () => {
    const expected = plain(loadSessionStore(storePath));
    const got = [
      dispatchTesting.resolveSessionStoreLookup(ctxFor(coldKey), cfg).entry,
      readAcpSessionEntry({ cfg, sessionKey: coldKey })?.entry,
      hostHookTesting.loadPluginHostHookSessionEntry({ cfg, sessionKey: hotKey }).entry,
    ];
    for (const entry of got) {
      expect(entry).toBeTruthy();
      entry!.label = "changed by the caller";
      (entry!.systemPromptReport as unknown as Record<string, unknown>).changedByCaller = true;
      entry!.skillsSnapshot!.prompt = "changed by the caller";
    }
    expect(plain(loadSessionStore(storePath, { clone: false }))).toEqual(expected);
    expect(borrowedReads(coldKey)).toEqual(singleFileReads[coldKey]);
  });

  it("initSessionState on an open chat keeps every closed chat and its fields on disk", async () => {
    const before = plain(loadSessionStore(storePath, { skipCache: true })) as Record<
      string,
      unknown
    >;
    const result = await initSessionState({ ctx: ctxFor(hotKey), cfg, commandAuthorized: true });
    expect(result.sessionKey).toBe(hotKey);
    resetCaches();
    const after = plain(loadSessionStore(storePath, { skipCache: true })) as Record<
      string,
      unknown
    >;
    expect(Object.keys(after).toSorted()).toEqual(Object.keys(before).toSorted());
    for (const key of Object.keys(before)) {
      if (key !== hotKey) {
        expect(after[key]).toEqual(before[key]);
      }
    }
    expect((after[coldKey] as SessionEntry).systemPromptReport).toBeTruthy();
    expect((after[coldKey] as SessionEntry).skillsSnapshot).toBeTruthy();
  });
});
