import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Deterministic: never read a real openclaw.json. Warn-mode maintenance never prunes a fixture.
vi.mock("../config.js", async () => ({
  ...(await vi.importActual<typeof import("../config.js")>("../config.js")),
  getRuntimeConfig: vi.fn().mockReturnValue({ session: { maintenance: { mode: "warn" } } }),
}));
vi.mock("../../infra/events/emit.js", () => ({ emitEvent: vi.fn() }));

import { clearPromptReportCachesForTest, resolvePromptReportDir } from "./prompt-report-store.js";
import {
  clearSkillsSnapshotRefCacheForTest,
  resolveSkillsSnapshotDir,
} from "./skills-snapshot-store.js";
import { clearSessionStoreCaches } from "./store-cache.js";
import {
  resolveColdStorePath,
  setSessionStoreWriteFaultForTest,
  type SessionStoreWriteStep,
} from "./store-layout.js";
import { buildPiShapedStore, makePromptReport } from "./store-layout.test-helpers.js";
import { getLazyFieldState, lazyFieldStats } from "./store-lazy-fields.js";
import { loadSessionStore as loadSessionStoreRaw } from "./store-load.js";
import { readSessionStoreReadOnly } from "./store-read.js";
import {
  loadSessionStore,
  loadSessionStoreEntry,
  hasSessionStoreEntry,
  readSessionUpdatedAt,
  resetSessionStoreLockRuntimeForTests,
  saveSessionStore,
  setSessionWriteLockAcquirerForTests,
  updateSessionStore,
} from "./store.js";
import type { SessionEntry } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
let dir = "";
let storePath = "";

/** Plain JSON of a store or entry, every lazy field read: what a caller can observe. */
function observe(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null));
}

function resetAll(): void {
  clearSessionStoreCaches();
  clearPromptReportCachesForTest();
  clearSkillsSnapshotRefCacheForTest();
}

/** Write `store` as the single-file layout (what the code before the split wrote). */
async function writeSingleFile(store: Record<string, SessionEntry>): Promise<void> {
  vi.stubEnv("OPENCLAW_SESSION_STORE_SPLIT", "0");
  await saveSessionStore(storePath, store, { skipMaintenance: true });
  vi.unstubAllEnvs();
  resetAll();
}

function readJson(filePath: string): Record<string, Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/** Everything every exported reader returns, as plain JSON. */
function snapshotReaders(keys: string[]): Record<string, unknown> {
  resetAll();
  const out: Record<string, unknown> = {
    wrapped: observe(loadSessionStore(storePath)),
    raw: observe(loadSessionStoreRaw(storePath)),
    borrowed: observe(loadSessionStore(storePath, { clone: false })),
    readOnly: observe(readSessionStoreReadOnly(storePath)),
  };
  for (const key of keys) {
    out[`entry:${key}`] = observe(loadSessionStoreEntry(storePath, key));
    out[`has:${key}`] = hasSessionStoreEntry(storePath, key.toUpperCase(), { ignoreCase: true });
    out[`updatedAt:${key}`] = readSessionUpdatedAt({ storePath, sessionKey: key });
  }
  return out;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "store-layout-"));
  fs.mkdirSync(path.join(dir, "sessions"));
  storePath = path.join(dir, "sessions", "sessions.json");
  resetAll();
});

