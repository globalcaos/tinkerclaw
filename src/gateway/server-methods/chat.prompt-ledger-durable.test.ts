/**
 * FORK 2026-12-11 (prompt ledger): the boot replay re-dispatches a key whose marker the transcript
 * already holds. The durable guard (findDurablePromptKey) must still stop a CLIENT resend of that key,
 * and must let the ledger's in-process pass through, once. Harness of chat.dedup.test.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROMPT_KEY_CUSTOM_TYPE } from "../prompt-key-marker.js";
import { allowLedgerRedispatch, PromptLedger, setPromptLedgerForTest } from "../prompt-ledger.js";
import { chatHandlers } from "./chat.js";
import { createTranscriptFixtureSync } from "./chat.test-helpers.js";
import type { GatewayRequestContext } from "./types.js";

const state = vi.hoisted(() => ({ transcriptPath: "", sessionId: "sess-ledger-durable" }));
const dispatchMock = vi.hoisted(() => ({
  dispatchInboundMessage: vi.fn(() => new Promise<never>(() => {})),
}));

vi.mock("../session-utils.js", async () => {
  const original =
    await vi.importActual<typeof import("../session-utils.js")>("../session-utils.js");
  return {
    ...original,
    loadSessionEntry: () => ({
      cfg: {},
      storePath: path.join(path.dirname(state.transcriptPath), "sessions.json"),
      entry: { sessionId: state.sessionId, sessionFile: state.transcriptPath },
      canonicalKey: "main",
    }),
  };
});

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: dispatchMock.dispatchInboundMessage,
}));

const createContext = () => ({
  dedupe: new Map<string, { ts: number; ok: boolean; payload?: unknown }>(),
  chatAbortControllers: new Map<string, unknown>(),
  addChatRun: vi.fn(),
  removeChatRun: vi.fn(),
  registerToolEventRecipient: vi.fn(),
  logGateway: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
});

const send = async (context: ReturnType<typeof createContext>, key: string) => {
  const respond = vi.fn();
  await chatHandlers["chat.send"]({
    req: {} as never,
    params: { sessionKey: "main", message: "what is the plan?", idempotencyKey: key },
    respond: respond as never,
    context: context as unknown as GatewayRequestContext,
    client: null,
    isWebchatConnect: () => false,
  });
  return respond;
};

let ledgerDir = "";
afterEach(() => {
  dispatchMock.dispatchInboundMessage.mockClear();
  setPromptLedgerForTest(undefined);
  fs.rmSync(ledgerDir, { recursive: true, force: true });
});

describe("chat.send durable guard and the ledger's re-dispatch pass", () => {
  it("a queue delivery replay with a lost ACK leaves recovery to the ledger before the marker exists", async () => {
    ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ledger-receipt-"));
    const options = { dir: ledgerDir, log: { info() {}, warn() {} } };
    const key = "chatq-replay";
    expect(
      new PromptLedger(options).accept({
        key,
        sessionKey: "main",
        agentId: "main",
        params: { message: "what is the plan?" },
      }),
    ).toBe(true);
    setPromptLedgerForTest(new PromptLedger(options));
    const reply = await send(createContext(), key);
    expect(reply).toHaveBeenCalledWith(
      true,
      { runId: key, status: "in_flight", durable: true },
      undefined,
      expect.anything(),
    );
    expect(dispatchMock.dispatchInboundMessage).not.toHaveBeenCalled();
  });

  it("a client resend is answered from the transcript; the ledger's pass dispatches it again with the same key", async () => {
    ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ledger-durable-"));
    setPromptLedgerForTest(new PromptLedger({ dir: ledgerDir, log: { info() {}, warn() {} } }));
    const { transcriptPath } = createTranscriptFixtureSync({
      prefix: "openclaw-ledger-durable-",
      sessionId: state.sessionId,
      fileName: `${state.sessionId}.jsonl`,
    });
    state.transcriptPath = transcriptPath;
    // The marker of a prompt accepted before the stop, no user row (it never started).
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: "custom",
        id: "m0000001",
        parentId: null,
        timestamp: new Date(1).toISOString(),
        customType: PROMPT_KEY_CUSTOM_TYPE,
        data: { idempotencyKey: "key-owed", sessionKey: "main", ts: 1 },
      }) + "\n",
    );

    const client = await send(createContext(), "key-owed");
    expect(client).toHaveBeenCalledWith(
      true,
      { runId: "key-owed", status: "ok" },
      undefined,
      expect.objectContaining({ durable: true }),
    );
    expect(dispatchMock.dispatchInboundMessage).not.toHaveBeenCalled();

    allowLedgerRedispatch("key-owed");
    const replay = await send(createContext(), "key-owed");
    expect(replay).toHaveBeenCalledWith(true, { runId: "key-owed", status: "started" }, undefined, {
      runId: "key-owed",
    });
    expect(dispatchMock.dispatchInboundMessage).toHaveBeenCalledTimes(1);

    // One use per arm.
    const after = await send(createContext(), "key-owed");
    expect(after).toHaveBeenCalledWith(
      true,
      { runId: "key-owed", status: "ok" },
      undefined,
      expect.objectContaining({ durable: true }),
    );
    expect(dispatchMock.dispatchInboundMessage).toHaveBeenCalledTimes(1);
  });
});
