import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../../config/config.js";
import * as sessions from "../../config/sessions.js";
import { resolveColdStorePath } from "../../config/sessions/store-layout.js";
import { clearSessionStoreCacheForTest, loadSessionStore } from "../../config/sessions/store.js";
import {
  failStoreReadsUntilLocked,
  useTempSessionsFixture,
} from "../../config/sessions/test-helpers.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

const agentCommandFromIngress = vi.hoisted(() =>
  vi.fn<(opts: unknown) => Promise<unknown>>(async () => ({ ok: true })),
);

vi.mock("../../commands/agent.js", () => ({ agentCommandFromIngress }));

vi.mock("../../tasks/detached-task-runtime.js", () => ({
  createRunningTaskRun: vi.fn(),
  finalizeTaskRunByRunId: vi.fn(),
}));

import { agentHandlers } from "./agent.js";

describe("agent handler while a store file cannot be read", () => {
  const KEY = "agent:main:tinker:unread-store";
  const fixture = useTempSessionsFixture("openclaw-agent-unread-");
  let cfg: OpenClawConfig;

  beforeEach(() => {
    const entry = { sessionId: "session-before", updatedAt: Date.now() };
    fs.writeFileSync(fixture.storePath(), JSON.stringify({ [KEY]: entry }), "utf8");
    cfg = { session: { store: fixture.storePath() } };
    clearSessionStoreCacheForTest();
    setRuntimeConfigSnapshot(cfg, cfg);
    agentCommandFromIngress.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearSessionStoreCacheForTest();
    resetConfigRuntimeState();
  });

  /** One `agent` call; returns the arguments of its first answer. */
  async function call(idempotencyKey: string): Promise<unknown[] | undefined> {
    const respond = vi.fn();
    await agentHandlers.agent({
      params: { message: "hello", agentId: "main", sessionKey: KEY, idempotencyKey },
      respond,
      context: {
        dedupe: new Map(),
        deps: {} as never,
        logGateway: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
        chatAbortControllers: new Map(),
        addChatRun: vi.fn(),
        registerToolEventRecipient: vi.fn(),
        getRuntimeConfig: () => cfg,
        getSessionEventSubscriberConnIds: () => new Set(),
        broadcastToConnIds: vi.fn(),
      } as never,
      client: null,
      isWebchatConnect: () => false,
      req: { id: idempotencyKey } as never,
    });
    return respond.mock.calls[0];
  }

  async function expectRunInSession(sessionId: string): Promise<void> {
    await vi.waitFor(() => expect(agentCommandFromIngress).toHaveBeenCalledTimes(1));
    expect(agentCommandFromIngress.mock.calls[0]?.[0]).toMatchObject({ sessionId });
  }

  it("refuses the call and keeps the chat; sent again, it runs in the same session", async () => {
    const storePath = fixture.storePath();
    const failing = failStoreReadsUntilLocked(storePath);
    const answer = await call("unread-first");
    failing.mockRestore();

    expect(loadSessionStore(storePath, { skipCache: true })[KEY]?.sessionId).toBe("session-before");
    expect(answer).toEqual([
      false,
      undefined,
      expect.objectContaining({
        code: "UNAVAILABLE",
        message: expect.stringContaining(storePath),
      }),
    ]);
    expect(agentCommandFromIngress).not.toHaveBeenCalled();

    expect((await call("unread-again"))?.[0]).toBe(true);
    await expectRunInSession("session-before");
  });

  it("keeps a legacy chat when only the initial key scan cannot read sessions.json", async () => {
    const storePath = fixture.storePath();
    const legacyKey = "agent:main:tinker:Unread-Store";
    const entry = { sessionId: "session-before", updatedAt: Date.now() };
    fs.writeFileSync(storePath, JSON.stringify({ [legacyKey]: entry }), "utf8");
    const failing = failStoreReadsUntilLocked(storePath);
    const unread = loadSessionStore(storePath, { skipCache: true });
    failing.mockRestore();
    vi.spyOn(sessions, "loadSessionStore").mockReturnValueOnce(unread);

    const answer = await call("unread-scan");

    expect(loadSessionStore(storePath, { skipCache: true })[legacyKey]?.sessionId).toBe(
      "session-before",
    );
    expect(answer?.[2]).toMatchObject({
      code: "UNAVAILABLE",
      message: expect.stringContaining(storePath),
    });
    expect(agentCommandFromIngress).not.toHaveBeenCalled();
    expect((await call("scan-again"))?.[0]).toBe(true);
    await expectRunInSession("session-before");
  });

  it("runs in the same session when only sessions.cold.json cannot be read", async () => {
    fs.writeFileSync(resolveColdStorePath(fixture.storePath()), "{", "utf8");
    expect((await call("cold-unread"))?.[0]).toBe(true);
    await expectRunInSession("session-before");
  });
});