afterEach(() => {
  setSessionStoreWriteFaultForTest(null);
  setSessionWriteLockAcquirerForTests(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetAll();
  resetSessionStoreLockRuntimeForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("migration of a single-file store", () => {
  it("backs up the exact bytes, then writes a small hot file, a cold file and sidecars", async () => {
    const store = buildPiShapedStore({ entries: 60, idleDeleted: 30, recentDeleted: 10 });
    await writeSingleFile(store);
    const singleBytes = fs.readFileSync(storePath, "utf8");

    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });

    const backups = fs.readdirSync(path.dirname(storePath)).filter((n) => n.includes("pre-split"));
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^sessions\.json\.pre-split-\d{8}-\d{6}$/);
    expect(fs.readFileSync(path.join(path.dirname(storePath), backups[0] ?? ""), "utf8")).toBe(
      singleBytes,
    );
    const hot = readJson(storePath);
    const cold = readJson(resolveColdStorePath(storePath));
    expect(Object.keys(hot)).toHaveLength(20);
    expect(Object.keys(cold)).toHaveLength(40);
    for (const entry of [...Object.values(hot), ...Object.values(cold)]) {
      expect(entry.systemPromptReport).toBeUndefined();
      expect(entry.skillsSnapshot).toBeUndefined();
      expect(entry.systemPromptReportRef).toMatch(/^[0-9a-f]{16}$/);
      expect(entry.skillsSnapshotRef).toMatch(/^[0-9a-f]{16}$/);
    }
    const hotBytes = fs.statSync(storePath).size;
    expect(hotBytes * 20).toBeLessThan(singleBytes.length);
    expect(fs.readdirSync(resolvePromptReportDir(storePath))).toHaveLength(60);
  });

  it("every exported reader returns the same values before and after", async () => {
    const store = buildPiShapedStore({ entries: 40, idleDeleted: 15, recentDeleted: 5 });
    const keys = Object.keys(store);
    const sample = [keys[0], keys[18], keys[39]].filter((k): k is string => Boolean(k));
    await writeSingleFile(store);
    const before = snapshotReaders(sample);

    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    expect(fs.existsSync(resolveColdStorePath(storePath))).toBe(true);
    const after = snapshotReaders(sample);

    // Same entries and values for hot entries, cold entries and entries that share a snapshot.
    for (const reader of Object.keys(before)) {
      const b = before[reader];
      const a = after[reader];
      if (b && typeof b === "object" && !Array.isArray(b) && reader !== "readOnly") {
        expect(Object.keys(a as object).toSorted()).toEqual(Object.keys(b).toSorted());
      }
      expect(a).toEqual(b);
    }
  });

  it("a reload after a hot-file write does not read the cold file again", async () => {
    await writeSingleFile(buildPiShapedStore({ entries: 30, idleDeleted: 10, recentDeleted: 5 }));
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    resetAll();
    loadSessionStore(storePath, { clone: false });
    // Another process rewrites the hot file only.
    const later = new Date(Date.now() + 10_000);
    fs.writeFileSync(storePath, fs.readFileSync(storePath));
    fs.utimesSync(storePath, later, later);
    const readSpy = vi.spyOn(fs, "readFileSync");
    const reloaded = loadSessionStore(storePath, { clone: false });
    const coldReads = readSpy.mock.calls.filter(
      ([p]) => String(p) === resolveColdStorePath(storePath),
    ).length;
    expect(coldReads).toBe(0);
    expect(Object.keys(reloaded)).toHaveLength(30);
  });

  it("a split store reads no sidecar until a caller reads the field", async () => {
    await writeSingleFile(buildPiShapedStore({ entries: 30, idleDeleted: 10, recentDeleted: 5 }));
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    resetAll();
    const readSpy = vi.spyOn(fs, "readFileSync");
    const materializedBefore = lazyFieldStats.materialized;

    const borrowed = loadSessionStore(storePath, { clone: false });
    const cloned = loadSessionStore(storePath);
    const key = Object.keys(borrowed)[0] ?? "";
    expect(lazyFieldStats.materialized).toBe(materializedBefore);
    const sidecarReads = () =>
      readSpy.mock.calls.filter(([p]) => String(p).includes("session-prompt-reports")).length;
    expect(sidecarReads()).toBe(0);

    const report = cloned[key]?.systemPromptReport;
    expect(report?.source).toBe("run");
    expect(sidecarReads()).toBe(1);
    // The clone's copy is private: mutating it never reaches the cached store.
    if (report) {
      report.source = "estimate";
    }
    expect(loadSessionStore(storePath, { clone: false })[key]?.systemPromptReport?.source).toBe(
      "run",
    );
  });
});

