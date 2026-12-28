import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  maxOutputTokensFor,
  pluginDirsForCwd,
  resolveDefaultCwd,
  trimmedPluginEnv,
  withSettingsEnv,
} from "./defaults.js";

describe("resolveDefaultCwd", () => {
  const home = "/home/u";
  const legacy = path.join(home, ".openclaw", "jarvis-workspace");

  it("keeps ~/.openclaw/jarvis-workspace when that directory exists", () => {
    expect(resolveDefaultCwd({}, home, (p) => p === legacy)).toBe(legacy);
  });

  it("falls back to OpenClaw's default agent workspace on a fresh install", () => {
    // A clone has no jarvis-workspace; spawning into it failed every turn as `spawn systemd-run ENOENT`.
    expect(resolveDefaultCwd({}, home, () => false)).toBe(
      path.join(home, ".openclaw", "workspace"),
    );
  });

  it("follows OPENCLAW_PROFILE like the core workspace resolver", () => {
    expect(resolveDefaultCwd({ OPENCLAW_PROFILE: "work" }, home, () => false)).toBe(
      path.join(home, ".openclaw", "workspace-work"),
    );
    expect(resolveDefaultCwd({ OPENCLAW_PROFILE: "Default" }, home, () => false)).toBe(
      path.join(home, ".openclaw", "workspace"),
    );
  });
});

describe("maxOutputTokensFor", () => {
  it("knows a model with a context suffix, and an alias with one", () => {
    expect(maxOutputTokensFor("claude-sonnet-4-6[1m]")).toBe(
      maxOutputTokensFor("claude-sonnet-4-6"),
    );
    // 128K since 2026-12-17 (defaults-output-cap.test.ts): Sonnet 4.6 documents that output ceiling.
    expect(maxOutputTokensFor("claude-sonnet-4-6[1m]")).toBe(128_000);
    expect(maxOutputTokensFor("haiku[1m]")).toBe(maxOutputTokensFor("haiku"));
  });

  it("CONTROL: an unknown or missing model gets the safe 32,000", () => {
    expect(maxOutputTokensFor("claude-of-tomorrow[1m]")).toBe(32_000);
    expect(maxOutputTokensFor(undefined)).toBe(32_000);
  });
});

describe("pluginDirsForCwd", () => {
  const plugin = "/home/u/.openclaw/jarvis-plugins/jarvis-skills";
  const skills = "/home/u/.openclaw/workspace/skills";
  const links: Record<string, string> = {
    "/home/u/.openclaw/jarvis-workspace/.claude/skills": skills,
    [`${plugin}/skills`]: skills,
    "/home/u/.openclaw/other/.claude/skills": "/home/u/elsewhere/skills",
  };
  const real = (p: string) => links[p] ?? null;

  it("drops the wrapper when the cwd already lists the same skills folder", () => {
    // Before 2026-12-19 every workspace skill was listed twice and most descriptions were dropped.
    expect(
      pluginDirsForCwd([plugin, "/x/other"], "/home/u/.openclaw/jarvis-workspace", real),
    ).toEqual(["/x/other"]);
  });

  it("keeps the wrapper in a cwd without .claude/skills, so that worker still sees its skills", () => {
    expect(pluginDirsForCwd([plugin], "/tmp/repo", real)).toEqual([plugin]);
  });

  it("never drops a plugin that is not the jarvis-skills wrapper, even on the same folder", () => {
    const other = "/opt/plugins/hooks-and-skills";
    const l2 = { ...links, [`${other}/skills`]: skills };
    expect(
      pluginDirsForCwd([other], "/home/u/.openclaw/jarvis-workspace", (p) => l2[p] ?? null),
    ).toEqual([other]);
  });

  it("keeps the wrapper when the cwd lists a different skills folder, and drops blanks", () => {
    expect(pluginDirsForCwd([plugin, " "], "/home/u/.openclaw/other", real)).toEqual([plugin]);
  });
});

describe("trimmedPluginEnv + withSettingsEnv", () => {
  const plugin = "/home/u/.openclaw/jarvis-plugins/jarvis-skills";
  const links: Record<string, string> = {
    "/home/u/.openclaw/jarvis-workspace/.claude/skills": "/s",
    [`${plugin}/skills`]: "/s",
  };
  const real = (p: string) => links[p] ?? null;
  const ws = "/home/u/.openclaw/jarvis-workspace";

  it("removes the wrapper from the settings env in the worker cwd, nothing elsewhere", () => {
    expect(trimmedPluginEnv(plugin, ws, real)).toBe("");
    expect(trimmedPluginEnv(`${plugin}:/x/other`, ws, real)).toBe("/x/other");
    expect(trimmedPluginEnv(plugin, "/tmp/repo", real)).toBeNull();
    expect(trimmedPluginEnv(undefined, ws, real)).toBeNull();
    expect(trimmedPluginEnv(42, ws, real)).toBeNull();
  });

  it("folds the patch into the ONE guard settings document, keeping its hooks", () => {
    // Claude Code keeps only the last --settings; a second flag would drop the guard hooks.
    const out = withSettingsEnv(
      ["-p", "--settings", "/g.json"],
      "",
      () => '{"hooks":{"PreToolUse":[1]}}',
    );
    expect(out.filter((a) => a === "--settings")).toHaveLength(1);
    expect(JSON.parse(out[2])).toEqual({
      hooks: { PreToolUse: [1] },
      env: { CLAUDE_CODE_PLUGIN_DIRS: "" },
    });
  });

  it("leaves the guard alone when its file cannot be read, and adds a doc when there is no guard", () => {
    const boom = () => {
      throw new Error("gone");
    };
    expect(withSettingsEnv(["--settings", "/g.json"], "", boom)).toEqual(["--settings", "/g.json"]);
    expect(withSettingsEnv(["-p"], null, boom)).toEqual(["-p"]);
    expect(JSON.parse(withSettingsEnv([], "", boom)[1])).toEqual({
      env: { CLAUDE_CODE_PLUGIN_DIRS: "" },
    });
  });
});
