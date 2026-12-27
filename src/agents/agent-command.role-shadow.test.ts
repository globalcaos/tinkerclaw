// FORK 2026-12-13 — the role policy shadow at the managed subagent call site (agent-command.ts, see
// src/infra/thalamus-role-shadow.ts). Harness copied from agent-command.live-model-switch.test.ts, with the runtime
// config carrying a thalamus.rolePolicy block per test. The real shadow hook runs; its record goes through the mocked
// emitAgentEvent, so the test reads the record and the model the run was started on.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const policyBox = vi.hoisted(() => ({ rolePolicy: undefined as unknown }));
// Enforce cases: which providers bill as available, and which extra keys the allowlist holds.
const routeBox = vi.hoisted(() => ({
  sessionKey: "agent:main",
  available: new Set<string>(),
  allowed: [] as string[],
  persistedThinking: undefined as string | undefined,
}));
vi.mock("../infra/usage-snapshot-store.js", async (original) => ({
  ...(await original<typeof import("../infra/usage-snapshot-store.js")>()),
  getBillingRouteView: (provider: string) => ({
    kind: "subscription",
    availability: routeBox.available.has(provider) ? "available" : "unverified",
    headroom: 0.5,
  }),
}));

const state = vi.hoisted(() => ({
  acpResolveSessionMock: vi.fn((..._args: unknown[]): unknown => null),
  acpRunTurnMock: vi.fn((..._args: unknown[]): unknown => undefined),
  buildAcpResultMock: vi.fn(),
  createAcpVisibleTextAccumulatorMock: vi.fn(),
  persistAcpTurnTranscriptMock: vi.fn(),
  resolveAcpAgentPolicyErrorMock: vi.fn(),
  resolveAcpDispatchPolicyErrorMock: vi.fn(),
  resolveAcpExplicitTurnPolicyErrorMock: vi.fn(),
  runWithModelFallbackMock: vi.fn(),
  runAgentAttemptMock: vi.fn(),
  resolveEffectiveModelFallbacksMock: vi.fn().mockReturnValue(undefined),
  emitAgentEventMock: vi.fn(),
  registerAgentRunContextMock: vi.fn(),
  clearAgentRunContextMock: vi.fn(),
  updateSessionStoreAfterAgentRunMock: vi.fn(),
  deliverAgentCommandResultMock: vi.fn(),
  trajectoryRecordEventMock: vi.fn(),
  trajectoryFlushMock: vi.fn(async () => undefined),
  clearSessionAuthProfileOverrideMock: vi.fn(),
  authProfileStoreMock: { profiles: {} } as { profiles: Record<string, unknown> },
  sessionEntryMock: undefined as unknown,
  sessionStoreMock: undefined as unknown,
  storePathMock: undefined as string | undefined,
}));

vi.mock("./model-fallback.js", () => ({
  runWithModelFallback: (params: unknown) => state.runWithModelFallbackMock(params),
}));

vi.mock("./command/attempt-execution.runtime.js", () => ({
  buildAcpResult: (...args: unknown[]) => state.buildAcpResultMock(...args),
  createAcpVisibleTextAccumulator: () => state.createAcpVisibleTextAccumulatorMock(),
  emitAcpAssistantDelta: vi.fn(),
  emitAcpLifecycleEnd: vi.fn(),
  emitAcpLifecycleError: vi.fn(),
  emitAcpLifecycleStart: vi.fn(),
  persistAcpTurnTranscript: (...args: unknown[]) => state.persistAcpTurnTranscriptMock(...args),
  persistSessionEntry: vi.fn(),
  prependInternalEventContext: (_body: string) => _body,
  runAgentAttempt: (...args: unknown[]) => state.runAgentAttemptMock(...args),
  sessionFileHasContent: vi.fn(async () => false),
}));

vi.mock("./command/delivery.runtime.js", () => ({
  deliverAgentCommandResult: (...args: unknown[]) => state.deliverAgentCommandResultMock(...args),
}));

vi.mock("./command/run-context.js", () => ({
  resolveAgentRunContext: () => ({
    messageChannel: "test",
    accountId: "acct",
    groupId: undefined,
    groupChannel: undefined,
    groupSpace: undefined,
    currentChannelId: undefined,
    currentThreadTs: undefined,
    replyToMode: undefined,
    hasRepliedRef: { current: false },
  }),
}));

vi.mock("./command/session-store.runtime.js", () => ({
  updateSessionStoreAfterAgentRun: (...args: unknown[]) =>
    state.updateSessionStoreAfterAgentRunMock(...args),
}));

