import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";

// FORK 2026-11-29 (perf/preflight): the kept skill command list against a fresh build, before and
// after its inputs change. The builder is the real one, counted.
const counted = vi.hoisted(() => ({ builds: 0 }));
vi.mock("../agents/skills.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/skills.js")>();
  return {
    ...actual,
    buildWorkspaceSkillCommandSpecs: (
      ...args: Parameters<typeof actual.buildWorkspaceSkillCommandSpecs>
    ) => {
      counted.builds += 1;
      return actual.buildWorkspaceSkillCommandSpecs(...args);
    },
  };
});

const { listSkillCommandsForWorkspace, resetSkillCommandsMemoForTest } =
  await import("./skill-commands.js");
const { buildWorkspaceSkillCommandSpecs } = await import("../agents/skills.js");
const { ensureSkillsWatcher, resetSkillsRefreshForTest } =
  await import("../agents/skills/refresh.js");
const { bumpSkillsSnapshotVersion, getSkillsSnapshotVersion } =
  await import("../agents/skills/refresh-state.js");
const { listReservedChatSlashCommandNames } = await import("./skill-commands-base.js");

const tempDirs: string[] = [];

async function writeSkill(workspace: string, name: string, description: string): Promise<void> {
  const dir = path.join(workspace, "skills", name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
    "utf-8",
  );
}

/** A fresh build, not counted. */
function fresh(workspaceDir: string, cfg: OpenClawConfig) {
  const builds = counted.builds;
  try {
    return buildWorkspaceSkillCommandSpecs(workspaceDir, {
      config: cfg,
      eligibility: { remote: undefined },
      reservedNames: listReservedChatSlashCommandNames(),
    });
  } finally {
    counted.builds = builds;
  }
}

afterEach(async () => {
  resetSkillCommandsMemoForTest();
  await resetSkillsRefreshForTest();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("listSkillCommandsForWorkspace keeps its list between messages", () => {
  it("rebuilds every time while no skills watcher runs for the workspace", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-commands-memo-"));
    tempDirs.push(workspaceDir);
    await writeSkill(workspaceDir, "alpha-skill", "Alpha");
    const cfg = {} as OpenClawConfig;
    counted.builds = 0;
    const first = listSkillCommandsForWorkspace({ workspaceDir, cfg });
    const second = listSkillCommandsForWorkspace({ workspaceDir, cfg });
    expect(counted.builds).toBe(2);
    expect(second).toEqual(first);
    expect(first.map((command) => command.skillName)).toContain("alpha-skill");
  });

  it("serves the kept list while nothing changed, and rebuilds when the version, config or filter moves", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-commands-memo-"));
    tempDirs.push(workspaceDir);
    await writeSkill(workspaceDir, "alpha-skill", "Alpha");
    const cfg = { skills: { load: { watchDebounceMs: 0 } } } as OpenClawConfig;
    ensureSkillsWatcher({ workspaceDir, config: cfg });

    counted.builds = 0;
    const first = listSkillCommandsForWorkspace({ workspaceDir, cfg });
    const second = listSkillCommandsForWorkspace({ workspaceDir, cfg });
    expect(counted.builds).toBe(1);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(first).toEqual(fresh(workspaceDir, cfg));

    // A new skill on disk, announced by a version bump: rebuilt, and equal to a fresh build again.
    await writeSkill(workspaceDir, "beta-skill", "Beta");
    bumpSkillsSnapshotVersion({ workspaceDir, reason: "manual" });
    const afterBump = listSkillCommandsForWorkspace({ workspaceDir, cfg });
    expect(counted.builds).toBe(2);
    expect(afterBump.map((command) => command.skillName)).toContain("beta-skill");
    expect(afterBump).toEqual(fresh(workspaceDir, cfg));

    // A reloaded config (a new object) and a different skill filter each rebuild.
    const reloaded = { ...cfg } as OpenClawConfig;
    listSkillCommandsForWorkspace({ workspaceDir, cfg: reloaded });
    expect(counted.builds).toBe(3);
    const filtered = listSkillCommandsForWorkspace({
      workspaceDir,
      cfg: reloaded,
      skillFilter: ["alpha-skill"],
    });
    expect(counted.builds).toBe(4);
    expect(filtered.map((command) => command.skillName)).toEqual(["alpha-skill"]);
  });

  it("sees a SKILL.md edit through the real watcher", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-commands-memo-"));
    tempDirs.push(workspaceDir);
    await writeSkill(workspaceDir, "alpha-skill", "Alpha");
    const cfg = { skills: { load: { watchDebounceMs: 0 } } } as OpenClawConfig;
    ensureSkillsWatcher({ workspaceDir, config: cfg });
    // chokidar needs its initial scan before it reports changes.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const before = listSkillCommandsForWorkspace({ workspaceDir, cfg });
    expect(before.map((command) => command.skillName)).not.toContain("gamma-skill");

    const versionBefore = getSkillsSnapshotVersion(workspaceDir);
    await writeSkill(workspaceDir, "gamma-skill", "Gamma");
    await vi.waitFor(
      () => expect(getSkillsSnapshotVersion(workspaceDir)).toBeGreaterThan(versionBefore),
      {
        timeout: 10_000,
        interval: 50,
      },
    );
    const after = listSkillCommandsForWorkspace({ workspaceDir, cfg });
    expect(after.map((command) => command.skillName)).toContain("gamma-skill");
    expect(after).toEqual(fresh(workspaceDir, cfg));
  });
});
