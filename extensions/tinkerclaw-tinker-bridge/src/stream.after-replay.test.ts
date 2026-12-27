import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolWorker, SessionWorkerPool } from "./worker-pool.js";
import type { WorkerSpawnParams } from "./worker.js";

// FORK 2026-12-22 (bug id prompt-lost-after-replay). A restart leaves a worker with a turn in it, and the first run of
// that chat takes the turn. When that run brings a prompt of its own and the turn is already over, or the prompt is a
// CLI command, the prompt cannot join the turn. It was then only logged: the chat showed the old answer and the new
// prompt was gone.
//
// Driven through the real stream fn, the real pool and a real adopted worker on the file transport: the test plays the
// CLI at the other end of its files. A worker the pool starts anew is a fake that keeps what it was started with.
const harness = vi.hoisted(() => ({ pool: null as unknown }));
vi.mock("./worker-pool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./worker-pool.js")>()),
  getPool: () => harness.pool,
}));

import { FAST_FAIL_INIT_SILENT_MS } from "./defaults.js";
import { readLimitResumes } from "./limit-resume.js";
import { adoptLeftoverWorkers } from "./restart-reattach.js";
import { createClaudeCodeStreamFn } from "./stream.js";
import { buildUnpromptedWakeMessage, setUnpromptedWakeSender } from "./unprompted-turn.js";
import { WorkerPoolFullError } from "./worker-admission.js";
import {
  prepareWorkerDir,
  readWorkerMeta,
  type UnitCommand,
  type WorkerMeta,
  writeWorkerMeta,
} from "./worker-transport.js";

const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-opus-5" };
const UNIT = "tinkerclaw-worker-ar";
const KEY = "tinker-sp-ar";
const TAB = "agent:main:tinker:ar";
const OLD_SESSION = "cli-old";