vi.mock("./command/session.js", () => ({
  resolveSession: () => ({
    sessionId: "session-1",
    sessionKey: routeBox.sessionKey,
    sessionEntry: state.sessionEntryMock ?? {
      sessionId: "session-1",
      updatedAt: Date.now(),
      skillsSnapshot: { prompt: "", skills: [], version: 0 },
    },
    sessionStore: state.sessionStoreMock,
    storePath: state.storePathMock,
    isNewSession: false,
    persistedThinking: routeBox.persistedThinking,
    persistedVerbose: undefined,
  }),
}));

vi.mock("./command/types.js", () => ({}));

vi.mock("../acp/policy.js", () => ({
  resolveAcpAgentPolicyError: (...args: unknown[]) => state.resolveAcpAgentPolicyErrorMock(...args),
  resolveAcpDispatchPolicyError: (...args: unknown[]) =>
    state.resolveAcpDispatchPolicyErrorMock(...args),
  resolveAcpExplicitTurnPolicyError: (...args: unknown[]) =>
    state.resolveAcpExplicitTurnPolicyErrorMock(...args),
}));

vi.mock("../acp/runtime/errors.js", () => ({
  toAcpRuntimeError: ({ error }: { error: unknown }) =>
    error instanceof Error ? error : new Error(String(error)),
}));

vi.mock("../acp/runtime/session-identifiers.js", () => ({
  resolveAcpSessionCwd: () => "/tmp",
}));

vi.mock("../auto-reply/thinking.js", () => ({
  formatThinkingLevels: () => "low, medium, high",
  formatXHighModelHint: () => "model-x",
  normalizeThinkLevel: (v?: string) => v || undefined,
  normalizeVerboseLevel: (v?: string) => v || undefined,
  isThinkingLevelSupported: () => true,
  resolveSupportedThinkingLevel: ({ level }: { level?: string }) => level,
  supportsXHighThinking: () => false,
}));

vi.mock("../cli/command-format.js", () => ({
  formatCliCommand: (cmd: string) => cmd,
}));

vi.mock("../cli/command-secret-gateway.js", () => ({
  resolveCommandSecretRefsViaGateway: async (params: { config: unknown }) => ({
    resolvedConfig: params.config,
    diagnostics: [],
  }),
}));

vi.mock("../cli/command-secret-targets.js", () => ({
  getAgentRuntimeCommandSecretTargetIds: () => [],
}));

vi.mock("../cli/deps.js", () => ({
  createDefaultDeps: () => ({}),
}));

vi.mock("../config/io.js", () => ({
  getRuntimeConfig: () => ({
    agents: {
      defaults: {
        models: {
          "anthropic/claude": {},
          "openai/claude": {},
          "openai/gpt-5.4": {},
        },
      },
    },
  }),
  readConfigFileSnapshotForWrite: async () => ({
    snapshot: { valid: false },
  }),
}));

vi.mock("./agent-runtime-config.js", () => {
  const cfg = {
    // The role policy block each test sets (policyBox), read live so one module mock serves every case.
    get plugins() {
      return {
        entries: { "tinkerclaw-thalamus": { config: { rolePolicy: policyBox.rolePolicy } } },
      };
    },
    agents: {
      defaults: {
        models: {
          "anthropic/claude": {},
          "openai/claude": {},
          "openai/gpt-5.4": {},
        },
      },
    },
  };
  return {
    resolveAgentRuntimeConfig: async () => ({
      loadedRaw: cfg,
      sourceConfig: cfg,
      cfg,
    }),
  };
});

vi.mock("../config/runtime-snapshot.js", () => ({
  setRuntimeConfigSnapshot: vi.fn(),
}));

vi.mock("../config/sessions.js", () => ({
  resolveAgentIdFromSessionKey: () => "default",
  mergeSessionEntry: (a: unknown, b: unknown) => ({ ...(a as object), ...(b as object) }),
  updateSessionStore: vi.fn(
    async (_path: string, fn: (store: Record<string, unknown>) => unknown) => {
      const store: Record<string, unknown> = {};
      return fn(store);
    },
  ),
}));

vi.mock("../config/sessions/transcript-resolve.runtime.js", () => ({
  resolveSessionTranscriptFile: async () => ({
    sessionFile: "/tmp/session.jsonl",
    sessionEntry: { sessionId: "session-1", updatedAt: Date.now() },
  }),
}));

