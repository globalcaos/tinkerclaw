/**
 * FORK 2026-12-11 (lifecycles.md "Prompts owed a reply (the ledger)", bug-log
 * `restart-prompt-debt-in-memory`). The three failures of the 2026-12-11 restarts, each as a test,
 * plus the hazard and the edges. Every "process stop" here is a NEW PromptLedger over the same folder:
 * nothing of the old process's memory survives, as after a real stop.
 *
 * On the base commit these fail because no ledger exists: an accepted prompt lives only in process
 * memory, so after the "stop" there is nothing to replay (A), a cut turn's steered prompts are gone
 * (B), and a capacity refusal is a normal reply that nothing keeps (C).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_MODEL_HOST_DOWN_COPY, LOCAL_MODEL_KEPT_NOTICE } from "../agents/local-model-host.js";
import {
  __testing as replyRunTesting,
  createReplyOperation,
  replyRunRegistry,
} from "../auto-reply/reply/reply-run-registry.js";
import { buildErrorEnvelope, plainErrorText } from "../fork/error-envelope.js";
import { outcomeFromEnvelope } from "../fork/turn-outcome.js";
import {
  emitAgentEvent,
  registerAgentRunContext,
  resetAgentEventsForTest,
} from "../infra/agent-events.js";
import type { CameIn } from "../infra/bridge-reattach.js";
import { clearGatewayShutdownState, markGatewayShuttingDown } from "./gateway-shutdown-state.js";
import {
  appendMissingPromptKeyMarkers,
  attachPromptKeysToUserRows,
  buildPromptKeyMarker,
  PROMPT_KEY_CUSTOM_TYPE,
} from "./prompt-key-marker.js";
import {
  buildCatchupMessage,
  runBootReplay,
  runRetryPass,
  watchResumedTurns,
  watchSilentEnds,
  type LedgerDispatchRequest,
  type LedgerReplayDeps,
} from "./prompt-ledger-replay.js";
import {
  agentHostRunId,
  agentRunAnswered,
  carryPromptsOver,
  PromptLedger,
  PROMPT_LEDGER_BOOT_WINDOW_MS,
  PROMPT_LEDGER_FAILED_RETRY_MAX,
  PROMPT_LEDGER_LOCAL_HOST_RETRY_MS,
  PROMPT_LEDGER_RETRY_TOTAL_MS,
  promptLedgerFileName,
  type PromptLedgerOptions,
  type PromptLedgerParams,
  setPromptLedgerForTest,
} from "./prompt-ledger.js";
import { readSessionMessages } from "./session-utils.fs.js";

const SESSION = "agent:main:tinker:mxaza5oq";
const silent = { info: () => {}, warn: () => {} };

let dir: string;
let mono: number;
let wall: number;
/** Milliseconds since the "process" started: inside the boot window unless a test moves it. */
let uptime: number;
let restarting: boolean;

function newLedger(bootId: string, log: PromptLedgerOptions["log"] = silent): PromptLedger {
  return new PromptLedger({
    dir,
    bootId,
    log,
    now: () => wall,
    monoNow: () => mono,
    getOperation: (sessionKey) => replyRunRegistry.get(sessionKey),
    uptimeMs: () => uptime,
    restartInProgress: () => restarting,
  });
}

const user = (text: string, key?: string, extra: Record<string, unknown> = {}) => ({
  role: "user",
  content: [{ type: "text", text }],
  ...(key ? { idempotencyKey: key } : {}),
  ...extra,
});
const answer = (text: string, extra: Record<string, unknown> = {}) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  stopReason: "stop",
  ...extra,
});
const CLAUDE = { provider: "claude-code" };
const failed = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text: "" }],
  stopReason: "error",
  errorMessage: text,
});

type Harness = {
  deps: LedgerReplayDeps;
  sent: LedgerDispatchRequest[];
  transcript: Map<string, unknown[]>;
  idle: Map<string, boolean>;
  /** What the gateway does with a re-dispatch (default: chat.send accepts it, as the hooks would). */
  onDispatch: (req: LedgerDispatchRequest, ledger: PromptLedger) => void | Promise<void>;
};

function harness(ledger: PromptLedger, opts: { recoveryEnded?: Promise<void> } = {}): Harness {
  const h: Harness = {
    sent: [],
    transcript: new Map(),
    idle: new Map(),
    onDispatch: (req, l) => {
      if (req.kind === "self") {
        l.accept({ key: req.key, sessionKey: req.sessionKey, agentId: "main", params: req.params });
      }
    },
    deps: undefined as unknown as LedgerReplayDeps,
  };
  h.deps = {
    ledger,
    dispatch: async (req) => {
      h.sent.push(req);
      await h.onDispatch(req, ledger);
    },
    readTranscript: (sessionKey) => h.transcript.get(sessionKey) ?? [],
    isIdle: (sessionKey) => h.idle.get(sessionKey) ?? true,
    recoveryPending: () => false,
    recoveryEnded: () => opts.recoveryEnded ?? Promise.resolve(),
    sleep: async (ms) => {
      mono += ms;
      wall += ms;
    },
    log: silent,
    now: () => wall,
  };
  return h;
}

/** chat.send's ack: what the hook at the prompt-key marker stores. */
function acceptVia(ledger: PromptLedger, key: string, message: string, extra = {}): void {
  const params: PromptLedgerParams = { message, ...extra };
  expect(ledger.accept({ key, sessionKey: SESSION, agentId: "main", params })).toBe(true);
}

function filesIn(): string[] {
  try {
    return fs.readdirSync(dir).toSorted();
  } catch {
    return [];
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-prompt-ledger-"));
  mono = 1_000;
  uptime = 60_000;
  restarting = false;
  wall = Date.UTC(2026, 11, 11, 13, 14);
  replyRunTesting.resetReplyRunRegistry();
});

