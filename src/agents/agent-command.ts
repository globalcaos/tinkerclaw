import {
  formatThinkingLevels,
  isThinkingLevelSupported,
  listThinkingLevels,
  normalizeThinkLevel,
  normalizeVerboseLevel,
  resolveSupportedThinkingLevel,
  type VerboseLevel,
} from "../auto-reply/thinking.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { CliDeps } from "../cli/deps.types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { loadAreaView, loadChains } from "../gateway/tab-chain-contract.js";
import {
  clearAgentRunContext,
  emitAgentEvent,
  registerAgentRunContext,
} from "../infra/agent-events.js";
import { bridgeReattachFor } from "../infra/bridge-reattach.js";
import { noteCronAutoPick } from "../infra/cron-auto-picks.js";
import { formatErrorMessage } from "../infra/errors.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import { thalamusRouteUnavailable } from "../infra/thalamus-billing.js";
import { modelChoiceOwned, pickOwnedModel } from "../infra/thalamus-call-router.js";
import {
  objectiveForSpawn,
  roleEnforceOn,
  runRoleShadow,
  subagentPairCandidates,
} from "../infra/thalamus-role-shadow.js";
import { pickByShare } from "../infra/thalamus-share-pick.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { filterInboundText } from "../secret-keeper/api.js";
import { applyVerboseOverride } from "../sessions/level-overrides.js";
import { applyModelOverrideToSessionEntry } from "../sessions/model-overrides.js";
import { resolveSendPolicy } from "../sessions/send-policy.js";
import { toGptBoardKey } from "../shared/gpt-runtime.js";
import { normalizeOptionalString } from "../shared/string-coerce.js";
import { isReadOnlyToolSet } from "../shared/thalamus-advisor.js";
import {
  codeRuleOn,
  codeSessionMarked,
  codeWaitText,
  isCodeGradeKey,
  isCodeWork,
  markCodeSession,
  codeKeys,
  quotaShareOn,
} from "../shared/thalamus-code-rule.js";
import { rolePair, taskRoute } from "../shared/thalamus-role-routing.js";
import { sanitizeForLog } from "../terminal/ansi.js";
import { createTrajectoryRuntimeRecorder } from "../trajectory/runtime.js";
import { resolveMessageChannel } from "../utils/message-channel.js";
import { resolveAgentRuntimeConfig } from "./agent-runtime-config.js";
import {
  listAgentIds,
  resolveAgentDir,
  resolveEffectiveModelFallbacks,
  resolveSessionAgentId,
  resolveAgentSkillsFilter,
  resolveAgentWorkspaceDir,
} from "./agent-scope.js";
import { clearSessionAuthProfileOverride } from "./auth-profiles/session-override.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import {
  persistSessionEntry as persistSessionEntryBase,
  prependInternalEventContext,
  resolveAcpPromptBody,
  resolveInternalEventTranscriptBody,
} from "./command/attempt-execution.shared.js";
import { resolveAgentRunContext } from "./command/run-context.js";
import { resolveSession } from "./command/session.js";
import type { AgentCommandIngressOpts, AgentCommandOpts } from "./command/types.js";
import { DEFAULT_MODEL, DEFAULT_PROVIDER } from "./defaults.js";
import { chooseAutoEffort } from "./effort-allocator.js";
import { classifyEmbeddedPiRunResultForModelFallback } from "./embedded-agent-runner/result-fallback-classifier.js";
import { AGENT_LANE_SUBAGENT } from "./lanes.js";
import { LiveSessionModelSwitchError } from "./live-model-switch.js";
import { LOCAL_MODEL_HOST_DOWN_COPY, resolveLocalModelHostState } from "./local-model-host.js";
import { loadModelCatalog } from "./model-catalog.js";
import { runWithModelFallback } from "./model-fallback.js";
import {
  buildAllowedModelSet,
  modelKey,
  normalizeModelRef,
  parseModelRef,
  resolveConfiguredModelRef,
  resolveDefaultModelForAgent,
  resolveSubagentConfiguredModelSelection,
  resolveThinkingDefault,
} from "./model-selection.js";
import { approvedSessionPaidModel } from "./paid-model-admission.js";
import { resolveProviderIdForAuth } from "./provider-auth-aliases.js";
import { normalizeSpawnedRunMetadata } from "./spawned-context.js";
import { resolveAgentTimeoutMs } from "./timeout.js";
import { ensureAgentWorkspace } from "./workspace.js";

const log = createSubsystemLogger("agents/agent-command");
type AttemptExecutionRuntime = typeof import("./command/attempt-execution.runtime.js");
type AgentAttemptResult = Awaited<ReturnType<AttemptExecutionRuntime["runAgentAttempt"]>>;
type AcpManagerRuntime = typeof import("../acp/control-plane/manager.js");
type AcpPolicyRuntime = typeof import("../acp/policy.js");
type AcpRuntimeErrorsRuntime = typeof import("../acp/runtime/errors.js");
type AcpSessionIdentifiersRuntime = typeof import("../acp/runtime/session-identifiers.js");
type DeliveryRuntime = typeof import("./command/delivery.runtime.js");
type SessionStoreRuntime = typeof import("./command/session-store.runtime.js");
type CliCompactionRuntime = typeof import("./command/cli-compaction.js");
type TranscriptResolveRuntime = typeof import("../config/sessions/transcript-resolve.runtime.js");
type CliDepsRuntime = typeof import("../cli/deps.js");
type ExecDefaultsRuntime = typeof import("./exec-defaults.js");
type SkillsRuntime = typeof import("./skills.js");
type SkillsFilterRuntime = typeof import("./skills/filter.js");
type SkillsRefreshStateRuntime = typeof import("./skills/refresh-state.js");
type SkillsRemoteRuntime = typeof import("../infra/skills-remote.js");

let attemptExecutionRuntimePromise: Promise<AttemptExecutionRuntime> | undefined;
let acpManagerRuntimePromise: Promise<AcpManagerRuntime> | undefined;
let acpPolicyRuntimePromise: Promise<AcpPolicyRuntime> | undefined;
let acpRuntimeErrorsRuntimePromise: Promise<AcpRuntimeErrorsRuntime> | undefined;
let acpSessionIdentifiersRuntimePromise: Promise<AcpSessionIdentifiersRuntime> | undefined;
let deliveryRuntimePromise: Promise<DeliveryRuntime> | undefined;
let sessionStoreRuntimePromise: Promise<SessionStoreRuntime> | undefined;
let cliCompactionRuntimePromise: Promise<CliCompactionRuntime> | undefined;
let transcriptResolveRuntimePromise: Promise<TranscriptResolveRuntime> | undefined;
let cliDepsRuntimePromise: Promise<CliDepsRuntime> | undefined;
let execDefaultsRuntimePromise: Promise<ExecDefaultsRuntime> | undefined;
let skillsRuntimePromise: Promise<SkillsRuntime> | undefined;
let skillsFilterRuntimePromise: Promise<SkillsFilterRuntime> | undefined;
let skillsRefreshStateRuntimePromise: Promise<SkillsRefreshStateRuntime> | undefined;
let skillsRemoteRuntimePromise: Promise<SkillsRemoteRuntime> | undefined;

function loadAttemptExecutionRuntime(): Promise<AttemptExecutionRuntime> {
  attemptExecutionRuntimePromise ??= import("./command/attempt-execution.runtime.js");
  return attemptExecutionRuntimePromise;
}

function loadAcpManagerRuntime(): Promise<AcpManagerRuntime> {
  acpManagerRuntimePromise ??= import("../acp/control-plane/manager.js");
  return acpManagerRuntimePromise;
}

function loadAcpPolicyRuntime(): Promise<AcpPolicyRuntime> {
  acpPolicyRuntimePromise ??= import("../acp/policy.js");
  return acpPolicyRuntimePromise;
}

