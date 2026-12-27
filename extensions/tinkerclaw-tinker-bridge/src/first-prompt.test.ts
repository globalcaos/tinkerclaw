import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-22 (bug id first-prompt-lost-at-restart). A new chat's first prompt is in no transcript until claude has
// answered. The gateway goes while claude starts; the next one's boot recovery asks a claude that never saw the prompt to go
// on. The real stream function, once per gateway; the pool and claude are stand-ins.
const harness = vi.hoisted(() => ({ pool: null as unknown }));
vi.mock("./worker-pool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./worker-pool.js")>()),
  getPool: () => harness.pool,
}));

import { __resetAdoptionScanForTest, armAdoptionScan } from "./restart-reattach.js";
import { createClaudeCodeStreamFn } from "./stream.js";

/** What core calls when a message is typed into a run, and when the user stops a chat. The bridge puts both there. */
const STEER = Symbol.for("tinkerclaw.embedded.inflightSteerHook");
const REATTACH = Symbol.for("openclaw.bridgeReattach");
const core = globalThis as {
  [seam: symbol]: {
    hook?: (sessionId: string, text: string) => boolean;
    stop?: (tab: string) => void;
  };
};

const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5" };
const TAB = "agent:main:tinker:first";
const PROMPT = "Send the invoices.";
const RESUME = "[System] The gateway restarted and interrupted your previous turn. Resume it.";
/** A prompt as it comes when a plugin has a block for it: the block, and the gateway's stamp behind it. */
const behindBlock = (time: string, words: string) =>
  `## Architect turn\nYou plan, others build.\n\n[Tue 2026-12-22 ${time} CET] ${words}`;

type Line = Record<string, unknown>;
const answers = (text: string): Line[] => [
  { type: "system", subtype: "init", session_id: "cli-1" },
  { type: "assistant", message: { id: text, content: [{ type: "text", text }] } },
  { type: "result", subtype: "success", is_error: false, num_turns: 1, result: text },
];

/**
 * A gateway starts, and with it the chat's claude, which plays these turns. With none left it is still starting: it is not
 * given the prompt, and the run waits.
 */
function gateway(...turns: Line[][]) {
  const sent: string[] = [];
  const listeners = new Set<(evt: { type: string; line: Line }) => void>();
  const play = (lines: Line[]) => {
    lines.forEach((line) => listeners.forEach((hear) => hear({ type: "stream_line", line })));
    return lines.at(-1);
  };
  let fail: (err: Error) => void = () => {};
  const worker = {
    sessionId: null,
    cwd: "/",
    isAlive: () => true,
    kill: () => undefined,
    steer: () => true,
    on: (_event: string, listener: (evt: { type: string; line: Line }) => void) =>
      listeners.add(listener),
    off: (_event: string, listener: (evt: { type: string; line: Line }) => void) =>
      listeners.delete(listener),
    send: (turn: { userText: string; signal?: AbortSignal; onOpen: () => void }) =>
      new Promise((resolve, reject) => {
        fail = reject;
        turn.signal?.addEventListener("abort", () => reject(new Error("stopped")));
        const lines = turns.shift();
        if (lines) {
          turn.onOpen();
          sent.push(turn.userText);
          resolve(play(lines));
        }
      }),
  };
  /** Its claude still has the turn of `runId`, which the gateway before it had frozen. Without lines it is at work on it. */
  const holds = (runId: string, lines?: Line[]) =>
    Object.assign(worker, {
      steer: () => !lines,
      hasPendingTurn: () => true,
      frozenTurn: () => ({ runId, startedAt: 1 }),
      resumeTurn: () => (lines ? Promise.resolve(play(lines)) : new Promise(() => {})),
    });
  const pool = {
    going: false,
    get: () => undefined,
    getOrCreate: () => worker,
    takeThinkLevelPending: () => undefined,
  };
  harness.pool = pool;
  return { sent, claudeDies: () => fail(new Error("claude subprocess exited")), pool, holds };
}