afterEach(() => {
  replyRunTesting.resetReplyRunRegistry();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("silent background wake replay", () => {
  const key = "bg-turn-bgt-test-1";
  const message = "⟦AGENT:⏱ Background⟧ Background task: “test” completed. [bg-turn bgt-test-1]";
  const wake = { idempotencyKey: key, message, sessionKey: SESSION, model: "claude-code/test" };
  const accept = (ledger: PromptLedger) => acceptVia(ledger, key, message, { model: wake.model });

  const yielded = {
    role: "toolResult",
    toolName: "sessions_yield",
    details: { status: "yielded", message: "Review underway" },
  };

  it("retries the wake itself when an orphan marker lands on a review that yields", async () => {
    const ledger = newLedger("current");
    accept(ledger);
    ledger.markWaiting(key, "run-failed");
    const h = harness(ledger);
    const rows = attachPromptKeysToUserRows(
      [failed("quota"), user("[cron:review] Review"), yielded],
      [{ idempotencyKey: key, messageIndex: 0 }],
    );
    expect(rows[1]).toMatchObject({ idempotencyKey: key });
    h.transcript.set(SESSION, rows);
    mono += 60_000;
    expect(await runRetryPass(h.deps)).toMatchObject({ settled: 0, dispatched: 1, catchups: 0 });
    expect(h.sent[0]).toMatchObject({ kind: "self", key, params: { message } });
  });

  it("never borrows a recovery from another prompt in the same chat", async () => {
    const ledger = newLedger("before");
    accept(ledger);
    ledger.markStarted(key, key);
    const h = harness(newLedger("after"));
    h.deps.recoveryResumed = () => true;
    h.transcript.set(SESSION, [
      user(message.replace("test”", "other”"), key),
      answer("review done"),
    ]);
    expect(await runBootReplay(h.deps)).toMatchObject({ settled: 0, dispatched: 1, catchups: 0 });
    expect(h.sent[0].key).toBe(key);
  });

  it("keeps an interrupted wake owed across the next prompt and its answer", async () => {
    const ledger = newLedger("before");
    accept(ledger);
    const h = harness(newLedger("after"));
    h.transcript.set(SESSION, [
      user(message, key),
      failed("quota"),
      user("new prompt"),
      answer("done"),
    ]);
    expect(await runBootReplay(h.deps)).toMatchObject({ settled: 0, dispatched: 1, catchups: 0 });
  });

  it("does not settle a waiting wake against text copied under another key", async () => {
    const ledger = newLedger("current");
    accept(ledger);
    ledger.markWaiting(key, "run-failed");
    const h = harness(ledger);
    h.transcript.set(SESSION, [
      user(message, "other", { supersededIdempotencyKeys: [key] }),
      answer("NO_REPLY"),
    ]);
    mono += 60_000;
    expect(await runRetryPass(h.deps)).toMatchObject({ settled: 0, dispatched: 1 });
  });

  it.each([answer("report ready"), yielded])(
    "recognizes the actual wake's own completion after an orphan",
    async (end) => {
      const ledger = newLedger("before");
      accept(ledger);
      const h = harness(newLedger("after"));
      h.transcript.set(SESSION, [
        user("unrelated", key),
        user(message, key),
        failed("quota"),
        user("[Mon 2026-12-21 20:33 GMT+1] " + message, key),
        end,
      ]);
      expect(await runBootReplay(h.deps)).toMatchObject({ settled: 1, dispatched: 0, catchups: 0 });
      expect(h.sent).toEqual([]);
    },
  );

  it("keeps a bare silent token without a bridge receipt eligible for recovery", async () => {
    const ledger = newLedger("before");
    accept(ledger);
    const h = harness(newLedger("after"));
    h.transcript.set(SESSION, [user(message, key), answer("NO_REPLY")]);
    expect(await runBootReplay(h.deps)).toMatchObject({ settled: 0, dispatched: 1, catchups: 0 });
  });

  it("still settles the exact resumed background run without any transcript", async () => {
    const ledger = newLedger("before");
    accept(ledger);
    ledger.markStarted(key, key);
    const h = harness(newLedger("after"));
    expect(h.deps.ledger.noteResumed("resume", key)).toBe(1);
    h.deps.ledger.runEnded("resume", { ok: true });
    expect(h.deps.ledger.get(key)).toBeUndefined();
    await runBootReplay(h.deps);
    expect(h.sent).toEqual([]);
  });

  it.each([
    { ...yielded, details: { status: "error" } },
    { ...yielded, details: undefined },
    answer('{"action":"NO_REPLY"}'),
  ])("rejects unsuccessful yields or a silent envelope without a receipt", async (end) => {
    accept(newLedger("before"));
    const h = harness(newLedger("after"));
    h.transcript.set(SESSION, [user(message, key), end]);
    expect(await runBootReplay(h.deps)).toMatchObject({ settled: 0, dispatched: 1 });
  });

  it("does not use a stranded wake or a reply beyond a hidden runtime prompt", async () => {
    accept(newLedger("before"));
    const h = harness(newLedger("after"));
    h.deps.readTranscript = (_, background) =>
      background
        ? [
            user(message, key, { __openclaw: { stranded: true } }),
            answer("other branch"),
            user(message, key),
            failed("quota"),
            user("internal task"),
            yielded,
          ]
        : [user(message, key), failed("quota"), yielded];
    expect(await runBootReplay(h.deps)).toMatchObject({ settled: 0, dispatched: 1 });
  });

  it("keeps a failed wake out of an owner's catch-up", async () => {
    const ledger = newLedger("before");
    accept(ledger);
    acceptVia(ledger, "owner", "continue the report");
    const h = harness(newLedger("after"));
    h.transcript.set(SESSION, [
      user(message, key),
      failed("quota"),
      user("continue the report", "owner"),
    ]);
    expect(await runBootReplay(h.deps)).toMatchObject({ settled: 0, dispatched: 1, catchups: 1 });
    expect(h.sent[0].params.message).toContain("continue the report");
    expect(h.sent[0].params.message).not.toContain("[bg-turn ");
    expect(h.sent[1]).toMatchObject({ kind: "self", key, params: { message } });
    h.deps.ledger.runEnded(key, { ok: true });
    expect(h.deps.ledger.get("owner")).toBeDefined();
    h.deps.ledger.runEnded(h.sent[0].key, { ok: true });
    expect(h.deps.ledger.get("owner")).toBeUndefined();
  });

  it("skips only the verified wake on boot, even without a transcript", async () => {
    const first = newLedger("before");
    accept(first);
    first.noteBackgroundNoReply(wake);
    expect(first.get(key)?.state).toBe("accepted");
    acceptVia(first, "owner", "continue");
    const h = harness(newLedger("after"));
    h.deps.readTranscript = () => null;
    expect(await runBootReplay(h.deps)).toMatchObject({ settled: 1, dispatched: 1 });
    expect(h.sent.map((req) => req.key)).toEqual(["owner"]);
    expect(h.deps.ledger.get(key)).toBeUndefined();
    expect(h.deps.ledger.get("owner")).toBeDefined();
  });

  it("skips a verified timer retry without cancelling another pending task", async () => {
    const ledger = newLedger("current");
    const h = harness(ledger);
    accept(ledger);
    acceptVia(ledger, "bg-turn-bgt-test-2", message.replace("test-1", "test-2"));
    ledger.markWaiting(key, "run-failed");
    ledger.markWaiting("bg-turn-bgt-test-2", "run-failed");
    ledger.noteBackgroundNoReply(wake);
    mono += 60_000;
    expect(await runRetryPass(h.deps)).toMatchObject({ settled: 1, dispatched: 1 });
    expect(h.sent.map((req) => req.key)).toEqual(["bg-turn-bgt-test-2"]);
  });

  // 2026-12-22 (t-mxx0ssfqazlu s8): two notices held two hours behind busy chats and restarts.
  it("sends a carried wake that never reached the worker into a busy chat at once", async () => {
    const before = newLedger("before");
    accept(before);
    const h = harness(newLedger("after"));
    h.idle.set(SESSION, false);
    expect(await runBootReplay(h.deps)).toMatchObject({ dispatched: 1, left: 0 });
    expect(h.sent).toEqual([
      expect.objectContaining({ kind: "self", key, params: { message, model: wake.model } }),
    ]);
  });

  it("sends a due waiting wake into a busy chat on the retry timer", async () => {
    const ledger = newLedger("current");
    const h = harness(ledger);
    accept(ledger);
    ledger.markWaiting(key, "session-busy");
    h.idle.set(SESSION, false);
    mono += 60_000;
    expect(await runRetryPass(h.deps)).toMatchObject({ dispatched: 1, left: 0 });
    expect(h.sent.map((req) => req.key)).toEqual([key]);
  });

  it("still waits for idle with a started wake; an owner prompt beside the wake goes first as itself (s17 round 3)", async () => {
    const before = newLedger("before");
    accept(before);
    before.markStarted(key, key);
    const h = harness(newLedger("after"));
    h.idle.set(SESSION, false);
    expect(await runBootReplay(h.deps)).toMatchObject({ dispatched: 0, left: 1 });

    const other = newLedger("other-before");
    accept(other);
    acceptVia(other, "owner", "continue");
    const h2 = harness(newLedger("other-after"));
    h2.idle.set(SESSION, false);
    // 2026-12-24 (s17 review round 3, item 3): the owner's never-started prompt is handed over as itself at once, so it
    // no longer holds the notice back; the notice follows it without an idle wait.
    expect(await runBootReplay(h2.deps)).toMatchObject({ dispatched: 2, left: 0 });
    expect(h2.sent.map((req) => req.key)).toEqual(["owner", key]);
  });

  it("rechecks a receipt that arrives during another dispatch", async () => {
    const first = newLedger("before");
    acceptVia(first, "owner", "continue");
    accept(first);
    const h = harness(newLedger("after"));
    h.onDispatch = (_, ledger) => ledger.noteBackgroundNoReply(wake);
    expect(await runBootReplay(h.deps)).toMatchObject({ settled: 1, dispatched: 1 });
    expect(h.sent.map((req) => req.key)).toEqual(["owner"]);
  });

  it("does not apply proof to a changed ledger entry or an attachment", async () => {
    const first = newLedger("before");
    accept(first);
    first.noteBackgroundNoReply(wake);
    const file = path.join(dir, promptLedgerFileName(key));
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    saved.seq += 1;
    fs.writeFileSync(file, JSON.stringify(saved));
    const h = harness(newLedger("after"));
    await runBootReplay(h.deps);
    expect(h.sent.map((req) => req.key)).toEqual([key]);
    const other = "bg-turn-bgt-test-3";
    const text = message.replace("test-1", "test-3");
    acceptVia(first, other, text, { model: wake.model, attachments: [{ data: "pending" }] });
    first.noteBackgroundNoReply({ ...wake, idempotencyKey: other, message: text });
    expect(first.get(other)?.backgroundNoReply).toBeUndefined();
  });

  it("retries an old entry despite similar text, a nearby NO_REPLY or mismatched proof", async () => {
    const ledger = newLedger("before");
    accept(ledger);
    for (const mismatch of [
      { sessionKey: "other" },
      { idempotencyKey: "other" },
      { message: "other" },
      { model: "other" },
    ]) {
      ledger.noteBackgroundNoReply({ ...wake, ...mismatch });
    }
    const h = harness(newLedger("after"));
    h.transcript.set(SESSION, [user(message, "a-different-key"), answer("NO_REPLY")]);
    await runBootReplay(h.deps);
    expect(h.sent.map((req) => req.key)).toEqual([key]);
  });
});

describe("A (dropped): a prompt accepted behind a busy chat survives the stop", () => {
  it("the boot replay dispatches it once, as itself, and a second boot after its answer dispatches nothing", async () => {
    const before = newLedger("boot-1");
    // The turn in front of it runs; this prompt is accepted and backlogged behind it.
    const host = createReplyOperation({
      sessionKey: SESSION,
      sessionId: "sess-1",
      resetTriggered: false,
      promptKey: "host-key",
    });
    acceptVia(before, "key-dropped", "please also update the README");
    before.markBacklogged("key-dropped");
    before.tick();
    expect(before.get("key-dropped")?.state).toBe("backlogged");
    expect(host.result).toBeNull();
    // The process stops here: nothing in memory survives.
    replyRunTesting.resetReplyRunRegistry();

    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    // The transcript holds the host turn's prompt only: the backlogged prompt never got a row.
    h.transcript.set(SESSION, [user("the host prompt", "host-key")]);
    const result = await runBootReplay(h.deps);
    expect(h.sent).toEqual([
      {
        sessionKey: SESSION,
        key: "key-dropped",
        params: { message: "please also update the README" },
        kind: "self",
        source: "boot",
      },
    ]);
    expect(result).toMatchObject({ dispatched: 1, catchups: 0 });
    expect(boot2.get("key-dropped")).toMatchObject({ attempts: 1, bootId: "boot-2" });

    // The same boot's replay run twice (decision 8) sends nothing more.
    await runBootReplay(h.deps);
    expect(h.sent).toHaveLength(1);

    // Its run starts and answers; the process stops before the settle reached disk (worst case).
    h.transcript.set(SESSION, [
      user("the host prompt", "host-key"),
      answer("host answer"),
      user("please also update the README", "key-dropped"),
      answer("README updated"),
    ]);
    const boot3 = newLedger("boot-3");
    const h3 = harness(boot3);
    h3.transcript = h.transcript;
    const third = await runBootReplay(h3.deps);
    expect(h3.sent).toEqual([]);
    expect(third.settled).toBe(1);
    expect(filesIn()).toEqual([]);
  });

  it("is sent also when the row of the resumed turn stands right behind its marker", async () => {
    // FORK 2026-12-23 (bug-log `waiting-prompt-taken-for-answered`): that row took its key, and the answer to the cut turn settled it.
    const before = newLedger("boot-1");
    acceptVia(before, "key-waiting", "and afterwards this");
    before.markBacklogged("key-waiting");
    const file = path.join(dir, "chat.jsonl");
    const chat = SessionManager.open(file);
    for (const row of [user("hello"), answer("hi"), user("run the four waits", "key-cut")]) {
      chat.appendMessage(row as never);
    }
    const marker = { idempotencyKey: "key-waiting", sessionKey: SESSION, ts: 1 };
    chat.appendCustomEntry(PROMPT_KEY_CUSTOM_TYPE, buildPromptKeyMarker(marker));
    // The stop. Recovery's run answers no prompt.
    const resumed = SessionManager.open(file);
    const run = { promptKeys: undefined, runId: "run-resume", sessionKey: SESSION, ts: 2 };
    appendMissingPromptKeyMarkers(resumed, run);
    for (const row of [user("[System] Resume it"), answer("The four waits are done.")]) {
      resumed.appendMessage(row as never);
    }

    const h = harness(newLedger("boot-2"));
    h.deps.recoveryResumed = () => true;
    h.deps.readTranscript = () => readSessionMessages("chat", undefined, file);
    await runBootReplay(h.deps);
    expect(h.sent.map(({ key, kind }) => [key, kind])).toEqual([["key-waiting", "self"]]);
  });
});

describe("B (cut): a turn and the two prompts steered into it die with a FailoverError", () => {
  it("all three wait, one catch-up quotes them in order, its reply settles all three, nothing twice", async () => {
    const ledger = newLedger("boot-1");
    acceptVia(ledger, "key-host", "refactor the parser");
    const op = createReplyOperation({
      sessionKey: SESSION,
      sessionId: "sess-1",
      resetTriggered: false,
      promptKey: "key-host",
    });
    ledger.markStarted("key-host", "key-host");
    acceptVia(ledger, "key-s1", "and keep the old API");
    ledger.markSteered("key-s1");
    acceptVia(ledger, "wake-ticket-42", "ticket 42 changed: re-check the parser");
    ledger.markSteered("wake-ticket-42");

    // The drain's 600 s ran out; the held request died.
    const error = "FailoverError: LLM request timed out.";
    op.fail("run_failed", new Error(error));
    ledger.runEnded("key-host", { ok: false, error });
    ledger.tick();
    expect(ledger.list().map((e) => [e.key, e.state])).toEqual([
      ["key-host", "waiting"],
      ["key-s1", "waiting"],
      ["wake-ticket-42", "waiting"],
    ]);
    expect(filesIn()).toHaveLength(3);

    // Stop. Recovery finds a failed session ("nothing to resume").
    replyRunTesting.resetReplyRunRegistry();
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    h.transcript.set(SESSION, [
      user("refactor the parser", "key-host"),
      user("and keep the old API", "key-s1"),
      user("ticket 42 changed: re-check the parser", "wake-ticket-42"),
      failed(error),
    ]);
    let catchupKey = "";
    h.onDispatch = (req) => {
      catchupKey = req.key;
    };
    await runBootReplay(h.deps);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ kind: "catch-up", sessionKey: SESSION });
    expect(catchupKey).toMatch(/^ledger-catchup-boot-2-[0-9a-f]{10}$/);
    const text = h.sent[0].params.message;
    expect(text.startsWith("[System] The gateway restarted at ")).toBe(true);
    const i1 = text.indexOf("refactor the parser");
    const i2 = text.indexOf("and keep the old API");
    const i3 = text.indexOf("ticket 42 changed: re-check the parser");
    expect(i1).toBeGreaterThan(0);
    expect(i2).toBeGreaterThan(i1);
    expect(i3).toBeGreaterThan(i2);
    expect(text).toContain("1. (");
    expect(text).toContain("from the owner)");
    expect(text).toContain("from a ticket wake)");
    // Quoted, not yet answered: still owed.
    expect(boot2.list()).toHaveLength(3);

    // The catch-up's own run ends with a reply (chat.ts calls runEnded for its key).
    boot2.runEnded(catchupKey, { ok: true });
    expect(boot2.list()).toEqual([]);
    expect(filesIn()).toEqual([]);
    expect(boot2.status().counters.settled.answered).toBe(3);

    // Nothing is dispatched twice: the replay again, and a retry pass, send nothing.
    await runBootReplay(h.deps);
    await runRetryPass(h.deps);
    expect(h.sent).toHaveLength(1);
  });

  it("the catch-up text names each sender and time", () => {
    const at = Date.UTC(2026, 11, 11, 14, 11);
    const text = buildCatchupMessage({
      restartedAt: at,
      entries: [
        {
          v: 1,
          key: "longjob-1-x",
          sessionKey: SESSION,
          agentId: "main",
          acceptedAt: at,
          seq: 1,
          params: { message: "job done" },
          state: "started",
          attempts: 0,
          retries: 0,
          waitedMs: 0,
          failures: 0,
          bootId: "b",
        },
        {
          v: 1,
          key: "pending-7-yes",
          sessionKey: SESSION,
          agentId: "main",
          acceptedAt: at,
          seq: 2,
          params: { message: "chose yes" },
          state: "started",
          attempts: 0,
          retries: 0,
          waitedMs: 0,
          failures: 0,
          bootId: "b",
        },
      ],
    });
    expect(text).toContain("from a long job)\njob done");
    expect(text).toContain("2. (");
    expect(text).toContain("from the decisions panel)\nchose yes");
  });
});