vi.mock("../infra/agent-events.js", () => ({
  clearAgentRunContext: (...args: unknown[]) => state.clearAgentRunContextMock(...args),
  emitAgentEvent: (...args: unknown[]) => state.emitAgentEventMock(...args),
  onAgentEvent: vi.fn(),
  registerAgentRunContext: (...args: unknown[]) => state.registerAgentRunContextMock(...args),
}));

vi.mock("../infra/outbound/session-context.js", () => ({
  buildOutboundSessionContext: () => ({}),
}));

vi.mock("../infra/skills-remote.js", () => ({
  getRemoteSkillEligibility: () => ({ eligible: false }),
}));

vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => {
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
      raw: vi.fn(),
      child: vi.fn(() => logger),
    };
    return logger;
  },
}));

vi.mock("../routing/session-key.js", () => ({
  normalizeAgentId: (id: string) => id,
  normalizeMainKey: (key?: string | null) => key?.trim() || "main",
}));

vi.mock("../runtime.js", () => ({
  defaultRuntime: {
    error: vi.fn(),
    log: vi.fn(),
  },
}));

vi.mock("../sessions/level-overrides.js", () => ({
  applyVerboseOverride: vi.fn(),
}));

vi.mock("../sessions/model-overrides.js", () => ({
  applyModelOverrideToSessionEntry: () => ({ updated: false }),
}));

vi.mock("../sessions/send-policy.js", () => ({
  resolveSendPolicy: () => "allow",
}));

vi.mock("../terminal/ansi.js", () => ({
  sanitizeForLog: (s: string) => s,
}));

vi.mock("../trajectory/runtime.js", () => ({
  createTrajectoryRuntimeRecorder: () => ({
    enabled: true,
    filePath: "/tmp/session.trajectory.jsonl",
    recordEvent: (...args: unknown[]) => state.trajectoryRecordEventMock(...args),
    flush: () => state.trajectoryFlushMock(),
  }),
}));

vi.mock("../utils/message-channel.js", () => ({
  resolveMessageChannel: () => "test",
}));

vi.mock("./agent-scope.js", () => ({
  listAgentIds: () => ["default"],
  resolveAgentConfig: () => undefined,
  resolveAgentDir: () => "/tmp/agent",
  resolveEffectiveModelFallbacks: state.resolveEffectiveModelFallbacksMock,
  resolveSessionAgentId: () => "default",
  resolveAgentSkillsFilter: () => undefined,
  resolveAgentWorkspaceDir: () => "/tmp/workspace",
}));

vi.mock("./auth-profiles.js", () => ({
  ensureAuthProfileStore: () => ({ profiles: {} }),
}));

vi.mock("./auth-profiles/store.js", () => ({
  ensureAuthProfileStore: () => state.authProfileStoreMock,
}));

vi.mock("./auth-profiles/session-override.js", () => ({
  clearSessionAuthProfileOverride: (...args: unknown[]) =>
    state.clearSessionAuthProfileOverrideMock(...args),
}));

vi.mock("./defaults.js", () => ({
  DEFAULT_MODEL: "claude",
  DEFAULT_PROVIDER: "anthropic",
}));

vi.mock("./lanes.js", () => ({
  AGENT_LANE_SUBAGENT: "subagent",
}));

vi.mock("./model-catalog.js", () => ({
  loadModelCatalog: async () => [],
}));

vi.mock("./model-selection.js", () => ({
  buildAllowedModelSet: () => ({
    allowedKeys: new Set<string>([
      "anthropic/claude",
      "codex-cli/gpt-5.4",
      "openai/claude",
      "openai/gpt-5.4",
      ...routeBox.allowed,
    ]),
    allowedCatalog: [],
    allowAny: false,
  }),
  modelKey: (p: string, m: string) => `${p}/${m}`,
  normalizeModelRef: (p: string, m: string) => ({ provider: p, model: m }),
  parseModelRef: (m: string, p: string) =>
    m.includes("/")
      ? { provider: m.split("/")[0], model: m.split("/")[1] }
      : { provider: p, model: m },
  resolveConfiguredModelRef: () => ({ provider: "anthropic", model: "claude" }),
  resolveDefaultModelForAgent: () => ({ provider: "anthropic", model: "claude" }),
  resolveThinkingDefault: () => "low",
}));

vi.mock("./provider-auth-aliases.js", () => ({
  resolveProviderAuthAliasMap: () => ({}),
  resolveProviderIdForAuth: (provider: string) =>
    provider.trim().toLowerCase() === "codex-cli" ? "openai-codex" : provider.trim().toLowerCase(),
}));

