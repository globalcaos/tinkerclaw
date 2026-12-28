/**
 * 2026-12-24 (card t-mxx0ssfqazlu s17, ticket mxx0sr12; review round 2): old wakes starved in busy mega-chats. The pay
 * waited for the chat to be idle on two polls 5 s apart, for at most 30 minutes, and a chat that kept receiving wakes
 * was never idle that long. Live on 12-24 14:5x: 66 entries older than 60 minutes, the oldest 591 minutes.
 *
 * Round 2: an overdue ticket or long-job wake that never reached the worker is sent again AS ITSELF, under its own key
 * and on-disk entry, after recovery's pass only; chat.send queues it behind the running turn and its own hooks end it.
 * Everything else keeps the idle gate. These cases drive the real ledger on disk, a fake clock, and the hooks chat.send
 * calls (accept, markStarted, markBacklogged, runEnded), the review's counterexamples first.
 *
 * Every "process stop" is a NEW PromptLedger over the same folder, as in prompt-ledger.test.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disarmLedgerHandover, isLedgerHandover } from "../auto-reply/reply/ledger-handover.js";
import {
  __testing as replyRunTesting,
  createReplyOperation,
  replyRunRegistry,
} from "../auto-reply/reply/reply-run-registry.js";
import {
  LEDGER_IDLE_POLL_MS,
  LEDGER_IDLE_WAIT_MAX_MS,
  LEDGER_REPLAY_RECOVERY_WAIT_MS,
  runBootReplay,
  runRetryPass,
  type LedgerDispatchRequest,
  type LedgerReplayDeps,
} from "./prompt-ledger-replay.js";
import { PromptLedger, promptLedgerFileName, type PromptLedgerParams } from "./prompt-ledger.js";

const SESSION = "agent:main:tinker:mxaz7y75";
const silent = { info: () => {}, warn: () => {} };
const W1 = "wake-agent:main:tinker:mxxe6ked-17980852";
const W2 = "wake-agent:main:tinker:mxey41hh-17980864";
const LJ = "longjob-forest-r8-17980871";
const OWNER = "5b0c9d1e-owner-typed";
const wakeText = (n: number) =>
  `⟦AGENT:Ticket ${n}⟧ turn finished, continue\n⟦FROM⟧ agent:main:tinker:ticket${n}`;

const user = (text: string, key?: string) => ({
  role: "user",
  content: [{ type: "text", text }],
  ...(key ? { idempotencyKey: key } : {}),
});
const answer = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  stopReason: "stop",
});

let dir: string;
let mono: number;
let wall: number;

function newLedger(bootId: string): PromptLedger {
  return new PromptLedger({
    dir,
    bootId,
    log: silent,
    now: () => wall,
    monoNow: () => mono,
    getOperation: (sessionKey) => replyRunRegistry.get(sessionKey),
    uptimeMs: () => 60 * 60_000,
    restartInProgress: () => false,
  });
}

function accept(
  ledger: PromptLedger,
  key: string,
  message: string,
  extra: Partial<PromptLedgerParams> = {},
  sessionKey = SESSION,
): void {
  expect(ledger.accept({ key, sessionKey, agentId: "main", params: { message, ...extra } })).toBe(
    true,
  );
}

function onDisk(key: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, promptLedgerFileName(key)), "utf8"));
  } catch {
    return null;
  }
}

type Harness = {
  deps: LedgerReplayDeps;
  sent: LedgerDispatchRequest[];
  transcript: unknown[];
  busy: boolean;
  recovering: boolean;
  resumed: boolean;
  /** Runs at every fake sleep, with the fake clock already moved. */
  onSleep: () => void;
  /** What chat.send does with the request. Default: it accepts a key the ledger holds (the accept hook). */
  onDispatch: (req: LedgerDispatchRequest) => void | Promise<void>;
};

