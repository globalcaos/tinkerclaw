// Lookup cost of the hot plugin-registry path (turn-latency.md §14-R1, bug-log `plugin-registry-key-stat-storm`).
// One lookup = what the auth-profile overlay, provider discovery and plugin auto-enable do on the gateway's main
// thread: load the registry snapshot (persisted index), then the manifest registry for it. The counts below are
// exact for a fixture of PLUGIN_COUNT plugins, each with a manifest, a package.json and a source file.
// "before": the persisted-index read memo is cleared before each lookup, so every lookup parses a new index object
// and every per-index memo misses; that is the per-call work the code did before 2026-12-08 (read and parse the
// index, stat each manifest and package.json, existsSync each plugin's files, hash the whole index).
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const counters = vi.hoisted(() => ({ indexReads: 0, hashCalls: 0, hashedBytes: 0 }));

vi.mock("../infra/json-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/json-files.js")>();
  return {
    ...actual,
    readJsonFileSync: (filePath: string) => {
      if (filePath.endsWith("installs.json")) {
        counters.indexReads += 1;
      }
      return actual.readJsonFileSync(filePath);
    },
  };
});

vi.mock("./installed-plugin-index-hash.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./installed-plugin-index-hash.js")>();
  return {
    ...actual,
    hashJson: (value: unknown) => {
      const json = JSON.stringify(value);
      counters.hashCalls += 1;
      counters.hashedBytes += json.length;
      return actual.hashString(json);
    },
  };
});

import { resolveInstalledPluginIndexPolicyHash } from "./installed-plugin-index-policy.js";
import {
  clearPersistedInstalledPluginIndexReadCache,
  writePersistedInstalledPluginIndexSync,
} from "./installed-plugin-index-store.js";
import type { InstalledPluginIndex, InstalledPluginIndexRecord } from "./installed-plugin-index.js";
import {
  clearInstalledManifestRegistryCache,
  loadPluginManifestRegistryForInstalledIndex,
} from "./manifest-registry-installed.js";
import {
  clearPluginRegistrySnapshotCache,
  loadPluginRegistrySnapshotWithMetadata,
} from "./plugin-registry-snapshot.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "./test-helpers/fs-fixtures.js";

const PLUGIN_COUNT = 20;
const LOOKUPS = 1_000;
const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  clearInstalledManifestRegistryCache();
  clearPluginRegistrySnapshotCache();
  clearPersistedInstalledPluginIndexReadCache();
  cleanupTrackedTempDirs(tempDirs);
});

function setupFixture() {
  const tempRoot = makeTrackedTempDir("openclaw-registry-lookup-cost", tempDirs);
  const stateDir = path.join(tempRoot, "state");
  const pluginsRoot = path.join(tempRoot, "plugins");
  fs.mkdirSync(path.join(tempRoot, "bundled"), { recursive: true });
  const config = {};
  const env: NodeJS.ProcessEnv = {
    OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(tempRoot, "bundled"),
    OPENCLAW_VERSION: "2026.4.25",
    VITEST: "true",
  };
  const plugins: InstalledPluginIndexRecord[] = [];
  for (let i = 0; i < PLUGIN_COUNT; i += 1) {
    const pluginId = `bench-${i}`;
    const rootDir = path.join(pluginsRoot, pluginId);
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, "index.ts"), "export {};\n", "utf8");
    fs.writeFileSync(
      path.join(rootDir, "openclaw.plugin.json"),
      JSON.stringify({
        id: pluginId,
        configSchema: { type: "object" },
        providers: [pluginId],
        modelSupport: { modelPrefixes: [`${pluginId}-`] },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(rootDir, "package.json"),
      JSON.stringify({ name: `@bench/${pluginId}`, version: "1.0.0" }),
      "utf8",
    );
    plugins.push({
      pluginId,
      manifestPath: path.join(rootDir, "openclaw.plugin.json"),
      manifestHash: `manifest-${i}`,
      source: path.join(rootDir, "index.ts"),
      packageJson: { path: "package.json", hash: `package-${i}` },
      rootDir,
      origin: "global",
      enabled: true,
      startup: {
        sidecar: false,
        memory: false,
        deferConfiguredChannelFullLoadUntilAfterListen: false,
        agentHarnesses: [],
      },
      compat: [],
    });
  }
  const index: InstalledPluginIndex = {
    version: 1,
    hostContractVersion: "2026.4.25",
    compatRegistryVersion: "compat-v1",
    migrationVersion: 1,
    policyHash: resolveInstalledPluginIndexPolicyHash(config),
    generatedAtMs: 1777118400000,
    installRecords: {},
    plugins,
    diagnostics: [],
  };
  writePersistedInstalledPluginIndexSync(index, { stateDir });
  return { tempRoot, stateDir, pluginsRoot, config, env };
}

