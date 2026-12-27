import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildUnpromptedWakeMessage,
  parseUnpromptedWakeMarker,
  setUnpromptedWakeSender,
  type UnpromptedWakeRequest,
} from "./unprompted-turn.js";
import { SessionWorkerPool } from "./worker-pool.js";
import { ClaudeCodeWorker, UNPROMPTED_KEEP_MS } from "./worker.js";
import type { WorkerSpawnParams } from "./worker.js";

// FORK 2026-10-01 — bug-log [monitor-notify-idle-session-lost]. When a background task or a
// Monitor fires while no turn is open, claude CLI 2.1.286 starts a turn ON ITS OWN: it prints
// `task_notification` (a Monitor event skips it), a fresh `init`, the answer and its own `result`.
// Measured live 2026-10-01 20:05 (/tmp/bgwake-repro): `sleep 6` in the background, turn ended with
// "started", and 4.6 s later init → "WOKE" → result with nobody prompting. The worker read those
// lines with no turn open and no listener, so the whole turn was thrown away: it never reached
// the chat, and a worker waiting for its job could not end its turn and be woken.
//
// The fixtures below are the shapes of that run, trimmed.
//
// CONTROL. Before this change every test here fails: the worker had no unpromptedTurn(), no
// takeUnpromptedTurn(), never asked for a wake, and called a worker with live background tasks idle.

const BG_STARTED = {
  type: "system",
  subtype: "background_tasks_changed",
  tasks: [{ task_id: "bswfvo30f", task_type: "local_bash", description: "sleep 6; echo BGDONE" }],
};
const BG_NONE = { type: "system", subtype: "background_tasks_changed", tasks: [] };
const NOTICE = {
  type: "system",
  subtype: "task_notification",
  session_id: "s",
  task_id: "bswfvo30f",
  status: "completed",
  output_file: "/tmp/x.output",
};
const INIT = { type: "system", subtype: "init", session_id: "s" };
const ASSISTANT = {
  type: "assistant",
  session_id: "s",
  message: { role: "assistant", content: [{ type: "text", text: "WOKE" }] },
};
const RESULT = {
  type: "result",
  subtype: "success",
  session_id: "s",
  is_error: false,
  num_turns: 1,
  duration_ms: 1400,
  result: "WOKE",
};

let wakes: UnpromptedWakeRequest[];

beforeEach(() => {
  wakes = [];
  setUnpromptedWakeSender(async (req) => {
    wakes.push(req);
  });
});

afterEach(() => {
  setUnpromptedWakeSender(null);
  vi.useRealTimers();
});

