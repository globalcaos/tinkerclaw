import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveColdStorePath } from "../../config/sessions/store-layout.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions/store-lock-state.js";
import {
  failStoreReadsUntilLocked,
  useTempSessionsFixture,
} from "../../config/sessions/test-helpers.js";
import { resolveSession } from "./session.js";

describe("agent command session lookup", () => {
  const fixture = useTempSessionsFixture("openclaw-command-unread-");
  const sessionKey = "agent:main:main";

  afterEach(() => {
    vi.restoreAllMocks();
    clearSessionStoreCacheForTest();
  });

  function seedSession() {
    const entry = { sessionId: "previous", updatedAt: Date.now() };
    fs.writeFileSync(fixture.storePath(), JSON.stringify({ [sessionKey]: entry }));
  }

  function resolve() {
    return resolveSession({ cfg: { session: { store: fixture.storePath() } }, sessionKey });
  }

  it("fails instead of assigning a new id when sessions.json cannot be read", () => {
    seedSession();
    const failing = failStoreReadsUntilLocked(fixture.storePath());
    expect(resolve).toThrow(fixture.storePath());
    failing.mockRestore();
    expect(resolve()).toMatchObject({ sessionId: "previous", isNewSession: false });
  });

  it.each([{ to: "user123" }, { sessionId: "previous" }])(
    "does not treat an unreadable secondary store as a miss for %j",
    (request) => {
      seedSession();
      const store = path.join(
        fixture.sessionsDir(),
        "..",
        "..",
        "{agentId}",
        "sessions",
        "sessions.json",
      );
      const cfg = {
        agents: { list: [{ id: "work", default: true }, { id: "main" }] },
        session: { store },
      };
      const lookup = () => resolveSession({ cfg, ...request });
      const failing = failStoreReadsUntilLocked(fixture.storePath());
      expect(lookup).toThrow(fixture.storePath());
      failing.mockRestore();
      expect(lookup().sessionEntry?.sessionId).toBe("previous");
    },
  );

  it("reuses the chat when only sessions.cold.json is unreadable", () => {
    seedSession();
    fs.writeFileSync(resolveColdStorePath(fixture.storePath()), "{");
    expect(resolve()).toMatchObject({ sessionId: "previous", isNewSession: false });
  });

  it("starts a chat when sessions.json is missing", () => {
    expect(resolve()).toMatchObject({ sessionId: expect.any(String), isNewSession: true });
  });
});
