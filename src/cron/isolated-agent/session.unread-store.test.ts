import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveColdStorePath } from "../../config/sessions/store-layout.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions/store-lock-state.js";
import {
  failStoreReadsUntilLocked,
  useTempSessionsFixture,
} from "../../config/sessions/test-helpers.js";
import { resolveCronSession } from "./session.js";

describe("cron session lookup", () => {
  const fixture = useTempSessionsFixture("openclaw-cron-unread-");
  const sessionKey = "agent:main:cron:scheduled";

  afterEach(() => {
    vi.restoreAllMocks();
    clearSessionStoreCacheForTest();
  });

  function seedSession() {
    const entry = { sessionId: "previous", updatedAt: Date.now(), thinkingLevel: "high" };
    fs.writeFileSync(fixture.storePath(), JSON.stringify({ [sessionKey]: entry }));
  }

  function resolve(forceNew = false) {
    return resolveCronSession({
      cfg: { session: { store: fixture.storePath() } },
      sessionKey,
      agentId: "main",
      nowMs: Date.now(),
      forceNew,
    });
  }

  it.each([false, true])("fails on unreadable sessions.json even with forceNew=%s", (forceNew) => {
    seedSession();
    const failing = failStoreReadsUntilLocked(fixture.storePath());
    expect(() => resolve(forceNew)).toThrow(fixture.storePath());
    failing.mockRestore();
    const retry = resolve(forceNew);
    expect(retry.isNewSession).toBe(forceNew);
    expect(retry.sessionEntry.thinkingLevel).toBe("high");
    expect(forceNew ? retry.previousSessionId : retry.sessionEntry.sessionId).toBe("previous");
  });

  it("reuses the chat when only sessions.cold.json is unreadable", () => {
    seedSession();
    fs.writeFileSync(resolveColdStorePath(fixture.storePath()), "{");
    expect(resolve()).toMatchObject({
      isNewSession: false,
      sessionEntry: { sessionId: "previous" },
    });
  });

  it("starts a chat when sessions.json is missing", () => {
    expect(resolve()).toMatchObject({
      isNewSession: true,
      sessionEntry: { sessionId: expect.any(String) },
    });
  });
});
