import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSessionStore, type SessionEntry } from "../config/sessions.js";
import { callGateway } from "../gateway/call.js";
import { getAgentRunContext, resetAgentRunContextForTest } from "../infra/agent-events.js";
import { __testing as bridgeReattach, stopBridgeHeldTurn } from "../infra/bridge-reattach.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { resolveEmbeddedSessionLane } from "./embedded-agent-runner/lanes.js";
import {
  __setMainSessionRecoveryStateForTest,
  letCutTurnGoFirst,
  markRestartAbortedMainSessionsFromLocks,
  markRunningMainSessionsAsInterrupted,
  recoverRestartAbortedMainSessions,
  scheduleRestartAbortedMainSessionRecovery,
} from "./main-session-restart-recovery.js";
import type { SessionLockInspection } from "./session-write-lock.js";

vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn(async () => ({ runId: "run-resumed" })),
}));

let tmpDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-main-restart-recovery-"));
});

afterEach(async () => {
  bridgeReattach.reset();
  resetAgentRunContextForTest();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

async function makeSessionsDir(agentId = "main"): Promise<string> {
  const sessionsDir = path.join(tmpDir, "agents", agentId, "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });
  return sessionsDir;
}

async function writeStore(sessionsDir: string, store: Record<string, SessionEntry>): Promise<void> {
  await fs.writeFile(path.join(sessionsDir, "sessions.json"), JSON.stringify(store, null, 2));
}

async function writeTranscript(
  sessionsDir: string,
  sessionId: string,
  messages: unknown[],
): Promise<void> {
  const lines = messages.map((message) => JSON.stringify({ message })).join("\n");
  await fs.writeFile(path.join(sessionsDir, `${sessionId}.jsonl`), `${lines}\n`);
}

function cleanedLock(sessionsDir: string, sessionId: string): SessionLockInspection {
  return {
    lockPath: path.join(sessionsDir, `${sessionId}.jsonl.lock`),
    pid: 999_999,
    pidAlive: false,
    createdAt: new Date(Date.now() - 1_000).toISOString(),
    ageMs: 1_000,
    stale: true,
    staleReasons: ["dead-pid"],
    removed: true,
  };
}

describe("main-session-restart-recovery", () => {
  it("marks only main running sessions whose transcript lock was cleaned", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
      },
      "agent:main:subagent:child": {
        sessionId: "child-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
        spawnDepth: 1,
      },
      "agent:main:other": {
        sessionId: "other-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
      },
    });

    const result = await markRestartAbortedMainSessionsFromLocks({
      sessionsDir,
      cleanedLocks: [
        cleanedLock(sessionsDir, "main-session"),
        cleanedLock(sessionsDir, "child-session"),
      ],
    });

    const store = loadSessionStore(path.join(sessionsDir, "sessions.json"));
    expect(result).toEqual({ marked: 1, skipped: 1 });
    expect(store["agent:main:main"]?.abortedLastRun).toBe(true);
    expect(store["agent:main:subagent:child"]?.abortedLastRun).toBeUndefined();
    expect(store["agent:main:other"]?.abortedLastRun).toBeUndefined();
  });

  // 2026-10-07 09:57: Jev's explainer had a run in flight, so the restart sent the full resume
  // prompt to `agent:main:temp:jev-explain` and an Opus turn found nothing owed.
  it("never marks or resumes an internal temp: session", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
      },
      "agent:main:temp:jev-explain": {
        sessionId: "explain-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
      },
      "agent:main:temp:title-suggest": {
        sessionId: "title-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
        abortedLastRun: true,
      },
    });
    await writeTranscript(sessionsDir, "main-session", [{ role: "user", content: "do it" }]);
    await writeTranscript(sessionsDir, "title-session", [{ role: "user", content: "name it" }]);

    const sweep = await markRunningMainSessionsAsInterrupted({ sessionsDir });
    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(sweep).toEqual({ marked: 1, skipped: 2 });
    expect(result).toEqual({ recovered: 1, failed: 0, skipped: 1 });
    const dispatchedKeys = vi
      .mocked(callGateway)
      .mock.calls.map(
        ([call]) => (call as { params?: { sessionKey?: string } }).params?.sessionKey,
      );
    expect(dispatchedKeys).not.toContain("agent:main:temp:jev-explain");
    expect(dispatchedKeys).not.toContain("agent:main:temp:title-suggest");
    const store = loadSessionStore(path.join(sessionsDir, "sessions.json"));
    expect(store["agent:main:temp:jev-explain"]?.abortedLastRun).toBeUndefined();
  });

  it("resumes marked sessions with a tool-result transcript tail", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
        abortedLastRun: true,
      },
    });
    await writeTranscript(sessionsDir, "main-session", [
      { role: "user", content: "run the tool" },
      { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "exec" }] },
      { role: "toolResult", content: "done" },
    ]);

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered: 1, failed: 0, skipped: 0 });
    // A resume fires two gateway calls: the restart notice (chat.restartNotice)
    // and the resume dispatch (agent).
    const agentCall = vi.mocked(callGateway).mock.calls.find((c) => c[0].method === "agent");
    expect(agentCall?.[0].params).toMatchObject({
      sessionKey: "agent:main:main",
      deliver: false,
      lane: "main",
      inputProvenance: { kind: "internal_system" }, // in the turn's own session, however old (agent.ts)
    });
    const store = loadSessionStore(path.join(sessionsDir, "sessions.json"));
    expect(store["agent:main:main"]?.abortedLastRun).toBe(false);
  });

  // FLAGGED to the owner 2026-05-31: pre-2026-05-10 this FAILED a stale
  // approval-pending tail; the 2026-05-10 "resume every recovered session"
  // directive made it resume instead. A toolResult tail is NOT idle (the
  // 2026-05-31 idle fix leaves it untouched), so it still resumes. Whether a
  // dead approval prompt SHOULD auto-resume is an open question — not in scope
  // for the idle fix, so this documents current behavior, not a verdict.
  it("resumes a stale approval-pending tail (2026-05-10 fork resumes every recovered session)", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
        abortedLastRun: true,
      },
    });
    await writeTranscript(sessionsDir, "main-session", [
      { role: "user", content: "run a command that needs approval" },
      { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "exec" }] },
      {
        role: "toolResult",
        content: "Approval required (id stale, full stale-approval-id).",
        details: {
          status: "approval-pending",
          approvalId: "stale-approval-id",
          host: "gateway",
          command: "echo stale",
        },
      },
    ]);

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered: 1, failed: 0, skipped: 0 });
    const store = loadSessionStore(path.join(sessionsDir, "sessions.json"));
    expect(store["agent:main:main"]?.abortedLastRun).toBe(false);
  });

  it("does not scan ordinary running sessions without the restart-aborted marker", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
      },
    });
    await writeTranscript(sessionsDir, "main-session", [
      { role: "user", content: "current process owns this" },
      { role: "toolResult", content: "done" },
    ]);

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered: 0, failed: 0, skipped: 0 });
    expect(callGateway).not.toHaveBeenCalled();
  });

  // FORK 2026-05-31 (fix resume on an idle session). An idle
  // session whose last turn already COMPLETED (assistant text tail) must NOT be
  // resumed — doing so fires a phantom [System] continue at a turn with nothing
  // to resume (the "talked with no prompt" loop). It is settled to done so the
  // recovery gate stops re-matching it on every restart.
  it("skips and settles an idle session whose last turn already completed", async () => {
    const sessionsDir = await makeSessionsDir();
    const startedAt = Date.now() - 10_000;
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: startedAt,
        startedAt,
        status: "running",
        abortedLastRun: true,
      },
    });
    await writeTranscript(sessionsDir, "main-session", [
      { role: "user", content: "hello", timestamp: startedAt },
      {
        role: "assistant",
        content: [{ type: "text", text: "complete answer" }],
        timestamp: startedAt + 1_000,
      },
    ]);

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered: 0, failed: 0, skipped: 1 });
    expect(callGateway).not.toHaveBeenCalled();
    const store = loadSessionStore(path.join(sessionsDir, "sessions.json"));
    expect(store["agent:main:main"]?.status).toBe("done");
    expect(store["agent:main:main"]?.abortedLastRun).toBe(false);
  });

  // bug-log `notice-taken-for-answer`: the page sends the chosen model with every prompt. For one that is typed into a turn at
  // work the gateway writes "Model set to …", and a restart then found an "answer" at the end of the chat. So does the copy of a
  // message that went to a channel meanwhile.
  const notice = { provider: "openclaw", model: "gateway-injected" };
  const copy = { provider: "openclaw", model: "delivery-mirror", idempotencyKey: "send-1" };
  it.each<[string, object[], number]>([
    ["goes on with a turn that has only a notice behind its prompt", [notice], 1],
    ["goes on with a turn that has only the copy of a sent message there", [copy], 1],
    [
      "settles a finished one with both",
      [{ provider: "example", model: "large" }, notice, copy],
      0,
    ],
    ["settles a stopped one", [{ ...notice, idempotencyKey: "run-1:assistant" }, notice], 0],
  ])("%s", async (_what, lines, recovered) => {
    const sessionsDir = await makeSessionsDir();
    const startedAt = Date.now() - 10_000;
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: startedAt,
        startedAt,
        status: "running",
        abortedLastRun: true,
      },
    });
    await writeTranscript(sessionsDir, "main-session", [
      { role: "user", content: "hello", timestamp: startedAt },
      ...lines.map((by) => ({
        role: "assistant",
        content: [{ type: "text", text: "Some words." }],
        stopReason: "stop",
        timestamp: startedAt + 1_000,
        ...by,
      })),
    ]);

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered, failed: 0, skipped: 1 - recovered });
  });

  // FORK 2026-09-29 (tinker-ui.md §5.8AB, U7): chat.history now serves an `openclaw:prompt-error`
  // that ENDED its run as a display-only assistant row. readSessionMessages is also what this tail
  // check reads, so a run cut by a restart right after an idle timeout (before its fallback
  // answered) looked like a completed assistant turn and was settled instead of resumed.
  it("resumes a run whose tail is a served prompt-error row, not a completed answer", async () => {
    const sessionsDir = await makeSessionsDir();
    const startedAt = Date.now() - 10_000;
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: startedAt,
        startedAt,
        status: "running",
        abortedLastRun: true,
      },
    });
    const lines = [
      { message: { role: "user", content: "do the long thing", timestamp: startedAt } },
      {
        type: "custom",
        customType: "openclaw:prompt-error",
        data: {
          runId: "run-1",
          error: "LLM idle timeout (120s)",
          provider: "anthropic",
          model: "claude-opus-5-5",
          timestamp: startedAt + 5_000,
        },
      },
    ];
    await fs.writeFile(
      path.join(sessionsDir, "main-session.jsonl"),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    );

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered: 1, failed: 0, skipped: 0 });
    const store = loadSessionStore(path.join(sessionsDir, "sessions.json"));
    expect(store["agent:main:main"]?.status).not.toBe("done");
  });

  // FORK 2026-09-29 (lifecycles.md L4b): the restart itself can leave an assistant row behind, the
  // "gateway restarting" envelope a draining reply returns. A failure row is not an answer.
  it("resumes a run whose tail is a restart/failure envelope, not a completed answer", async () => {
    const sessionsDir = await makeSessionsDir();
    const startedAt = Date.now() - 10_000;
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: startedAt,
        startedAt,
        status: "running",
        abortedLastRun: true,
      },
    });
    const env = {
      kind: "error",
      id: "e1",
      fatal: false,
      category: "busy",
      headline: "Gateway restarting",
      icon: "🔄",
    };
    await writeTranscript(sessionsDir, "main-session", [
      { role: "user", content: "do the long thing", timestamp: startedAt },
      {
        role: "assistant",
        content: [{ type: "text", text: `__ERR_ENV__:${JSON.stringify(env)}` }],
        timestamp: startedAt + 5_000,
      },
    ]);

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered: 1, failed: 0, skipped: 0 });
  });

  it("resumes when the assistant tail predates the interrupted run", async () => {
    const sessionsDir = await makeSessionsDir();
    const previousTurnAt = Date.now() - 60_000;
    const interruptedRunStartedAt = Date.now() - 10_000;
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: interruptedRunStartedAt,
        startedAt: interruptedRunStartedAt,
        status: "running",
        abortedLastRun: true,
      },
    });
    await writeTranscript(sessionsDir, "main-session", [
      { role: "user", content: "previous prompt", timestamp: previousTurnAt },
      {
        role: "assistant",
        content: [{ type: "text", text: "previous complete answer" }],
        timestamp: previousTurnAt + 1_000,
      },
    ]);

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered: 1, failed: 0, skipped: 0 });
    const store = loadSessionStore(path.join(sessionsDir, "sessions.json"));
    expect(store["agent:main:main"]?.abortedLastRun).toBe(false);
  });

  // Genuine tinker-bridge mid-flight interruption: the user prompt is persisted at
  // turn start, so the tail is a `user` message — must still resume.
  it("resumes a genuinely interrupted session whose tail is the user prompt", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
        abortedLastRun: true,
      },
    });
    await writeTranscript(sessionsDir, "main-session", [
      { role: "assistant", content: [{ type: "text", text: "previous answer" }] },
      { role: "user", content: "now do the next thing" },
    ]);

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered: 1, failed: 0, skipped: 0 });
    const store = loadSessionStore(path.join(sessionsDir, "sessions.json"));
    expect(store["agent:main:main"]?.abortedLastRun).toBe(false);
  });

  // tinker-bridge interrupted before anything reached the OpenClaw transcript:
  // empty transcript is the mid-flight signal the 2026-05-10 change protects —
  // must still resume (the idle fix only skips a COMPLETED assistant tail).
  it("resumes a session whose transcript is empty (tinker-bridge mid-flight)", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
        abortedLastRun: true,
      },
    });
    // No transcript file written → readSessionMessages returns [].

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered: 1, failed: 0, skipped: 0 });
  });

  // Native turn interrupted mid-tool: the assistant tail ends in a dangling
  // tool_use (no following tool_result) — genuinely resumable, must NOT be
  // mistaken for an idle completed turn.
  it("resumes a session interrupted mid-tool (assistant tail with a dangling tool_use)", async () => {
    const sessionsDir = await makeSessionsDir();
    await writeStore(sessionsDir, {
      "agent:main:main": {
        sessionId: "main-session",
        updatedAt: Date.now() - 10_000,
        status: "running",
        abortedLastRun: true,
      },
    });
    await writeTranscript(sessionsDir, "main-session", [
      { role: "user", content: "search the codebase" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Looking now" },
          { type: "tool_use", id: "call-1", name: "grep" },
        ],
      },
    ]);

    const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

    expect(result).toEqual({ recovered: 1, failed: 0, skipped: 0 });
  });

  // FORK 2026-09-29 (lifecycles.md L4b): the promptless resume and its restart notice.
  describe("continue from the transcript", () => {
    /** A real tree-format transcript, as SessionManager writes it. */
    async function writeTreeTranscript(
      sessionsDir: string,
      sessionId: string,
      messages: unknown[],
    ): Promise<string> {
      const file = path.join(sessionsDir, `${sessionId}.jsonl`);
      const header = {
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: "2026-09-29T20:00:00.000Z",
        cwd: "/",
      };
      let parentId: string | null = null;
      const lines = [JSON.stringify(header)];
      messages.forEach((message, i) => {
        const id = `e${i}`;
        lines.push(
          JSON.stringify({
            type: "message",
            id,
            parentId,
            timestamp: "2026-09-29T20:00:01.000Z",
            message,
          }),
        );
        parentId = id;
      });
      await fs.writeFile(file, `${lines.join("\n")}\n`);
      return file;
    }

    const toolTail = [
      { role: "user", content: "run the tool", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "exec", arguments: {} }],
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "exec",
        content: [{ type: "text", text: "done" }],
        isError: false,
        timestamp: 3,
      },
    ];

    function gatewayCall(method: string) {
      return vi.mocked(callGateway).mock.calls.find((c) => c[0].method === method)?.[0];
    }

    it("continues an embedded turn with no prompt and posts a 'continued' notice", async () => {
      const sessionsDir = await makeSessionsDir();
      await writeStore(sessionsDir, {
        "agent:main:main": {
          sessionId: "main-session",
          updatedAt: Date.now() - 10_000,
          status: "running",
          abortedLastRun: true,
          modelProvider: "anthropic",
        },
      });
      await writeTreeTranscript(sessionsDir, "main-session", toolTail);

      const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

      expect(result).toEqual({ recovered: 1, failed: 0, skipped: 0 });
      expect(gatewayCall("agent")?.params).toMatchObject({ continueFromTranscript: true });
      expect(gatewayCall("chat.restartNotice")?.params).toMatchObject({
        sessionKey: "agent:main:main",
        how: "continued",
      });
      // the old assistant-row envelope is gone: it would have become the tail continue() refuses
      expect(gatewayCall("chat.inject")).toBeUndefined();
    });

    it("keeps the prompt for a cc-bridge turn, whose context lives in its CLI session", async () => {
      const sessionsDir = await makeSessionsDir();
      await writeStore(sessionsDir, {
        "agent:main:main": {
          sessionId: "main-session",
          updatedAt: Date.now() - 10_000,
          status: "running",
          abortedLastRun: true,
          providerOverride: "claude-code",
        },
      });
      await writeTreeTranscript(sessionsDir, "main-session", toolTail);

      await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

      expect(gatewayCall("agent")?.params).not.toHaveProperty("continueFromTranscript");
      expect(gatewayCall("chat.restartNotice")?.params).toMatchObject({ how: "prompted" });
    });

    // FORK 2026-12-22 (bug-log `held-turn-on-another-model`): on Auto the session names the model of the turn before, if any.
    it.each([
      ["", { providerOverride: "claude-code" }],
      [", on Auto after a turn of another provider", { modelProvider: "openai-codex" }],
      [", on Auto in its first turn", {}],
    ])("reattaches a cc-bridge turn whose frozen worker the bridge adopted%s", async (_, on) => {
      const sessionsDir = await makeSessionsDir();
      await writeStore(sessionsDir, {
        "agent:main:main": {
          sessionId: "main-session",
          updatedAt: Date.now() - 10_000,
          status: "running",
          abortedLastRun: true,
          ...on,
        },
      });
      await writeTreeTranscript(sessionsDir, "main-session", [
        { role: "user", content: "long task", timestamp: 1 },
      ]);
      bridgeReattach.set("agent:main:main", { unit: "tinkerclaw-worker-x", state: "pending" });

      await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

      expect(gatewayCall("agent")?.params).toMatchObject({ continueFromTranscript: true });
      expect(gatewayCall("chat.restartNotice")?.params).toMatchObject({ how: "reattached" });
    });

    // bug-log `restart-held-turn-settled-idle` (2026-12-16): the gateway wrote a model-reset
    // acknowledgement during the run, so the tail looked answered while the real answer sat in the
    // frozen worker. The held turn outranks the tail shape.
    it("reattaches a held turn even when a gateway-injected row makes the tail look answered", async () => {
      const sessionsDir = await makeSessionsDir();
      await writeStore(sessionsDir, {
        "agent:main:main": {
          sessionId: "main-session",
          updatedAt: Date.now() - 10_000,
          status: "running",
          abortedLastRun: true,
          providerOverride: "claude-code",
        },
      });
      await writeTreeTranscript(sessionsDir, "main-session", [
        { role: "user", content: "turn the reminders off", timestamp: 1 },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Model reset to default (claude-code/claude-opus-5-5)." },
          ],
          stopReason: "stop",
          api: "openai-responses",
          provider: "openclaw",
          model: "gateway-injected",
          timestamp: 2,
        },
      ]);
      bridgeReattach.set("agent:main:main", { unit: "tinkerclaw-worker-x", state: "pending" });

      const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

      expect(result).toMatchObject({ recovered: 1, skipped: 0 });
      expect(gatewayCall("agent")?.params).toMatchObject({ continueFromTranscript: true });
      expect(gatewayCall("chat.restartNotice")?.params).toMatchObject({ how: "reattached" });
    });

    it("dispatches nothing when a run already took the held turn, and still settles the session", async () => {
      const sessionsDir = await makeSessionsDir();
      await writeStore(sessionsDir, {
        "agent:main:main": {
          sessionId: "main-session",
          updatedAt: Date.now() - 10_000,
          status: "running",
          abortedLastRun: true,
          providerOverride: "claude-code",
        },
      });
      await writeTreeTranscript(sessionsDir, "main-session", [
        { role: "user", content: "long task", timestamp: 1 },
      ]);
      bridgeReattach.set("agent:main:main", { unit: "tinkerclaw-worker-x", state: "claimed" });

      const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

      expect(result.recovered).toBe(1);
      expect(gatewayCall("agent")).toBeUndefined();
      expect(gatewayCall("chat.restartNotice")?.params).toMatchObject({ how: "reattached" });
      const store = loadSessionStore(path.join(sessionsDir, "sessions.json"));
      expect(store["agent:main:main"]?.abortedLastRun).toBe(false);
    });

    it("leaves a held turn to the prompt that takes it while the notice is posted", async () => {
      const sessionsDir = await makeSessionsDir();
      await writeStore(sessionsDir, {
        "agent:main:main": {
          sessionId: "main-session",
          updatedAt: Date.now() - 10_000,
          status: "running",
          abortedLastRun: true,
          providerOverride: "claude-code",
        },
      });
      bridgeReattach.set("agent:main:main", { unit: "tinkerclaw-worker-x", state: "pending" });
      vi.mocked(callGateway).mockImplementationOnce(async () => {
        bridgeReattach.set("agent:main:main", { unit: "tinkerclaw-worker-x", state: "claimed" });
        return {};
      });

      const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

      expect(result).toMatchObject({ recovered: 1, failed: 0 });
      expect(gatewayCall("agent")).toBeUndefined();
    });

    // FORK 2026-12-22 (bug-log `stop-lost-at-restart`): each session takes up to ten seconds, in the order of their keys, half of
    // them for its notice. A Stop takes the held turn from the bridge; another run of the chat, on another provider, leaves it
    // there. The calls: the notice and the run of the first chat, then those of the second.
    describe.each([
      ["while the one before it is resumed", 2],
      ["while its own notice is posted", 3],
    ])("%s", (_when, atCall) => {
      it.each<[string, { held: boolean; stopped: boolean; stored?: boolean }]>([
        ["leaves a session alone that the user stops", { held: false, stopped: true }],
        ["leaves a held turn alone that the user stops", { held: true, stopped: true }],
        // FORK 2026-12-23: the store's write of a Stop waits in a queue.
        ["leaves it alone before the store says so", { held: true, stopped: true, stored: false }],
        ["goes on with a held turn whose chat has had another run", { held: true, stopped: false }],
      ])("%s", async (_name, { held, stopped, stored = true }) => {
        const sessionsDir = await makeSessionsDir();
        if (held) {
          bridgeReattach.set("agent:main:b", { unit: "tinkerclaw-worker-x", state: "pending" });
        }
        const cut = (sessionId: string): SessionEntry => ({
          sessionId,
          updatedAt: Date.now() - 10_000,
          status: "running",
          abortedLastRun: true,
          providerOverride: "claude-code",
        });
        const store = { "agent:main:a": cut("session-a"), "agent:main:b": cut("session-b") };
        await writeStore(sessionsDir, store);
        for (let call = 1; call < atCall; call++) {
          vi.mocked(callGateway).mockImplementationOnce(async () => ({ runId: "run-resumed" }));
        }
        vi.mocked(callGateway).mockImplementationOnce(async () => {
          if (stored) {
            await writeStore(sessionsDir, {
              ...store,
              "agent:main:b": { ...cut("session-b"), status: "done" },
            });
          }
          if (stopped) {
            bridgeReattach.reset();
          }
          if (!stored) {
            stopBridgeHeldTurn("agent:main:b");
          }
          return { runId: "run-resumed" };
        });

        const result = await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

        expect(result).toMatchObject(
          stopped ? { recovered: 1, skipped: 1 } : { recovered: 2, skipped: 0 },
        );
        const asked = vi.mocked(callGateway).mock.calls.map(([call]) => call);
        expect(asked.filter((c) => c.method === "agent").map((c) => c.params)).toEqual([
          expect.objectContaining({ sessionKey: "agent:main:a" }),
          ...(stopped
            ? []
            : [
                expect.objectContaining({
                  sessionKey: "agent:main:b",
                  continueFromTranscript: true,
                }),
              ]),
        ]);
      });
    });

    // FORK 2026-12-22 (bug-log `phone-answer-lost-at-restart`): the resumed run answered in the session only; the person who had
    // asked on the phone waited for nothing.
    describe("a cut turn that was to be answered on a channel", () => {
      const KEY = "agent:main:main";
      const phone = { channel: "whatsapp", to: "+15550001111", accountId: "work", threadId: 7 };
      const cut = (more: Partial<SessionEntry>): SessionEntry => ({
        sessionId: "main-session",
        updatedAt: Date.now() - 10_000,
        startedAt: Date.now() - 60_000,
        status: "running",
        abortedLastRun: true,
        providerOverride: "claude-code",
        ...more,
      });
      const resumed = async (entry: SessionEntry, thenBy?: SessionEntry) => {
        const sessionsDir = await makeSessionsDir();
        await writeStore(sessionsDir, { [KEY]: entry });
        if (thenBy) {
          await markRunningMainSessionsAsInterrupted({ sessionsDir });
          await writeStore(sessionsDir, { [KEY]: thenBy });
        }
        await recoverRestartAbortedMainSessions({ stateDir: tmpDir });
        return gatewayCall("agent")?.params as Record<string, unknown>;
      };

      it.each(["held", "asked again"])("is answered there (%s)", async (how) => {
        if (how === "held") {
          bridgeReattach.set(KEY, { unit: "tinkerclaw-worker-x", state: "pending" });
        }

        const params = await resumed(cut({ runAnswerTo: phone }));

        expect(params).toMatchObject({
          deliver: true,
          bestEffortDeliver: true,
          channel: "whatsapp",
          to: "+15550001111",
          accountId: "work",
          threadId: "7",
        });
        expect(params.continueFromTranscript ?? false).toBe(how === "held");
        // The run that goes on has the address too: the next restart finds it again.
        expect(getAgentRunContext(String(params.idempotencyKey))?.answerTo).toMatchObject({
          channel: "whatsapp",
          to: "+15550001111",
        });
      });

      it.each([
        [
          "asked on the web page of a chat that a phone wrote to last",
          { lastChannel: "whatsapp", lastTo: phone.to, deliveryContext: phone } as const,
        ],
        [
          "asked more than twelve hours ago",
          { runAnswerTo: phone, startedAt: Date.now() - 13 * 60 * 60_000 },
        ],
        ["of a channel that is not there any more", { runAnswerTo: { ...phone, channel: "gone" } }],
      ])("stays in the session when it was %s", async (_name, more) => {
        const params = await resumed(cut(more));

        expect(params).toMatchObject({ deliver: false });
        expect(params).not.toHaveProperty("channel");
        expect(params).not.toHaveProperty("to");
        expect(getAgentRunContext(String(params.idempotencyKey))).toBeUndefined();
      });

      // The bridge still holds the cut turn when the other prompt runs on another provider.
      it.each([
        ["on the phone", { runAnswerTo: phone }, { deliver: true, to: phone.to }],
        ["on the web page", {}, { deliver: false }],
      ])(
        "asked %s, is answered there also when somebody else writes before recovery comes",
        async (_where, more, expected) => {
          bridgeReattach.set(KEY, { unit: "tinkerclaw-worker-x", state: "pending" });
          const other = { ...phone, to: "+15550002222" };

          const params = await resumed(
            cut({ ...more, abortedLastRun: false }),
            cut({ runAnswerTo: other, startedAt: Date.now(), abortedLastRun: false }),
          );

          expect(params).toMatchObject({ continueFromTranscript: true, ...expected });
          expect(params.to).not.toBe(other.to);
        },
      );

      // bug-log `answer-to-somebody-else`
      describe("and a prompt that comes before recovery", () => {
        const other = { ...phone, to: "+15550002222" };
        let scheduled = true;
        let sessionsDir: string;
        /** Prompts that come one after another right after the start; gives the list of those that went on. */
        const promptsAfterRestart = async (
          runAnswerTo: SessionEntry["runAnswerTo"],
          ...from: SessionEntry["runAnswerTo"][]
        ): Promise<number[]> => {
          sessionsDir = await makeSessionsDir();
          await writeStore(sessionsDir, { [KEY]: cut({ runAnswerTo, abortedLastRun: false }) });
          await markRunningMainSessionsAsInterrupted({ sessionsDir });
          if (scheduled) {
            __setMainSessionRecoveryStateForTest({ scheduled, firstPassEnded: false });
          }
          vi.useFakeTimers();
          const storePath = path.join(sessionsDir, "sessions.json");
          const wentOn: number[] = [];
          for (const [index, answerTo] of from.entries()) {
            void letCutTurnGoFirst({ storePath, sessionKey: KEY, answerTo }).then(() =>
              wentOn.push(index),
            );
            await vi.advanceTimersByTimeAsync(100);
          }
          return wentOn;
        };
        afterEach(() => {
          scheduled = true;
          vi.useRealTimers();
          __setMainSessionRecoveryStateForTest({ scheduled: false, firstPassEnded: false });
        });

        it.each([
          ["on the phone", phone, other],
          ["on the phone, and one of the web page", phone, undefined],
          ["on the web page, and one of a phone", undefined, phone],
        ])(
          "from somebody else waits until the cut run is in its lane (asked %s)",
          async (_where, asked, from) => {
            const wentOn = await promptsAfterRestart(asked, from, from);
            await vi.advanceTimersByTimeAsync(20_000);
            expect(wentOn).toEqual([]);

            let end = () => {};
            const run = enqueueCommandInLane(
              resolveEmbeddedSessionLane(KEY),
              () => new Promise<void>((resolve) => (end = resolve)),
            );
            await vi.advanceTimersByTimeAsync(250);
            expect(wentOn).toEqual([0, 1]);
            end();
            await run;
          },
        );

        it("from the same person does not wait", async () => {
          expect(await promptsAfterRestart(phone, { ...phone })).toEqual([0]);
          vi.useRealTimers();
          expect(await promptsAfterRestart(undefined, undefined)).toEqual([0]);
        });

        it("goes on when recovery leaves the chat alone, and after a minute in any case", async () => {
          const wentOn = await promptsAfterRestart(phone, other);
          expect(wentOn).toEqual([]);
          __setMainSessionRecoveryStateForTest({ scheduled: true, firstPassEnded: true });
          await vi.advanceTimersByTimeAsync(250);
          expect(wentOn).toEqual([0]);
          vi.useRealTimers();

          const late = await promptsAfterRestart(phone, other);
          await vi.advanceTimersByTimeAsync(59_000);
          expect(late).toEqual([]);
          await vi.advanceTimersByTimeAsync(1_000);
          expect(late).toEqual([0]);
        });

        it("goes on at once when somebody stops the chat", async () => {
          const wentOn = await promptsAfterRestart(phone, other);
          await vi.advanceTimersByTimeAsync(5_000);
          expect(wentOn).toEqual([]);
          await writeStore(sessionsDir, { [KEY]: cut({ runAnswerTo: phone, status: "done" }) });
          await vi.advanceTimersByTimeAsync(250);
          expect(wentOn).toEqual([0]);
        });

        // startGatewaySidecars notes the cut runs, then starts the channels, and schedules recovery last.
        it("waits also while the gateway still starts, and then its minute", async () => {
          scheduled = false;
          const wentOn = await promptsAfterRestart(phone, other);
          await vi.advanceTimersByTimeAsync(120_000);
          expect(wentOn).toEqual([]);

          scheduleRestartAbortedMainSessionRecovery({ delayMs: 60 * 60_000 });
          await vi.advanceTimersByTimeAsync(59_000);
          expect(wentOn).toEqual([]);
          await vi.advanceTimersByTimeAsync(2_000);
          expect(wentOn).toEqual([0]);
        });

        it("goes on after five minutes when the start never comes to recovery", async () => {
          scheduled = false;
          const wentOn = await promptsAfterRestart(phone, other);
          await vi.advanceTimersByTimeAsync(4 * 60_000);
          expect(wentOn).toEqual([]);
          await vi.advanceTimersByTimeAsync(60_000);
          expect(wentOn).toEqual([0]);
        });
      });
    });

    it("never writes a headerless transcript while deciding (SessionManager.open would truncate it)", async () => {
      const sessionsDir = await makeSessionsDir();
      await writeStore(sessionsDir, {
        "agent:main:main": {
          sessionId: "main-session",
          updatedAt: Date.now() - 10_000,
          status: "running",
          abortedLastRun: true,
        },
      });
      await writeTranscript(sessionsDir, "main-session", toolTail);
      const file = path.join(sessionsDir, "main-session.jsonl");
      const before = await fs.readFile(file, "utf8");

      await recoverRestartAbortedMainSessions({ stateDir: tmpDir });

      expect(await fs.readFile(file, "utf8")).toBe(before);
      expect(gatewayCall("agent")?.params).not.toHaveProperty("continueFromTranscript");
    });
  });
});
