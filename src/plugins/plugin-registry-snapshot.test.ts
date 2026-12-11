import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPersistedInstalledPluginIndexReadCache,
  writePersistedInstalledPluginIndexSync,
} from "./installed-plugin-index-store.js";
import { loadInstalledPluginIndex, type InstalledPluginIndex } from "./installed-plugin-index.js";
import {
  clearPluginRegistrySnapshotCache,
  loadPluginRegistrySnapshotWithMetadata,
} from "./plugin-registry-snapshot.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "./test-helpers/fs-fixtures.js";

const tempDirs: string[] = [];

afterEach(() => {
  cleanupTrackedTempDirs(tempDirs);
});

function makeTempDir() {
  return makeTrackedTempDir("openclaw-plugin-registry-snapshot", tempDirs);
}

function createHermeticEnv(rootDir: string): NodeJS.ProcessEnv {
  return {
    OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(rootDir, "bundled"),
    OPENCLAW_DISABLE_PLUGIN_DISCOVERY_CACHE: "1",
    OPENCLAW_DISABLE_PLUGIN_MANIFEST_CACHE: "1",
    OPENCLAW_VERSION: "2026.4.26",
    VITEST: "true",
  };
}

function writeManifestlessClaudeBundle(rootDir: string) {
  fs.mkdirSync(path.join(rootDir, "skills"), { recursive: true });
  fs.writeFileSync(path.join(rootDir, "skills", "SKILL.md"), "# Workspace skill\n", "utf8");
}

function createManifestlessClaudeBundleIndex(params: {
  rootDir: string;
  env: NodeJS.ProcessEnv;
}): InstalledPluginIndex {
  return loadInstalledPluginIndex({
    config: {
      plugins: {
        load: { paths: [params.rootDir] },
      },
    },
    env: params.env,
  });
}

