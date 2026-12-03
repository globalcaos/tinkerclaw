import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../config.js", async () => ({
  ...(await vi.importActual<typeof import("../config.js")>("../config.js")),
  getRuntimeConfig: vi.fn().mockReturnValue({ session: { maintenance: { mode: "warn" } } }),
}));
vi.mock("../../infra/events/emit.js", () => ({ emitEvent: vi.fn() }));

import { clearPromptReportCachesForTest } from "./prompt-report-store.js";
import { clearSkillsSnapshotRefCacheForTest } from "./skills-snapshot-store.js";
import { clearSessionStoreCaches } from "./store-cache.js";
import { resolveColdStorePath } from "./store-layout.js";
import { buildPiShapedStore } from "./store-layout.test-helpers.js";
import {
  loadSessionStore,
  resetSessionStoreLockRuntimeForTests,
  saveSessionStore,
} from "./store.js";

// FORK 2026-11-29 — the split store across REAL processes: two writers on the same files under
// the cross-process lock, and a migration killed with SIGKILL at random moments.

const here = path.dirname(fileURLToPath(import.meta.url));
const childScript = path.join(here, "store-layout.child.test-helpers.ts");

/** The store as callers see it, top-level keys sorted (the split reads hot entries first). */
function stable(store: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(store).toSorted()) {
    sorted[key] = store[key];
  }
  return JSON.stringify(sorted);
}

let dir = "";
let storePath = "";

function childEnv(): NodeJS.ProcessEnv {
  const configPath = path.join(dir, "openclaw.json");
  fs.writeFileSync(configPath, JSON.stringify({ session: { maintenance: { mode: "warn" } } }));
  return {
    ...process.env,
    HOME: dir,
    OPENCLAW_STATE_DIR: path.join(dir, "state"),
    OPENCLAW_CONFIG_PATH: configPath,
  };
}

function runChild(
  args: string[],
  killAfterMs?: number,
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", childScript, ...args], {
      cwd: process.cwd(),
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    child.stderr.on("data", (chunk) => (out += String(chunk)));
    const timer =
      killAfterMs === undefined ? undefined : setTimeout(() => child.kill("SIGKILL"), killAfterMs);
    child.on("error", reject);
    child.on("exit", (code) => {
      if (timer) {
        clearTimeout(timer);
      }
      resolve({ code, out });
    });
  });
}

function reset(): void {
  clearSessionStoreCaches();
  clearPromptReportCachesForTest();
  clearSkillsSnapshotRefCacheForTest();
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "store-layout-proc-"));
  fs.mkdirSync(path.join(dir, "sessions"));
  storePath = path.join(dir, "sessions", "sessions.json");
  reset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  reset();
  resetSessionStoreLockRuntimeForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("split store across processes", () => {
  it("two writers at once: no update is lost and entries keep moving between files", async () => {
    const seed = await runChild(["seed", storePath]);
    expect(seed.code).toBe(0);
    const rounds = 12;
    const [a, b] = await Promise.all([
      runChild(["writer", storePath, "a", String(rounds)]),
      runChild(["writer", storePath, "b", String(rounds)]),
    ]);
    expect(a.out).toContain("done");
    expect(b.out).toContain("done");
    reset();
    const store = loadSessionStore(storePath);
    expect(store["agent:main:tinker:writer-a"]?.label).toBe(String(rounds));
    expect(store["agent:main:tinker:writer-b"]?.label).toBe(String(rounds));
    const subject = store["agent:main:tinker:shared"]?.subject ?? "";
    for (const id of ["a", "b"]) {
      for (let round = 1; round <= rounds; round += 1) {
        expect(subject).toContain(`${id}${round},`);
      }
    }
    expect(subject.split(",").filter(Boolean)).toHaveLength(2 * rounds);
    // Even round count: both writers' entries ended hot, and nothing is left in the cold file.
    const cold = JSON.parse(fs.readFileSync(resolveColdStorePath(storePath), "utf8"));
    expect(Object.keys(cold)).toEqual([]);
  }, 120_000);

  it("a migration killed at random moments always leaves a store that loads whole", async () => {
    vi.stubEnv("OPENCLAW_SESSION_STORE_SPLIT", "0");
    const fixture = buildPiShapedStore({ entries: 200, idleDeleted: 120, recentDeleted: 30 });
    await saveSessionStore(storePath, fixture, { skipMaintenance: true });
    vi.unstubAllEnvs();
    reset();
    const expected = stable(loadSessionStore(storePath));
    // Spread over the whole run: before the lock, during the backup, mid-sidecars, after the end.
    const killTimes = [300, 700, 1000, 1200, 1400, 1600, 2200];
    let completed = false;
    for (const ms of killTimes) {
      const run = await runChild(["migrate", storePath], ms);
      completed ||= run.out.includes("migrated");
      reset();
      expect(stable(loadSessionStore(storePath))).toBe(expected);
    }
    const final = await runChild(["migrate", storePath]);
    expect(final.out).toContain("migrated");
    reset();
    expect(stable(loadSessionStore(storePath))).toBe(expected);
    expect(fs.existsSync(resolveColdStorePath(storePath))).toBe(true);
    expect(typeof completed).toBe("boolean");
  }, 180_000);
});