describe("saves in the split layout", () => {
  it("a save that changes nothing writes nothing", async () => {
    await writeSingleFile(buildPiShapedStore({ entries: 30, idleDeleted: 10, recentDeleted: 5 }));
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    const hotBefore = fs.readFileSync(storePath, "utf8");
    const writeSpy = vi.spyOn(fs.promises, "open");
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    expect(writeSpy.mock.calls.filter(([, flags]) => flags === "w")).toHaveLength(0);
    expect(fs.readFileSync(storePath, "utf8")).toBe(hotBefore);
  });

  it("a store with nothing to move gets no backup, no cold file and no sidecars", async () => {
    const key = "agent:main:main";
    fs.writeFileSync(
      storePath,
      JSON.stringify({ [key]: { sessionId: "s", updatedAt: Date.now() } }, null, 2),
    );
    for (let i = 0; i < 3; i += 1) {
      await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    }
    await saveSessionStore(storePath, {}, { skipMaintenance: true });
    expect(fs.readdirSync(path.dirname(storePath))).toEqual(["sessions.json"]);
    expect(fs.existsSync(resolvePromptReportDir(storePath))).toBe(false);
  });

  it("a resumed cold chat moves to the hot file; a deleted one moves to the cold file", async () => {
    await writeSingleFile(buildPiShapedStore({ entries: 20, idleDeleted: 8, recentDeleted: 2 }));
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    const coldKey = Object.keys(readJson(resolveColdStorePath(storePath)))[0] ?? "";
    const hotKey = Object.keys(readJson(storePath))[0] ?? "";
    const steps: SessionStoreWriteStep[] = [];
    setSessionStoreWriteFaultForTest((step) => {
      steps.push(step);
    });

    await updateSessionStore(
      storePath,
      (store) => {
        const resumed = store[coldKey];
        const closed = store[hotKey];
        if (resumed && closed) {
          resumed.updatedAt = Date.now();
          delete resumed.deletedAt;
          closed.deletedAt = Date.now() + 1;
        }
      },
      { skipMaintenance: true },
    );

    expect(steps).toEqual(["cold-1", "hot", "cold-2"]);
    expect(Object.hasOwn(readJson(storePath), coldKey)).toBe(true);
    expect(Object.hasOwn(readJson(resolveColdStorePath(storePath)), coldKey)).toBe(false);
    expect(Object.hasOwn(readJson(resolveColdStorePath(storePath)), hotKey)).toBe(true);
    resetAll();
    const loaded = loadSessionStore(storePath);
    expect(loaded[coldKey]?.deletedAt).toBeUndefined();
    expect(loaded[hotKey]?.deletedAt).toBeTypeOf("number");
    expect(loaded[coldKey]?.systemPromptReport?.source).toBe("run");
  });

  it("a new report goes to a sidecar; the superseded one is touched and later collected", async () => {
    const key = "agent:main:tinker:one";
    await writeSingleFile({
      [key]: {
        sessionId: "s1",
        updatedAt: Date.now(),
        systemPromptReport: makePromptReport(1, key),
      } as SessionEntry,
    });
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    const reportDir = resolvePromptReportDir(storePath);
    const [oldName] = fs.readdirSync(reportDir);
    const old = path.join(reportDir, oldName ?? "");
    const longAgo = new Date(Date.now() - 3 * DAY_MS);
    fs.utimesSync(old, longAgo, longAgo);

    await updateSessionStore(
      storePath,
      (store) => {
        const entry = store[key];
        if (entry) {
          entry.systemPromptReport = makePromptReport(2, key);
        }
      },
      { skipMaintenance: true },
    );
    const names = fs.readdirSync(reportDir).toSorted();
    expect(names).toHaveLength(2);
    // Touched when superseded: the grace period starts now, not when it was written.
    expect(Date.now() - fs.statSync(old).mtimeMs).toBeLessThan(60_000);

    fs.utimesSync(old, longAgo, longAgo);
    const { collectUnreferencedPromptReports } = await import("./prompt-report-store.js");
    const referenced = new Set(
      Object.values(readJson(storePath)).map((e) => String(e.systemPromptReportRef)),
    );
    const result = await collectUnreferencedPromptReports({
      dir: reportDir,
      referenced,
      force: true,
    });
    expect(result.removed).toBe(1);
    expect(fs.existsSync(old)).toBe(false);
    resetAll();
    expect(loadSessionStore(storePath)[key]?.systemPromptReport?.generatedAt).toBe(
      makePromptReport(2, key).generatedAt,
    );
  });

  it("a store its caller parsed from sessions.json alone keeps the closed chats on save", async () => {
    await writeSingleFile(buildPiShapedStore({ entries: 20, idleDeleted: 8, recentDeleted: 2 }));
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    const coldKeys = Object.keys(readJson(resolveColdStorePath(storePath)));
    expect(coldKeys).toHaveLength(10);
    const reportFiles = fs.readdirSync(resolvePromptReportDir(storePath)).length;
    // A migration-style writer: plain parse of the hot file, edit, save.
    const raw = readJson(storePath) as unknown as Record<string, SessionEntry>;
    const hotKey = Object.keys(raw)[0] ?? "";
    const edited = raw[hotKey];
    if (edited) {
      edited.label = "edited";
    }
    resetAll();
    await saveSessionStore(storePath, raw, { skipMaintenance: true });

    expect(Object.keys(readJson(resolveColdStorePath(storePath))).toSorted()).toEqual(
      coldKeys.toSorted(),
    );
    resetAll();
    const loaded = loadSessionStore(storePath);
    expect(Object.keys(loaded)).toHaveLength(20);
    expect(loaded[hotKey]?.label).toBe("edited");
    expect(loaded[hotKey]?.systemPromptReport?.source).toBe("run");
    // Every sidecar the store still references is kept by the collector.
    const { collectUnreferencedPromptReports } = await import("./prompt-report-store.js");
    const refs = new Set(
      [
        ...Object.values(readJson(storePath)),
        ...Object.values(readJson(resolveColdStorePath(storePath))),
      ].map((e) => String(e.systemPromptReportRef)),
    );
    expect(refs.size).toBe(reportFiles);
    const collected = await collectUnreferencedPromptReports({
      dir: resolvePromptReportDir(storePath),
      referenced: refs,
      force: true,
      graceMs: 0,
    });
    expect(collected.removed).toBe(0);
    expect(fs.readdirSync(resolvePromptReportDir(storePath))).toHaveLength(reportFiles);
  });

  it("a key removed from a loaded store is removed, cold or hot", async () => {
    await writeSingleFile(buildPiShapedStore({ entries: 12, idleDeleted: 4, recentDeleted: 2 }));
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    const coldKey = Object.keys(readJson(resolveColdStorePath(storePath)))[0] ?? "";
    await updateSessionStore(
      storePath,
      (store) => {
        delete store[coldKey];
      },
      { skipMaintenance: true },
    );
    resetAll();
    expect(Object.hasOwn(loadSessionStore(storePath), coldKey)).toBe(false);
    expect(Object.keys(loadSessionStore(storePath))).toHaveLength(11);
  });

  it("an inline report written by older code wins over a stale ref", async () => {
    const key = "agent:main:tinker:mixed";
    await writeSingleFile({
      [key]: {
        sessionId: "s1",
        updatedAt: Date.now(),
        systemPromptReport: makePromptReport(1, key),
      },
    } as Record<string, SessionEntry>);
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    // Older code keeps the unknown ref field and writes a new report inline.
    const onDisk = readJson(storePath);
    const entry = onDisk[key];
    if (entry) {
      entry.systemPromptReport = makePromptReport(9, key);
    }
    fs.writeFileSync(storePath, JSON.stringify(onDisk, null, 2));
    resetAll();
    const loaded = loadSessionStore(storePath)[key];
    expect(loaded?.systemPromptReport?.generatedAt).toBe(makePromptReport(9, key).generatedAt);
    expect(Object.hasOwn(loaded ?? {}, "systemPromptReportRef")).toBe(false);
  });
});

