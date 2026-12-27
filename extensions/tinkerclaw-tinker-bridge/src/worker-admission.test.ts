import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireWorker, WorkerPoolFullError } from "./worker-admission.js";
import { ClaudeCodeWorker } from "./worker.js";

// FORK 2026-12-22 (bug id pool-cap-not-held): the wait of a run that found every worker busy. What the pool and the chat
// make of it: worker-pool.test.ts "SessionWorkerPool cap" and stream.worker-admission.test.ts.

const WORKER = { name: "worker" };
const full = () => new WorkerPoolFullError(4, ["agent:main:tinker:x"]);

/** A pool that is full for the first `times` asks. */
function poolFullFor(times: number) {
  let asks = 0;
  const pick = () => {
    asks += 1;
    if (asks <= times) {
      throw full();
    }
    return WORKER;
  };
  return { pick, asks: () => asks };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Settle state of a wait, without waiting for it. */
function watch(result: unknown) {
  const seen: { worker?: unknown; error?: Error } = {};
  void (result as Promise<unknown>).then(
    (worker) => {
      seen.worker = worker;
    },
    (error: Error) => {
      seen.error = error;
    },
  );
  return seen;
}

describe("acquireWorker", () => {
  it("hands over a worker that is there at once, and not as a promise", () => {
    expect(acquireWorker(() => WORKER)).toBe(WORKER);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("asks again twice a second until there is a place, and leaves no timer and no listener behind", async () => {
    const stop = new AbortController();
    const removed = vi.spyOn(stop.signal, "removeEventListener");
    const pool = poolFullFor(3);
    const seen = watch(acquireWorker(pool.pick, { signal: stop.signal }));
    await vi.advanceTimersByTimeAsync(1_400);
    expect(pool.asks()).toBe(3);
    expect(seen).toEqual({});
    await vi.advanceTimersByTimeAsync(100);
    expect(seen.worker).toBe(WORKER);
    expect(vi.getTimerCount()).toBe(0);
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pool.asks()).toBe(4); // a second pick would start a worker nobody uses
  });

  it("gives up when the time is over, with the error of the pool", async () => {
    const pool = poolFullFor(Number.POSITIVE_INFINITY);
    const seen = watch(acquireWorker(pool.pick, { waitMs: 2_000 }));
    await vi.advanceTimersByTimeAsync(1_900);
    expect(seen).toEqual({});
    await vi.advanceTimersByTimeAsync(100);
    expect(seen.error).toBeInstanceOf(WorkerPoolFullError);
    expect(seen.error?.message).toContain("All 4 Claude workers");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends at once on Stop, in the shape of a killed child, and never picks again", async () => {
    const stop = new AbortController();
    const pool = poolFullFor(1);
    const seen = watch(acquireWorker(pool.pick, { signal: stop.signal }));
    stop.abort(new Error("Reply operation aborted\nby [user]"));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.error?.message).toBe(
      "claude subprocess exited (code=143 signal=SIGTERM reason=[Error: Reply operation aborted by [user ])",
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pool.asks()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not wait at all when Stop came first", async () => {
    const seen = watch(
      acquireWorker(poolFullFor(9).pick, { signal: AbortSignal.abort("stopped by the user") }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.error?.message).toContain("reason=[stopped by the user]");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes any other error on, at the first ask and during the wait", async () => {
    const broken = () => {
      throw new Error("seat file unreadable");
    };
    expect(() => acquireWorker(broken)).toThrow("seat file unreadable");

    let asks = 0;
    const seen = watch(
      acquireWorker(() => {
        asks += 1;
        throw asks === 1 ? full() : new Error("seat file unreadable");
      }),
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(seen.error?.message).toBe("seat file unreadable");
    expect(vi.getTimerCount()).toBe(0);
  });
});

// The pool counts a worker that is alive or busy (holdsPlace). That only holds the cap if the real worker is busy from
// the moment its prompt is sent, long before its process is up.
it("a real worker counts from its first prompt on, while its process is still starting", () => {
  const worker = new ClaudeCodeWorker({ sessionKey: "key", cwd: "/" });
  vi.spyOn(worker, "start").mockReturnValue(new Promise(() => undefined));
  expect([worker.isAlive(), worker.isBusy()]).toEqual([false, false]);
  void worker.send({ userText: "hi" });
  expect([worker.isAlive(), worker.isBusy()]).toEqual([false, true]);
});
