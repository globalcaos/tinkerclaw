import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../../src/config/types.openclaw.js";
import { resolveGatewayStartupPluginIdsFromRegistry } from "../../../src/plugins/gateway-startup-plugin-ids.js";
import type { InstalledPluginIndex } from "../../../src/plugins/installed-plugin-index.js";
import type { PluginManifestRegistry } from "../../../src/plugins/manifest-registry.js";
import { loadPluginManifest, type PluginManifest } from "../../../src/plugins/manifest.js";

// FORK 2026-12-08 (bug-log `worker-mcp-never-armed`): the gateway serves plugin HTTP routes only
// from the registry it loads at startup, and runs gateway_start only for the plugins in it. With
// `activation.onProviders` alone the bridge was loaded later, on the first claude-code turn, into
// another registry: /tinker-bridge/mcp answered 404, and gateway_start (which arms the worker
// endpoint, adopts idle leftover workers and re-arms usage-limit wakes) mostly never reached it.

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, "..");
const PLUGIN_ID = "tinkerclaw-tinker-bridge";

function bridgeManifest(): PluginManifest {
  const loaded = loadPluginManifest(pluginDir, false);
  if (!loaded.ok) {
    throw new Error(`the bridge manifest did not load: ${String(loaded.error)}`);
  }
  return loaded.manifest;
}

/**
 * The startup set for the live shape: the plugin enabled in `plugins.entries`, and the persisted
 * plugin index still carrying `startup.sidecar: false` from before this manifest (it is refreshed
 * only by `openclaw plugins registry --refresh`). The manifest file is read fresh at every boot.
 */
function startupIds(manifest: PluginManifest): string[] {
  const rootDir = pluginDir;
  const manifestRegistry = {
    plugins: [
      {
        id: manifest.id,
        name: manifest.name,
        description: manifest.description,
        version: manifest.version,
        enabledByDefault: manifest.enabledByDefault === true ? true : undefined,
        kind: manifest.kind,
        channels: manifest.channels ?? [],
        providers: manifest.providers ?? [],
        cliBackends: manifest.cliBackends ?? [],
        syntheticAuthRefs: manifest.syntheticAuthRefs ?? [],
        nonSecretAuthMarkers: manifest.nonSecretAuthMarkers ?? [],
        skills: manifest.skills ?? [],
        origin: "bundled",
        rootDir,
        source: path.join(rootDir, "index.ts"),
        manifestPath: path.join(rootDir, "openclaw.plugin.json"),
        activation: manifest.activation,
        setup: manifest.setup,
        hooks: [],
        contracts: manifest.contracts,
      },
    ],
    diagnostics: [],
  } satisfies PluginManifestRegistry;
  const index: InstalledPluginIndex = {
    version: 1,
    hostContractVersion: "test",
    compatRegistryVersion: "test",
    migrationVersion: 1,
    policyHash: "test",
    generatedAtMs: 0,
    installRecords: {},
    plugins: [
      {
        pluginId: PLUGIN_ID,
        manifestPath: path.join(rootDir, "openclaw.plugin.json"),
        manifestHash: "test-stale",
        source: path.join(rootDir, "index.ts"),
        rootDir,
        origin: "bundled",
        enabled: true,
        enabledByDefault: true,
        startup: {
          sidecar: false,
          memory: false,
          deferConfiguredChannelFullLoadUntilAfterListen: false,
          agentHarnesses: [],
        },
        compat: [],
      },
    ],
    diagnostics: [],
  };
  const config = {
    plugins: { entries: { [PLUGIN_ID]: { enabled: true, config: {} } } },
  } as OpenClawConfig;
  return resolveGatewayStartupPluginIdsFromRegistry({
    config,
    env: {},
    index,
    manifestRegistry,
  });
}

describe("the bridge is in the gateway's startup plugin set", () => {
  it("declares activation.onStartup, keeping the provider hint", () => {
    const manifest = bridgeManifest();
    expect(manifest.id).toBe(PLUGIN_ID);
    expect(manifest.activation?.onStartup).toBe(true);
    expect(manifest.activation?.onProviders).toEqual(["claude-code"]);
  });

  it("is loaded at startup with the live config, even from a persisted index made before", () => {
    expect(startupIds(bridgeManifest())).toContain(PLUGIN_ID);
  });

  it("was not, with the provider hint alone (the bug)", () => {
    const manifest = bridgeManifest();
    const before = { ...manifest, activation: { onProviders: ["claude-code"] } };
    expect(startupIds(before)).not.toContain(PLUGIN_ID);
  });
});