describe("switches", () => {
  it("OPENCLAW_SESSION_STORE_SPLIT=0 keeps a single-file store single, byte for byte", async () => {
    const store = buildPiShapedStore({ entries: 20, idleDeleted: 8, recentDeleted: 2 });
    await writeSingleFile(store);
    const before = fs.readFileSync(storePath, "utf8");
    vi.stubEnv("OPENCLAW_SESSION_STORE_SPLIT", "0");
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    expect(fs.readFileSync(storePath, "utf8")).toBe(before);
    expect(fs.existsSync(resolveColdStorePath(storePath))).toBe(false);
    expect(fs.existsSync(resolvePromptReportDir(storePath))).toBe(false);
    const key = Object.keys(store)[3] ?? "";
    await updateSessionStore(
      storePath,
      (s) => {
        const entry = s[key];
        if (entry) {
          entry.label = "renamed";
        }
      },
      { skipMaintenance: true },
    );
    const single = readJson(storePath);
    expect(Object.keys(single)).toHaveLength(20);
    expect(single[key]?.label).toBe("renamed");
    expect(single[key]?.systemPromptReport).toBeTypeOf("object");
  });

  it("OPENCLAW_SESSION_STORE_JOIN=1 converts back: one file, every field inline, cold file parked", async () => {
    const store = buildPiShapedStore({ entries: 20, idleDeleted: 8, recentDeleted: 2 });
    await writeSingleFile(store);
    const singleBytes = fs.readFileSync(storePath, "utf8");
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    const splitHot = fs.readFileSync(storePath, "utf8");
    resetAll();

    vi.stubEnv("OPENCLAW_SESSION_STORE_JOIN", "1");
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });

    const names = fs.readdirSync(path.dirname(storePath));
    expect(names.some((n) => /^sessions\.json\.pre-join-\d{8}-\d{6}$/.test(n))).toBe(true);
    expect(names.some((n) => /^sessions\.cold\.json\.joined-\d{8}-\d{6}$/.test(n))).toBe(true);
    expect(fs.existsSync(resolveColdStorePath(storePath))).toBe(false);
    const backup = names.find((n) => n.includes("pre-join")) ?? "";
    expect(fs.readFileSync(path.join(path.dirname(storePath), backup), "utf8")).toBe(splitHot);
    // The joined file is the single-file layout the older code reads.
    const joined = readJson(storePath);
    const originalSingle = JSON.parse(singleBytes) as Record<string, Record<string, unknown>>;
    expect(Object.keys(joined).toSorted()).toEqual(Object.keys(originalSingle).toSorted());
    for (const key of Object.keys(originalSingle)) {
      expect(joined[key]).toEqual(originalSingle[key]);
    }
    // And it stays single-file.
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    expect(fs.existsSync(resolveColdStorePath(storePath))).toBe(false);
  });
});