describe("C (refused): a dispatch refused for capacity is kept and tried again", () => {
  it("waits, is retried when due, stays when refused again, settles when answered, never deleted before 24 h", async () => {
    const ledger = newLedger("boot-1");
    acceptVia(ledger, "wake-ticket-9", "ticket 9 needs a look");
    expect(ledger.refused("wake-ticket-9", "opus-sonnet")).toBe("kept");
    expect(ledger.get("wake-ticket-9")).toMatchObject({
      state: "waiting",
      lastError: "no-capacity",
    });

    const h = harness(ledger);
    let refuse = true;
    h.onDispatch = (req, l) => {
      l.accept({ key: req.key, sessionKey: req.sessionKey, agentId: "main", params: req.params });
      if (refuse) {
        l.refused(req.key, "opus-sonnet");
      }
    };
    // Not due yet (1 minute).
    mono += 59_000;
    await runRetryPass(h.deps);
    expect(h.sent).toHaveLength(0);
    mono += 1_000;
    await runRetryPass(h.deps);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ key: "wake-ticket-9", kind: "self", source: "retry" });
    expect(ledger.get("wake-ticket-9")).toMatchObject({ state: "waiting", retries: 1 });

    // Refused for almost 24 hours: never deleted (one 15-minute retry left before the total).
    let guard = 0;
    while (ledger.get("wake-ticket-9")!.waitedMs + 30 * 60_000 <= PROMPT_LEDGER_RETRY_TOTAL_MS) {
      mono += 15 * 60_000;
      await runRetryPass(h.deps);
      expect(ledger.get("wake-ticket-9")).toBeDefined();
      guard += 1;
      expect(guard).toBeLessThan(200);
    }
    expect(fs.existsSync(path.join(dir, promptLedgerFileName("wake-ticket-9")))).toBe(true);
    expect(ledger.get("wake-ticket-9")!.waitedMs).toBeGreaterThan(23 * 60 * 60_000);

    // Capacity returns: accepted, its run answers, settled.
    refuse = false;
    mono += 15 * 60_000;
    const sentBefore = h.sent.length;
    await runRetryPass(h.deps);
    expect(h.sent.length).toBe(sentBefore + 1);
    ledger.markStarted("wake-ticket-9", "wake-ticket-9");
    ledger.runEnded("wake-ticket-9", { ok: true });
    expect(ledger.get("wake-ticket-9")).toBeUndefined();
    expect(filesIn()).toEqual([]);
  });

  it("expires with a warning only after 24 hours of retry delays", async () => {
    const warns: string[] = [];
    const ledger = new PromptLedger({
      dir,
      bootId: "b",
      log: { info: () => {}, warn: (m) => warns.push(m) },
      now: () => wall,
      monoNow: () => mono,
    });
    acceptVia(ledger, "k-exp", "never served");
    ledger.refused("k-exp", "opus-sonnet");
    const h = harness(ledger);
    h.onDispatch = (req, l) => {
      l.accept({ key: req.key, sessionKey: req.sessionKey, agentId: "main", params: req.params });
      l.refused(req.key, "opus-sonnet");
    };
    const start = mono;
    while (ledger.get("k-exp")) {
      mono += 60_000;
      await runRetryPass(h.deps);
      expect(mono - start).toBeLessThan(PROMPT_LEDGER_RETRY_TOTAL_MS + 60 * 60_000);
    }
    expect(mono - start).toBeGreaterThanOrEqual(PROMPT_LEDGER_RETRY_TOTAL_MS);
    expect(
      warns.some((w) => w.includes("settled key=k-exp") && w.includes("outcome=expired")),
    ).toBe(true);
  });

  it("a waiting prompt the owner sent again by hand, and got answered, settles as duplicate", async () => {
    const ledger = newLedger("boot-1");
    acceptVia(ledger, "k-ref", "summarize the logs");
    ledger.refused("k-ref", "opus-sonnet");
    const h = harness(ledger);
    // The refused prompt's marker claimed no row; the next prompt row carries its key as superseded.
    h.transcript.set(SESSION, [
      user("summarize the logs", "k-old"),
      answer("an older answer to the same words"),
      answer("No subscription model in the opus-sonnet pair is available right now."),
      user("summarize the logs", "k-typed-again", { supersededIdempotencyKeys: ["k-ref"] }),
      answer("Here is the summary."),
    ]);
    mono += 60_000;
    await runRetryPass(h.deps);
    expect(h.sent).toEqual([]);
    expect(ledger.get("k-ref")).toBeUndefined();
    expect(ledger.status().counters.settled.duplicate).toBe(1);
  });

  it("the same words answered only BEFORE the refused prompt are not a duplicate", async () => {
    const ledger = newLedger("boot-1");
    acceptVia(ledger, "k-ref2", "continue");
    ledger.refused("k-ref2", "opus-sonnet");
    const h = harness(ledger);
    h.transcript.set(SESSION, [user("continue", "k-before"), answer("done")]);
    mono += 60_000;
    await runRetryPass(h.deps);
    expect(h.sent).toHaveLength(1);
  });
});

describe("D (hazard): a prompt whose run started, was resumed by recovery and completed", () => {
  it("is settled by the transcript and NOT dispatched again", async () => {
    const before = newLedger("boot-1");
    acceptVia(before, "key-ran", "deploy the docs");
    before.markStarted("key-ran", "key-ran");
    // Stop mid-turn. At the boot, recovery resumes it and the resume completes.
    const boot2 = newLedger("boot-2");
    let recoveryDone!: () => void;
    const ended = new Promise<void>((resolve) => {
      recoveryDone = resolve;
    });
    const h = harness(boot2, { recoveryEnded: ended });
    h.transcript.set(SESSION, [
      user("deploy the docs", "key-ran"),
      failed("Reply operation aborted for restart"),
      user("[System] The gateway restarted and interrupted your previous turn. Resume it"),
      answer("Docs deployed."),
    ]);
    const replay = runBootReplay(h.deps);
    recoveryDone();
    const result = await replay;
    expect(h.sent).toEqual([]);
    expect(result.settled).toBe(1);
    expect(boot2.get("key-ran")).toBeUndefined();
  });

  it("a frozen FIRST turn has no keyed row: the completed recovery resume settles it and what was steered into it", async () => {
    // Real path, restart proof 2026-12-11 16:39 (probe-A-1211): the frozen turn wrote no user row and no
    // key marker; recovery re-attached it under a new run id and the resumed turn answered both prompts.
    const before = newLedger("boot-1");
    acceptVia(before, "key-frozen", "run the four waits");
    before.markStarted("key-frozen", "key-frozen");
    acceptVia(before, "key-steer", "then two more");
    before.markSteered("key-steer");
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    h.deps.recoveryResumed = () => true;
    // Both stand in the file of the worker.
    h.deps.cameIn = () => [{ text: "then two more", read: true }];
    h.transcript.set(SESSION, [
      user("[System] The gateway restarted and interrupted your previous turn. Resume it"),
      answer("All six waits are done.", CLAUDE),
    ]);
    const result = await runBootReplay(h.deps);
    expect(h.sent).toEqual([]);
    expect(result.settled).toBe(2);
    expect(boot2.get("key-frozen")).toBeUndefined();
    expect(boot2.get("key-steer")).toBeUndefined();
  });

  it("a recovery resume that failed settles nothing: the frozen prompt is still paid", async () => {
    const before = newLedger("boot-1");
    acceptVia(before, "key-frozen", "run the four waits");
    before.markStarted("key-frozen", "key-frozen");
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    h.deps.recoveryResumed = () => true;
    h.transcript.set(SESSION, [
      user("[System] The gateway restarted and interrupted your previous turn. Resume it"),
      failed("LLM request timed out"),
    ]);
    await runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual(["key-frozen"]);
  });

  it("a prompt that never reached the worker is still dispatched after a completed resume", async () => {
    const before = newLedger("boot-1");
    acceptVia(before, "key-frozen", "run the four waits");
    before.markStarted("key-frozen", "key-frozen");
    acceptVia(before, "key-queued", "and afterwards this");
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    h.deps.recoveryResumed = () => true;
    h.transcript.set(SESSION, [
      user("[System] The gateway restarted and interrupted your previous turn. Resume it"),
      answer("The four waits are done."),
    ]);
    await runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual(["key-queued"]);
    expect(boot2.get("key-frozen")).toBeUndefined();
  });

  it("waits for a session with a run in flight, and pays nothing once that run answered it", async () => {
    const before = newLedger("boot-1");
    acceptVia(before, "key-busy", "write the tests");
    before.markStarted("key-busy", "key-busy");
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    const rows: unknown[] = [user("write the tests", "key-busy")];
    h.transcript.set(SESSION, rows);
    h.idle.set(SESSION, false);
    let polls = 0;
    h.deps.isIdle = () => {
      polls += 1;
      if (polls === 5) {
        rows.push(answer("tests written"));
      }
      return polls >= 5;
    };
    await runBootReplay(h.deps);
    expect(h.sent).toEqual([]);
    expect(boot2.get("key-busy")).toBeUndefined();
  });

  it("a session busy for 30 minutes is left waiting for the retry timer", async () => {
    const before = newLedger("boot-1");
    acceptVia(before, "key-long", "long one");
    // Started: a never-started owner prompt is handed over at once (s17 round 3, item 3).
    before.markStarted("key-long", "key-long");
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    h.idle.set(SESSION, false);
    const result = await runBootReplay(h.deps);
    expect(h.sent).toEqual([]);
    expect(result.left).toBe(1);
    expect(boot2.get("key-long")).toMatchObject({ state: "waiting", lastError: "session-busy" });
  });
});