function lookup(fixture: ReturnType<typeof setupFixture>) {
  const { snapshot, source } = loadPluginRegistrySnapshotWithMetadata({
    config: fixture.config,
    env: fixture.env,
    stateDir: fixture.stateDir,
  });
  const registry = loadPluginManifestRegistryForInstalledIndex({
    index: snapshot,
    config: fixture.config,
    env: fixture.env,
  });
  return { source, registry };
}

function measure(fixture: ReturnType<typeof setupFixture>, beforeEachLookup: () => void) {
  const statSync = vi.spyOn(fs, "statSync");
  const existsSync = vi.spyOn(fs, "existsSync");
  counters.indexReads = 0;
  counters.hashCalls = 0;
  counters.hashedBytes = 0;
  for (let i = 0; i < LOOKUPS; i += 1) {
    beforeEachLookup();
    const { source, registry } = lookup(fixture);
    expect(source).toBe("persisted");
    expect(registry.plugins).toHaveLength(PLUGIN_COUNT);
  }
  const under = (root: string, calls: unknown[][]) =>
    calls.filter((call) => String(call[0]).startsWith(root)).length;
  const result = {
    indexReads: counters.indexReads,
    indexStats: statSync.mock.calls.filter((call) => String(call[0]).endsWith("installs.json"))
      .length,
    pluginFileStats: under(fixture.pluginsRoot, statSync.mock.calls),
    pluginFileExists: under(fixture.pluginsRoot, existsSync.mock.calls),
    hashCalls: counters.hashCalls,
    hashedBytes: counters.hashedBytes,
  };
  statSync.mockRestore();
  existsSync.mockRestore();
  return result;
}

describe(`plugin registry lookup cost per ${LOOKUPS} lookups (${PLUGIN_COUNT} plugins)`, () => {
  it("stats, reads and hashes the index once instead of on every lookup", () => {
    const fixture = setupFixture();
    // The index was just written: hold the clock 10 s ahead so the read memo treats the file as settled, and so no
    // recheck window expires inside the loop (the counts are then exact).
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    lookup(fixture); // warm the manifest registry cache, as a running gateway has it

    const before = measure(fixture, () => clearPersistedInstalledPluginIndexReadCache());
    const after = measure(fixture, () => {});

    // before: every lookup reads and parses installs.json, stats each manifest and package.json, checks each
    // plugin's root, manifest and source exist, and hashes a key that serializes the whole index.
    expect(before.indexReads).toBe(LOOKUPS);
    expect(before.pluginFileStats).toBe(LOOKUPS * PLUGIN_COUNT * 2);
    expect(before.pluginFileExists).toBe(LOOKUPS * PLUGIN_COUNT * 3);
    expect(before.indexStats).toBe(LOOKUPS);
    // after: one stat of installs.json per lookup; no read, no plugin-file stat or existsSync; small hashes only.
    expect(after.indexReads).toBe(0);
    expect(after.pluginFileStats).toBe(0);
    expect(after.pluginFileExists).toBe(0);
    expect(after.indexStats).toBe(LOOKUPS);
    expect(after.hashCalls).toBeLessThan(before.hashCalls);
    // The index key alone serializes every plugin record; after, a lookup hashes only the policy and request parts.
    expect(before.hashedBytes / LOOKUPS).toBeGreaterThan(PLUGIN_COUNT * 300);
    expect(after.hashedBytes / LOOKUPS).toBeLessThan(2_000);
    expect(before.hashedBytes / after.hashedBytes).toBeGreaterThan(5);
  });
});
