import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PoolWorker, SessionWorkerPool } from "./worker-pool.js";
import {
  prepareWorkerDir,
  readWorkerMeta,
  type UnitCommand,
  workerDirFor,
  type WorkerMeta,
  writeWorkerMeta,
} from "./worker-transport.js";
import { ClaudeCodeWorker, type WorkerSpawnParams } from "./worker.js";

// FORK 2026-12-22 (bug id adopted-by-tab-key): which run may take a worker the last gateway left running. A tab keeps
// its key across `/new` and gets a new conversation id, so the key alone does not say whose worker it is. The left
// workers here are real ones on the file transport, with a fake `systemctl`; a worker the pool starts is a fake.

const TAB = "agent:main:tinker:x";
const OLD = "oc-before-new";
const NEW = "oc-after-new";
const TURN = { startOffset: 0, startedAt: 1 };

let runtimeDir: string;
let calls: string[];
let pool: SessionWorkerPool;
let started: WorkerSpawnParams[];
const saved: Record<string, string | undefined> = {};

const systemctl: UnitCommand = async (args) => {
  if (args[0] !== "show") {
    calls.push(args.join(" "));
  }
  return { ok: true, stdout: "" };
};

beforeEach(() => {
  runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pool-adopted-"));
  for (const [name, value] of [
    ["XDG_RUNTIME_DIR", runtimeDir],
    ["TINKERCLAW_CGROUP_ROOT", path.join(runtimeDir, "cgroup")],
    ["OPENCLAW_TINKER_BRIDGE_SESSION_MAP", path.join(runtimeDir, "session-map.json")],
  ] as const) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  calls = [];
  started = [];
  pool = new SessionWorkerPool({
    sweepIntervalMs: 0,
    freeMemBytes: () => 64 * 2 ** 30,
    createWorker: (params): PoolWorker => {
      started.push(params);
      return {
        sessionKey: params.sessionKey,
        openclawSessionKey: params.openclawSessionKey,
        openclawSessionId: params.openclawSessionId,
        sessionId: `cli-${started.length}`,
        isAlive: () => true,
        isBusy: () => false,
        kill: () => undefined,
        on: () => undefined,
      };
    },
  });
});

afterEach(() => {
  pool.killAll(); // lets go of the left workers; nothing is stopped
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(runtimeDir, { recursive: true, force: true });
});

/** A worker the last gateway left, taken in as the adoption scan does (restart-reattach.ts). */
function leftBehind(unit: string, over: Partial<WorkerMeta> = {}): ClaudeCodeWorker {
  const meta: WorkerMeta = {
    version: 1,
    unit,
    sessionKey: `key-of-${unit}`,
    openclawSessionKey: TAB,
    openclawSessionId: OLD,
    cliSessionId: `cli-of-${unit}`,
    cwd: "/",
    createdAt: 1,
    turn: null,
    ...over,
  };
  const dir = prepareWorkerDir(unit);
  writeWorkerMeta(dir, meta);
  const worker = ClaudeCodeWorker.adopt(meta, dir, meta.turn !== null, systemctl);
  pool.adopt(worker, {});
  return worker;
}

/**
 * The run of a prompt; its pool key differs from the left worker's, as after an update. Returns the CLI session of the
 * worker it got: `cli-of-<unit>` is the left one, `cli-1` the first one the pool started.
 */
const run = (over: Partial<WorkerSpawnParams> = {}) =>
  pool.getOrCreate({
    sessionKey: "key-now",
    cwd: "/",
    openclawSessionKey: TAB,
    openclawSessionId: NEW,
    ...over,
  }).sessionId;

