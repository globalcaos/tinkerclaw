import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findBundledPluginMetadataById } from "../plugins/bundled-plugin-metadata.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import { asConfig, setupSecretsRuntimeSnapshotTestHooks } from "./runtime.test-support.ts";

// A bundled, default-enabled plugin that declares a nested secret input
// (`credentials.githubToken`) through `configContracts.secretInputs`. The plugin
// is NOT listed as enabled in config, so this also proves `bundledDefaultEnabled`
// keeps the ref active instead of skipping it as a disabled plugin.
const PLUGIN_ID = "tinkerclaw-pulse-panel";
const TOKEN_PATH = `plugins.entries.${PLUGIN_ID}.config.credentials.githubToken`;
const LOADABLE = new Map<string, PluginOrigin>([[PLUGIN_ID, "bundled"]]);

const { prepareSecretsRuntimeSnapshot } = setupSecretsRuntimeSnapshotTestHooks();

function pulseConfig(githubToken: unknown, secrets?: Record<string, unknown>) {
  return asConfig({
    ...(secrets ? { secrets } : {}),
    plugins: { entries: { [PLUGIN_ID]: { config: { credentials: { githubToken } } } } },
  });
}

function readToken(config: unknown): unknown {
  return (
    config as {
      plugins: { entries: Record<string, { config: { credentials: { githubToken: unknown } } }> };
    }
  ).plugins.entries[PLUGIN_ID].config.credentials.githubToken;
}

describe("plugin config secret inputs: pulse panel GitHub token", () => {
  it("declares credentials.githubToken as a default-enabled secret input", () => {
    expect(
      findBundledPluginMetadataById(PLUGIN_ID)?.manifest.configContracts?.secretInputs,
    ).toEqual({
      bundledDefaultEnabled: true,
      paths: [{ path: "credentials.githubToken", expected: "string" }],
    });
  });

  it("leaves a plaintext token as it is", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: pulseConfig("plain-test-token"),
      env: {},
      agentDirs: ["/tmp/openclaw-agent-main"],
      loadAuthStore: () => ({ version: 1, profiles: {} }),
      loadablePluginOrigins: LOADABLE,
    });
    expect(readToken(snapshot.config)).toBe("plain-test-token");
  });

  it("resolves an env ref into the runtime snapshot and keeps the ref in the source", async () => {
    const ref = { source: "env", provider: "default", id: "PULSE_TEST_GITHUB_TOKEN" };
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: pulseConfig(ref),
      env: { PULSE_TEST_GITHUB_TOKEN: "token-from-env" },
      agentDirs: ["/tmp/openclaw-agent-main"],
      loadAuthStore: () => ({ version: 1, profiles: {} }),
      loadablePluginOrigins: LOADABLE,
    });
    expect(readToken(snapshot.config)).toBe("token-from-env");
    expect(readToken(snapshot.sourceConfig)).toEqual(ref);
  });

  it("resolves a file ref through a json file provider", async () => {
    if (process.platform === "win32") {
      return;
    }
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-pulse-token-"));
    const secretsPath = path.join(root, "pulse-github.json");
    try {
      await fs.writeFile(secretsPath, JSON.stringify({ github: { token: "token-from-file" } }));
      await fs.chmod(secretsPath, 0o600);
      const snapshot = await prepareSecretsRuntimeSnapshot({
        config: pulseConfig(
          { source: "file", provider: "pulse", id: "/github/token" },
          { providers: { pulse: { source: "file", path: secretsPath, mode: "json" } } },
        ),
        env: {},
        agentDirs: ["/tmp/openclaw-agent-main"],
        loadAuthStore: () => ({ version: 1, profiles: {} }),
        loadablePluginOrigins: LOADABLE,
      });
      expect(readToken(snapshot.config)).toBe("token-from-file");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed on an unresolved ref, naming the path and not a value", async () => {
    const run = prepareSecretsRuntimeSnapshot({
      config: pulseConfig({ source: "env", provider: "default", id: "PULSE_TEST_MISSING_TOKEN" }),
      env: {},
      agentDirs: ["/tmp/openclaw-agent-main"],
      loadAuthStore: () => ({ version: 1, profiles: {} }),
      loadablePluginOrigins: LOADABLE,
    });
    await expect(run).rejects.toThrow(/PULSE_TEST_MISSING_TOKEN/);
  });

  it("stays inactive when the plugin is disabled", async () => {
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config: asConfig({
        plugins: {
          entries: {
            [PLUGIN_ID]: {
              enabled: false,
              config: {
                credentials: {
                  githubToken: { source: "env", provider: "default", id: "PULSE_TEST_UNSET" },
                },
              },
            },
          },
        },
      }),
      env: {},
      agentDirs: ["/tmp/openclaw-agent-main"],
      loadAuthStore: () => ({ version: 1, profiles: {} }),
      loadablePluginOrigins: LOADABLE,
    });
    expect(snapshot.warnings.map((warning) => warning.path)).toContain(TOKEN_PATH);
  });
});
