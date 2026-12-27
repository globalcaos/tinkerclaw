import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionWorkerPool } from "./worker-pool.js";
import type { WorkerSpawnParams } from "./worker.js";

// FORK 2026-12-22 (bug id pool-cap-not-held): what a run gets when every worker is busy. Driven through the real stream
// fn and the real pool; only the `claude` process is a fake. Like the real worker, it is neither alive nor busy until
// its prompt is sent, busy from then on, and alive once its process is up.
const harness = vi.hoisted(() => ({ pool: null as unknown }));
vi.mock("./worker-pool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./worker-pool.js")>()),
  getPool: () => harness.pool,
}));

import { clearSessionMap, getSessionMapPath } from "./session-map.js";
import { createClaudeCodeStreamFn } from "./stream.js";

const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5-5" };

class FakeClaude {
  readonly sessionKey: string;
  readonly openclawSessionKey?: string;
  readonly openclawSessionId?: string;
  sessionId: string | null = null;
  readonly sent: string[] = [];
  /** Background tasks that outlive its turn (a Monitor): they keep it busy. */
  background = 0;
  private up = false;
  private open = 0;
  private endTurn: (() => void) | null = null;
  constructor(params: WorkerSpawnParams) {
    this.sessionKey = params.sessionKey;
    this.openclawSessionKey = params.openclawSessionKey;
    this.openclawSessionId = params.openclawSessionId;
  }
  isAlive() {
    return this.up;
  }
  isBusy() {
    return this.open > 0 || this.background > 0;
  }
  kill() {
    this.up = false;
  }
  on() {}
  off() {}
  async send({ userText }: { userText: string }) {
    this.open += 1;
    await Promise.resolve(); // its process starts
    this.up = true;
    peak = Math.max(peak, started.filter((worker) => worker.up).length);
    this.sent.push(userText.split("\n")[0]); // the bridge adds its chat-row contract below the prompt
    await new Promise<void>((resolve) => {
      this.endTurn = resolve;
    });
    this.open -= 1;
    return {
      type: "result",
      subtype: "success",
      is_error: false,
      result: `answer to ${this.sent.at(-1)}`,
      num_turns: 1,
      duration_ms: 1,
      session_id: `cli-of-${this.openclawSessionId}`,
    };
  }
  answer() {
    this.endTurn?.();
    this.endTurn = null;
  }
}

let folder: string;
let pool: SessionWorkerPool;
let started: FakeClaude[];
/** The most processes that were up at once. */
let peak: number;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  vi.useFakeTimers();
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "worker-admission-"));
  for (const [name, value] of [
    ["OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(folder, "session-map.json")],
    ["XDG_RUNTIME_DIR", folder],
    ["OPENCLAW_STATE_DIR", folder], // the first prompts of the runs that a test leaves open are kept here
  ] as const) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  expect(getSessionMapPath().startsWith(folder)).toBe(true); // clearSessionMap() deletes this file
  clearSessionMap();
  started = [];
  peak = 0;
  const { SessionWorkerPool: Pool } =
    await vi.importActual<typeof import("./worker-pool.js")>("./worker-pool.js");
  pool = new Pool({
    maxWorkers: 2,
    sweepIntervalMs: 0,
    freeMemBytes: () => 64 * 2 ** 30,
    createWorker: (params) => {
      const worker = new FakeClaude(params);
      started.push(worker);
      return worker as unknown as ReturnType<SessionWorkerPool["getOrCreate"]>;
    },
  });
  harness.pool = pool;
});

afterEach(() => {
  vi.useRealTimers();
  pool.dispose();
  harness.pool = null;
  clearSessionMap();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(folder, { recursive: true, force: true });
});

/** One prompt in the chat `name`; `text` is what the chat gets, once it has it. */
function prompt(name: string, text = `prompt of ${name}`, key = `agent:main:tinker:${name}`) {
  const stop = new AbortController();
  const got: { text?: string } = {};
  const run = (async () => {
    const stream = await createClaudeCodeStreamFn()(
      MODEL as never,
      { systemPrompt: "One prompt.", messages: [{ role: "user", content: text }] } as never,
      {
        signal: stop.signal,
        __openclawRunId: `run-${name}-${text}`,
        __openclawSessionKey: key,
        __openclawSessionId: `oc-${name}`,
      } as never,
    );
    const message = (await stream.result()) as { content: Array<{ text?: string }> };
    got.text = message.content.map((block) => block.text ?? "").join("");
  })();
  return { got, run, stop };
}

