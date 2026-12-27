import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeRewindSeam } from "./rewind-seam.js";
import type { WorkerSpawnParams } from "./worker.js";

// FORK 2026-10-22 (Rewind): after `amygdala2.rewind` moves a tab to a truncated copy of its claude-cli session, the
// bridge must (a) resume that copy and (b) not keep serving the old conversation from a warm worker.
const MAP_ENV = "OPENCLAW_TINKER_BRIDGE_SESSION_MAP";
const GiB = 2 ** 30;
const OLD = "11111111-1111-1111-1111-111111111111";
const FORK = "22222222-2222-2222-2222-222222222222";
const OC = "oc-session-1";

class FakeWorker {
  readonly sessionKey: string;
  sessionId: string | null = null;
  killed = false;
  busy = false;
  constructor(readonly params: WorkerSpawnParams) {
    this.sessionKey = params.sessionKey;
  }
  isAlive() {
    return !this.killed;
  }
  isBusy() {
    return this.busy;
  }
  kill() {
    this.killed = true;
  }
  on() {}
}

let dir: string;
let mapFile: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-rewind-"));
  mapFile = join(dir, "session-map.json");
  process.env[MAP_ENV] = mapFile; // sandbox BEFORE the module reads anything: never the live map
  vi.resetModules();
});
afterEach(() => {
  delete process.env[MAP_ENV];
  rmSync(dir, { recursive: true, force: true });
});

async function load(map: Record<string, unknown>, realWorkers = false) {
  writeFileSync(mapFile, JSON.stringify(map));
  const sessionMap = await import("./session-map.js");
  const { SessionWorkerPool } = await import("./worker-pool.js");
  const { createRewindSeam } = await import("./rewind-seam.js");
  const created: FakeWorker[] = [];
  const pool = new SessionWorkerPool({
    sweepIntervalMs: 0,
    freeMemBytes: () => 64 * GiB,
    ...(realWorkers
      ? {}
      : {
          createWorker: (params: WorkerSpawnParams) => {
            const w = new FakeWorker(params);
            created.push(w);
            return w as unknown as ReturnType<
              InstanceType<typeof SessionWorkerPool>["getOrCreate"]
            >;
          },
        }),
  });
  return { sessionMap, pool, created, seam: createRewindSeam(() => pool) };
}
const params = (key: string) =>
  ({ sessionKey: key, cwd: "/tmp", openclawSessionId: OC }) as WorkerSpawnParams;
const onDisk = () =>
  JSON.parse(readFileSync(mapFile, "utf8")) as Record<string, { sessionId: string }>;

