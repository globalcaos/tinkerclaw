/**
 * FORK 2026-12-11: a composer's confirmed chat.send deletes that chat's draft in the gateway
 * (tinker-draft-store.ts); a probe (`dispatchAgent:false`) and a non-composer client (a loopback wake) do not.
 * Driven through the real chat.send and the real tinker.draft.* methods over the socket. On the base commit
 * the methods do not exist.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import {
  connectWebchatClient,
  dispatchInboundMessageMock,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
  testState,
  writeSessionStore,
} from "../test-helpers.js";
import { installConnectedControlUiServerSuite } from "../test-with-server.js";
import { createDraftStore, redactDraftKeys, setDraftStoreForTest } from "../tinker-draft-store.js";

installGatewayTestHooks({ scope: "suite" });

let ws: WebSocket;
let port = 0;
installConnectedControlUiServerSuite((started) => {
  ws = started.ws;
  port = started.port;
});

let storeDir: string;
let draftDir: string;
let page: WebSocket | null = null;

beforeAll(async () => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-gw-draft-store-"));
  testState.sessionStorePath = path.join(storeDir, "sessions.json");
  await writeSessionStore({
    entries: { main: { sessionId: "sess-main", updatedAt: Date.now() } },
  });
});

afterAll(() => {
  page?.close();
  testState.sessionStorePath = undefined;
  setDraftStoreForTest(null);
  fs.rmSync(storeDir, { recursive: true, force: true });
});

afterEach(() => {
  fs.rmSync(draftDir, { recursive: true, force: true });
});

beforeEach(() => {
  dispatchInboundMessageMock.mockReset();
  draftDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-gw-drafts-"));
  setDraftStoreForTest(
    createDraftStore({
      dir: () => draftDir,
      now: () => Date.now(),
      log: { info: () => {}, warn: () => {} },
      redact: redactDraftKeys,
      fs: { writeFileSync: (f, d) => fs.writeFileSync(f, d), renameSync: fs.renameSync },
    }),
  );
});

async function sendOn(sock: WebSocket, key: string, extra: Record<string, unknown> = {}) {
  dispatchInboundMessageMock.mockImplementationOnce(async () => undefined);
  const terminal =
    extra.dispatchAgent === false
      ? Promise.resolve()
      : onceMessage(
          sock,
          (o) =>
            o.type === "event" &&
            o.event === "chat" &&
            (o.payload?.state === "final" || o.payload?.state === "error") &&
            o.payload?.runId === key,
          8000,
        );
  const res = await rpcReq(sock, "chat.send", {
    sessionKey: "main",
    message: "the prompt",
    idempotencyKey: key,
    ...extra,
  });
  expect(res.ok).toBe(true);
  if (sock === page && extra.dispatchAgent !== false)
    expect(res.payload).toMatchObject({ durable: true });
  await terminal;
}

const draftOf = async (sock: WebSocket) =>
  (
    await rpcReq<{ text: string; updatedAt: number }>(sock, "tinker.draft.get", {
      sessionKey: "main",
    })
  ).payload;

describe("chat.send and the gateway's draft", () => {
  test("set and get over the socket, under the short and the canonical key", async () => {
    page ??= await connectWebchatClient({ port });
    const set = await rpcReq<{ updatedAt: number }>(page, "tinker.draft.set", {
      sessionKey: "main",
      text: "half a thought",
      clientAt: 1,
    });
    expect(set.ok).toBe(true);
    expect(set.payload?.updatedAt).toBeGreaterThan(0);
    expect((await draftOf(page))?.text).toBe("half a thought");
    const canon = await rpcReq<{ text: string }>(page, "tinker.draft.get", {
      sessionKey: "agent:main:main",
    });
    expect(canon.payload?.text).toBe("half a thought");
    const recent = await rpcReq<{ sessions: unknown[] }>(page, "tinker.draft.recent", {
      withinMs: 60_000,
    });
    expect(recent.payload?.sessions).toEqual([
      { sessionKey: "agent:main:main", updatedAt: set.payload?.updatedAt, length: 14 },
    ]);
  });

  test("a composer's confirmed send deletes the draft", async () => {
    page ??= await connectWebchatClient({ port });
    await rpcReq(page, "tinker.draft.set", { sessionKey: "main", text: "draft", clientAt: 1 });
    await sendOn(page, "idem-draft-composer", { message: "draft" });
    const after = (await draftOf(page)) as { text: string; updatedAt: number };
    expect(after.text).toBe("");
    expect(after.updatedAt).toBeGreaterThan(0); // a tombstone, so a second device clears its stale copy
  });

  test("a late send or panel tap preserves the next draft", async () => {
    page ??= await connectWebchatClient({ port });
    await rpcReq(page, "tinker.draft.set", { sessionKey: "main", text: "next", clientAt: 2 });
    await sendOn(page, "idem-draft-next");
    expect((await draftOf(page))?.text).toBe("next");
  });

  test("a probe (dispatchAgent:false) keeps the draft", async () => {
    page ??= await connectWebchatClient({ port });
    await rpcReq(page, "tinker.draft.set", { sessionKey: "main", text: "draft", clientAt: 1 });
    await sendOn(page, "idem-draft-probe", { dispatchAgent: false });
    expect((await draftOf(page))?.text).toBe("draft");
  });

  test("a send from a non-composer client (a loopback wake) keeps the draft", async () => {
    await rpcReq(ws, "tinker.draft.set", { sessionKey: "main", text: "draft", clientAt: 1 });
    await sendOn(ws, "idem-draft-backend");
    expect((await draftOf(ws))?.text).toBe("draft");
  });

  test("a refused send (invalid params) keeps the draft", async () => {
    page ??= await connectWebchatClient({ port });
    await rpcReq(page, "tinker.draft.set", { sessionKey: "main", text: "draft", clientAt: 1 });
    const res = await rpcReq(page, "chat.send", { sessionKey: "main", idempotencyKey: "x" });
    expect(res.ok).toBe(false);
    expect((await draftOf(page))?.text).toBe("draft");
  });
});