function idleWorker(): {
  w: ClaudeCodeWorker;
  feed: (...lines: object[]) => void;
  written: string[];
} {
  const w = new ClaudeCodeWorker({
    sessionKey: "tinker-sp-1",
    cwd: "/tmp",
    model: "claude-opus-5-5",
    openclawSessionKey: "agent:main:tinker:abc",
  } as WorkerSpawnParams);
  const written: string[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: test reaches private worker state
  const wAny = w as any;
  wAny.running = true;
  wAny.proc = { stdin: { write: (s: string) => written.push(s) }, kill: () => true };
  const feed = (...lines: object[]) =>
    wAny.onStdoutChunk(lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  return { w, feed, written };
}

function listen(w: ClaudeCodeWorker): unknown[] {
  const seen: unknown[] = [];
  w.on("stream_line", (evt: { line: unknown }) => seen.push(evt.line));
  return seen;
}

describe("a turn the CLI starts on its own", () => {
  it("keeps it, asks the owning chat for a wake, and hands it whole to the run that takes it", async () => {
    const { w, feed } = idleWorker();
    feed(BG_STARTED, BG_NONE, NOTICE, INIT, ASSISTANT, RESULT);

    const held = w.unpromptedTurn();
    expect(held).toMatchObject({ finished: true });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      sessionKey: "agent:main:tinker:abc",
      model: "claude-code/claude-opus-5-5",
    });
    expect(parseUnpromptedWakeMarker(wakes[0].message)).toBe(held?.id);
    expect(wakes[0].message).toContain("sleep 6; echo BGDONE");

    const seen = listen(w);
    const result = await w.takeUnpromptedTurn({ id: held?.id ?? "" });
    expect(result).toMatchObject({ result: "WOKE", num_turns: 1 });
    expect(seen).toEqual([INIT, ASSISTANT, RESULT]);
    expect(w.unpromptedTurn()).toBeNull();
  });

  it("lets a run take a turn still in progress and ends it on that turn's result", async () => {
    const { w, feed } = idleWorker();
    feed(INIT, ASSISTANT);
    const held = w.unpromptedTurn();
    expect(held).toMatchObject({ finished: false });

    const seen = listen(w);
    const taken = w.takeUnpromptedTurn({ id: held?.id ?? "" });
    expect(seen).toEqual([INIT, ASSISTANT]);
    feed(RESULT);
    await expect(taken).resolves.toMatchObject({ result: "WOKE" });
    expect(seen).toEqual([INIT, ASSISTANT, RESULT]);
  });

  it("stops a turn still in progress when the run that takes it was stopped before", async () => {
    const { w, feed } = idleWorker();
    feed(INIT, ASSISTANT);
    const kill = vi.spyOn(w, "kill");
    const signal = AbortSignal.abort(new Error("stopped by the user"));
    const taken = w.takeUnpromptedTurn({ id: w.unpromptedTurn()?.id ?? "", signal });
    expect(kill).toHaveBeenCalledWith("SIGTERM", signal.reason);
    feed(RESULT);
    await expect(taken).resolves.toMatchObject({ result: "WOKE" });
  });

  it("does not start one on background bookkeeping lines alone", () => {
    const { w, feed } = idleWorker();
    feed(BG_STARTED, NOTICE, BG_NONE, { type: "rate_limit_event" });
    expect(w.unpromptedTurn()).toBeNull();
    expect(wakes).toHaveLength(0);
  });

  it("does not start one from the lines of a turn the bridge sent", async () => {
    const { w, feed, written } = idleWorker();
    const sent = w.send({ userText: "hi" });
    await vi.waitFor(() => expect(written).toHaveLength(1));
    feed(INIT, ASSISTANT, RESULT);
    await expect(sent).resolves.toMatchObject({ result: "WOKE" });
    expect(w.unpromptedTurn()).toBeNull();
    expect(wakes).toHaveLength(0);
  });

  it("joins a prompt that arrives mid-way to the CLI's turn instead of losing either", async () => {
    const { w, feed, written } = idleWorker();
    feed(INIT, ASSISTANT);
    const seen = listen(w);
    const sent = w.send({ userText: "and now?" });
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toContain("and now?");
    expect(seen).toEqual([INIT, ASSISTANT]);
    feed(RESULT);
    await expect(sent).resolves.toMatchObject({ result: "WOKE" });
    expect(w.unpromptedTurn()).toBeNull();
  });

  // FORK 2026-12-22 (bug id background-reply-lost): the second one used to replace the first.
  it("keeps two that ended before a run came, and gives each wake its own answer", async () => {
    const { w, feed } = idleWorker();
    feed(INIT, ASSISTANT, RESULT, INIT, { ...RESULT, result: "SECOND" });
    const [first, second] = wakes.map((wake) => parseUnpromptedWakeMarker(wake.message) ?? "");
    const pool = new SessionWorkerPool({ sweepIntervalMs: 0 });
    pool.adopt(w, {});
    const run = { openclawSessionKey: "agent:main:tinker:abc" };
    expect(pool.findUnpromptedHolder(first, run) === w).toBe(true);
    await expect(w.takeUnpromptedTurn({ id: first })).resolves.toMatchObject({ result: "WOKE" });
    await expect(w.takeUnpromptedTurn({ id: second })).resolves.toMatchObject({ result: "SECOND" });
    expect(w.unpromptedTurn()).toBeNull();
  });

  // FORK 2026-12-22: the prompt joined the CLI's turn before its own effort was set, and that turn's result ended it: the
  // prompt was never written.
  it("does not end a prompt that waits for its effort: that prompt goes out as a turn of its own", async () => {
    const { w, feed, written } = idleWorker();
    feed(INIT, ASSISTANT);
    const own = w.unpromptedTurn()?.id ?? "";
    const sent = w.send({ userText: "and now?", thinkLevel: "high" });
    await vi.waitFor(() => expect(written).toHaveLength(1));
    const { type, request_id } = JSON.parse(written[0]) as { type: string; request_id: string };
    expect(type).toBe("control_request");
    feed(RESULT, { type: "control_response", response: { subtype: "success", request_id } });
    await vi.waitFor(() => expect(written.join("")).toContain("and now?"));
    feed(INIT, { ...RESULT, result: "NOW" });
    await expect(sent).resolves.toMatchObject({ result: "NOW" });
    await expect(w.takeUnpromptedTurn({ id: own })).resolves.toMatchObject({ result: "WOKE" });
  });

  it("is joined, and heard once, when it still runs after the prompt's effort is set", async () => {
    const { w, feed, written } = idleWorker();
    feed(INIT);
    let seen: unknown[] = [];
    const onOpen = () => {
      seen = listen(w);
    };
    const sent = w.send({ userText: "and now?", thinkLevel: "high", onOpen });
    await vi.waitFor(() => expect(written).toHaveLength(1));
    const { request_id } = JSON.parse(written[0]) as { request_id: string };
    feed(ASSISTANT, { type: "control_response", response: { subtype: "success", request_id } });
    await vi.waitFor(() => expect(written.join("")).toContain("and now?"));
    feed(RESULT);
    await expect(sent).resolves.toMatchObject({ result: "WOKE" });
    expect(seen).toEqual([INIT, ASSISTANT, RESULT]);
  });

  // FORK 2026-12-22 (bug id own-turn-answers-prompt): one that began and ended in that wait was taken for the prompt's own
  // turn. The run got the background answer, and neither its prompt nor the one steered in after it was ever written.
  it("ends only itself when it comes while a prompt waits for its effort", async () => {
    const { w, feed, written } = idleWorker();
    const sent = w.send({ userText: "and now?", thinkLevel: "high" });
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(w.steer("and the tests?")).toBe(true);
    feed(BG_STARTED, BG_NONE, NOTICE, INIT, ASSISTANT, RESULT);
    const { request_id } = JSON.parse(written[0]) as { request_id: string };
    feed({ type: "control_response", response: { subtype: "success", request_id } });
    await vi.waitFor(() => expect(written.join("")).toContain("and the tests?"));
    expect(written.join("")).toContain("and now?");
    feed(INIT, { ...RESULT, result: "NOW" });
    await expect(sent).resolves.toMatchObject({ result: "NOW" });
    expect(wakes.map((wake) => wake.message)).toEqual([
      expect.stringContaining("sleep 6; echo BGDONE"),
    ]);
    const own = parseUnpromptedWakeMarker(wakes[0].message) ?? "";
    await expect(w.takeUnpromptedTurn({ id: own })).resolves.toMatchObject({ result: "WOKE" });
  });

  // CONTROL. A resumed CLI whose background job was killed with it says so before its first prompt (measured on 2.1.355):
  // the notice, `init` and an empty result, 0.6 s after its start. That is no turn to tell the chat about.
  it("is not what a process prints that this prompt has just started", async () => {
    const { w, feed, written } = idleWorker();
    // biome-ignore lint/suspicious/noExplicitAny: test reaches private worker state
    const wAny = w as any;
    const { proc } = wAny;
    Object.assign(wAny, { proc: null, running: false });
    vi.spyOn(w, "start").mockImplementation(async () => {
      Object.assign(wAny, { proc, running: true });
    });
    const sent = w.send({ userText: "and now?", thinkLevel: "high" });
    await vi.waitFor(() => expect(written).toHaveLength(1));
    feed({ ...NOTICE, status: "stopped" }, INIT, { ...RESULT, num_turns: 0, result: "" });
    const { request_id } = JSON.parse(written[0]) as { request_id: string };
    feed({ type: "control_response", response: { subtype: "success", request_id } });
    await vi.waitFor(() => expect(written.join("")).toContain("and now?"));
    feed(INIT, ASSISTANT, { ...RESULT, result: "NOW" });
    await expect(sent).resolves.toMatchObject({ result: "NOW" });
    expect(wakes).toHaveLength(0);
  });

  it("refuses a take for another turn's id", async () => {
    const { w, feed } = idleWorker();
    feed(INIT, ASSISTANT, RESULT);
    await expect(w.takeUnpromptedTurn({ id: "bgt-other" })).rejects.toThrow(/no unprompted turn/);
    expect(w.unpromptedTurn()).not.toBeNull();
  });
});

