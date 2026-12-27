import { describe, expect, it, vi } from "vitest";

const sessionEntries = vi.hoisted(
  () => new Map<string, { spawnedBy?: string; chatSessionKey?: string }>(),
);

vi.mock("../../auto-reply/reply/abort.js", () => ({
  stopSubagentsForRequester: vi.fn(() => ({ stopped: 0 })),
}));
vi.mock("../../auto-reply/reply/queue.js", () => ({
  clearSessionQueues: vi.fn(() => ({ followupCleared: 0, laneCleared: 0, keys: [] })),
}));
vi.mock("../../auto-reply/reply/reply-run-registry.js", () => ({
  replyRunRegistry: {
    abort: vi.fn(() => false),
    resolveSessionId: vi.fn(() => undefined),
  },
}));
vi.mock("../../agents/embedded-agent-runner/runs.js", () => ({
  abortEmbeddedPiRun: vi.fn(() => false),
}));
vi.mock("../../config/sessions.js", async () => {
  const original = await vi.importActual<typeof import("../../config/sessions.js")>(
    "../../config/sessions.js",
  );
  return {
    ...original,
    updateSessionStore: vi.fn(async () => undefined),
  };
});
vi.mock("../session-utils.js", async () => {
  const original =
    await vi.importActual<typeof import("../session-utils.js")>("../session-utils.js");
  return {
    ...original,
    loadSessionEntry: (key: string) => ({
      cfg: {},
      storePath: "",
      entry: sessionEntries.get(key),
      canonicalKey: sessionEntries.has(key) ? key : "main",
    }),
  };
});

import {
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";
import { chatHandlers } from "./chat.js";

async function invokeSingleRunAbort({
  context,
  runId = "run-1",
  connId,
  deviceId,
  scopes,
}: {
  context: ReturnType<typeof createChatAbortContext>;
  runId?: string;
  connId: string;
  deviceId: string;
  scopes: string[];
}) {
  return await invokeChatAbortHandler({
    handler: chatHandlers["chat.abort"],
    context,
    request: { sessionKey: "main", runId },
    client: {
      connId,
      connect: { device: { id: deviceId }, scopes },
    },
  });
}

function createSingleAbortContext() {
  return createChatAbortContext({
    chatAbortControllers: new Map([
      [
        "run-1",
        createActiveRun("main", { owner: { connId: "conn-owner", deviceId: "dev-owner" } }),
      ],
    ]),
  });
}

describe("chat.abort authorization", () => {
  it("rejects explicit run aborts from other clients", async () => {
    const context = createSingleAbortContext();

    const respond = await invokeSingleRunAbort({
      context,
      connId: "conn-other",
      deviceId: "dev-other",
      scopes: ["operator.write"],
    });

    const [ok, payload, error] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(false);
    expect(payload).toBeUndefined();
    expect(error).toMatchObject({ code: "INVALID_REQUEST", message: "unauthorized" });
    expect(context.chatAbortControllers.has("run-1")).toBe(true);
  });

  it("allows the same paired device to abort after reconnecting", async () => {
    const context = createChatAbortContext({
      chatAbortControllers: new Map([
        ["run-1", createActiveRun("main", { owner: { connId: "conn-old", deviceId: "dev-1" } })],
      ]),
    });

    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main", runId: "run-1" },
      client: {
        connId: "conn-new",
        connect: { device: { id: "dev-1" }, scopes: ["operator.write"] },
      },
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: ["run-1"] });
    expect(context.chatAbortControllers.has("run-1")).toBe(false);
  });

  it("only aborts session-scoped runs owned by the requester", async () => {
    const context = createChatAbortContext({
      chatAbortControllers: new Map([
        ["run-mine", createActiveRun("main", { owner: { deviceId: "dev-1" } })],
        ["run-other", createActiveRun("main", { owner: { deviceId: "dev-2" } })],
      ]),
    });

    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main" },
      client: {
        connId: "conn-1",
        connect: { device: { id: "dev-1" }, scopes: ["operator.write"] },
      },
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: ["run-mine"] });
    expect(context.chatAbortControllers.has("run-mine")).toBe(false);
    expect(context.chatAbortControllers.has("run-other")).toBe(true);
  });

  it("allows operator.admin clients to bypass owner checks", async () => {
    const context = createSingleAbortContext();

    const respond = await invokeSingleRunAbort({
      context,
      connId: "conn-admin",
      deviceId: "dev-admin",
      scopes: ["operator.admin"],
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: ["run-1"] });
  });

  it("session-scoped abort still drains queues when no live controller matched", async () => {
    const { clearSessionQueues } = await import("../../auto-reply/reply/queue.js");
    const context = createChatAbortContext({
      chatAbortControllers: new Map(),
    });
    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main" },
      client: {
        connId: "conn-1",
        connect: { device: { id: "dev-1" }, scopes: ["operator.write"] },
      },
    });
    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: false, runIds: [] });
    expect(clearSessionQueues).toHaveBeenCalled();
  });

  describe("a session stopping the sub-agents it spawned (2026-12-17)", () => {
    const child = "agent:main:subagent:child-1";
    function childContext() {
      return createChatAbortContext({
        chatAbortControllers: new Map([
          ["run-1", createActiveRun(child, { owner: { connId: "conn-x", deviceId: "dev-x" } })],
        ]),
      });
    }
    async function abortAs(requesterSessionKey: string, context = childContext()) {
      const respond = await invokeChatAbortHandler({
        handler: chatHandlers["chat.abort"],
        context,
        request: { sessionKey: child, runId: "run-1", requesterSessionKey },
        client: {
          connId: "conn-cli",
          connect: { device: { id: "dev-cli" }, scopes: ["operator.write"] },
        },
      });
      return { respond, context };
    }

    it("allows the spawning session (spawnedBy) from another connection", async () => {
      sessionEntries.clear();
      sessionEntries.set(child, { spawnedBy: "agent:main:tinker:ticket-a" });
      const { respond, context } = await abortAs("agent:main:tinker:ticket-a");
      expect(respond.mock.calls.at(-1)?.[0]).toBe(true);
      expect(context.chatAbortControllers.has("run-1")).toBe(false);
    });

    it("allows the chat that asked for the spawn (chatSessionKey) when spawnedBy is the shared sink", async () => {
      sessionEntries.clear();
      sessionEntries.set(child, {
        spawnedBy: "agent:main:orchestrator",
        chatSessionKey: "agent:main:tinker:ticket-a",
      });
      const { respond } = await abortAs("agent:main:tinker:ticket-a");
      expect(respond.mock.calls.at(-1)?.[0]).toBe(true);
    });

    it("refuses a session that did not spawn it", async () => {
      sessionEntries.clear();
      sessionEntries.set(child, { spawnedBy: "agent:main:tinker:ticket-a" });
      const { respond, context } = await abortAs("agent:main:tinker:ticket-b");
      const [ok, , error] = respond.mock.calls.at(-1) ?? [];
      expect(ok).toBe(false);
      expect(error).toMatchObject({ message: "unauthorized" });
      expect(context.chatAbortControllers.has("run-1")).toBe(true);
    });

    it("refuses when the child records no spawner", async () => {
      sessionEntries.clear();
      sessionEntries.set(child, {});
      const { respond } = await abortAs("agent:main:tinker:ticket-a");
      expect(respond.mock.calls.at(-1)?.[0]).toBe(false);
    });
  });
});
