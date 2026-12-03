import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProviderApiKeyConfigured } from "../plugin-sdk/provider-auth.js";
import { AUTH_STORE_VERSION } from "./auth-profiles/constants.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/store.js";
import { resolveEnvApiKey } from "./model-auth-env.js";
import {
  isToolBuildReadScopeOpenForTest,
  scopedToolBuildRead,
  withToolBuildReadScope,
} from "./tool-build-read-scope.js";

const mocks = vi.hoisted(() => ({
  externalProfiles: vi.fn(() => []),
  envCandidates: vi.fn(),
}));

vi.mock("./auth-profiles/external-cli-sync.js", () => ({
  resolveExternalCliAuthProfiles: () => [],
}));

vi.mock("../plugins/provider-runtime.js", () => ({
  resolveExternalAuthProfilesWithPlugins: mocks.externalProfiles,
}));

vi.mock("../secrets/provider-env-vars.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../secrets/provider-env-vars.js")>();
  mocks.envCandidates.mockImplementation(actual.resolveProviderAuthEnvVarCandidates);
  return { ...actual, resolveProviderAuthEnvVarCandidates: mocks.envCandidates };
});

function writeAuthStore(agentDir: string, providers: string[]): void {
  const profiles = Object.fromEntries(
    providers.map((provider) => [
      `${provider}:default`,
      { type: "api_key", provider, key: `sk-${provider}-test` },
    ]),
  );
  const authPath = path.join(agentDir, "auth-profiles.json");
  fs.writeFileSync(authPath, `${JSON.stringify({ version: AUTH_STORE_VERSION, profiles })}\n`);
  // A rewrite inside the same millisecond must still read as a change to the mtime-keyed cache.
  const bump = new Date(Date.now() + providers.length * 1000);
  fs.utimesSync(authPath, bump, bump);
}

describe("tool build read scope", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.externalProfiles.mockClear();
    mocks.envCandidates.mockClear();
    clearRuntimeAuthProfileStoreSnapshots();
  });

  it("computes once per namespace and inputs inside a scope, every time outside", () => {
    const compute = vi.fn((value: string) => ({ value }));
    const key = {};
    const first = withToolBuildReadScope(() => {
      const a = scopedToolBuildRead("ns", [key, "x"], () => compute("x"));
      const b = scopedToolBuildRead("ns", [key, "x"], () => compute("x"));
      const c = scopedToolBuildRead("ns", [key, "y"], () => compute("y"));
      const d = scopedToolBuildRead("other", [key, "x"], () => compute("x"));
      expect(b).toBe(a);
      expect(c).not.toBe(a);
      expect(d).not.toBe(a);
      return a;
    });
    expect(compute).toHaveBeenCalledTimes(3);
    // Closed: nothing outlives the build.
    expect(isToolBuildReadScopeOpenForTest()).toBe(false);
    expect(scopedToolBuildRead("ns", [key, "x"], () => compute("x"))).not.toBe(first);
    expect(compute).toHaveBeenCalledTimes(4);
  });

  it("closes the scope when the build throws, and a nested scope reuses the open one", () => {
    expect(() =>
      withToolBuildReadScope(() => {
        withToolBuildReadScope(() => {
          scopedToolBuildRead("ns", [1], () => 1);
        });
        expect(isToolBuildReadScopeOpenForTest()).toBe(true);
        expect(scopedToolBuildRead("ns", [1], () => 2)).toBe(1);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(isToolBuildReadScopeOpenForTest()).toBe(false);
  });

  it("leaves no scope open across an await", async () => {
    const pending = withToolBuildReadScope(async () => {
      await Promise.resolve();
      return isToolBuildReadScopeOpenForTest();
    });
    expect(isToolBuildReadScopeOpenForTest()).toBe(false);
    await expect(pending).resolves.toBe(false);
  });

  it("answers provider credential checks as before, sharing one auth overlay per build", () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-build-scope-"));
    try {
      vi.stubEnv("OPENCLAW_AGENT_DIR", agentDir);
      vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
      vi.stubEnv("OPENAI_API_KEY", "");
      vi.stubEnv("ANTHROPIC_API_KEY", "");
      vi.stubEnv("GEMINI_API_KEY", "");
      writeAuthStore(agentDir, ["openai"]);
      const providers = ["openai", "anthropic", "google", "openai", "anthropic"];
      const ask = () =>
        providers.map((provider) => isProviderApiKeyConfigured({ provider, agentDir }));

      mocks.externalProfiles.mockClear();
      const unscoped = ask();
      const unscopedOverlays = mocks.externalProfiles.mock.calls.length;
      mocks.externalProfiles.mockClear();
      const scoped = withToolBuildReadScope(ask);
      expect(scoped).toEqual(unscoped);
      expect(scoped).toEqual([true, false, false, true, false]);
      expect(unscopedOverlays).toBe(providers.length);
      expect(mocks.externalProfiles).toHaveBeenCalledTimes(1);

      // The input changes between two builds: the next build sees it, scoped or not.
      writeAuthStore(agentDir, ["openai", "anthropic"]);
      const unscopedAfter = ask();
      expect(withToolBuildReadScope(ask)).toEqual(unscopedAfter);
      expect(unscopedAfter).toEqual([true, true, false, true, true]);
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("builds the env-var candidate map once per build and finds the same keys", () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-openai-env");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const providers = ["openai", "anthropic", "openai", "google", "openai"];
    const ask = () => providers.map((provider) => resolveEnvApiKey(provider)?.apiKey ?? null);

    mocks.envCandidates.mockClear();
    const unscoped = ask();
    expect(mocks.envCandidates).toHaveBeenCalledTimes(providers.length);
    mocks.envCandidates.mockClear();
    expect(withToolBuildReadScope(ask)).toEqual(unscoped);
    expect(mocks.envCandidates).toHaveBeenCalledTimes(1);

    // The env changes between builds: the next build reads it.
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-anthropic-env");
    const after = withToolBuildReadScope(ask);
    expect(after).toEqual(ask());
    expect(after[1]).toBe("sk-anthropic-env");
  });
});