describe("busy while the CLI still owns work", () => {
  it("counts live background tasks as busy, so the pool's sweep leaves the worker alone", () => {
    const { w, feed } = idleWorker();
    expect(w.isBusy()).toBe(false);
    feed(BG_STARTED);
    expect(w.isBusy()).toBe(true);
    feed(BG_NONE);
    expect(w.isBusy()).toBe(false);
  });

  it("stays busy while a finished turn waits for its run, and lets go after the keep window", () => {
    vi.useFakeTimers();
    const { w, feed } = idleWorker();
    feed(INIT, ASSISTANT, RESULT);
    expect(w.isBusy()).toBe(true);
    vi.advanceTimersByTime(UNPROMPTED_KEEP_MS + 1);
    expect(w.isBusy()).toBe(false);
  });

  it("forgets the background tasks and the held turn when the child exits", () => {
    const { w, feed } = idleWorker();
    feed(BG_STARTED, INIT, ASSISTANT);
    // biome-ignore lint/suspicious/noExplicitAny: test reaches private worker state
    (w as any).onExit(0, null, null);
    expect(w.unpromptedTurn()).toBeNull();
    expect(w.isBusy()).toBe(false);
  });
});

describe("silent background task receipts", () => {
  const assistant = {
    ...ASSISTANT,
    message: {
      role: "assistant",
      id: "msg-1",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "NO_REPLY" }],
    },
  };
  const stream = (event: object) => ({ type: "stream_event", session_id: "s", event });
  const start = stream({ type: "message_start", message: { id: "msg-1" } });
  const stop = stream({ type: "message_delta", delta: { stop_reason: "end_turn" } });
  const noStop = { ...assistant, message: { ...assistant.message, stop_reason: null } };
  const result = { ...RESULT, result: "NO_REPLY" };
  const slot = Symbol.for("openclaw.promptLedger.backgroundNoReply");
  const registry = globalThis as Record<symbol, unknown>;
  const record = vi.fn();
  const previous = registry[slot];
  beforeEach(() => {
    record.mockClear();
    registry[slot] = record;
  });
  afterEach(() => {
    registry[slot] = previous;
  });

  it("binds a silent result to its own acknowledged wake even when the ack comes last", async () => {
    const { w, feed } = idleWorker();
    let acknowledge!: () => void;
    const ack = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    setUnpromptedWakeSender(async (req) => {
      wakes.push(req);
      await ack;
    });
    feed(NOTICE, INIT, assistant, result);
    expect(record).not.toHaveBeenCalled();
    acknowledge();
    await vi.waitFor(() => expect(record).toHaveBeenCalledWith(wakes[0]));
    expect(record).toHaveBeenCalledTimes(1);
    expect(w.unpromptedTurn()?.finished).toBe(true);
    await expect(w.takeUnpromptedTurn({ id: w.unpromptedTurn()?.id ?? "" })).resolves.toEqual(
      result,
    );
  });

  it("accepts a top-level end_turn delta after the wake ack", async () => {
    const { feed } = idleWorker();
    feed(NOTICE, INIT);
    await new Promise((resolve) => setImmediate(resolve));
    feed(
      start,
      stream({ type: "content_block_delta", delta: { type: "text_delta", text: "NO_REPLY" } }),
      noStop,
      stop,
      stream({ type: "message_stop" }),
      result,
    );
    await vi.waitFor(() => expect(record).toHaveBeenCalledWith(wakes[0]));
  });

  it("does not interrupt delivery or issue a receipt on malformed stdout", async () => {
    const { w, feed } = idleWorker();
    feed(NOTICE, INIT, Object("bad line"), assistant, result);
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.unpromptedTurn()?.finished).toBe(true);
    expect(record).not.toHaveBeenCalled();
  });

  it("keeps ordinary, ambiguous, failed and unfinished wakes eligible for recovery", async () => {
    for (const lines of [
      [NOTICE, INIT, ASSISTANT, RESULT],
      [{ ...NOTICE, session_id: "other" }, INIT, assistant, result],
      [{ ...NOTICE, session_id: undefined }, INIT, assistant, result],
      [{ ...NOTICE, parent_tool_use_id: "child" }, INIT, assistant, result],
      [NOTICE, INIT, { ...assistant, parent_tool_use_id: "child" }, result],
      [NOTICE, INIT, noStop, result],
      [NOTICE, INIT, { type: "user" }, assistant, result],
      [NOTICE, INIT, INIT, assistant, result],
      [NOTICE, INIT, NOTICE, assistant, result],
      [BG_STARTED, NOTICE, INIT, assistant, result],
      [NOTICE, INIT, BG_STARTED, BG_NONE, assistant, result],
      [NOTICE, INIT, { type: "system", subtype: "task_started" }, assistant, result],
      [NOTICE, INIT, start, stop, start, noStop, result],
      [
        NOTICE,
        INIT,
        stream({ type: "message_start", message: { id: "other" } }),
        assistant,
        result,
      ],
      [NOTICE, INIT, start, stream({ type: "error" }), assistant, result],
      [
        NOTICE,
        INIT,
        start,
        stream({ type: "content_block_delta", delta: { type: "text_delta", text: "an answer" } }),
        assistant,
        result,
      ],
      [
        NOTICE,
        INIT,
        start,
        stream({ type: "content_block_start", content_block: { type: "tool_use" } }),
        assistant,
        result,
      ],
      [
        NOTICE,
        INIT,
        start,
        assistant,
        stream({ type: "message_delta", delta: { stop_reason: "max_tokens" } }),
        result,
      ],
      [NOTICE, INIT, ASSISTANT, result],
      [NOTICE, INIT, assistant, RESULT],
      [NOTICE, INIT, assistant],
      [NOTICE, INIT, result],
      [NOTICE, INIT, assistant, { ...result, is_error: true }],
      [NOTICE, INIT, assistant, { ...result, subtype: "error" }],
      [NOTICE, INIT, assistant, { ...result, session_id: "other" }],
      [NOTICE, INIT, assistant, { ...result, num_turns: 2 }],
      [NOTICE, INIT, ASSISTANT, assistant, result],
      [
        NOTICE,
        INIT,
        { ...assistant, message: { ...assistant.message, stop_reason: "tool_use" } },
        result,
      ],
      [NOTICE, NOTICE, INIT, assistant, result],
      [INIT, assistant, result],
      [{ ...NOTICE, status: "failed" }, INIT, assistant, result],
    ]) {
      idleWorker().feed(...lines);
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(record).not.toHaveBeenCalled();
  });
});

