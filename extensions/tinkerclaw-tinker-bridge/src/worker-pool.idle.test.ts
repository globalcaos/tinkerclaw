import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerSpawnParams } from "./worker.js";

// FORK 2026-11-29 (worker-idle.ts): the idle limit of a chat worker is a setting, read at each
// sweep; 0 turns the idle stop off. The pool says when it stops a worker for idle, and why it keeps
// one that had no turn past the limit, so a host where chat workers live until a restart shows
// which guard holds them.

const logged = vi.hoisted(() => [] as string[]);
vi.mock("openclaw/plugin-sdk/runtime-env", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/runtime-env")>(
    "openclaw/plugin-sdk/runtime-env",
  );
  return {
    ...actual,
    createSubsystemLogger: () => ({
      info: (line: string) => logged.push(line),
      warn: (line: string) => logged.push(line),
      error: () => {},
      debug: () => {},
    }),
  };
});

const { SessionWorkerPool } = await import("./worker-pool.js");
const idle = await import("./worker-idle.js");

const GiB = 2 ** 30;
const MIN = 60_000;

class FakeWorker {
  readonly sessionKey: string;
  sessionId: string | null = null;
  killed = false;
  busy: string | null = null;
  activityAt = 0;
  constructor(params: WorkerSpawnParams) {
    this.sessionKey = params.sessionKey;
  }
  isAlive() {
    return !this.killed;
  }
  isBusy() {
    return this.busy !== null;
  }
  busyReason() {
    return this.busy;
  }
  kill() {
    this.killed = true;
  }
  on() {}
  lastActivityAt() {
    return this.activityAt;
  }
}

describe("the chat worker idle limit", () => {
  let clock = 0;
  const created: FakeWorker[] = [];
  const pool = () =>
    new SessionWorkerPool({
      sweepIntervalMs: 0,
      freeMemBytes: () => 64 * GiB,
      chooseSeat: () => "primary",
      now: () => clock,
      createWorker: (params) => {
        const w = new FakeWorker(params);
        created.push(w);
        return w as never;
      },
    });
  const spawn = (p: InstanceType<typeof SessionWorkerPool>, key: string) =>
    p.getOrCreate({ sessionKey: key, cwd: "/tmp" } as WorkerSpawnParams) as unknown as FakeWorker;

  beforeEach(() => {
    clock = 0;
    created.length = 0;
    logged.length = 0;
  });
  afterEach(() => idle.setWorkerIdleMs(idle.DEFAULT_WORKER_IDLE_MS));

  it("is read at each sweep, so the plugin may set it after the pool exists", () => {
    const p = pool();
    const a = spawn(p, "agent:main:main");
    idle.setWorkerIdleMs(5 * MIN);
    clock = 6 * MIN;
    spawn(p, "agent:main:other");
    expect(a.killed).toBe(true);
    expect(
      logged.some((l) =>
        l.includes("stopped idle worker agent:main:main: no turn for 360 s (limit 300 s)"),
      ),
    ).toBe(true);
    // The next prompt for that chat starts a new worker (with --resume, from session-map.json).
    const again = spawn(p, "agent:main:main");
    expect(again).not.toBe(a);
    expect(again.killed).toBe(false);
  });

  it("stops no chat worker when it is 0, and still retires one-shot workers after their 60 s", () => {
    idle.setWorkerIdleMs(0);
    const p = pool();
    const chat = spawn(p, "agent:main:main");
    const oneShot = spawn(p, "temp:jev-explain:run1");
    clock = 24 * 60 * MIN;
    spawn(p, "agent:main:third");
    expect(chat.killed).toBe(false);
    expect(oneShot.killed).toBe(true);
  });

  it("never stops a busy worker, and says once per period which guard keeps it", () => {
    idle.setWorkerIdleMs(5 * MIN);
    const p = pool();
    const a = spawn(p, "agent:main:main");
    a.busy = "1 background task(s) it started are live (watch the build)";
    clock = 6 * MIN;
    spawn(p, "b");
    clock = 7 * MIN;
    spawn(p, "c");
    expect(a.killed).toBe(false);
    const kept = logged.filter((l) =>
      l.startsWith("[worker-pool] kept idle worker agent:main:main"),
    );
    expect(kept).toEqual([
      "[worker-pool] kept idle worker agent:main:main: no turn for 360 s, but 1 background task(s) it started are live (watch the build)",
    ]);
    clock = 12 * MIN;
    spawn(p, "d");
    expect(
      logged.filter((l) => l.startsWith("[worker-pool] kept idle worker agent:main:main")),
    ).toHaveLength(2);
  });

  it("names a child that keeps printing with no turn", () => {
    idle.setWorkerIdleMs(5 * MIN);
    const p = pool();
    const a = spawn(p, "agent:main:main");
    clock = 6 * MIN;
    a.activityAt = 6 * MIN - 10_000;
    spawn(p, "b");
    expect(a.killed).toBe(false);
    expect(logged).toContain(
      "[worker-pool] kept idle worker agent:main:main: no turn for 360 s, but its child printed a line 10 s ago",
    );
  });
});

describe("resolveWorkerIdleMs", () => {
  it("takes the env first, then the plugin config; 0 is off; a small value is raised; junk keeps the default", () => {
    expect(idle.resolveWorkerIdleMs(undefined, {})).toBe(15 * MIN);
    expect(idle.resolveWorkerIdleMs(10 * MIN, {})).toBe(10 * MIN);
    expect(idle.resolveWorkerIdleMs(10 * MIN, { TINKERCLAW_WORKER_IDLE_MS: "1800000" })).toBe(
      30 * MIN,
    );
    expect(idle.resolveWorkerIdleMs(10 * MIN, { TINKERCLAW_WORKER_IDLE_MS: "0" })).toBe(0);
    expect(idle.resolveWorkerIdleMs(0, {})).toBe(0);
    expect(idle.resolveWorkerIdleMs(5_000, {})).toBe(MIN);
    expect(idle.resolveWorkerIdleMs(-1, {})).toBe(15 * MIN);
    expect(idle.resolveWorkerIdleMs("10", {})).toBe(15 * MIN);
    expect(idle.resolveWorkerIdleMs(undefined, { TINKERCLAW_WORKER_IDLE_MS: "soon" })).toBe(
      15 * MIN,
    );
  });
});
