import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFERRED_MAX_PENDING, pendingDeferredJobs } from "./deferred-queue.js";
import {
  TRAJECTORY_RUNTIME_EVENT_MAX_BYTES,
  createTrajectoryRuntimeRecorder,
  resolveTrajectoryPointerOpenFlags,
  resolveTrajectoryPointerFilePath,
  resolveTrajectoryFilePath,
  toTrajectoryToolDefinitions,
} from "./runtime.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-trajectory-runtime-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("trajectory runtime", () => {
  it("resolves a session-adjacent trajectory file by default", () => {
    expect(
      resolveTrajectoryFilePath({
        sessionFile: "/tmp/session.jsonl",
        sessionId: "session-1",
      }),
    ).toBe("/tmp/session.trajectory.jsonl");
  });

  it("sanitizes session ids when resolving an override directory", () => {
    expect(
      resolveTrajectoryFilePath({
        env: { OPENCLAW_TRAJECTORY_DIR: "/tmp/traces" },
        sessionId: "../evil/session",
      }),
    ).toBe("/tmp/traces/___evil_session.jsonl");
  });

  it("records sanitized runtime events by default", async () => {
    const writes: string[] = [];
    const recorder = createTrajectoryRuntimeRecorder({
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      sessionFile: "/tmp/session.jsonl",
      provider: "openai",
      modelId: "gpt-5.4",
      modelApi: "responses",
      workspaceDir: "/tmp/workspace",
      writer: {
        filePath: "/tmp/session.trajectory.jsonl",
        write: (line) => {
          writes.push(line);
        },
        flush: async () => undefined,
      },
    });

    expect(recorder).not.toBeNull();
    recorder?.recordEvent("context.compiled", {
      systemPrompt: "system prompt",
      headers: [{ name: "Authorization", value: "Bearer sk-test-secret-token" }],
      command: "curl -H 'Authorization: Bearer sk-other-secret-token'",
      tools: toTrajectoryToolDefinitions([
        { name: "z-tool", parameters: { z: 1 } },
        { name: "a-tool", description: "alpha", parameters: { a: 1 } },
        { name: " ", description: "ignored" },
      ]),
    });

    await recorder?.flush();
    expect(writes).toHaveLength(1);
    const parsed = JSON.parse(writes[0]);
    expect(parsed.type).toBe("context.compiled");
    expect(parsed.source).toBe("runtime");
    expect(parsed.sessionId).toBe("session-1");
    expect(parsed.data.tools).toEqual([
      { name: "a-tool", description: "alpha", parameters: { a: 1 } },
      { name: "z-tool", parameters: { z: 1 } },
    ]);
    expect(JSON.stringify(parsed.data)).not.toContain("sk-test-secret-token");
    expect(JSON.stringify(parsed.data)).not.toContain("sk-other-secret-token");
  });

  it("truncates events that exceed the runtime event byte limit", async () => {
    const writes: string[] = [];
    const recorder = createTrajectoryRuntimeRecorder({
      sessionId: "session-1",
      sessionFile: "/tmp/session.jsonl",
      writer: {
        filePath: "/tmp/session.trajectory.jsonl",
        write: (line) => {
          writes.push(line);
        },
        flush: async () => undefined,
      },
    });

    recorder?.recordEvent("context.compiled", {
      prompt: "x".repeat(TRAJECTORY_RUNTIME_EVENT_MAX_BYTES + 1),
    });

    await recorder?.flush();
    expect(writes).toHaveLength(1);
    const parsed = JSON.parse(writes[0]);
    expect(parsed.data).toMatchObject({
      truncated: true,
      reason: "trajectory-event-size-limit",
    });
    expect(Buffer.byteLength(writes[0], "utf8")).toBeLessThanOrEqual(
      TRAJECTORY_RUNTIME_EVENT_MAX_BYTES + 1,
    );
  });

  it("writes a session-adjacent pointer when using an override directory", () => {
    const tmpDir = makeTempDir();
    const sessionFile = path.join(tmpDir, "session.jsonl");
    const trajectoryDir = path.join(tmpDir, "traces");
    const recorder = createTrajectoryRuntimeRecorder({
      env: { OPENCLAW_TRAJECTORY_DIR: trajectoryDir },
      sessionId: "session-1",
      sessionFile,
      writer: {
        filePath: path.join(trajectoryDir, "session-1.jsonl"),
        write: () => undefined,
        flush: async () => undefined,
      },
    });

    expect(recorder).not.toBeNull();
    const pointer = JSON.parse(
      fs.readFileSync(resolveTrajectoryPointerFilePath(sessionFile), "utf8"),
    ) as { runtimeFile?: string };
    expect(pointer.runtimeFile).toBe(path.join(trajectoryDir, "session-1.jsonl"));
  });

  it("keeps pointer write flags usable when O_NOFOLLOW is unavailable", () => {
    expect(
      resolveTrajectoryPointerOpenFlags({
        O_CREAT: 0x01,
        O_TRUNC: 0x02,
        O_WRONLY: 0x04,
      }),
    ).toBe(0x07);
  });

  it("does not record runtime events when explicitly disabled", () => {
    const recorder = createTrajectoryRuntimeRecorder({
      env: {
        OPENCLAW_TRAJECTORY: "0",
      },
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      sessionFile: "/tmp/session.jsonl",
      writer: {
        filePath: "/tmp/session.trajectory.jsonl",
        write: () => undefined,
        flush: async () => undefined,
      },
    });

    expect(recorder).toBeNull();
  });
});

// Planted fakes (FAKE marker): a provider key that only the detector pass can mask.
const FAKE_KEY = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE";