type Line = Record<string, unknown>;
type Given = { type: string; request_id?: string; message?: { content: string } };
const init: Line = { type: "system", subtype: "init", session_id: OLD_SESSION };
const says = (id: string, text: string): Line => ({
  type: "assistant",
  session_id: OLD_SESSION,
  message: { id, role: "assistant", content: [{ type: "text", text }] },
});
const usesTool = (id: string, tool: string): Line => ({
  type: "assistant",
  session_id: OLD_SESSION,
  message: {
    id,
    role: "assistant",
    content: [{ type: "tool_use", id: tool, name: "Bash", input: { command: "true" } }],
  },
});
const ends = (result: string, over: Line = {}): Line => ({
  type: "result",
  subtype: "success",
  session_id: OLD_SESSION,
  is_error: false,
  num_turns: 1,
  duration_ms: 10,
  result,
  usage: { input_tokens: 1, output_tokens: 5 },
  ...over,
});
const OLD_TURN = [init, says("old-1", "The build is green."), ends("The build is green.")];
const jsonl = (lines: Line[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");

async function waitFor(check: () => boolean, what: string, ms = 4000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) {
      throw new Error(`not in time: ${what}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A worker the pool starts: what it was started with, what it was sent, and the turns it plays back. */
class NewProcess {
  readonly sessionKey: string;
  readonly openclawSessionKey?: string;
  readonly openclawSessionId?: string;
  readonly cwd = "/";
  sessionId: string | null = null;
  readonly sent: string[] = [];
  private readonly listeners = new Set<(evt: { type: string; line: unknown }) => void>();
  constructor(readonly params: WorkerSpawnParams) {
    this.sessionKey = params.sessionKey;
    this.openclawSessionKey = params.openclawSessionKey;
    this.openclawSessionId = params.openclawSessionId;
  }
  isAlive = () => true;
  isBusy = () => false;
  kill = () => undefined;
  steer = () => false;
  on = (event: string, listener: (evt: { type: string; line: unknown }) => void) => {
    if (event === "stream_line") {
      this.listeners.add(listener);
    }
  };
  off = (_event: string, listener: (evt: { type: string; line: unknown }) => void) => {
    this.listeners.delete(listener);
  };
  send = async ({ userText, onOpen }: { userText: string; onOpen?: () => void }) => {
    onOpen?.();
    this.sent.push(userText);
    const lines = newTurns.shift() ?? [ends("")];
    for (const line of lines) {
      for (const listener of this.listeners) {
        listener({ type: "stream_line", line });
      }
    }
    return lines.at(-1);
  };
}

let folder: string;
let pool: SessionWorkerPool;
let started: NewProcess[];
let newTurns: Line[][];
let systemctlCalls: string[];
const saved: Record<string, string | undefined> = {};

async function newPool(): Promise<void> {
  const { SessionWorkerPool: Pool } =
    await vi.importActual<typeof import("./worker-pool.js")>("./worker-pool.js");
  pool = new Pool({
    sweepIntervalMs: 0,
    freeMemBytes: () => 64 * 2 ** 30,
    createWorker: (params): PoolWorker => {
      const worker = new NewProcess(params);
      started.push(worker);
      return worker as unknown as PoolWorker;
    },
  });
  harness.pool = pool;
}

beforeEach(async () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "after-replay-"));
  for (const [name, value] of [
    ["XDG_RUNTIME_DIR", folder],
    ["TINKERCLAW_CGROUP_ROOT", path.join(folder, "cgroup")],
    ["OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(folder, "session-map.json")],
    ["OPENCLAW_TINKER_BRIDGE_LIMIT_RESUME", path.join(folder, "limit-resume.json")],
  ] as const) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  started = [];
  newTurns = [];
  systemctlCalls = [];
  await newPool();
});

afterEach(() => {
  pool.dispose();
  pool.killAll(); // lets go of the adopted worker; nothing is stopped
  harness.pool = null;
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(folder, { recursive: true, force: true });
});

/** The worker the last gateway left with a turn in it, and the CLI at the other end of its files. */
async function leftWorker(out: Line[], over: Partial<WorkerMeta> & { exit?: string } = {}) {
  const { exit, ...metaOver } = over;
  const dir = prepareWorkerDir(UNIT);
  const meta: WorkerMeta = {
    version: 1,
    unit: UNIT,
    sessionKey: KEY,
    openclawSessionKey: TAB,
    cliSessionId: OLD_SESSION,
    cwd: "/",
    model: MODEL.id,
    createdAt: 1,
    turn: { startOffset: 0, startedAt: 1 },
    ...metaOver,
  };
  writeWorkerMeta(dir, meta);
  const outFile = path.join(dir, "out");
  fs.appendFileSync(outFile, jsonl(out));
  if (exit !== undefined) {
    fs.writeFileSync(path.join(dir, "exit"), exit);
  }
  const fifo = fs.openSync(path.join(dir, "in"), fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
  const systemctl: UnitCommand = async (args) => {
    if (args[0] === "show") {
      const active = exit === undefined ? "active" : "inactive";
      return { ok: true, stdout: `ActiveState=${active}\nFreezerState=running\n` };
    }
    systemctlCalls.push(args.join(" "));
    return { ok: true, stdout: "" };
  };
  await adoptLeftoverWorkers(pool, { run: systemctl });
  let heard = "";
  let answered = 0;
  /** The user messages the CLI was given, in order. It says yes to the control requests among them. */
  const prompts = (): string[] => {
    try {
      const chunk = Buffer.alloc(262_144);
      for (;;) {
        heard += chunk.subarray(0, fs.readSync(fifo, chunk)).toString();
      }
    } catch {
      // EAGAIN: all of it read for now
    }
    const given = heard
      .split("\n")
      .slice(0, -1)
      .map((text) => JSON.parse(text) as Given);
    const asked = given.filter((message) => message.type === "control_request");
    for (const { request_id } of asked.slice(answered)) {
      const response = { subtype: "success", request_id };
      fs.appendFileSync(outFile, jsonl([{ type: "control_response", response }]));
    }
    answered = asked.length;
    return given
      .filter((message) => message.type === "user")
      .map((message) => message.message?.content ?? "");
  };
  return {
    dir,
    prompts,
    print: (...lines: Line[]) => fs.appendFileSync(outFile, jsonl(lines)),
    die: (status: string) => fs.writeFileSync(path.join(dir, "exit"), status),
    /** The gateway goes and leaves its workers; the next one adopts them. */
    nextGateway: async () => {
      pool.dispose();
      pool.killAll();
      await newPool();
      await adoptLeftoverWorkers(pool, { run: systemctl });
    },
    close: () => fs.closeSync(fifo),
  };
}

type Reply = {
  content: Array<{ type: string; text?: string }>;
  usage: { output: number };
  channelReply?: unknown;
  outcome?: unknown;
};

/** The first run of the chat after the restart, with a prompt of its own. */
function run(
  prompt: string,
  options: Record<string, unknown> = {},
  systemPrompt = "You are T.",
  key = KEY,
) {
  const stop = new AbortController();
  const state: { reply?: Reply } = {};
  const done = (async () => {
    const stream = await createClaudeCodeStreamFn({ sessionKey: key })(
      MODEL as never,
      { systemPrompt, messages: [{ role: "user", content: prompt }] } as never,
      {
        signal: stop.signal,
        __openclawRunId: "run-new",
        __openclawSessionKey: TAB,
        ...options,
      } as never,
    );
    state.reply = (await stream.result()) as unknown as Reply;
  })();
  return {
    stop,
    done,
    ended: () => state.reply !== undefined,
    text: () => (state.reply?.content ?? []).map((block) => block.text ?? "").join(""),
    reply: () => state.reply,
  };
}

describe("a new prompt that finds the turn of before the restart already over", () => {
  it("gets its own answer, below the old one", async () => {
    const cli = await leftWorker(OLD_TURN);
    const turn = run("Now the docs.");
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the prompt or the end");
    expect(cli.prompts()).toHaveLength(1);
    expect(cli.prompts()[0]).toContain("Now the docs.");
    cli.print(init, says("new-1", "The docs are done."), ends("The docs are done."));
    await turn.done;
    expect(turn.text()).toBe("The build is green.\n\nThe docs are done.");
    expect(turn.reply()?.usage.output).toBe(10); // both turns were paid for
    cli.close();
  });

  it("carries what every prompt carries to the CLI", async () => {
    const cli = await leftWorker(OLD_TURN);
    const system = "You are T.\n## Runtime\nchannel=webchat";
    const turn = run("Now the docs.", { __openclawStablePromptChars: 10 }, system);
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the prompt or the end");
    expect(cli.prompts()).toEqual([
      expect.stringMatching(
        /^<turn_context>[\s\S]*channel=webchat[\s\S]*Now the docs\.[\s\S]*chat-row contract/,
      ),
    ]);
    cli.print(init, says("new-1", "Done."), ends("Done."));
    await turn.done;
    cli.close();
  });

  it("goes to a new process with the chat's own setup when the old one has ended", async () => {
    const cli = await leftWorker(OLD_TURN, { exit: "137" });
    await new Promise((r) => setTimeout(r, 400)); // the channel sees the exit and holds it for the answer
    newTurns = [[says("new-1", "The docs are done."), ends("The docs are done.")]];
    const turn = run("Now the docs.");
    await turn.done;
    expect(started).toHaveLength(1);
    expect(started[0].params).toMatchObject({
      systemPromptAppend: "You are T.",
      resumeSessionId: OLD_SESSION,
    });
    expect(started[0].sent).toEqual([expect.stringContaining("Now the docs.")]);
    expect(turn.text()).toBe("The build is green.\n\nThe docs are done.");
    cli.close();
  });

  it("goes to a new process also when the exit is seen only after the answer was read", async () => {
    const cli = await leftWorker(OLD_TURN, { exit: "137" });
    newTurns = [[says("new-1", "The docs are done."), ends("The docs are done.")]];
    const turn = run("Now the docs."); // at once: the channel has not looked at the files yet
    await turn.done;
    expect(started.map((worker) => worker.sent.length)).toEqual([1]);
    expect(turn.text()).toBe("The build is green.\n\nThe docs are done.");
    cli.close();
  });

  it("is not sent when it is the very prompt of that turn, dispatched again", async () => {
    const recorded = { startOffset: 0, startedAt: 1, runId: "run-of-the-old-turn" };
    const cli = await leftWorker(OLD_TURN, { turn: recorded });
    const turn = run("Is the build green?", { __openclawRunId: "run-of-the-old-turn" });
    await turn.done;
    expect(turn.text()).toBe("The build is green.");
    expect(cli.prompts()).toEqual([]);
    cli.close();
  });

  it("is not put into that turn a second time either, while it still runs", async () => {
    const recorded = { startOffset: 0, startedAt: 1, runId: "run-of-the-old-turn" };
    const cli = await leftWorker([init, says("old-1", "The build is")], { turn: recorded });
    const turn = run("Is the build green?", { __openclawRunId: "run-of-the-old-turn" });
    await new Promise((r) => setTimeout(r, 50));
    cli.print(ends("The build is green."));
    await turn.done;
    expect(turn.text()).toBe("The build is green.");
    expect(cli.prompts()).toEqual([]);
    cli.close();
  });

  it("does not get what the CLI said on its own behind the old turn, which has a run of its own", async () => {
    const wakes: string[] = [];
    setUnpromptedWakeSender(async (wake) => void wakes.push(wake.idempotencyKey));
    const ownTurn = [
      init,
      says("own-1", "The backup is done, too."),
      ends("The backup is done, too."),
    ];
    const cli = await leftWorker([...OLD_TURN, ...ownTurn]); // read in one go
    const turn = run("Now the docs.");
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the prompt or the end");
    cli.print(init, says("new-1", "The docs are done."), ends("The docs are done."));
    await turn.done;
    setUnpromptedWakeSender(null);
    expect(turn.text()).toBe("The build is green.\n\nThe docs are done.");
    expect(wakes).toHaveLength(1);
    cli.close();
  });

  it("shows an old answer that came only with the result, and a new one that opens like it", async () => {
    const opening = "I looked at all four files of the folder you named, one by one, and ";
    const cli = await leftWorker([init, ends(`${opening}the first is broken.`)]);
    const turn = run("And after the repair?");
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the prompt or the end");
    cli.print(init, ends(`${opening}none is broken.`));
    await turn.done;
    expect(turn.text()).toBe(`${opening}the first is broken.\n\n${opening}none is broken.`);
    cli.close();
  });
});

describe("a CLI command that finds the turn of before the restart still running", () => {
  const COMPACTED = [
    {
      type: "system",
      subtype: "compact_boundary",
      session_id: OLD_SESSION,
      compact_metadata: { trigger: "manual", pre_tokens: 90_000, post_tokens: 9_000 },
    },
    ends(""),
  ];

  it("runs when that turn has ended, bare, and reports below the old answer", async () => {
    const cli = await leftWorker([init, says("old-1", "The build is green.")]);
    const turn = run("/compact keep the plan");
    await new Promise((r) => setTimeout(r, 50));
    expect(cli.prompts()).toEqual([]); // not into the running turn
    cli.print(ends("The build is green."));
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the command or the end");
    expect(cli.prompts()).toEqual(["/compact keep the plan"]);
    cli.print(...COMPACTED);
    await turn.done;
    expect(turn.text()).toMatch(/^The build is green\.\n\n⚙️ Compacted the Claude CLI's context/);
    cli.close();
  });

  it("runs in a new process when that turn dies, and the chat says that the answer was cut", async () => {
    const cli = await leftWorker([init, says("old-1", "The build is")]);
    newTurns = [COMPACTED];
    const turn = run("/compact");
    await new Promise((r) => setTimeout(r, 50));
    cli.die("137");
    await turn.done;
    expect(started.map((worker) => worker.sent)).toEqual([["/compact"]]);
    expect(turn.text()).toMatch(/^The build is\n\n.*cut.*\n\n⚙️ Compacted/i);
    expect(turn.text()).not.toContain("__ERR_ENV__"); // it would mark the whole reply as failed
    cli.close();
  });

  it("is not sent after a Stop during that turn", async () => {
    const cli = await leftWorker([init, says("old-1", "The build is")]);
    const turn = run("/compact");
    await new Promise((r) => setTimeout(r, 50));
    turn.stop.abort(new Error("Reply operation aborted by user"));
    await waitFor(() => systemctlCalls.some((c) => c.startsWith("kill")), "the stop");
    cli.die("143");
    await turn.done;
    expect(started).toEqual([]);
    expect(cli.prompts()).toEqual([]);
    expect(turn.text()).toContain("Stopped.");
    cli.close();
  });
});

// FORK 2026-12-22 (bug id background-reply-lost): Claude had told of a background job by itself, the wake for that answer
// waited behind a turn, and the restart froze the turn. When the wake is the chat's first run after it, that run showed the
// frozen turn only, and nobody asks for the background answer again.
describe("a wake that finds the turn of before the restart", () => {
  const OWN = "bgt-own-1";
  const ownTurn = [init, says("own-1", "The backup is done."), ends("The backup is done.")];
  const at = Buffer.byteLength(jsonl(ownTurn));
  const wakeRun = async () => {
    setUnpromptedWakeSender(async () => undefined);
    const cli = await leftWorker([...ownTurn, init, says("old-1", "The build")], {
      turn: { startOffset: at, startedAt: 2 },
      ownTurns: [{ id: OWN, startOffset: 0, startedAt: 1 }],
      idleFrom: at,
    });
    const turn = run(buildUnpromptedWakeMessage({ id: OWN, notices: [], liveTasks: [] }), {
      __openclawRunId: `bg-turn-${OWN}`,
    });
    await new Promise((r) => setTimeout(r, 50));
    return { cli, turn };
  };
  afterEach(() => setUnpromptedWakeSender(null));

  it("shows the answer it came for, and that turn below it", async () => {
    const { cli, turn } = await wakeRun();
    cli.print(ends("The build is green."));
    await turn.done;
    expect(turn.text()).toBe("The backup is done.\n\nThe build is green.");
    expect(turn.reply()?.usage.output).toBe(10);
    expect(cli.prompts()).toEqual([]);
    cli.close();
  });

  // FORK 2026-12-22 (bug id first-answer-lost-at-second-restart)
  it("leaves that answer in the worker's metadata until its run has ended", async () => {
    const { cli, turn } = await wakeRun();
    expect(readWorkerMeta(cli.dir)).toMatchObject({
      turn: { startOffset: at },
      ownTurns: [{ id: OWN, startOffset: 0, startedAt: 1 }],
    });
    cli.print(ends("The build is green."));
    await turn.done;
    expect(readWorkerMeta(cli.dir)?.ownTurns).toEqual([]);
    cli.close();
  });

  it("shows the answer it came for also when that turn is cut", async () => {
    const { cli, turn } = await wakeRun();
    cli.die("137");
    await turn.done;
    expect(turn.text()).toMatch(/^The backup is done\.\n\nThe build[\s\S]*__ERR_ENV__:/);
    cli.close();
  });
});

// FORK 2026-12-22 (bug id first-answer-lost-at-second-restart): the chat stores the text of a run when the run ends. A second
// restart while the run waited for the answer to its own prompt left the old answer nowhere.
describe("a second restart while the run waits for its own answer", () => {
  const wakes: string[] = [];
  beforeEach(() => {
    wakes.length = 0;
    setUnpromptedWakeSender(async (wake) => void wakes.push(wake.message));
  });
  afterEach(() => setUnpromptedWakeSender(null));

  // FORK 2026-12-23: an update that changes the instructions files the chat under another key, and the pool puts a new process in
  // the place of an idle one. The old answer went with it.
  it.each([
    ["", KEY],
    [", also when an update has changed the instructions", "tinker-sp-updated"],
  ])("the next gateway asks the chat for the old answer, and shows it%s", async (_when, key) => {
    const cli = await leftWorker(OLD_TURN);
    const cut = run("Now the docs.", {}, undefined, key);
    await waitFor(() => cli.prompts().length > 0 || cut.ended(), "the prompt or the end");
    expect(started).toEqual([]);
    await cli.nextGateway();
    expect(wakes).toHaveLength(1);

    const continues = { __openclawContinuation: { fallbackText: "Go on." } };
    const goesOn = run("Go on.", { __openclawRunId: "run-3", ...continues }, undefined, key);
    await new Promise((r) => setTimeout(r, 50));
    cli.print(init, says("new-1", "The docs are done."), ends("The docs are done."));
    await goesOn.done;
    expect(goesOn.text()).toBe("The docs are done.");
    const woken = run(wakes[0], { __openclawRunId: "run-4" }, undefined, key);
    await woken.done;
    expect(woken.text()).toBe("The build is green.");
    expect(cli.prompts()).toHaveLength(1);
    cli.close();
  });

  it("CONTROL: once the run has ended, nobody asks for it", async () => {
    const cli = await leftWorker(OLD_TURN);
    const turn = run("Now the docs.");
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the prompt or the end");
    cli.print(init, says("new-1", "The docs are done."), ends("The docs are done."));
    await turn.done;
    await cli.nextGateway();
    expect(wakes).toEqual([]);
    cli.close();
  });
});

describe("the turn of the new prompt fails", () => {
  it("a Stop ends it; the old answer stays", async () => {
    const cli = await leftWorker(OLD_TURN);
    const turn = run("Now the docs.");
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the prompt or the end");
    cli.print(init, says("new-1", "First the"));
    turn.stop.abort(new Error("Reply operation aborted by user"));
    await waitFor(() => systemctlCalls.some((c) => c.includes("SIGTERM")), "the stop");
    cli.die("143");
    await turn.done;
    expect(turn.text()).toMatch(
      /^The build is green\.\n\n[\s\S]*__ERR_ENV__:.*"headline":"Stopped\."/,
    );
    cli.close();
  });

  it("a usage limit shows below the old answer and arms the chat's wake", async () => {
    const LIMIT = "You've hit your session limit · resets 8:30pm (Europe/Madrid)";
    const cli = await leftWorker(OLD_TURN);
    const turn = run("Now the docs.");
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the prompt or the end");
    cli.print(init, says("new-1", LIMIT), ends(LIMIT, { is_error: true }));
    await turn.done;
    expect(turn.text()).toMatch(/^The build is green\.\n\n__ERR_ENV__:\{.*"category":"rate_limit"/);
    expect(readLimitResumes().map((wake) => wake.sessionKey)).toEqual([TAB]);
    cli.close();
  });
});

describe("the old turn failed while no gateway ran", () => {
  it("the new prompt is answered, and the failure is no mark on its answer", async () => {
    const failed = "API Error: 529 Overloaded.";
    const cli = await leftWorker([
      init,
      says("old-1", "The build is"),
      ends(failed, { is_error: true }),
    ]);
    const turn = run("Now the docs.");
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the prompt or the end");
    cli.print(init, says("new-1", "The docs are done."), ends("The docs are done."));
    await turn.done;
    expect(turn.text()).toMatch(/^The build is\n\n.*cut.*\n\nThe docs are done\.$/i);
    expect(turn.text()).not.toContain("__ERR_ENV__");
    cli.close();
  });
});

describe("a prompt that waits behind the old turn, on a clock", () => {
  /** A worker with a finished old turn on it, whose process has ended; what the pool gives next is up to the test. */
  const oldWorker = () => {
    const worker = new NewProcess({ sessionKey: KEY } as WorkerSpawnParams);
    return Object.assign(worker, {
      hasPendingTurn: () => true,
      frozenTurn: () => null,
      resumeTurn: () => {
        newTurns.unshift(OLD_TURN);
        return worker.send({ userText: "(replayed)" });
      },
      isAlive: () => false,
    });
  };
  const playOn = (...workers: Array<object | Error>) => {
    harness.pool = {
      getOrCreate: () => {
        const next = workers.length > 1 ? workers.shift() : workers[0];
        if (next instanceof Error) {
          throw next;
        }
        return next;
      },
      takeThinkLevelPending: () => undefined,
      loginOf: () => undefined,
    };
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is cut like any other when the model never starts on it", async () => {
    const wedged = new NewProcess({ sessionKey: KEY } as WorkerSpawnParams);
    const kills: unknown[] = [];
    let cut = (_err: Error) => {};
    Object.assign(wedged, {
      send: ({ onOpen }: { onOpen: () => void }) => {
        onOpen();
        return new Promise((_resolve, reject) => (cut = reject));
      },
      kill: (_signal: string, cause: string) => {
        kills.push(cause);
        cut(new Error(`claude subprocess exited (code=143 signal=SIGTERM reason=[${cause}])`));
      },
    });
    playOn(oldWorker(), wedged);
    const turn = run("Now the docs.");
    await vi.advanceTimersByTimeAsync(FAST_FAIL_INIT_SILENT_MS + 30_000);
    expect(kills).toEqual(["fast-fail-init-stall"]);
    await turn.done;
    expect(turn.text()).toMatch(/^The build is green\.\n\n__ERR_ENV__:.*never started replying/);
  });

  it("says that all places are taken when it gets none, below the old answer", async () => {
    playOn(oldWorker(), new WorkerPoolFullError(4, ["agent:main:tinker:other"]));
    const turn = run("Now the docs.");
    await vi.advanceTimersByTimeAsync(90_000);
    await turn.done;
    expect(turn.text()).toMatch(
      /^The build is green\.\n\n__ERR_ENV__:.*All 4 Claude workers are busy/,
    );
  });
});

describe("a chat channel, which gets only the answer of a turn", () => {
  /** What the runner hands to the channel (src/fork/channel-reply.ts). */
  const delivered = (turn: ReturnType<typeof run>) => {
    const stamp = turn.reply()?.channelReply as { from?: number } | undefined;
    return turn.text().slice(stamp?.from ?? 0);
  };

  it("gets the old answer too when the new turn used a tool", async () => {
    const cli = await leftWorker([
      init,
      says("old-1", "Running the build."),
      usesTool("old-2", "toolu_old"),
      says("old-3", "The build is green."),
      ends("The build is green."),
    ]);
    const turn = run("Now the docs.", { __openclawMessageChannel: "whatsapp" });
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the prompt or the end");
    cli.print(
      init,
      says("new-1", "Writing them."),
      usesTool("new-2", "toolu_new"),
      says("new-3", "The docs are done."),
      ends("The docs are done."),
    );
    await turn.done;
    expect(delivered(turn)).toMatch(/^The build is green\.[\s\S]*The docs are done\.$/);
    cli.close();
  });

  it("gets the new answer alone when the old one was silent", async () => {
    const cli = await leftWorker([init, says("old-1", "NO_REPLY"), ends("NO_REPLY")]);
    const turn = run("Now the docs.", { __openclawMessageChannel: "whatsapp" });
    await waitFor(() => cli.prompts().length > 0 || turn.ended(), "the prompt or the end");
    cli.print(init, says("new-1", "The docs are done."), ends("The docs are done."));
    await turn.done;
    expect(delivered(turn)).toBe("The docs are done.");
    cli.close();
  });
});
