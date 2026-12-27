/**
 * 2026-12-23 (ticket mxxo8hld): what the boot after the 23:22 restart sent again.
 *
 * Defect A: The 15:04 prompt was steered into a running turn. Its keyed row was written on a side
 * branch (parent: the host turn's runtime context; child: a "Model set to" notice), and the host's real
 * answer continued the active branch from the same parent. The served rows never hold the key, so the
 * replay re-sent an answered prompt 8.5 hours later. The fixture below is that shape, written by pi.
 *
 * Defect B: three thebook reminders that waited out a busy chat were each delivered hours late, as a
 * full mega-chat turn. A reminder a newer one replaced, or whose job is off, is not owed.
 *
 * On develop 811650dcec8 every case here re-dispatches what it should settle.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as replay from "./prompt-ledger-replay.js";
import type { LedgerDispatchRequest, LedgerReplayDeps } from "./prompt-ledger-replay.js";
import { PromptLedger } from "./prompt-ledger.js";
import * as sessionFs from "./session-utils.fs.js";

const SESSION = "agent:main:tinker:mxaz7y75";
const KEY = "909f18bf-37b8-457f-aaab-30de85d5085e";
const silent = { info: () => {}, warn: () => {} };

let dir: string;
let ledgerDir: string;
let wall: number;

function newLedger(bootId: string): PromptLedger {
  return new PromptLedger({
    dir: ledgerDir,
    bootId,
    log: silent,
    now: () => wall,
    monoNow: () => wall,
    uptimeMs: () => 60_000,
  });
}

function harness(
  ledger: PromptLedger,
  extra: Partial<LedgerReplayDeps> & Record<string, unknown>,
): { deps: LedgerReplayDeps; sent: LedgerDispatchRequest[] } {
  const sent: LedgerDispatchRequest[] = [];
  const deps = {
    ledger,
    dispatch: async (req: LedgerDispatchRequest) => {
      sent.push(req);
    },
    readTranscript: () => [],
    isIdle: () => true,
    recoveryPending: () => false,
    recoveryEnded: () => Promise.resolve(),
    sleep: async (ms: number) => {
      wall += ms;
    },
    log: silent,
    now: () => wall,
    ...extra,
  } as LedgerReplayDeps;
  return { deps, sent };
}

const user = (text: string, key?: string) =>
  ({ role: "user", content: text, timestamp: 1, ...(key ? { idempotencyKey: key } : {}) }) as never;
const assistant = (text: string, model = "claude-opus-5-6") =>
  ({
    role: "assistant",
    content: [{ type: "text", text }],
    provider:
      model === "gateway-injected" || model === "delivery-mirror" ? "openclaw" : "claude-code",
    model,
    stopReason: "stop",
    timestamp: 1,
  }) as never;

/** The 2026-12-22 14:04-14:09Z shape of transcript 2181221b, lines 43884-43889. */
function writeSteeredOnSideBranch(
  hostFinished: boolean,
  after: (sm: SessionManager) => void = () => {},
): { file: string; sessionId: string } {
  const sm = SessionManager.create(dir, dir);
  sm.appendMessage(user("an earlier prompt"));
  sm.appendMessage(assistant("an earlier answer"));
  // The host turn: its prompt, then its runtime context (the parent the steer hangs off).
  sm.appendMessage(user("Sort the chapter list"));
  const context = sm.appendCustomMessageEntry("openclaw.runtime-context", "ctx", false);
  // The steered prompt, keyed, and the gateway notice under it: the side branch.
  sm.appendMessage(user("Check the appendix for page numbers", KEY));
  sm.appendMessage(assistant("Model set to claude-code/claude-opus-5-6.", "gateway-injected"));
  // The host's own answer continues from the runtime context: the active branch.
  sm.branch(context);
  if (hostFinished) {
    sm.appendMessage(assistant("The page numbers match"));
  } else {
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "c1", name: "exec", arguments: {} }],
      provider: "claude-code",
      model: "claude-opus-5-6",
      stopReason: "toolUse",
      timestamp: 1,
    } as never);
  }
  after(sm);
  return { file: sm.getSessionFile()!, sessionId: sm.getSessionId() };
}

/** An unrelated owner turn that completes on the active branch after the host died. */
function laterOwnerTurn(sm: SessionManager): void {
  sm.appendMessage(user("an unrelated later prompt"));
  sm.appendMessage(assistant("an unrelated later answer"));
}