describe("crash safety", () => {
  const steps: SessionStoreWriteStep[] = [
    "backup",
    "report-sidecar",
    "snapshot-sidecar",
    "cold-1",
    "hot",
  ];

  for (const failAt of steps) {
    it(`migration killed before ${failAt}: the store loads with every entry and its values`, async () => {
      const store = buildPiShapedStore({ entries: 24, idleDeleted: 10, recentDeleted: 4 });
      await writeSingleFile(store);
      const expected = snapshotReaders([]).wrapped;
      setSessionStoreWriteFaultForTest((step) => {
        if (step === failAt) {
          throw new Error(`killed before ${step}`);
        }
      });
      await expect(
        updateSessionStore(storePath, () => undefined, { skipMaintenance: true }),
      ).rejects.toThrow(`killed before ${failAt}`);
      setSessionStoreWriteFaultForTest(null);
      expect(snapshotReaders([]).wrapped).toEqual(expected);
      // The next save completes the migration.
      await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
      expect(snapshotReaders([]).wrapped).toEqual(expected);
      expect(fs.existsSync(resolveColdStorePath(storePath))).toBe(true);
    });
  }

  for (const failAt of ["report-sidecar", "cold-1", "hot", "cold-2"] as const) {
    it(`a save moving entries both ways killed before ${failAt}: nothing is lost`, async () => {
      await writeSingleFile(buildPiShapedStore({ entries: 20, idleDeleted: 8, recentDeleted: 2 }));
      await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
      const coldKey = Object.keys(readJson(resolveColdStorePath(storePath)))[0] ?? "";
      const hotKey = Object.keys(readJson(storePath))[0] ?? "";
      const before = snapshotReaders([]).wrapped as Record<string, Record<string, unknown>>;
      const mutate = (store: Record<string, SessionEntry>) => {
        const resumed = store[coldKey];
        const closed = store[hotKey];
        if (resumed && closed) {
          resumed.updatedAt = Date.now();
          delete resumed.deletedAt;
          resumed.systemPromptReport = makePromptReport(777, coldKey);
          closed.deletedAt = Date.now() + 1;
        }
      };
      setSessionStoreWriteFaultForTest((step) => {
        if (step === failAt) {
          throw new Error(`killed before ${step}`);
        }
      });
      await expect(
        updateSessionStore(storePath, mutate, { skipMaintenance: true }),
      ).rejects.toThrow();
      setSessionStoreWriteFaultForTest(null);
      const afterCrash = snapshotReaders([]).wrapped as Record<string, Record<string, unknown>>;
      expect(Object.keys(afterCrash).toSorted()).toEqual(Object.keys(before).toSorted());
      for (const key of Object.keys(before)) {
        if (key !== coldKey && key !== hotKey) {
          expect(afterCrash[key]).toEqual(before[key]);
        }
      }
      // Each moved entry is at its old or its new value, never missing.
      expect([before[coldKey]?.updatedAt, expect.any(Number)]).toContainEqual(
        afterCrash[coldKey]?.updatedAt,
      );
      // Running the save again converges.
      await updateSessionStore(storePath, mutate, { skipMaintenance: true });
      resetAll();
      const final = loadSessionStore(storePath);
      expect(final[coldKey]?.deletedAt).toBeUndefined();
      expect(final[coldKey]?.systemPromptReport?.generatedAt).toBe(
        makePromptReport(777, coldKey).generatedAt,
      );
      expect(final[hotKey]?.deletedAt).toBeTypeOf("number");
    });
  }
});

