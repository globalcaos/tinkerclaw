import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliEvictResult } from "./cli-evict.js";
import type { PoolWorker } from "./worker-pool.js";
import type { WorkerSpawnParams } from "./worker.js";

// FORK 2026-12-22 (bug id session-map-written-in-place): the map holds the `--resume` binding of every chat, and each
// new binding rewrites it whole. A write that stops half-way (full disk, a killed gateway) must cost nobody a binding.

const MAP_ENV = "OPENCLAW_TINKER_BRIDGE_SESSION_MAP";
const CLI_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const CLI_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const FORK = "cccccccc-3333-4333-8333-cccccccccccc";
const SAVED = {
  "tinker-sp-a": { sessionId: CLI_A, updatedAt: 1, openclawSessionId: "oc-a" },
  "tinker-sp-b": { sessionId: CLI_B, updatedAt: 2, openclawSessionId: "oc-b" },
};
const LEGACY = {
  "cc-sp-old": { sessionId: "legacy-session", updatedAt: 1, openclawSessionId: "oc-a" },
};

let home: string;
let folder: string;
let mapFile: string;
let legacyFile: string;
let savedEnv: { map?: string; home?: string };

beforeEach(() => {
  savedEnv = { map: process.env[MAP_ENV], home: process.env.HOME };
  home = fs.mkdtempSync(path.join(os.tmpdir(), "session-map-"));
  folder = path.join(home, "state");
  mapFile = path.join(folder, "session-map.json");
  legacyFile = path.join(home, ".openclaw", "cc-bridge", "session-map.json");
  fs.mkdirSync(folder);
  // Sandbox BEFORE the module is loaded: never the live map, and never the live legacy one.
  process.env[MAP_ENV] = mapFile;
  process.env.HOME = home;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, value] of [
    [MAP_ENV, savedEnv.map],
    ["HOME", savedEnv.home],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.chmodSync(folder, 0o755); // a test that failed may have left it closed
  fs.rmSync(home, { recursive: true, force: true });
});

/** A gateway start: a fresh module, so nothing is left in its cache. */
async function boot() {
  vi.resetModules();
  const map = await import("./session-map.js");
  expect(map.getSessionMapPath()).toBe(mapFile);
  return map;
}