describe("F (Fractal): a reflection cut by a restart is sent again as itself (2026-12-13)", () => {
  const FRACTAL = "agent:main:fractal:p-1";
  const KEY = "fractal-p-1";
  const brief = "Reflect on the turn. ⟦FRACTAL-DOCTRINE⟧ core and chapters";

  it("is stored, then re-sent with its own key and prompt, never quoted, and the resent row is written", async () => {
    const ledger = newLedger("boot-1");
    expect(
      ledger.accept({
        key: KEY,
        sessionKey: FRACTAL,
        agentId: "main",
        params: { message: brief, model: "claude-code/claude-opus-5-5" },
      }),
    ).toBe(true);
    ledger.markStarted(KEY, KEY);
    expect(filesIn()).toHaveLength(1);

    // Stop. The fractal session's transcript already holds the keyed prompt row (an owner prompt would be quoted).
    replyRunTesting.resetReplyRunRegistry();
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    h.transcript.set(FRACTAL, [user(brief, KEY)]);
    const noted: unknown[] = [];
    h.deps.noteFractal = async (row) => {
      noted.push(row);
    };
    await runBootReplay(h.deps);

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ kind: "self", key: KEY, sessionKey: FRACTAL });
    expect(h.sent[0].params.message).toBe(brief);
    expect(h.sent[0].params.model).toBe("claude-code/claude-opus-5-5");
    expect(noted).toEqual([
      { decision: "resent", sessionKey: FRACTAL, parentRunId: "p-1", why: "boot" },
    ]);
    boot2.runEnded(KEY, { ok: true });
    expect(boot2.list()).toEqual([]);
  });

  it("an owner prompt in the same state is still quoted (the Fractal rule does not leak)", async () => {
    const ledger = newLedger("boot-1");
    acceptVia(ledger, "key-o", "rename the module");
    ledger.markStarted("key-o", "key-o");
    replyRunTesting.resetReplyRunRegistry();
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    h.transcript.set(SESSION, [user("rename the module", "key-o")]);
    const noted: unknown[] = [];
    h.deps.noteFractal = async (row) => {
      noted.push(row);
    };
    h.onDispatch = () => {};
    await runBootReplay(h.deps);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].kind).toBe("catch-up");
    expect(noted).toEqual([]);
  });
});

describe("E (edges)", () => {
  it("an owner abort settles the run's prompt and what was steered into it", () => {
    const ledger = newLedger("b");
    acceptVia(ledger, "k-run", "a");
    ledger.markStarted("k-run", "k-run");
    createReplyOperation({
      sessionKey: SESSION,
      sessionId: "s",
      resetTriggered: false,
      promptKey: "k-run",
    });
    acceptVia(ledger, "k-steer", "b");
    ledger.markSteered("k-steer");
    acceptVia(ledger, "k-wait", "c");
    ledger.refused("k-wait", "p");
    ledger.ownerAbort({ sessionKey: SESSION, runKeys: ["k-run"] });
    expect(ledger.list().map((e) => e.key)).toEqual(["k-wait"]);
    // The run's own end afterwards (aborted) cannot bring them back.
    ledger.runEnded("k-run", { ok: false, error: "aborted" });
    expect(ledger.list().map((e) => e.key)).toEqual(["k-wait"]);
    expect(ledger.status().counters.settled["owner-abort"]).toBe(2);
  });

  // bug-log `stopped-prompt-sent-again`: what the shutdown leaves waiting ran again, seconds after a Stop.
  it("a shutdown abort does not settle; a Stop on the session settles what it left, too", () => {
    const ledger = newLedger("b");
    acceptVia(ledger, "k1", "a");
    const op = createReplyOperation({
      sessionKey: SESSION,
      sessionId: "s",
      resetTriggered: false,
      promptKey: "k1",
    });
    ledger.markStarted("k1", "k1");
    acceptVia(ledger, "k2", "b");
    ledger.markSteered("k2");
    op.abortForRestart();
    ledger.tick();
    expect(ledger.get("k2")?.state).toBe("waiting");
    ledger.runEnded("k1", { ok: false, error: "aborted" });
    expect(ledger.get("k1")?.state).toBe("waiting");

    acceptVia(ledger, "k3", "c");
    ledger.ownerAbort({ sessionKey: SESSION });
    expect(ledger.list()).toEqual([]);
  });

  it("a Stop on the session leaves what waits for a model, unless that is being sent again", () => {
    const ledger = newLedger("b");
    for (const key of ["k-cap", "k-busy", "k-local", "k-again"]) {
      acceptVia(ledger, key, "x");
      ledger.refused(key, key === "k-local" ? "local" : "opus-sonnet");
    }
    ledger.markWaiting("k-busy", "session-busy");
    ledger.noteRedispatch("k-again", "retry");
    ledger.ownerAbort({ sessionKey: SESSION });
    expect(ledger.list().map((e) => e.key)).toEqual(["k-cap", "k-busy", "k-local"]);
  });

  it.each([
    ["after a try that the provider refused", false, "waiting"],
    ["not when a restart has cut its turn", true, undefined],
  ])("a Stop leaves what the chat was told is kept, %s", (_when, cut, state) => {
    const ledger = newLedger("b");
    acceptVia(ledger, "k-cap", "x");
    ledger.refused("k-cap", "opus-sonnet");
    ledger.noteRedispatch("k-cap", "retry");
    acceptVia(ledger, "k-cap", "x");
    ledger.markStarted("k-cap", "k-cap");
    restarting = cut;
    ledger.runEnded("k-cap", { ok: false, error: "529 overloaded" });
    ledger.ownerAbort({ sessionKey: SESSION });
    expect(ledger.get("k-cap")?.state).toBe(state);
  });

  it("a backlogged entry is settled by the follow-up run that names its key", () => {
    const ledger = newLedger("b");
    acceptVia(ledger, "k-b", "later");
    ledger.markBacklogged("k-b");
    ledger.tick();
    const follow = createReplyOperation({
      sessionKey: SESSION,
      sessionId: "s",
      resetTriggered: false,
      promptKeys: ["k-other", "k-b"],
    });
    ledger.tick();
    expect(ledger.get("k-b")?.state).toBe("backlogged");
    follow.complete();
    ledger.tick();
    expect(ledger.get("k-b")).toBeUndefined();
  });

  // 2026-12-24 (land/bridge-1224 review, item 3): bridge's noteTurn makes a backlogged prompt `started` when its follow-up
  // run begins, so its end comes through tick(). develop's rule (followupOperationEnded) holds there too: a failed run
  // whose item the follow-up queue keeps is tried again by that queue alone.
  const followupLedger = (queued: boolean) =>
    new PromptLedger({
      dir,
      bootId: "b",
      log: silent,
      now: () => wall,
      monoNow: () => mono,
      getOperation: (sessionKey) => replyRunRegistry.get(sessionKey),
      uptimeMs: () => uptime,
      restartInProgress: () => restarting,
      isQueued: (key) => queued && key === "k-fu",
    });
  const failFollowupRun = (ledger: PromptLedger) => {
    acceptVia(ledger, "k-fu", "later");
    ledger.markBacklogged("k-fu");
    const run = createReplyOperation({
      sessionKey: SESSION,
      sessionId: "s",
      resetTriggered: false,
      promptKeys: ["k-fu"],
    });
    ledger.noteTurn("run-1", ["k-fu"]);
    expect(ledger.get("k-fu")?.state).toBe("started");
    run.fail("run_failed", new Error("boom"));
    ledger.tick();
  };

  it("a follow-up run that fails while its queue still holds the prompt leaves the retry to that queue", () => {
    const ledger = followupLedger(true);
    failFollowupRun(ledger);
    expect(ledger.get("k-fu")?.state).toBe("backlogged");
    mono += PROMPT_LEDGER_RETRY_TOTAL_MS;
    expect(ledger.takeDueRetries()).toEqual([]);
    // The drain runs it again, and that run settles it.
    const again = createReplyOperation({
      sessionKey: SESSION,
      sessionId: "s",
      resetTriggered: false,
      promptKeys: ["k-fu"],
    });
    ledger.noteTurn("run-2", ["k-fu"]);
    expect(ledger.get("k-fu")?.state).toBe("started");
    again.complete();
    ledger.tick();
    expect(ledger.get("k-fu")).toBeUndefined();
  });

  it("a follow-up run that fails with nothing left in its queue is retried by the ledger", () => {
    const ledger = followupLedger(false);
    failFollowupRun(ledger);
    expect(ledger.get("k-fu")?.state).toBe("waiting");
  });

  it("a steered prompt that its follow-up queue took over is left to that queue when its host turn fails", () => {
    const ledger = followupLedger(true);
    acceptVia(ledger, "k-fu", "now");
    const host = createReplyOperation({
      sessionKey: SESSION,
      sessionId: "s",
      resetTriggered: false,
      promptKeys: ["k-host"],
    });
    // The steer was lost and the prompt went into the follow-up queue (agent-runner.ts onDeliveryLost).
    ledger.markSteered("k-fu", host);
    host.fail("run_failed", new Error("boom"));
    ledger.tick();
    expect(ledger.get("k-fu")?.state).toBe("backlogged");
    mono += PROMPT_LEDGER_RETRY_TOTAL_MS;
    expect(ledger.takeDueRetries()).toEqual([]);
  });

  it("dispatchAgent:false, temp, sub-agent, cron sessions and pending-allow keys are never stored", () => {
    const ledger = newLedger("b");
    const store = (sessionKey: string, key: string, entry?: Record<string, unknown>) =>
      ledger.accept({
        key,
        sessionKey,
        agentId: "main",
        params: { message: "x" },
        sessionEntry: entry,
      });
    expect(store("agent:main:temp:jev-explain", "k1")).toBe(false);
    expect(store("agent:main:subagent:abc", "k2")).toBe(false);
    expect(store("agent:main:cron:nightly", "k3")).toBe(false);
    expect(store(SESSION, "pending-allow-17")).toBe(false);
    expect(store(SESSION, "k6", { spawnDepth: 1 })).toBe(false);
    expect(store(SESSION, "k7", { subagentRole: "worker" })).toBe(false);
    expect(store(SESSION, "ledger-catchup-b-123")).toBe(false);
    expect(filesIn()).toEqual([]);
    // dispatchAgent:false returns before the hook (chat.ts); the wiring test proves it.
    expect(store(SESSION, "pending-7-yes")).toBe(true);
  });

  it("a corrupt entry is renamed *.bad and the others still replay", async () => {
    const before = newLedger("boot-1");
    acceptVia(before, "k-good", "still owed");
    fs.writeFileSync(path.join(dir, "deadbeef.json"), "{not json");
    fs.writeFileSync(path.join(dir, "cafe.json"), JSON.stringify({ v: 1, key: "x" }));
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    await runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual(["k-good"]);
    expect(filesIn()).toEqual(expect.arrayContaining(["deadbeef.json.bad", "cafe.json.bad"]));
    expect(boot2.status().counters.badFiles).toBe(2);
  });

  it("entries written by a boot whose clock ran in the future are still replayed, in seq order", async () => {
    wall = Date.UTC(2027, 5, 1);
    const before = newLedger("boot-1");
    acceptVia(before, "k-first", "first");
    acceptVia(before, "k-second", "second");
    // The next boot's clock is months behind (no RTC battery).
    wall = Date.UTC(2026, 11, 11, 7, 0);
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    await runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual(["k-first", "k-second"]);
  });

  it("params over 16 MB are stored without their attachments", () => {
    const ledger = newLedger("b");
    const big = "x".repeat(17 * 1024 * 1024);
    ledger.accept({
      key: "k-big",
      sessionKey: SESSION,
      agentId: "main",
      params: { message: "see image", attachments: [{ type: "image", content: big }] },
    });
    const onDisk = JSON.parse(
      fs.readFileSync(path.join(dir, promptLedgerFileName("k-big")), "utf8"),
    ) as { params: PromptLedgerParams; attachmentsDropped?: boolean };
    expect(onDisk.attachmentsDropped).toBe(true);
    expect(onDisk.params).toEqual({ message: "see image" });
  });

  it("a started prompt with attachments is dispatched as itself, not quoted", async () => {
    const before = newLedger("boot-1");
    acceptVia(before, "k-att", "look at this", { attachments: [{ type: "image", content: "AA" }] });
    acceptVia(before, "k-txt", "and this");
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    h.transcript.set(SESSION, [user("look at this", "k-att"), user("and this", "k-txt")]);
    await runBootReplay(h.deps);
    expect(
      h.sent.map((r) => [r.kind, r.key.startsWith("ledger-catchup-") ? "catchup" : r.key]),
    ).toEqual([
      ["catch-up", "catchup"],
      ["self", "k-att"],
    ]);
  });
});

