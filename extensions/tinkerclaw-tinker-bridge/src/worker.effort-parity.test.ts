import type { EventEmitter } from "node:events";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-13 (Thalamus role review, finding 2). While thalamus.rolePolicy.mode is not "enforce" the bridge's
// effort CONTROL must be develop's, byte for byte: when apply_flag_settings goes out, whether a turn's prompt is held
// for its answer and for how long, what the worker stores as appliedEffort (develop: the ASKED value on an ACK inside
// EFFORT_CONTROL_TIMEOUT_MS, "unknown" otherwise; the get_settings read-back is a diagnostic only), and when the next
// turn sends again. Everything the effort lane adds is telemetry and must not move any of it.
//
// These tests use only what develop's worker.ts already has (stdin writes and the private appliedEffort), so the
// same file runs against develop's worker.ts as the control and must pass there unchanged.

type FakeStream = EventEmitter & { writes: string[] };
type FakeChild = EventEmitter & {
  pid: number | undefined;
  stdin: FakeStream;
  stdout: FakeStream;
  stderr: FakeStream;
};

const harness = vi.hoisted(() => ({
  children: [] as FakeChild[],
}));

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

// A `system init` line binds the session for --resume on disk; these tests print one and must not write the real map.
vi.mock("./session-map.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-map.js")>()),
  setResumeSessionId: () => undefined,
}));

import { setSystemdUnitAnswerForTest } from "./systemd-run.js";
import { ClaudeCodeWorker, EFFORT_CONTROL_TIMEOUT_MS } from "./worker.js";

type SentLine = {
  type: string;
  request_id?: string;
  request?: { subtype?: string; settings?: unknown };
  message?: { content?: unknown };
};

const RESULT = {
  type: "result",
  subtype: "success",
  session_id: "s",
  is_error: false,
  num_turns: 1,
  result: "ok",
};
const INIT = { type: "system", subtype: "init", session_id: "s" };

beforeEach(() => {
  setSystemdUnitAnswerForTest(true);
  harness.children.length = 0;
});

afterEach(() => {
  setSystemdUnitAnswerForTest(null);
  vi.useRealTimers();
});

const sent = (child: FakeChild): SentLine[] =>
  child.stdin.writes.map((w) => JSON.parse(w) as SentLine);
/** Each stdin line as `apply:<level>` / `get_settings` / `user:<text>`, from index `from`. */
const tags = (child: FakeChild, from = 0): string[] =>
  sent(child)
    .slice(from)
    .map((l) => {
      if (l.type === "user") {
        return `user:${String(l.message?.content)}`;
      }
      if (l.request?.subtype === "apply_flag_settings") {
        const s = l.request.settings as { effortLevel: string | null; ultracode: boolean };
        return `apply:${s.effortLevel ?? "null"}${s.ultracode ? "+u" : ""}`;
      }
      return String(l.request?.subtype ?? l.type);
    });
const reqId = (child: FakeChild, subtype: string, nth = 0): string | undefined =>
  sent(child).filter((l) => l.request?.subtype === subtype)[nth]?.request_id;
const emit = (child: FakeChild, line: object): void => {
  child.stdout.emit("data", `${JSON.stringify(line)}\n`);
};
const ack = (child: FakeChild, requestId: string | undefined, response: object = {}): void =>
  emit(child, {
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response },
  });
const refuse = (child: FakeChild, requestId: string | undefined): void =>
  emit(child, {
    type: "control_response",
    response: { subtype: "error", request_id: requestId, error: "no such setting" },
  });
const readBack = (child: FakeChild, requestId: string | undefined, effort: string | null): void =>
  ack(child, requestId, { applied: { effort, ultracode: false } });
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setImmediate(r));
  }
};
const appliedOf = (worker: ClaudeCodeWorker): unknown =>
  (worker as unknown as { appliedEffort: unknown }).appliedEffort;

function worker(): ClaudeCodeWorker {
  return new ClaudeCodeWorker({
    sessionKey: "tinker-sp-parity",
    cwd: os.tmpdir(),
    model: "claude-opus-5-5",
  });
}