describe("a store file that is there but cannot be read", () => {
  const NEW_KEY = "agent:main:tinker:new";

  /** Ten open chats in the hot file, ten closed ones in the cold file. */
  async function writeSplitStore(): Promise<{ coldPath: string; keys: string[] }> {
    const store = buildPiShapedStore({ entries: 20, idleDeleted: 8, recentDeleted: 2 });
    await writeSingleFile(store);
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    resetAll();
    return { coldPath: resolveColdStorePath(storePath), keys: Object.keys(store).toSorted() };
  }

  /** The next `times` calls of `method` on this healthy file fail; every other call works. */
  function failOn(method: "readFileSync" | "statSync", filePath: string, times = Infinity) {
    const real = fs[method] as unknown as (...args: unknown[]) => unknown;
    let left = times;
    return vi.spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
      if (args[0] === filePath && left > 0) {
        left -= 1;
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      return real(...args);
    }) as never);
  }

  function cutInHalf(filePath: string): void {
    fs.truncateSync(filePath, Math.floor(fs.statSync(filePath).size / 2));
  }

  function addChat(store: Record<string, SessionEntry>): void {
    store[NEW_KEY] = { sessionId: "s-new", updatedAt: Date.now() };
  }

  function keysOnDisk(): string[] {
    resetAll();
    return Object.keys(loadSessionStore(storePath)).toSorted();
  }

  // The loader stats the cold file before and after it reads the hot one.
  it.each([
    ["readFileSync", 1],
    ["statSync", 2],
  ] as const)("a failed %s of the cold file drops no closed chat", async (method, times) => {
    const { coldPath, keys } = await writeSplitStore();
    failOn(method, coldPath, times);
    await updateSessionStore(storePath, addChat, { skipMaintenance: true });
    // The next save starts from what the first one left in memory.
    await saveSessionStore(storePath, loadSessionStore(storePath), { skipMaintenance: true });
    expect(keysOnDisk()).toEqual([...keys, NEW_KEY].toSorted());
  });

  it.each([
    ["cannot be read", (filePath: string) => void failOn("readFileSync", filePath)],
    ["is half-written", cutInHalf],
  ])("a cold file that %s stays as it is, with the reports it names", async (_state, damage) => {
    const { coldPath } = await writeSplitStore();
    const closing = Object.keys(readJson(storePath))[0] ?? "";
    const reportDir = resolvePromptReportDir(storePath);
    const longAgo = new Date(Date.now() - 3 * DAY_MS);
    for (const name of fs.readdirSync(reportDir)) {
      fs.utimesSync(path.join(reportDir, name), longAgo, longAgo);
    }
    damage(coldPath);
    const bytes = await fs.promises.readFile(coldPath, "utf8");

    await updateSessionStore(
      storePath,
      (store) => {
        addChat(store);
        const entry = store[closing];
        if (entry) {
          entry.deletedAt = Date.now() + 1;
        }
      },
      { skipMaintenance: true },
    );

    expect(await fs.promises.readFile(coldPath, "utf8")).toBe(bytes);
    expect(fs.readdirSync(reportDir)).toHaveLength(20);
    // The chat closed by this save waits in the hot file.
    const hot = readJson(storePath);
    expect(Object.keys(hot)).toHaveLength(11);
    expect(hot[closing]?.deletedAt).toBeTypeOf("number");
  });

  it.each([
    ["cannot be read", (filePath: string) => void failOn("readFileSync", filePath)],
    ["is half-written", cutInHalf],
  ])("a sessions.json that %s is not saved over", async (_state, damage) => {
    await writeSplitStore();
    damage(storePath);
    const bytes = await fs.promises.readFile(storePath, "utf8");
    await expect(updateSessionStore(storePath, addChat, { skipMaintenance: true })).rejects.toThrow(
      storePath,
    );
    expect(await fs.promises.readFile(storePath, "utf8")).toBe(bytes);
  });

  it("a store loaded during one failed read of sessions.json is neither reused nor saved", async () => {
    const { keys } = await writeSplitStore();
    failOn("readFileSync", storePath, 1);
    const incomplete = loadSessionStore(storePath);
    expect(Object.keys(loadSessionStore(storePath)).toSorted()).toEqual(keys);
    await expect(
      saveSessionStore(storePath, incomplete, { skipMaintenance: true }),
    ).rejects.toThrow(storePath);
    await updateSessionStore(storePath, addChat, { skipMaintenance: true });
    expect(keysOnDisk()).toEqual([...keys, NEW_KEY].toSorted());
  });

  it("the disk budget spares the transcript of a closed chat it cannot see", async () => {
    const { coldPath } = await writeSplitStore();
    const closed = Object.values(readJson(coldPath))[0];
    const transcript = path.join(path.dirname(storePath), `${String(closed?.sessionId)}.jsonl`);
    fs.writeFileSync(transcript, "{}\n");
    failOn("readFileSync", coldPath);
    await updateSessionStore(storePath, () => undefined, {
      maintenanceOverride: { mode: "enforce", maxDiskBytes: 1, highWaterBytes: 1 },
    });
    expect(fs.existsSync(transcript)).toBe(true);
  });

  it("OPENCLAW_SESSION_STORE_JOIN=1 waits until the cold file can be read", async () => {
    const { coldPath, keys } = await writeSplitStore();
    vi.stubEnv("OPENCLAW_SESSION_STORE_JOIN", "1");
    const failing = failOn("readFileSync", coldPath);
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    failing.mockRestore();
    expect(fs.existsSync(coldPath)).toBe(true);
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    expect(fs.existsSync(coldPath)).toBe(false);
    expect(keysOnDisk()).toEqual(keys);
  });
});