/** A run of the chat. It is over when the returned promise resolves: with what it said on its lifecycle start. */
async function run(
  text: string,
  over: {
    id?: string;
    tab?: string;
    conversation?: string;
    history?: Array<{ role: string; content: string }>;
    signal?: AbortSignal;
    toolsOff?: boolean;
  } = {},
): Promise<Record<string, unknown>> {
  const id = over.id ?? "run";
  let start: Record<string, unknown> = {};
  const off = onAgentEvent((evt) => {
    if (evt.runId === id && evt.stream === "lifecycle" && evt.data?.phase === "start") {
      start = evt.data;
    }
  });
  try {
    const stream = createClaudeCodeStreamFn({ cwd: "/" })(
      MODEL as never,
      {
        systemPrompt: "x",
        messages: [...(over.history ?? []), { role: "user", content: text }],
      } as never,
      {
        signal: over.signal,
        __openclawRunId: id,
        __openclawSessionKey: over.tab ?? TAB,
        __openclawSessionId: over.conversation ?? "oc-1",
        __openclawToolsOff: over.toolsOff,
      } as never,
    );
    await (await stream).result();
    await new Promise((r) => setImmediate(r));
    return start;
  } finally {
    off();
  }
}

/** Until the run waits for its claude. */
const settled = () => new Promise((r) => setTimeout(r, 30));

let folder: string;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "first-prompt-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", folder);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  harness.pool = null;
  fs.rmSync(folder, { recursive: true, force: true });
});

describe("the first prompt of a chat, when the gateway goes before claude was given it", () => {
  it("is given to claude by the next run, which names the run it came from", async () => {
    gateway();
    void run(PROMPT, { id: "run-1" });
    await settled();

    const next = gateway(answers("Sent."), answers("Good."));
    const start = await run(RESUME, { id: "run-2" });

    expect(next.sent[0]).toContain(PROMPT);
    expect(next.sent[0]).not.toContain(RESUME); // there is no turn to go on with
    expect(start).toMatchObject({ resumesRunId: "run-1" });
    // claude has it now, so no later run brings it again
    expect(await run("Thanks.", { id: "run-3" })).not.toHaveProperty("resumesRunId");
    expect(next.sent[1]).not.toContain(PROMPT);
  });

  it("is given to claude also when the request to go on comes behind a plugin's block", async () => {
    gateway();
    void run(behindBlock("20:10", PROMPT), { id: "run-1" });
    await settled();

    const next = gateway(answers("Sent."));
    await run(behindBlock("20:11", RESUME), { id: "run-2" });
    expect(next.sent[0]).toContain(PROMPT);
    expect(next.sent[0]).not.toContain(RESUME);
  });

  it("is given also after two such restarts, with what was said between them, each once", async () => {
    gateway();
    void run(PROMPT, { id: "run-1" });
    await settled();
    gateway();
    void run("And the reminder.", { id: "run-2" });
    await settled();

    const next = gateway(answers("Both sent."));
    const start = await run("Any news?", { id: "run-3" });
    expect(next.sent[0]).toContain(`${PROMPT}\n\nAnd the reminder.\n\nAny news?`);
    expect(next.sent[0].split(PROMPT)).toHaveLength(2);
    expect(start).toMatchObject({ resumesRunId: "run-2" }); // the ledger has moved run-1's prompt there
  });

  it("brings along what was typed into its run meanwhile", async () => {
    gateway();
    void run(PROMPT, { id: "run-1" });
    await settled();
    expect(core[STEER].hook?.("oc-1", "And the reminder.")).toBe(true);

    const next = gateway(answers("Both sent."));
    expect(await run(RESUME)).toMatchObject({ resumesRunId: "run-1" });
    expect(next.sent[0]).toContain(`${PROMPT}\n\nAnd the reminder.`);
  });

  it.each([
    ["is given also when it waited behind the answer of a cut turn", answers("Sent."), true],
    ["is not said twice when it had joined a cut turn", undefined, false],
  ])("%s, and a second restart came", async (_what, cutTurn, brought) => {
    gateway();
    void run(PROMPT, { id: "run-1" });
    await settled();
    gateway().holds("run-1", cutTurn); // claude had been given it, and had said nothing yet
    void run("And the reminder.", { id: "run-2" });
    await settled();

    const next = gateway(answers("Done."));
    const start = await run(RESUME, { id: "run-3" });
    expect(next.sent[0].includes("And the reminder.")).toBe(brought);
    expect(next.sent[0].includes(RESUME)).toBe(!brought);
    expect(start.resumesRunId).toBe(brought ? "run-2" : undefined);
    expect(next.sent[0]).not.toContain(PROMPT);
  });

  it("is kept also when the stopping gateway ended its claude and with it the run", async () => {
    const first = gateway();
    const cut = run(PROMPT, { id: "run-1" });
    await settled();
    first.pool.going = true; // SessionWorkerPool.killAll, at SIGTERM
    first.claudeDies();
    await cut;

    const next = gateway(answers("Sent."));
    await run(RESUME);
    expect(next.sent[0]).toContain(PROMPT);
  });

  const stamped = `[Tue 2026-12-22 20:10 CET] ${PROMPT}`;
  it.each([
    ["the gateway sends the same prompt again", stamped, `[Tue 2026-12-22 20:11 CET] ${PROMPT}`],
    [
      "it is sent again behind a plugin's block",
      behindBlock("20:10", PROMPT),
      behindBlock("20:11", PROMPT),
    ],
    [
      "the gateway quotes it in a message of its own",
      stamped,
      `[System] Answer:\n\n1. (20:11)\n${PROMPT}`,
    ],
  ])("is not said twice when %s", async (_what, first, text) => {
    gateway();
    void run(first, { id: "run-1" });
    await settled();

    const next = gateway(answers("Sent."));
    await run(text, { id: "run-1" });
    expect(next.sent[0].split(PROMPT)).toHaveLength(2);
  });

  it("lies in the owner's own state folder, for nobody else to read, and for a day", async () => {
    gateway();
    void run(PROMPT, { id: "run-1" });
    await settled();
    const kept = fs
      .readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
    expect(kept).toHaveLength(1);
    expect(fs.statSync(kept[0]).mode & 0o777).toBe(0o600);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 60 * 60_000 });
    const next = gateway(answers("Hello."), answers("Yes."));
    await run("Good morning.", { conversation: "oc-2" }); // another chat clears it away
    expect(fs.existsSync(kept[0])).toBe(false);
    await run("Are you there?");
    expect(next.sent[1]).not.toContain(PROMPT);
  });
});