function save(file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

const onDisk = () => JSON.parse(fs.readFileSync(mapFile, "utf8")) as Record<string, unknown>;

/** The next write stops as on a full disk: half of the text reaches the file it was given, then the call throws. */
function cutNextWrite(): void {
  const real = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementationOnce((file, data, options) => {
    const text = typeof data === "string" ? data : "";
    real(file, text.slice(0, Math.floor(text.length / 2)), options);
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  });
}

describe("a write of the session map that stops half-way", () => {
  it.each([
    {
      name: "a new binding",
      write: (m: Awaited<ReturnType<typeof boot>>) => m.setResumeSessionId("tinker-sp-c", FORK),
    },
    {
      name: "the purge of a dead session",
      write: (m: Awaited<ReturnType<typeof boot>>) => m.forgetResumeSessionId(CLI_B),
    },
    {
      name: "a rebind",
      write: (m: Awaited<ReturnType<typeof boot>>) => m.rebindResumeSessionId(CLI_B, FORK),
    },
  ])("$name: every saved binding is still there after a restart", async ({ write }) => {
    save(mapFile, SAVED);
    const running = await boot();
    cutNextWrite();
    write(running);

    expect(fs.readFileSync(mapFile, "utf8")).toBe(JSON.stringify(SAVED));
    expect(fs.readdirSync(folder)).toEqual(["session-map.json"]); // the half-written file is gone
    const next = await boot();
    expect(next.getResumeSessionId("tinker-sp-a")).toBe(CLI_A);
    expect(next.getResumeSessionId("tinker-sp-b")).toBe(CLI_B);
  });

  it("the import of the old map: this start uses it, and the next one imports it whole", async () => {
    save(legacyFile, LEGACY);
    const running = await boot();
    cutNextWrite();
    expect(running.getResumeSessionId("tinker-sp-old")).toBe("legacy-session");

    expect(fs.readdirSync(folder)).toEqual([]);
    const next = await boot();
    expect(next.getResumeSessionId("tinker-sp-old")).toBe("legacy-session");
    expect(onDisk()).toEqual({ "tinker-sp-old": LEGACY["cc-sp-old"] });
  });

  it("the next write that works saves the binding the cut one could not", async () => {
    save(mapFile, SAVED);
    const running = await boot();
    cutNextWrite();
    running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
    running.setResumeSessionId("tinker-sp-d", FORK, "oc-d");
    expect(Object.keys(onDisk())).toEqual([
      "tinker-sp-a",
      "tinker-sp-b",
      "tinker-sp-c",
      "tinker-sp-d",
    ]);
  });
});

it("a map only its owner may read stays so", async () => {
  save(mapFile, SAVED);
  fs.chmodSync(mapFile, 0o600);
  const running = await boot();
  running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
  expect(fs.statSync(mapFile).mode & 0o777).toBe(0o600);
});

describe("a rebind that could not be saved", () => {
  /** A pool whose only worker is warm and idle on `CLI_B`. */
  async function warmPool() {
    const { SessionWorkerPool } = await import("./worker-pool.js");
    const kill = vi.fn();
    const pool = new SessionWorkerPool({
      sweepIntervalMs: 0,
      freeMemBytes: () => 64 * 2 ** 30,
      createWorker: (params: WorkerSpawnParams): PoolWorker => ({
        sessionKey: params.sessionKey,
        sessionId: CLI_B,
        isAlive: () => kill.mock.calls.length === 0,
        isBusy: () => false,
        kill,
        on: () => undefined,
      }),
    });
    pool.getOrCreate({ sessionKey: "tinker-sp-b", cwd: "/tmp", openclawSessionId: "oc-b" });
    return { pool, kill };
  }

  it("reports 0 and keeps the old binding, so the next prompt resumes what a restart would", async () => {
    save(mapFile, SAVED);
    const running = await boot();
    cutNextWrite();
    expect(running.rebindResumeSessionId(CLI_B, FORK)).toBe(0);
    expect(running.getResumeSessionId("tinker-sp-b")).toBe(CLI_B);
    expect(running.getLatestResumeSessionIdByOpenclawSessionId("oc-b")).toBe(CLI_B);
    // The disk has room again: the same call works.
    expect(running.rebindResumeSessionId(CLI_B, FORK)).toBe(1);
    expect((await boot()).getResumeSessionId("tinker-sp-b")).toBe(FORK);
  });

  it("Rewind says so and leaves the warm worker, instead of a success the next restart undoes", async () => {
    save(mapFile, SAVED);
    const running = await boot();
    const { createRewindSeam } = await import("./rewind-seam.js");
    const { pool, kill } = await warmPool();
    const seam = createRewindSeam(() => pool);

    cutNextWrite();
    expect(seam.rebind(CLI_B, FORK).ok).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(running.getResumeSessionId("tinker-sp-b")).toBe(CLI_B);

    expect(seam.rebind(CLI_B, FORK)).toEqual({ ok: true });
    expect(kill).toHaveBeenCalledTimes(1);
    expect((await boot()).getResumeSessionId("tinker-sp-b")).toBe(FORK);
  });

  it("eviction says so, drops its copy and leaves the warm worker", async () => {
    save(mapFile, SAVED);
    const running = await boot();
    const { createEvictSeam } = await import("./evict-seam.js");
    const { pool, kill } = await warmPool();
    const forkPath = path.join(home, `${FORK}.jsonl`);
    const seam = createEvictSeam({
      pool: () => pool,
      findTranscript: () => path.join(home, `${CLI_B}.jsonl`),
      fork: (): CliEvictResult => {
        fs.writeFileSync(forkPath, "{}\n");
        cutNextWrite();
        return {
          ok: true,
          forkPath,
          forkSessionId: FORK,
          evictedPrompts: 1,
          keptPrompts: 1,
          tokensBefore: 10,
          tokensAfter: 5,
          evictedTokens: 5,
        };
      },
    });

    expect(seam.evict("oc-b", 0.5).ok).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(fs.existsSync(forkPath)).toBe(false);
    expect(running.getResumeSessionId("tinker-sp-b")).toBe(CLI_B);
  });
});

describe("a session map that is there but cannot be read", () => {
  const CUT = JSON.stringify(SAVED).slice(0, 120);

  it("is not replaced by the old map of before the rename, and is kept aside at the next write", async () => {
    save(legacyFile, LEGACY);
    save(mapFile, CUT);
    const running = await boot();
    expect(running.getLatestResumeSessionIdByOpenclawSessionId("oc-a")).toBeUndefined();
    expect(fs.readFileSync(mapFile, "utf8")).toBe(CUT);

    running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
    expect(Object.keys(onDisk())).toEqual(["tinker-sp-c"]);
    const aside = fs.readdirSync(folder).filter((f) => f !== "session-map.json");
    expect(aside).toEqual([expect.stringMatching(/^session-map\.json\.corrupt-\d+$/)]);
    expect(fs.readFileSync(path.join(folder, aside[0]), "utf8")).toBe(CUT);

    // Only once: the next writes replace a map that can be read.
    running.setResumeSessionId("tinker-sp-d", FORK, "oc-d");
    expect(fs.readdirSync(folder)).toHaveLength(2);
  });

  it("stays unread at the next start too, when nothing was written in between", async () => {
    save(legacyFile, LEGACY);
    save(mapFile, CUT);
    await boot().then((m) => m.loadSessionMap());
    const next = await boot();
    expect(next.loadSessionMap()).toEqual({});
    expect(fs.readFileSync(mapFile, "utf8")).toBe(CUT);
  });

  it("counts JSON that is not a map as unreadable", async () => {
    save(legacyFile, LEGACY);
    save(mapFile, "[]");
    const running = await boot();
    expect(running.loadSessionMap()).toEqual({});
    running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
    expect(fs.readdirSync(folder)).toHaveLength(2);
  });
});

// FORK 2026-12-22 (bug id session-map-only-plain-files): the write by rename knew one kind of map only, a plain file in a folder
// of its own that nobody else writes and that can always be opened.
describe("a session map in another place", () => {
  it("that is a link stays one, and the file behind it gets the binding", async () => {
    const target = path.join(home, "volume", "map.json");
    save(target, SAVED);
    fs.symlinkSync("../volume/map.json", mapFile);
    const running = await boot();
    running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
    expect(fs.readlinkSync(mapFile)).toBe("../volume/map.json");
    expect(Object.keys(JSON.parse(fs.readFileSync(target, "utf8")) as object)).toEqual([
      "tinker-sp-a",
      "tinker-sp-b",
      "tinker-sp-c",
    ]);
  });

  it("behind a link that leads nowhere yet is no fresh install, and is read once it is there", async () => {
    save(legacyFile, LEGACY);
    const target = path.join(home, "volume", "map.json");
    fs.symlinkSync(target, mapFile);
    const running = await boot();
    expect(running.getLatestResumeSessionIdByOpenclawSessionId("oc-a")).toBeUndefined();
    running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
    save(target, SAVED); // the volume is mounted now
    expect(running.getLatestResumeSessionIdByOpenclawSessionId("oc-a")).toBe(CLI_A);
    running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
    expect(fs.lstatSync(mapFile).isSymbolicLink()).toBe(true);
    expect((await boot()).getResumeSessionId("tinker-sp-c")).toBe(FORK);
  });

  it("whose folder takes no new file is written where it is", async () => {
    save(mapFile, SAVED);
    fs.chmodSync(folder, 0o555);
    const running = await boot();
    running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
    fs.chmodSync(folder, 0o755);
    expect(Object.keys(onDisk())).toEqual(["tinker-sp-a", "tinker-sp-b", "tinker-sp-c"]);
  });

  it("that is a mount of its own is written where it is", async () => {
    save(mapFile, SAVED);
    const running = await boot();
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
    });
    running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
    expect(Object.keys(onDisk())).toEqual(["tinker-sp-a", "tinker-sp-b", "tinker-sp-c"]);
    expect(fs.readdirSync(folder)).toEqual(["session-map.json"]);
  });
});