function harness(ledger: PromptLedger): Harness {
  const h: Harness = {
    sent: [],
    transcript: [],
    busy: true,
    recovering: false,
    resumed: false,
    onSleep: () => {},
    onDispatch: (req) => {
      if (req.kind === "self") {
        ledger.accept({
          key: req.key,
          sessionKey: req.sessionKey,
          agentId: "main",
          params: req.params,
        });
      }
    },
    deps: undefined as unknown as LedgerReplayDeps,
  };
  h.deps = {
    ledger,
    dispatch: async (req) => {
      h.sent.push(req);
      await h.onDispatch(req);
    },
    readTranscript: () => h.transcript,
    isIdle: () => !h.busy,
    recoveryPending: () => h.recovering,
    recoveryResumed: () => h.resumed,
    recoveryEnded: () => Promise.resolve(),
    sleep: (ms) => {
      // The boot's race against recovery's end: recovery has ended (recoveryEnded), so this timer never wins and
      // must not move the clock.
      if (ms === LEDGER_REPLAY_RECOVERY_WAIT_MS) {
        return new Promise<void>(() => {});
      }
      mono += ms;
      wall += ms;
      h.onSleep();
      return Promise.resolve();
    },
    log: silent,
    now: () => wall,
  };
  return h;
}

const sentKeys = (h: Harness) => h.sent.map((r) => r.key);

function advance(ms: number): void {
  mono += ms;
  wall += ms;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-prompt-ledger-overdue-"));
  mono = 1_000_000;
  wall = Date.UTC(2026, 11, 24, 12, 0, 0);
  replyRunTesting.resetReplyRunRegistry();
});

