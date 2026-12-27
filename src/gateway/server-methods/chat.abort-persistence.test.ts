import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@mariozechner/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SessionEntry, updateSessionStore } from "../../config/sessions.js";
import {
  __testing as bridgeReattach,
  onSessionStop,
  wasRunStopped,
} from "../../infra/bridge-reattach.js";
import { PromptLedger, setPromptLedgerForTest } from "../prompt-ledger.js";
import {
  forgetRunsAtWork,
  persistGatewaySessionLifecycleEvent,
} from "../session-lifecycle-state.js";
import {
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";

type TranscriptLine = {
  message?: Record<string, unknown>;
};

const sessionEntryState = vi.hoisted(() => ({
  transcriptPath: "",
  sessionId: "",
}));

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
    loadSessionEntry: () => ({
      cfg: {},
      storePath: path.join(path.dirname(sessionEntryState.transcriptPath), "sessions.json"),
      entry: {
        sessionId: sessionEntryState.sessionId,
        sessionFile: sessionEntryState.transcriptPath,
      },
      canonicalKey: "main",
    }),
  };
});

const { chatHandlers } = await import("./chat.js");

async function writeTranscriptHeader(transcriptPath: string, sessionId: string) {
  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: sessionId,
    timestamp: new Date(0).toISOString(),
    cwd: "/tmp",
  };
  await fs.writeFile(transcriptPath, `${JSON.stringify(header)}\n`, "utf-8");
}

async function readTranscriptLines(transcriptPath: string): Promise<TranscriptLine[]> {
  const raw = await fs.readFile(transcriptPath, "utf-8");
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line) as TranscriptLine;
      } catch {
        return {};
      }
    });
}

function setMockSessionEntry(transcriptPath: string, sessionId: string) {
  sessionEntryState.transcriptPath = transcriptPath;
  sessionEntryState.sessionId = sessionId;
}

async function createTranscriptFixture(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const sessionId = "sess-main";
  const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
  await writeTranscriptHeader(transcriptPath, sessionId);
  setMockSessionEntry(transcriptPath, sessionId);
  return { transcriptPath, sessionId };
}

afterEach(() => {
  bridgeReattach.reset();
  vi.restoreAllMocks();
});

