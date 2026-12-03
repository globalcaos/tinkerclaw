import { afterEach, describe, expect, it, vi } from "vitest";
import { REDACTED_SENTINEL } from "../config/redact-snapshot.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";

const loadPluginManifestRegistry = vi.hoisted(() => vi.fn(() => ({ plugins: [] })));
const detectorPass = vi.hoisted(() => ({ fail: false }));

vi.mock("../secret-keeper/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../secret-keeper/api.js")>();
  return {
    ...actual,
    redactDeep: (value: unknown) => {
      if (detectorPass.fail) {
        throw new Error("detector pass failed on purpose");
      }
      return actual.redactDeep(value);
    },
  };
});

vi.mock("../infra/git-commit.js", () => ({
  resolveCommitHash: () => "abcdef0",
}));

vi.mock("../infra/os-summary.js", () => ({
  resolveOsSummary: () => ({
    platform: "darwin",
    arch: "arm64",
    release: "test-release",
    label: "test-os",
  }),
}));

vi.mock("../plugins/plugin-registry.js", () => ({
  loadPluginManifestRegistryForPluginRegistry: loadPluginManifestRegistry,
}));

import {
  TRAJECTORY_METADATA_RESERVE_BYTES,
  buildTrajectoryArtifacts,
  buildTrajectoryRunMetadata,
} from "./metadata.js";
import { TRAJECTORY_RUNTIME_EVENT_MAX_BYTES } from "./paths.js";
import { createTrajectoryRuntimeRecorder } from "./runtime.js";

afterEach(() => {
  detectorPass.fail = false;
  resetPluginRuntimeStateForTest();
});