describe("loadPluginRegistrySnapshotWithMetadata", () => {
  it("keeps persisted manifestless Claude bundles on the fast path", () => {
    const tempRoot = makeTempDir();
    const rootDir = path.join(tempRoot, "workspace");
    const stateDir = path.join(tempRoot, "state");
    const env = createHermeticEnv(tempRoot);
    const config = {
      plugins: {
        load: { paths: [rootDir] },
      },
    };
    writeManifestlessClaudeBundle(rootDir);
    const index = createManifestlessClaudeBundleIndex({ rootDir, env });
    writePersistedInstalledPluginIndexSync(index, { stateDir });

    const result = loadPluginRegistrySnapshotWithMetadata({
      config,
      env,
      stateDir,
    });

    expect(result.source).toBe("persisted");
    expect(result.diagnostics).toEqual([]);
  });

  // 2026-10-23 (JarvisPi): the auth probes behind every tool build ask with preferPersisted: false, and each call
  // rebuilt the index from every manifest on the gateway's main thread.
  describe("callers that skip the persisted registry", () => {
    function setup() {
      const tempRoot = makeTempDir();
      const rootDir = path.join(tempRoot, "workspace");
      const stateDir = path.join(tempRoot, "state");
      const env = createHermeticEnv(tempRoot);
      const config = { plugins: { load: { paths: [rootDir] } } };
      writeManifestlessClaudeBundle(rootDir);
      return { rootDir, stateDir, env, config };
    }

    it("reuse the derived index instead of rebuilding it on every call", () => {
      const { stateDir, env, config } = setup();
      const first = loadPluginRegistrySnapshotWithMetadata({
        config,
        env,
        stateDir,
        preferPersisted: false,
      });
      const second = loadPluginRegistrySnapshotWithMetadata({
        config,
        env,
        stateDir,
        preferPersisted: false,
      });

      expect(first.source).toBe("derived");
      expect(second).toBe(first);
    });

    it("never receive a persisted-mode result", () => {
      const { rootDir, stateDir, env, config } = setup();
      writePersistedInstalledPluginIndexSync(
        createManifestlessClaudeBundleIndex({ rootDir, env }),
        { stateDir },
      );

      const persisted = loadPluginRegistrySnapshotWithMetadata({ config, env, stateDir });
      const fresh = loadPluginRegistrySnapshotWithMetadata({
        config,
        env,
        stateDir,
        preferPersisted: false,
      });

      expect(persisted.source).toBe("persisted");
      expect(fresh.source).toBe("derived");
    });

    it("still rebuild when they opt out with cache: false", () => {
      const { stateDir, env, config } = setup();
      const opts = { config, env, stateDir, preferPersisted: false, cache: false } as const;
      const first = loadPluginRegistrySnapshotWithMetadata(opts);
      const second = loadPluginRegistrySnapshotWithMetadata(opts);

      expect(second).not.toBe(first);
    });

    // FORK 2026-12-08 (turn-latency.md §14-R1): an install, uninstall or refresh in this process drops the
    // derived result at once instead of serving it for the rest of its minute.
    it("drop the derived index when this process writes a persisted index", () => {
      const { rootDir, stateDir, env, config } = setup();
      const opts = { config, env, stateDir, preferPersisted: false } as const;
      const first = loadPluginRegistrySnapshotWithMetadata(opts);
      expect(loadPluginRegistrySnapshotWithMetadata(opts)).toBe(first);

      writePersistedInstalledPluginIndexSync(
        createManifestlessClaudeBundleIndex({ rootDir, env }),
        { stateDir },
      );

      const next = loadPluginRegistrySnapshotWithMetadata(opts);
      expect(next).not.toBe(first);
      expect(next.source).toBe("derived");
    });
  });

  // FORK 2026-12-08 (turn-latency.md §14-R1, bug-log `plugin-registry-key-stat-storm`).
  describe("persisted registry on the hot path", () => {
    afterEach(() => {
      vi.restoreAllMocks();
      clearPluginRegistrySnapshotCache();
      clearPersistedInstalledPluginIndexReadCache();
    });

    function setup() {
      const tempRoot = makeTempDir();
      const rootDir = path.join(tempRoot, "workspace");
      const stateDir = path.join(tempRoot, "state");
      const env = createHermeticEnv(tempRoot);
      const config = { plugins: { load: { paths: [rootDir] } } };
      writeManifestlessClaudeBundle(rootDir);
      writePersistedInstalledPluginIndexSync(
        createManifestlessClaudeBundleIndex({ rootDir, env }),
        { stateDir },
      );
      // installs.json was just written; a file younger than 2 s is never memoized, so hold the clock past that.
      const t0 = Date.now() + 10_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
      const load = () => loadPluginRegistrySnapshotWithMetadata({ config, env, stateDir });
      return { rootDir, stateDir, env, t0, clock, load };
    }

    it("hands out the same persisted snapshot while installs.json is unchanged", () => {
      const { load } = setup();
      const first = load();
      const second = load();

      expect(first.source).toBe("persisted");
      expect(second.snapshot).toBe(first.snapshot);
    });

    it("checks the plugin files once per window, and notices files deleted by hand after it", () => {
      const { rootDir, t0, clock, load } = setup();
      const existsSync = vi.spyOn(fs, "existsSync");
      expect(load().source).toBe("persisted");
      const checksAfterFirst = existsSync.mock.calls.filter((call) =>
        String(call[0]).startsWith(rootDir),
      ).length;
      expect(checksAfterFirst).toBeGreaterThan(0);

      fs.rmSync(rootDir, { recursive: true, force: true });
      clock.mockReturnValue(t0 + 4_999);
      expect(load().source).toBe("persisted");
      expect(
        existsSync.mock.calls.filter((call) => String(call[0]).startsWith(rootDir)).length,
      ).toBe(checksAfterFirst);

      clock.mockReturnValue(t0 + 5_001);
      const after = load();
      expect(after.source).toBe("derived");
      expect(after.diagnostics.map((d) => d.code)).toContain("persisted-registry-stale-source");
    });

    it("sees a rewritten installs.json on the next call", () => {
      const { rootDir, stateDir, env, load } = setup();
      const first = load();

      writePersistedInstalledPluginIndexSync(
        createManifestlessClaudeBundleIndex({ rootDir, env }),
        { stateDir },
      );
      const second = load();

      expect(second.source).toBe("persisted");
      expect(second.snapshot).not.toBe(first.snapshot);
    });
  });
});
