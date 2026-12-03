import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FreshStartWhy } from "./fresh-start-recap.js";

// REGRESSION 2026-11-30 (bug-log.md `model-switch-context-lost`): the worker's side. A prose turn writes the turns
// another model ran in front of its prompt; a session the resume guard started new takes the fresh-start recap
// instead (it already quotes the chat's last turns); a CLI command stays bare. The real ClaudeCodeWorker with a fake
// stdin, as in cli-command.test.ts; HOME and the session map redirected as in worker.fresh-start-recap.test.ts.
let tmpHome: string;
let realHome: string | undefined;
let ClaudeCodeWorker: typeof import("./worker.js").ClaudeCodeWorker;
const SESSION = "00000000-0000-4000-8000-0000000000aa";

beforeAll(async () => {
  realHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "other-model-home-"));
  process.env.HOME = tmpHome;
  process.env.OPENCLAW_TINKER_BRIDGE_SESSION_MAP = path.join(tmpHome, "session-map.json");
  vi.resetModules();
  ({ ClaudeCodeWorker } = await import("./worker.js"));
});

afterAll(() => {
  if (realHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = realHome;
  }
  delete process.env.OPENCLAW_TINKER_BRIDGE_SESSION_MAP;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function liveWorker(freshStart: FreshStartWhy | null = null) {
  const worker = new ClaudeCodeWorker({ sessionKey: "tinker-sp-other", cwd: "/tmp" } as never);
  const writes: string[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: test reaches private worker state
  const w = worker as any;
  w.proc = { stdin: { write: (s: string) => writes.push(s) } };
  w.running = true;
  w.sessionId = SESSION;
  w.freshStart = freshStart;
  const sent = (i: number): string => JSON.parse(writes[i]).message.content;
  const finish = () =>
    w.onStdoutChunk(
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: SESSION })}\n`,
    );
  return { worker, writes, sent, finish };
}

describe("ClaudeCodeWorker sends the turns another model ran", () => {
  it("writes them in front of the prompt", async () => {
    const { worker, sent, finish } = liveWorker();
    const turn = worker.send({ userText: "hola", missedTurns: () => "BLOCK" } as never);
    expect(sent(0)).toBe("BLOCK\n\nhola");
    finish();
    await turn;
  });

  it("writes the prompt alone when there are none, or the builder fails", async () => {
    const { worker, sent, finish } = liveWorker();
    const a = worker.send({ userText: "uno", missedTurns: () => null } as never);
    expect(sent(0)).toBe("uno");
    finish();
    await a;
    const b = worker.send({
      userText: "dos",
      missedTurns: () => {
        throw new Error("history unreadable");
      },
    } as never);
    expect(sent(1)).toBe("dos");
    finish();
    await b;
  });

  it("lets a fresh-start recap win: it already quotes the chat's last turns", async () => {
    const { worker, sent, finish } = liveWorker({
      reason: "missing",
      transcriptPath: "/gone.jsonl",
    });
    const missed = vi.fn(() => "MISSED");
    const turn = worker.send({
      userText: "hola",
      freshRecap: () => "RECAP",
      missedTurns: missed,
    } as never);
    expect(sent(0)).toBe("RECAP\n\nhola");
    expect(missed).not.toHaveBeenCalled();
    finish();
    await turn;
  });

  it("leaves a CLI command bare", async () => {
    const { worker, sent, finish } = liveWorker();
    const missed = vi.fn(() => "MISSED");
    const turn = worker.send({ userText: "/compact", missedTurns: missed } as never);
    expect(sent(0)).toBe("/compact");
    expect(missed).not.toHaveBeenCalled();
    finish();
    await turn;
  });
});
