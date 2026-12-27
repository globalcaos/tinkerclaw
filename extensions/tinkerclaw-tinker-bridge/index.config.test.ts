import { createCapturedPluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What the plugin entry hands on. The stream factory is captured, and the modules that publish process-wide seams or
// scan for workers are stubbed: a test that registers the plugin must leave nothing behind for the next file.
const harness = vi.hoisted(() => ({ streamOptions: [] as { disallowedTools?: string[] }[] }));

vi.mock("./src/stream.js", () => ({
  createClaudeCodeStreamFn: (options: { disallowedTools?: string[] }) => {
    harness.streamOptions.push(options);
    return () => undefined;
  },
}));
vi.mock("./src/worker-pool.js", () => ({ getPool: () => undefined }));
vi.mock("./src/worker.js", () => ({ setWorkerMcpMode: () => undefined }));
vi.mock("./src/rewind-seam.js", () => ({ publishRewindSeam: () => undefined }));
vi.mock("./src/evict-seam.js", () => ({ publishEvictSeam: () => undefined }));
vi.mock("./src/background-tasks.js", () => ({ publishBackgroundTasksSeam: () => undefined }));
vi.mock("./src/limit-resume.js", () => ({ rearmLimitResumes: () => undefined }));
vi.mock("./src/restart-reattach.js", () => ({
  armAdoptionScan: () => undefined,
  ensureAdoptionScan: async () => undefined,
  registerBridgeDrainParticipant: () => undefined,
}));

import plugin from "./index.js";
import { DEFAULT_DISALLOWED_TOOLS } from "./src/defaults.js";

beforeEach(() => {
  harness.streamOptions.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Registers the plugin with this config; answers its provider. */
function register(pluginConfig: Record<string, unknown>) {
  const captured = createCapturedPluginRegistration();
  plugin.register({ ...captured.api, pluginConfig });
  return captured.providers[0];
}

/** The tools a worker disables under this config. */
function disabledTools(pluginConfig: Record<string, unknown>): string[] | undefined {
  register(pluginConfig).createStreamFn?.({ model: {} } as never);
  return harness.streamOptions.at(-1)?.disallowedTools;
}

describe("disallowedTools", () => {
  it("takes the configured list as it is", () => {
    expect(disabledTools({ disallowedTools: ["Bash"] })).toEqual(["Bash"]);
  });

  // FORK 2026-12-22: the manifest says the list replaces the default entirely, so an empty one disables nothing.
  it("takes an empty list as given, and does not restore the default", () => {
    expect(disabledTools({ disallowedTools: [] })).toEqual([]);
  });

  it("falls back to the default when the key is not set", () => {
    expect(disabledTools({})).toEqual(DEFAULT_DISALLOWED_TOOLS);
  });
});

describe("the provider's login step", () => {
  it("accepts an install that has only a setup token, and says where the login is from", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "fixture-token");
    const result = await register({}).auth[0].run({} as never);
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0].credential).toMatchObject({ source: "CLAUDE_CODE_OAUTH_TOKEN" });
    expect(JSON.stringify(result)).not.toContain("fixture-token");
  });
});