describe("a worker the last gateway left and the run that may take it", () => {
  it("after /new the tab gets a worker of its own: neither the left one nor its conversation", () => {
    leftBehind("u-idle");
    expect(run()).toBe("cli-1");
    expect(started[0].resumeSessionId).toBeUndefined();
    expect(pool.get("key-of-u-idle")?.sessionId).toBe("cli-of-u-idle"); // the sweep stops it like any idle one
    expect(calls).toEqual([]);
  });

  it("the run of its own conversation takes it, with the turn it holds", () => {
    const left = leftBehind("u-held", { turn: TURN });
    expect(run({ openclawSessionId: OLD })).toBe("cli-of-u-held");
    expect(left.hasPendingTurn()).toBe(true);
    expect(started).toHaveLength(0);
    expect(calls).toEqual([]);
  });

  it("UPGRADE: one that names no conversation goes by its tab key", () => {
    leftBehind("u-older", { openclawSessionId: undefined, turn: TURN });
    expect(run()).toBe("cli-of-u-older");
  });

  it("a run that starts as a copy of another session never takes it", () => {
    const left = leftBehind("u-chat", { turn: TURN });
    const copy = { openclawSessionId: OLD, forkSession: true, resumeSessionId: "parent" };
    expect(run(copy)).toBe("cli-1");
    expect(started[0]).toMatchObject(copy);
    expect(left.hasPendingTurn()).toBe(true);
    expect(calls).toEqual([]); // still there for the run of its conversation
  });
});

describe("a left worker that still runs the system prompt of before the update", () => {
  it("is replaced when idle, and the new one resumes its CLI session", async () => {
    leftBehind("u-idle");
    expect(run({ openclawSessionId: OLD })).toBe("cli-1");
    expect(started[0].resumeSessionId).toBe("cli-of-u-idle");
    await vi.waitFor(() => expect(calls).toEqual(["kill --signal=SIGTERM u-idle"]));
  });

  it("ends the turn it holds first; the turn after that one gets the new prompt", async () => {
    const left = leftBehind("u-held", { turn: TURN });
    expect(run({ openclawSessionId: OLD })).toBe("cli-of-u-held");
    const resumed = left.resumeTurn();
    expect(run({ openclawSessionId: OLD })).toBe("cli-of-u-held"); // mid-turn: never touched
    fs.appendFileSync(
      path.join(workerDirFor("u-held"), "out"),
      `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "cli-of-u-held" })}\n`,
    );
    await resumed;
    expect(started).toHaveLength(0);
    expect(run({ openclawSessionId: OLD })).toBe("cli-1");
    expect(started[0].resumeSessionId).toBe("cli-of-u-held");
    expect(run({ openclawSessionId: OLD })).toBe("cli-1"); // once
  });

  it("stays while its CLI session is not known: a new one could not resume it", () => {
    const left = leftBehind("u-young", { cliSessionId: undefined });
    run({ openclawSessionId: OLD });
    expect(pool.get("key-now") === left).toBe(true);
    expect(started).toHaveLength(0);
    left.sessionId = "cli-of-u-young"; // its first line named it
    expect(run({ openclawSessionId: OLD })).toBe("cli-1");
    expect(started[0].resumeSessionId).toBe("cli-of-u-young");
  });

  it("CONTROL: with the prompt unchanged it goes on as it is", () => {
    leftBehind("u-idle");
    expect(run({ sessionKey: "key-of-u-idle", openclawSessionId: OLD })).toBe("cli-of-u-idle");
    expect(started).toHaveLength(0);
    expect(calls).toEqual([]);
  });
});

describe("a held turn of a conversation the tab has left", () => {
  it("is ended when the tab's next run comes: as it is, never thawed, and it holds no place", async () => {
    leftBehind("u-held", { turn: TURN });
    run();
    expect(pool.get("key-of-u-held")?.sessionId).toBeUndefined();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls).toEqual(["kill --signal=SIGKILL u-held"]);
  });

  it("is ended too when the new conversation has its worker already", async () => {
    expect(run()).toBe("cli-1");
    leftBehind("u-late", { turn: TURN }); // a later scan took it in
    expect(run()).toBe("cli-1");
    expect(pool.get("key-of-u-late")?.sessionId).toBeUndefined();
    await vi.waitFor(() => expect(calls).toContain("kill --signal=SIGKILL u-late"));
  });

  it("is left alone by a run of another tab", () => {
    leftBehind("u-held", { turn: TURN });
    run({ sessionKey: "key-other", openclawSessionKey: "agent:main:tinker:y" });
    expect(pool.get("key-of-u-held")?.sessionId).toBe("cli-of-u-held");
    expect(calls).toEqual([]);
  });
});

