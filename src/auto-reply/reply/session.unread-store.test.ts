import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveColdStorePath } from "../../config/sessions/store-layout.js";
import { loadSessionStore } from "../../config/sessions/store.js";
import {
  failStoreReadsUntilLocked,
  useTempSessionsFixture,
} from "../../config/sessions/test-helpers.js";
import { initSessionState } from "./session.js";

vi.mock("../../plugin-sdk/browser-maintenance.js", () => ({
  closeTrackedBrowserTabsForSessions: vi.fn(async () => 0),
}));

// FORK 2026-12-24: a chat that could not be looked up is not a new chat.
describe("initSessionState while a store file cannot be read", () => {
  const KEY = "agent:main:tinker:unread-store";
  const fixture = useTempSessionsFixture("openclaw-session-unread-");

  beforeEach(() => {
    const entry = { sessionId: "session-before", updatedAt: Date.now() };
    fs.writeFileSync(fixture.storePath(), JSON.stringify({ [KEY]: entry }), "utf8");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function send(body: string) {
    return initSessionState({
      ctx: {
        Body: body,
        From: "user123",
        To: "bot123",
        SessionKey: KEY,
        Provider: "quietchat",
        Surface: "quietchat",
        ChatType: "direct",
      },
      cfg: { session: { store: fixture.storePath() } },
      commandAuthorized: true,
    });
  }

  it("fails the message and keeps the chat; sent again, it goes on in the same session", async () => {
    const storePath = fixture.storePath();
    const failing = failStoreReadsUntilLocked(storePath);
    const outcome = await send("hello").then(
      (state) => `answered in session ${state.sessionId}`,
      (err: unknown) => String(err),
    );
    failing.mockRestore();

    expect(loadSessionStore(storePath, { skipCache: true })[KEY]?.sessionId).toBe("session-before");
    expect(outcome).toContain(storePath);
    await expect(send("hello again")).resolves.toMatchObject({
      sessionId: "session-before",
      isNewSession: false,
    });
  });

  it("goes on in the same session when only sessions.cold.json cannot be read", async () => {
    fs.writeFileSync(resolveColdStorePath(fixture.storePath()), "{", "utf8");
    await expect(send("hello")).resolves.toMatchObject({
      sessionId: "session-before",
      isNewSession: false,
    });
  });
});
