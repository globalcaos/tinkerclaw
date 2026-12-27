import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FORK 2026-10-25 — a chat's live background tasks reach the page (background-tasks.ts), and every
// change of a worker's set is one `[bg-tasks]` journal line. The worker's logger is captured here.
const logged = vi.hoisted(() => ({ info: [] as string[] }));
vi.mock("openclaw/plugin-sdk/runtime-env", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/runtime-env")>(
    "openclaw/plugin-sdk/runtime-env",
  );
  return {
    ...actual,
    createSubsystemLogger: () => ({
      info: (line: string) => logged.info.push(line),
      warn: () => {},
      error: () => {},
      debug: () => {},
    }),
  };
});

import {
  BACKGROUND_TASKS_METHOD,
  BRIDGE_BACKGROUND_TASKS_SLOT,
  BRIDGE_STOP_BACKGROUND_TASKS_SLOT,
  backgroundJobsFor,
  type BackgroundTaskHolder,
  conversationInStore,
  publishBackgroundTasksSeam,
  sessionKeysMatch,
} from "./background-tasks.js";
import { setUnpromptedWakeSender } from "./unprompted-turn.js";
import { type PoolWorker, SessionWorkerPool } from "./worker-pool.js";
import { ClaudeCodeWorker, type WorkerSpawnParams } from "./worker.js";

const T0 = 1_800_000_000_000;

function bgChanged(...tasks: Array<{ id: string; description?: string }>) {
  return {
    type: "system",
    subtype: "background_tasks_changed",
    tasks: tasks.map((t) => ({
      task_id: t.id,
      task_type: "local_bash",
      ...(t.description ? { description: t.description } : {}),
    })),
  };
}

