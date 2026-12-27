import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext, RespondFn } from "./types.js";

const loadSessionEntryMock = vi.fn();
const prewarmMock = vi.fn();
const chatSendMock = vi.fn();

vi.mock("../session-utils.js", async () => ({
  ...(await vi.importActual<typeof import("../session-utils.js")>("../session-utils.js")),
  loadSessionEntry: (...args: unknown[]) => loadSessionEntryMock(...args),
}));

vi.mock("../session-utils.fs.js", async () => ({
  ...(await vi.importActual<typeof import("../session-utils.fs.js")>("../session-utils.fs.js")),
  prewarmSessionTranscriptRead: (...args: unknown[]) => prewarmMock(...args),
  readSessionMessageCount: () => 4,
}));

vi.mock("./chat.js", () => ({
  chatHandlers: { "chat.send": (...args: unknown[]) => chatSendMock(...args) },
}));

import { sessionsHandlers } from "./sessions.js";

const key = "agent:main:tinker:big";

function call(method: "sessions.send" | "sessions.steer", respond: RespondFn) {
  return sessionsHandlers[method]({
    req: { id: "req-1" } as never,
    params: { key, message: "hello", idempotencyKey: "run-1" },
    respond,
    context: {
      chatAbortControllers: new Map(),
      broadcast: vi.fn(),
      nodeSendToSession: vi.fn(),
      broadcastToConnIds: vi.fn(),
      getSessionEventSubscriberConnIds: () => new Set<string>(),
      getRuntimeConfig: () => ({}),
    } as unknown as GatewayRequestContext,
    client: null,
    isWebchatConnect: () => false,
  });
}

// FORK 2026-12-21: the count behind `messageSeq` rebuilt the index of a large transcript in one piece.
describe("sessions.send builds the transcript index before it reads the session", () => {
  beforeEach(() => {
    loadSessionEntryMock.mockReset();
    prewarmMock.mockReset();
    chatSendMock.mockReset();
    const session = (sessionId: string) => ({
      cfg: {},
      canonicalKey: key,
      storePath: "/tmp/sessions.json",
      entry: { sessionId },
    });
    loadSessionEntryMock.mockReturnValueOnce(session("before")).mockReturnValue(session("after"));
    chatSendMock.mockImplementation(async ({ respond }: { respond: RespondFn }) => {
      respond(true, { runId: "run-1", status: "started" }, undefined, undefined);
    });
  });

  it("waits for the build, then reads the session again and sends", async () => {
    let built = () => {};
    prewarmMock.mockReturnValue(new Promise<void>((resolve) => (built = resolve)));
    const respond = vi.fn();
    const sent = call("sessions.send", respond as unknown as RespondFn);
    await new Promise((resolve) => setImmediate(resolve));
    expect(prewarmMock).toHaveBeenCalledWith("before", "/tmp/sessions.json", undefined);
    expect(loadSessionEntryMock).toHaveBeenCalledTimes(1);
    expect(chatSendMock).not.toHaveBeenCalled();
    built();
    await sent;
    expect(loadSessionEntryMock.mock.calls.length).toBeGreaterThan(1);
    expect(chatSendMock).toHaveBeenCalledTimes(1);
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ messageSeq: 5 });
  });

  it("never waits on a steer, so it cannot interrupt a prompt that came after it", async () => {
    await call("sessions.steer", vi.fn() as unknown as RespondFn);
    expect(prewarmMock).not.toHaveBeenCalled();
    expect(chatSendMock).toHaveBeenCalledTimes(1);
  });
});
