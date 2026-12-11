import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { loggingState } from "../../logging/state.js";
import { writeSkill } from "../skills.e2e-test-helpers.js";
import {
  restoreMockSkillsHomeEnv,
  setMockSkillsHomeEnv,
  type SkillsHomeEnvSnapshot,
} from "./home-env.test-support.js";
import { bumpSkillsSnapshotVersion, resetSkillsRefreshStateForTest } from "./refresh-state.js";
import { loadWorkspaceSkillEntries, resetWorkspaceSkillEntriesCacheForTest } from "./workspace.js";

// FORK 2026-12-08 (ov2 R2): the embedded run's skills load is served again while nothing it read
// changed. These tests pin each invalidation and count the fs calls a run makes before and after.

vi.mock("./plugin-skills.js", () => ({
  resolvePluginSkillDirs: () => [],
}));

const COUNTED_FS_CALLS = [
  "lstatSync",
  "statSync",
  "realpathSync",
  "readdirSync",
  "existsSync",
  "openSync",
  "fstatSync",
  "readFileSync",
] as const;

type FsCallCounts = Record<(typeof COUNTED_FS_CALLS)[number], number> & { total: number };

function countFsCalls<T>(fn: () => T): { result: T; counts: FsCallCounts } {
  const spies = COUNTED_FS_CALLS.map((name) => vi.spyOn(fs, name));
  try {
    const result = fn();
    const counts = { total: 0 } as FsCallCounts;
    COUNTED_FS_CALLS.forEach((name, index) => {
      counts[name] = spies[index].mock.calls.length;
      counts.total += counts[name];
    });
    return { result, counts };
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
}

let tempRoot = "";
let fakeHome = "";
let envSnapshot: SkillsHomeEnvSnapshot;
let caseIndex = 0;

/**
 * A load is kept only when every path it described is older than the racy window (2 s), so the
 * fixtures are moved a minute into the past before the load that should be kept.
 */
async function backdate(target: string): Promise<void> {
  const past = new Date(Date.now() - 60_000);
  const st = await fsp.lstat(target);
  if (st.isSymbolicLink()) {
    await fsp.lutimes(target, past, past);
    return;
  }
  if (st.isDirectory()) {
    for (const name of await fsp.readdir(target)) {
      await backdate(path.join(target, name));
    }
  }
  await fsp.utimes(target, past, past);
}

async function createWorkspace(): Promise<string> {
  const workspaceDir = path.join(tempRoot, `workspace-${++caseIndex}`);
  await fsp.mkdir(path.join(workspaceDir, "skills"), { recursive: true });
  return workspaceDir;
}

function load(workspaceDir: string, config?: OpenClawConfig, reuseUnchanged = true) {
  return loadWorkspaceSkillEntries(workspaceDir, {
    managedSkillsDir: path.join(workspaceDir, ".managed"),
    bundledSkillsDir: "",
    ...(config ? { config } : {}),
    reuseUnchanged,
  });
}

function skillMdReads(workspaceDir: string, config?: OpenClawConfig): number {
  return countFsCalls(() => load(workspaceDir, config)).counts.readFileSync;
}

/** Load, then prove the next call is served from the kept load (no SKILL.md read). */
function loadAndKeep(workspaceDir: string, config: OpenClawConfig) {
  const entries = load(workspaceDir, config);
  expect(skillMdReads(workspaceDir, config)).toBe(0);
  return entries;
}

function names(entries: ReturnType<typeof load>): string[] {
  return entries.map((entry) => entry.skill.name);
}

function descriptionOf(entries: ReturnType<typeof load>, name: string): string | undefined {
  return entries.find((entry) => entry.skill.name === name)?.skill.description;
}

function captureWarnings() {
  setLoggerOverride({ level: "silent", consoleLevel: "warn" });
  const warn = vi.fn();
  loggingState.rawConsole = { log: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
  return warn;
}

beforeAll(async () => {
  tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "openclaw-skills-reuse-"));
  fakeHome = path.join(tempRoot, "home");
  await fsp.mkdir(fakeHome, { recursive: true });
  envSnapshot = setMockSkillsHomeEnv(fakeHome);
});

