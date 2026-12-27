import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeCodeWorker, type WorkerSpawnParams } from "./worker.js";

// FORK 2026-12-22. The CLI answers its prompts one after the other on one stdout, and a `result` line names no prompt.
// send() let the next prompt go as soon as the one before was written: the first answer went to the second run, and the
// first run waited for an answer that had already come. The child is a stand-in; start() gives the worker a new one.

const INIT = { type: "system", subtype: "init", session_id: "s" };
const answer = (text: string) => ({
  type: "result",
  subtype: "success",
  session_id: "s",
  is_error: false,
  num_turns: 1,
  duration_ms: 1400,
  result: text,
});

type Child = { prompts: string[]; signals: string[] };
type Internals = {
  running: boolean;
  proc: unknown;
  start: () => Promise<void>;
  onStdoutChunk: (chunk: string) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
};

function warmWorker() {
  const worker = new ClaudeCodeWorker({
    sessionKey: "tinker-sp-1",
    cwd: "/tmp",
    model: "claude-sonnet-4-6",
  } satisfies WorkerSpawnParams);
  const inner = worker as unknown as Internals;
  const children: Child[] = [];
  const start = async () => {
    const child: Child = { prompts: [], signals: [] };
    children.push(child);
    inner.running = true;
    inner.proc = {
      stdin: {
        write: (line: string) =>
          child.prompts.push(
            (JSON.parse(line) as { message: { content: string } }).message.content,
          ),
      },
      kill: (signal: string) => child.signals.push(signal),
    };
  };
  vi.spyOn(inner, "start").mockImplementation(start);
  const print = (...lines: object[]) =>
    inner.onStdoutChunk(lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  return { worker, children, print, exit: () => inner.onExit(143, "SIGTERM") };
}

/** What became of each run, in the order it happened. */
function outcomes() {
  const seen: string[] = [];
  const watch = (name: string, turn: Promise<{ result?: unknown }>) =>
    void turn.then(
      (line) => seen.push(`${name}: ${String(line.result)}`),
      (err: unknown) => seen.push(`${name} failed: ${String(err).slice(0, 48)}`),
    );
  return { seen, watch };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("one turn at a time on a worker", () => {
  it("a prompt sent during a turn waits for its end, and each run gets its own answer", async () => {
    const { worker, children, print } = warmWorker();
    const { seen, watch } = outcomes();
    watch("first", worker.send({ userText: "one" }));
    await settle();
    watch("second", worker.send({ userText: "two" }));
    await settle();
    const [child] = children;
    print(INIT, answer("answer to one"));
    await settle();
    expect(seen).toEqual(["first: answer to one"]);
    expect(child.prompts).toEqual(["one", "two"]);
    print(INIT, answer("answer to two"));
    await settle();
    expect(seen).toEqual(["first: answer to one", "second: answer to two"]);
  });

  it("tells a run when its own turn opens: listening from there, it hears no line of the turn before", async () => {
    const { worker, print } = warmWorker();
    const heard: string[] = [];
    const run = async (name: string) => {
      const listen = (evt: { line: { result?: string } }) => {
        if (evt.line.result) {
          heard.push(`${name} heard ${evt.line.result}`);
        }
      };
      const onOpen = () => void worker.on("stream_line", listen);
      await worker.send({ userText: name, onOpen });
      worker.off("stream_line", listen);
    };
    const both = Promise.all([run("one"), run("two")]);
    await settle();
    print(INIT, answer("answer to one"));
    await settle();
    print(INIT, answer("answer to two"));
    await settle();
    expect(heard).toEqual(["one heard answer to one", "two heard answer to two"]);
    await both;
  });

  it("does not write the waiting prompt before the turn has ended", async () => {
    const { worker, children, print } = warmWorker();
    const { watch } = outcomes();
    watch("first", worker.send({ userText: "one" }));
    watch("second", worker.send({ userText: "two" }));
    await settle();
    print(INIT);
    await settle();
    expect(children[0].prompts).toEqual(["one"]);
    expect(worker.isBusy()).toBe(true);
  });

  it("waits for a turn the CLI started on its own once a run has taken it", async () => {
    const { worker, children, print } = warmWorker();
    const { seen, watch } = outcomes();
    watch("first", worker.send({ userText: "one" }));
    await settle();
    print(INIT, answer("answer to one"), INIT);
    watch("wake", worker.takeUnpromptedTurn({ id: worker.unpromptedTurn()?.id ?? "" }));
    watch("second", worker.send({ userText: "two" }));
    await settle();
    print(answer("the job is done"));
    await settle();
    expect(seen).toEqual(["first: answer to one", "wake: the job is done"]);
    expect(children[0].prompts).toEqual(["one", "two"]);
  });

  it("a process that ends takes only its own turn along: the waiting prompt goes to the next one", async () => {
    const { worker, children, print, exit } = warmWorker();
    const { seen, watch } = outcomes();
    watch("first", worker.send({ userText: "one" }));
    await settle();
    watch("second", worker.send({ userText: "two" }));
    await settle();
    exit();
    await settle();
    expect(seen).toEqual([expect.stringMatching(/^first failed: Error: claude subprocess exited/)]);
    expect(children.map((c) => c.prompts)).toEqual([["one"], ["two"]]);
    print(INIT, answer("answer to two"));
    await settle();
    expect(seen.at(-1)).toBe("second: answer to two");
  });

  it("a prompt sent to a process that was told to go waits for its exit and goes to the next one", async () => {
    const { worker, children, print, exit } = warmWorker();
    const { seen, watch } = outcomes();
    watch("first", worker.send({ userText: "one" }));
    await settle();
    print(INIT, answer("answer to one"));
    await settle();
    worker.kill("SIGTERM", new Error("stopped by the user")); // no turn is open: the run waited for a renewed login
    watch("second", worker.send({ userText: "two" }));
    await settle();
    expect(children.map((c) => c.prompts)).toEqual([["one"]]);
    exit();
    await settle();
    print(INIT, answer("answer to two"));
    await settle();
    expect(seen).toEqual(["first: answer to one", "second: answer to two"]);
    expect(children.map((c) => c.prompts)).toEqual([["one"], ["two"]]);
  });

  // bug id stop-blocks-the-chat
  describe("a claude that is told to go", () => {
    afterEach(() => vi.useRealTimers());

    it.each([
      ["answers and stays", true],
      ["hangs in its turn", false],
    ])("and %s is ended after ten seconds, and the next prompt goes on", async (_what, answers) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { worker, children, print, exit } = warmWorker();
      const { seen, watch } = outcomes();
      const stop = new AbortController();
      watch("first", worker.send({ userText: "one", signal: stop.signal }));
      await settle();
      stop.abort(new Error("stopped by the user"));
      if (answers) {
        print(INIT, answer("answer to one"));
      }
      watch("second", worker.send({ userText: "two" }));
      await settle();
      vi.advanceTimersByTime(9_000);
      expect(children[0].signals).toEqual(["SIGTERM"]);
      vi.advanceTimersByTime(1_000);
      expect(children[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
      exit();
      await settle();
      expect(children.map((c) => c.prompts)).toEqual([["one"], ["two"]]);
      print(INIT, answer("answer to two"));
      await settle();
      expect(seen.at(-1)).toBe("second: answer to two");
    });

    it("and goes is followed by one that nobody ends", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { worker, children, print, exit } = warmWorker();
      const { watch } = outcomes();
      watch("first", worker.send({ userText: "one" }));
      await settle();
      print(INIT, answer("answer to one"));
      worker.kill();
      exit();
      watch("second", worker.send({ userText: "two" }));
      await settle();
      vi.advanceTimersByTime(60_000);
      expect(children.map((c) => c.signals)).toEqual([["SIGTERM"], []]);
    });
  });

  it("Stop on a run that waits leaves the turn before it alone", async () => {
    const { worker, children, print } = warmWorker();
    const { seen, watch } = outcomes();
    const stop = new AbortController();
    watch("first", worker.send({ userText: "one" }));
    await settle();
    watch("second", worker.send({ userText: "two", signal: stop.signal }));
    await settle();
    stop.abort(new Error("stopped by the user"));
    await settle();
    expect(seen).toEqual([
      expect.stringMatching(/^second failed: Error: claude subprocess exited/),
    ]);
    expect(children[0]).toEqual({ prompts: ["one"], signals: [] });
    print(INIT, answer("answer to one"));
    await settle();
    expect(seen.at(-1)).toBe("first: answer to one");
    expect(children[0].prompts).toEqual(["one"]);
  });
});