describe("the wake message", () => {
  it("names the tasks that finished and carries the turn id", () => {
    const msg = buildUnpromptedWakeMessage({
      id: "bgt-abc-1",
      notices: [{ taskId: "t1", status: "completed", description: "pnpm test" }],
      liveTasks: [],
    });
    expect(msg.startsWith("⟦AGENT:")).toBe(true);
    expect(msg).toContain("pnpm test");
    expect(msg).toContain("completed");
    expect(parseUnpromptedWakeMarker(msg)).toBe("bgt-abc-1");
  });

  it("names the live watch when no task finished (a Monitor event)", () => {
    const msg = buildUnpromptedWakeMessage({
      id: "bgt-abc-2",
      notices: [],
      liveTasks: ["tail the build log"],
    });
    expect(msg).toContain("tail the build log");
  });

  it("finds no marker in an ordinary prompt", () => {
    expect(parseUnpromptedWakeMarker("please continue [bg-turn]")).toBeNull();
  });
});

describe("a wake that reaches a live turn", () => {
  it("is refused while its turn is still kept, so it runs as its own turn and takes it", () => {
    const { w, feed, written } = idleWorker();
    feed(INIT, ASSISTANT, RESULT);
    const id = w.unpromptedTurn()?.id ?? "";
    // biome-ignore lint/suspicious/noExplicitAny: a live turn of ours
    (w as any).currentTurn = { resolve: () => {}, reject: () => {}, aborted: false };
    expect(w.steer(`⟦AGENT:⏱ Background⟧ x [bg-turn ${id}]`)).toBe(false);
    expect(written).toHaveLength(0);
  });

  it("is swallowed when its turn was already joined, and nothing reaches the CLI", () => {
    const { w, written } = idleWorker();
    // biome-ignore lint/suspicious/noExplicitAny: a live turn of ours
    (w as any).currentTurn = { resolve: () => {}, reject: () => {}, aborted: false };
    expect(w.steer("⟦AGENT:⏱ Background⟧ x [bg-turn bgt-gone-1]")).toBe(true);
    expect(written).toHaveLength(0);
    expect(w.steer("an ordinary aside")).toBe(true);
    expect(written).toHaveLength(1);
  });
});