describe("trajectory metadata", () => {
  it("redacts harness argv and local paths with the support redaction rules", () => {
    const originalArgv = process.argv;
    process.argv = [
      "node",
      "/Users/tester/project/openclaw.js",
      "--api-key",
      "super-secret",
      "--config=/Users/tester/.openclaw/openclaw.json",
    ];
    try {
      const metadata = buildTrajectoryRunMetadata({
        env: {
          HOME: "/Users/tester",
          OPENCLAW_STATE_DIR: "/Users/tester/.openclaw",
        },
        workspaceDir: "/Users/tester/project",
        sessionFile: "/Users/tester/project/session.jsonl",
        timeoutMs: 30_000,
      });

      const harness = metadata.harness as {
        invocation?: unknown[];
        entrypoint?: string;
        workspaceDir?: string;
        sessionFile?: string;
      };
      expect(harness.invocation).toEqual([
        "node",
        "~/project/openclaw.js",
        "--api-key",
        "<redacted>",
        "--config=$OPENCLAW_STATE_DIR/openclaw.json",
      ]);
      expect(harness.entrypoint).toBe("~/project/openclaw.js");
      expect(harness.workspaceDir).toBe("~/project");
      expect(harness.sessionFile).toBe("~/project/session.jsonl");
    } finally {
      process.argv = originalArgv;
    }
  });

  it("captures redacted config plus active plugin and skill inventory", () => {
    const registry = createEmptyPluginRegistry();
    registry.plugins.push({
      id: "demo-plugin",
      name: "Demo Plugin",
      version: "1.2.3",
      source: "bundled",
      origin: "bundled",
      enabled: true,
      activated: true,
      imported: true,
      status: "loaded",
      toolNames: ["demo_tool"],
      hookNames: [],
      channelIds: ["demo-channel"],
      cliBackendIds: [],
      providerIds: ["demo-provider"],
      speechProviderIds: [],
      realtimeTranscriptionProviderIds: [],
      realtimeVoiceProviderIds: [],
      mediaUnderstandingProviderIds: [],
      imageGenerationProviderIds: [],
      videoGenerationProviderIds: [],
      musicGenerationProviderIds: [],
      webFetchProviderIds: [],
      webSearchProviderIds: [],
      migrationProviderIds: [],
      memoryEmbeddingProviderIds: [],
      agentHarnessIds: ["pi"],
      gatewayMethods: [],
      cliCommands: [],
      services: [],
      gatewayDiscoveryServiceIds: [],
      commands: [],
      httpRoutes: 0,
      hookCount: 0,
      configSchema: false,
    });
    setActivePluginRegistry(registry, "trajectory-metadata-test");

    const metadata = buildTrajectoryRunMetadata({
      config: {
        providers: {
          openai: {
            apiKey: "super-secret",
          },
        },
      } as never,
      workspaceDir: "/tmp/workspace",
      sessionFile: "/tmp/workspace/session.jsonl",
      sessionKey: "agent:main:test",
      agentId: "main",
      trigger: "user",
      provider: "openai",
      modelId: "gpt-5.4",
      modelApi: "responses",
      timeoutMs: 30_000,
      reasoningLevel: "high",
      skillsSnapshot: {
        prompt: "skill prompt",
        version: 1,
        skills: [{ name: "weather" }],
        resolvedSkills: [
          {
            name: "weather",
            description: "Check weather",
            filePath: "/tmp/workspace/skills/weather/SKILL.md",
            baseDir: "/tmp/workspace/skills/weather",
            source: "workspace",
            sourceInfo: {
              path: "/tmp/workspace/skills/weather/SKILL.md",
              source: "workspace",
              scope: "project",
              origin: "top-level",
              baseDir: "/tmp/workspace/skills/weather",
            },
            disableModelInvocation: false,
          },
        ],
      },
      userPromptPrefixText: "prefix",
    });

    const config = metadata.config as {
      redacted?: { providers?: { openai?: { apiKey?: string } } };
    };
    const plugins = metadata.plugins as { source?: string; entries?: Array<{ id: string }> };
    const skills = metadata.skills as { entries?: Array<{ id: string; filePath?: string }> };
    expect(config.redacted?.providers?.openai?.apiKey).toBe(REDACTED_SENTINEL);
    expect(plugins.source).toBe("active-registry");
    expect(plugins.entries?.map((entry) => entry.id)).toEqual(["demo-plugin"]);
    expect(skills.entries?.[0]).toMatchObject({
      id: "weather",
      filePath: "/tmp/workspace/skills/weather/SKILL.md",
    });
  });

  it("captures final artifact summaries for export sidecars", () => {
    const artifacts = buildTrajectoryArtifacts({
      status: "success",
      aborted: false,
      externalAbort: false,
      timedOut: false,
      idleTimedOut: false,
      timedOutDuringCompaction: false,
      compactionCount: 1,
      assistantTexts: ["done"],
      finalPromptText: "run tests",
      itemLifecycle: {
        startedCount: 2,
        completedCount: 2,
        activeCount: 0,
      },
      toolMetas: [{ toolName: "bash", meta: "npm test" }],
      didSendViaMessagingTool: false,
      successfulCronAdds: 0,
      messagingToolSentTexts: [],
      messagingToolSentMediaUrls: [],
      messagingToolSentTargets: [],
    });

    expect(artifacts).toMatchObject({
      finalStatus: "success",
      assistantTexts: ["done"],
      itemLifecycle: {
        startedCount: 2,
        completedCount: 2,
        activeCount: 0,
      },
    });
  });
  // 2026-11-21: env.CLAUDE_AI_SESSION_KEY matched no path rule and reached 5,541 trajectory files. The path rule was
  // fixed (sensitive-paths.ts); these tests keep the VALUE-level pass honest for names no rule knows.
  describe("secret values in the config snapshot (planted fakes, FAKE marker)", () => {
    const build = (config: unknown) =>
      buildTrajectoryRunMetadata({
        config: config as never,
        workspaceDir: "/tmp/workspace",
        trigger: "user",
        timeoutMs: 30_000,
      });
    const redactedConfig = (metadata: Record<string, unknown>) =>
      (metadata.config as { redacted?: Record<string, Record<string, unknown>> }).redacted;
    const FAKE_GITHUB = ["ghp", "FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE"].join("_");
    const FAKE_COOKIE = "sk-ant-sid02-FAKEFAKEFAKEFAKEFAKEFAKEFAKE";

    it("masks a secret-shaped value under a name no path rule knows, and says so with a marker", () => {
      const metadata = build({ env: { SOME_NEW_THING_PAT: FAKE_GITHUB, TIER: "pro" } });
      expect(JSON.stringify(metadata)).not.toContain("FAKEFAKE");
      expect(redactedConfig(metadata)?.env?.SOME_NEW_THING_PAT).toBe("<redacted:d2-github-token>");
      expect(redactedConfig(metadata)?.env?.TIER).toBe("pro");
    });

    it("still masks the session cookie by path (regression of c83c6eb9483), and by value if the path rule is bypassed", () => {
      const byPath = build({ env: { CLAUDE_AI_SESSION_KEY: FAKE_COOKIE } });
      expect(redactedConfig(byPath)?.env?.CLAUDE_AI_SESSION_KEY).toBe(REDACTED_SENTINEL);
      const byValue = build({ env: { COOKIE_JAR: `sid=1; k=${FAKE_COOKIE}` } });
      expect(JSON.stringify(byValue)).not.toContain("FAKEFAKE");
      expect(redactedConfig(byValue)?.env?.COOKIE_JAR).toBe("sid=1; k=<redacted:d2-anthropic>");
    });

    it("keeps the field and marks it, logging the error, when the detector pass fails", () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        detectorPass.fail = true;
        const metadata = build({ env: { SOME_NEW_THING_PAT: FAKE_GITHUB } });
        expect(JSON.stringify(metadata)).not.toContain("FAKEFAKE");
        expect(redactedConfig(metadata)).toEqual({ "<redacted:detector-failed>": true });
        expect(error).toHaveBeenCalledOnce();
      } finally {
        error.mockRestore();
      }
    });

    it("describes the redaction it did", () => {
      const metadata = build({});
      expect((metadata.redaction as { config: { mode: string } }).config.mode).toBe(
        "redactConfigObject+secret-detector",
      );
    });
  });
});