afterEach(() => {
  for (const key of [W1, W2, LJ, OWNER, "pending-approve-42"]) {
    disarmLedgerHandover(key);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("an overdue agent wake is handed over as itself", () => {
  it("sends each overdue wake under its own key, in order, once, while the chat stays busy", async () => {
    const before = newLedger("boot-a");
    accept(before, W1, wakeText(1));
    advance(1_000);
    accept(before, LJ, "⟦AGENT:⏱ longjob⟧ forest-r8 finished");
    advance(LEDGER_IDLE_WAIT_MAX_MS);

    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    const result = await runBootReplay(h.deps);

    expect(h.sent).toEqual([
      expect.objectContaining({ key: W1, kind: "self", params: { message: wakeText(1) } }),
      expect.objectContaining({ key: LJ, kind: "self" }),
    ]);
    expect(result).toMatchObject({ dispatched: 2, catchups: 0, left: 0 });
    // Marked for chat.send: never steered, never an interrupt (agent-runner.ts, get-reply-run.ts).
    expect(isLedgerHandover(W1)).toBe(true);
    expect(ledger.isInFlight(W1)).toBe(true);

    // The retry timer never sends them a second time while a holder has them.
    for (let i = 0; i < 40; i += 1) {
      advance(LEDGER_IDLE_POLL_MS * 12);
      await runRetryPass(h.deps);
    }
    expect(sentKeys(h)).toEqual([W1, LJ]);

    // chat.send's own hooks end each one: the follow-up queue took W1, LJ ran now.
    ledger.markBacklogged(W1);
    expect(isLedgerHandover(W1)).toBe(false);
    ledger.markStarted(LJ, LJ);
    ledger.runEnded(LJ, { ok: true });
    const op = createReplyOperation({
      sessionKey: SESSION,
      sessionId: "s-1",
      resetTriggered: false,
      promptKeys: [W1],
    });
    op.complete();
    ledger.followupOperationEnded(op);
    expect(ledger.list()).toEqual([]);
  });

  it("acceptedAt exactly one idle wait ago is overdue; one millisecond younger keeps the idle wait", async () => {
    const before = newLedger("boot-a");
    accept(before, W1, wakeText(1));
    advance(1);
    accept(before, W2, wakeText(2));
    advance(LEDGER_IDLE_WAIT_MAX_MS - 1);

    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    await runBootReplay(h.deps);

    expect(sentKeys(h)).toEqual([W1]);
    // W2 waited out the busy chat and is left for the retry timer, marked so a restart keeps it overdue.
    expect(ledger.get(W2)).toMatchObject({ state: "waiting", lastError: "session-busy" });
    expect(onDisk(W2)).toMatchObject({ state: "waiting", lastError: "session-busy" });
  });

  it("a persisted idle-wait timeout makes a younger wake overdue after a restart", async () => {
    const before = newLedger("boot-a");
    accept(before, W1, wakeText(1));
    before.markWaiting(W1, "session-busy");
    advance(60_000);

    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    await runBootReplay(h.deps);
    expect(sentKeys(h)).toEqual([W1]);
  });
});

describe("review §1: no double delivery", () => {
  it("a recovery resume (pending false, its end delayed) owns the frozen wake: zero duplicates", async () => {
    const before = newLedger("boot-a");
    accept(before, W1, wakeText(1));
    before.markStarted(W1, W1);
    accept(before, W2, wakeText(2));
    advance(LEDGER_IDLE_WAIT_MAX_MS + 60_000);

    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    // The frozen turn's keyed row is in the transcript, no answer yet.
    h.transcript = [user(wakeText(1), W1)];
    // Recovery's pass ended (not pending) and its resume took over the frozen run.
    h.resumed = true;
    expect(ledger.noteResumed("resume-run-1", W1)).toBe(1);
    // The resume answers 10 minutes into the pay and the chat stays busy throughout.
    const endsAt = mono + 10 * 60_000;
    h.onSleep = () => {
      if (mono >= endsAt && ledger.get(W1)) {
        h.transcript.push(answer("ticket 1 handled"));
        ledger.runEnded("resume-run-1", { ok: true });
      }
    };
    await runBootReplay(h.deps);

    // Only the unrelated overdue wake went out; the resumed one was never sent.
    expect(sentKeys(h)).toEqual([W2]);
    expect(ledger.get(W1)).toBeUndefined();
    expect(onDisk(W1)).toBeNull();
  });

  it("a reboot after the answer was written but before its end callback settles from the transcript", async () => {
    const before = newLedger("boot-a");
    accept(before, W1, wakeText(1));
    advance(LEDGER_IDLE_WAIT_MAX_MS);
    const mid = newLedger("boot-b");
    const h1 = harness(mid);
    await runBootReplay(h1.deps);
    expect(sentKeys(h1)).toEqual([W1]);
    // chat.send ran it now, the answer was written, then the process stopped before runEnded.
    mid.markStarted(W1, W1);

    const after = newLedger("boot-c");
    const h2 = harness(after);
    h2.transcript = [user(wakeText(1), W1), answer("ticket 1 handled")];
    const result = await runBootReplay(h2.deps);
    expect(h2.sent).toEqual([]);
    expect(result.settled).toBe(1);
    expect(onDisk(W1)).toBeNull();
  });

  it("its unanswered twin (accepted, the stop dropped its queue) is sent once more, and the new boot's file says so", async () => {
    const before = newLedger("boot-a");
    accept(before, W1, wakeText(1));
    advance(LEDGER_IDLE_WAIT_MAX_MS);
    const mid = newLedger("boot-b");
    await runBootReplay(harness(mid).deps);
    // chat.send accepted it (accept ran in the harness); the stop cut it in its lane: no row.
    expect(mid.get(W1)).toMatchObject({ state: "accepted", attempts: 1 });

    const after = newLedger("boot-c");
    const h = harness(after);
    await runBootReplay(h.deps);
    // The same step twice in one boot sends nothing more.
    await runBootReplay(h.deps);
    expect(sentKeys(h)).toEqual([W1]);
    expect(onDisk(W1)).toMatchObject({ attempts: 2, bootId: "boot-c", state: "accepted" });
  });

  it("two retry batches with equal attempt counts never share a key, and end in reverse order", async () => {
    const ledger = newLedger("boot-a");
    accept(ledger, W1, wakeText(1));
    ledger.markWaiting(W1, "session-busy");
    advance(30_000);
    accept(ledger, W2, wakeText(2));
    ledger.markWaiting(W2, "session-busy");
    const h = harness(ledger);
    advance(30_000);
    await runRetryPass(h.deps);
    advance(30_000);
    await runRetryPass(h.deps);
    expect(sentKeys(h)).toEqual([W1, W2]);
    expect(h.sent.every((r) => r.kind === "self")).toBe(true);

    ledger.markBacklogged(W1);
    ledger.markBacklogged(W2);
    const end = (key: string) => {
      const op = createReplyOperation({
        sessionKey: SESSION,
        sessionId: `s-${key}`,
        resetTriggered: false,
        promptKeys: [key],
      });
      op.complete();
      ledger.followupOperationEnded(op);
    };
    end(W2);
    expect(ledger.get(W2)).toBeUndefined();
    expect(ledger.get(W1)).toMatchObject({ state: "backlogged" });
    end(W1);
    expect(ledger.list()).toEqual([]);
  });

  it("two legacy retry catch-ups of one session get distinct keys; each end settles only its own", async () => {
    const ledger = newLedger("boot-a");
    accept(ledger, "owner-a", "first question");
    ledger.markStarted("owner-a", "owner-a");
    ledger.markWaiting("owner-a", "dispatch-failed");
    const h = harness(ledger);
    h.busy = false;
    h.transcript = [user("first question", "owner-a")];
    advance(61_000);
    await runRetryPass(h.deps);

    accept(ledger, "owner-b", "second question");
    ledger.markStarted("owner-b", "owner-b");
    ledger.markWaiting("owner-b", "dispatch-failed");
    h.transcript.push(user("second question", "owner-b"));
    advance(61_000);
    await runRetryPass(h.deps);

    const [c1, c2] = h.sent.filter((r) => r.kind === "catch-up").map((r) => r.key);
    expect(c1).toBeDefined();
    expect(c2).toBeDefined();
    expect(c1).not.toBe(c2);
    ledger.runEnded(c2, { ok: true });
    expect(ledger.get("owner-b")).toBeUndefined();
    expect(ledger.get("owner-a")).toBeDefined();
    ledger.runEnded(c1, { ok: true });
    expect(ledger.get("owner-a")).toBeUndefined();
  });

  it("a second boot pay waits for the first, and never defers or resends what the first handed over", async () => {
    const before = newLedger("boot-a");
    accept(before, OWNER, "please check the forest");
    advance(1_000);
    accept(before, W1, wakeText(1));
    advance(LEDGER_IDLE_WAIT_MAX_MS);

    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    await Promise.all([runBootReplay(h.deps), runBootReplay(h.deps)]);

    // Round 3, item 3: the owner's never-started prompt is handed over too, before the wake.
    expect(sentKeys(h)).toEqual([OWNER, W1]);
    // Both are still chat.send's: not parked, no retry clock.
    expect(ledger.get(W1)).toMatchObject({ state: "accepted" });
    expect(ledger.get(OWNER)).toMatchObject({ state: "accepted" });
    for (let i = 0; i < 30; i += 1) {
      advance(60_000);
      await runRetryPass(h.deps);
    }
    expect(sentKeys(h)).toEqual([OWNER, W1]);
  });

  it("a missed ack chat.send never accepted goes back to waiting; one it accepted is left to its hooks", async () => {
    const before = newLedger("boot-a");
    accept(before, W1, wakeText(1));
    accept(before, W2, wakeText(2));
    advance(LEDGER_IDLE_WAIT_MAX_MS);
    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    h.onDispatch = (req) => {
      if (req.key === W2) {
        ledger.accept({ key: W2, sessionKey: SESSION, agentId: "main", params: req.params });
      }
      throw new Error("gateway timeout after 30000ms");
    };
    await runBootReplay(h.deps);
    expect(sentKeys(h)).toEqual([W1, W2]);
    expect(ledger.get(W1)).toMatchObject({ state: "waiting" });
    expect(ledger.isInFlight(W1)).toBe(false);
    expect(ledger.get(W2)).toMatchObject({ state: "accepted" });
    expect(ledger.isInFlight(W2)).toBe(true);
  });
});

describe("review §5: the strict split", () => {
  it("mixed debt: the overdue wake goes as itself; the keyed owner prompt and pinned wake wait for idle and keep their own sends", async () => {
    const before = newLedger("boot-a");
    accept(before, OWNER, "what is the forest status?");
    before.markStarted(OWNER, OWNER);
    accept(before, W2, wakeText(2), { model: "claude-code/claude-opus-5-5" });
    before.markStarted(W2, W2);
    accept(before, W1, wakeText(1));
    advance(LEDGER_IDLE_WAIT_MAX_MS + 1_000);

    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    h.transcript = [user("what is the forest status?", OWNER), user(wakeText(2), W2)];
    const result = await runBootReplay(h.deps);
    // Busy the whole time: only the eligible wake left, and nothing went out as a catch-up.
    expect(sentKeys(h)).toEqual([W1]);
    expect(result.left).toBe(2);
    expect(ledger.get(OWNER)).toMatchObject({ state: "waiting", lastError: "session-busy" });

    // Once idle, the owner prompt is quoted (Owner keeps its rank: the key is not an agent wake), the pinned wake goes
    // as itself with its model.
    h.busy = false;
    advance(5 * 60_000);
    await runRetryPass(h.deps);
    const later = h.sent.slice(1);
    expect(later).toEqual([
      expect.objectContaining({ kind: "catch-up" }),
      expect.objectContaining({
        kind: "self",
        key: W2,
        params: { message: wakeText(2), model: "claude-code/claude-opus-5-5" },
      }),
    ]);
    expect(later[0].params.message).toContain("what is the forest status?");
    expect(later[0].params.message).not.toContain(wakeText(2));
  });

  it("a wake that settles while recovery runs leaves the rest on the idle gate: nothing is sent into the busy chat", async () => {
    const before = newLedger("boot-a");
    // A pinned wake keeps the idle gate (round 3: a never-started owner prompt would be handed over instead).
    accept(before, W2, wakeText(2), { thinking: "high" });
    advance(1_000);
    accept(before, W1, wakeText(1));
    advance(LEDGER_IDLE_WAIT_MAX_MS);

    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    h.recovering = true;
    const settlesAt = mono + 2 * 60_000;
    h.onSleep = () => {
      if (mono >= settlesAt && h.recovering) {
        // Recovery's turn answered the wake (its keyed row and answer), then recovery's pass ended.
        h.transcript = [user(wakeText(1), W1), answer("ticket 1 handled")];
        h.recovering = false;
      }
    };
    const result = await runBootReplay(h.deps);
    expect(h.sent).toEqual([]);
    expect(ledger.get(W1)).toBeUndefined();
    expect(result.left).toBe(1);
    expect(ledger.get(W2)).toMatchObject({ state: "waiting", lastError: "session-busy" });
  });

  it("only plain-text never-started ticket and long-job wakes, and the owner's own prompts, are handed over", async () => {
    const before = newLedger("boot-a");
    const fractal = "agent:main:fractal:run123";
    accept(before, "reminder-tinkerclaw-1798000000000", "standing job reminder");
    accept(before, "pending-approve-42", "approve the merge");
    accept(before, OWNER, "a typed prompt");
    accept(before, "wake-agent:main:tinker:a-1", wakeText(3), { thinking: "high" });
    accept(before, "wake-agent:main:tinker:b-2", `${wakeText(4)}\n[bg-turn bgt-x-y]`);
    accept(before, "wake-agent:main:tinker:c-3", wakeText(5), { attachments: [{ data: "x" }] });
    accept(before, "wake-agent:main:tinker:d-4", wakeText(6));
    accept(before, "wake-agent:main:tinker:e-5", wakeText(7), {}, fractal);
    advance(LEDGER_IDLE_WAIT_MAX_MS + 1);
    // Stored without its attachments (too big): attachmentsDropped.
    const file = path.join(dir, promptLedgerFileName("wake-agent:main:tinker:d-4"));
    fs.writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), attachmentsDropped: true }),
    );

    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    const result = await runBootReplay(h.deps);
    // Round 3, item 3: the decisions-panel tap and the typed prompt are the owner's; both go as themselves at once.
    expect(sentKeys(h)).toEqual(["pending-approve-42", OWNER]);
    expect(result.left).toBe(6);
  });

  it("round 3, item 3: an owner prompt carried over a restart goes first, as itself with its pins, armed; the exceptions wait", async () => {
    const before = newLedger("boot-a");
    const fractal = "agent:main:fractal:run123";
    // Younger than one idle wait: an owner prompt needs no overdue condition.
    accept(before, W1, wakeText(1));
    advance(LEDGER_IDLE_WAIT_MAX_MS);
    accept(before, OWNER, "rebuild the forest", {
      model: "claude-code/claude-opus-5-5",
      thinking: "high",
    });
    accept(before, "owner-started", "what did ticket 3 say?");
    before.markStarted("owner-started", "owner-started");
    accept(before, "owner-marker", "look at [bg-turn bgt-x-y] for me");
    accept(before, "owner-dropped", "here is the picture");
    accept(before, "owner-fractal", "reflect on the day", {}, fractal);
    advance(1_000);
    const file = path.join(dir, promptLedgerFileName("owner-dropped"));
    fs.writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), attachmentsDropped: true }),
    );

    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    h.transcript = [user("what did ticket 3 say?", "owner-started")];
    const result = await runBootReplay(h.deps);

    // Busy the whole time: the owner prompt first, then the overdue wake; nothing waited for idle.
    expect(h.sent).toEqual([
      expect.objectContaining({
        key: OWNER,
        kind: "self",
        params: {
          message: "rebuild the forest",
          model: "claude-code/claude-opus-5-5",
          thinking: "high",
        },
      }),
      expect.objectContaining({ key: W1, kind: "self" }),
    ]);
    expect(isLedgerHandover(OWNER)).toBe(true);
    expect(ledger.isInFlight(OWNER)).toBe(true);
    // Started (recovery may answer it), a background marker, attachments dropped, a Fractal: the idle gate.
    expect(result.left).toBe(4);
    for (const key of ["owner-started", "owner-marker", "owner-dropped", "owner-fractal"]) {
      expect(ledger.get(key)?.state).toBe("waiting");
    }
  });

  it("round 3, item 3: on the retry pass an owner prompt keeps the idle wait", async () => {
    const before = newLedger("boot-a");
    accept(before, OWNER, "rebuild the forest");
    const ledger = before;
    ledger.markWaiting(OWNER, "enqueue-rejected:full");
    const h = harness(ledger);
    advance(LEDGER_IDLE_WAIT_MAX_MS);
    await runRetryPass(h.deps);
    expect(h.sent).toEqual([]);
    expect(ledger.get(OWNER)?.state).toBe("waiting");
  });
});

