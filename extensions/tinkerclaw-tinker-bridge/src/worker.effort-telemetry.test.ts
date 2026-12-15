import type { EventEmitter } from "node:events";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-13 (Thalamus role review L2, findings 2, 6, 7). The effort lane is TELEMETRY on top of develop's effort
// control (worker.effort-parity.test.ts proves the control is develop's). These tests pin the telemetry: one record per
// turn bound to its run, a late answer booked "late" on its own turn and never changing what the worker stores, an
// in-flight request at a detach booked "unknown" (only a real exit is "child-died"), a replayed answer logged
// "orphan-late", and a bounded, expiring, metadata-only watch for late answers.

type FakeStream = EventEmitter & { writes: string[] };
type FakeChild = EventEmitter & {
  pid: number | undefined;
  stdin: FakeStream;
  stdout: FakeStream;
  stderr: FakeStream;
};

const harness = vi.hoisted(() => ({
  children: [] as FakeChild[],
  info: [] as string[],
}));

vi.mock("openclaw/plugin-sdk/runtime-env", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/runtime-env")>(
    "openclaw/plugin-sdk/runtime-env",
  );
  return {
    ...actual,
    createSubsystemLogger: () => ({
      info: (line: string) => harness.info.push(line),
      warn: () => {},
      error: () => {},
      debug: () => {},
    }),
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: Emitter } = await import("node:events");
  const stream = (): FakeStream => {
    const writes: string[] = [];
    return Object.assign(new Emitter(), {
      writes,
      setEncoding: () => undefined,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
      end: () => undefined,
    });
  };
  return {
    ...actual,
    spawn: () => {
      const child: FakeChild = Object.assign(new Emitter(), {
        pid: 4242,
        stdin: stream(),
        stdout: stream(),
        stderr: stream(),
        kill: () => true,
      });
      harness.children.push(child);
      return child;
    },
  };
});

vi.mock("./moral-code-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./moral-code-delivery.js")>()),
  resolveCorePluginDir: () => "/nonexistent/tinkerclaw-core-fixture",
  readMaterializedMoralCode: () => "",
}));

vi.mock("./prompt-loader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./prompt-loader.js")>()),
  loadPromptFile: () => "",
}));

vi.mock("./session-map.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-map.js")>()),
  setResumeSessionId: () => undefined,
}));

import type { EffortRecord, LateEffortWatch } from "./effort-handshake.js";
import { setSystemdUnitAnswerForTest } from "./systemd-run.js";
import {
  ClaudeCodeWorker,
  EFFORT_CONTROL_TIMEOUT_MS,
  EFFORT_LATE_WATCH_CAP,
  EFFORT_LATE_WATCH_TTL_MS,
  type WorkerEvent,
} from "./worker.js";

type SentLine = {
  type: string;
  request_id?: string;
  request?: { subtype?: string; settings?: unknown };
};

const RESULT = {
  type: "result",
  subtype: "success",
  session_id: "s",
  is_error: false,
  num_turns: 1,
  result: "ok",
};

beforeEach(() => {
  setSystemdUnitAnswerForTest(true);
  harness.children.length = 0;
  harness.info.length = 0;
});

afterEach(() => {
  setSystemdUnitAnswerForTest(null);
  vi.useRealTimers();
});

const sent = (child: FakeChild): SentLine[] =>
  child.stdin.writes.map((w) => JSON.parse(w) as SentLine);
const reqIds = (child: FakeChild, subtype: string): Array<string | undefined> =>
  sent(child)
    .filter((l) => l.request?.subtype === subtype)
    .map((l) => l.request_id);
const kinds = (child: FakeChild, from = 0): string[] =>
  sent(child)
    .slice(from)
    .map((l) => (l.type === "user" ? "user" : String(l.request?.subtype)));
const emit = (child: FakeChild, line: object): void => {
  child.stdout.emit("data", `${JSON.stringify(line)}\n`);
};
const answer = (
  child: FakeChild,
  requestId: string | undefined,
  response: object = {},
  subtype = "success",
): void =>
  emit(child, {
    type: "control_response",
    response: { subtype, request_id: requestId, response },
  });
const readBack = (child: FakeChild, requestId: string | undefined, effort: string | null): void =>
  answer(child, requestId, { applied: { effort, ultracode: false } });
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setImmediate(r));
  }
};
const appliedOf = (w: ClaudeCodeWorker): unknown =>
  (w as unknown as { appliedEffort: unknown }).appliedEffort;
