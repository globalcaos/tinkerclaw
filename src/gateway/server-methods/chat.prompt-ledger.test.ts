/**
 * FORK 2026-12-11 (lifecycles.md "Prompts owed a reply (the ledger)"): chat.send's ledger hooks,
 * driven through the REAL chat.send over the socket with the reply pipeline mocked. Each test reads
 * the ledger from inside the dispatch, i.e. after the ack and before any run: invariant 1, "accepted
 * means stored". On the base commit no hook exists and every reading is empty.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import {
  allowLedgerRedispatch,
  PromptLedger,
  setPromptLedgerForTest,
  type PromptLedgerEntry,
} from "../prompt-ledger.js";
import {
  dispatchInboundMessageMock,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
  testState,
  writeSessionStore,
} from "../test-helpers.js";
import { installConnectedControlUiServerSuite } from "../test-with-server.js";

installGatewayTestHooks({ scope: "suite" });

let ws: WebSocket;
installConnectedControlUiServerSuite((started) => {
  ws = started.ws;
});

const STORE_KEY = "agent:main:main";

type ReplyOptions = {
  onAgentRunStart?: (runId: string) => void;
  onPromptDisposition?: (disposition: "steered" | "backlogged" | "dropped") => void;
  onPromptRefused?: (refusal: { reason: "no-capacity"; pair: string }) => boolean | "again";
};
type DispatchParams = { replyOptions?: ReplyOptions };

let ledgerDir: string;
let ledger: PromptLedger;
let storeDir: string;

beforeAll(async () => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-gw-ledger-store-"));
  testState.sessionStorePath = path.join(storeDir, "sessions.json");
  await writeSessionStore({
    entries: { main: { sessionId: "sess-main", updatedAt: Date.now() } },
  });
});

afterAll(() => {
  testState.sessionStorePath = undefined;
  setPromptLedgerForTest(undefined);
  fs.rmSync(storeDir, { recursive: true, force: true });
});

beforeEach(() => {
  dispatchInboundMessageMock.mockReset();
  ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-gw-ledger-"));
  ledger = new PromptLedger({ dir: ledgerDir, log: { info: () => {}, warn: () => {} } });
  setPromptLedgerForTest(ledger);
});

const onDisk = (): PromptLedgerEntry[] =>
  fs
    .readdirSync(ledgerDir)
    .filter((n) => n.endsWith(".json"))
    .map((n) => JSON.parse(fs.readFileSync(path.join(ledgerDir, n), "utf8")) as PromptLedgerEntry);

const awaitTerminal = (runId: string) =>
  onceMessage(
    ws,
    (o) =>
      o.type === "event" &&
      o.event === "chat" &&
      (o.payload?.state === "final" || o.payload?.state === "error") &&
      o.payload?.runId === runId,
    8000,
  );

/** Send on `main`, run `during` inside the dispatch, wait for its terminal event. */
async function sendThrough(
  key: string,
  during: (params: DispatchParams) => void | Promise<void>,
  extra: Record<string, unknown> = {},
): Promise<void> {
  dispatchInboundMessageMock.mockImplementationOnce(async (...args: unknown[]) => {
    const [params] = args as [DispatchParams];
    await during(params);
    return undefined;
  });
  const terminal = awaitTerminal(key);
  const res = await rpcReq(ws, "chat.send", {
    sessionKey: "main",
    message: "hello ledger",
    idempotencyKey: key,
    ...extra,
  });
  expect(res.ok).toBe(true);
  await terminal;
}

describe("chat.send writes the debt down and settles it only when answered", () => {
  test("stored before the dispatch, settled when its run ends with no error", async () => {
    const seen: Array<PromptLedgerEntry[]> = [];
    await sendThrough("idem-ledger-ok", (params) => {
      seen.push(onDisk());
      params.replyOptions?.onAgentRunStart?.("idem-ledger-ok");
      seen.push(onDisk());
    });
    expect(seen[0]).toEqual([
      expect.objectContaining({
        key: "idem-ledger-ok",
        sessionKey: STORE_KEY,
        state: "accepted",
        params: { message: "hello ledger" },
      }),
    ]);
    expect(seen[1]?.[0]?.state).toBe("started");
    expect(onDisk()).toEqual([]);
  });

  test("a dispatch that throws (FailoverError) leaves it waiting", async () => {
    await sendThrough("idem-ledger-fail", (params) => {
      params.replyOptions?.onAgentRunStart?.("idem-ledger-fail");
      throw new Error("FailoverError: LLM request timed out.");
    });
    expect(onDisk()).toEqual([
      expect.objectContaining({
        key: "idem-ledger-fail",
        state: "waiting",
        lastError: expect.stringContaining("LLM request timed out"),
      }),
    ]);
  });

  test("refused for capacity: kept (the callback says so) and waiting, not settled by the refusal text", async () => {
    let kept: boolean | "again" | undefined;
    await sendThrough("idem-ledger-refused", (params) => {
      kept = params.replyOptions?.onPromptRefused?.({ reason: "no-capacity", pair: "opus" });
    });
    expect(kept).toBe(true);
    expect(onDisk()).toEqual([
      expect.objectContaining({
        key: "idem-ledger-refused",
        state: "waiting",
        lastError: "no-capacity",
      }),
    ]);
  });

  test("steered: kept until the turn it went into ends", async () => {
    await sendThrough("idem-ledger-steered", (params) => {
      params.replyOptions?.onPromptDisposition?.("steered");
    });
    expect(onDisk()).toEqual([
      expect.objectContaining({ key: "idem-ledger-steered", state: "steered" }),
    ]);
  });

  test("dispatchAgent:false probes are never stored", async () => {
    const res = await rpcReq(ws, "chat.send", {
      sessionKey: "main",
      message: "probe",
      idempotencyKey: "idem-ledger-probe",
      dispatchAgent: false,
    });
    expect(res.ok).toBe(true);
    expect(onDisk()).toEqual([]);
  });

  test("the owner's chat.abort settles the run's entry", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    dispatchInboundMessageMock.mockImplementationOnce(async () => {
      entered();
      await held;
      return undefined;
    });
    const res = await rpcReq(ws, "chat.send", {
      sessionKey: "main",
      message: "long job",
      idempotencyKey: "idem-ledger-abort",
    });
    expect(res.ok).toBe(true);
    await inside;
    expect(onDisk()).toHaveLength(1);
    const abort = await rpcReq(ws, "chat.abort", {
      sessionKey: "main",
      runId: "idem-ledger-abort",
    });
    expect(abort.ok).toBe(true);
    expect(onDisk()).toEqual([]);
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(onDisk()).toEqual([]);
    expect(ledger.status().counters.settled["owner-abort"]).toBe(1);
  });

  test("a ledger re-dispatch of an already-answered key passes the cached guard; a client resend does not", async () => {
    await sendThrough("idem-ledger-replay", () => {});
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
    // A client resending the same key is answered from the cache, no second run.
    const resend = await rpcReq(ws, "chat.send", {
      sessionKey: "main",
      message: "hello ledger",
      idempotencyKey: "idem-ledger-replay",
    });
    expect(resend.ok).toBe(true);
    expect((resend.payload as { status?: string }).status).toBe("ok");
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
    // The ledger's own in-process pass dispatches it again, once.
    allowLedgerRedispatch("idem-ledger-replay");
    await sendThrough("idem-ledger-replay", () => {});
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(2);
    const again = await rpcReq(ws, "chat.send", {
      sessionKey: "main",
      message: "hello ledger",
      idempotencyKey: "idem-ledger-replay",
    });
    expect((again.payload as { status?: string }).status).toBe("ok");
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(2);
  });
});