describe("lazy fields survive copies", () => {
  it("merges and clones keep unread fields lazy and values identical", async () => {
    const store = buildPiShapedStore({ entries: 6, idleDeleted: 2, recentDeleted: 1 });
    await writeSingleFile(store);
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    resetAll();
    const borrowed = loadSessionStore(storePath, { clone: false });
    const key = Object.keys(borrowed)[0] ?? "";
    const { mergeSessionEntry } = await import("./types.js");
    const merged = mergeSessionEntry(borrowed[key], { label: "x" });
    expect(getLazyFieldState(merged, "systemPromptReport")).toBeDefined();
    expect(getLazyFieldState(merged, "skillsSnapshot")).toBeDefined();
    const entry = loadSessionStoreEntry(storePath, key);
    expect(getLazyFieldState(entry, "systemPromptReport")).toBeDefined();
    expect(observe(merged)).toEqual({
      ...(observe(entry) as object),
      label: "x",
      updatedAt: merged.updatedAt,
    });
    expect(entry?.skillsSnapshot?.prompt.length).toBeGreaterThan(1000);
    expect(entry?.skillsSnapshot?.resolvedSkills?.length).toBe(90);
  });
});

describe("whole skills-snapshot sidecars of one save", () => {
  // Integration review 2026-11-29: written one by one, each through writeTextAtomic and its own
  // directory fsync, they made a migration of the real store hold the store lock for 52 s on a
  // busy main thread. They are now one batch, like the report sidecars.
  function snapshotRefsOnDisk(): string[] {
    const refs: string[] = [];
    for (const file of [storePath, resolveColdStorePath(storePath)]) {
      if (!fs.existsSync(file)) {
        continue;
      }
      for (const entry of Object.values(readJson(file))) {
        if (typeof entry.skillsSnapshotRef === "string") {
          refs.push(entry.skillsSnapshotRef);
        }
      }
    }
    return [...new Set(refs)];
  }

  it("a migration syncs the snapshot directory once, whatever the number of snapshots", async () => {
    await writeSingleFile(
      buildPiShapedStore({ entries: 40, idleDeleted: 10, recentDeleted: 4, distinctSnapshots: 12 }),
    );
    const snapshotDir = resolveSkillsSnapshotDir(storePath);
    const realOpen = fs.promises.open.bind(fs.promises);
    let dirSyncOpens = 0;
    vi.spyOn(fs.promises, "open").mockImplementation(async (target, flags, mode) => {
      if (String(target) === snapshotDir && flags === "r") {
        dirSyncOpens += 1;
      }
      return await realOpen(target, flags, mode);
    });
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    const refs = snapshotRefsOnDisk();
    expect(refs.length).toBeGreaterThanOrEqual(12);
    for (const ref of refs) {
      expect(fs.existsSync(path.join(snapshotDir, `${ref}.snapshot.json`))).toBe(true);
    }
    expect(dirSyncOpens).toBe(1);
  });

  it("a batch that fails is written whole by the next save of the same process", async () => {
    const store = buildPiShapedStore({
      entries: 30,
      idleDeleted: 8,
      recentDeleted: 2,
      distinctSnapshots: 8,
    });
    await writeSingleFile(store);
    const expected = snapshotReaders([]).wrapped;
    let snapshotWrites = 0;
    setSessionStoreWriteFaultForTest((step) => {
      if (step === "snapshot-sidecar" && (snapshotWrites += 1) === 2) {
        throw new Error("killed during the snapshot batch");
      }
    });
    await expect(
      updateSessionStore(storePath, () => undefined, { skipMaintenance: true }),
    ).rejects.toThrow("killed during the snapshot batch");
    setSessionStoreWriteFaultForTest(null);
    // No store file was written: still the single file.
    expect(fs.existsSync(resolveColdStorePath(storePath))).toBe(false);
    // Same process, caches kept: nothing may have been recorded as written before it was.
    await updateSessionStore(storePath, () => undefined, { skipMaintenance: true });
    const snapshotDir = resolveSkillsSnapshotDir(storePath);
    for (const ref of snapshotRefsOnDisk()) {
      expect(fs.existsSync(path.join(snapshotDir, `${ref}.snapshot.json`))).toBe(true);
    }
    expect(snapshotReaders([]).wrapped).toEqual(expected);
  });
});