const watchOf = (w: ClaudeCodeWorker): LateEffortWatch =>
  (w as unknown as { lateWatch: LateEffortWatch }).lateWatch;

function adaptive(): {
  w: ClaudeCodeWorker;
  seen: unknown[];
  recs: EffortRecord[];
  onEffort: (r: EffortRecord) => void;
} {
  const w = new ClaudeCodeWorker({
    sessionKey: "tinker-sp-telemetry",
    cwd: os.tmpdir(),
    model: "claude-opus-5-5",
  });
  const seen: unknown[] = [];
  w.on("stream_line", (e: WorkerEvent) => {
    if (e.type === "stream_line") {
      seen.push(e.line);
    }
  });
  const recs: EffortRecord[] = [];
  return { w, seen, recs, onEffort: (r) => recs.push(r) };
}

describe("effort telemetry on develop's control", () => {
  it("books one applied record with the CLI's read-back on the turn's run; answers never reach the stream", async () => {
    const { w, seen, recs, onEffort } = adaptive();
    const turn = w.send({
      userText: "hello",
      runId: "run-1",
      thinkLevel: "low",
      thinkSource: "thalamus",
      onEffort,
    });
    await settle();
    const child = harness.children[0];
    const [apply] = reqIds(child, "apply_flag_settings");
    answer(child, apply);
    await settle();
    readBack(child, reqIds(child, "get_settings")[0], "low");
    emit(child, RESULT);
    await turn;
    expect(seen).toEqual([RESULT]);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      phase: "effort",
      turnRunId: "run-1",
      requestId: apply,
      selected: { level: "low", ultracode: false, source: "thalamus" },
      sent: true,
      applied: { effort: "low", ultracode: false },
      outcome: "applied",
    });
    expect(typeof recs[0].latencyMs).toBe("number");
    expect(harness.info.filter((l) => l.startsWith("[effort] turn=run-1 "))).toHaveLength(1);
  });

  it("a turn that sends nothing records the CLI's last read-back, not the worker's books", async () => {
    const { w, recs, onEffort } = adaptive();
    const one = w.send({ userText: "one", runId: "r1", thinkLevel: "high", onEffort });
    await settle();
    const child = harness.children[0];
    answer(child, reqIds(child, "apply_flag_settings")[0]);
    await settle();
    readBack(child, reqIds(child, "get_settings")[0], "medium"); // the CLI says medium
    emit(child, RESULT);
    await one;
    // The books keep the asked value (develop), so the next `high` turn sends nothing...
    expect(appliedOf(w)).toEqual({ effortLevel: "high", ultracode: false });
    const from = child.stdin.writes.length;
    const two = w.send({ userText: "two", runId: "r2", thinkLevel: "high", onEffort });
    expect(kinds(child, from)).toEqual(["user"]);
    emit(child, RESULT);
    await two;
    // ...and its record says what the CLI last said it runs.
    expect(recs.at(-1)).toEqual({
      phase: "effort",
      turnRunId: "r2",
      requestId: null,
      selected: { level: "high", ultracode: false, source: null },
      sent: false,
      applied: { effort: "medium", ultracode: false },
      outcome: "unchanged",
      latencyMs: null,
    });
  });

  it("finding 6: after a host-default reset the next unchanged turn keeps the host level the CLI named, not null", async () => {
    const { w, recs, onEffort } = adaptive();
    const one = w.send({ userText: "one", thinkLevel: "high" });
    await settle();
    const child = harness.children[0];
    answer(child, reqIds(child, "apply_flag_settings")[0]);
    await settle();
    emit(child, RESULT);
    await one;
    const two = w.send({ userText: "two", runId: "reset", onEffort });
    await settle();
    answer(child, reqIds(child, "apply_flag_settings")[1]);
    await settle();
    readBack(child, reqIds(child, "get_settings")[1], "high");
    emit(child, RESULT);
    await two;
    const three = w.send({ userText: "three", runId: "after", onEffort });
    emit(child, RESULT);
    await three;
    expect(recs.map((r) => [r.turnRunId, r.outcome, r.applied])).toEqual([
      ["reset", "applied", { effort: "high", ultracode: false }],
      ["after", "unchanged", { effort: "high", ultracode: false }],
    ]);
  });

  it("a refusal is one refused record with its latency", async () => {
    const { w, recs, onEffort } = adaptive();
    const turn = w.send({ userText: "one", runId: "rf", thinkLevel: "max", onEffort });
    await settle();
    const child = harness.children[0];
    answer(child, reqIds(child, "apply_flag_settings")[0], {}, "error");
    await settle();
    emit(child, RESULT);
    await turn;
    expect(recs.map((r) => [r.turnRunId, r.outcome, r.applied, typeof r.latencyMs])).toEqual([
      ["rf", "refused", null, "number"],
    ]);
  });

  it("a timeout, then a late answer after the next turn began: booked late on ITS turn, books unchanged, next turn still resends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { w, recs, onEffort } = adaptive();
    const a = w.send({ userText: "a", runId: "run-A", thinkLevel: "xhigh", onEffort });
    await settle();
    const child = harness.children[0];
    await vi.advanceTimersByTimeAsync(EFFORT_CONTROL_TIMEOUT_MS);
    await settle();
    expect(recs.map((r) => [r.turnRunId, r.outcome])).toEqual([["run-A", "timeout"]]);
    emit(child, RESULT);
    await a;
    // B asks the same level: unknown, so it sends again and waits, exactly as develop.
    const from = child.stdin.writes.length;
    const b = w.send({ userText: "b", runId: "run-B", thinkLevel: "xhigh", onEffort });
    await settle();
    expect(kinds(child, from)).toEqual(["apply_flag_settings"]);
    await vi.advanceTimersByTimeAsync(3_000);
    const [applyA, applyB] = reqIds(child, "apply_flag_settings");
    answer(child, applyA); // A's late answer, 8 s after its write
    await settle();
    expect(appliedOf(w)).toBe("unknown");
    expect(kinds(child, from)).toEqual(["apply_flag_settings"]); // B is still held: A's answer is not B's
    expect(recs.map((r) => [r.turnRunId, r.outcome, r.latencyMs])).toEqual([
      ["run-A", "timeout", null],
      ["run-A", "late", EFFORT_CONTROL_TIMEOUT_MS + 3_000],
    ]);
    answer(child, applyB);
    await settle();
    expect(kinds(child, from)).toEqual(["apply_flag_settings", "get_settings", "user"]);
    readBack(child, reqIds(child, "get_settings")[0], "xhigh");
    emit(child, RESULT);
    await b;
    expect(recs.at(-1)).toMatchObject({ turnRunId: "run-B", outcome: "applied" });
    expect(watchOf(w).size).toBe(0);
  });

  it("finding 6: an apply in flight when the gateway detaches the unit is booked unknown, not child-died", async () => {
    const { w, recs, onEffort } = adaptive();
    w.send({ userText: "one", runId: "run-d", thinkLevel: "high", onEffort }).catch(
      () => undefined,
    ); // the test abandons this turn
    await settle();
    // The file transport: a unit that outlives this gateway. A stub channel is enough for detach().
    (w as unknown as { channel: unknown }).channel = {
      unit: "tinker-test-unit",
      detach: () => undefined,
    };
    w.detach();
    await settle();
    expect(recs.map((r) => [r.turnRunId, r.outcome, r.applied])).toEqual([
      ["run-d", "unknown", null],
    ]);
  });

  it("only a real exit with the apply in flight is child-died; a timed-out turn whose child then exits gets no late record", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const one = adaptive();
    one.w
      .send({ userText: "x", runId: "run-x", thinkLevel: "high", onEffort: one.onEffort })
      .catch(() => undefined); // the test abandons this turn
    await settle();
    harness.children[0].emit("exit", null, "SIGKILL");
    await settle();
    expect(one.recs.map((r) => [r.turnRunId, r.outcome])).toEqual([["run-x", "child-died"]]);

    const two = adaptive();
    two.w
      .send({ userText: "y", runId: "run-y", thinkLevel: "high", onEffort: two.onEffort })
      .catch(() => undefined); // the test abandons this turn
    await settle();
    await vi.advanceTimersByTimeAsync(EFFORT_CONTROL_TIMEOUT_MS);
    await settle();
    const child = harness.children[1];
    child.emit("exit", null, "SIGKILL");
    await settle();
    expect(two.recs.map((r) => [r.turnRunId, r.outcome])).toEqual([["run-y", "timeout"]]);
    expect(watchOf(two.w).size).toBe(0);
  });

  it("finding 6: an answer this process has no request for (a replay after a restart) is logged orphan-late with its age", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_800_000_000_000);
    const { w } = adaptive();
    const turn = w.send({ userText: "one" });
    await settle();
    const child = harness.children[0];
    const oldId = `tc-${(1_800_000_000_000 - 3_600_000).toString(36)}-1`;
    answer(child, oldId);
    expect(harness.info.filter((l) => l.includes("orphan-late"))).toEqual([
      expect.stringContaining(`orphan-late control_response ${oldId} sent 3600000 ms ago`),
    ]);
    emit(child, RESULT);
    await turn;
  });

  it("finding 7: the late watch is capped per child; an eviction is one journal line and changes no write", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { w, onEffort } = adaptive();
    const n = EFFORT_LATE_WATCH_CAP + 2;
    for (let i = 0; i < n; i++) {
      const turn = w.send({ userText: `t${i}`, runId: `run-${i}`, thinkLevel: "high", onEffort });
      await settle();
      await vi.advanceTimersByTimeAsync(EFFORT_CONTROL_TIMEOUT_MS);
      await settle();
      emit(harness.children[0], RESULT);
      await turn;
    }
    const child = harness.children[0];
    // Develop's writes: each unconfirmed turn sends again, then its prompt.
    expect(kinds(child)).toEqual(
      Array.from({ length: n }, () => ["apply_flag_settings", "user"]).flat(),
    );
    expect(watchOf(w).size).toBe(EFFORT_LATE_WATCH_CAP);
    expect(
      harness.info.filter((l) => l.includes(`expired (cap ${EFFORT_LATE_WATCH_CAP})`)),
    ).toHaveLength(2);
  });

  it("finding 7: an expiry is recorded and the next turn's writes and books are develop's", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { w, recs, onEffort } = adaptive();
    const one = w.send({ userText: "one", runId: "run-e", thinkLevel: "high", onEffort });
    await settle();
    const child = harness.children[0];
    await vi.advanceTimersByTimeAsync(EFFORT_CONTROL_TIMEOUT_MS);
    await settle();
    emit(child, RESULT);
    await one;
    expect(watchOf(w).size).toBe(1);
    await vi.advanceTimersByTimeAsync(EFFORT_LATE_WATCH_TTL_MS);
    expect(watchOf(w).size).toBe(0);
    expect(harness.info.filter((l) => l.includes("expired (120000 ms)"))).toEqual([
      expect.stringContaining("apply request"),
    ]);
    expect(appliedOf(w)).toBe("unknown");
    // The answer after the expiry is an orphan: logged, nothing booked.
    answer(child, reqIds(child, "apply_flag_settings")[0]);
    expect(recs.map((r) => r.outcome)).toEqual(["timeout"]);
    const from = child.stdin.writes.length;
    const two = w.send({ userText: "two", thinkLevel: "high" });
    await settle();
    expect(kinds(child, from)).toEqual(["apply_flag_settings"]);
    answer(child, reqIds(child, "apply_flag_settings")[1]);
    await settle();
    expect(kinds(child, from)).toEqual(["apply_flag_settings", "get_settings", "user"]);
    expect(appliedOf(w)).toEqual({ effortLevel: "high", ultracode: false });
    emit(child, RESULT);
    await two;
  });

  it("finding 7: what the watch keeps is metadata only, never the turn's params or prompt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { w, onEffort } = adaptive();
    const secret = "PROMPT-TEXT-THAT-MUST-NOT-BE-KEPT";
    const turn = w.send({ userText: secret, runId: "run-m", thinkLevel: "high", onEffort });
    await settle();
    await vi.advanceTimersByTimeAsync(EFFORT_CONTROL_TIMEOUT_MS);
    await settle();
    emit(harness.children[0], RESULT);
    await turn;
    const kept = watchOf(w).snapshot();
    expect(kept).toEqual([
      {
        requestId: expect.any(String),
        kind: "apply",
        turnRunId: "run-m",
        sentAt: expect.any(Number),
      },
    ]);
    const handshakes = [...(w as unknown as { openHandshakes: Set<object> }).openHandshakes];
    expect(JSON.stringify({ kept, handshakes })).not.toContain(secret);
  });
});