function idleWorker(openclawSessionKey = "agent:main:tinker:abc") {
  const w = new ClaudeCodeWorker({
    sessionKey: "tinker-sp-1",
    cwd: "/tmp",
    model: "claude-opus-5-5",
    openclawSessionKey,
  } as WorkerSpawnParams);
  // biome-ignore lint/suspicious/noExplicitAny: test reaches private worker state
  const wAny = w as any;
  wAny.running = true;
  wAny.proc = { stdin: { write: () => true }, kill: () => true };
  const feed = (...lines: object[]) =>
    wAny.onStdoutChunk(lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  return { w, wAny, feed };
}

beforeEach(() => {
  logged.info.length = 0;
  setUnpromptedWakeSender(async () => {});
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  setUnpromptedWakeSender(null);
  vi.useRealTimers();
});

describe("a worker whose cut turn waits for a renewed login (2026-12-21)", () => {
  it("counts as busy until the wait ends, so the pool neither stops nor respawns it", () => {
    const { w } = idleWorker();
    expect(w.isBusy()).toBe(false);
    const release = w.holdForLogin();
    expect(w.isBusy()).toBe(true);
    expect(w.busyReason()).toBe("its turn waits for a renewed login");
    release();
    release();
    expect(w.isBusy()).toBe(false);
  });
});

describe("a worker's live background tasks", () => {
  it("keeps each task's first sighting as its start and logs only when the set changes", () => {
    const { w, feed } = idleWorker();
    feed(bgChanged({ id: "b1", description: "pnpm build" }));
    vi.setSystemTime(T0 + 30_000);
    feed(bgChanged({ id: "b1", description: "pnpm build" }, { id: "w2", description: "Review" }));
    // The same set again (the CLI repeats it on unrelated changes): no new line.
    feed(bgChanged({ id: "w2", description: "Review" }, { id: "b1", description: "pnpm build" }));

    expect(w.backgroundTasks()).toEqual([
      { id: "b1", description: "pnpm build", startedAt: T0 },
      { id: "w2", description: "Review", startedAt: T0 + 30_000 },
    ]);
    expect(logged.info.filter((l) => l.startsWith("[bg-tasks]"))).toEqual([
      "[bg-tasks] agent:main:tinker:abc live=1 [tinker-sp-1]",
      "[bg-tasks] agent:main:tinker:abc live=2 [tinker-sp-1]",
    ]);

    feed(bgChanged());
    expect(w.backgroundTasks()).toEqual([]);
    expect(logged.info.at(-1)).toBe("[bg-tasks] agent:main:tinker:abc live=0 [tinker-sp-1]");
  });

  it("a task with no description is named by its id", () => {
    const { w, feed } = idleWorker();
    feed(bgChanged({ id: "m9" }));
    expect(w.backgroundTasks()).toEqual([{ id: "m9", description: "m9", startedAt: T0 }]);
  });

  it("the tasks die with the CLI, and that is logged too", () => {
    const { w, wAny, feed } = idleWorker();
    feed(bgChanged({ id: "b1", description: "sleep 600" }));
    wAny.onExit(0, null);
    expect(w.backgroundTasks()).toEqual([]);
    expect(logged.info.filter((l) => l.startsWith("[bg-tasks]"))).toEqual([
      "[bg-tasks] agent:main:tinker:abc live=1 [tinker-sp-1]",
      "[bg-tasks] agent:main:tinker:abc live=0 [tinker-sp-1]",
    ]);
  });
});

describe("the list the page polls", () => {
  const holder = (
    session: string | undefined,
    tasks: Array<{ id: string; description: string; startedAt: number }>,
    alive = true,
  ): BackgroundTaskHolder => ({
    openclawSessionKey: session,
    isAlive: () => alive,
    backgroundTasks: () => tasks,
  });

  it("matches the chat up to the agent prefix, never a Fractal or another chat", () => {
    expect(sessionKeysMatch("agent:main:tinker:abc", "tinker:abc")).toBe(true);
    expect(sessionKeysMatch("agent:main:tinker:abc", "agent:main:tinker:abc")).toBe(true);
    expect(sessionKeysMatch("agent:main:fractal:p1", "agent:main:tinker:abc")).toBe(false);
    expect(sessionKeysMatch("agent:main:tinker:abcd", "tinker:abc")).toBe(false);
    expect(sessionKeysMatch(undefined, "tinker:abc")).toBe(false);
  });

  // FORK 2026-12-22 (bug id jobs-of-another-agent): each agent has a chat called "main".
  it("takes a key without an agent for the default agent's, in the list and for Stop", async () => {
    const stopped: string[] = [];
    const worker = (agent: string) => ({
      ...holder(`agent:${agent}:main`, [{ id: agent, description: "build", startedAt: T0 }]),
      stopBackgroundTasks: async () => {
        stopped.push(agent);
        return { asked: 1, stopped: 1 };
      },
    });
    const workers = [worker("main"), worker("work")];
    let defaultAgent = "main";
    publishBackgroundTasksSeam(
      () => ({ all: () => workers }),
      () => defaultAgent,
    );
    const seam = (slot: string) =>
      (globalThis as Record<symbol, unknown>)[Symbol.for(slot)] as (key: string) => unknown;
    const list = seam(BRIDGE_BACKGROUND_TASKS_SLOT);
    expect(list("main")).toEqual([expect.objectContaining({ id: "main" })]);
    expect(list("agent:work:main")).toEqual([expect.objectContaining({ id: "work" })]);
    await seam(BRIDGE_STOP_BACKGROUND_TASKS_SLOT)("main");
    expect(stopped).toEqual(["main"]);
    defaultAgent = "work";
    expect(list("main")).toEqual([expect.objectContaining({ id: "work" })]);
  });

  describe("after `/new`, which keeps the tab's key", () => {
    const TAB = "agent:main:tinker:abc";
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "bg-tasks-store-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const store = () => join(dir, "sessions.json");
    const tabIsIn = (sessionId: string) =>
      writeFileSync(store(), JSON.stringify({ [TAB]: { sessionId, updatedAt: T0 } }));
    /** The pool is the real one; each worker of it has one job, named after its conversation. */
    function chat() {
      const pool = new SessionWorkerPool({
        sweepIntervalMs: 0,
        freeMemBytes: () => 64 * 2 ** 30,
        createWorker: ({ openclawSessionId, ...params }): PoolWorker => ({
          ...holder(params.openclawSessionKey, [
            { id: `job of ${openclawSessionId}`, description: "build", startedAt: T0 },
          ]),
          sessionKey: params.sessionKey,
          openclawSessionId,
          toolsOff: params.toolsOff,
          sessionId: null,
          isBusy: () => true,
          kill: () => {},
          on: () => {},
        }),
      });
      publishBackgroundTasksSeam(
        () => pool,
        () => "main",
        (key) => conversationInStore(key, store()),
      );
      const list = (globalThis as Record<symbol, unknown>)[
        Symbol.for(BRIDGE_BACKGROUND_TASKS_SLOT)
      ] as (key: string) => Array<{ id: string }>;
      return {
        jobs: () => list("tinker:abc").map((j) => j.id),
        goesOn: (ended: string, next: string) => pool.conversationGoesOn(ended, next),
        run: (openclawSessionId?: string) =>
          pool.getOrCreate({
            sessionKey: `key of ${openclawSessionId}`,
            cwd: "/tmp",
            openclawSessionKey: TAB,
            openclawSessionId,
          }),
      };
    }

    // FORK 2026-12-22 (bug id old-jobs-after-new): the worker of the conversation the tab has left stays while its job
    // runs, and the new conversation showed that job as its own; its Fractal waited for it.
    it("leaves out the jobs of the conversation the tab has left, until it is back there", () => {
      const { run, jobs } = chat();
      tabIsIn("first");
      run("first");
      expect(jobs()).toEqual(["job of first"]);
      tabIsIn("second");
      expect(jobs()).toEqual([]);
      run("second");
      expect(jobs()).toEqual(["job of second"]);
      tabIsIn("first");
      expect(jobs()).toEqual(["job of first"]);
    });

    // FORK 2026-12-22 (bug id daily-reset-counts-as-new)
    it("keeps the jobs of the evening after the gateway's own reset in the night, until the user types /new", () => {
      const { run, jobs, goesOn } = chat();
      run("evening");
      tabIsIn("morning");
      goesOn("evening", "morning");
      expect(jobs()).toEqual(["job of evening"]);
      run("morning");
      expect(jobs()).toEqual(["job of evening", "job of morning"]);
      tabIsIn("next day");
      goesOn("morning", "next day");
      expect(jobs()).toEqual(["job of evening", "job of morning"]);
      tabIsIn("after /new");
      expect(jobs()).toEqual([]);
    });

    // A plugin's side run (Skill Workshop's review of a turn) has the tab's key and a session id of its own.
    it("keeps the chat's jobs while a side run uses the tab's key", () => {
      const { run, jobs } = chat();
      tabIsIn("first");
      run("first");
      run("review-1f0c");
      expect(jobs()).toEqual(["job of first"]);
    });

    it("shows every job when nothing says which conversation it belongs to", () => {
      const { run, jobs } = chat();
      run("first");
      expect(jobs()).toEqual(["job of first"]); // no store yet
      writeFileSync(store(), "{");
      expect(jobs()).toEqual(["job of first"]);
      writeFileSync(store(), JSON.stringify({ "agent:main:main": { sessionId: "x" } }));
      expect(jobs()).toEqual(["job of first"]);
      tabIsIn("second");
      run(undefined); // a worker of an older version names no conversation
      expect(jobs()).toEqual(["job of undefined"]);
    });
  });

  it("lists every live worker's tasks of that chat as background jobs, oldest first", () => {
    const jobs = backgroundJobsFor(
      [
        holder("agent:main:tinker:abc", [{ id: "w2", description: "Review", startedAt: T0 + 5 }]),
        holder("agent:main:tinker:other", [{ id: "x", description: "x", startedAt: T0 }]),
        holder("agent:main:tinker:abc", [{ id: "dead", description: "d", startedAt: T0 }], false),
        holder("agent:main:tinker:abc", [{ id: "b1", description: "pnpm build", startedAt: T0 }]),
        { openclawSessionKey: "agent:main:tinker:abc", isAlive: () => true },
      ],
      "tinker:abc",
    );
    expect(jobs).toEqual([
      {
        id: "b1",
        label: "pnpm build",
        kind: "background",
        session: "agent:main:tinker:abc",
        status: "running",
        startedAt: T0,
      },
      {
        id: "w2",
        label: "Review",
        kind: "background",
        session: "agent:main:tinker:abc",
        status: "running",
        startedAt: T0 + 5,
      },
    ]);
  });

  it("publishes the lookup on the slot core's ccBridge.backgroundTasks reads", () => {
    const { w, feed } = idleWorker();
    feed(bgChanged({ id: "b1", description: "pnpm build" }));
    publishBackgroundTasksSeam(() => ({ all: () => [w] }));
    const seam = (globalThis as Record<symbol, unknown>)[
      Symbol.for(BRIDGE_BACKGROUND_TASKS_SLOT)
    ] as (key: string) => unknown[];
    expect(seam("tinker:abc")).toEqual([
      expect.objectContaining({ id: "b1", label: "pnpm build", kind: "background" }),
    ]);
    expect(seam("tinker:other")).toEqual([]);
    const core = readFileSync(
      join(__dirname, "../../../src/gateway/server-methods/fractal.ts"),
      "utf8",
    );
    expect(core).toContain(`BRIDGE_BACKGROUND_TASKS_SLOT = "${BRIDGE_BACKGROUND_TASKS_SLOT}"`);
    expect(core).toContain(`"${BACKGROUND_TASKS_METHOD}"`);
  });

  // FORK 2026-12-08 (ticket Stop): a background shell outlives its turn; Stop asks the CLI to end it.
  it("stops each live task with a stop_task control request and counts only the accepted ones", async () => {
    const { w, wAny, feed } = idleWorker();
    feed(bgChanged({ id: "b1", description: "sleep" }, { id: "b2", description: "watch" }));
    const sent: { request_id: string; request: { subtype: string; task_id: string } }[] = [];
    wAny.proc.stdin.write = (line: string) => {
      const msg = JSON.parse(line);
      sent.push(msg);
      const ok = msg.request.task_id === "b1";
      queueMicrotask(() =>
        feed({
          type: "control_response",
          response: ok
            ? { subtype: "success", request_id: msg.request_id }
            : { subtype: "error", request_id: msg.request_id, error: "no such task" },
        }),
      );
      return true;
    };
    expect(await w.stopBackgroundTasks()).toEqual({ asked: 2, stopped: 1 });
    expect(sent.map((m) => [m.request.subtype, m.request.task_id])).toEqual([
      ["stop_task", "b1"],
      ["stop_task", "b2"],
    ]);
  });

  it("publishes the stop on the slot fork.subagents.stopChat calls, for that chat only", async () => {
    const calls: string[] = [];
    const holder = (key: string) => ({
      openclawSessionKey: key,
      isAlive: () => true,
      stopBackgroundTasks: async () => {
        calls.push(key);
        return { asked: 1, stopped: 1 };
      },
    });
    publishBackgroundTasksSeam(() => ({
      all: () => [holder("agent:main:tinker:abc"), holder("agent:main:tinker:other")],
    }));
    const stop = (globalThis as Record<symbol, unknown>)[
      Symbol.for(BRIDGE_STOP_BACKGROUND_TASKS_SLOT)
    ] as (key: string) => Promise<unknown>;
    expect(await stop("agent:main:tinker:abc")).toEqual({ asked: 1, stopped: 1 });
    expect(calls).toEqual(["agent:main:tinker:abc"]);
    const core = readFileSync(join(__dirname, "../../../src/fork/subagents-rpc.ts"), "utf8");
    expect(core).toContain(
      `BRIDGE_STOP_BACKGROUND_TASKS_SLOT = "${BRIDGE_STOP_BACKGROUND_TASKS_SLOT}"`,
    );
  });
});