function loadAcpRuntimeErrorsRuntime(): Promise<AcpRuntimeErrorsRuntime> {
  acpRuntimeErrorsRuntimePromise ??= import("../acp/runtime/errors.js");
  return acpRuntimeErrorsRuntimePromise;
}

function loadAcpSessionIdentifiersRuntime(): Promise<AcpSessionIdentifiersRuntime> {
  acpSessionIdentifiersRuntimePromise ??= import("../acp/runtime/session-identifiers.js");
  return acpSessionIdentifiersRuntimePromise;
}

function loadDeliveryRuntime(): Promise<DeliveryRuntime> {
  deliveryRuntimePromise ??= import("./command/delivery.runtime.js");
  return deliveryRuntimePromise;
}

function loadSessionStoreRuntime(): Promise<SessionStoreRuntime> {
  sessionStoreRuntimePromise ??= import("./command/session-store.runtime.js");
  return sessionStoreRuntimePromise;
}

function loadCliCompactionRuntime(): Promise<CliCompactionRuntime> {
  cliCompactionRuntimePromise ??= import("./command/cli-compaction.js");
  return cliCompactionRuntimePromise;
}

function loadTranscriptResolveRuntime(): Promise<TranscriptResolveRuntime> {
  transcriptResolveRuntimePromise ??= import("../config/sessions/transcript-resolve.runtime.js");
  return transcriptResolveRuntimePromise;
}

function loadCliDepsRuntime(): Promise<CliDepsRuntime> {
  cliDepsRuntimePromise ??= import("../cli/deps.js");
  return cliDepsRuntimePromise;
}

function loadExecDefaultsRuntime(): Promise<ExecDefaultsRuntime> {
  execDefaultsRuntimePromise ??= import("./exec-defaults.js");
  return execDefaultsRuntimePromise;
}

function loadSkillsRuntime(): Promise<SkillsRuntime> {
  skillsRuntimePromise ??= import("./skills.js");
  return skillsRuntimePromise;
}

function loadSkillsFilterRuntime(): Promise<SkillsFilterRuntime> {
  skillsFilterRuntimePromise ??= import("./skills/filter.js");
  return skillsFilterRuntimePromise;
}

function loadSkillsRefreshStateRuntime(): Promise<SkillsRefreshStateRuntime> {
  skillsRefreshStateRuntimePromise ??= import("./skills/refresh-state.js");
  return skillsRefreshStateRuntimePromise;
}

function loadSkillsRemoteRuntime(): Promise<SkillsRemoteRuntime> {
  skillsRemoteRuntimePromise ??= import("../infra/skills-remote.js");
  return skillsRemoteRuntimePromise;
}

async function resolveAgentCommandDeps(deps: CliDeps | undefined): Promise<CliDeps> {
  if (deps) {
    return deps;
  }
  const { createDefaultDeps } = await loadCliDepsRuntime();
  return createDefaultDeps();
}

type PersistSessionEntryParams = {
  sessionStore: Record<string, SessionEntry>;
  sessionKey: string;
  storePath: string;
  entry: SessionEntry;
};

type OverrideFieldClearedByDelete =
  | "providerOverride"
  | "modelOverride"
  | "authProfileOverride"
  | "authProfileOverrideSource"
  | "authProfileOverrideCompactionCount"
  | "fallbackNoticeSelectedModel"
  | "fallbackNoticeActiveModel"
  | "fallbackNoticeReason"
  | "claudeCliSessionId";

const OVERRIDE_FIELDS_CLEARED_BY_DELETE: OverrideFieldClearedByDelete[] = [
  "providerOverride",
  "modelOverride",
  "authProfileOverride",
  "authProfileOverrideSource",
  "authProfileOverrideCompactionCount",
  "fallbackNoticeSelectedModel",
  "fallbackNoticeActiveModel",
  "fallbackNoticeReason",
  "claudeCliSessionId",
];

const OVERRIDE_VALUE_MAX_LENGTH = 256;

async function persistSessionEntry(params: PersistSessionEntryParams): Promise<void> {
  await persistSessionEntryBase({
    ...params,
    clearedFields: OVERRIDE_FIELDS_CLEARED_BY_DELETE,
  });
}

function containsControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code === undefined) {
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function normalizeExplicitOverrideInput(raw: string, kind: "provider" | "model"): string {
  const trimmed = raw.trim();
  const label = kind === "provider" ? "Provider" : "Model";
  if (!trimmed) {
    throw new Error(`${label} override must be non-empty.`);
  }
  if (trimmed.length > OVERRIDE_VALUE_MAX_LENGTH) {
    throw new Error(`${label} override exceeds ${String(OVERRIDE_VALUE_MAX_LENGTH)} characters.`);
  }
  if (containsControlCharacters(trimmed)) {
    throw new Error(`${label} override contains invalid control characters.`);
  }
  return trimmed;
}

async function prepareAgentCommandExecution(
  opts: AgentCommandOpts & { senderIsOwner: boolean },
  runtime: RuntimeEnv,
) {
  const isRawModelRun = opts.modelRun === true || opts.promptMode === "none";
  const message = opts.message ?? "";
  if (!message.trim()) {
    throw new Error("Message (--message) is required");
  }
  if (!opts.to && !opts.sessionId && !opts.sessionKey && !opts.agentId) {
    throw new Error("Pass --to <E.164>, --session-id, or --agent to choose a session");
  }

  const { cfg } = await resolveAgentRuntimeConfig(runtime, {
    runtimeTargetsChannelSecrets: opts.deliver === true,
  });
  const normalizedSpawned = normalizeSpawnedRunMetadata({
    spawnedBy: opts.spawnedBy,
    groupId: opts.groupId,
    groupChannel: opts.groupChannel,
    groupSpace: opts.groupSpace,
    workspaceDir: opts.workspaceDir,
  });
  const agentIdOverrideRaw = opts.agentId?.trim();
  const agentIdOverride = agentIdOverrideRaw ? normalizeAgentId(agentIdOverrideRaw) : undefined;
  if (agentIdOverride) {
    const knownAgents = listAgentIds(cfg);
    if (!knownAgents.includes(agentIdOverride)) {
      throw new Error(
        `Unknown agent id "${agentIdOverrideRaw}". Use "${formatCliCommand("openclaw agents list")}" to see configured agents.`,
      );
    }
  }
  if (agentIdOverride && opts.sessionKey) {
    const sessionAgentId = resolveAgentIdFromSessionKey(opts.sessionKey);
    if (sessionAgentId !== agentIdOverride) {
      throw new Error(
        `Agent id "${agentIdOverrideRaw}" does not match session key agent "${sessionAgentId}".`,
      );
    }
  }
  const agentCfg = cfg.agents?.defaults;
  const configuredModel = resolveConfiguredModelRef({
    cfg,
    defaultProvider: DEFAULT_PROVIDER,
    defaultModel: DEFAULT_MODEL,
  });
  const thinkingLevelsHint = formatThinkingLevels(configuredModel.provider, configuredModel.model);

  const thinkOverride = normalizeThinkLevel(opts.thinking);
  const thinkOnce = normalizeThinkLevel(opts.thinkingOnce);
  if (opts.thinking && !thinkOverride) {
    throw new Error(`Invalid thinking level. Use one of: ${thinkingLevelsHint}.`);
  }
  if (opts.thinkingOnce && !thinkOnce) {
    throw new Error(`Invalid one-shot thinking level. Use one of: ${thinkingLevelsHint}.`);
  }

  const verboseOverride = normalizeVerboseLevel(opts.verbose);
  if (opts.verbose && !verboseOverride) {
    throw new Error('Invalid verbose level. Use "on", "full", or "off".');
  }

  const laneRaw = normalizeOptionalString(opts.lane) ?? "";
  const subagentLane: string = AGENT_LANE_SUBAGENT;
  const isSubagentLane = laneRaw === subagentLane;
  const timeoutSecondsRaw =
    opts.timeout !== undefined ? Number.parseInt(opts.timeout, 10) : isSubagentLane ? 0 : undefined;
  if (
    timeoutSecondsRaw !== undefined &&
    (Number.isNaN(timeoutSecondsRaw) || timeoutSecondsRaw < 0)
  ) {
    throw new Error("--timeout must be a non-negative integer (seconds; 0 means no timeout)");
  }
  const timeoutMs = resolveAgentTimeoutMs({
    cfg,
    overrideSeconds: timeoutSecondsRaw,
  });

  const sessionResolution = resolveSession({
    cfg,
    to: opts.to,
    sessionId: opts.sessionId,
    sessionKey: opts.sessionKey,
    agentId: agentIdOverride,
  });

  const {
    sessionId,
    sessionKey,
    sessionEntry: sessionEntryRaw,
    sessionStore,
    storePath,
    isNewSession,
    persistedThinking,
    persistedVerbose,
  } = sessionResolution;
  const sessionAgentId =
    agentIdOverride ??
    resolveSessionAgentId({
      sessionKey: sessionKey ?? opts.sessionKey?.trim(),
      config: cfg,
    });
  const outboundSession = buildOutboundSessionContext({
    cfg,
    agentId: sessionAgentId,
    sessionKey,
  });
  // Internal callers (for example subagent spawns) may pin workspace inheritance.
  const workspaceDirRaw =
    normalizedSpawned.workspaceDir ?? resolveAgentWorkspaceDir(cfg, sessionAgentId);
  const agentDir = resolveAgentDir(cfg, sessionAgentId);
  const workspace = await ensureAgentWorkspace({
    dir: workspaceDirRaw,
    ensureBootstrapFiles: !agentCfg?.skipBootstrap,
  });
  const workspaceDir = workspace.dir;
  const runId = opts.runId?.trim() || sessionId;
  const { getAcpSessionManager } = await loadAcpManagerRuntime();
  const acpManager = getAcpSessionManager();
  const acpResolution = sessionKey
    ? acpManager.resolveSession({
        cfg,
        sessionKey,
      })
    : null;
  const body =
    !isRawModelRun && acpResolution?.kind === "ready"
      ? resolveAcpPromptBody(message, opts.internalEvents)
      : prependInternalEventContext(message, opts.internalEvents);
  const transcriptBody =
    opts.transcriptMessage ?? resolveInternalEventTranscriptBody(message, opts.internalEvents);

  return {
    body,
    transcriptBody,
    cfg,
    normalizedSpawned,
    agentCfg,
    thinkOverride,
    thinkOnce,
    verboseOverride,
    timeoutMs,
    sessionId,
    sessionKey,
    sessionEntry: sessionEntryRaw,
    sessionStore,
    storePath,
    isNewSession,
    persistedThinking,
    persistedVerbose,
    sessionAgentId,
    outboundSession,
    workspaceDir,
    agentDir,
    runId,
    acpManager,
    acpResolution,
  };
}

async function agentCommandInternal(
  opts: AgentCommandOpts & { senderIsOwner: boolean },
  runtime: RuntimeEnv = defaultRuntime,
  deps?: CliDeps,
) {
  const resolvedDeps = await resolveAgentCommandDeps(deps);
  const isRawModelRun = opts.modelRun === true || opts.promptMode === "none";
  const prepared = await prepareAgentCommandExecution(opts, runtime);
  const {
    body,
    transcriptBody,
    cfg,
    normalizedSpawned,
    agentCfg,
    thinkOverride,
    thinkOnce,
    verboseOverride,
    timeoutMs,
    sessionId,
    sessionKey,
    sessionStore,
    storePath,
    isNewSession,
    persistedThinking,
    persistedVerbose,
    sessionAgentId,
    outboundSession,
    workspaceDir,
    agentDir,
    runId,
    acpManager,
    acpResolution,
  } = prepared;
  let sessionEntry = prepared.sessionEntry;

  try {
    if (opts.deliver === true) {
      const sendPolicy = resolveSendPolicy({
        cfg,
        entry: sessionEntry,
        sessionKey,
        channel: sessionEntry?.channel,
        chatType: sessionEntry?.chatType,
      });
      if (sendPolicy === "deny") {
        throw new Error("send blocked by session policy");
      }
    }

    if (!isRawModelRun && acpResolution?.kind === "stale") {
      throw acpResolution.error;
    }

    if (!isRawModelRun && acpResolution?.kind === "ready" && sessionKey) {
      const attemptExecutionRuntime = await loadAttemptExecutionRuntime();
      const startedAt = Date.now();
      registerAgentRunContext(runId, {
        sessionKey,
      });
      attemptExecutionRuntime.emitAcpLifecycleStart({ runId, startedAt });

      const visibleTextAccumulator = attemptExecutionRuntime.createAcpVisibleTextAccumulator();
      let stopReason: string | undefined;
      try {
        const {
          resolveAcpAgentPolicyError,
          resolveAcpDispatchPolicyError,
          resolveAcpExplicitTurnPolicyError,
        } = await loadAcpPolicyRuntime();
        const turnPolicyError =
          opts.acpTurnSource === "manual_spawn"
            ? resolveAcpExplicitTurnPolicyError(cfg)
            : resolveAcpDispatchPolicyError(cfg);
        if (turnPolicyError) {
          throw turnPolicyError;
        }
        const acpAgent = normalizeAgentId(
          acpResolution.meta.agent || resolveAgentIdFromSessionKey(sessionKey),
        );
        const agentPolicyError = resolveAcpAgentPolicyError(cfg, acpAgent);
        if (agentPolicyError) {
          throw agentPolicyError;
        }

        await acpManager.runTurn({
          cfg,
          sessionKey,
          text: body,
          mode: "prompt",
          requestId: runId,
          signal: opts.abortSignal,
          onEvent: (event) => {
            if (event.type === "done") {
              stopReason = event.stopReason;
              return;
            }
            if (event.type !== "text_delta") {
              return;
            }
            if (event.stream && event.stream !== "output") {
              return;
            }
            if (!event.text) {
              return;
            }
            const visibleUpdate = visibleTextAccumulator.consume(event.text);
            if (!visibleUpdate) {
              return;
            }
            attemptExecutionRuntime.emitAcpAssistantDelta({
              runId,
              text: visibleUpdate.text,
              delta: visibleUpdate.delta,
            });
          },
        });
      } catch (error) {
        const { toAcpRuntimeError } = await loadAcpRuntimeErrorsRuntime();
        const acpError = toAcpRuntimeError({
          error,
          fallbackCode: "ACP_TURN_FAILED",
          fallbackMessage: "ACP turn failed before completion.",
        });
        attemptExecutionRuntime.emitAcpLifecycleError({
          runId,
          message: acpError.message,
        });
        throw acpError;
      }

      attemptExecutionRuntime.emitAcpLifecycleEnd({
        runId,
        answered: visibleTextAccumulator.finalize() !== "" && stopReason !== "cancelled",
      });

      const finalTextRaw = visibleTextAccumulator.finalizeRaw();
      const finalText = visibleTextAccumulator.finalize();
      try {
        const { resolveAcpSessionCwd } = await loadAcpSessionIdentifiersRuntime();
        sessionEntry = await attemptExecutionRuntime.persistAcpTurnTranscript({
          body,
          transcriptBody,
          finalText: finalTextRaw,
          sessionId,
          sessionKey,
          sessionEntry,
          sessionStore,
          storePath,
          sessionAgentId,
          threadId: opts.threadId,
          sessionCwd: resolveAcpSessionCwd(acpResolution.meta) ?? workspaceDir,
        });
      } catch (error) {
        log.warn(
          `ACP transcript persistence failed for ${sessionKey}: ${formatErrorMessage(error)}`,
        );
      }

      const result = attemptExecutionRuntime.buildAcpResult({
        payloadText: finalText,
        startedAt,
        stopReason,
        abortSignal: opts.abortSignal,
      });
      const payloads = result.payloads;
      const { deliverAgentCommandResult } = await loadDeliveryRuntime();

      return await deliverAgentCommandResult({
        cfg,
        deps: resolvedDeps,
        runtime,
        opts,
        outboundSession,
        sessionEntry,
        result,
        payloads,
      });
    }

    // FORK 2026-06-14 (bible §5.84 Drop 3): on TRUE Auto (no explicit/persisted pick) for a
    // primary :main turn, the fluid allocator chooses a concrete level — annealed exploration +
    // surplus-scaled aggressiveness. An explicit slider/`/think`/persisted level always wins (it
    // short-circuits the `??` chain before the allocator runs). Subagents (their effort comes from
    // the spawn's `thinking`) and cron/heartbeat keys are excluded by the :main / :subagent guard.
    const autoEffort =
      !thinkOnce &&
      !thinkOverride &&
      !persistedThinking &&
      !!sessionKey &&
      // FORK 2026-06-18 (bible §5.84 Drop 3): fire the Auto allocator for PRIMARY
      // interactive turns — the CLI/main key (agent:<id>:main) AND every webchat Tinker
      // tab (agent:<id>:tinker:<tabId>). The old `endsWith(":main")` test silently
      // excluded every Tinker tab (keys end in :tinker:<tabId>), so Auto NEVER fired in
      // the UI and every turn fell back to the default thinking budget. The (main|tinker)
      // allowlist still excludes subagent (:subagent:), cron, and heartbeat keys.
      /^agent:[^:]+:(?:main|tinker)(?::|$)/.test(sessionKey)
        ? chooseAutoEffort({ prompt: opts.message ?? "", sessionKey })
        : undefined;
    let resolvedThinkLevel = thinkOnce ?? thinkOverride ?? persistedThinking ?? autoEffort;
    const resolvedVerboseLevel =
      verboseOverride ?? persistedVerbose ?? (agentCfg?.verboseDefault as VerboseLevel | undefined);

    if (sessionKey) {
      registerAgentRunContext(runId, {
        sessionKey,
        verboseLevel: resolvedVerboseLevel,
      });
    }

    const [{ getSkillsSnapshotVersion, shouldRefreshSnapshotForVersion }, { matchesSkillFilter }] =
      await Promise.all([loadSkillsRefreshStateRuntime(), loadSkillsFilterRuntime()]);
    const skillsSnapshotVersion = getSkillsSnapshotVersion(workspaceDir);
    const skillFilter = resolveAgentSkillsFilter(cfg, sessionAgentId);
    const currentSkillsSnapshot = sessionEntry?.skillsSnapshot;
    const shouldRefreshSkillsSnapshot =
      !currentSkillsSnapshot ||
      shouldRefreshSnapshotForVersion(currentSkillsSnapshot.version, skillsSnapshotVersion) ||
      !matchesSkillFilter(currentSkillsSnapshot.skillFilter, skillFilter);
    const needsSkillsSnapshot = isNewSession || shouldRefreshSkillsSnapshot;
    const skillsSnapshot = needsSkillsSnapshot
      ? await (async () => {
          const [
            { buildWorkspaceSkillSnapshot },
            { getRemoteSkillEligibility },
            { canExecRequestNode },
          ] = await Promise.all([
            loadSkillsRuntime(),
            loadSkillsRemoteRuntime(),
            loadExecDefaultsRuntime(),
          ]);
          return buildWorkspaceSkillSnapshot(workspaceDir, {
            config: cfg,
            eligibility: {
              remote: getRemoteSkillEligibility({
                advertiseExecNode: canExecRequestNode({
                  cfg,
                  sessionEntry,
                  sessionKey,
                  agentId: sessionAgentId,
                }),
              }),
            },
            snapshotVersion: skillsSnapshotVersion,
            skillFilter,
            agentId: sessionAgentId,
          });
        })()
      : currentSkillsSnapshot;

    if (skillsSnapshot && sessionStore && sessionKey && needsSkillsSnapshot) {
      const now = Date.now();
      const current = sessionEntry ?? {
        sessionId,
        updatedAt: now,
        sessionStartedAt: now,
      };
      const next: SessionEntry = {
        ...current,
        sessionId,
        updatedAt: now,
        sessionStartedAt: current.sessionStartedAt ?? now,
        skillsSnapshot,
      };
      await persistSessionEntry({
        sessionStore,
        sessionKey,
        storePath,
        entry: next,
      });
      sessionEntry = next;
    }

    // Persist explicit /command overrides to the session store when we have a key.
    if (sessionStore && sessionKey) {
      const now = Date.now();
      const entry = sessionStore[sessionKey] ??
        sessionEntry ?? { sessionId, updatedAt: now, sessionStartedAt: now };
      const next: SessionEntry = {
        ...entry,
        sessionId,
        updatedAt: now,
        sessionStartedAt: entry.sessionStartedAt ?? now,
        lastInteractionAt: now,
      };
      if (thinkOverride) {
        next.thinkingLevel = thinkOverride;
      }
      applyVerboseOverride(next, verboseOverride);
      await persistSessionEntry({
        sessionStore,
        sessionKey,
        storePath,
        entry: next,
      });
      sessionEntry = next;
    }

    const configuredDefaultRef = resolveDefaultModelForAgent({
      cfg,
      agentId: sessionAgentId,
    });
    const { provider: defaultProvider, model: defaultModel } = normalizeModelRef(
      configuredDefaultRef.provider,
      configuredDefaultRef.model,
    );
    let provider = defaultProvider;
    let model = defaultModel;
    const hasAllowlist = agentCfg?.models && Object.keys(agentCfg.models).length > 0;
    const hasStoredOverride = Boolean(
      sessionEntry?.modelOverride || sessionEntry?.providerOverride,
    );
    let storedModelOverrideSource = hasStoredOverride
      ? sessionEntry?.modelOverrideSource
      : undefined;
    const explicitProviderOverride =
      typeof opts.provider === "string"
        ? normalizeExplicitOverrideInput(opts.provider, "provider")
        : undefined;
    const explicitModelOverride =
      typeof opts.model === "string"
        ? normalizeExplicitOverrideInput(opts.model, "model")
        : undefined;
    const hasExplicitRunOverride = Boolean(explicitProviderOverride || explicitModelOverride);
    if (hasExplicitRunOverride && opts.allowModelOverride !== true) {
      throw new Error("Model override is not authorized for this caller.");
    }
    const needsModelCatalog = Boolean(hasAllowlist);
    let allowedModelKeys = new Set<string>();
    let allowedModelCatalog: Awaited<ReturnType<typeof loadModelCatalog>> = [];
    let modelCatalog: Awaited<ReturnType<typeof loadModelCatalog>> | null = null;
    let allowAnyModel = !hasAllowlist;

    if (needsModelCatalog) {
      modelCatalog = await loadModelCatalog({ config: cfg });
      const allowed = buildAllowedModelSet({
        cfg,
        catalog: modelCatalog,
        defaultProvider,
        defaultModel,
        agentId: sessionAgentId,
      });
      allowedModelKeys = allowed.allowedKeys;
      allowedModelCatalog = allowed.allowedCatalog;
      allowAnyModel = allowed.allowAny ?? false;
    }

    // FORK 2026-12-25 (bug-log `resume-on-another-model`): recovery's run goes on with the cut turn on the model that turn ran on
    // (opts.resumeModel, read by the gateway from its own store). A GPT turn came back on Opus because the session's pin said Opus.
    // Neither the pin nor the quota share re-picks this one run; a model this agent may not use is not taken.
    const resumeRef =
      opts.resumeModel && !hasExplicitRunOverride
        ? normalizeModelRef(opts.resumeModel.provider, opts.resumeModel.model)
        : undefined;
    const keepsRunModel = Boolean(
      resumeRef &&
      (allowAnyModel || allowedModelKeys.has(modelKey(resumeRef.provider, resumeRef.model))),
    );

    const spawnSite =
      sessionEntry?.thalamusSpawnSite ??
      (sessionEntry?.spawnDepth &&
      !resolveSubagentConfiguredModelSelection({ cfg, agentId: sessionAgentId })
        ? "subagent"
        : undefined);
    const managedSpawn =
      !hasExplicitRunOverride &&
      !keepsRunModel &&
      storedModelOverrideSource === "auto" &&
      spawnSite &&
      (sessionEntry?.thalamusSpawnSite || modelChoiceOwned(spawnSite));
    // CODE RUNS ON OPUS OR ASTRA (2026-12-21, owner order; src/shared/thalamus-code-rule.ts). A code run of a managed
    // spawn, or of a session an agent pinned, stays on the one it is on while that one has subscription room; else the
    // quota share picks. Never Sol, Terra, Grok or Sonnet. When neither can run, the run waits and says so.
    // FORK 2026-12-18 (src/shared/thalamus-advisor.ts): a run whose tools are read-only is an advisor, never code labour.
    const advisor = isReadOnlyToolSet(opts.toolsAllow);
    const codeRun =
      !hasExplicitRunOverride &&
      !keepsRunModel &&
      !advisor &&
      codeRuleOn() &&
      Boolean(managedSpawn || sessionEntry?.modelOverrideBy === "agent") &&
      Boolean(sessionKey) &&
      (isCodeWork(opts.message ?? body) || codeSessionMarked(sessionKey));
    if (codeRun && sessionEntry && sessionStore && sessionKey) {
      markCodeSession(sessionKey);
      const current = modelKey(
        sessionEntry.providerOverride?.trim() || defaultProvider,
        sessionEntry.modelOverride || defaultModel,
      );
      const allowed = (key: string) => allowAnyModel || allowedModelKeys.has(key);
      if (
        !isCodeGradeKey(current) ||
        thalamusRouteUnavailable(cfg, current, true, Date.now()) ||
        !allowed(current)
      ) {
        const pick = pickByShare({
          // A running child: the reserve is kept for exactly this (2026-12-25 review B1).
          reserve: false,
          cfg,
          keys: codeKeys(),
          role: "worker",
          promptText: opts.message ?? body,
          allowed,
        });
        if ("none" in pick) {
          throw new Error(`${codeWaitText(pick.none)}; send it again when a seat has room.`);
        }
        const ref = parseModelRef(pick.key, defaultProvider);
        if (ref) {
          const { updated } = applyModelOverrideToSessionEntry({
            entry: sessionEntry,
            selection: ref,
            selectionSource: "auto",
          });
          if (!thinkOnce && !thinkOverride && pick.effort) {
            resolvedThinkLevel = normalizeThinkLevel(pick.effort);
          }
          noteCronAutoPick(sessionKey, {
            key: pick.key,
            effort: pick.effort ?? "",
            reason: `code share: ${pick.why} (was ${current})`,
            kind: "quota-share",
          });
          console.log(
            `[thalamus-auto] code session=${sessionKey} from=${current} chose=${pick.key} switch=quota-share ${pick.why}`,
          );
          if (updated)
            await persistSessionEntry({ sessionStore, sessionKey, storePath, entry: sessionEntry });
        }
      }
    } else if (managedSpawn && spawnSite && sessionEntry && sessionStore && sessionKey) {
      const role =
        spawnSite === "subagent" && (sessionEntry.spawnDepth ?? 1) <= 1 ? "worker" : "slave";
      const current = modelKey(
        sessionEntry.providerOverride?.trim() || defaultProvider,
        sessionEntry.modelOverride ?? "",
      );
      // Marked work has already gone through codeRun above. A read-only reviewer keeps its
      // requested model even if the review prompt itself resembles a closed extraction.
      const currentPair = advisor
        ? undefined
        : (taskRoute(role, opts.message ?? body, { previousModel: current })?.pair ??
          rolePair(role));
      if (
        // An orchestrate leaf keeps the model it was priced to (2026-12-21): a cheap lookup is not moved to Astra max.
        (spawnSite === "subagent" &&
          currentPair &&
          !currentPair.includes(toGptBoardKey(current))) ||
        thalamusRouteUnavailable(cfg, current, true, Date.now()) ||
        (!allowAnyModel && !allowedModelKeys.has(current))
      ) {
        if (advisor) throw new Error("The requested read-only review model is unavailable.");
        // A child already running: the five-hour reserve is kept for exactly this, so it does not bind the re-pick.
        const replacement = pickOwnedModel(spawnSite, {
          prompt: opts.message ?? body,
          previousModel: current,
          role,
          reserve: false,
        });
        const ref = replacement && parseModelRef(replacement.model, defaultProvider);
        if (!ref || (!allowAnyModel && !allowedModelKeys.has(modelKey(ref.provider, ref.model)))) {
          throw new Error("No eligible subscription model for this subagent.");
        }
        const { updated } = applyModelOverrideToSessionEntry({
          entry: sessionEntry,
          selection: ref,
          selectionSource: "auto",
        });
        if (!thinkOnce && !thinkOverride && replacement?.thinking) {
          resolvedThinkLevel = normalizeThinkLevel(replacement.thinking);
        }
        if (updated)
          await persistSessionEntry({ sessionStore, sessionKey, storePath, entry: sessionEntry });
      }
    }

    // FORK 2026-12-13 — ROLE POLICY SHADOW (src/infra/thalamus-role-shadow.ts). The live block above calls a spawn a
    // worker at depth 1 and a slave deeper; the owner-approved policy decides by responsibility (owns an objective, or
    // a closed spec with a mechanical check). Shadow records both picks once per run for spawns whose spawner chain
    // leads to a ticket created after `thalamus.rolePolicy.shadowSince` (the ticket's birth, never the child's start:
    // a new child of an old ticket is not a new ticket; a headless spawn with no asking chat has no known owner and is
    // not recorded), and
    // changes nothing. Only `enforce` (off by default) moves the spawn to the policy pick, through the same override
    // path as the live replacement, and sets its effort unless the spawn pinned one. A model named at the spawn is a
    // pin. The live effort is read before the default and the fallback below, so it is labelled `pre-directive`.
    if (spawnSite && sessionEntry && sessionKey) {
      const spawnEntry = sessionEntry;
      const explicitRef = explicitModelOverride
        ? parseModelRef(explicitModelOverride, explicitProviderOverride ?? defaultProvider)
        : undefined;
      const liveRef = explicitRef
        ? modelKey(explicitRef.provider, explicitRef.model)
        : sessionEntry.modelOverride?.trim()
          ? modelKey(
              sessionEntry.providerOverride?.trim() || defaultProvider,
              sessionEntry.modelOverride.trim(),
            )
          : modelKey(defaultProvider, defaultModel);
      const pinned =
        hasExplicitRunOverride || (hasStoredOverride && storedModelOverrideSource !== "auto");
      const shadow = runRoleShadow({
        cfg,
        site: "subagent",
        sessionKey,
        objective: () =>
          objectiveForSpawn(
            { view: loadAreaView(), chains: loadChains() },
            sessionStore,
            spawnEntry.chatSessionKey ??
              normalizedSpawned.spawnedBy ??
              spawnEntry.spawnedBy ??
              spawnEntry.parentSessionKey,
          ),
        turnKey: runId,
        runId,
        hints: () => ({
          site: "subagent",
          spawnDepth: spawnEntry.spawnDepth,
          subagentRole: spawnEntry.subagentRole,
          label: spawnEntry.label,
          task: opts.message ?? body,
        }),
        pin: pinned ? { model: liveRef, effort: resolvedThinkLevel ?? null } : null,
        candidatesFor: (pair) =>
          subagentPairCandidates(cfg, pair, (key) => allowAnyModel || allowedModelKeys.has(key)),
        live: { model: liveRef, effort: resolvedThinkLevel ?? null, effortStage: "pre-directive" },
        effortApplies: !thinkOnce && !thinkOverride,
      });
      const enforced = shadow.apply?.candidate;
      // Enforce and no pin, read again here: the hook's answer alone never moves a pick (review B1).
      if (
        enforced &&
        shadow.apply &&
        sessionStore &&
        !pinned &&
        !codeRun &&
        !keepsRunModel &&
        roleEnforceOn(cfg)
      ) {
        const ref =
          enforced.runtimeKey !== liveRef
            ? parseModelRef(enforced.runtimeKey, defaultProvider)
            : undefined;
        if (ref) {
          const { updated } = applyModelOverrideToSessionEntry({
            entry: sessionEntry,
            selection: ref,
            selectionSource: "auto",
          });
          if (updated)
            await persistSessionEntry({ sessionStore, sessionKey, storePath, entry: sessionEntry });
        }
        // The effort too, on the same model as well (review 9): the record says applied only for what runs.
        if (!thinkOnce && !thinkOverride && shadow.apply.effort) {
          resolvedThinkLevel = normalizeThinkLevel(shadow.apply.effort);
        }
      }
    }

    if (sessionEntry && sessionStore && sessionKey && hasStoredOverride) {
      const entry = sessionEntry;
      const overrideProvider = sessionEntry.providerOverride?.trim() || defaultProvider;
      const overrideModel = sessionEntry.modelOverride?.trim();
      if (overrideModel) {
        const normalizedOverride = normalizeModelRef(overrideProvider, overrideModel);
        const key = modelKey(normalizedOverride.provider, normalizedOverride.model);
        if (!allowAnyModel && !allowedModelKeys.has(key)) {
          const { updated } = applyModelOverrideToSessionEntry({
            entry,
            selection: { provider: defaultProvider, model: defaultModel, isDefault: true },
          });
          if (updated) {
            await persistSessionEntry({
              sessionStore,
              sessionKey,
              storePath,
              entry,
            });
          }
        }
      }
    }

    const storedProviderOverride = sessionEntry?.providerOverride?.trim();
    let storedModelOverride = sessionEntry?.modelOverride?.trim();
    if (storedModelOverride) {
      const candidateProvider = storedProviderOverride || defaultProvider;
      const normalizedStored = normalizeModelRef(candidateProvider, storedModelOverride);
      const key = modelKey(normalizedStored.provider, normalizedStored.model);
      if (allowAnyModel || allowedModelKeys.has(key)) {
        // FORK 2026-12-20 (local-model-host.ts): a run resumed after a restart takes this path, not chat.send's.
        const host =
          hasExplicitRunOverride || keepsRunModel
            ? "up"
            : await resolveLocalModelHostState({
                cfg,
                provider: normalizedStored.provider,
                model: normalizedStored.model,
                sessionKey,
                sessionFile: sessionEntry?.sessionFile,
              });
        if (host === "keep-local") {
          throw new Error(
            `${LOCAL_MODEL_HOST_DOWN_COPY}; no cloud model has answered in this chat`,
          );
        }
        if (host === "up") {
          provider = normalizedStored.provider;
          model = normalizedStored.model;
        }
      }
    }
    // A subagent completion can wake the headless requester directly, bypassing chat.send.
    // Re-evaluate each wake without persisting an override or changing the owner's picker.
    const headlessShare =
      sessionKey === "agent:main:orchestrator" &&
      !hasExplicitRunOverride &&
      !keepsRunModel &&
      !hasStoredOverride &&
      process.env.OPENCLAW_THALAMUS_ROUTING !== "off" &&
      quotaShareOn();
    if (headlessShare) {
      const pick = pickByShare({
        cfg,
        keys: rolePair("worker"),
        role: "worker",
        promptText: opts.message ?? body,
        allowed: (key) => allowAnyModel || allowedModelKeys.has(key),
        // The completion wake of a fan-out already running: the five-hour reserve is kept for exactly this.
        reserve: false,
      });
      if ("none" in pick || pick.extraUsage) {
        throw new Error("No eligible subscription model for the headless requester.");
      }
      const ref = parseModelRef(pick.key, defaultProvider);
      if (!ref) throw new Error("Invalid headless requester model.");
      provider = ref.provider;
      model = ref.model;
      // The session's saved effort stands, as it does on every other route (resolvedThinkLevel above).
      if (!thinkOnce && !thinkOverride && !persistedThinking && pick.effort) {
        resolvedThinkLevel = normalizeThinkLevel(pick.effort);
      }
      console.log(
        `[thalamus-auto] session=${sessionKey} role=worker chose=${pick.key} effort=${resolvedThinkLevel ?? "default"} switch=quota-share source=agent-command ${pick.why}`,
      );
    }
    let providerForAuthProfileValidation = provider;
    if (hasExplicitRunOverride) {
      const explicitRef = explicitModelOverride
        ? explicitProviderOverride
          ? normalizeModelRef(explicitProviderOverride, explicitModelOverride)
          : parseModelRef(explicitModelOverride, provider)
        : explicitProviderOverride
          ? normalizeModelRef(explicitProviderOverride, model)
          : null;
      if (!explicitRef) {
        throw new Error("Invalid model override.");
      }
      const explicitKey = modelKey(explicitRef.provider, explicitRef.model);
      if (!allowAnyModel && !allowedModelKeys.has(explicitKey)) {
        throw new Error(
          `Model override "${sanitizeForLog(explicitRef.provider)}/${sanitizeForLog(explicitRef.model)}" is not allowed for agent "${sessionAgentId}".`,
        );
      }
      provider = explicitRef.provider;
      model = explicitRef.model;
    }
    // FORK 2026-12-22 (bug-log `held-turn-on-another-model`): recovery's run goes on with the turn the bridge holds for this
    // chat, so it runs on that turn's model. On Auto each prompt has a model picked for it and the session names none; the run
    // then started on the default model, another provider's in many installs, and the worker stayed frozen. A model the user
    // picked while the turn ran is for the next prompt. This one run does not judge the login the session has stored either.
    if (keepsRunModel && resumeRef) {
      provider = resumeRef.provider;
      model = resumeRef.model;
      console.log(
        `[restart-recovery] session=${sessionKey ?? "?"} goes on with its cut turn on ${provider}/${model}`,
      );
    }
    const held = opts.continueFromTranscript ? bridgeReattachFor(sessionKey) : undefined;
    const heldModel = held?.state === "pending" ? held.runsOn : undefined;
    if (heldModel) {
      provider = heldModel.provider;
      model = heldModel.model;
    }
    if (sessionEntry && !heldModel) {
      const authProfileId = sessionEntry.authProfileOverride;
      if (authProfileId) {
        const entry = sessionEntry;
        const store = ensureAuthProfileStore();
        const profile = store.profiles[authProfileId];
        const profileAuthProvider = profile
          ? resolveProviderIdForAuth(profile.provider, { config: cfg, workspaceDir })
          : undefined;
        const validationAuthProvider = resolveProviderIdForAuth(providerForAuthProfileValidation, {
          config: cfg,
          workspaceDir,
        });
        if (!profile || profileAuthProvider !== validationAuthProvider) {
          if (sessionStore && sessionKey) {
            await clearSessionAuthProfileOverride({
              sessionEntry: entry,
              sessionStore,
              sessionKey,
              storePath,
            });
          }
        }
      }
    }

    if (!resolvedThinkLevel) {
      const catalogForThinking = modelCatalog ?? allowedModelCatalog;
      resolvedThinkLevel = resolveThinkingDefault({
        cfg,
        provider,
        model,
        catalog: catalogForThinking.length > 0 ? catalogForThinking : undefined,
      });
    }
    const catalogForThinking = modelCatalog ?? allowedModelCatalog;
    const thinkingCatalog = catalogForThinking.length > 0 ? catalogForThinking : undefined;
    if (
      !isThinkingLevelSupported({
        provider,
        model,
        level: resolvedThinkLevel,
        catalog: thinkingCatalog,
      })
    ) {
      const explicitThink = Boolean(thinkOnce || thinkOverride);
      const requestedThinkLevel = resolvedThinkLevel;
      const fallbackThinkLevel = resolveSupportedThinkingLevel({
        provider,
        model,
        level: resolvedThinkLevel,
        catalog: thinkingCatalog,
      });
      if (fallbackThinkLevel !== resolvedThinkLevel) {
        const previousThinkLevel = resolvedThinkLevel;
        resolvedThinkLevel = fallbackThinkLevel;
        if (explicitThink) {
          // FORK 2026-12-14: name the profile the check saw. A claude-code profile always holds max
          // (tinker-bridge thinking-budget.ts); five levels means the provider was missing from the
          // ACTIVE plugin registry at this moment (see [registry-swap] in plugins/runtime.ts).
          const offered = listThinkingLevels(provider, model, thinkingCatalog);
          console.error(
            `[agent] thinking level "${requestedThinkLevel}" not supported for ${provider}/${model}; using ${fallbackThinkLevel}. offered=${offered.join(",")} session=${sessionKey ?? "?"}`,
          );
        }
        // An explicit request (spawn --thinking, /think) is never written back downgraded: a
        // transient registry miss would otherwise stick to every later turn of the session.
        // Nor is the level for a held turn's model: the chat's own can be for another one.
        // Nor for a resumed cut turn's model (bug-log `resume-on-another-model`): the chat's pin is not touched.
        if (
          !explicitThink &&
          !heldModel &&
          !keepsRunModel &&
          sessionEntry &&
          sessionStore &&
          sessionKey &&
          sessionEntry.thinkingLevel === previousThinkLevel
        ) {
          const entry = sessionEntry;
          entry.thinkingLevel = fallbackThinkLevel;
          entry.updatedAt = Date.now();
          await persistSessionEntry({
            sessionStore,
            sessionKey,
            storePath,
            entry,
          });
        }
      }
    }
    const { resolveSessionTranscriptFile } = await loadTranscriptResolveRuntime();
    let sessionFile: string | undefined;
    if (sessionStore && sessionKey) {
      const resolvedSessionFile = await resolveSessionTranscriptFile({
        sessionId,
        sessionKey,
        sessionStore,
        storePath,
        sessionEntry,
        agentId: sessionAgentId,
        threadId: opts.threadId,
      });
      sessionFile = resolvedSessionFile.sessionFile;
      sessionEntry = resolvedSessionFile.sessionEntry;
    }
    if (!sessionFile) {
      const resolvedSessionFile = await resolveSessionTranscriptFile({
        sessionId,
        sessionKey: sessionKey ?? sessionId,
        storePath,
        sessionEntry,
        agentId: sessionAgentId,
        threadId: opts.threadId,
      });
      sessionFile = resolvedSessionFile.sessionFile;
      sessionEntry = resolvedSessionFile.sessionEntry;
    }

    const startedAt = Date.now();
    let lifecycleEnded = false;
    const attemptExecutionRuntime = await loadAttemptExecutionRuntime();
    const runContext = resolveAgentRunContext(opts);
    const messageChannel = resolveMessageChannel(
      runContext.messageChannel,
      opts.replyChannel ?? opts.channel,
    );

    let result: AgentAttemptResult;
    let fallbackProvider = provider;
    let fallbackModel = model;
    const MAX_LIVE_SWITCH_RETRIES = 5;
    let liveSwitchRetries = 0;
    const fallbackTrajectoryRecorder = createTrajectoryRuntimeRecorder({
      cfg,
      runId,
      sessionId,
      sessionKey,
      sessionFile,
      provider,
      modelId: model,
      workspaceDir,
    });
    for (;;) {
      try {
        const spawnedBy = normalizedSpawned.spawnedBy ?? sessionEntry?.spawnedBy;
        const effectiveFallbacksOverride = resolveEffectiveModelFallbacks({
          cfg,
          agentId: sessionAgentId,
          hasSessionModelOverride:
            hasExplicitRunOverride || Boolean(storedProviderOverride || storedModelOverride),
          modelOverrideSource: hasExplicitRunOverride ? "user" : storedModelOverrideSource,
        });

        let fallbackAttemptIndex = 0;
        const fallbackResult = await runWithModelFallback<AgentAttemptResult>({
          cfg,
          provider,
          model,
          runId,
          agentDir,
          fallbacksOverride: managedSpawn ? [] : effectiveFallbacksOverride,
          ...(managedSpawn || headlessShare ? { strictSubscription: true } : {}),
          approvedPaidModel: approvedSessionPaidModel(sessionEntry),
          // FORK: onFallbackStep dropped from runWithModelFallback signature in
          // chunk-23. Recorder is preserved on the call-site closure for future
          // re-wire when the new fallback-event surface is identified.
          classifyResult: ({ provider, model, result }) =>
            classifyEmbeddedPiRunResultForModelFallback({
              provider,
              model,
              result,
            }),
          run: async (providerOverride, modelOverride, runOptions) => {
            const isFallbackRetry = fallbackAttemptIndex > 0;
            fallbackAttemptIndex += 1;
            return attemptExecutionRuntime.runAgentAttempt({
              providerOverride,
              modelOverride,
              originalProvider: provider,
              cfg,
              sessionEntry,
              sessionId,
              sessionKey,
              sessionAgentId,
              sessionFile,
              workspaceDir,
              body,
              isFallbackRetry,
              resolvedThinkLevel,
              timeoutMs,
              runId,
              opts,
              runContext,
              spawnedBy,
              messageChannel,
              skillsSnapshot,
              resolvedVerboseLevel,
              agentDir,
              authProfileProvider: providerForAuthProfileValidation,
              sessionStore,
              storePath,
              allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
              sessionHasHistory:
                !isNewSession || (await attemptExecutionRuntime.sessionFileHasContent(sessionFile)),
              onAgentEvent: (evt) => {
                if (evt.stream.startsWith("codex_app_server.")) {
                  emitAgentEvent({
                    runId,
                    stream: evt.stream,
                    data: evt.data ?? {},
                  });
                }
                if (
                  evt.stream === "lifecycle" &&
                  typeof evt.data?.phase === "string" &&
                  (evt.data.phase === "end" || evt.data.phase === "error")
                ) {
                  lifecycleEnded = true;
                }
              },
            });
          },
        });
        result = fallbackResult.result;
        fallbackProvider = fallbackResult.provider;
        fallbackModel = fallbackResult.model;
        if (!lifecycleEnded) {
          const stopReason = result.meta.stopReason;
          if (stopReason && stopReason !== "end_turn") {
            console.error(`[agent] run ${runId} ended with stopReason=${stopReason}`);
          }
          const answered =
            !result.meta.aborted &&
            result.payloads?.some((payload) => payload.text?.trim() && !payload.isError);
          emitAgentEvent({
            runId,
            stream: "lifecycle",
            data: {
              phase: "end",
              // FORK 2026-12-23: a gateway that is on its way out stores every end without this as cut.
              ...(answered ? { answered: true } : {}),
              startedAt,
              endedAt: Date.now(),
              aborted: result.meta.aborted ?? false,
              stopReason,
            },
          });
        }
        break;
      } catch (err) {
        if (err instanceof LiveSessionModelSwitchError) {
          liveSwitchRetries++;
          if (liveSwitchRetries > MAX_LIVE_SWITCH_RETRIES) {
            log.error(
              `Live session model switch in subagent run ${runId}: exceeded maximum retries (${MAX_LIVE_SWITCH_RETRIES})`,
            );
            if (!lifecycleEnded) {
              emitAgentEvent({
                runId,
                stream: "lifecycle",
                data: {
                  phase: "error",
                  startedAt,
                  endedAt: Date.now(),
                  error: "Agent run failed",
                },
              });
            }
            await fallbackTrajectoryRecorder?.flush();
            throw new Error(
              `Exceeded maximum live model switch retries (${MAX_LIVE_SWITCH_RETRIES})`,
              { cause: err },
            );
          }
          const switchRef = normalizeModelRef(err.provider, err.model);
          const switchKey = modelKey(switchRef.provider, switchRef.model);
          if (!allowAnyModel && !allowedModelKeys.has(switchKey)) {
            log.info(
              `Live session model switch in subagent run ${runId}: ` +
                `rejected ${sanitizeForLog(err.provider)}/${sanitizeForLog(err.model)} (not in allowlist)`,
            );
            if (!lifecycleEnded) {
              emitAgentEvent({
                runId,
                stream: "lifecycle",
                data: {
                  phase: "error",
                  startedAt,
                  endedAt: Date.now(),
                  error: "Agent run failed",
                },
              });
            }
            await fallbackTrajectoryRecorder?.flush();
            throw new Error(
              `Live model switch rejected: ${sanitizeForLog(err.provider)}/${sanitizeForLog(err.model)} is not in the agent allowlist`,
              { cause: err },
            );
          }
          const previousProvider = provider;
          const previousModel = model;
          provider = err.provider;
          model = err.model;
          fallbackProvider = err.provider;
          fallbackModel = err.model;
          providerForAuthProfileValidation = err.provider;
          if (sessionEntry) {
            sessionEntry = { ...sessionEntry };
            sessionEntry.authProfileOverride = err.authProfileId;
            sessionEntry.authProfileOverrideSource = err.authProfileId
              ? err.authProfileIdSource
              : undefined;
            sessionEntry.authProfileOverrideCompactionCount = undefined;
          }
          if (
            storedModelOverride ||
            err.model !== previousModel ||
            err.provider !== previousProvider
          ) {
            storedModelOverride = err.model;
            storedModelOverrideSource = "user";
          }
          lifecycleEnded = false;
          log.info(
            `Live session model switch in subagent run ${runId}: switching to ${sanitizeForLog(err.provider)}/${sanitizeForLog(err.model)}`,
          );
          continue;
        }
        if (!lifecycleEnded) {
          emitAgentEvent({
            runId,
            stream: "lifecycle",
            data: {
              phase: "error",
              startedAt,
              endedAt: Date.now(),
              error: err instanceof Error ? err.message : "Agent run failed",
            },
          });
        }
        await fallbackTrajectoryRecorder?.flush();
        throw err;
      }
    }
    await fallbackTrajectoryRecorder?.flush();

    // Update token+model fields in the session store.
    if (sessionStore && sessionKey) {
      const { updateSessionStoreAfterAgentRun } = await loadSessionStoreRuntime();
      await updateSessionStoreAfterAgentRun({
        cfg,
        contextTokensOverride: agentCfg?.contextTokens,
        sessionId,
        sessionKey,
        storePath,
        sessionStore,
        defaultProvider: provider,
        defaultModel: model,
        fallbackProvider,
        fallbackModel,
        result,
        touchInteraction:
          opts.bootstrapContextRunKind !== "cron" &&
          opts.bootstrapContextRunKind !== "heartbeat" &&
          !opts.internalEvents?.length,
      });
      sessionEntry = sessionStore[sessionKey] ?? sessionEntry;
    }

    if (result.meta.executionTrace?.runner === "cli") {
      try {
        sessionEntry = await attemptExecutionRuntime.persistCliTurnTranscript({
          body,
          transcriptBody,
          result,
          sessionId,
          sessionKey: sessionKey ?? sessionId,
          sessionEntry,
          sessionStore,
          storePath,
          sessionAgentId,
          threadId: opts.threadId,
          sessionCwd: workspaceDir,
        });
        sessionEntry = await (
          await loadCliCompactionRuntime()
        ).runCliTurnCompactionLifecycle({
          cfg,
          sessionId,
          sessionKey: sessionKey ?? sessionId,
          sessionEntry,
          sessionStore,
          storePath,
          sessionAgentId,
          workspaceDir,
          agentDir,
          provider: result.meta.agentMeta?.provider ?? provider,
          model: result.meta.agentMeta?.model ?? model,
          skillsSnapshot,
          messageChannel,
          agentAccountId: runContext.accountId,
          senderIsOwner: opts.senderIsOwner,
          thinkLevel: resolvedThinkLevel,
          extraSystemPrompt: opts.extraSystemPrompt,
        });
      } catch (error) {
        log.warn(
          `CLI transcript persistence failed for ${sessionKey ?? sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const payloads = result.payloads ?? [];
    const { deliverAgentCommandResult } = await loadDeliveryRuntime();
    return await deliverAgentCommandResult({
      cfg,
      deps: resolvedDeps,
      runtime,
      opts,
      outboundSession,
      sessionEntry,
      result,
      payloads,
    });
  } finally {
    clearAgentRunContext(runId);
  }
}

export async function agentCommand(
  opts: AgentCommandOpts,
  runtime: RuntimeEnv = defaultRuntime,
  deps?: CliDeps,
) {
  return await agentCommandInternal(
    {
      ...opts,
      // agentCommand is the trusted-operator entrypoint used by CLI/local flows.
      // Ingress callers must opt into owner semantics explicitly via
      // agentCommandFromIngress so network-facing paths cannot inherit this default by accident.
      senderIsOwner: opts.senderIsOwner ?? true,
      // Local/CLI callers are trusted by default for per-run model overrides.
      allowModelOverride: opts.allowModelOverride ?? true,
    },
    runtime,
    deps,
  );
}

export async function agentCommandFromIngress(
  opts: AgentCommandIngressOpts,
  runtime: RuntimeEnv = defaultRuntime,
  deps?: CliDeps,
) {
  if (typeof opts.senderIsOwner !== "boolean") {
    // HTTP/WS ingress must declare the trust level explicitly at the boundary.
    // This keeps network-facing callers from silently picking up the local trusted default.
    throw new Error("senderIsOwner must be explicitly set for ingress agent runs.");
  }
  if (typeof opts.allowModelOverride !== "boolean") {
    throw new Error("allowModelOverride must be explicitly set for ingress agent runs.");
  }
  return await agentCommandInternal(
    {
      ...opts,
      // Secret Keeper ingest site 3 (plan 4.6): the agent RPC, the OpenAI and OpenResponses endpoints, node events and
      // boot. Dormant: with the switch off (or no keeper) the same string comes back and nothing is read or logged.
      message: typeof opts.message === "string" ? filterInboundText(opts.message) : opts.message,
      senderIsOwner: opts.senderIsOwner,
      allowModelOverride: opts.allowModelOverride,
    },
    runtime,
    deps,
  );
}

export const __testing = {
  resolveAgentRuntimeConfig,
  prepareAgentCommandExecution,
};