describe("2026-12-27: a ticket prompt that never started, carried over a restart", () => {
  const T1 = "ticket-11111111-aaaa";
  const T2 = "ticket-22222222-bbbb";
  const RESENT = "ticket-33333333-cccc";

  afterEach(() => {
    for (const key of [T1, T2, RESENT]) {
      disarmLedgerHandover(key);
    }
  });

  it("goes as itself right after recovery's pass, though its chat never goes idle, behind the owner's own", async () => {
    const before = newLedger("boot-a");
    accept(before, T1, "read the log and report", { thinking: "high" });
    accept(before, T2, "then check the tests");
    accept(before, OWNER, "a typed prompt");
    advance(195_000);

    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    h.recovering = true;
    const bootAt = mono;
    h.onSleep = () => {
      if (h.recovering) {
        expect(h.sent).toEqual([]);
        h.recovering = mono - bootAt < 5 * 60_000;
      }
    };
    const result = await runBootReplay(h.deps);

    expect(sentKeys(h)).toEqual([OWNER, T1, T2]);
    expect(h.sent[1]).toMatchObject({
      kind: "self",
      params: { message: "read the log and report", thinking: "high" },
    });
    expect(result).toMatchObject({ dispatched: 3, left: 0 });
    expect(isLedgerHandover(T1)).toBe(true);
    expect(onDisk(T1)).toMatchObject({ attempts: 1, bootId: "boot-b" });
    await runBootReplay(h.deps);
    expect(h.sent).toHaveLength(3);
  });

  it("one that reached the worker keeps the idle wait", async () => {
    const before = newLedger("boot-a");
    accept(before, T1, "read the log and report");
    before.markStarted(T1, T1);
    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    await runBootReplay(h.deps);
    expect(h.sent).toEqual([]);
    expect(ledger.get(T1)?.state).toBe("waiting");
  });

  it("one sent again under a new key while recovery ran is not sent twice", async () => {
    const before = newLedger("boot-a");
    accept(before, T1, "read the log and report");
    accept(before, T2, "then check the tests");
    const ledger = newLedger("boot-b");
    const h = harness(ledger);
    h.recovering = true;
    h.onSleep = () => {
      if (h.recovering) {
        accept(ledger, RESENT, "read the log and report");
        ledger.markStarted(RESENT, RESENT);
        h.recovering = false;
      }
    };
    const result = await runBootReplay(h.deps);
    expect(sentKeys(h)).toEqual([T2]);
    expect(result).toMatchObject({ dispatched: 1, settled: 1 });
    expect(onDisk(T1)).toBeNull();
    // The new key still owes the answer.
    expect(ledger.get(RESENT)?.state).toBe("started");
  });

  it("the same words with other params, in another chat, or both from before the restart are no resend", async () => {
    const before = newLedger("boot-a");
    accept(before, T1, "read the log and report");
    accept(before, T2, "read the log and report");
    const ledger = newLedger("boot-b");
    accept(ledger, RESENT, "read the log and report", { thinking: "high" });
    accept(ledger, "ticket-44444444-dddd", "read the log and report", {}, `${SESSION}-other`);
    const h = harness(ledger);
    await runBootReplay(h.deps);
    expect(sentKeys(h)).toEqual([T1, T2]);
  });
});