function treeDeps(file: string, sessionId: string) {
  return {
    readTranscript: () => sessionFs.readSessionMessages(sessionId, undefined, file),
    // Absent on develop: the replay there never asks for it.
    readTree: () => sessionFs.readTranscriptTree?.(sessionId, undefined, file) ?? null,
  };
}

function carry(entries: Array<{ key: string; message: string; steered?: boolean }>): void {
  const before = newLedger("boot-1");
  for (const e of entries) {
    expect(
      before.accept({
        key: e.key,
        sessionKey: SESSION,
        agentId: "main",
        params: { message: e.message },
      }),
    ).toBe(true);
    if (e.steered) {
      // The live path that should have settled it never did (no host recorded).
      before.markSteered(e.key);
    }
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-steered-"));
  ledgerDir = path.join(dir, "prompt-ledger");
  wall = Date.UTC(2026, 11, 22, 22, 26);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("Defect A: an answered prompt steered onto a side branch", () => {
  it("is settled from the tree at boot, never sent again", async () => {
    const { file, sessionId } = writeSteeredOnSideBranch(true);
    // The active branch the replay reads does not hold the key.
    const served = sessionFs.readSessionMessages(sessionId, undefined, file) as Array<{
      idempotencyKey?: string;
    }>;
    expect(served.some((r) => r.idempotencyKey === KEY)).toBe(false);

    carry([{ key: KEY, message: "Check the appendix", steered: true }]);
    const boot = newLedger("boot-2");
    const h = harness(boot, treeDeps(file, sessionId));
    const result = await replay.runBootReplay(h.deps);
    expect(h.sent).toEqual([]);
    expect(result.settled).toBe(1);
    expect(boot.get(KEY)).toBeUndefined();
  });

  it("keeps a prompt whose key landed on a different side-branch message", async () => {
    const { file, sessionId } = writeSteeredOnSideBranch(true);
    carry([{ key: KEY, message: "Review the footnotes", steered: true }]);
    const boot = newLedger("boot-2");
    const h = harness(boot, treeDeps(file, sessionId));
    await replay.runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual([KEY]);
  });

  it("is still paid when the turn it was steered into never finished", async () => {
    const { file, sessionId } = writeSteeredOnSideBranch(false);
    carry([{ key: KEY, message: "Check the appendix", steered: true }]);
    const boot = newLedger("boot-2");
    const h = harness(boot, treeDeps(file, sessionId));
    await replay.runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual([KEY]);
  });
});

describe("review B1: only the host turn's own completion proves a steer answered", () => {
  it("is paid when an unrelated later owner turn completes and the host never finished", async () => {
    const { file, sessionId } = writeSteeredOnSideBranch(false, laterOwnerTurn);
    carry([{ key: KEY, message: "Check the appendix", steered: true }]);
    const boot = newLedger("boot-2");
    const h = harness(boot, treeDeps(file, sessionId));
    await replay.runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual([KEY]);
  });

  it("is paid in the orphan-merge shape with an image-only prompt", async () => {
    // attempt.ts orphan repair: branch(leaf.parentId) over an unanswered image-only row, whose
    // content mergeOrphanedTrailingUserPrompt drops; the next run then completes after that parent.
    const sm = SessionManager.create(dir, dir);
    sm.appendMessage(user("an earlier prompt"));
    const parent = sm.appendMessage(assistant("an earlier answer"));
    sm.appendMessage({
      role: "user",
      content: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
      timestamp: 1,
      idempotencyKey: KEY,
    } as never);
    sm.branch(parent);
    laterOwnerTurn(sm);
    const file = sm.getSessionFile()!;
    carry([{ key: KEY, message: "[image]" }]);
    const boot = newLedger("boot-2");
    const h = harness(boot, treeDeps(file, sm.getSessionId()));
    await replay.runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual([KEY]);
  });

  it("is paid when only a gateway notice follows on the active branch and the host never finished", async () => {
    const { file, sessionId } = writeSteeredOnSideBranch(false, (sm) => {
      sm.appendMessage(assistant("Model set to claude-code/claude-opus-5-6.", "gateway-injected"));
    });
    carry([{ key: KEY, message: "Check the appendix", steered: true }]);
    const boot = newLedger("boot-2");
    const h = harness(boot, treeDeps(file, sessionId));
    await replay.runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual([KEY]);
  });

  it("is paid when only a delivery-mirror row follows on the active branch and the host never finished", async () => {
    const { file, sessionId } = writeSteeredOnSideBranch(false, (sm) => {
      sm.appendMessage(assistant("Task finished: lane done.", "delivery-mirror"));
    });
    carry([{ key: KEY, message: "Check the appendix", steered: true }]);
    const boot = newLedger("boot-2");
    const h = harness(boot, treeDeps(file, sessionId));
    await replay.runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual([KEY]);
  });

  it("is paid on the retry pay after a later turn completed while it waited", async () => {
    const { file, sessionId } = writeSteeredOnSideBranch(false);
    carry([{ key: KEY, message: "Check the appendix", steered: true }]);
    const boot = newLedger("boot-2");
    let idle = false;
    const h = harness(boot, { ...treeDeps(file, sessionId), isIdle: () => idle });
    await replay.runBootReplay(h.deps);
    expect(h.sent).toEqual([]);
    expect(boot.get(KEY)?.state).toBe("waiting");
    // The busy chat's next turn completes on the active branch; the host is still unfinished.
    laterOwnerTurn(SessionManager.open(file, dir));
    idle = true;
    wall += 2 * 60 * 60_000;
    let sentOnRetry = false;
    for (let i = 0; i < 50 && !sentOnRetry; i += 1) {
      await replay.runRetryPass(h.deps);
      sentOnRetry = h.sent.some((r) => r.key === KEY);
      wall += 60_000;
    }
    expect(h.sent.map((r) => r.key)).toEqual([KEY]);
  });
});

describe("Defect B: stale standing-job reminders", () => {
  const reminders = [
    { key: "reminder-thebook-1797948842245", message: "remind 15:54" },
    { key: "reminder-thebook-1797952468936", message: "remind 16:54" },
    { key: "reminder-thebook-1797963440385", message: "remind 19:57" },
    { key: "f3adbf05-owner-prompt", message: "an owner prompt" },
    { key: "reminder-orbis-1797960000000", message: "another job's reminder" },
  ];

  it("settles every reminder a newer one of the same job replaced; other keys are untouched", async () => {
    carry(reminders);
    const boot = newLedger("boot-2");
    const h = harness(boot, {
      readReminderState: () => ({
        areas: { thebook: { on: true }, orbis: { on: true } },
        fired: { thebook: 1797963440385, orbis: 1797960000000 },
      }),
    });
    await replay.runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key).toSorted()).toEqual([
      "f3adbf05-owner-prompt",
      "reminder-orbis-1797960000000",
      "reminder-thebook-1797963440385",
    ]);
    expect(boot.get("reminder-thebook-1797948842245")).toBeUndefined();
    expect(boot.get("reminder-thebook-1797952468936")).toBeUndefined();
  });

  it("settles a reminder that a later firing (already answered) superseded", async () => {
    carry([reminders[2], reminders[3]]);
    const boot = newLedger("boot-2");
    const h = harness(boot, {
      readReminderState: () => ({
        areas: { thebook: { on: true } },
        fired: { thebook: 1797977933485 },
      }),
    });
    await replay.runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key)).toEqual(["f3adbf05-owner-prompt"]);
  });

  it("does not re-dispatch a reminder whose job is off", async () => {
    carry([reminders[2], reminders[3], reminders[4]]);
    const boot = newLedger("boot-2");
    const h = harness(boot, {
      readReminderState: () => ({
        areas: { thebook: { on: false }, orbis: { on: true } },
        fired: { thebook: 1797963440385 },
      }),
    });
    await replay.runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key).toSorted()).toEqual([
      "f3adbf05-owner-prompt",
      "reminder-orbis-1797960000000",
    ]);
    expect(boot.get("reminder-thebook-1797963440385")).toBeUndefined();
  });

  it("pays the newest reminder when its area is off but its root's Auto-remind is on", async () => {
    carry([reminders[2], reminders[3]]);
    const boot = newLedger("boot-2");
    const h = harness(boot, {
      readReminderState: () => ({
        areas: { thebook: { on: false } },
        fired: { thebook: 1797963440385 },
        autoRemind: { global: true, chats: { [SESSION]: true } },
      }),
    });
    await replay.runBootReplay(h.deps);
    expect(h.sent.map((r) => r.key).toSorted()).toEqual([
      "f3adbf05-owner-prompt",
      "reminder-thebook-1797963440385",
    ]);
  });
});