describe("chat abort transcript persistence", () => {
  it("persists run-scoped abort partial with rpc metadata and idempotency", async () => {
    const { transcriptPath, sessionId } = await createTranscriptFixture("openclaw-chat-abort-run-");
    const runId = "idem-abort-run-1";
    const respond = vi.fn();
    const context = createChatAbortContext({
      chatAbortControllers: new Map([[runId, createActiveRun("main", { sessionId })]]),
      chatRunBuffers: new Map([[runId, "Partial from run abort"]]),
      chatDeltaSentAt: new Map([[runId, Date.now()]]),
      removeChatRun: vi
        .fn()
        .mockReturnValue({ sessionKey: "main", clientRunId: "client-idem-abort-run-1" }),
      agentRunSeq: new Map<string, number>([
        [runId, 2],
        ["client-idem-abort-run-1", 3],
      ]),
      broadcast: vi.fn(),
      nodeSendToSession: vi.fn(),
      logGateway: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    });

    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main", runId },
      respond,
    });

    const [ok1, payload1] = respond.mock.calls.at(-1) ?? [];
    expect(ok1).toBe(true);
    expect(payload1).toMatchObject({ aborted: true, runIds: [runId] });

    context.chatAbortControllers.set(runId, createActiveRun("main", { sessionId }));
    context.chatRunBuffers.set(runId, "Partial from run abort");
    context.chatDeltaSentAt.set(runId, Date.now());

    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main", runId },
      respond,
    });

    const lines = await readTranscriptLines(transcriptPath);
    const persisted = lines
      .map((line) => line.message)
      .filter(
        (message): message is Record<string, unknown> =>
          Boolean(message) && message?.idempotencyKey === `${runId}:assistant`,
      );

    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      stopReason: "stop",
      idempotencyKey: `${runId}:assistant`,
      openclawAbort: {
        aborted: true,
        origin: "rpc",
        runId,
      },
    });
  });

  it("persists session-scoped abort partials with rpc metadata", async () => {
    const { transcriptPath, sessionId } = await createTranscriptFixture(
      "openclaw-chat-abort-session-",
    );
    const respond = vi.fn();
    const context = createChatAbortContext({
      chatAbortControllers: new Map([
        ["run-a", createActiveRun("main", { sessionId })],
        ["run-b", createActiveRun("main", { sessionId })],
      ]),
      chatRunBuffers: new Map([
        ["run-a", "Session abort partial"],
        ["run-b", "   "],
      ]),
      chatDeltaSentAt: new Map([
        ["run-a", Date.now()],
        ["run-b", Date.now()],
      ]),
    });

    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main" },
      respond,
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true });
    expect(payload.runIds).toEqual(expect.arrayContaining(["run-a", "run-b"]));

    const lines = await readTranscriptLines(transcriptPath);
    const runAPersisted = lines
      .map((line) => line.message)
      .find((message) => message?.idempotencyKey === "run-a:assistant");
    const runBPersisted = lines
      .map((line) => line.message)
      .find((message) => message?.idempotencyKey === "run-b:assistant");

    expect(runAPersisted).toMatchObject({
      idempotencyKey: "run-a:assistant",
      openclawAbort: {
        aborted: true,
        origin: "rpc",
        runId: "run-a",
      },
    });
    expect(runBPersisted).toBeUndefined();
  });

  it("persists /stop partials with stop-command metadata", async () => {
    const { transcriptPath, sessionId } = await createTranscriptFixture("openclaw-chat-stop-");
    const respond = vi.fn();
    const context = createChatAbortContext({
      chatAbortControllers: new Map([["run-stop-1", createActiveRun("main", { sessionId })]]),
      chatRunBuffers: new Map([["run-stop-1", "Partial from /stop"]]),
      chatDeltaSentAt: new Map([["run-stop-1", Date.now()]]),
      removeChatRun: vi.fn().mockReturnValue({ sessionKey: "main", clientRunId: "client-stop-1" }),
      agentRunSeq: new Map<string, number>([["run-stop-1", 1]]),
      dedupe: {
        get: vi.fn(),
      },
    });

    await chatHandlers["chat.send"]({
      params: {
        sessionKey: "main",
        message: "/stop",
        idempotencyKey: "idem-stop-req",
      },
      respond,
      context: context as never,
      req: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: ["run-stop-1"] });

    const lines = await readTranscriptLines(transcriptPath);
    const persisted = lines
      .map((line) => line.message)
      .find((message) => message?.idempotencyKey === "run-stop-1:assistant");

    expect(persisted).toMatchObject({
      idempotencyKey: "run-stop-1:assistant",
      openclawAbort: {
        aborted: true,
        origin: "stop-command",
        runId: "run-stop-1",
      },
    });
  });

  // FORK 2026-12-22 (bug-log `stop-lost-at-restart`): right after a restart no run has taken the turn that the bridge holds.
  it.each([
    ["the Stop button", "chat.abort", {}],
    ["a typed /stop", "chat.send", { message: "/stop", idempotencyKey: "idem-stop-held" }],
  ] as const)("%s that finds no run is passed on to the bridge", async (_how, method, more) => {
    await createTranscriptFixture("openclaw-chat-abort-held-");
    const stopped: string[] = [];
    bridgeReattach.setStop((sessionKey) => stopped.push(sessionKey));
    const respond = vi.fn();
    await chatHandlers[method]({
      params: { sessionKey: "main", ...more },
      respond,
      context: createChatAbortContext({ dedupe: new Map() }) as never,
      req: {} as never,
      client: null,
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      true,
      { ok: true, aborted: false, runIds: [] },
    ]);
    expect(stopped).toEqual(["main"]);
  });

  // The terminal and the phone apps name the run they know, and that one went with the last gateway.
  it.each([
    ["that a restart cut stops the turn the bridge holds", "pending", ["main"]],
    ["that is over stops nothing", undefined, []],
  ] as const)("a Stop that names a run %s", async (_which, held, expected) => {
    await createTranscriptFixture("openclaw-chat-abort-named-");
    const stopped: string[] = [];
    bridgeReattach.setStop((sessionKey) => stopped.push(sessionKey));
    if (held) {
      bridgeReattach.set("main", { unit: "tinkerclaw-worker-x", state: held });
    }
    const respond = vi.fn();
    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context: createChatAbortContext({}),
      request: { sessionKey: "main", runId: "run-from-before" },
      respond,
    });
    expect(respond.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      true,
      { ok: true, aborted: false, runIds: [] },
    ]);
    expect(stopped).toEqual(expected);
  });

  it.each([
    ["stops the run that goes on with its turn", "main", true],
    ["leaves the run of another prompt alone", "main", false],
    ["leaves the run of another chat alone", "agent:main:other", true],
  ])("a Stop that names a run from before the restart %s", async (_what, sessionKey, goesOn) => {
    await createTranscriptFixture("openclaw-chat-abort-goes-on-");
    const run = createActiveRun(sessionKey, { goesOn });
    const context = createChatAbortContext({
      chatAbortControllers: new Map([["run-of-recovery", run]]),
    });
    const respond = await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main", runId: "run-from-before" },
    });
    const stops = sessionKey === "main" && goesOn;
    expect(run.controller.signal.aborted).toBe(stops);
    expect(respond.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      true,
      { ok: true, aborted: stops, runIds: stops ? ["run-of-recovery"] : [] },
    ]);
  });

  // bug-log `stop-lost-at-restart`: its claude can need seconds to end, and the gateway may go before that. The chat's entry is
  // about the run at work, and the turn that the bridge holds belongs to recovery's run.
  it.each([
    ["at work stores the chat as stopped", "run-a", false, "run-a", "done", []],
    ["that waits behind another leaves that one alone", "run-b", false, "run-a", "running", []],
    ["of recovery stores it, too, before its start", "run-b", true, undefined, "done", ["main"]],
    ["of recovery leaves a new prompt at work alone", "run-b", true, "run-a", "running", ["main"]],
  ])("a Stop that names the run %s", async (_name, runId, goesOn, atWork, status, toldBridge) => {
    await createTranscriptFixture("openclaw-chat-abort-stored-");
    vi.mocked(updateSessionStore).mockClear();
    const [stopped, ended]: string[][] = [[], []];
    bridgeReattach.setStop((sessionKey) => stopped.push(sessionKey));
    onSessionStop({ stopRuns: (sessionKey) => ended.push(sessionKey) }); // as agent.ts does for recovery's run
    forgetRunsAtWork();
    if (atWork) {
      await persistGatewaySessionLifecycleEvent({
        sessionKey: "main",
        event: { runId: atWork, ts: 1, data: { phase: "start" } },
      });
    }
    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context: createChatAbortContext({
        chatAbortControllers: new Map([[runId, createActiveRun("main", { goesOn })]]),
      }),
      request: { sessionKey: "main", runId },
    });
    const entry: SessionEntry = { sessionId: "sess-main", updatedAt: 1, status: "running" };
    await vi.mocked(updateSessionStore).mock.calls.at(-1)?.[1]({ main: entry });
    expect(entry.status).toBe(status);
    expect(stopped).toEqual(toldBridge);
    expect(ended).toEqual([]);
    expect(wasRunStopped("main", 1)).toBe(false); // else the shutdown stores a run that it cuts as stopped
  });

  // bug-log `stopped-prompt-sent-again`: recovery's run goes on with the prompt that the restart has cut.
  it("a Stop that names recovery's run settles the cut prompt, not one that waits behind it", async () => {
    await createTranscriptFixture("openclaw-chat-abort-owed-");
    const dir = path.join(path.dirname(sessionEntryState.transcriptPath), "prompt-ledger");
    const log = { info: () => {}, warn: () => {} };
    const before = new PromptLedger({ dir, bootId: "before", log });
    for (const key of ["cut", "queued"]) {
      before.accept({ key, sessionKey: "main", agentId: "main", params: { message: key } });
    }
    before.markStarted("cut", "cut");
    before.markBacklogged("queued");
    const ledger = new PromptLedger({ dir, bootId: "after", log });
    setPromptLedgerForTest(ledger);
    onSessionStop({ settlePrompts: (sessionKey) => ledger.ownerAbort({ sessionKey }) }); // as server.impl.ts does
    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context: createChatAbortContext({
        chatAbortControllers: new Map([["of-recovery", createActiveRun("main", { goesOn: true })]]),
      }),
      request: { sessionKey: "main", runId: "of-recovery" },
    });
    setPromptLedgerForTest(undefined);
    expect(ledger.list().map((entry) => entry.key)).toEqual(["queued"]);
  });

  // A compaction, a steer and the restore of a checkpoint end the run at work with the same call.
  it.each([
    ["chat.abort", ["kept"]],
    ["sessions.compact", ["kept", "next-try"]],
  ])("what waits for its next try goes with a Stop only: %s", async (method, left) => {
    const { transcriptPath } = await createTranscriptFixture("openclaw-chat-abort-waits-");
    const ledger = new PromptLedger({
      dir: path.join(path.dirname(transcriptPath), "prompt-ledger"),
      log: { info: () => {}, warn: () => {} },
    });
    for (const key of ["at-work", "kept", "next-try"]) {
      ledger.accept({ key, sessionKey: "main", agentId: "main", params: { message: key } });
    }
    ledger.markStarted("at-work", "at-work");
    ledger.refused("kept", "opus-sonnet");
    ledger.markWaiting("next-try", "session-busy");
    setPromptLedgerForTest(ledger);
    onSessionStop({ settlePrompts: (sessionKey) => ledger.ownerAbort({ sessionKey }) }); // as server.impl.ts does
    await chatHandlers["chat.abort"]({
      req: { type: "req", id: "1", method },
      params: { sessionKey: "main" },
      respond: vi.fn(),
      context: createChatAbortContext({
        chatAbortControllers: new Map([["at-work", createActiveRun("main")]]),
      }) as never,
      client: null,
      isWebchatConnect: () => false,
    });
    setPromptLedgerForTest(undefined);
    expect(ledger.list().map((entry) => entry.key)).toEqual(left);
  });

  it("skips run-scoped transcript persistence when partial text is blank", async () => {
    const { transcriptPath, sessionId } = await createTranscriptFixture(
      "openclaw-chat-abort-run-blank-",
    );
    const runId = "idem-abort-run-blank";
    const respond = vi.fn();
    const context = createChatAbortContext({
      chatAbortControllers: new Map([[runId, createActiveRun("main", { sessionId })]]),
      chatRunBuffers: new Map([[runId, "  \n\t  "]]),
      chatDeltaSentAt: new Map([[runId, Date.now()]]),
    });

    await invokeChatAbortHandler({
      handler: chatHandlers["chat.abort"],
      context,
      request: { sessionKey: "main", runId },
      respond,
    });

    const [ok, payload] = respond.mock.calls.at(-1) ?? [];
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ aborted: true, runIds: [runId] });

    const lines = await readTranscriptLines(transcriptPath);
    const persisted = lines
      .map((line) => line.message)
      .find((message) => message?.idempotencyKey === `${runId}:assistant`);
    expect(persisted).toBeUndefined();
  });
});
