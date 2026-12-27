import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-12-22 (bug id run-hears-another-turn). A worker hands every line of its CLI to every listener. A run listened
// from its start to its end, so it also heard the turn of another run that was still open on that worker, and what the CLI
// said on its own right after the run's result. The chat then showed one answer in two places, and the stall watchdog of a
// run that only waited stopped the worker under the turn that was running.
//
// The real stream fn and a real worker; the test plays the CLI process.
const harness = vi.hoisted(() => ({ worker: null as unknown, logged: [] as string[] }));
vi.mock("./worker-pool.js", () => ({
  getPool: () => ({
    getOrCreate: () => harness.worker,
    takeThinkLevelPending: () => undefined,
    findUnpromptedHolder: () => null,
    loginOf: () => undefined,
  }),
}));
vi.mock("openclaw/plugin-sdk/runtime-env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-env")>()),
  createSubsystemLogger: () => ({
    info: () => {},
    warn: (line: string) => harness.logged.push(line),
    error: () => {},
    debug: undefined,
  }),
}));

import { FAST_FAIL_INIT_SILENT_MS } from "./defaults.js";
import { createClaudeCodeStreamFn } from "./stream.js";
import { setUnpromptedWakeSender, type UnpromptedWakeRequest } from "./unprompted-turn.js";
import { ClaudeCodeWorker, type WorkerSpawnParams } from "./worker.js";

const MODEL = { api: "anthropic-messages", provider: "claude-code", id: "claude-sonnet-4-6" };
const TAB = "agent:main:tinker:own-turn";
const INIT = { type: "system", subtype: "init", session_id: "s" };
let step = 0;
const says = (text: string) => ({
  type: "assistant",
  message: { id: `m${++step}`, role: "assistant", content: [{ type: "text", text }] },
});
const ends = (result: string, over: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  session_id: "s",
  is_error: false,
  num_turns: 1,
  duration_ms: 1400,
  result,
  ...over,
});
/** What a resumed CLI can print before it has read the new prompt (worker.ts, early-empty-result). */
const EMPTY = ends("", { num_turns: 0, duration_ms: 200 });

type Internals = {
  running: boolean;
  proc: unknown;
  start: () => Promise<void>;
  onStdoutChunk: (chunk: string) => void;
};
let cli: { prompts: string[]; signals: string[]; print: (...lines: object[]) => void };
let wakes: UnpromptedWakeRequest[];

beforeEach(() => {
  const worker = new ClaudeCodeWorker({
    sessionKey: "tinker-sp-own",
    openclawSessionKey: TAB,
    cwd: "/tmp",
    model: MODEL.id,
  } satisfies WorkerSpawnParams);
  const inner = worker as unknown as Internals;
  const prompts: string[] = [];
  const signals: string[] = [];
  vi.spyOn(inner, "start").mockImplementation(async () => {
    inner.running = true;
    inner.proc = {
      stdin: {
        write: (line: string) =>
          prompts.push((JSON.parse(line) as { message: { content: string } }).message.content),
      },
      kill: (signal: string) => signals.push(signal),
    };
  });
  const print = (...lines: object[]) =>
    inner.onStdoutChunk(lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  cli = { prompts, signals, print };
  harness.worker = worker;
  harness.logged.length = 0;
  wakes = [];
  setUnpromptedWakeSender(async (wake) => void wakes.push(wake));
});

afterEach(() => {
  setUnpromptedWakeSender(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A run of the chat; resolves with the text it shows. */
async function run(prompt: string, runId = `run-${++step}`): Promise<string> {
  const stream = await createClaudeCodeStreamFn()(
    MODEL as never,
    { systemPrompt: "own turn", messages: [{ role: "user", content: prompt }] } as never,
    { __openclawRunId: runId, __openclawSessionKey: TAB } as never,
  );
  const message = (await stream.result()) as { content: Array<{ text?: string }> };
  return message.content.map((block) => block.text ?? "").join("");
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("a run shows its own turn and nothing else", () => {
  it("not the turn that was open when it came", async () => {
    const first = run("Is the build green?");
    await settle();
    const second = run("And the docs?");
    await settle();
    cli.print(INIT, says("The build is green."), ends("The build is green."));
    await settle();
    expect(cli.prompts).toHaveLength(2);
    cli.print(INIT, says("The docs are done."), ends("The docs are done."));
    expect(await first).toBe("The build is green.");
    expect(await second).toBe("The docs are done.");
  });

  it("not what the CLI says on its own right after it, which its own run shows", async () => {
    const first = run("Is the build green?");
    await settle();
    const itsAnswer = [INIT, says("The build is green."), ends("The build is green.")];
    cli.print(
      ...itsAnswer,
      INIT,
      says("The backup is done, too."),
      ends("The backup is done, too."),
    );
    expect(await first).toBe("The build is green.");
    expect(wakes).toHaveLength(1);
    expect(await run(wakes[0].message, wakes[0].idempotencyKey)).toBe("The backup is done, too.");
  });

  it("CONTROL: all of it, also when the CLI prints an empty result first", async () => {
    const answer = [says("Let me look."), says("The build is green."), ends("The build is green.")];
    const inOneGo = run("Is the build green?");
    await settle();
    cli.print(EMPTY, INIT, ...answer);
    expect(await inOneGo).toBe("Let me look.\n\nThe build is green.");

    const oneByOne = run("And now?");
    await settle();
    for (const line of [EMPTY, INIT, ...answer]) {
      cli.print(line);
      await settle();
    }
    expect(await oneByOne).toBe("Let me look.\n\nThe build is green.");
  });
});

describe("a run that waits for its turn", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  const silentLines = () => harness.logged.filter((line) => line.includes("claude silent for"));

  it("stops nobody, warns of nothing, and has its full time once its turn opens", async () => {
    const first = run("Run the long tests.");
    await vi.advanceTimersByTimeAsync(0);
    cli.print(INIT, says("They run now."));
    const second = run("And the docs?");
    await vi.advanceTimersByTimeAsync(FAST_FAIL_INIT_SILENT_MS + 60_000);
    expect(cli.signals).toEqual([]);
    expect(silentLines().filter((line) => line.includes("lines=0"))).toEqual([]);

    cli.print(ends("They run now."));
    expect(await first).toBe("They run now.");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(cli.prompts).toHaveLength(2);
    expect(silentLines().filter((line) => line.includes("lines=0"))).toEqual([]);
    cli.print(INIT, says("The docs are done."), ends("The docs are done."));
    expect(await second).toBe("The docs are done.");
    expect(cli.signals).toEqual([]);
  });

  it("CONTROL: is stopped when the CLI never starts on its prompt", async () => {
    void run("Run the long tests.");
    await vi.advanceTimersByTimeAsync(0);
    cli.print(INIT, says("They run now."), ends("They run now."));
    void run("And the docs?");
    await vi.advanceTimersByTimeAsync(FAST_FAIL_INIT_SILENT_MS + 30_000);
    // This one hangs, so ten seconds later it is ended for good (bug id stop-blocks-the-chat).
    expect(cli.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(silentLines()).not.toEqual([]);
  });
});