// FORK 2026-12-22 (bug id daily-reset-counts-as-new): a chat gets a new conversation id also without `/new`, with its first
// message after four in the morning or after an idle time.
describe("a conversation the gateway itself has put in the place of the left one", () => {
  it("its first run takes the turn that is held, and the worker is that conversation's from then on", async () => {
    const left = leftBehind("u-held", { turn: TURN });
    pool.conversationGoesOn(OLD, NEW);
    expect(run()).toBe("cli-of-u-held");
    expect(left.hasPendingTurn()).toBe(true);
    expect(calls).toEqual([]);
    // After one more restart, too: a run of the new conversation takes it, one of the old conversation does not.
    expect(readWorkerMeta(workerDirFor("u-held"))).toMatchObject({ openclawSessionId: NEW });
    expect(readWorkerMeta(workerDirFor("u-held"))?.nextConversation).toBeUndefined();
  });

  it("the next gateway knows it too, when it comes before that first run", () => {
    leftBehind("u-held", { turn: TURN });
    pool.conversationGoesOn(OLD, NEW);
    const { nextConversation } = readWorkerMeta(workerDirFor("u-held")) ?? {};
    pool.killAll();
    leftBehind("u-again", { turn: TURN, nextConversation });
    expect(run()).toBe("cli-of-u-again");
    expect(calls).toEqual([]);
  });

  it("two nights later as well, but not once the user has typed /new", async () => {
    leftBehind("u-held", { turn: TURN });
    pool.conversationGoesOn(OLD, "oc-second-day");
    pool.conversationGoesOn("oc-second-day", "oc-third-day");
    run({ openclawSessionId: "oc-after-new" });
    expect(pool.get("key-of-u-held")?.sessionId).toBeUndefined();
    await vi.waitFor(() => expect(calls).toEqual(["kill --signal=SIGKILL u-held"]));

    leftBehind("u-other", { turn: TURN });
    pool.conversationGoesOn(OLD, "oc-second-day");
    pool.conversationGoesOn("oc-second-day", "oc-third-day");
    expect(run({ sessionKey: "key-then", openclawSessionId: "oc-third-day" })).toBe(
      "cli-of-u-other",
    );
  });

  it("the worker of the new conversation itself comes first; the turn held for the old one is ended", async () => {
    leftBehind("u-held", { turn: TURN });
    leftBehind("u-new", { openclawSessionId: NEW, turn: TURN });
    pool.conversationGoesOn(OLD, NEW);
    expect(run()).toBe("cli-of-u-new");
    await vi.waitFor(() => expect(calls).toEqual(["kill --signal=SIGKILL u-held"]));
  });

  it("CONTROL: without a held turn it gets a claude of its own, as without a restart", () => {
    leftBehind("u-idle");
    pool.conversationGoesOn(OLD, NEW);
    expect(run()).toBe("cli-1");
    expect(started[0].resumeSessionId).toBeUndefined();
  });
});

describe("liveWorkerFor", () => {
  it("finds a worker of the same conversation, not another conversation of the tab", () => {
    leftBehind("u-idle");
    expect(pool.liveWorkerFor(TAB, OLD)?.sessionId).toBe("cli-of-u-idle");
    expect(pool.liveWorkerFor(TAB, NEW)?.sessionId).toBeUndefined();
    expect(pool.liveWorkerFor("agent:main:tinker:y", OLD)?.sessionId).toBeUndefined();
    expect(pool.liveWorkerFor(undefined, OLD)?.sessionId).toBeUndefined();
  });

  it("goes by the tab key when either side names no conversation", () => {
    leftBehind("u-older", { openclawSessionId: undefined });
    expect(pool.liveWorkerFor(TAB, NEW)?.sessionId).toBe("cli-of-u-older");
    expect(pool.liveWorkerFor(TAB)?.sessionId).toBe("cli-of-u-older");
  });
});
