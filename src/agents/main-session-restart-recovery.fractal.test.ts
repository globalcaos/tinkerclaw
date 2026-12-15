/**
 * FORK 2026-12-13 — a Fractal caught by a restart gets ITS OWN prompt again, never the generic resume.
 *
 * The incident (IT chat, 2026-12-13): fractal-ca9046cc and fractal-4c9e315f were queued or starting when the gateway
 * restarted. Recovery sent the generic "[System] The gateway restarted and interrupted your previous turn. Resume
 * it…" into `agent:main:fractal:<P>`, whose transcript did not exist, so the reflection answered "nothing to resume"
 * and the card showed only "Open to load the reflection.".
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSessionStore, type SessionEntry } from "../config/sessions.js";
import { callGateway } from "../gateway/call.js";
import { runBootReplay, type LedgerDispatchRequest } from "../gateway/prompt-ledger-replay.js";
import { PromptLedger } from "../gateway/prompt-ledger.js";
import { __testing as bridgeReattach } from "../infra/bridge-reattach.js";
import {
  fractalParentOfSessionKey,
  markRunningMainSessionsAsInterrupted,
  recoverRestartAbortedMainSessions,
} from "./main-session-restart-recovery.js";

vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn(async () => ({ runId: "run-resumed" })),
}));

const PARENT = "4c9e315f-a5ac-48ab-9665-f9d0f5dfeed0";
const FRACTAL = `agent:main:fractal:${PARENT}`;
const KEY = `fractal-${PARENT}`;
const BRIEF =
  "⟦FRACTAL-DOCTRINE⟧ Reflect on turn 12 of agent:main:tinker:mxbirxmd. The trail: 53 tool calls.";
const silent = { info: () => {}, warn: () => {} };

let tmpDir: string;
let ledgerDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-fractal-recovery-"));
  ledgerDir = path.join(tmpDir, "prompt-ledger");
});

afterEach(async () => {
  bridgeReattach.reset();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

async function fractalSessionRunning(): Promise<string> {
  const sessionsDir = path.join(tmpDir, "agents", "main", "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });
  const store: Record<string, SessionEntry> = {
    [FRACTAL]: {
      sessionId: "fractal-session",
      updatedAt: Date.now() - 5_000,
      startedAt: Date.now() - 60_000,
      status: "running",
    } as SessionEntry,
  };
  await fs.writeFile(path.join(sessionsDir, "sessions.json"), JSON.stringify(store, null, 2));
  // No transcript: the fork had not written one (the log said "session transcript not found").
  await markRunningMainSessionsAsInterrupted({ sessionsDir });
  return sessionsDir;
}

function ledger(bootId: string): PromptLedger {
  return new PromptLedger({ dir: ledgerDir, bootId, log: silent, uptimeMs: () => 60_000 });
}

describe("restart recovery and a Fractal session", () => {
  it("names the prompt run of a fractal session key", () => {
    expect(fractalParentOfSessionKey(FRACTAL)).toBe(PARENT);
    expect(fractalParentOfSessionKey("agent:main:tinker:mxbirxmd")).toBeNull();
  });

  it("a queued Fractal cut by a restart gets its own prompt and key back, and no generic resume", async () => {
    // Before the stop: chat.send accepted the Fractal (the governor still held it, so it never started).
    const before = ledger("boot-1");
    expect(
      before.accept({ key: KEY, sessionKey: FRACTAL, agentId: "main", params: { message: BRIEF } }),
    ).toBe(true);

    const sessionsDir = await fractalSessionRunning();
    const after = ledger("boot-2");
    const noted: unknown[] = [];
    const result = await recoverRestartAbortedMainSessions({
      stateDir: tmpDir,
      fractal: {
        ledgerHolds: (key) => after.get(key) !== undefined,
        note: async (row) => {
          noted.push(row);
        },
      },
    });

    // Recovery sent nothing into the Fractal session: no notice, no "Resume it".
    expect(callGateway).not.toHaveBeenCalled();
    expect(result).toEqual({ recovered: 0, failed: 0, skipped: 1 });
    expect(noted).toEqual([]);
    const entry = loadSessionStore(path.join(sessionsDir, "sessions.json"))[FRACTAL];
    expect(entry?.status).toBe("failed");
    expect(entry?.abortedLastRun).toBe(false);

    // The ledger's boot replay then sends the Fractal's own prompt, with its own key.
    const sent: LedgerDispatchRequest[] = [];
    const resent: unknown[] = [];
    await runBootReplay({
      ledger: after,
      dispatch: async (req) => {
        sent.push(req);
      },
      readTranscript: () => null,
      isIdle: () => true,
      recoveryPending: () => false,
      recoveryResumed: () => false,
      recoveryEnded: () => Promise.resolve(),
      sleep: async () => {},
      log: silent,
      now: () => Date.now(),
      noteFractal: async (row) => {
        resent.push(row);
      },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "self", key: KEY, sessionKey: FRACTAL });
    expect(sent[0].params.message).toBe(BRIEF);
    expect(sent[0].params.message).not.toContain("Resume it");
    expect(resent).toEqual([
      { decision: "resent", sessionKey: FRACTAL, parentRunId: PARENT, why: "boot" },
    ]);
  });

  it("a cut Fractal the ledger does not hold is marked lost, so the page fires it again", async () => {
    await fractalSessionRunning();
    const noted: unknown[] = [];
    await recoverRestartAbortedMainSessions({
      stateDir: tmpDir,
      fractal: {
        ledgerHolds: () => false,
        note: async (row) => {
          noted.push(row);
        },
      },
    });
    expect(callGateway).not.toHaveBeenCalled();
    expect(noted).toEqual([{ decision: "lost", sessionKey: FRACTAL, parentRunId: PARENT }]);
  });
});