describe("review 2026-12-11: what the ledger does NOT retry, and what it says once", () => {
  it("a fresh prompt whose turn fails long after the boot, with no restart near, is settled failed", () => {
    const ledger = newLedger("b");
    uptime = PROMPT_LEDGER_BOOT_WINDOW_MS + 1;
    acceptVia(ledger, "k-plain", "summarize this 900-page file");
    ledger.markStarted("k-plain", "k-plain");
    ledger.runEnded("k-plain", { ok: false, error: "context overflow" });
    expect(ledger.get("k-plain")).toBeUndefined();
    expect(filesIn()).toEqual([]);
    expect(ledger.status().counters.settled.failed).toBe(1);
    expect(ledger.takeDueRetries()).toEqual([]);
  });

  it("the same failure while the gateway drains for a restart is kept, and the next boot pays it", async () => {
    const before = newLedger("boot-1");
    uptime = PROMPT_LEDGER_BOOT_WINDOW_MS + 1;
    acceptVia(before, "k-drain", "finish the report");
    before.markStarted("k-drain", "k-drain");
    restarting = true;
    before.runEnded("k-drain", { ok: false, error: "FailoverError: LLM request timed out." });
    expect(before.get("k-drain")).toMatchObject({ state: "waiting", failures: 1 });

    restarting = false;
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    h.transcript.set(SESSION, [
      user("finish the report", "k-drain"),
      failed("LLM request timed out"),
    ]);
    await runBootReplay(h.deps);
    expect(h.sent.map((r) => r.kind)).toEqual(["catch-up"]);
    expect(h.sent[0].params.message.startsWith("[System] The gateway restarted at ")).toBe(true);
  });

  it("a prompt a restart touched is retried for failures a bounded number of times, then settled failed", () => {
    const ledger = newLedger("b");
    acceptVia(ledger, "k-loop", "always fails");
    for (let i = 1; i <= PROMPT_LEDGER_FAILED_RETRY_MAX; i += 1) {
      ledger.runEnded("k-loop", { ok: false, error: "boom" });
      expect(ledger.get("k-loop")).toMatchObject({ state: "waiting", failures: i });
    }
    ledger.runEnded("k-loop", { ok: false, error: "boom" });
    expect(ledger.get("k-loop")).toBeUndefined();
    expect(ledger.status().counters.settled.failed).toBe(1);
  });

  it("keeps a prompt whose local model's computer went away, with no restart near it", () => {
    const ledger = newLedger("b");
    uptime = PROMPT_LEDGER_BOOT_WINDOW_MS + 1;
    acceptVia(ledger, "k-spark", "stuck sweep");
    const error = `No reply: ${LOCAL_MODEL_HOST_DOWN_COPY}. This prompt is tried again`;
    for (let i = 0; i <= PROMPT_LEDGER_FAILED_RETRY_MAX + 3; i += 1) {
      ledger.runEnded("k-spark", { ok: false, error });
      expect(ledger.get("k-spark")).toMatchObject({ state: "waiting", failures: 0 });
    }
  });

  it("keeps a failed local turn through another offline notice until the catch-up answers", async () => {
    const ledger = newLedger("boot");
    const h = harness(ledger);
    const key = "k-mid-turn";
    acceptVia(ledger, key, "check progress");
    ledger.runEnded(key, { ok: false, error: LOCAL_MODEL_HOST_DOWN_COPY });
    h.transcript.set(SESSION, [
      user("check progress", key),
      failed(LOCAL_MODEL_HOST_DOWN_COPY),
      { ...answer(LOCAL_MODEL_KEPT_NOTICE), model: "gateway-injected", provider: "openclaw" },
    ]);
    h.onDispatch = (req, l) => {
      l.refused(req.key, "local");
    };
    mono += PROMPT_LEDGER_LOCAL_HOST_RETRY_MS;
    await runRetryPass(h.deps);
    expect(h.sent.map((req) => req.kind)).toEqual(["catch-up"]);
    expect(ledger.get(key)?.state).toBe("waiting");
    h.onDispatch = (req, l) => l.runEnded(req.key, { ok: true });
    mono += PROMPT_LEDGER_LOCAL_HOST_RETRY_MS;
    await runRetryPass(h.deps);
    expect(h.sent).toHaveLength(2);
    expect(ledger.get(key)).toBeUndefined();
    expect(ledger.status().counters.settled.answered).toBe(1);
  });

  it("asks a missing local host at least every two minutes, for a week (2026-12-21)", () => {
    const ledger = newLedger("b");
    uptime = PROMPT_LEDGER_BOOT_WINDOW_MS + 1;
    acceptVia(ledger, "k-off", "stuck sweep");
    expect(ledger.refused("k-off", "local")).toBe("kept");
    const stepMs = PROMPT_LEDGER_LOCAL_HOST_RETRY_MS;
    let tries = 0;
    // Two days off: twice what any other waiting prompt gets.
    for (let waited = 0; waited < 2 * PROMPT_LEDGER_RETRY_TOTAL_MS; waited += stepMs) {
      mono += stepMs;
      const due = ledger.takeDueRetries();
      expect(due.map((e) => e.key)).toEqual(["k-off"]);
      expect(ledger.refused("k-off", "local")).toBe("kept-again");
      tries += 1;
    }
    expect(tries).toBe(1440);
    expect(ledger.get("k-off")).toMatchObject({ state: "waiting", failures: 0 });
    for (let i = 0; i < 6 * 720 && ledger.get("k-off"); i += 1) {
      mono += stepMs;
      if (ledger.takeDueRetries().length) {
        ledger.refused("k-off", "local");
      }
    }
    expect(ledger.get("k-off")).toBeUndefined();
    expect(ledger.status().counters.settled.expired).toBe(1);
  });

  it("capacity refusals are not counted as failures and are never settled failed", () => {
    const ledger = newLedger("b");
    uptime = PROMPT_LEDGER_BOOT_WINDOW_MS + 1;
    acceptVia(ledger, "k-cap", "wake");
    for (let i = 0; i < PROMPT_LEDGER_FAILED_RETRY_MAX + 3; i += 1) {
      expect(ledger.refused("k-cap", "opus-sonnet")).toBe(i === 0 ? "kept" : "kept-again");
    }
    expect(ledger.get("k-cap")).toMatchObject({ state: "waiting", failures: 0 });
  });

  it("a refusal after a failure is told again; a key the ledger does not hold is not kept", () => {
    const ledger = newLedger("b");
    acceptVia(ledger, "k-mix", "x");
    expect(ledger.refused("k-mix", "p")).toBe("kept");
    ledger.runEnded("k-mix", { ok: false, error: "boom" });
    expect(ledger.refused("k-mix", "p")).toBe("kept");
    expect(ledger.refused("k-mix", "p")).toBe("kept-again");
    expect(ledger.refused("not-held", "p")).toBe(false);
  });

  it("a session a human deleted or reset owes nothing, except the run the cleanup leaves alone", () => {
    const ledger = newLedger("b");
    acceptVia(ledger, "k-old-1", "old work");
    ledger.markStarted("k-old-1", "k-old-1");
    acceptVia(ledger, "k-old-2", "a wake that waits");
    ledger.refused("k-old-2", "p");
    acceptVia(ledger, "k-new", "/new and start this");
    expect(
      ledger.accept({
        key: "k-other",
        sessionKey: "agent:main:tinker:other",
        agentId: "main",
        params: { message: "another chat" },
      }),
    ).toBe(true);
    ledger.sessionEnded([SESSION], new Set(["k-new"]));
    expect(ledger.list().map((e) => e.key)).toEqual(["k-new", "k-other"]);
    expect(ledger.status().counters.settled["session-reset"]).toBe(2);
    // The aborted run's own end afterwards cannot bring it back.
    ledger.runEnded("k-old-1", { ok: false, error: "aborted" });
    expect(ledger.get("k-old-1")).toBeUndefined();
  });

  it("a retry's catch-up does not claim a restart", () => {
    const ledger = newLedger("b");
    acceptVia(ledger, "k-r", "do the thing");
    const text = buildCatchupMessage({
      restartedAt: wall,
      entries: [ledger.get("k-r")!],
      source: "retry",
    });
    expect(text.startsWith("[System] These prompts were accepted and got no answer")).toBe(true);
    expect(text).not.toContain("restarted");
    expect(text).toContain("do the thing");
  });
});

