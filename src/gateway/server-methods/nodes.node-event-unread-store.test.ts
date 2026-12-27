import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../../config/config.js";
import { resolveColdStorePath } from "../../config/sessions/store-layout.js";
import {
  clearSessionStoreCacheForTest,
  drainSessionStoreLockQueuesForTest,
  loadSessionStore,
} from "../../config/sessions/store.js";
import {
  failStoreReadsUntilLocked,
  useTempSessionsFixture,
} from "../../config/sessions/test-helpers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resetNodeEventDeduplicationForTests } from "../server-node-events.js";
import { nodeHandlers } from "./nodes.js";
import type { GatewayRequestContext } from "./shared-types.js";

const agentCommandFromIngress = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../commands/agent.js", () => ({ agentCommandFromIngress }));

describe.each(["voice.transcript", "agent.request"])("node.event %s session lookup", (event) => {
  const fixture = useTempSessionsFixture("openclaw-node-unread-");
  const sessionKey = "agent:main:node:store-test";
  const addChatRun = vi.fn();
  const context: Pick<GatewayRequestContext, "addChatRun" | "logGateway"> = {
    addChatRun,
    logGateway: createSubsystemLogger("gateway"),
  };

  beforeEach(() => {
    const cfg = { session: { store: fixture.storePath() } };
    setRuntimeConfigSnapshot(cfg, cfg);
    addChatRun.mockClear();
    agentCommandFromIngress.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetNodeEventDeduplicationForTests();
    clearSessionStoreCacheForTest();
    resetConfigRuntimeState();
  });

  async function send() {
    const respond = vi.fn();
    const payload =
      event === "voice.transcript"
        ? { sessionKey, text: "hello" }
        : { sessionKey, message: "hello" };
    await nodeHandlers["node.event"]({
      params: { event, payload },
      respond,
      context: context as GatewayRequestContext,
      client: null,
      req: { type: "req", id: "r1", method: "node.event" },
      isWebchatConnect: () => false,
    });
    await drainSessionStoreLockQueuesForTest();
    return respond.mock.calls[0];
  }

  function seedSession() {
    const entry = { sessionId: "previous", updatedAt: Date.now() };
    const contents = JSON.stringify({ [sessionKey]: entry });
    fs.writeFileSync(fixture.storePath(), contents);
    return contents;
  }

  it("rejects an unreadable sessions.json without touching the chat or consuming the event", async () => {
    const contents = seedSession();
    const storePath = fixture.storePath();
    const failing = failStoreReadsUntilLocked(storePath);
    const answer = await send();
    failing.mockRestore();

    expect(fs.readFileSync(storePath, "utf8")).toBe(contents);
    expect(answer).toEqual([
      false,
      undefined,
      expect.objectContaining({ code: "UNAVAILABLE", message: expect.stringContaining(storePath) }),
    ]);
    expect(agentCommandFromIngress).not.toHaveBeenCalled();
    expect(addChatRun).not.toHaveBeenCalled();

    expect((await send())?.[0]).toBe(true);
    expect(agentCommandFromIngress.mock.calls[0]?.[0]).toMatchObject({ sessionId: "previous" });
  });

  it("continues the chat when only sessions.cold.json is unreadable", async () => {
    seedSession();
    fs.writeFileSync(resolveColdStorePath(fixture.storePath()), "{");
    expect((await send())?.[0]).toBe(true);
    expect(agentCommandFromIngress.mock.calls[0]?.[0]).toMatchObject({ sessionId: "previous" });
  });

  it("starts a chat when sessions.json is missing", async () => {
    expect((await send())?.[0]).toBe(true);
    const entry = loadSessionStore(fixture.storePath(), { skipCache: true })[sessionKey];
    expect(entry?.sessionId).toBeTruthy();
    expect(agentCommandFromIngress.mock.calls[0]?.[0]).toMatchObject({
      sessionId: entry.sessionId,
    });
  });
});
