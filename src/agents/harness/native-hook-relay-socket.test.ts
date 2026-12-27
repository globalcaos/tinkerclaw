// FORK 2026-12-08 (offload v2, lane G): the lean native hook relay. These run the generated client
// as codex would (a shell command with the hook payload on stdin) against the socket the relay
// starts, so a `before_tool_call` refusal is proven to reach codex as a PreToolUse deny.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import {
  __testing as socketTesting,
  ensureNativeHookRelaySocket,
  type NativeHookRelaySocketServed,
} from "./native-hook-relay-socket.js";
import {
  __testing,
  logNativeHookRelayServed,
  registerNativeHookRelay,
} from "./native-hook-relay.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocl-hook-relay-"));
  vi.stubEnv("OPENCLAW_NATIVE_HOOK_RELAY_DIR", path.join(dir, "relay"));
  vi.stubEnv("OPENCLAW_NATIVE_HOOK_RELAY_TRANSPORT", "");
});

afterEach(() => {
  socketTesting.reset();
  resetGlobalHookRunner();
  __testing.clearNativeHookRelaysForTests();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function runHookCommand(
  command: string,
  stdin: string,
): Promise<{ stdout: string; stderr: string; code: number | null; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ stdout, stderr, code, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}

const PRE_TOOL_USE = JSON.stringify({
  hook_event_name: "PreToolUse",
  cwd: "/repo",
  tool_name: "Bash",
  tool_use_id: "call-1",
  tool_input: { command: "ffmpeg -i in.mov out.mp4" },
});

describe.skipIf(process.platform === "win32")("lean native hook relay over a unix socket", () => {
  // 2026-12-22: 328 of 428 refusals in 12 h had no reason the gateway logged. The server now reports
  // every answer with the client's own send time, so a refusal names its reason and its delay.
  it("reports a refusal with its reason and the client's send time", async () => {
    const served: NativeHookRelaySocketServed[] = [];
    const handle = ensureNativeHookRelaySocket({
      invoke: async () => {
        throw new Error("native hook relay turn mismatch");
      },
      fallbacks: { pre_tool_use: { stdout: "fallback", stderr: "", exitCode: 0 } },
      onServed: (entry) => served.push(entry),
    });
    expect(handle).toBeDefined();
    const before = Date.now();
    const result = await runHookCommand(
      `"${process.execPath}" "${handle!.clientPath}" --socket "${handle!.socketPath}" --provider codex --relay-id r1 --event pre_tool_use`,
      PRE_TOOL_USE,
    );
    expect(result.stdout).toBe("fallback");
    expect(result.stderr).toContain("native hook relay turn mismatch");
    expect(served).toHaveLength(1);
    const entry = served[0]!;
    expect(entry).toMatchObject({ ok: false, event: "pre_tool_use", relayId: "r1" });
    expect(entry.error).toBe("native hook relay turn mismatch");
    expect(entry.sentAt).toBeGreaterThanOrEqual(before);
    expect(entry.clientStartedAt).toBeLessThanOrEqual(entry.sentAt!);
    expect(entry.receivedAt).toBeGreaterThanOrEqual(entry.sentAt!);
    expect(entry.answeredAt).toBeGreaterThanOrEqual(entry.receivedAt);
  });

  it("logs refusals and slow answers, and stays quiet for a quick pass", () => {
    const base = { provider: "codex", relayId: "r1", event: "pre_tool_use" };
    expect(
      logNativeHookRelayServed({
        ...base,
        ok: true,
        clientStartedAt: 1_000,
        sentAt: 1_100,
        receivedAt: 1_150,
        answeredAt: 1_400,
      }),
    ).toBeUndefined();
    expect(
      logNativeHookRelayServed({
        ...base,
        ok: false,
        error: "native hook relay expired",
        clientStartedAt: 1_000,
        sentAt: 1_100,
        receivedAt: 1_150,
        answeredAt: 1_200,
      }),
    ).toMatch(
      /^native hook relay refused: provider=codex event=pre_tool_use relay=sha256:[0-9a-f]{12} totalMs=200 loopWaitMs=50 handlerMs=50 reason="native hook relay expired"$/,
    );
    expect(
      logNativeHookRelayServed({
        ...base,
        ok: true,
        clientStartedAt: 1_000,
        sentAt: 1_200,
        receivedAt: 7_200,
        answeredAt: 9_000,
      }),
    ).toMatch(
      /^native hook relay late answer: provider=codex event=pre_tool_use relay=sha256:[0-9a-f]{12} totalMs=8000 loopWaitMs=6000 handlerMs=1800$/,
    );
  });

  it("builds the socket client command instead of the CLI", () => {
    const relay = registerNativeHookRelay({
      provider: "codex",
      sessionId: "session-1",
      runId: "run-1",
      command: { timeoutMs: 4321 },
    });
    const command = relay.commandForEvent("pre_tool_use");
    expect(command).toContain("relay-client-");
    expect(command).toContain("--socket ");
    expect(command).not.toContain(" hooks relay ");
    expect(command).toMatch(
      new RegExp(`--relay-id ${relay.relayId} --event pre_tool_use --timeout 4321$`),
    );
    const relayDir = path.join(dir, "relay");
    expect(fs.statSync(relayDir).mode & 0o777).toBe(0o700);
  });

  it("delivers a before_tool_call refusal to codex as a PreToolUse deny", async () => {
    const beforeToolCall = vi.fn(async () => ({
      block: true,
      blockReason: "heavy command: run it with offload",
    }));
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "before_tool_call", handler: beforeToolCall }]),
    );
    const relay = registerNativeHookRelay({
      provider: "codex",
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      runId: "run-1",
    });
    const result = await runHookCommand(relay.commandForEvent("pre_tool_use"), PRE_TOOL_USE);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "heavy command: run it with offload",
      },
    });
    expect(beforeToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "exec",
        params: expect.objectContaining({ command: "ffmpeg -i in.mov out.mp4" }),
      }),
      expect.objectContaining({ runId: "run-1" }),
    );
  });

  it("lets an allowed tool call through with an empty answer", async () => {
    const relay = registerNativeHookRelay({ provider: "codex", sessionId: "s", runId: "r" });
    const result = await runHookCommand(relay.commandForEvent("pre_tool_use"), PRE_TOOL_USE);
    expect(result).toMatchObject({ stdout: "", code: 0 });
  });

  it("refuses the tool call when the gateway socket is gone, as the CLI did", async () => {
    const relay = registerNativeHookRelay({
      provider: "codex",
      sessionId: "s",
      runId: "r",
      command: { timeoutMs: 400 },
    });
    const command = relay.commandForEvent("pre_tool_use");
    socketTesting.reset();
    const result = await runHookCommand(command, PRE_TOOL_USE);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "Native hook relay unavailable",
      },
    });
    expect(result.stderr).toContain("native hook relay unavailable");
  });

  it("denies malformed tool input without running a hook", async () => {
    const relay = registerNativeHookRelay({ provider: "codex", sessionId: "s", runId: "r" });
    const result = await runHookCommand(relay.commandForEvent("pre_tool_use"), "{");
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(__testing.getNativeHookRelayInvocationsForTests()).toHaveLength(0);
  });

  it("answers an unknown relay id with the relay's own refusal", async () => {
    const relay = registerNativeHookRelay({ provider: "codex", sessionId: "s", runId: "r" });
    const command = relay.commandForEvent("pre_tool_use").replace(relay.relayId, "not-a-relay");
    const result = await runHookCommand(command, PRE_TOOL_USE);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toContain("native hook relay not found");
  });

  it("rejects a previous gateway's command even when the session resumes", async () => {
    const params = { provider: "codex", sessionId: "s", runId: "r", relayIdKey: "s" } as const;
    const old = registerNativeHookRelay(params);
    const command = old.commandForEvent("pre_tool_use");
    socketTesting.reset();
    __testing.clearNativeHookRelaysForTests();
    const current = registerNativeHookRelay({ ...params, runId: "new" });
    expect(current.relayId).not.toBe(old.relayId);
    current.commandForEvent("pre_tool_use");
    expect(old.renew()).toBe(false);
    const result = await runHookCommand(command, PRE_TOOL_USE);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toContain("not found");
  });

  it("refuses a foreign turn's call on another live relay", async () => {
    const relay = registerNativeHookRelay({
      provider: "codex",
      sessionId: "s",
      runId: "r",
      currentTurnId: async () => "own-turn",
    });
    const command = relay.commandForEvent("pre_tool_use");
    for (const turn_id of ["foreign-turn", undefined]) {
      const result = await runHookCommand(
        command,
        JSON.stringify({ ...JSON.parse(PRE_TOOL_USE), turn_id }),
      );
      expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
      expect(result.stderr).toContain("turn mismatch");
    }
    expect(__testing.getNativeHookRelayInvocationsForTests()).toHaveLength(0);
    const valid = await runHookCommand(
      command,
      JSON.stringify({ ...JSON.parse(PRE_TOOL_USE), turn_id: "own-turn" }),
    );
    expect(valid).toMatchObject({ stdout: "", code: 0 });
    expect(__testing.getNativeHookRelayInvocationsForTests()).toHaveLength(1);
  });

  it("refuses the call and logs it when the gateway misses the deadline", async () => {
    const beforeToolCall = vi.fn(
      () =>
        new Promise<{ block: boolean; blockReason: string }>((resolve) =>
          setTimeout(() => resolve({ block: true, blockReason: "too late" }), 1_500),
        ),
    );
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "before_tool_call", handler: beforeToolCall }]),
    );
    const relay = registerNativeHookRelay({
      provider: "codex",
      sessionId: "s",
      runId: "r",
      command: { timeoutMs: 400 },
    });
    const result = await runHookCommand(relay.commandForEvent("pre_tool_use"), PRE_TOOL_USE);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toContain("native hook relay timed out");
    const log = fs.readFileSync(path.join(dir, "relay", "relay-timeouts.log"), "utf8");
    expect(log).toContain(`codex pre_tool_use relay=${relay.relayId}`);
    expect(log).toContain("answer=deny");
  });

  // Review 2026-12-08 + scratch probe on codex 0.172: a loaded thread keeps the hook command of its
  // first turn, so the next run of the same session must answer to that command's relay id.
  it("answers an earlier run's hook command for the same session, as the newer run", async () => {
    const seenRunIds: string[] = [];
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_tool_call",
          handler: async (...args: unknown[]) => {
            seenRunIds.push(String((args[1] as { runId?: string } | undefined)?.runId));
            return undefined;
          },
        },
      ]),
    );
    const key = "main\0session-1";
    const first = registerNativeHookRelay({
      provider: "codex",
      sessionId: "session-1",
      runId: "run-1",
      relayIdKey: key,
    });
    const firstCommand = first.commandForEvent("pre_tool_use");
    const second = registerNativeHookRelay({
      provider: "codex",
      sessionId: "session-1",
      runId: "run-2",
      relayIdKey: key,
    });
    expect(second.relayId).toBe(first.relayId);
    expect(
      registerNativeHookRelay({
        provider: "codex",
        sessionId: "session-2",
        runId: "run-3",
        relayIdKey: "main\0session-2",
      }).relayId,
    ).not.toBe(first.relayId);
    expect(first.renew()).toBe(false);
    first.unregister();
    const result = await runHookCommand(firstCommand, PRE_TOOL_USE);
    expect(result).toMatchObject({ stdout: "", code: 0 });
    expect(seenRunIds).toEqual(["run-2"]);
    second.unregister();
    const gone = await runHookCommand(firstCommand, PRE_TOOL_USE);
    expect(JSON.parse(gone.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("keeps the CLI command when OPENCLAW_NATIVE_HOOK_RELAY_TRANSPORT=cli", () => {
    vi.stubEnv("OPENCLAW_NATIVE_HOOK_RELAY_TRANSPORT", "cli");
    const relay = registerNativeHookRelay({
      provider: "codex",
      sessionId: "s",
      runId: "r",
      command: { nodeExecutable: "/usr/bin/node" },
    });
    expect(relay.commandForEvent("post_tool_use")).toContain(" hooks relay --provider codex");
  });
});