describe("a session map that cannot be opened for a moment", () => {
  it.each(["EMFILE", "EACCES", "EIO"])(
    "(%s) is neither put aside nor written over",
    async (code) => {
      save(mapFile, SAVED);
      const running = await boot();
      const real = fs.readFileSync;
      const blocked = vi.spyOn(fs, "readFileSync").mockImplementation((...args: unknown[]) => {
        if (args[0] === mapFile) {
          throw Object.assign(new Error(`${code}: open`), { code });
        }
        return (real as (...a: unknown[]) => string)(...args);
      });
      expect(running.getResumeSessionId("tinker-sp-a")).toBeUndefined();
      running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
      expect(running.getResumeSessionId("tinker-sp-c")).toBe(FORK);
      blocked.mockRestore();
      expect(onDisk()).toEqual(SAVED);
      expect(fs.readdirSync(folder)).toEqual(["session-map.json"]);

      // It opens again: this process has every binding, and the next turn of the new chat saves it.
      expect(running.getResumeSessionId("tinker-sp-a")).toBe(CLI_A);
      running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
      expect(Object.keys(onDisk())).toEqual(["tinker-sp-a", "tinker-sp-b", "tinker-sp-c"]);
    },
  );
});

it("a binding whose write failed is saved by the next turn of its chat", async () => {
  save(mapFile, SAVED);
  const running = await boot();
  cutNextWrite();
  running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
  expect(onDisk()).toEqual(SAVED);
  running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
  expect((await boot()).getResumeSessionId("tinker-sp-c")).toBe(FORK);
});