describe("E: a run started by the agent call reports to the ledger (2026-12-20)", () => {
  afterEach(() => {
    resetAgentEventsForTest();
  });

  it("a prompt steered into an agent run is settled when that run answers", () => {
    const ledger = newLedger("boot-1");
    acceptVia(ledger, "key-steer", "and check the second disk too");
    ledger.markSteered("key-steer", undefined, "agent-run-A");
    expect(ledger.get("key-steer")).toMatchObject({ state: "steered", hostKey: "agent-run-A" });
    ledger.runEnded("agent-run-A", { ok: true });
    expect(ledger.get("key-steer")).toBeUndefined();
  });

  it("names the agent run of the same session as the host, and no other run", () => {
    const controllers = new Map<string, { sessionKey: string; kind?: "chat-send" | "agent" }>([
      ["chat-run", { sessionKey: SESSION, kind: "chat-send" }],
      ["other-session-agent", { sessionKey: "agent:main:tinker:other", kind: "agent" }],
      ["agent-run-A", { sessionKey: SESSION, kind: "agent" }],
    ]);
    expect(agentHostRunId(controllers, [SESSION])).toBe("agent-run-A");
    expect(agentHostRunId(controllers, ["agent:main:tinker:none"])).toBeUndefined();
  });

  it("an agent run answered only with no abort, no error and no error payload", () => {
    expect(agentRunAnswered({ payloads: [{ text: "ok" }], meta: { durationMs: 1 } })).toBe(true);
    expect(agentRunAnswered({ payloads: [], meta: {} })).toBe(true);
    expect(agentRunAnswered({ payloads: [{ text: "failed", isError: true }], meta: {} })).toBe(
      false,
    );
    expect(agentRunAnswered({ payloads: [], meta: { aborted: true } })).toBe(false);
    expect(agentRunAnswered({ payloads: [], meta: { error: { kind: "x", message: "y" } } })).toBe(
      false,
    );
    expect(agentRunAnswered(undefined)).toBe(false);
  });

  it("nor when the stop of the gateway has cut it, which only its text or its last message says", () => {
    const card = buildErrorEnvelope({ raw: "claude subprocess exited (signal=SIGTERM)" });
    const withCard = { payloads: [{ text: `One, two __ERR_ENV__:${JSON.stringify(card)}` }] };
    const inWords = {
      payloads: [{ text: `One, two\n\n${plainErrorText(card)}` }],
      meta: { finalOutcome: outcomeFromEnvelope(card) },
    };
    expect([withCard, inWords].map(agentRunAnswered)).toEqual([true, true]);
    markGatewayShuttingDown();
    try {
      expect([withCard, inWords].map(agentRunAnswered)).toEqual([false, false]);
      expect(agentRunAnswered({ payloads: [{ text: "One, two, three." }], meta: {} })).toBe(true);
    } finally {
      clearGatewayShutdownState();
    }
  });

  it("a resumed turn carries the frozen prompt and what was steered into it, also after the replay parked it", () => {
    // Real path 2026-12-20 09:35-10:29: recovery's run took over a frozen turn, the replay's idle wait
    // ran out and parked the prompt, and the retry sent it again 6 s after the resumed turn answered.
    const before = newLedger("boot-1");
    acceptVia(before, "key-frozen", "check the disk");
    before.markStarted("key-frozen", "key-frozen");
    acceptVia(before, "key-steer", "and the second one");
    before.markSteered("key-steer", undefined, "key-frozen");
    const boot2 = newLedger("boot-2");
    expect(boot2.noteResumed("run-resume", "key-frozen")).toBe(2);
    expect(boot2.get("key-frozen")).toMatchObject({ state: "started", runId: "run-resume" });
    expect(boot2.get("key-steer")).toMatchObject({ state: "steered", hostKey: "run-resume" });
    boot2.deferToRetry("key-frozen", "session-busy");
    expect(boot2.get("key-frozen")?.state).toBe("waiting");
    boot2.runEnded("run-resume", { ok: true });
    expect(boot2.get("key-frozen")).toBeUndefined();
    expect(boot2.get("key-steer")).toBeUndefined();
  });

  it("a resumed turn carries them, too, when the stop had ended the frozen one", () => {
    const before = newLedger("boot-1");
    acceptVia(before, "key-frozen", "check the disk");
    before.markStarted("key-frozen", "key-frozen");
    acceptVia(before, "key-steer", "and the second one");
    before.markSteered("key-steer", undefined, "key-frozen");
    restarting = true;
    before.runEnded("key-frozen", { ok: false, error: "aborted" });
    restarting = false;
    const boot2 = newLedger("boot-2");
    expect(boot2.noteResumed("run-resume", "key-frozen")).toBe(2);
    boot2.runEnded("run-resume", { ok: true });
    expect(boot2.list()).toEqual([]);
  });

  it("after a second restart the next resume finds them again on disk", () => {
    const before = newLedger("boot-1");
    acceptVia(before, "key-frozen", "check the disk");
    before.markStarted("key-frozen", "key-frozen");
    acceptVia(before, "key-steer", "and the second one");
    before.markSteered("key-steer", undefined, "key-frozen");
    newLedger("boot-2").noteResumed("run-resume-1", "key-frozen");
    const boot3 = newLedger("boot-3");
    expect(boot3.noteResumed("run-resume-2", "run-resume-1")).toBe(2);
    boot3.runEnded("run-resume-2", { ok: true });
    expect(boot3.list()).toEqual([]);
  });

  it("the owner's Stop on the resumed run settles the prompt it carries", () => {
    const before = newLedger("boot-1");
    acceptVia(before, "key-frozen", "check the disk");
    before.markStarted("key-frozen", "key-frozen");
    const boot2 = newLedger("boot-2");
    boot2.noteResumed("run-resume", "key-frozen");
    boot2.ownerAbort({ sessionKey: SESSION, runKeys: ["run-resume"] });
    expect(boot2.get("key-frozen")).toBeUndefined();
  });

  it("another run's end settles nothing", () => {
    const ledger = newLedger("boot-1");
    acceptVia(ledger, "key-own", "my prompt");
    ledger.markStarted("key-own", "key-own");
    ledger.runEnded("agent-run-other", { ok: true });
    expect(ledger.get("key-own")).toMatchObject({ state: "started", runId: "key-own" });
  });

  it("the resumed run's start event reaches the ledger through the agent event bus", () => {
    const ledger = newLedger("boot-2");
    acceptVia(ledger, "key-frozen", "check the disk");
    ledger.markStarted("key-frozen", "key-frozen");
    const stop = watchResumedTurns(() => ledger);
    try {
      emitAgentEvent({ runId: "run-other", stream: "lifecycle", data: { phase: "start" } });
      emitAgentEvent({
        runId: "run-resume",
        stream: "lifecycle",
        data: { phase: "start", resumesRunId: "key-frozen" },
      });
    } finally {
      stop();
    }
    expect(ledger.get("key-frozen")).toMatchObject({ state: "started", runId: "run-resume" });
  });
});

describe("G: a turn that ended silent after its tools (2026-12-24)", () => {
  const OTHER = "agent:main:tinker:other";
  let ledger: PromptLedger;
  let lines: string[];
  let stop: () => void;

  beforeEach(() => {
    lines = [];
    ledger = newLedger("boot-1", { info: (line) => lines.push(line), warn: () => {} });
    stop = watchSilentEnds(() => ledger);
  });
  afterEach(() => {
    stop();
    resetAgentEventsForTest();
  });

  const runStarts = (runId: string, sessionKey: string | undefined = SESSION) =>
    emitAgentEvent({ runId, sessionKey, stream: "lifecycle", data: { phase: "start" } });
  /** The bridge's event at the end of a turn's text (its final-text-event.ts); `tools`: it ended silent after them. */
  const textEnds = (runId: string, tools?: number, sessionKey: string | null = SESSION) =>
    emitAgentEvent({
      runId,
      ...(sessionKey ? { sessionKey } : {}),
      stream: "lifecycle",
      data: {
        phase: "final-text",
        textLen: 36,
        tail: "Reading the log first.\n\nNO_REPLY",
        ...(tools === undefined ? {} : { silentAfterTools: true, tools }),
      },
    });
  const settled = () => ledger.status().counters.settled;

  it("settles its prompt, and what was steered into it, as silent; no later boot sends them again", async () => {
    acceptVia(ledger, "ticket-1", "read the log and report");
    ledger.markStarted("ticket-1", "ticket-1");
    acceptVia(ledger, "k-steer", "the second log too");
    ledger.markSteered("k-steer", undefined, "ticket-1");
    runStarts("ticket-1");
    textEnds("ticket-1", 5);
    ledger.runEnded("ticket-1", { ok: true });

    expect(settled()).toMatchObject({ silent: 2, answered: 0 });
    expect(lines.filter((l) => l.includes(" settled key=ticket-1 "))).toEqual([
      `[prompt-ledger] settled key=ticket-1 session=${SESSION} outcome=silent (its turn ended silent after its tools: no result in its text)`,
    ]);
    expect(filesIn()).toEqual([]);
    const boot2 = newLedger("boot-2");
    const h = harness(boot2);
    h.transcript.set(SESSION, [user("read the log and report", "ticket-1")]);
    await runBootReplay(h.deps);
    expect(h.sent).toEqual([]);
  });

  it("settles a turn that spoke after its tools as answered, also when an earlier try of the run ended silent", () => {
    acceptVia(ledger, "k-spoke", "a");
    textEnds("k-spoke");
    ledger.runEnded("k-spoke", { ok: true });
    acceptVia(ledger, "k-retried", "b");
    textEnds("k-retried", 2);
    textEnds("k-retried");
    ledger.runEnded("k-retried", { ok: true });
    expect(settled()).toMatchObject({ silent: 0, answered: 2 });
    expect(ledger.status().silentEnds).toEqual([]);
  });

  it("settles a queued prompt as silent through its reply operation: its run has an id no entry names", () => {
    const queuedTurn = (key: string, tools?: number) => {
      acceptVia(ledger, key, "later");
      ledger.markBacklogged(key);
      const op = createReplyOperation({
        sessionKey: SESSION,
        sessionId: "s",
        resetTriggered: false,
        promptKeys: [key],
      });
      runStarts(`run-of-${key}`);
      textEnds(`run-of-${key}`, tools);
      ledger.tick();
      op.complete();
      ledger.tick();
    };
    queuedTurn("k-quiet", 3);
    expect(settled()).toMatchObject({ silent: 1, answered: 0 });
    queuedTurn("k-spoke");
    expect(settled()).toMatchObject({ silent: 1, answered: 1 });
  });

  it("lists the chat until its next turn starts, which does not change what the last one settles as", () => {
    acceptVia(ledger, "run-a", "a");
    textEnds("run-x", 1, OTHER);
    wall += 1_000;
    textEnds("run-a", 5);
    expect(ledger.status().silentEnds).toEqual([
      { sessionKey: OTHER, runId: "run-x", tools: 1, at: wall - 1_000 },
      { sessionKey: SESSION, runId: "run-a", tools: 5, at: wall },
    ]);
    runStarts("run-b");
    expect(ledger.status().silentEnds.map((e) => e.sessionKey)).toEqual([OTHER]);
    ledger.runEnded("run-a", { ok: true });
    expect(settled()).toMatchObject({ silent: 1, answered: 0 });
    // A chat a human reset has no last turn.
    ledger.sessionEnded([OTHER]);
    expect(ledger.status().silentEnds).toEqual([]);
  });

  it("still settles by run id when the event names no chat", () => {
    acceptVia(ledger, "k-1", "a");
    textEnds("k-1", 4, null);
    expect(ledger.status().silentEnds).toEqual([]);
    ledger.runEnded("k-1", { ok: true });
    expect(settled()).toMatchObject({ silent: 1, answered: 0 });
  });

  it("a silent turn that then failed is not settled as silent", () => {
    uptime = PROMPT_LEDGER_BOOT_WINDOW_MS + 1;
    acceptVia(ledger, "k-1", "a");
    textEnds("k-1", 4);
    ledger.runEnded("k-1", { ok: false, error: "context overflow" });
    expect(settled()).toMatchObject({ silent: 0, failed: 1 });
  });

  it("keeps the 200 newest silent ends", () => {
    for (let i = 0; i < 230; i += 1) {
      textEnds(`run-${i}`, 1, `agent:main:cron:job-${i}`);
    }
    const ends = ledger.status().silentEnds;
    expect(ends).toHaveLength(200);
    expect([ends[0]?.runId, ends.at(-1)?.runId]).toEqual(["run-30", "run-229"]);
  });
});