function makeRecorder(sessionId: string, writes: string[]) {
  const recorder = createTrajectoryRuntimeRecorder({
    sessionId,
    sessionFile: `/tmp/${sessionId}.jsonl`,
    writer: {
      filePath: `/tmp/${sessionId}.trajectory.jsonl`,
      write: (line) => {
        writes.push(line);
      },
      flush: async () => undefined,
    },
  });
  if (!recorder) {
    throw new Error("recorder expected");
  }
  return recorder;
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("trajectory runtime: the detector pass runs after the call returns", () => {
  it("writes nothing inside recordEvent, and the written line never holds the key", async () => {
    const writes: string[] = [];
    const recorder = makeRecorder("defer-1", writes);
    recorder.recordEvent("tool.result", { text: `the key is ${FAKE_KEY} ok` });
    expect(writes).toHaveLength(0);
    expect(pendingDeferredJobs()).toBeGreaterThan(0);
    await recorder.flush();
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toContain("FAKEFAKE");
    expect(writes[0]).toContain("<redacted:d2-anthropic>");
  });

  it("runs by itself on a later tick, with no flush", async () => {
    const writes: string[] = [];
    const recorder = makeRecorder("defer-2", writes);
    recorder.recordEvent("tool.result", { text: `k ${FAKE_KEY}` });
    await tick();
    await tick();
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toContain("FAKEFAKE");
  });

  it("keeps the order of the events: two recorders, big and small events mixed, flushes in between", async () => {
    const writesA: string[] = [];
    const writesB: string[] = [];
    const a = makeRecorder("order-a", writesA);
    const b = makeRecorder("order-b", writesB);
    const big = `${"filler text ".repeat(9000)} ${FAKE_KEY}`;
    for (let i = 0; i < 60; i += 1) {
      (i % 2 === 0 ? a : b).recordEvent("e", { n: i, text: i % 3 === 0 ? big : "small" });
      (i % 5 === 0 ? b : a).recordEvent("e", { n: 1000 + i, text: i % 4 === 0 ? big : "tiny" });
      if (i === 20) {
        await a.flush();
      }
      if (i === 40) {
        await tick();
      }
    }
    await a.flush();
    await b.flush();
    for (const writes of [writesA, writesB]) {
      const seqs = writes.map((line) => (JSON.parse(line) as { seq: number }).seq);
      expect(seqs).toEqual([...seqs].toSorted((x, y) => x - y));
      expect(new Set(seqs).size).toBe(seqs.length);
      expect(writes.join("")).not.toContain("FAKEFAKE");
    }
    expect(writesA.length + writesB.length).toBe(120);
  });

  it("is not changed by the caller changing its object after recordEvent", async () => {
    const writes: string[] = [];
    const recorder = makeRecorder("defer-3", writes);
    const payload = { text: "before", nested: { list: ["one"] } };
    recorder.recordEvent("e", payload);
    payload.text = "after";
    payload.nested.list.push("two");
    await recorder.flush();
    const parsed = JSON.parse(writes[0]) as { data: typeof payload };
    expect(parsed.data).toEqual({ text: "before", nested: { list: ["one"] } });
  });

  it("drops no event and keeps the order when the queue is full (back-pressure)", async () => {
    const writes: string[] = [];
    const recorder = makeRecorder("defer-4", writes);
    const total = DEFERRED_MAX_PENDING * 2 + 7;
    for (let i = 0; i < total; i += 1) {
      recorder.recordEvent("e", { i, text: `k ${FAKE_KEY}` });
    }
    expect(pendingDeferredJobs()).toBeLessThanOrEqual(DEFERRED_MAX_PENDING);
    await recorder.flush();
    expect(writes).toHaveLength(total);
    const seqs = writes.map((line) => (JSON.parse(line) as { seq: number }).seq);
    expect(seqs).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    expect(writes.join("")).not.toContain("FAKEFAKE");
  });

  it("gives the event loop back between big events (not all in one tick)", async () => {
    const writes: string[] = [];
    const recorder = makeRecorder("defer-5", writes);
    const big = `${"filler text ".repeat(8000)} ${FAKE_KEY}`;
    const total = 200;
    for (let i = 0; i < total; i += 1) {
      recorder.recordEvent("e", { i, text: big });
    }
    await tick();
    expect(writes.length).toBeLessThan(total);
    await recorder.flush();
    expect(writes).toHaveLength(total);
  });

  it("writes the marker, never the raw text, when the detector pass fails", async () => {
    // Fresh modules behind a mock: this config shares modules between test files, so a mock at the top of the
    // file would not reach a payload-redaction module another file had already loaded.
    vi.resetModules();
    vi.doMock("../secret-keeper/api.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../secret-keeper/api.js")>();
      return {
        ...actual,
        redactText: () => {
          throw new Error("detector pass failed on purpose");
        },
      };
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const writes: string[] = [];
    try {
      const fresh = await import("./runtime.js");
      const recorder = fresh.createTrajectoryRuntimeRecorder({
        sessionId: "defer-6",
        sessionFile: "/tmp/defer-6.jsonl",
        writer: {
          filePath: "/tmp/defer-6.trajectory.jsonl",
          write: (line) => {
            writes.push(line);
          },
          flush: async () => undefined,
        },
      });
      recorder?.recordEvent("e", { text: `k ${FAKE_KEY}`, other: "plain" });
      await recorder?.flush();
    } finally {
      vi.doUnmock("../secret-keeper/api.js");
      vi.resetModules();
      error.mockRestore();
    }
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toContain("FAKEFAKE");
    expect(writes[0]).toContain("<redacted:detector-failed>");
  });
});