describe("effort control is develop's (shadow and off)", () => {
  it("fresh child, ACK in time: the prompt waits for the ACK, the read-back follows it, and the ASKED value is stored", async () => {
    const w = worker();
    const turn = w.send({ userText: "one", thinkLevel: "high" });
    await settle();
    const child = harness.children[0];
    // A fresh child (no `system init` yet) still holds its prompt for the ACK, as on develop.
    expect(tags(child)).toEqual(["apply:high"]);
    ack(child, reqId(child, "apply_flag_settings"));
    await settle();
    expect(tags(child)).toEqual(["apply:high", "get_settings", "user:one"]);
    expect(appliedOf(w)).toEqual({ effortLevel: "high", ultracode: false });
    // The CLI reads back medium: develop logs it and keeps the asked value.
    readBack(child, reqId(child, "get_settings"), "medium");
    await settle();
    expect(appliedOf(w)).toEqual({ effortLevel: "high", ultracode: false });
    emit(child, RESULT);
    await turn;

    // Review finding 2's sequence: another `high` turn sends nothing and is written in the same tick.
    let from = child.stdin.writes.length;
    const two = w.send({ userText: "two", thinkLevel: "high" });
    expect(tags(child, from)).toEqual(["user:two"]);
    emit(child, RESULT);
    await two;

    // The converse: `medium` is sent (develop does not trust the read-back), and waits for its ACK.
    from = child.stdin.writes.length;
    const three = w.send({ userText: "three", thinkLevel: "medium" });
    await settle();
    expect(tags(child, from)).toEqual(["apply:medium"]);
    ack(child, reqId(child, "apply_flag_settings", 1));
    await settle();
    expect(tags(child, from)).toEqual(["apply:medium", "get_settings", "user:three"]);
    expect(appliedOf(w)).toEqual({ effortLevel: "medium", ultracode: false });
    emit(child, RESULT);
    await three;
  });

  it("warm child (it printed system init), ACK in time: same order and same stored value", async () => {
    const w = worker();
    const warm = w.send({ userText: "warm" });
    await settle();
    const child = harness.children[0];
    emit(child, INIT);
    emit(child, RESULT);
    await warm;
    expect(tags(child)).toEqual(["user:warm"]);
    const from = child.stdin.writes.length;
    const turn = w.send({ userText: "go", thinkLevel: "low" });
    await settle();
    expect(tags(child, from)).toEqual(["apply:low"]);
    ack(child, reqId(child, "apply_flag_settings"));
    await settle();
    expect(tags(child, from)).toEqual(["apply:low", "get_settings", "user:go"]);
    expect(appliedOf(w)).toEqual({ effortLevel: "low", ultracode: false });
    emit(child, RESULT);
    await turn;
  });

  it("timeout: the prompt goes after exactly EFFORT_CONTROL_TIMEOUT_MS, no read-back, unknown, and a late ACK changes nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const w = worker();
    const turn = w.send({ userText: "one", thinkLevel: "xhigh" });
    await settle();
    const child = harness.children[0];
    await vi.advanceTimersByTimeAsync(EFFORT_CONTROL_TIMEOUT_MS - 1);
    await settle();
    expect(tags(child)).toEqual(["apply:xhigh"]);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(tags(child)).toEqual(["apply:xhigh", "user:one"]);
    expect(appliedOf(w)).toBe("unknown");
    // The late ACK: develop drops it; appliedEffort stays unknown and nothing more is written.
    ack(child, reqId(child, "apply_flag_settings"));
    await settle();
    expect(appliedOf(w)).toBe("unknown");
    expect(tags(child)).toEqual(["apply:xhigh", "user:one"]);
    emit(child, RESULT);
    await turn;

    // Unconfirmed: the same level is sent again, and waits again.
    const from = child.stdin.writes.length;
    const again = w.send({ userText: "again", thinkLevel: "xhigh" });
    await settle();
    expect(tags(child, from)).toEqual(["apply:xhigh"]);
    ack(child, reqId(child, "apply_flag_settings", 1));
    await settle();
    expect(tags(child, from)).toEqual(["apply:xhigh", "get_settings", "user:again"]);
    expect(appliedOf(w)).toEqual({ effortLevel: "xhigh", ultracode: false });
    emit(child, RESULT);
    await again;
  });

  it("an unanswered read-back after an ACK: the next identical turn sends nothing and is not held", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const w = worker();
    const turn = w.send({ userText: "one", thinkLevel: "high" });
    await settle();
    const child = harness.children[0];
    ack(child, reqId(child, "apply_flag_settings"));
    await settle();
    expect(tags(child)).toEqual(["apply:high", "get_settings", "user:one"]);
    await vi.advanceTimersByTimeAsync(EFFORT_CONTROL_TIMEOUT_MS + 1);
    await settle();
    emit(child, RESULT);
    await turn;
    expect(appliedOf(w)).toEqual({ effortLevel: "high", ultracode: false });
    const from = child.stdin.writes.length;
    const two = w.send({ userText: "two", thinkLevel: "high" });
    expect(tags(child, from)).toEqual(["user:two"]);
    emit(child, RESULT);
    await two;
  });

  it("a refusal: no read-back, unknown, and the next turn sends again", async () => {
    const w = worker();
    const turn = w.send({ userText: "one", thinkLevel: "high" });
    await settle();
    const child = harness.children[0];
    refuse(child, reqId(child, "apply_flag_settings"));
    await settle();
    expect(tags(child)).toEqual(["apply:high", "user:one"]);
    expect(appliedOf(w)).toBe("unknown");
    emit(child, RESULT);
    await turn;
    const from = child.stdin.writes.length;
    const two = w.send({ userText: "two", thinkLevel: "high" });
    await settle();
    expect(tags(child, from)).toEqual(["apply:high"]);
    ack(child, reqId(child, "apply_flag_settings", 1));
    await settle();
    emit(child, RESULT);
    await two;
  });

  it("a reset to the host's effort stores effortLevel null whatever the read-back says; the next unnamed turn sends nothing", async () => {
    const w = worker();
    const one = w.send({ userText: "one", thinkLevel: "high" });
    await settle();
    const child = harness.children[0];
    ack(child, reqId(child, "apply_flag_settings"));
    await settle();
    emit(child, RESULT);
    await one;
    let from = child.stdin.writes.length;
    const two = w.send({ userText: "two" });
    await settle();
    expect(tags(child, from)).toEqual(["apply:null"]);
    ack(child, reqId(child, "apply_flag_settings", 1));
    await settle();
    readBack(child, reqId(child, "get_settings", 1), "high");
    await settle();
    expect(appliedOf(w)).toEqual({ effortLevel: null, ultracode: false });
    emit(child, RESULT);
    await two;
    from = child.stdin.writes.length;
    const three = w.send({ userText: "three" });
    expect(tags(child, from)).toEqual(["user:three"]);
    emit(child, RESULT);
    await three;
  });
});