vi.mock("./skills.js", () => ({
  buildWorkspaceSkillSnapshot: () => ({}),
}));

vi.mock("./skills/filter.js", () => ({
  matchesSkillFilter: () => true,
}));

vi.mock("./skills/refresh-state.js", () => ({
  getSkillsSnapshotVersion: () => 0,
  shouldRefreshSnapshotForVersion: () => false,
}));

vi.mock("./spawned-context.js", () => ({
  normalizeSpawnedRunMetadata: (meta: unknown) => meta ?? {},
}));

vi.mock("./timeout.js", () => ({
  resolveAgentTimeoutMs: () => 30_000,
}));

vi.mock("./workspace.js", () => ({
  ensureAgentWorkspace: async () => ({ dir: "/tmp/workspace" }),
}));

vi.mock("../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    resolveSession: (...args: unknown[]) => state.acpResolveSessionMock(...args),
    runTurn: (...args: unknown[]) => state.acpRunTurnMock(...args),
  }),
}));

let agentCommand: typeof import("./agent-command.js").agentCommand;

beforeAll(async () => {
  agentCommand ??= (await import("./agent-command.js")).agentCommand;
});

type FallbackRunnerParams = {
  provider: string;
  model: string;
  run: (provider: string, model: string) => Promise<unknown>;
  onFallbackStep?: (step: Record<string, unknown>) => void | Promise<void>;
  classifyResult?: (params: {
    provider: string;
    model: string;
    result: unknown;
    attempt: number;
    total: number;
  }) => unknown;
};

function makeSuccessResult(provider: string, model: string) {
  return {
    payloads: [{ text: "ok" }],
    meta: {
      durationMs: 100,
      aborted: false,
      stopReason: "end_turn",
      agentMeta: { provider, model },
    },
  };
}

const STAMP = Date.parse("2026-12-13T16:00:00Z");
const keyAt = (ms: number) => `agent:main:tinker:${ms.toString(36)}`;
const NEW_TICKET = keyAt(STAMP + 60_000);
const OLD_TICKET = keyAt(STAMP - 86_400_000);
const TASK = "TASK-TEXT-7f3a refactor the parser module and decide the design";
// A mechanical task for Sonnet. Code would instead require Opus or Astra before the shadow runs.
const EXEC_TASK = "Rename the field fooBar in the JSON file and check the schema";
let storeFile = "";

function roleShadowEvents() {
  return state.emitAgentEventMock.mock.calls
    .map(
      (call: unknown[]) =>
        call[0] as { stream?: string; runId?: string; data?: Record<string, unknown> },
    )
    .filter((evt) => evt?.stream === "thalamus-role");
}

async function runSpawn(
  over: Record<string, unknown> = {},
  opts: { message?: string; runId?: string } = {},
) {
  state.sessionEntryMock = {
    sessionId: "session-1",
    updatedAt: Date.now(),
    skillsSnapshot: { prompt: "", skills: [], version: 0 },
    thalamusSpawnSite: "subagent",
    spawnDepth: 1,
    spawnedBy: NEW_TICKET,
    // A fresh child start, after the stamp, whatever its owner's age: it must not decide.
    sessionStartedAt: STAMP + 5,
    startedAt: STAMP + 5,
    ...over,
  };
  await agentCommand({
    message: opts.message ?? TASK,
    to: "+1234567890",
    senderIsOwner: true,
    ...(opts.runId ? { runId: opts.runId } : {}),
  } as never);
}

