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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __testing as replyRunTesting,
  createReplyOperation,
  replyRunRegistry,
} from "../auto-reply/reply/reply-run-registry.js";
import {
  buildCatchupMessage,
  runBootReplay,
  runRetryPass,
  type LedgerDispatchRequest,
  type LedgerReplayDeps,
} from "./prompt-ledger-replay.js";
import {
  PromptLedger,
  PROMPT_LEDGER_BOOT_WINDOW_MS,
  PROMPT_LEDGER_FAILED_RETRY_MAX,
  PROMPT_LEDGER_RETRY_TOTAL_MS,
  promptLedgerFileName,
  type PromptLedgerParams,
} from "./prompt-ledger.js";

const SESSION = "agent:main:tinker:mxaza5oq";
const silent = { info: () => {}, warn: () => {} };

let dir: string;
let mono: number;
let wall: number;
/** Milliseconds since the "process" started: inside the boot window unless a test moves it. */
let uptime: number;
let restarting: boolean;

function newLedger(bootId: string): PromptLedger {
  return new PromptLedger({
    dir,
    bootId,
    log: silent,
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
const answer = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  stopReason: "stop",
});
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
    h.transcript.set(SESSION, [
      user("[System] The gateway restarted and interrupted your previous turn. Resume it"),
      answer("All six waits are done."),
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

  it("a Stop on the session settles every entry it reached; a shutdown abort does not settle", () => {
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
    expect(ledger.list().map((e) => e.key)).toEqual(["k1", "k2"]);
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