/** The error card a chat got instead of an answer. */
function cardOf(got: { text?: string }): Record<string, unknown> {
  expect(got.text).toMatch(/^__ERR_ENV__:/);
  return JSON.parse((got.text ?? "").slice("__ERR_ENV__:".length)) as Record<string, unknown>;
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("runs that find every worker busy", () => {
  it("wait for a place: four that start together never run more than two processes, and all get their answer", async () => {
    const runs = ["a", "b", "c", "d"].map((name) => prompt(name));
    await pass(5_000);
    expect(started.map((worker) => worker.sent)).toEqual([["prompt of a"], ["prompt of b"]]);

    started[0].answer(); // one place comes free: one of the two that wait gets it
    await pass(1_000);
    expect(started).toHaveLength(3);

    started[1].answer();
    started[2].answer();
    await pass(1_000);
    started[3].answer();
    await pass(0);
    expect(runs.map((run) => run.got.text)).toEqual([
      "answer to prompt of a",
      "answer to prompt of b",
      "answer to prompt of c",
      "answer to prompt of d",
    ]);
    expect(peak).toBe(2);
  });

  it("end at once on Stop, as a stopped turn does, and start nothing", async () => {
    prompt("a");
    prompt("b");
    const waiting = prompt("c");
    await pass(2_000);
    expect(started).toHaveLength(2);
    waiting.stop.abort(new Error("Reply operation aborted by user"));
    await pass(0);
    expect(cardOf(waiting.got)).toMatchObject({ category: "interrupted", headline: "Stopped." });
    started[0].answer();
    await pass(120_000);
    expect(started).toHaveLength(2);
  });

  it("give up after a minute, with a card that names the cap and says what to do", async () => {
    prompt("a");
    prompt("b");
    const waiting = prompt("c");
    await pass(59_000);
    expect(started).toHaveLength(2);
    expect(waiting.got.text).toBeUndefined();
    await pass(2_000);
    const card = cardOf(waiting.got);
    expect(card).toMatchObject({ category: "busy", fatal: true });
    expect(card.headline).toMatch(/\b2\b/);
    expect(card.explanation).toMatch(/not sent.*again when/i);
    expect(started).toHaveLength(2);
  });

  // FORK 2026-12-22 (bug id sub-agents-give-up-on-a-small-machine): 4 GB give four places, and a chat may start five
  // sub-agents.
  it.each([
    ["sub-agents", (name: string) => `agent:main:subagent:${name}`],
    ["cron runs", (name: string) => `agent:main:cron:${name}:run:1`],
  ])(
    "wait longer when nobody watches them: %s with three minutes of work all run",
    async (_name, key) => {
      const runs = ["a", "b", "c", "d", "e"].map((name) => prompt(name, name, key(name)));
      for (let done = 0; done < 5; ) {
        await pass(3 * 60_000);
        expect(started.length).toBeGreaterThan(done);
        while (done < started.length) {
          started[done++].answer();
        }
        await pass(1_000);
      }
      expect(runs.map((run) => run.got.text)).toEqual(
        ["a", "b", "c", "d", "e"].map((n) => `answer to ${n}`),
      );
      expect(peak).toBe(2);
    },
  );

  it("give up before core takes them for hung, when nobody watches them", async () => {
    prompt("a");
    prompt("b");
    const waiting = prompt("c", "c", "agent:main:subagent:c");
    await pass(8 * 60_000);
    expect(waiting.got.text).toBeUndefined();
    await pass(110_000);
    expect(cardOf(waiting.got)).toMatchObject({ category: "busy" });
  });

  it("CONTROL: a chat whose worker is there never waits, though a background task keeps it busy", async () => {
    prompt("a");
    prompt("b");
    await pass(0);
    started[0].background = 1;
    started[0].answer();
    await pass(0);
    prompt("a", "second");
    await pass(0);
    expect(started[0].sent).toEqual(["prompt of a", "second"]);
    expect(started).toHaveLength(2);
  });
});
