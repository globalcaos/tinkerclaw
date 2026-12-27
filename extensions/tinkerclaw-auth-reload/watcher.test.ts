import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clearSnapshots = vi.fn();
let home = "";
let reloadedConfig: OpenClawConfig | null = null;

vi.mock("openclaw/plugin-sdk/agent-runtime", () => ({
  clearRuntimeAuthProfileStoreSnapshots: () => clearSnapshots(),
  listAgentIds: (config: OpenClawConfig) => (config.agents?.list ?? []).map((agent) => agent.id),
  resolveAgentDir: (_config: OpenClawConfig, id: string) => path.join(home, id),
}));
vi.mock("openclaw/plugin-sdk/fork-auth-admin", () => ({
  resolveAuthStorePath: (agentDir = path.join(home, "main")) =>
    path.join(agentDir, "auth-profiles.json"),
}));
vi.mock("openclaw/plugin-sdk/runtime-config-snapshot", () => ({
  getRuntimeConfigSnapshot: () => reloadedConfig,
}));

const { setBroadcast, startAuthProfileWatcher, stopAuthProfileWatcher } =
  await import("./watcher.js");

const agents = (...ids: string[]): OpenClawConfig => ({
  agents: { list: ids.map((id) => ({ id })) },
});

/** What saveJsonFile does: the folder if it is missing, a temporary file, a rename over the old one. */
function login(file: string, access: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ access }));
  fs.renameSync(tmp, file);
}

describe("auth profile watcher", () => {
  let store = "";
  /** How often the logins in memory were dropped since the last question, once the next check is through. */
  const drops = (): number => {
    vi.advanceTimersByTime(2000);
    const times = clearSnapshots.mock.calls.length;
    clearSnapshots.mockClear();
    return times;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    home = fs.mkdtempSync(path.join(os.tmpdir(), "auth-reload-watcher-"));
    store = path.join(home, "main", "auth-profiles.json");
    reloadedConfig = null;
    clearSnapshots.mockClear();
  });

  afterEach(() => {
    stopAuthProfileWatcher();
    vi.useRealTimers();
    fs.rmSync(home, { recursive: true, force: true });
  });

  // The gateway builds the plugin registry several times per boot, so
  // register() — and with it startAuthProfileWatcher() — runs repeatedly.
  it("keeps invalidating across atomic rewrites after repeated starts, once for each", () => {
    login(store, "old");
    for (let i = 0; i < 5; i++) {
      startAuthProfileWatcher(agents("main"));
    }
    expect(drops()).toBe(0);
    for (const access of ["second", "third", "fourth"]) {
      login(store, access);
      expect(drops()).toBe(1);
      expect(drops()).toBe(0);
    }
  });

  it("tells the pages of a new text, and not that the gateway wrote the same one again after a run", () => {
    const broadcast = vi.fn();
    const event = ["auth.profiles.updated", { source: "file-watcher", clearAll: true }];
    login(store, "old");
    setBroadcast(broadcast);
    startAuthProfileWatcher(agents("main"));
    for (const access of ["old", "new", "new", "new"]) {
      login(store, access);
      expect(drops()).toBe(1);
    }
    expect(broadcast.mock.calls).toEqual([event]);
    login(store, "newer");
    drops();
    expect(broadcast.mock.calls).toEqual([event, event]);
  });

  it("ignores sibling files in the auth directory", () => {
    login(store, "old");
    startAuthProfileWatcher(agents("main"));
    login(path.join(home, "main", "auth-state.json"), "usage");
    expect(drops()).toBe(0);
  });

  it("invalidates once when the store is deleted", () => {
    login(store, "old");
    startAuthProfileWatcher(agents("main"));
    fs.rmSync(store);
    expect(drops()).toBe(1);
    expect(drops()).toBe(0);
  });

  it("sees the first login of a new install, whose folder is not there at the start", () => {
    startAuthProfileWatcher(agents("main"));
    expect(drops()).toBe(0);
    login(store, "first");
    expect(drops()).toBe(1);
    login(store, "renewed");
    expect(drops()).toBe(1);
  });

  it("goes on after the folder was moved away and made again", () => {
    login(store, "old");
    startAuthProfileWatcher(agents("main"));
    fs.renameSync(path.dirname(store), path.join(home, "backup"));
    expect(drops()).toBe(1);
    login(store, "restored");
    expect(drops()).toBe(1);
    login(store, "renewed");
    expect(drops()).toBe(1);
  });

  it("goes on after the target of a linked store was deleted and made again", () => {
    const target = path.join(home, "vault", "login.json");
    login(target, "old");
    fs.mkdirSync(path.dirname(store));
    fs.symlinkSync(target, store);
    startAuthProfileWatcher(agents("main"));
    fs.rmSync(target);
    expect(drops()).toBe(1);
    login(target, "second");
    expect(drops()).toBe(1);
    login(target, "third");
    expect(drops()).toBe(1);
  });

  it("sees a new login of every agent, also of one that a config reload added", () => {
    const research = path.join(home, "research", "auth-profiles.json");
    const writer = path.join(home, "writer", "auth-profiles.json");
    login(research, "old");
    login(writer, "old");
    startAuthProfileWatcher(agents("main", "research"));
    login(research, "renewed");
    expect(drops()).toBe(1);

    reloadedConfig = agents("main", "research", "writer");
    expect(drops()).toBe(0);
    login(writer, "renewed");
    expect(drops()).toBe(1);
  });

  it("waits for a program that writes the store in several steps", () => {
    login(store, "old");
    startAuthProfileWatcher(agents("main"));
    fs.writeFileSync(store, '{"acc');
    vi.advanceTimersByTime(1100);
    expect(clearSnapshots).not.toHaveBeenCalled();
    fs.appendFileSync(store, 'ess":"new"}');
    expect(drops()).toBeGreaterThan(0);
  });
});
