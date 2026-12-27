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
import { emitAgentEvent } from "../../infra/agent-events.js";
import { stopBridgeHeldTurn } from "../../infra/bridge-reattach.js";
import { clearGatewayShutdownState, markGatewayShuttingDown } from "../gateway-shutdown-state.js";
import { watchSilentEnds } from "../prompt-ledger-replay.js";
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
  onPromptDisposition?: (
    disposition: "steered" | "backlogged" | "dropped",
    steeredAs?: string,
  ) => void;
  onPromptRefused?: (refusal: { reason: "no-capacity"; pair: string }) => boolean | "again";
  onPromptEnqueueRejected?: (reason: "already-queued" | "recent-duplicate" | "full") => void;
};
type DispatchParams = {
  replyOptions?: ReplyOptions;
  dispatcher: {
    sendFinalReply: (reply: { text: string }) => boolean;
    markComplete: () => void;
    waitForIdle: () => Promise<void>;
  };
};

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

  test("a turn that ended silent after its tools is settled as silent, not answered", async () => {
    const stop = watchSilentEnds(() => ledger);
    try {
      await sendThrough("idem-ledger-silent", (params) => {
        params.replyOptions?.onAgentRunStart?.("idem-ledger-silent");
        // The bridge's event at the end of the turn's text, before the run ends.
        emitAgentEvent({
          runId: "idem-ledger-silent",
          sessionKey: STORE_KEY,
          stream: "lifecycle",
          data: { phase: "final-text", textLen: 32, tail: "x", silentAfterTools: true, tools: 5 },
        });
      });
    } finally {
      stop();
    }
    expect(onDisk()).toEqual([]);
    expect(ledger.status().counters.settled).toMatchObject({ silent: 1, answered: 0 });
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

  // bug-log `typed-in-prompt-lost-at-restart`: the bridge says in the answer's own text that its worker was cut.
  test.each([
    [
      "one that the stop of the gateway has cut leaves it waiting",
      "provider_error",
      true,
      ["aborted"],
    ],
    ["one that a limit has ended during the stop does not", "rate_limit", true, []],
    ["one that fails without a stop does not", "provider_error", false, []],
  ])("an answer that is a failure: %s", async (_what, category, stopping, left) => {
    const key = `idem-ledger-${category}-${stopping}`;
    const card = JSON.stringify({ kind: "error", category, headline: "It stopped here" });
    await sendThrough(key, async ({ dispatcher, replyOptions }) => {
      replyOptions?.onAgentRunStart?.(key);
      if (stopping) {
        markGatewayShuttingDown();
      }
      dispatcher.sendFinalReply({ text: `One, two __ERR_ENV__:${card}` });
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    }).finally(clearGatewayShutdownState);
    expect(onDisk().map((e) => (e.state === "waiting" ? e.lastError : e.state))).toEqual(left);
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
    const steeredAs = "[Wed 2026-12-23 12:26 GMT+1] hello ledger";
    await sendThrough("idem-ledger-steered", (params) => {
      params.replyOptions?.onPromptDisposition?.("steered", steeredAs);
    });
    expect(onDisk()).toEqual([
      expect.objectContaining({ key: "idem-ledger-steered", state: "steered", steeredAs }),
    ]);
  });

  // 2026-12-24 (s17 review round 3, item 1c): a refused enqueue is not an answer. Before round 2, a prompt whose
  // follow-up enqueue was refused ran no turn, and the pre-run branch settled it `answered`.
  test("an enqueue refused `full`: kept waiting for a retry, not settled", async () => {
    await sendThrough("idem-ledger-enqueue-full", (params) => {
      params.replyOptions?.onPromptEnqueueRejected?.("full");
    });
    expect(onDisk()).toEqual([
      expect.objectContaining({
        key: "idem-ledger-enqueue-full",
        state: "waiting",
        lastError: "enqueue-rejected:full",
      }),
    ]);
    expect(ledger.status().counters.settled.answered).toBe(0);
  });

  test("an enqueue refused `already-queued`: backlogged, the queued item answers it", async () => {
    await sendThrough("idem-ledger-enqueue-dup", (params) => {
      params.replyOptions?.onPromptEnqueueRejected?.("already-queued");
    });
    expect(onDisk()).toEqual([
      expect.objectContaining({ key: "idem-ledger-enqueue-dup", state: "backlogged" }),
    ]);
  });

  test("a throw after the prompt was backlogged ends nothing: the queued item still runs it", async () => {
    await sendThrough("idem-ledger-backlogged-throw", (params) => {
      params.replyOptions?.onPromptDisposition?.("backlogged");
      throw new Error("touchActiveSessionEntry failed");
    });
    expect(onDisk()).toEqual([
      expect.objectContaining({ key: "idem-ledger-backlogged-throw", state: "backlogged" }),
    ]);
    expect(onDisk()[0]?.lastError).toBeUndefined();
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

  // bug-log `stopped-prompt-sent-again`: a /stop on a channel (auto-reply/reply/abort.ts) tells the gateway in this way.
  test("a Stop typed on a channel settles what its chat is still owed", async () => {
    await sendThrough("idem-ledger-channel-stop", (params) => {
      params.replyOptions?.onPromptDisposition?.("steered");
    });
    expect(onDisk()).toHaveLength(1);
    stopBridgeHeldTurn(STORE_KEY);
    expect(onDisk()).toEqual([]);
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