describe("a session map that two processes write", () => {
  it("keeps what the other one saved since this one read it", async () => {
    save(mapFile, SAVED);
    const running = await boot();
    running.loadSessionMap();
    save(mapFile, {
      ...SAVED,
      "tinker-sp-b": { sessionId: FORK, updatedAt: 9, openclawSessionId: "oc-b" },
      "tinker-sp-local": { sessionId: CLI_B, updatedAt: 8, openclawSessionId: "oc-local" },
    });
    running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
    expect(Object.keys(onDisk())).toEqual([
      "tinker-sp-a",
      "tinker-sp-b",
      "tinker-sp-local",
      "tinker-sp-c",
    ]);
    expect(running.getResumeSessionId("tinker-sp-b")).toBe(FORK);
  });

  it("gets a binding of this one back when the other one wrote an older map over it", async () => {
    save(mapFile, SAVED);
    const running = await boot();
    running.setResumeSessionId("tinker-sp-b", FORK, "oc-b");
    save(mapFile, SAVED);
    expect(running.getResumeSessionId("tinker-sp-b")).toBe(FORK);
    running.setResumeSessionId("tinker-sp-b", FORK, "oc-b");
    expect((await boot()).getResumeSessionId("tinker-sp-b")).toBe(FORK);
  });
});