describe("Rewind seam", () => {
  it("moves every binding of the old session, in the cache and on disk, and leaves the others", async () => {
    const { sessionMap, seam } = await load({
      a: { sessionId: OLD, updatedAt: 1, openclawSessionId: OC },
      b: { sessionId: OLD, updatedAt: 2, openclawSessionId: OC },
      other: { sessionId: "33333333-3333-3333-3333-333333333333", updatedAt: 3 },
    });
    expect(seam.rebind(OLD, FORK)).toEqual({ ok: true });
    expect(onDisk().a.sessionId).toBe(FORK);
    expect(onDisk().b.sessionId).toBe(FORK);
    expect(onDisk().other.sessionId).toBe("33333333-3333-3333-3333-333333333333");
    // The lookup the pool uses for a respawn reads the cache this process holds, not the file.
    expect(sessionMap.getLatestResumeSessionIdByOpenclawSessionId(OC)).toBe(FORK);
    expect(sessionMap.getResumeSessionId("a")).toBe(FORK);
  });

  it("retires the warm worker, so the next turn resumes the fork instead of the old conversation", async () => {
    const { pool, created, seam } = await load({
      a: { sessionId: OLD, updatedAt: 1, openclawSessionId: OC },
    });
    const warm = pool.getOrCreate(params("a")) as unknown as FakeWorker;
    warm.sessionId = OLD;
    expect(pool.getOrCreate(params("a"))).toBe(warm); // the pool serves the warm one: its context is the old one

    expect(seam.rebind(OLD, FORK).ok).toBe(true);

    expect(warm.killed).toBe(true);
    expect(pool.get("a")).toBeUndefined();
    const next = pool.getOrCreate(params("a")) as unknown as FakeWorker;
    expect(next).not.toBe(warm);
    expect(created).toHaveLength(2);
    expect(next.params.resumeSessionId).toBe(FORK);
  });

  it("refuses while a reply is running: nothing moves, nothing is killed", async () => {
    const { pool, seam } = await load({
      a: { sessionId: OLD, updatedAt: 1, openclawSessionId: OC },
    });
    const w = pool.getOrCreate(params("a")) as unknown as FakeWorker;
    w.sessionId = OLD;
    w.busy = true;
    expect(seam.busy(OLD)).toBe(true);
    expect(seam.rebind(OLD, FORK)).toEqual({
      ok: false,
      reason: "a reply is still running in this tab",
    });
    expect(w.killed).toBe(false);
    expect(onDisk().a.sessionId).toBe(OLD);
  });

  // FORK 2026-12-22 (bug id rewind-under-starting-worker): a new process names its session in its first line only, and that line
  // writes the session back into the map. Until then the pool did not know what it was on.
  describe("while the process of a prompt is still starting", () => {
    async function starting(spawn: Partial<WorkerSpawnParams>) {
      const { pool, seam } = await load(
        { a: { sessionId: OLD, updatedAt: 1, openclawSessionId: OC } },
        true,
      );
      const { ClaudeCodeWorker } = await import("./worker.js");
      const start = vi.spyOn(ClaudeCodeWorker.prototype, "start");
      let started = () => {};
      start.mockReturnValue(
        new Promise((resolve) => {
          started = resolve;
        }),
      );
      const worker = pool.getOrCreate({ ...params("a"), ...spawn });
      const stop = new AbortController();
      const turn = worker.send({ userText: "next", signal: stop.signal });
      const end = async () => {
        stop.abort();
        await expect(turn).rejects.toThrow();
        start.mockRestore();
      };
      return { pool, seam, worker, end, started: () => started() };
    }

    it("refuses when it resumes that session", async () => {
      const { seam, worker, end } = await starting({});
      expect(worker.sessionId).toBeNull();
      expect(seam.busy(OLD)).toBe(true);
      expect(seam.rebind(OLD, FORK).ok).toBe(false);
      expect(onDisk().a.sessionId).toBe(OLD);
      await end();
    });

    it("stops the process when its prompt was stopped before it named the session", async () => {
      const { pool, seam, worker, end, started } = await starting({});
      await end();
      started();
      await vi.waitFor(() => expect(worker.isBusy()).toBe(false));
      expect(seam.rebind(OLD, FORK).ok).toBe(true);
      expect(pool.get("a")).toBeUndefined();
    });

    it("CONTROL: goes on when it only copies that session, as a Fractal does", async () => {
      const { seam, end } = await starting({ resumeSessionId: OLD, forkSession: true });
      expect(seam.busy(OLD)).toBe(false);
      expect(seam.rebind(OLD, FORK).ok).toBe(true);
      await end();
    });
  });

  it("says so when the bridge holds nothing for that session", async () => {
    const { seam } = await load({ a: { sessionId: OLD, updatedAt: 1 } });
    expect(seam.rebind("44444444-4444-4444-4444-444444444444", FORK).ok).toBe(false);
    expect(onDisk().a.sessionId).toBe(OLD);
  });

  it("reads the marker of a whole-conversation rewind the way the amygdala writes it", async () => {
    const { REWOUND_ALL_PREFIX, isRewoundAllSessionId } = await import("./session-map.js");
    const amygdala = readFileSync(
      join(__dirname, "../../tinkerclaw-amygdala/src/rewind.ts"),
      "utf-8",
    );
    expect(amygdala).toContain(`REWOUND_ALL_PREFIX = "${REWOUND_ALL_PREFIX}"`);
    expect(isRewoundAllSessionId(`${REWOUND_ALL_PREFIX}${FORK}`)).toBe(true);
    expect(isRewoundAllSessionId(FORK)).toBe(false);
    expect(isRewoundAllSessionId(undefined)).toBe(false);
  });

  it("a tab pointed at the marker keeps its binding, so Undo can point it back", async () => {
    const { REWOUND_ALL_PREFIX, getResumeSessionId, rebindResumeSessionId, setResumeSessionId } =
      await import("./session-map.js");
    const marker = `${REWOUND_ALL_PREFIX}${FORK}`;
    setResumeSessionId("tinker-sp-a", OLD, OC);
    expect(rebindResumeSessionId(OLD, marker)).toBe(1);
    expect(getResumeSessionId("tinker-sp-a")).toBe(marker);
    expect(rebindResumeSessionId(marker, OLD)).toBe(1);
    expect(getResumeSessionId("tinker-sp-a")).toBe(OLD);
  });

  it("publishes under the key the amygdala reads", async () => {
    const { BRIDGE_REWIND_SLOT } = await import("./rewind-seam.js");
    const amygdala = readFileSync(
      join(__dirname, "../../tinkerclaw-amygdala/src/bridge-session-map.ts"),
      "utf8",
    );
    expect(amygdala).toContain(`BRIDGE_REWIND_SLOT = "${BRIDGE_REWIND_SLOT}"`);
  });

  // The keys agreeing says nothing about anybody publishing: this one goes through the plugin's own register().
  it("the plugin publishes a seam that moves a tab, where the amygdala looks for it", async () => {
    const globals = globalThis as Record<symbol, unknown>;
    // Every slot register() publishes outlives this file: put them back as they were.
    const slots = () =>
      Object.getOwnPropertySymbols(globals).filter((s) =>
        Symbol.keyFor(s)?.startsWith("openclaw."),
      );
    const held = new Map(slots().map((s) => [s, globals[s]]));
    vi.doMock("./restart-reattach.js", () => ({
      adoptionMayBring: () => false,
      armAdoptionScan: () => {},
      ensureAdoptionScan: async () => undefined,
      registerBridgeDrainParticipant: () => {},
    }));
    try {
      const amygdala = readFileSync(
        join(__dirname, "../../tinkerclaw-amygdala/src/bridge-session-map.ts"),
        "utf8",
      );
      const slot = Symbol.for(/BRIDGE_REWIND_SLOT = "([^"]+)"/.exec(amygdala)![1]);
      await load({ a: { sessionId: OLD, updatedAt: 1, openclawSessionId: OC } });
      delete globals[slot];

      const { default: plugin } = await import("../index.js");
      plugin.register({
        // As the gateway loads it: a lookup load returns before any of the process's setup (bug id
        // transport-falls-back-to-pipes), and the seam is part of that setup.
        registrationMode: "full",
        pluginConfig: { workerMcp: "stdio" },
        config: {},
        registerProvider: () => {},
        registerHttpRoute: () => {},
        on: () => {},
      } as never);

      const seam = globals[slot] as BridgeRewindSeam;
      expect(seam.busy(OLD)).toBe(false);
      expect(seam.rebind(OLD, FORK)).toEqual({ ok: true });
      expect(onDisk().a.sessionId).toBe(FORK);
    } finally {
      vi.doUnmock("./restart-reattach.js");
      for (const s of slots()) {
        delete globals[s];
      }
      for (const [s, value] of held) {
        globals[s] = value;
      }
    }
  });
});