describe("trajectory metadata: one record that fits one event", () => {
  const LIMIT = TRAJECTORY_RUNTIME_EVENT_MAX_BYTES - TRAJECTORY_METADATA_RESERVE_BYTES;
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

  function fakeSkills(count: number, descriptionChars = 600) {
    return Array.from({ length: count }, (_, i) => {
      const dir = `/home/tester/.openclaw/workspace/skills/fake-skill-${String(i).padStart(3, "0")}`;
      return {
        name: `fake-skill-${String(i).padStart(3, "0")}`,
        description:
          `FAKE skill ${i}. ${"Does a thing for the owner. ".repeat(Math.ceil(descriptionChars / 28))}`.slice(
            0,
            descriptionChars,
          ),
        filePath: `${dir}/SKILL.md`,
        baseDir: dir,
        source: "workspace",
        sourceInfo: {
          path: `${dir}/SKILL.md`,
          source: "workspace",
          scope: "project",
          origin: "top-level",
          baseDir: dir,
        },
        disableModelInvocation: false,
      };
    });
  }

  function fakeConfig() {
    const env: Record<string, string> = {};
    for (let i = 0; i < 300; i += 1) {
      env[`FAKE_SETTING_${i}`] = `value-${i}-${"x".repeat(80)}`;
    }
    return { env, providers: { openai: { apiKey: "FAKE-not-a-real-key" } } };
  }

  function registerFakePlugins(count: number) {
    const registry = createEmptyPluginRegistry();
    for (let i = 0; i < count; i += 1) {
      registry.plugins.push({
        id: `fake-plugin-${i}`,
        name: `Fake Plugin ${i}`,
        version: "1.0.0",
        description: "FAKE plugin. ".repeat(40),
        source: "bundled",
        origin: "bundled",
        enabled: true,
        activated: true,
        imported: true,
        status: "loaded",
        toolNames: Array.from({ length: 30 }, (_, k) => `fake_tool_${i}_${k}`),
        hookNames: [],
        channelIds: [],
        cliBackendIds: [],
        providerIds: [],
        speechProviderIds: [],
        realtimeTranscriptionProviderIds: [],
        realtimeVoiceProviderIds: [],
        mediaUnderstandingProviderIds: [],
        imageGenerationProviderIds: [],
        videoGenerationProviderIds: [],
        musicGenerationProviderIds: [],
        webFetchProviderIds: [],
        webSearchProviderIds: [],
        migrationProviderIds: [],
        memoryEmbeddingProviderIds: [],
        agentHarnessIds: [],
        gatewayMethods: [],
        cliCommands: [],
        services: [],
        gatewayDiscoveryServiceIds: [],
        commands: [],
        httpRoutes: 0,
        hookCount: 0,
        configSchema: false,
      } as never);
    }
    setActivePluginRegistry(registry, "trajectory-metadata-fit-test");
  }

  function build(options: { skills?: number; skillsPrompt?: string; plugins?: number }) {
    if (options.plugins) {
      registerFakePlugins(options.plugins);
    }
    return buildTrajectoryRunMetadata({
      config: fakeConfig() as never,
      workspaceDir: "/home/tester/.openclaw/workspace",
      timeoutMs: 1000,
      skillsSnapshot: options.skills
        ? ({
            prompt: options.skillsPrompt ?? "skills prompt",
            version: 1,
            skills: [],
            resolvedSkills: fakeSkills(options.skills),
          } as never)
        : undefined,
    });
  }

  it("a small record is untouched: no truncated list", () => {
    const metadata = build({ skills: 3 });
    expect(metadata).not.toHaveProperty("truncated");
    expect(metadata).not.toHaveProperty("truncation");
  });

  it("200 fake skills and 60 fake plugins fit the cap, keep the config snapshot, and list what was shed", () => {
    const whole = build({ skills: 200, plugins: 60, skillsPrompt: "p".repeat(20_000) });
    const baseline = build({});
    expect(bytes(whole)).toBeLessThanOrEqual(LIMIT);
    const truncated = whole.truncated as string[];
    expect(Array.isArray(truncated)).toBe(true);
    expect(truncated.length).toBeGreaterThan(0);
    expect(truncated[0]).toBe("prompting.skillsPrompt");
    expect(whole.truncation).toMatchObject({ limitBytes: LIMIT });
    expect((whole.truncation as { originalBytes: number }).originalBytes).toBeGreaterThan(LIMIT);
    // not a stub: the redacted config, harness and model survive, and so does the skill list
    expect((whole.config as { redacted: unknown }).redacted).toEqual(
      (baseline.config as { redacted: unknown }).redacted,
    );
    expect(whole.harness).toBeDefined();
    expect(whole.model).toBeDefined();
    const skills = whole.skills as { entries: Array<{ name: string }> };
    expect(skills.entries).toHaveLength(200);
    expect(skills.entries[0]?.name).toBe("fake-skill-000");
  });

  it("sheds only what it has to, in the fixed order", () => {
    const big = build({ skills: 3, skillsPrompt: "p".repeat(300_000) });
    expect(big.truncated).toEqual(["prompting.skillsPrompt"]);
    expect(bytes(big)).toBeLessThanOrEqual(LIMIT);
    expect(
      (big.skills as { entries: Array<{ description?: string }> }).entries[0]?.description,
    ).toBeDefined();
  });

  it("writes each skill directory once; a different baseDir is kept", () => {
    const metadata = buildTrajectoryRunMetadata({
      workspaceDir: "/tmp/workspace",
      timeoutMs: 1000,
      skillsSnapshot: {
        prompt: "p",
        version: 1,
        skills: [],
        resolvedSkills: [
          {
            name: "weather",
            description: "Check weather",
            filePath: "/tmp/workspace/skills/weather/SKILL.md",
            baseDir: "/tmp/workspace/skills/weather",
            source: "workspace",
            sourceInfo: {
              path: "/tmp/workspace/skills/weather/SKILL.md",
              source: "workspace",
              scope: "project",
              origin: "top-level",
              baseDir: "/tmp/workspace/skills/weather",
            },
          },
          {
            name: "odd",
            description: "Different base",
            filePath: "/tmp/workspace/skills/odd/SKILL.md",
            baseDir: "/tmp/elsewhere/odd",
            source: "workspace",
            sourceInfo: {
              path: "/tmp/workspace/skills/odd/SKILL.md",
              source: "workspace",
              scope: "project",
              origin: "top-level",
              baseDir: "/tmp/elsewhere/odd",
            },
          },
        ],
      } as never,
    });
    const [odd, weather] = (metadata.skills as { entries: Array<Record<string, unknown>> }).entries;
    expect(JSON.stringify(weather)).not.toContain("baseDir");
    expect(weather.sourceInfo).toEqual({
      source: "workspace",
      scope: "project",
      origin: "top-level",
    });
    expect(JSON.stringify(weather).split("skills/weather").length - 1).toBe(1);
    expect(odd.baseDir).toBe("/tmp/elsewhere/odd");
    expect((odd.sourceInfo as { baseDir?: string }).baseDir).toBeUndefined();
  });

  it("reaches the trajectory file as a real record, not the size-limit stub", async () => {
    const metadata = build({ skills: 200, plugins: 60, skillsPrompt: "p".repeat(20_000) });
    const writes: string[] = [];
    const recorder = createTrajectoryRuntimeRecorder({
      sessionId: "meta-1",
      sessionFile: "/tmp/meta-1.jsonl",
      writer: {
        filePath: "/tmp/meta-1.trajectory.jsonl",
        write: (line) => {
          writes.push(line);
        },
        flush: async () => undefined,
      },
    });
    recorder?.recordEvent("trace.metadata", metadata);
    await recorder?.flush();
    expect(writes).toHaveLength(1);
    expect(Buffer.byteLength(writes[0], "utf8")).toBeLessThanOrEqual(
      TRAJECTORY_RUNTIME_EVENT_MAX_BYTES + 1,
    );
    const parsed = JSON.parse(writes[0]) as { data: Record<string, unknown> };
    expect(parsed.data.reason).toBeUndefined();
    expect(Array.isArray(parsed.data.truncated)).toBe(true);
    expect(parsed.data.config).toBeDefined();
    expect((parsed.data.skills as { entries: unknown[] }).entries).toHaveLength(200);
  });
});
