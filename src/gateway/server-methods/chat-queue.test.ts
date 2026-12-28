import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { WebSocket } from "ws";
import { resolveQueueSettings } from "../../auto-reply/reply/queue/settings.js";
import { __testing } from "../chat-queue.js";
import {
  dispatchInboundMessageMock,
  installGatewayTestHooks,
  rpcReq,
  testState,
  writeSessionStore,
} from "../test-helpers.js";
import { installConnectedControlUiServerSuite } from "../test-with-server.js";

// The queue's loopback call, carried by the suite's own connection into the real chat.send.
const callGateway = vi.hoisted(() => vi.fn());
vi.mock("../call.js", async (original) => ({
  ...(await original<typeof import("../call.js")>()),
  callGateway,
}));

installGatewayTestHooks({ scope: "suite" });

let ws: WebSocket;
installConnectedControlUiServerSuite((started) => {
  ws = started.ws;
});

const ID = "5d1f3f0e-0b55-4a53-8d0c-6a5b7d1c2e01";
let dir = "";

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-chatq-"));
  testState.sessionStorePath = path.join(dir, "sessions.json");
  await writeSessionStore({ entries: { main: { sessionId: "sess-main", updatedAt: Date.now() } } });
  __testing.setDeps({ filePath: () => path.join(dir, "chat-queue.json") });
  dispatchInboundMessageMock.mockReset();
  callGateway.mockReset();
  callGateway.mockImplementation(async (opts: { method: string; params: unknown }) => {
    const res = await rpcReq(ws, opts.method, opts.params as never);
    if (!res.ok) {
      throw new Error(res.error?.message);
    }
    return res.payload;
  });
});

afterEach(() => {
  __testing.setDeps(null);
  testState.sessionStorePath = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

type Dispatched = { ctx: { MessageSid: string; Provider: string; BodyForAgent: string } };

describe("chatQueue.* over the gateway", () => {
  test("sendNow reaches the reply pipeline as a steerable prompt while a run is live", async () => {
    let finish = () => {};
    const running = new Promise<void>((r) => (finish = r));
    // The test gateway falls through to the real resolver for calls with no mock.
    dispatchInboundMessageMock
      .mockImplementationOnce(async () => {
        await running;
      })
      .mockImplementationOnce(async () => undefined);
    try {
      await rpcReq(ws, "chat.send", {
        sessionKey: "main",
        message: "long",
        idempotencyKey: "run1",
      });
      await vi.waitFor(() => expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1));

      const add = {
        sessionKey: "main",
        id: ID,
        text: "and this too",
        uiLang: "es",
        dictation: {
          lang: "es",
          engine: "w",
          heard: 3,
          unsure: [{ w: "this", c: 40, l: "low", a: ["these"], ctx: "and ⟦this⟧ too" }],
        },
      };
      expect((await rpcReq(ws, "chatQueue.add", add)).payload).toMatchObject({
        items: [{ id: ID }],
      });
      const res = await rpcReq(ws, "chatQueue.sendNow", { sessionKey: "main", id: ID });
      expect(res).toMatchObject({ ok: true, payload: { items: [] } });

      await vi.waitFor(() => expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(2));
      const { ctx } = (dispatchInboundMessageMock.mock.calls as unknown[][])[1][0] as Dispatched;
      expect(ctx.MessageSid).toBe(`chatq-${ID}`);
      expect(ctx.BodyForAgent).toContain("and this too");
      expect(ctx.BodyForAgent).toContain("Tinker page in Spanish");
      expect(ctx.BodyForAgent).toContain("these");
      expect(resolveQueueSettings({ cfg: {}, channel: ctx.Provider }).mode).toBe("steer-backlog");

      // Lost answers: both calls again.
      expect((await rpcReq(ws, "chatQueue.add", add)).payload).toMatchObject({ items: [] });
      expect((await rpcReq(ws, "chatQueue.sendNow", { sessionKey: "main", id: ID })).ok).toBe(true);
      expect(callGateway).toHaveBeenCalledTimes(1);
    } finally {
      finish();
    }
  });

  test("refuses what chat.send would refuse, and a failed send keeps the prompt", async () => {
    for (const bad of [{ uiLang: "xx" }, { dictation: {} }, { attachments: "a" }, { id: 7 }]) {
      const res = await rpcReq(ws, "chatQueue.add", { sessionKey: "main", text: "x", ...bad });
      expect(res.ok).toBe(false);
    }
    await rpcReq(ws, "chatQueue.add", { sessionKey: "main", id: ID, text: "x" });
    callGateway.mockRejectedValueOnce(new Error("closed"));
    const res = await rpcReq(ws, "chatQueue.sendNow", { sessionKey: "main", id: ID });
    expect(res).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    const list = await rpcReq<{ queues: Record<string, unknown[]> }>(ws, "chatQueue.list", {
      sessionKey: "main",
    });
    expect(Object.values(list.payload!.queues)[0]).toHaveLength(1);
  });
});