describe("the session saved under a key", () => {
  it("is handed to the conversation that saved it, and to no other", async () => {
    save(mapFile, SAVED);
    const running = await boot();
    expect(running.getResumeSessionId("tinker-sp-a", "oc-a")).toBe(CLI_A);
    expect(running.getResumeSessionId("tinker-sp-a", "oc-b")).toBeUndefined();
  });

  it("is still found when either side names no conversation", async () => {
    save(mapFile, { ...SAVED, "agent:main:main": { sessionId: FORK, updatedAt: 3 } });
    const running = await boot();
    expect(running.getResumeSessionId("tinker-sp-a")).toBe(CLI_A);
    expect(running.getResumeSessionId("agent:main:main", "oc-a")).toBe(FORK);
  });
});

it("a session saved again without its conversation keeps the one it was saved with", async () => {
  save(mapFile, SAVED);
  const running = await boot();
  running.setResumeSessionId("tinker-sp-a", CLI_A);
  expect(running.getLatestResumeSessionIdByOpenclawSessionId("oc-a")).toBe(CLI_A);
  // Another session under that key is another matter: nobody said whose it is.
  running.setResumeSessionId("tinker-sp-a", FORK);
  expect(running.getLatestResumeSessionIdByOpenclawSessionId("oc-a")).toBeUndefined();
});

describe("the session a chat goes on with", () => {
  // FORK 2026-12-22 (bug id dead-worker-old-session)
  it("is its newest one, not the one an exited worker still remembers", async () => {
    save(mapFile, SAVED);
    const running = await boot();
    const { SessionWorkerPool } = await import("./worker-pool.js");
    const resumed: (string | undefined)[] = [];
    let alive = true;
    const pool = new SessionWorkerPool({
      sweepIntervalMs: 0,
      freeMemBytes: () => 64 * 2 ** 30,
      createWorker: (params: WorkerSpawnParams): PoolWorker => {
        resumed.push(params.resumeSessionId);
        return {
          sessionKey: params.sessionKey,
          sessionId: CLI_B,
          isAlive: () => alive,
          isBusy: () => false,
          kill: () => undefined,
          on: () => undefined,
        };
      },
    });
    const prompt = () =>
      pool.getOrCreate({ sessionKey: "tinker-sp-b", cwd: "/tmp", openclawSessionId: "oc-b" });
    prompt();
    alive = false;
    running.setResumeSessionId("tinker-sp-b2", FORK, "oc-b"); // the same chat went on under another key
    prompt();
    expect(resumed).toEqual([CLI_B, FORK]);
  });

  // FORK 2026-12-22 (bug id session-map-clock-back): the newest entry of a chat wins, and "newest" is a time stamp.
  it.each([
    [
      "Rewind points it at",
      (m: typeof import("./session-map.js")) => m.rebindResumeSessionId(CLI_B, FORK),
    ],
    [
      "its fresh worker reports",
      (m: typeof import("./session-map.js")) => m.setResumeSessionId("tinker-sp-b3", FORK, "oc-b"),
    ],
  ])("is the one %s, also after the clock went back", async (_who, bind) => {
    save(mapFile, {
      older: { sessionId: CLI_A, updatedAt: 5_000, openclawSessionId: "oc-b" },
      newer: { sessionId: CLI_B, updatedAt: 6_000, openclawSessionId: "oc-b" },
    });
    const running = await boot();
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    bind(running);
    expect(running.getLatestResumeSessionIdByOpenclawSessionId("oc-b")).toBe(FORK);
  });
});

it("an entry whose date is no number does not cost the next new chat its binding", async () => {
  save(mapFile, {
    ...SAVED,
    odd: { sessionId: CLI_B, updatedAt: "2026-12-01T10:00:00Z", openclawSessionId: "oc-x" },
  });
  const running = await boot();
  running.setResumeSessionId("tinker-sp-c", FORK, "oc-c");
  expect(running.getLatestResumeSessionIdByOpenclawSessionId("oc-c")).toBe(FORK);
});

it("one damaged entry does not stop the lookup of the others", async () => {
  save(mapFile, { damaged: null, ...SAVED });
  const running = await boot();
  expect(running.getLatestResumeSessionIdByOpenclawSessionId("oc-b")).toBe(CLI_B);
});