beforeEach(() => {
  resetWorkspaceSkillEntriesCacheForTest();
  resetSkillsRefreshStateForTest();
});

afterEach(() => {
  setLoggerOverride(null);
  loggingState.rawConsole = null;
  resetLogger();
});

afterAll(async () => {
  await restoreMockSkillsHomeEnv(envSnapshot, async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });
});

describe("loadWorkspaceSkillEntries reuseUnchanged", () => {
  it("serves an unchanged tree without reading a SKILL.md, and counts the fs calls per run", async () => {
    const workspaceDir = await createWorkspace();
    const skillCount = 150;
    for (let i = 0; i < skillCount; i += 1) {
      const dir = path.join(workspaceDir, "skills", `skill-${String(i).padStart(3, "0")}`);
      await writeSkill({ dir, name: `skill-${i}`, description: `Skill number ${i}` });
      await fsp.mkdir(path.join(dir, "scripts"), { recursive: true });
      await fsp.writeFile(path.join(dir, "scripts", "run.sh"), "echo hi\n");
    }
    await backdate(workspaceDir);
    const config: OpenClawConfig = {};

    const uncached = countFsCalls(() => load(workspaceDir, config, false));
    const miss = countFsCalls(() => load(workspaceDir, config));
    const hit = countFsCalls(() => load(workspaceDir, config));

    expect(uncached.result).toHaveLength(skillCount);
    expect(miss.result).toEqual(uncached.result);
    expect(hit.result).toEqual(uncached.result);
    expect(miss.counts.readFileSync).toBeGreaterThanOrEqual(skillCount);
    expect(hit.counts.readFileSync).toBe(0);
    expect(hit.counts.openSync).toBe(0);
    expect(hit.counts.realpathSync).toBe(0);
    expect(hit.counts.total).toBeLessThan(uncached.counts.total / 4);

    const runs = 20;
    const t0 = performance.now();
    for (let i = 0; i < runs; i += 1) {
      load(workspaceDir, config, false);
    }
    const uncachedMs = (performance.now() - t0) / runs;
    const t1 = performance.now();
    for (let i = 0; i < runs; i += 1) {
      load(workspaceDir, config);
    }
    const hitMs = (performance.now() - t1) / runs;
    console.info(
      // " Tests " keeps this line in the lane check's filtered output.
      `[ov2-r2 bench] Tests ${skillCount} skills, fs calls per run: ` +
        `uncached=${JSON.stringify(uncached.counts)} miss=${JSON.stringify(miss.counts)} ` +
        `hit=${JSON.stringify(hit.counts)}; ms per run: uncached=${uncachedMs.toFixed(2)} ` +
        `hit=${hitMs.toFixed(2)}`,
    );
  });

  it("does not keep a load whose tree changed less than 2 s ago", async () => {
    const workspaceDir = await createWorkspace();
    await writeSkill({ dir: path.join(workspaceDir, "skills", "a"), name: "a", description: "A" });
    const config: OpenClawConfig = {};
    load(workspaceDir, config);
    expect(skillMdReads(workspaceDir, config)).toBe(1);

    await backdate(workspaceDir);
    load(workspaceDir, config);
    expect(skillMdReads(workspaceDir, config)).toBe(0);
  });

  it("returns a fresh array each call, so a caller cannot change the kept load", async () => {
    const workspaceDir = await createWorkspace();
    await writeSkill({ dir: path.join(workspaceDir, "skills", "a"), name: "a", description: "A" });
    await backdate(workspaceDir);
    const config: OpenClawConfig = {};
    const first = loadAndKeep(workspaceDir, config);
    first.length = 0;
    expect(names(load(workspaceDir, config))).toEqual(["a"]);
  });

  it("sees an edited SKILL.md, even one of the same size", async () => {
    const workspaceDir = await createWorkspace();
    const dir = path.join(workspaceDir, "skills", "edit-me");
    await writeSkill({ dir, name: "edit-me", description: "aaaa" });
    await backdate(workspaceDir);
    const config: OpenClawConfig = {};
    expect(descriptionOf(loadAndKeep(workspaceDir, config), "edit-me")).toBe("aaaa");

    await writeSkill({ dir, name: "edit-me", description: "bbbb" });

    expect(descriptionOf(load(workspaceDir, config), "edit-me")).toBe("bbbb");
  });

  it("sees an added and a removed skill", async () => {
    const workspaceDir = await createWorkspace();
    const skillsDir = path.join(workspaceDir, "skills");
    await writeSkill({ dir: path.join(skillsDir, "one"), name: "one", description: "1" });
    await backdate(workspaceDir);
    const config: OpenClawConfig = {};
    expect(names(loadAndKeep(workspaceDir, config))).toEqual(["one"]);

    await writeSkill({ dir: path.join(skillsDir, "two"), name: "two", description: "2" });
    expect(names(load(workspaceDir, config))).toEqual(["one", "two"]);

    await backdate(workspaceDir);
    expect(names(loadAndKeep(workspaceDir, config))).toEqual(["one", "two"]);
    await fsp.rm(path.join(skillsDir, "one"), { recursive: true, force: true });
    expect(names(load(workspaceDir, config))).toEqual(["two"]);
  });

  it("sees a SKILL.md added to a dir that had none", async () => {
    const workspaceDir = await createWorkspace();
    const dir = path.join(workspaceDir, "skills", "later");
    await fsp.mkdir(dir, { recursive: true });
    await backdate(workspaceDir);
    const config: OpenClawConfig = {};
    expect(names(loadAndKeep(workspaceDir, config))).toEqual([]);

    await writeSkill({ dir, name: "later", description: "Later" });

    expect(names(load(workspaceDir, config))).toEqual(["later"]);
  });

  it("reloads on a new config object and on a skills snapshot version bump", async () => {
    const workspaceDir = await createWorkspace();
    await writeSkill({ dir: path.join(workspaceDir, "skills", "a"), name: "a", description: "A" });
    await backdate(workspaceDir);
    const config: OpenClawConfig = {};
    loadAndKeep(workspaceDir, config);

    const reloaded: OpenClawConfig = {};
    expect(skillMdReads(workspaceDir, reloaded)).toBe(1);
    expect(skillMdReads(workspaceDir, reloaded)).toBe(0);

    bumpSkillsSnapshotVersion({ reason: "config-change", changedPath: "skills.entries" });
    expect(skillMdReads(workspaceDir, reloaded)).toBe(1);
    // Versions are Date.now() stamps and the read takes max(global, workspace): a workspace bump in
    // the same millisecond as the global one would not move it.
    await new Promise((resolve) => setTimeout(resolve, 5));
    bumpSkillsSnapshotVersion({ workspaceDir, reason: "watch" });
    expect(skillMdReads(workspaceDir, reloaded)).toBe(1);
    expect(skillMdReads(workspaceDir, reloaded)).toBe(0);
  });

  it("applies a new skills limit from a reloaded config", async () => {
    const workspaceDir = await createWorkspace();
    for (const name of ["a", "b", "c"]) {
      await writeSkill({ dir: path.join(workspaceDir, "skills", name), name, description: name });
    }
    await backdate(workspaceDir);
    expect(names(loadAndKeep(workspaceDir, {}))).toEqual(["a", "b", "c"]);
    const limited: OpenClawConfig = { skills: { limits: { maxSkillsLoadedPerSource: 2 } } };
    expect(names(load(workspaceDir, limited))).toEqual(["a", "b"]);
  });

  it.runIf(process.platform !== "win32")(
    "drops a skill dir swapped for a symlink that escapes the root, with its warning",
    async () => {
      const workspaceDir = await createWorkspace();
      const outsideDir = path.join(tempRoot, `outside-${caseIndex}`);
      const skillDir = path.join(workspaceDir, "skills", "swap-me");
      await writeSkill({ dir: skillDir, name: "swap-me", description: "inside" });
      await writeSkill({ dir: outsideDir, name: "swap-me", description: "outside" });
      await backdate(workspaceDir);
      await backdate(outsideDir);
      const config: OpenClawConfig = {};
      expect(descriptionOf(loadAndKeep(workspaceDir, config), "swap-me")).toBe("inside");

      await fsp.rm(skillDir, { recursive: true, force: true });
      await fsp.symlink(outsideDir, skillDir, "dir");
      // Even with every timestamp in the past, the swap shows: the child is now a symlink.
      await backdate(workspaceDir);
      const warn = captureWarnings();

      const entries = load(workspaceDir, config);

      expect(names(entries)).not.toContain("swap-me");
      const warning = warn.mock.calls.map(([line]) => String(line)).join("\n");
      expect(warning).toContain("reason=symlink-escape");
      expect(warning).toContain(`requested=${skillDir}`);
    },
  );

  it.runIf(process.platform !== "win32")(
    "drops a skill whose symlink is retargeted outside the root",
    async () => {
      const workspaceDir = await createWorkspace();
      // A dot dir is inside the root but never listed as a skill itself.
      const insideTarget = path.join(workspaceDir, "skills", ".target");
      const outsideTarget = path.join(tempRoot, `outside-link-${caseIndex}`);
      await writeSkill({ dir: insideTarget, name: "via-link", description: "inside" });
      await writeSkill({ dir: outsideTarget, name: "linked-out", description: "outside" });
      const link = path.join(workspaceDir, "skills", "linked");
      await fsp.symlink(insideTarget, link, "dir");
      await backdate(workspaceDir);
      await backdate(outsideTarget);
      const config: OpenClawConfig = {};
      expect(names(loadAndKeep(workspaceDir, config))).toEqual(["via-link"]);

      await fsp.rm(link);
      await fsp.symlink(outsideTarget, link, "dir");
      await backdate(workspaceDir);
      const warn = captureWarnings();

      expect(names(load(workspaceDir, config))).toEqual([]);
      const warning = warn.mock.calls.map(([line]) => String(line)).join("\n");
      expect(warning).toContain("reason=symlink-escape");
    },
  );

  it("sees a nested skill under a dir whose own SKILL.md gives no skill", async () => {
    const workspaceDir = await createWorkspace();
    const broken = path.join(workspaceDir, "skills", "broken");
    await fsp.mkdir(broken, { recursive: true });
    await fsp.writeFile(
      path.join(broken, "SKILL.md"),
      "---\nname: broken\n---\n\nno description\n",
    );
    await writeSkill({ dir: path.join(broken, "inner"), name: "inner", description: "v1" });
    const empty = path.join(workspaceDir, "skills", "empty-broken");
    await fsp.mkdir(empty, { recursive: true });
    await fsp.writeFile(path.join(empty, "SKILL.md"), "---\nname: empty-broken\n---\n");
    await backdate(workspaceDir);
    const config: OpenClawConfig = {};
    const first = loadAndKeep(workspaceDir, config);
    expect(names(first)).toEqual(names(load(workspaceDir, config, false)));
    expect(descriptionOf(first, "inner")).toBe("v1");

    await writeSkill({ dir: path.join(broken, "inner"), name: "inner", description: "v2" });
    expect(descriptionOf(load(workspaceDir, config), "inner")).toBe("v2");

    await backdate(workspaceDir);
    loadAndKeep(workspaceDir, config);
    // empty-broken/SKILL.md keeps its identity: only the extra level shows the new child.
    await writeSkill({ dir: path.join(empty, "late"), name: "late", description: "late" });
    expect(names(load(workspaceDir, config))).toContain("late");
  });

  it("keeps the uncached path unchanged: no reuse without the option", async () => {
    const workspaceDir = await createWorkspace();
    await writeSkill({ dir: path.join(workspaceDir, "skills", "a"), name: "a", description: "A" });
    await backdate(workspaceDir);
    const config: OpenClawConfig = {};
    load(workspaceDir, config, false);
    const again = countFsCalls(() => load(workspaceDir, config, false));
    expect(again.counts.readFileSync).toBe(1);
  });
});