// Recovery's run goes on with these. Its answer settles them (bug-log `queued-prompt-answered-twice`), and so does a Stop that names
// it (`stopped-prompt-sent-again`). What waits behind them stays.
describe("the prompts whose turn a restart has cut", () => {
  afterEach(() => resetAgentEventsForTest());

  const keysOf = (ledger: PromptLedger) => ledger.list().map((e) => e.key);

  /** Two prompts have waited in the queue, and one turn answers both. A third one waits behind it. */
  function queuedTurn() {
    const ledger = newLedger("boot-1");
    for (const key of ["key-first", "key-second", "key-behind"]) {
      acceptVia(ledger, key, "x");
      ledger.markBacklogged(key);
    }
    const promptKeys = ["key-first", "key-second"];
    const operation = createReplyOperation({
      sessionKey: SESSION,
      sessionId: "s",
      resetTriggered: false,
      promptKeys,
    });
    const starts = (runId: string, answers?: string[]) => {
      const off = watchResumedTurns(() => ledger);
      registerAgentRunContext(runId, { sessionKey: SESSION, promptKeys: answers });
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start" } });
      off();
    };
    return {
      ledger,
      operation,
      /** Their turn, as the follow-up runner starts it. */
      begins: (runId: string) => starts(runId, promptKeys),
      /** A run that is before theirs in the chat's lane: another agent has written into the chat. */
      anotherBegins: (runId: string) => starts(runId),
    };
  }

  it("are also those that had waited in the queue, once their turn has begun", () => {
    const { begins } = queuedTurn();
    expect(newLedger("boot-2").cutPrompts(SESSION)).toEqual([]);
    begins("run-queued");
    expect(newLedger("boot-2").cutPrompts(SESSION)).toEqual(["key-first", "key-second"]);
  });

  it("are not those that wait behind another run of the chat, though their own turn is made ready", async () => {
    const { ledger, anotherBegins } = queuedTurn();
    anotherBegins("run-of-an-agent-call");
    const h = harness(newLedger("boot-2"));
    h.deps.recoveryResumed = () => true;
    h.transcript.set(SESSION, [
      user("[System] Resume it"),
      answer("The other agent has its answer."),
    ]);
    await runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual(["key-first", "key-second", "key-behind"]);

    ledger.runEnded("run-of-an-agent-call", { ok: true });
    ledger.ownerAbort({ sessionKey: SESSION, runKeys: ["run-of-an-agent-call"] });
    expect(keysOf(ledger)).toEqual(["key-first", "key-second", "key-behind"]);
  });

  it("are settled by the run that takes their frozen turn", () => {
    queuedTurn().begins("run-queued");
    const next = newLedger("boot-2");
    next.noteResumed("run-resume", "run-queued");
    next.runEnded("run-resume", { ok: true });
    expect(keysOf(next)).toEqual(["key-behind"]);
  });

  it.each(["answer", "Stop"])(
    "are settled together with what was steered into their turn, by the %s of the run that takes it",
    (end) => {
      const { ledger, begins } = queuedTurn();
      begins("run-queued");
      acceptVia(ledger, "key-steer", "x");
      ledger.markSteered("key-steer");
      expect(ledger.get("key-steer")).toMatchObject({ hostKey: "key-first" });
      const next = newLedger("boot-2");
      const off = watchResumedTurns(() => next);
      const tell = (data: Record<string, unknown>) =>
        emitAgentEvent({ runId: "key-next", stream: "lifecycle", data });
      tell({ phase: "start", resumesRunId: "run-queued" });
      if (end === "answer") {
        tell({ phase: "end", answered: true });
      } else {
        next.ownerAbort({ sessionKey: SESSION, runKeys: ["key-next"] });
      }
      off();
      expect(keysOf(next)).toEqual(["key-behind"]);
    },
  );

  it("are settled by the run that recovery told to go on, and only the one behind them is sent", async () => {
    queuedTurn().begins("run-queued");
    const h = harness(newLedger("boot-2"));
    h.deps.recoveryResumed = () => true;
    h.transcript.set(SESSION, [user("[System] Resume it"), answer("Both are done.")]);
    await runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual(["key-behind"]);
  });

  // bug-log `typed-in-prompt-lost-at-restart`: the run that went on had never read it.
  describe("a prompt that was typed into a turn stays open until it is known to be read", () => {
    const done = () => answer("The waits are done.", { ...CLAUDE, timestamp: wall });
    const beside = (model: string) => answer("Model set to opus.", { provider: "openclaw", model });
    const time = "[Wed 2026-12-23 12:26 GMT+1] ";
    const named = { supersededIdempotencyKeys: ["key-typed"] };
    type Case = {
      typed?: string;
      /** What its turn was given for it. Null: an older gateway did not note that. */
      steeredAs?: string | null;
      /** The ledger has sent it again: before it went into the turn, or since then in a catch-up. */
      again?: "typed" | "quoted";
      /** The end of its turn came before the stop. */
      waiting?: true;
      /** What claude's file tells. */
      cameIn?: CameIn[];
      /** The chat behind the prompt that began the turn. */
      rows?: () => unknown[];
    };
    const read = (text: string): CameIn[] => [{ text, read: true }];
    const waits: CameIn[] = [{ text: `${time}then two more`, read: false }];
    const row = (text: string, key: string, more = {}) => [user(text, key, more), done()];
    const own = () => row(`${time}then two more`, "key-typed");
    const both = `${time}then two more\n\n${time}and rest`;

    it.each<[string, Case, string[]]>([
      ["nothing has come to claude", { cameIn: [] }, ["self"]],
      ["the end of its turn came before the stop", { cameIn: [], waiting: true }, ["self"]],
      ["it was sent again and typed into that turn", { cameIn: [], again: "typed" }, ["self"]],
      ["it waited in claude", { cameIn: waits }, ["self"]],
      ["it waited in claude, and stands in the chat", { cameIn: waits, rows: own }, ["catch-up"]],
      [
        "so it is, and a message has gone out behind the answer",
        { cameIn: waits, rows: () => [...own(), beside("delivery-mirror")] },
        ["catch-up"],
      ],
      [
        "its words are a part of a later prompt",
        { typed: "go on", cameIn: read(`${time}please go on with part two`) },
        ["self"],
      ],
      [
        "its words stand in a note of claude's own",
        { typed: "go on", cameIn: read("<task-notification>\n<summary>go on</summary>") },
        ["self"],
      ],
      ["claude had read it", { cameIn: read(`${time}then two more`) }, []],
      [
        "claude had read it, and a command was typed behind the answer",
        { cameIn: read(`${time}then two more`), rows: () => [done(), beside("gateway-injected")] },
        [],
      ],
      ["claude had read it together with another one", { cameIn: read(both) }, []],
      [
        "claude had read it in the words that the gateway made of it",
        {
          typed: "/think high [System] What is this?",
          steeredAs: `${time}(System) What is this?`,
          cameIn: read(`${time}(System) What is this?`),
        },
        [],
      ],
      [
        "claude had read it, a picture without words",
        {
          typed: "",
          steeredAs: "[media attached: a.png]\n[User sent media without caption]",
          cameIn: read("[media attached: a.png]\n[User sent media without caption]"),
        },
        [],
      ],
      [
        "claude had read it in the message of an earlier restart that quotes it",
        {
          again: "quoted",
          cameIn: read(`${time}(System) Answer each one now.\n\n1. (12:26)\nthen two more`),
          rows: own,
        },
        [],
      ],
      [
        "claude had read it, and an older gateway did not note its words",
        { steeredAs: null, cameIn: read(`${time}then two more`) },
        [],
      ],
      [
        "an older gateway did not note the words of a picture that has none",
        { typed: "", steeredAs: null, cameIn: read(`${time}go on`) },
        ["self"],
      ],
      ["nobody can tell, and the chat has no row of it", {}, ["self"]],
      ["the chat has its row", { rows: own }, []],
      [
        "the chat has its row, which hides a password",
        {
          typed: "log in with --password hunter2",
          rows: () => row(`${time}log in with --password ***`, "key-typed"),
        },
        [],
      ],
      ["it shares the row of a later one", { rows: () => row(both, "key-later", named) }, []],
      [
        "it shares that row, which names only the later one",
        { rows: () => row(both, "key-later", { timestamp: wall }) },
        [],
      ],
      [
        "a later one has its words",
        {
          typed: "go on",
          rows: () => row(`${time}please go on with part two`, "key-later", named),
        },
        ["self"],
      ],
    ])(
      "%s",
      async (_what, { typed = "then two more", again, waiting, cameIn, rows, ...c }, sent) => {
        const { steeredAs = `${time}${typed}` } = c;
        const boot1 = newLedger("boot-1");
        begin(boot1, "key-cut");
        acceptVia(boot1, "key-typed", typed);
        let lastSentAt = wall;
        const sendAgain = () => {
          lastSentAt = wall += 5_000;
          expect(boot1.noteRedispatch("key-typed", "retry")).toBe(true);
        };
        if (again === "typed") {
          sendAgain();
        }
        wall += 5_000;
        boot1.markSteered("key-typed", undefined, "key-cut", steeredAs ?? undefined);
        if (again === "quoted") {
          sendAgain();
        }
        if (waiting) {
          restarting = true;
          boot1.runEnded("key-cut", { ok: false, error: "aborted" });
          restarting = false;
        }
        const boot2 = newLedger("boot-2");
        const off = watchResumedTurns(() => boot2);
        registerAgentRunContext("run-goes-on", { sessionKey: SESSION, goesOn: true });
        for (const data of [{ phase: "start" }, { phase: "end", answered: true }]) {
          emitAgentEvent({ runId: "run-goes-on", stream: "lifecycle", data });
        }
        off();
        const h = harness(boot2);
        h.deps.recoveryResumed = () => true;
        h.deps.cameIn = (_chat, since) => {
          expect(since).toBe(lastSentAt);
          return cameIn;
        };
        const shown = rows?.() ?? [done()];
        h.transcript.set(SESSION, [user("run the four waits", "key-cut"), ...shown]);
        await runBootReplay(h.deps);
        expect(h.sent.map((r) => r.kind)).toEqual(sent);
        expect(h.sent.every((r) => r.params.message.includes(typed))).toBe(true);
      },
    );

    // The answer behind its row is that of the turn it was typed into.
    it.each<[string, CameIn[], () => unknown[], number, (() => unknown[])?]>([
      ["and had not come to claude", [], () => [], 2],
      ["and claude had read it", read("1. (12:26)\nthen two more"), () => [], 2],
      [
        "and a later turn, which has read it, has an answer",
        read("1. (12:26)\nthen two more"),
        () => [
          user("what now?", "key-next"),
          answer("All is done.", { ...CLAUDE, timestamp: wall }),
        ],
        1,
      ],
      [
        "and the same words, typed again by hand before that, have an answer",
        [],
        () => [],
        1,
        () => row(`${time}then two more`, "key-by-hand"),
      ],
    ])(
      "also when it was sent again, that failed, %s",
      async (...[, came, later, tries, before]) => {
        const boot1 = newLedger("boot-1");
        begin(boot1, "key-cut");
        acceptVia(boot1, "key-typed", "then two more");
        boot1.markSteered("key-typed", undefined, "key-cut", `${time}then two more`);
        const shown = [user("run the four waits", "key-cut"), ...own(), ...(before?.() ?? [])];
        const h = harness(newLedger("boot-2"));
        h.deps.recoveryResumed = () => true;
        h.deps.cameIn = () => (h.sent.length ? came : []);
        h.transcript.set(SESSION, shown);
        wall += 5_000;
        await runBootReplay(h.deps);
        expect(h.sent.map((r) => r.kind)).toEqual(["catch-up"]);

        const error = "529 overloaded";
        h.deps.ledger.runEnded(h.sent[0].key, { ok: false, error });
        wall += 60_000;
        mono += 60_000;
        h.transcript.set(SESSION, [...shown, failed(error), ...later()]);
        await runRetryPass(h.deps);
        expect(h.sent).toHaveLength(tries);
      },
    );
  });

  // bug-log `typed-in-prompt-lost-at-kill`: the worker outlives the gateway, which was killed before it had handed the prompt over.
  /** The run that took the cut turn has ended. `came` is what its worker was given in all that time. */
  function typedIntoItsTurn(came: CameIn[] | undefined, end: object, isKept = false) {
    const boot1 = newLedger("boot-1");
    begin(boot1, "key-cut");
    wall += 5_000;
    acceptVia(boot1, "key-typed", "/think high then two more");
    if (isKept) {
      boot1.refused("key-typed", "claude");
      acceptVia(boot1, "key-typed", "/think high then two more");
    }
    boot1.markSteered("key-typed", undefined, "key-cut", "[12:26] then two more");
    const typedAt = wall;
    wall += 5_000;
    const boot2 = newLedger("boot-2");
    const asked: unknown[] = [];
    const off = watchResumedTurns(
      () => boot2,
      undefined,
      (...question) => {
        asked.push(question);
        return came;
      },
    );
    registerAgentRunContext("run-goes-on", { sessionKey: SESSION, goesOn: true });
    for (const data of [
      { phase: "start", resumesRunId: "key-cut" },
      { phase: "end", ...end },
    ]) {
      emitAgentEvent({ runId: "run-goes-on", stream: "lifecycle", data });
    }
    off();
    boot2.runEnded("run-goes-on", { ok: true }); // the same end once more, from the call that began it
    return { boot2, asked, typedAt };
  }

  it.each<[string, CameIn[] | undefined, object, string[]]>([
    ["sent when nothing came to its worker", [], { answered: true }, ["key-typed"]],
    ["sent when the run has no words at its end", [], {}, ["key-typed"]],
    [
      "sent when only something else came",
      [{ text: "<task-notification>\n<summary>done</summary>", read: true }],
      { answered: true },
      ["key-typed"],
    ],
    [
      "settled when it came",
      [{ text: "[12:26] then two more", read: false }],
      { answered: true },
      [],
    ],
    ["settled when nobody can tell", undefined, { answered: true }, []],
  ])(
    "leave a prompt that was typed into a turn whose worker lives on: %s",
    async (_what, came, end, sent) => {
      const { boot2, asked, typedAt } = typedIntoItsTurn(came, end);
      boot2.markWaiting("key-typed", "session-busy"); // another run is at work when its try is due, and a compaction ends that run
      boot2.ownerAbort({ sessionKey: SESSION, interruptOnly: true });
      const h = harness(boot2);
      h.deps.recoveryResumed = () => true;
      h.deps.cameIn = () => [];
      h.transcript.set(SESSION, [
        user("run the four waits", "key-cut"),
        answer("The waits are done.", CLAUDE),
      ]);
      await runBootReplay(h.deps);
      expect(h.sent.map((r) => r.key)).toEqual(sent);
      expect(asked).toEqual([[SESSION, typedAt]]);
    },
  );

  it.each([
    ["it was not kept before", false],
    ["it was kept before, for want of a model", true],
  ])("leave no such prompt when the chat is stopped before its next try: %s", (_what, isKept) => {
    const { boot2 } = typedIntoItsTurn([], { answered: true }, isKept);
    expect(boot2.get("key-typed")?.state).toBe("waiting");
    boot2.ownerAbort({ sessionKey: SESSION });
    expect(keysOf(boot2)).toEqual([]);
  });

  it("are also such a prompt while its next try is at work", () => {
    const { boot2 } = typedIntoItsTurn([], { answered: true });
    boot2.noteRedispatch("key-typed", "boot");
    expect(newLedger("boot-3").cutPrompts(SESSION)).toEqual(["key-typed"]);
    boot2.ownerAbort({ sessionKey: SESSION, interruptOnly: true });
    expect(keysOf(boot2)).toEqual([]);
  });

  it("are settled by the end of their own turn without a restart, however short it is", () => {
    const { ledger, operation, begins } = queuedTurn();
    begins("run-queued");
    operation.complete();
    ledger.tick();
    expect(keysOf(ledger)).toEqual(["key-behind"]);
  });

  it("are also those that were steered into it", () => {
    const ledger = newLedger("boot-1");
    acceptVia(ledger, "key-steer", "x");
    ledger.markSteered("key-steer", undefined, "run-of-an-agent-call");
    expect(newLedger("boot-2").cutPrompts(SESSION)).toEqual(["key-steer"]);
  });

  it("are not those whose turn had failed before", () => {
    const ledger = newLedger("boot-1");
    acceptVia(ledger, "key-failed", "x");
    ledger.markStarted("key-failed", "key-failed");
    ledger.runEnded("key-failed", { ok: false, error: "529 overloaded" });
    expect(ledger.get("key-failed")?.state).toBe("waiting");
    expect(newLedger("boot-2").cutPrompts(SESSION)).toEqual([]);
  });

  /** A prompt whose turn begins at once: its run has the id of its key. */
  const begin = (ledger: PromptLedger, key: string) => {
    acceptVia(ledger, key, "x");
    ledger.markStarted(key, key);
  };
  const restartInTheSameProcess = (ledger: PromptLedger) => {
    setPromptLedgerForTest(ledger);
    carryPromptsOver();
    setPromptLedgerForTest(undefined);
  };

  it("are known after a restart in the same process, too, and none that came later is one of them", () => {
    const ledger = newLedger("boot-1");
    begin(ledger, "key-cut");
    restarting = true;
    ledger.runEnded("key-cut", { ok: false, error: "aborted" });
    restarting = false;
    begin(ledger, "key-late"); // its claude needs longer to end than the new gateway to start
    restartInTheSameProcess(ledger);
    begin(ledger, "key-new");
    uptime = PROMPT_LEDGER_BOOT_WINDOW_MS;
    ledger.runEnded("key-late", { ok: false, error: "aborted" });
    expect(ledger.get("key-late")?.state).toBe("waiting"); // a restart ended it: it is kept
    expect(ledger.cutPrompts(SESSION)).toEqual(["key-cut", "key-late"]);
  });

  it("are no longer those that were sent again after such a restart, and whose new turn failed by itself", () => {
    const ledger = newLedger("boot-1");
    begin(ledger, "key-cut");
    restartInTheSameProcess(ledger);
    ledger.runEnded("key-cut", { ok: false, error: "aborted" });
    expect(ledger.cutPrompts(SESSION)).toEqual(["key-cut"]);

    ledger.noteRedispatch("key-cut", "retry");
    begin(ledger, "key-cut");
    ledger.runEnded("key-cut", { ok: false, error: "529 overloaded" });
    expect(ledger.get("key-cut")?.state).toBe("waiting");
    expect(ledger.cutPrompts(SESSION)).toEqual([]);
  });

  /** A background task tells its chat that it has ended. */
  const WAKE = "bg-turn-bgt-test-1";

  // bug-log `resumed-prompt-sent-again`: a restart that waits for the turns at work goes as soon as the last one has answered.
  // Its run is not quite over then, and the ledger heard of the answer only from the end of the run.
  it.each<[string, { key?: string; goesOn?: true; resumesRunId?: string; cut?: true }, string[]]>([
    ["recovery's run took their turn", { goesOn: true, resumesRunId: "key-cut" }, []],
    ["recovery's run was told in words to go on", { goesOn: true }, []],
    ["somebody's prompt took their turn", { resumesRunId: "key-cut" }, []],
    [
      "recovery's run was cut, too",
      { goesOn: true, resumesRunId: "key-cut", cut: true },
      ["key-cut"],
    ],
    ["another run answered", {}, ["key-cut"]],
    ["it was a wake, and the run was told in words", { key: WAKE, goesOn: true }, [WAKE]],
    ["it was a wake, and the run took its turn", { key: WAKE, resumesRunId: WAKE }, []],
  ])(
    "are sent by the next gateway only when no run has answered that went on with them: %s",
    async (_what, { key = "key-cut", goesOn, resumesRunId, cut }, sent) => {
      const boot1 = newLedger("boot-1");
      begin(boot1, key);
      acceptVia(boot1, "key-behind", "x"); // no turn had taken it yet
      const boot2 = newLedger("boot-2");
      const off = watchResumedTurns(() => boot2);
      registerAgentRunContext("run-goes-on", { sessionKey: SESSION, goesOn });
      const tell = (data: Record<string, unknown>) =>
        emitAgentEvent({ runId: "run-goes-on", stream: "lifecycle", data });
      tell({ phase: "start", resumesRunId });
      begin(boot2, "key-new");
      tell({ phase: "end", answered: cut ? undefined : true });
      off();
      const h = harness(newLedger("boot-3"));
      await runBootReplay(h.deps);
      // The owner's prompt that no turn had taken goes first, as itself (s17 round 3, carriedHandsOverAsItself).
      expect(h.sent.map((r) => r.key)).toEqual(["key-behind", ...sent, "key-new"]);
    },
  );

  it.each([WAKE, "key-waited"])(
    "are not those that were sent again and came back from recovery's run, which had ended first: %s",
    (key) => {
      acceptVia(newLedger("boot-1"), key, "x"); // no turn had taken it
      const boot2 = newLedger("boot-2");
      const off = watchResumedTurns(() => boot2);
      registerAgentRunContext("run-goes-on", { sessionKey: SESSION, goesOn: true });
      acceptVia(boot2, key, "x");
      boot2.markSteered(key, undefined, "run-goes-on");
      emitAgentEvent({
        runId: "run-goes-on",
        stream: "lifecycle",
        data: { phase: "end", answered: true },
      });
      off();
      boot2.markBacklogged(key); // the steer buffer still had the text, and gives it to the queue
      boot2.runEnded("run-goes-on", { ok: true });
      expect(keysOf(newLedger("boot-3"))).toEqual([key]);
    },
  );
});