// The Stop comes before recovery does, or while the old gateway goes: no run is there to stop, or it leaves its prompt.
describe("a Stop between the first prompt and the next one", () => {
  afterEach(() => {
    delete core[REATTACH];
    __resetAdoptionScanForTest();
  });

  it.each([
    ["ends the prompt that claude was not given", TAB, false],
    ["leaves it alone when it was in another chat", "agent:main:tinker:other", true],
  ])("%s", async (_what, tab, brought) => {
    gateway();
    void run(PROMPT, { id: "run-1" });
    await settled();

    const next = gateway(answers("Hello."));
    armAdoptionScan(() => harness.pool as never, {
      root: path.join(folder, "workers"), // none was left, neither here nor in systemd
      run: async () => ({ ok: true, stdout: "" }),
    }); // index.ts: so core reaches the bridge
    core[REATTACH].stop?.(tab);
    const start = await run("Good morning.", { id: "run-2" });
    expect(next.sent[0].includes(PROMPT)).toBe(brought);
    expect("resumesRunId" in start).toBe(brought);
  });
});

describe("CONTROL: no later run brings a prompt along", () => {
  it("whose run was stopped by the user, or failed", async () => {
    const stop = new AbortController();
    const first = gateway();
    const stopped = run("Delete the old logs.", { signal: stop.signal });
    await settled();
    stop.abort();
    await stopped;
    const failed = run("Move the new ones.");
    await settled();
    first.claudeDies();
    await failed;

    const next = gateway(answers("Hello."));
    await run("Good morning.");
    expect(next.sent[0]).not.toMatch(/Delete the old logs|Move the new ones/);
  });

  it.each([
    ["is in the chat's transcript", { history: [{ role: "assistant", content: "Hello." }] }],
    ["is a sub-agent's task", { tab: "agent:main:subagent:1" }],
    ["is a one-shot's", { tab: "temp:tab-name:1" }],
    ["goes to a run without tools", { toolsOff: true }],
  ])("that %s", async (_what, over) => {
    gateway();
    void run(PROMPT, over);
    await settled();
    const next = gateway(answers("Hello."));
    await run("Good morning.", over);
    expect(next.sent[0]).not.toContain(PROMPT);
  });

  it("that is a command for the CLI", async () => {
    gateway();
    void run("/compact");
    await settled();
    const next = gateway(answers("Hello."));
    await run("Good morning.");
    expect(next.sent[0]).not.toContain("/compact");
  });
});