describe("agentCommand – role policy shadow at the subagent pick", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    (await import("../infra/thalamus-role-shadow.js")).resetRoleShadowTurns();
    state.acpResolveSessionMock.mockReturnValue(null);
    state.resolveAcpAgentPolicyErrorMock.mockReturnValue(null);
    state.resolveAcpDispatchPolicyErrorMock.mockReturnValue(null);
    state.resolveAcpExplicitTurnPolicyErrorMock.mockReturnValue(null);
    state.authProfileStoreMock = { profiles: {} };
    state.deliverAgentCommandResultMock.mockResolvedValue(undefined);
    state.updateSessionStoreAfterAgentRunMock.mockResolvedValue(undefined);
    state.trajectoryFlushMock.mockResolvedValue(undefined);
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => ({
      result: await params.run(params.provider, params.model),
      provider: params.provider,
      model: params.model,
      attempts: [],
    }));
    state.runAgentAttemptMock.mockResolvedValue(makeSuccessResult("anthropic", "claude"));
    state.sessionStoreMock = undefined;
    state.storePathMock = undefined;
    routeBox.sessionKey = "agent:main";
    routeBox.available = new Set();
    routeBox.allowed = [];
    routeBox.persistedThinking = undefined;
    const dir = mkdtempSync(join(tmpdir(), "role-shadow-spawn-"));
    const desk = join(dir, "state.json");
    writeFileSync(
      desk,
      JSON.stringify({
        choices: {
          "areas:book": JSON.stringify({
            on: true,
            areas: [{ id: "work" }],
            roots: { work: "tinker:mega" },
            chats: { [NEW_TICKET]: "work", [OLD_TICKET]: "work" },
          }),
        },
      }),
    );
    vi.stubEnv("TINKER_UI_STATE", desk);
    storeFile = join(dir, "sessions.json");
    writeFileSync(storeFile, "{}");
    vi.stubEnv("OPENCLAW_THALAMUS_COOLING_FILE", join(dir, "cooling.json"));
  });

  afterEach(() => {
    policyBox.rolePolicy = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("routes an unpinned headless completion through the worker share without saving a pin", async () => {
    routeBox.sessionKey = "agent:main:orchestrator";
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    routeBox.available.add("openai-codex");
    routeBox.allowed.push("openai-codex/gpt-6.3-astra");
    await runSpawn({ thalamusSpawnSite: undefined, spawnDepth: undefined, spawnedBy: undefined });
    expect(state.runWithModelFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai-codex",
      model: "gpt-6.3-astra",
    });
    expect(state.runAgentAttemptMock.mock.calls[0]?.[0]).toMatchObject({
      resolvedThinkLevel: "max",
    });
    expect(state.sessionEntryMock).not.toHaveProperty("modelOverride");
  });

  it("keeps the session's saved effort when the headless share picks the model", async () => {
    routeBox.sessionKey = "agent:main:orchestrator";
    routeBox.persistedThinking = "low";
    vi.stubEnv("OPENCLAW_GPT_RUNTIME", "embedded");
    routeBox.available.add("openai-codex");
    routeBox.allowed.push("openai-codex/gpt-6.3-astra");
    await runSpawn({ thalamusSpawnSite: undefined, spawnDepth: undefined, spawnedBy: undefined });
    expect(state.runWithModelFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai-codex",
      model: "gpt-6.3-astra",
    });
    expect(state.runAgentAttemptMock.mock.calls[0]?.[0]).toMatchObject({
      resolvedThinkLevel: "low",
    });
  });

  it("does not fall back to the default when no headless subscription is verified", async () => {
    routeBox.sessionKey = "agent:main:orchestrator";
    await expect(runSpawn({ thalamusSpawnSite: undefined, spawnDepth: undefined })).rejects.toThrow(
      "No eligible subscription model for the headless requester",
    );
    expect(state.runWithModelFallbackMock).not.toHaveBeenCalled();
  });

  it("respects a stored picker choice on the headless requester", async () => {
    routeBox.sessionKey = "agent:main:orchestrator";
    await runSpawn({
      providerOverride: "openai",
      modelOverride: "gpt-5.4",
      modelOverrideSource: "user",
    });
    expect(state.runWithModelFallbackMock.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai",
      model: "gpt-5.4",
    });
  });

  it("shadow: a new spawn records both picks once, and the run keeps the live model", async () => {
    policyBox.rolePolicy = { mode: "shadow", shadowSince: STAMP };
    await runSpawn({}, { runId: "run-spawn-1" });

    const events = roleShadowEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.runId).toBe("run-spawn-1");
    expect(events[0]?.data).toMatchObject({
      phase: "role-shadow",
      mode: "shadow",
      site: "subagent",
      applied: false,
      live: { model: "anthropic/claude", effortStage: "pre-directive" },
      spawnDepth: 1,
      objective: { ticketKey: NEW_TICKET, via: "spawn", createdAt: STAMP + 60_000 },
      shadowSince: STAMP,
    });
    expect(["worker", "executor"]).toContain(events[0]?.data?.role);
    // The task is read to classify it and goes no further.
    expect(JSON.stringify(events[0])).not.toContain("TASK-TEXT-7f3a");

    const run = state.runWithModelFallbackMock.mock.calls[0]?.[0] as FallbackRunnerParams;
    expect(run.provider).toBe("anthropic");
    expect(run.model).toBe("claude");
    expect((state.sessionEntryMock as { modelOverride?: string }).modelOverride).toBeUndefined();
  });

  it("B3: a new spawn of an OLD ticket records nothing, though the child started after the stamp", async () => {
    policyBox.rolePolicy = { mode: "shadow", shadowSince: STAMP };
    await runSpawn({ spawnedBy: OLD_TICKET });
    expect(roleShadowEvents()).toHaveLength(0);
    const run = state.runWithModelFallbackMock.mock.calls[0]?.[0] as FallbackRunnerParams;
    expect(`${run.provider}/${run.model}`).toBe("anthropic/claude");
  });

  it("B3: a headless spawn (no owning chat) records nothing, even with newTicketsOnly=false", async () => {
    policyBox.rolePolicy = { mode: "shadow", shadowSince: STAMP, newTicketsOnly: false };
    await runSpawn({ spawnedBy: undefined });
    await runSpawn({ spawnedBy: "agent:main:orchestrator" });
    expect(roleShadowEvents()).toHaveLength(0);
  });

  it("N3: a headless-sink spawn whose asking chat is a NEW ticket records one row, via spawn", async () => {
    policyBox.rolePolicy = { mode: "shadow", shadowSince: STAMP };
    await runSpawn(
      { spawnedBy: "agent:main:orchestrator", chatSessionKey: NEW_TICKET },
      { runId: "run-spawn-chat" },
    );
    const events = roleShadowEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.runId).toBe("run-spawn-chat");
    expect(events[0]?.data).toMatchObject({
      objective: { ticketKey: NEW_TICKET, via: "spawn", createdAt: STAMP + 60_000 },
    });
  });

  it("N3: a headless-sink spawn whose asking chat is an OLD ticket records nothing", async () => {
    policyBox.rolePolicy = { mode: "shadow", shadowSince: STAMP };
    await runSpawn({ spawnedBy: "agent:main:orchestrator", chatSessionKey: OLD_TICKET });
    expect(roleShadowEvents()).toHaveLength(0);
  });

  it("B3: a depth-2 spawn finds the ticket through its spawner", async () => {
    policyBox.rolePolicy = { mode: "shadow", shadowSince: STAMP };
    state.sessionStoreMock = {
      "agent:main:subagent:parent": { sessionId: "p", updatedAt: 1, spawnedBy: NEW_TICKET },
    };
    state.storePathMock = storeFile;
    await runSpawn({ spawnDepth: 2, spawnedBy: "agent:main:subagent:parent" });
    expect(roleShadowEvents()[0]?.data).toMatchObject({
      objective: { ticketKey: NEW_TICKET, via: "spawn" },
    });
  });

  it("9: enforce on the same model with another effort runs that effort and says so", async () => {
    policyBox.rolePolicy = { mode: "enforce", shadowSince: STAMP };
    routeBox.available = new Set(["claude-code"]);
    routeBox.allowed = ["claude-code/claude-sonnet-5-5"];
    state.sessionStoreMock = {};
    state.storePathMock = storeFile;
    await runSpawn(
      {
        spawnDepth: 2,
        providerOverride: "claude-code",
        modelOverride: "claude-sonnet-5-5",
        modelOverrideSource: "auto",
      },
      { message: EXEC_TASK },
    );
    const data = roleShadowEvents()[0]?.data;
    expect(data).toMatchObject({
      role: "executor",
      policy: { model: "claude-code/claude-sonnet-5-5", effort: "medium" },
      live: { model: "claude-code/claude-sonnet-5-5" },
      applied: true,
      appliedModel: false,
      appliedEffort: true,
    });
    const attempt = state.runAgentAttemptMock.mock.calls[0]?.[0] as { resolvedThinkLevel?: string };
    expect(attempt.resolvedThinkLevel).toBe("medium");
  });

  it("off records nothing, and with no block the default (shadow, no stamp) records nothing", async () => {
    policyBox.rolePolicy = { mode: "off", shadowSince: STAMP };
    await runSpawn();
    expect(roleShadowEvents()).toHaveLength(0);

    vi.clearAllMocks();
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackRunnerParams) => ({
      result: await params.run(params.provider, params.model),
      provider: params.provider,
      model: params.model,
      attempts: [],
    }));
    state.runAgentAttemptMock.mockResolvedValue(makeSuccessResult("anthropic", "claude"));
    policyBox.rolePolicy = undefined;
    await runSpawn();
    expect(roleShadowEvents()).toHaveLength(0);
  });
});
