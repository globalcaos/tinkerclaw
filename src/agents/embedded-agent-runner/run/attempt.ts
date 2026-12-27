import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from "@mariozechner/pi-coding-agent";
import { isAcpRuntimeSpawnAvailable } from "../../../acp/runtime/availability.js";
import { filterHeartbeatPairs } from "../../../auto-reply/heartbeat-filter.js";
import { resolveChannelCapabilities } from "../../../config/channel-capabilities.js";
import { getRuntimeConfig } from "../../../config/config.js";
import {
  appendMissingPromptKeyMarkers,
  findPromptRowClaimedOnBranch,
} from "../../../gateway/prompt-key-marker.js";
import { bridgeReattachFor } from "../../../infra/bridge-reattach.js";
import { emitTrustedDiagnosticEvent } from "../../../infra/diagnostic-events.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContextFromActiveScope,
  freezeDiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { isEmbeddedMode } from "../../../infra/embedded-mode.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { resolveHeartbeatSummaryForAgent } from "../../../infra/heartbeat-summary.js";
import { getMachineDisplayName } from "../../../infra/machine-name.js";
import {
  isRestartDrainActive,
  type RestartAwareTimer,
  setRestartAwareTimeout,
} from "../../../infra/restart-drain.js";
import { MAX_IMAGE_BYTES } from "../../../media/constants.js";
import { listRegisteredPluginAgentPromptGuidance } from "../../../plugins/command-registry-state.js";
import { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import {
  extractModelCompat,
  resolveToolCallArgumentsEncoding,
} from "../../../plugins/provider-model-compat.js";
import {
  resolveProviderSystemPromptContribution,
  resolveProviderTextTransforms,
  transformProviderSystemPrompt,
} from "../../../plugins/provider-runtime.js";
import { getPluginToolMeta } from "../../../plugins/tools.js";
import { isAcpSessionKey, isSubagentSessionKey } from "../../../routing/session-key.js";
import { openSessionManagerForRun } from "../../../sessions/transcript-open-incremental.js";
import { normalizeOptionalLowercaseString } from "../../../shared/string-coerce.js";
import { normalizeOptionalString } from "../../../shared/string-coerce.js";
import {
  buildTrajectoryArtifacts,
  buildTrajectoryRunMetadata,
} from "../../../trajectory/metadata.js";
import {
  createTrajectoryRuntimeRecorder,
  toTrajectoryToolDefinitions,
} from "../../../trajectory/runtime.js";
import { buildTtsSystemPromptHint } from "../../../tts/tts.js";
import { resolveUserPath } from "../../../utils.js";
import { normalizeMessageChannel } from "../../../utils/message-channel.js";
import { isReasoningTagProvider } from "../../../utils/provider-utils.js";
import { createBundleLspToolRuntime } from "../../agent-bundle-lsp-runtime.js";
import { TOOL_NAME_SEPARATOR } from "../../agent-bundle-mcp-names.js";
import {
  getOrCreateSessionMcpRuntime,
  materializeBundleMcpToolsForRun,
} from "../../agent-bundle-mcp-tools.js";
import { resolveOpenClawAgentDir } from "../../agent-paths.js";
import { resolveSessionAgentIds } from "../../agent-scope.js";
import { createAnthropicPayloadLogger } from "../../anthropic-payload-log.js";
import {
  analyzeBootstrapBudget,
  analyzeMemoryIndexBudget,
  buildBootstrapPromptWarning,
  buildBootstrapTruncationReportMeta,
  buildBootstrapInjectionStats,
  prependBootstrapPromptWarning,
} from "../../bootstrap-budget.js";
import {
  FULL_BOOTSTRAP_COMPLETED_CUSTOM_TYPE,
  hasCompletedBootstrapTurn,
  isWorkspaceBootstrapPending,
  makeBootstrapWarn,
  resolveBootstrapContextForRun,
  resolveContextInjectionMode,
} from "../../bootstrap-files.js";
import { createCacheTrace } from "../../cache-trace.js";
import {
  listChannelSupportedActions,
  resolveChannelMessageToolCapabilities,
  resolveChannelMessageToolHints,
  resolveChannelReactionGuidance,
} from "../../channel-tools.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../defaults.js";
import { resolveOpenClawReferencePaths } from "../../docs-path.js";
import type { EmbeddedContextFile } from "../../embedded-agent-helpers.js";
import {
  downgradeOpenAIFunctionCallReasoningPairs,
  downgradeOpenAIReasoningBlocks,
  isCloudCodeAssistFormatError,
  resolveBootstrapMaxChars,
  resolveBootstrapPromptTruncationWarningMode,
  resolveBootstrapTotalMaxChars,
  resolveMemoryIndexMaxChars,
  resolveMemoryIndexWarningMode,
} from "../../embedded-agent-helpers.js";
import { subscribeEmbeddedAgentSession } from "../../embedded-agent-subscribe.js";
import { isTimeoutError } from "../../failover-error.js";
import { resolveHeartbeatPromptForSystemPrompt } from "../../heartbeat-system-prompt.js";
import { resolveImageSanitizationLimits } from "../../image-sanitization.js";
import { stripRuntimeContextCustomMessages } from "../../internal-runtime-context.js";
import { buildModelAliasLines } from "../../model-alias-lines.js";
import { resolveModelAuthMode } from "../../model-auth.js";
import { resolveDefaultModelForAgent } from "../../model-selection.js";
import { supportsModelTools } from "../../model-tool-support.js";
import { releaseWsSession } from "../../openai-ws-stream.js";
import { resolveOwnerDisplaySetting } from "../../owner-display.js";
import { createPreparedEmbeddedPiSettingsManager } from "../../pi-project-settings.js";
import {
  applyPiAutoCompactionGuard,
  applyPiCompactionSettingsFromConfig,
} from "../../pi-settings.js";
import {
  createClientToolNameConflictError,
  findClientToolNameConflicts,
  toClientToolDefinitions,
} from "../../pi-tool-definition-adapter.js";
import { createOpenClawCodingTools, resolveToolLoopDetectionConfig } from "../../pi-tools.js";
import {
  resolveEffectiveToolPolicy,
  resolveGroupToolPolicy,
  resolveSubagentToolPolicyForSession,
} from "../../pi-tools.policy.js";
import { wrapStreamFnTextTransforms } from "../../plugin-text-transforms.js";
import { describeProviderRequestRoutingSummary } from "../../provider-attribution.js";
import { registerProviderStreamForModel } from "../../provider-stream.js";
import {
  logAgentRuntimeToolDiagnostics,
  normalizeAgentRuntimeTools,
} from "../../runtime-plan/tools.js";
import { resolveSandboxContext } from "../../sandbox.js";
import { resolveSandboxRuntimeStatus } from "../../sandbox/runtime-status.js";
import { repairSessionFileIfNeeded } from "../../session-file-repair.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import {
  sanitizeToolUseResultPairing,
  stripToolResultDetails,
} from "../../session-transcript-repair.js";
import {
  acquireSessionWriteLock,
  resolveSessionLockMaxHoldFromTimeout,
} from "../../session-write-lock.js";
import { detectRuntimeShell } from "../../shell-utils.js";
import {
  applySkillEnvOverrides,
  applySkillEnvOverridesFromSnapshot,
  resolveSkillsPromptForRun,
} from "../../skills.js";
import {
  isSubagentEnvelopeSession,
  resolveSubagentCapabilityStore,
} from "../../subagent-capabilities.js";
import { systemPromptStableChars } from "../../system-prompt-cache-boundary.js";
import {
  resolveSystemPromptIdentityLine,
  resolveSystemPromptOverride,
} from "../../system-prompt-override.js";
import { buildSystemPromptParams } from "../../system-prompt-params.js";
import { buildSystemPromptReport } from "../../system-prompt-report.js";
import {
  resolveAgentActivityGraceMs,
  resolveAgentMaxRunMs,
  resolveAgentTimeoutMs,
} from "../../timeout.js";
import {
  buildEmptyExplicitToolAllowlistError,
  collectExplicitToolAllowlistSources,
} from "../../tool-allowlist-guard.js";
import { UNKNOWN_TOOL_THRESHOLD } from "../../tool-loop-detection.js";
import { shouldAllowProviderOwnedThinkingReplay } from "../../transcript-policy.js";
import { normalizeUsage, type NormalizedUsage } from "../../usage.js";
import { DEFAULT_BOOTSTRAP_FILENAME } from "../../workspace.js";
import { isRunnerAbortError } from "../abort.js";
import { createBoundaryPauseGate } from "../boundary-pause.js";
import { isCacheTtlEligibleProvider, readLastCacheTtlTimestamp } from "../cache-ttl.js";
import { resolveCompactionTimeoutMs } from "../compaction-safety-timeout.js";
import { runContextEngineMaintenance } from "../context-engine-maintenance.js";
import { planContinuation } from "../continuation.js";
import { applyFinalEffectiveToolPolicy } from "../effective-tool-policy.js";
import { buildEmbeddedExtensionFactories, resolveCompactionMode } from "../extensions.js";
import {
  applyExtraParamsToAgent,
  resolveAgentTransportOverride,
  resolveExplicitSettingsTransport,
} from "../extra-params.js";
import { prepareGooglePromptCacheStreamFn } from "../google-prompt-cache.js";
import { getDmHistoryLimitFromSessionKey, limitHistoryTurns } from "../history.js";
import { wrapStreamFnMarkOtherModelTurns } from "../local-model-history-marks.js";
import {
  isScaffoldedLocalModel,
  leanContextFiles,
  leanReasoningMode,
  leanHistoryTurns,
  withLeanAnswerContract,
  leanSkillsPrompt,
  usesLeanContext,
} from "../local-model-scaffold.js";
import { wrapStreamFnLocalToolLabels } from "../local-model-tool-labels.js";
import { log } from "../logger.js";
import { buildEmbeddedMessageActionDiscoveryInput } from "../message-action-discovery-input.js";
import {
  collectPromptCacheToolNames,
  beginPromptCacheObservation,
  completePromptCacheObservation,
  type PromptCacheChange,
} from "../prompt-cache-observability.js";
import { resolveCacheRetention } from "../prompt-cache-retention.js";
import {
  normalizeAssistantReplayContent,
  sanitizeSessionHistory,
  validateReplayTurns,
} from "../replay-history.js";
import { observeReplayMetadata, replayMetadataFromState } from "../replay-state.js";
import {
  clearActiveEmbeddedRun,
  type EmbeddedPiQueueHandle,
  setActiveEmbeddedRun,
  updateActiveEmbeddedRunSnapshot,
} from "../runs.js";
import { buildEmbeddedSandboxInfo } from "../sandbox-info.js";
import { prewarmSessionFile, trackSessionManagerAccess } from "../session-manager-cache.js";
import { prepareSessionManagerForRun } from "../session-manager-init.js";
import { resolveEmbeddedRunSkillEntries } from "../skills-runtime.js";
import {
  describeEmbeddedAgentStreamStrategy,
  resetEmbeddedAgentBaseStreamFnCacheForTest,
  resolveEmbeddedAgentApiKey,
  resolveEmbeddedAgentBaseStreamFn,
  resolveEmbeddedAgentStreamFn,
} from "../stream-resolution.js";
import {
  applySystemPromptOverrideToSession,
  buildEmbeddedSystemPrompt,
  createSystemPromptOverride,
} from "../system-prompt.js";
import { dropReasoningFromHistory, dropThinkingBlocks } from "../thinking.js";
import {
  collectAllowedToolNames,
  collectRegisteredToolNames,
  PI_RESERVED_TOOL_NAMES,
  toSessionToolAllowlist,
} from "../tool-name-allowlist.js";
import {
  installContextEngineLoopHook,
  installToolResultContextGuard,
} from "../tool-result-context-guard.js";
import {
  resolveLiveToolResultMaxChars,
  truncateOversizedToolResultsInSessionManager,
} from "../tool-result-truncation.js";
import { splitSdkTools } from "../tool-split.js";
import { mapThinkingLevel } from "../utils.js";
import { flushPendingToolResultsAfterIdle } from "../wait-for-idle-before-flush.js";
import { createEmbeddedAgentSessionWithResourceLoader } from "./attempt-session.js";
import { evaluateSpawnBudget } from "./spawn-budget.js";
import { buildKeyedSteerMessage, steerPromptKey } from "./steer-message.js";
import { notePreflightModelStart } from "./turn-preflight.js";
import { markSpan, turnSpan, turnSpanSync } from "./turn-span.js";
export { buildContextEnginePromptCacheInfo } from "./attempt.context-engine-helpers.js";
import {
  resolveAttemptWorkspaceBootstrapRouting,
  shouldStripBootstrapFromEmbeddedContext,
  withoutBootstrapContextFile,
} from "./attempt-bootstrap-routing.js";
export { shouldStripBootstrapFromEmbeddedContext } from "./attempt-bootstrap-routing.js";
import { wrapStreamFnWithLedger } from "../../../forensic/llm-ledger.js";
import * as _forkAttemptHooks from "../../../fork/attempt-hooks.js"; // FORK: single hook entry point
import { recordRunDone } from "../../../infra/events/turn-events.js"; // FORK: run.done row
import { wrapStreamFnWithCallRouter } from "../call-router.js";
import {
  rotateTranscriptAfterCompaction,
  shouldRotateCompactionTranscript,
} from "../compaction-successor-transcript.js";
import { wrapToolsWithDigest } from "../tool-result-digest.js";
import { configureEmbeddedAttemptHttpRuntime } from "./attempt-http-runtime.js";
import {
  assembleAttemptContextEngine,
  buildLoopPromptCacheInfo,
  buildContextEnginePromptCacheInfo,
  findCurrentAttemptAssistantMessage,
  finalizeAttemptContextEngineTurn,
  resolvePromptCacheTouchTimestamp,
  resolveAttemptBootstrapContext,
  runAttemptContextEngineBootstrap,
} from "./attempt.context-engine-helpers.js";
import {
  diagnosticErrorCategory,
  wrapStreamFnWithDiagnosticModelCallEvents,
} from "./attempt.model-diagnostic-events.js";
import {
  buildAfterTurnRuntimeContext,
  buildAfterTurnRuntimeContextFromUsage,
  prependSystemPromptAddition,
  resolveAttemptFsWorkspaceOnly,
  resolveAttemptPrependSystemContext,
  resolvePromptBuildHookResult,
  resolvePromptModeForSession,
  hasPromptSubmissionContent,
  shouldWarnOnOrphanedUserRepair,
  shouldInjectHeartbeatPrompt,
} from "./attempt.prompt-helpers.js";
import {
  createYieldAbortedResponse,
  persistSessionsYieldContextMessage,
  queueSessionsYieldInterruptMessage,
  stripSessionsYieldArtifacts,
  waitForSessionsYieldAbortSettle,
} from "./attempt.sessions-yield.js";
import { wrapStreamFnHandleSensitiveStopReason } from "./attempt.stop-reason-recovery.js";
import {
  buildEmbeddedSubscriptionParams,
  cleanupEmbeddedAttemptResources,
} from "./attempt.subscription-cleanup.js";
import {
  appendAttemptCacheTtlIfNeeded,
  composeSystemPromptWithHookContext,
  resolveAttemptSpawnWorkspaceDir,
  shouldPersistCompletedBootstrapTurn,
  shouldUseOpenAIWebSocketTransport,
} from "./attempt.thread-helpers.js";
import {
  shouldRepairMalformedToolCallArguments,
  wrapStreamFnDecodeXaiToolCallArguments,
  wrapStreamFnRepairMalformedToolCallArguments,
} from "./attempt.tool-call-argument-repair.js";
import {
  sanitizeReplayToolCallIdsForStream,
  wrapStreamFnSanitizeMalformedToolCalls,
  wrapStreamFnTrimToolCallNames,
} from "./attempt.tool-call-normalization.js";
import { buildEmbeddedAttemptToolRunContext } from "./attempt.tool-run-context.js";
import { resolveAttemptTranscriptPolicy } from "./attempt.transcript-policy.js";
import { waitForCompactionRetryWithAggregateTimeout } from "./compaction-retry-aggregate-timeout.js";
import {
  resolveRunTimeoutDuringCompaction,
  resolveRunTimeoutWithCompactionGraceMs,
  selectCompactionTimeoutSnapshot,
  shouldFlagCompactionTimeout,
} from "./compaction-timeout.js";
import {
  installHistoryImagePruneContextTransform,
  pruneProcessedHistoryImages,
} from "./history-image-prune.js";
import { detectAndLoadPromptImages } from "./images.js";
import { buildAttemptReplayMetadata } from "./incomplete-turn.js";
import { resolveLlmIdleTimeoutMs, streamWithIdleTimeout } from "./llm-idle-timeout.js";
import { resolveMessageMergeStrategy } from "./message-merge-strategy.js";
import {
  PREEMPTIVE_OVERFLOW_ERROR_TEXT,
  shouldPreemptivelyCompactBeforePrompt,
} from "./preemptive-compaction.js";
import { resolveRunTimeoutOnDeadline } from "./run-timeout-policy.js";
import {
  buildRuntimeContextSystemContext,
  queueRuntimeContextForNextTurn,
  resolveRuntimeContextPromptParts,
} from "./runtime-context-prompt.js";
import type { EmbeddedRunAttemptParams, EmbeddedRunAttemptResult, ThinkSource } from "./types.js";

export {
  appendAttemptCacheTtlIfNeeded,
  composeSystemPromptWithHookContext,
  resolveAttemptSpawnWorkspaceDir,
} from "./attempt.thread-helpers.js";
export {
  buildAfterTurnRuntimeContext,
  buildAfterTurnRuntimeContextFromUsage,
  mergeOrphanedTrailingUserPrompt,
  prependSystemPromptAddition,
  resolveAttemptFsWorkspaceOnly,
  resolveAttemptPrependSystemContext,
  resolvePromptBuildHookResult,
  resolvePromptModeForSession,
  shouldWarnOnOrphanedUserRepair,
  shouldInjectHeartbeatPrompt,
} from "./attempt.prompt-helpers.js";
export {
  buildSessionsYieldContextMessage,
  persistSessionsYieldContextMessage,
  queueSessionsYieldInterruptMessage,
  stripSessionsYieldArtifacts,
} from "./attempt.sessions-yield.js";
export {
  decodeHtmlEntitiesInObject,
  wrapStreamFnRepairMalformedToolCallArguments,
} from "./attempt.tool-call-argument-repair.js";
export {
  wrapStreamFnSanitizeMalformedToolCalls,
  wrapStreamFnTrimToolCallNames,
} from "./attempt.tool-call-normalization.js";
export {
  resetEmbeddedAgentBaseStreamFnCacheForTest,
  resolveEmbeddedAgentBaseStreamFn,
  resolveEmbeddedAgentStreamFn,
};

const MAX_BTW_SNAPSHOT_MESSAGES = 100;

export function resolveUnknownToolGuardThreshold(loopDetection?: {
  enabled?: boolean;
  unknownToolThreshold?: number;
}): number {
  // The unknown-tool guard is a safety net against the model hallucinating a
  // tool name or calling a tool that has since been removed from the allowlist
  // (for example after a `skills.allowBundled` config change). After `threshold`
  // consecutive unknown-tool attempts the stream wrapper rewrites the assistant
  // message content to tell the model to stop, which breaks otherwise-infinite
  // Tool-not-found loops against the provider. Unlike the genericRepeat /
  // pingPong / pollNoProgress detectors this guard has no false-positive
  // surface because the tool is objectively not registered in this run, so it
  // stays on regardless of `tools.loopDetection.enabled`.
  const raw = loopDetection?.unknownToolThreshold;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return UNKNOWN_TOOL_THRESHOLD;
}

export function isPrimaryBootstrapRun(sessionKey?: string): boolean {
  return !isSubagentSessionKey(sessionKey) && !isAcpSessionKey(sessionKey);
}

/**
 * FORK 2026-10-09 (effort slider) — the effort half of the `__openclaw*` options smuggle that
 * runEmbeddedAttempt wraps around every model call: the level, WHO chose it, and Thalamus's
 * ultracode call. The tinker-bridge reads all three (extensions/tinkerclaw-tinker-bridge
 * stream.ts), so a human's pin is applied as a pin and an Auto decision as Auto. A run built by a
 * path that resolved no provenance reads "default", never "pin". Ultracode is a user-turn
 * decision: a memory flush or heartbeat that inherits the turn's base params never fans out.
 */
export function buildEffortSmuggleOptions(
  params: Pick<EmbeddedRunAttemptParams, "thinkLevel" | "thinkSource" | "ultracode" | "trigger">,
): {
  __openclawThinkLevel: EmbeddedRunAttemptParams["thinkLevel"];
  __openclawThinkSource: ThinkSource;
  __openclawUltracode: boolean;
} {
  return {
    __openclawThinkLevel: params.thinkLevel,
    __openclawThinkSource: params.thinkSource ?? "default",
    __openclawUltracode: params.ultracode === true && params.trigger === "user",
  };
}

export function remapInjectedContextFilesToWorkspace(params: {
  files: EmbeddedContextFile[];
  sourceWorkspaceDir: string;
  targetWorkspaceDir: string;
}): EmbeddedContextFile[] {
  if (params.sourceWorkspaceDir === params.targetWorkspaceDir) {
    return params.files;
  }
  return params.files.map((file) => {
    const relative = path.relative(params.sourceWorkspaceDir, file.path);
    const canRemap = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    return canRemap
      ? {
          ...file,
          path:
            relative === ""
              ? params.targetWorkspaceDir
              : path.join(params.targetWorkspaceDir, relative),
        }
      : file;
  });
}

function summarizeMessagePayload(msg: AgentMessage): { textChars: number; imageBlocks: number } {
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") {
    return { textChars: content.length, imageBlocks: 0 };
  }
  if (!Array.isArray(content)) {
    return { textChars: 0, imageBlocks: 0 };
  }

  let textChars = 0;
  let imageBlocks = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; text?: unknown };
    if (typedBlock.type === "image") {
      imageBlocks++;
      continue;
    }
    if (typeof typedBlock.text === "string") {
      textChars += typedBlock.text.length;
    }
  }

  return { textChars, imageBlocks };
}

function summarizeSessionContext(messages: AgentMessage[]): {
  roleCounts: string;
  totalTextChars: number;
  totalImageBlocks: number;
  maxMessageTextChars: number;
} {
  const roleCounts = new Map<string, number>();
  let totalTextChars = 0;
  let totalImageBlocks = 0;
  let maxMessageTextChars = 0;

  for (const msg of messages) {
    const role = typeof msg.role === "string" ? msg.role : "unknown";
    roleCounts.set(role, (roleCounts.get(role) ?? 0) + 1);

    const payload = summarizeMessagePayload(msg);
    totalTextChars += payload.textChars;
    totalImageBlocks += payload.imageBlocks;
    if (payload.textChars > maxMessageTextChars) {
      maxMessageTextChars = payload.textChars;
    }
  }

  return {
    roleCounts:
      [...roleCounts.entries()]
        .toSorted((a, b) => a[0].localeCompare(b[0]))
        .map(([role, count]) => `${role}:${count}`)
        .join(",") || "none",
    totalTextChars,
    totalImageBlocks,
    maxMessageTextChars,
  };
}

export function applyEmbeddedAttemptToolsAllow<T extends { name: string }>(
  tools: T[],
  toolsAllow?: string[],
): T[] {
  if (!toolsAllow || toolsAllow.length === 0) {
    return tools;
  }
  const allowSet = new Set(toolsAllow);
  return tools.filter((tool) => allowSet.has(tool.name));
}

export function normalizeMessagesForLlmBoundary(messages: AgentMessage[]): AgentMessage[] {
  const normalized = stripToolResultDetails(normalizeAssistantReplayContent(messages));
  return stripRuntimeContextCustomMessages(normalized);
}

export function shouldCreateBundleMcpRuntimeForAttempt(params: {
  toolsEnabled: boolean;
  disableTools?: boolean;
  toolsAllow?: string[];
}): boolean {
  if (!params.toolsEnabled || params.disableTools === true) {
    return false;
  }
  if (!params.toolsAllow || params.toolsAllow.length === 0) {
    return true;
  }
  return params.toolsAllow.some(
    (toolName) => toolName === "bundle-mcp" || toolName.includes(TOOL_NAME_SEPARATOR),
  );
}

function collectAttemptExplicitToolAllowlistSources(params: {
  config?: EmbeddedRunAttemptParams["config"];
  sessionKey?: string;
  sandboxSessionKey?: string;
  agentId?: string;
  modelProvider?: string;
  modelId?: string;
  messageProvider?: string;
  agentAccountId?: string | null;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  spawnedBy?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  sandboxToolPolicy?: { allow?: string[]; deny?: string[] };
  toolsAllow?: string[];
}) {
  const { agentId, globalPolicy, globalProviderPolicy, agentPolicy, agentProviderPolicy } =
    resolveEffectiveToolPolicy({
      config: params.config,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      modelProvider: params.modelProvider,
      modelId: params.modelId,
    });
  const groupPolicy = resolveGroupToolPolicy({
    config: params.config,
    sessionKey: params.sessionKey,
    spawnedBy: params.spawnedBy,
    messageProvider: params.messageProvider,
    groupId: params.groupId,
    groupChannel: params.groupChannel,
    groupSpace: params.groupSpace,
    accountId: params.agentAccountId,
    senderId: params.senderId,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
  });
  const subagentStore = resolveSubagentCapabilityStore(params.sandboxSessionKey, {
    cfg: params.config,
  });
  const subagentPolicy =
    params.sandboxSessionKey &&
    isSubagentEnvelopeSession(params.sandboxSessionKey, {
      cfg: params.config,
      store: subagentStore,
    })
      ? resolveSubagentToolPolicyForSession(params.config, params.sandboxSessionKey, {
          store: subagentStore,
        })
      : undefined;
  return collectExplicitToolAllowlistSources([
    { label: "tools.allow", allow: globalPolicy?.allow },
    { label: "tools.byProvider.allow", allow: globalProviderPolicy?.allow },
    {
      label: agentId ? `agents.${agentId}.tools.allow` : "agent tools.allow",
      allow: agentPolicy?.allow,
    },
    {
      label: agentId ? `agents.${agentId}.tools.byProvider.allow` : "agent tools.byProvider.allow",
      allow: agentProviderPolicy?.allow,
    },
    { label: "group tools.allow", allow: groupPolicy?.allow },
    { label: "sandbox tools.allow", allow: params.sandboxToolPolicy?.allow },
    { label: "subagent tools.allow", allow: subagentPolicy?.allow },
    { label: "runtime toolsAllow", allow: params.toolsAllow },
  ]);
}

export async function runEmbeddedAttempt(
  params: EmbeddedRunAttemptParams,
): Promise<EmbeddedRunAttemptResult> {
  const resolvedWorkspace = resolveUserPath(params.workspaceDir);
  const runAbortController = new AbortController();
  configureEmbeddedAttemptHttpRuntime({ timeoutMs: params.timeoutMs });

  log.debug(
    `embedded run start: runId=${params.runId} sessionId=${params.sessionId} provider=${params.provider} model=${params.modelId} thinking=${params.thinkLevel} messageChannel=${params.messageChannel ?? params.messageProvider ?? "unknown"}`,
  );

  await fs.mkdir(resolvedWorkspace, { recursive: true });

  const sandboxSessionKey =
    params.sandboxSessionKey?.trim() || params.sessionKey?.trim() || params.sessionId;
  const sandbox = await turnSpan(params.runId, "sandbox", () =>
    resolveSandboxContext({
      config: params.config,
      sessionKey: sandboxSessionKey,
      workspaceDir: resolvedWorkspace,
    }),
  );
  const effectiveWorkspace = sandbox?.enabled
    ? sandbox.workspaceAccess === "rw"
      ? resolvedWorkspace
      : sandbox.workspaceDir
    : resolvedWorkspace;
  await fs.mkdir(effectiveWorkspace, { recursive: true });
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: params.sessionKey,
    config: params.config,
    agentId: params.agentId,
  });

  let restoreSkillEnv: (() => void) | undefined;
  let aborted = Boolean(params.abortSignal?.aborted);
  let externalAbort = false;
  let timedOut = false;
  let idleTimedOut = false;
  let timedOutDuringCompaction = false;
  let promptError: unknown = null;
  let emitDiagnosticRunCompleted:
    | ((outcome: "completed" | "aborted" | "error", err?: unknown) => void)
    | undefined;
  try {
    // FORK 2026-08-23 — the gap that held 41s on one of the architect's turns is HERE, not in
    // bootstrap. Spanning the three bootstrap awaits measured them at 25ms / 5ms / 6ms while the
    // gap BEFORE the first one was 3,246ms and 2,714ms on consecutive runs. The only work in
    // that window is skill resolution and tool-context assembly, and both are SYNCHRONOUS — the
    // same event-loop-blocking shape as the pack build, which is the defect this whole effort
    // keeps rediscovering in new clothes. `turnSpanSync` so a blocking stage cannot hide inside
    // its neighbours.
    const { shouldLoadSkillEntries, skillEntries } = turnSpanSync(params.runId, "skills-load", () =>
      resolveEmbeddedRunSkillEntries({
        workspaceDir: effectiveWorkspace,
        config: params.config,
        agentId: sessionAgentId,
        skillsSnapshot: params.skillsSnapshot,
      }),
    );
    restoreSkillEnv = params.skillsSnapshot
      ? applySkillEnvOverridesFromSnapshot({
          snapshot: params.skillsSnapshot,
          config: params.config,
        })
      : applySkillEnvOverrides({
          skills: skillEntries ?? [],
          config: params.config,
        });

    const skillsPrompt = turnSpanSync(params.runId, "skills-prompt", () =>
      resolveSkillsPromptForRun({
        skillsSnapshot: params.skillsSnapshot,
        entries: shouldLoadSkillEntries ? skillEntries : undefined,
        config: params.config,
        workspaceDir: effectiveWorkspace,
        agentId: sessionAgentId,
      }),
    );

    const sessionLabel = params.sessionKey ?? params.sessionId;
    const contextInjectionMode = resolveContextInjectionMode(params.config);
    const isRawModelRun = params.modelRun === true || params.promptMode === "none";
    if (isRawModelRun && log.isEnabled("debug")) {
      log.debug(
        `raw model run enabled: modelRun=${params.modelRun === true} promptMode=${params.promptMode ?? "unset"}`,
      );
    }
    const activeContextEngine = isRawModelRun ? undefined : params.contextEngine;
    const agentDir = params.agentDir ?? resolveOpenClawAgentDir();
    const diagnosticTrace = freezeDiagnosticTraceContext(
      createDiagnosticTraceContextFromActiveScope(),
    );
    const runTrace = freezeDiagnosticTraceContext(
      createChildDiagnosticTraceContext(diagnosticTrace),
    );
    const diagnosticRunBase = {
      runId: params.runId,
      ...(params.sessionKey && { sessionKey: params.sessionKey }),
      ...(params.sessionId && { sessionId: params.sessionId }),
      provider: params.provider,
      model: params.modelId,
      trigger: params.trigger,
      ...((params.messageChannel ?? params.messageProvider)
        ? { channel: params.messageChannel ?? params.messageProvider }
        : {}),
      trace: runTrace,
    };
    emitTrustedDiagnosticEvent({
      type: "run.started",
      ...diagnosticRunBase,
    });
    const diagnosticRunStartedAt = Date.now();
    let diagnosticRunCompleted = false;
    emitDiagnosticRunCompleted = (outcome, err) => {
      if (diagnosticRunCompleted) {
        return;
      }
      diagnosticRunCompleted = true;
      recordRunDone(diagnosticRunBase, diagnosticRunStartedAt, outcome, err);
      emitTrustedDiagnosticEvent({
        type: "run.completed",
        ...diagnosticRunBase,
        durationMs: Date.now() - diagnosticRunStartedAt,
        outcome,
        ...(err ? { errorCategory: diagnosticErrorCategory(err) } : {}),
      });
    };
    const toolsRaw =
      params.disableTools || isRawModelRun
        ? []
        : turnSpanSync(params.runId, "tools-build", () => {
            // FORK 2026-08-24 — `tools-build` measured p50 3,432ms / p90 5,124ms over n=85 runs,
            // with a floor of 2,610ms and NOT ONE run under a second. It is now the largest item
            // on the pre-model path by a factor of four, and it is SYNCHRONOUS, so every
            // millisecond of it also blocks every other session sharing this event loop.
            //
            // Three separate things happen in here and a single number cannot say which. Split
            // before theorising: the last four attempts to name a cost in this file from source
            // reading alone were all wrong, and the one that was right was measured.
            const toolRunContext = turnSpanSync(params.runId, "tools-run-context", () =>
              buildEmbeddedAttemptToolRunContext({ ...params, trace: runTrace }),
            );
            // The argument object is HOISTED into its own span, not passed inline. Evaluating it
            // runs `resolveAttemptSpawnWorkspaceDir`, `extractModelCompat` and
            // `resolveModelAuthMode` — real calls that happened inside `tools-build` but outside
            // every span it contained, which is exactly the blind spot that let 7.2s hide behind
            // three 0ms children.
            // Typed from the factory's own parameter rather than left to inference: hoisting the
            // literal out of the call removed its contextual type, so `onYield`'s parameter became
            // an implicit any. Naming the type here restores contextual typing for EVERY callback
            // in the object, including ones added later.
            const toolFactoryArgs: NonNullable<Parameters<typeof createOpenClawCodingTools>[0]> =
              turnSpanSync(params.runId, "tools-factory-args", () => ({
                agentId: sessionAgentId,
                ...toolRunContext,
                exec: {
                  ...params.execOverrides,
                  elevated: params.bashElevated,
                },
                sandbox,
                messageProvider: params.messageChannel ?? params.messageProvider,
                agentAccountId: params.agentAccountId,
                messageTo: params.messageTo,
                messageThreadId: params.messageThreadId,
                groupId: params.groupId,
                groupChannel: params.groupChannel,
                groupSpace: params.groupSpace,
                memberRoleIds: params.memberRoleIds,
                spawnedBy: params.spawnedBy,
                senderId: params.senderId,
                senderName: params.senderName,
                senderUsername: params.senderUsername,
                senderE164: params.senderE164,
                senderIsOwner: params.senderIsOwner,
                allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
                sessionKey: sandboxSessionKey,
                sessionId: params.sessionId,
                runId: params.runId,
                agentDir,
                workspaceDir: effectiveWorkspace,
                // When sandboxing uses a copied workspace (`ro` or `none`), effectiveWorkspace points
                // at the sandbox copy. Spawned subagents should inherit the real workspace instead.
                spawnWorkspaceDir: resolveAttemptSpawnWorkspaceDir({
                  sandbox,
                  resolvedWorkspace,
                }),
                config: params.config,
                abortSignal: runAbortController.signal,
                modelProvider: params.model.provider,
                modelId: params.modelId,
                modelCompat: extractModelCompat(params.model),
                modelApi: params.model.api,
                modelContextWindowTokens: params.model.contextWindow,
                modelAuthMode: resolveModelAuthMode(params.model.provider, params.config),
                currentChannelId: params.currentChannelId,
                currentThreadTs: params.currentThreadTs,
                currentMessageId: params.currentMessageId,
                replyToMode: params.replyToMode,
                hasRepliedRef: params.hasRepliedRef,
                modelHasVision: params.model.input?.includes("image") ?? false,
                requireExplicitMessageTarget:
                  params.requireExplicitMessageTarget ?? isSubagentSessionKey(params.sessionKey),
                disableMessageTool: params.disableMessageTool,
                forceMessageTool: params.forceMessageTool,
                onYield: (message) => {
                  yieldDetected = true;
                  yieldMessage = message;
                  queueYieldInterruptForSession?.();
                  runAbortController.abort("sessions_yield");
                  abortSessionForYield?.();
                },
              }));
            const allTools = createOpenClawCodingTools(toolFactoryArgs);
            return turnSpanSync(params.runId, "tools-allow", () =>
              applyEmbeddedAttemptToolsAllow(allTools, params.toolsAllow),
            );
          });
    const toolsEnabled = supportsModelTools(params.model);
    const bootstrapHasFileAccess = toolsEnabled && toolsRaw.some((tool) => tool.name === "read");
    // FORK 2026-08-23 — the `before:mcp-runtime` gap. Naming the gaps put 41s of a 90s turn
    // between `sandbox` and `mcp-runtime`, and these three bootstrap awaits are the only work
    // in that region. Spanned rather than reasoned about: the previous four attempts to name
    // this region's cost from source were all wrong.
    const bootstrapRouting = await turnSpan(params.runId, "bootstrap-routing", () =>
      resolveAttemptWorkspaceBootstrapRouting({
        isWorkspaceBootstrapPending,
        bootstrapContextRunKind: params.bootstrapContextRunKind,
        trigger: params.trigger,
        sessionKey: params.sessionKey,
        isPrimaryRun: isPrimaryBootstrapRun(params.sessionKey),
        isCanonicalWorkspace: params.isCanonicalWorkspace,
        effectiveWorkspace,
        resolvedWorkspace,
        hasBootstrapFileAccess: bootstrapHasFileAccess,
      }),
    );
    const bootstrapMode = bootstrapRouting.bootstrapMode;
    const shouldStripBootstrapFromContext = bootstrapRouting.shouldStripBootstrapFromContext;
    const {
      bootstrapFiles: hookAdjustedBootstrapFiles,
      contextFiles: resolvedContextFiles,
      shouldRecordCompletedBootstrapTurn,
    } = await turnSpan(params.runId, "bootstrap-context", () =>
      resolveAttemptBootstrapContext({
        // modelRun is a provider probe, not an agent turn. Keep AGENTS/BOOTSTRAP
        // context out even when the gateway is exercising the embedded runtime.
        contextInjectionMode: isRawModelRun ? "never" : contextInjectionMode,
        bootstrapContextMode: params.bootstrapContextMode,
        bootstrapContextRunKind: params.bootstrapContextRunKind ?? "default",
        bootstrapMode,
        sessionFile: params.sessionFile,
        hasCompletedBootstrapTurn,
        resolveBootstrapContextForRun: async () =>
          await turnSpan(params.runId, "bootstrap-files-read", () =>
            resolveBootstrapContextForRun({
              workspaceDir: resolvedWorkspace,
              config: params.config,
              sessionKey: params.sessionKey,
              sessionId: params.sessionId,
              warn: makeBootstrapWarn({
                sessionLabel,
                workspaceDir: resolvedWorkspace,
                warn: (message) => log.warn(message),
              }),
              contextMode: params.bootstrapContextMode,
              runKind: params.bootstrapContextRunKind,
              // FORK 2026-08-24 — split the 5.2s average (p50 35ms, max 81.9s) into its disk half
              // and its CPU half. `markSpan` rather than `turnSpan` because the durations are
              // measured inside the callee, which owns the two seams.
              onStage: (stage, ms) => markSpan(params.runId, stage, ms),
            }),
          ),
      }),
    );
    const remappedContextFiles = remapInjectedContextFilesToWorkspace({
      files: resolvedContextFiles,
      sourceWorkspaceDir: resolvedWorkspace,
      targetWorkspaceDir: effectiveWorkspace,
    });
    // FORK 2026-12-20: a small local model gets an answer scaffold and a lean context, one switch each
    // (local-model-scaffold.ts).
    const scaffoldedLocal = isScaffoldedLocalModel(params.model);
    const leanContext = usesLeanContext(params.model);
    const fullContextFiles = shouldStripBootstrapFromContext
      ? withoutBootstrapContextFile(remappedContextFiles)
      : remappedContextFiles;
    const contextFiles = leanContext ? leanContextFiles(fullContextFiles) : fullContextFiles;
    const bootstrapFilesForInjectionStats = shouldStripBootstrapFromContext
      ? hookAdjustedBootstrapFiles.filter((file) => file.name !== DEFAULT_BOOTSTRAP_FILENAME)
      : hookAdjustedBootstrapFiles;
    const bootstrapMaxChars = resolveBootstrapMaxChars(params.config);
    const bootstrapTotalMaxChars = resolveBootstrapTotalMaxChars(params.config);
    const bootstrapInjectionStats = buildBootstrapInjectionStats({
      bootstrapFiles: bootstrapFilesForInjectionStats,
      injectedFiles: contextFiles,
    });
    const bootstrapAnalysis = analyzeBootstrapBudget({
      files: bootstrapInjectionStats,
      bootstrapMaxChars,
      bootstrapTotalMaxChars,
    });
    const bootstrapPromptWarningMode = resolveBootstrapPromptTruncationWarningMode(params.config);
    const bootstrapPromptWarning = buildBootstrapPromptWarning({
      analysis: bootstrapAnalysis,
      mode: bootstrapPromptWarningMode,
      seenSignatures: params.bootstrapPromptWarningSignaturesSeen,
      previousSignature: params.bootstrapPromptWarningSignature,
      memoryIndex: {
        budget: analyzeMemoryIndexBudget({
          files: bootstrapInjectionStats,
          maxChars: resolveMemoryIndexMaxChars(params.config),
        }),
        mode: resolveMemoryIndexWarningMode(params.config),
      },
    });
    if (bootstrapPromptWarning.memoryIndexLogLine) {
      log.warn(bootstrapPromptWarning.memoryIndexLogLine);
    }
    const workspaceNotes: string[] = [];
    if (
      hookAdjustedBootstrapFiles.some(
        (file) => file.name === DEFAULT_BOOTSTRAP_FILENAME && !file.missing,
      )
    ) {
      workspaceNotes.push("Reminder: commit your changes in this workspace after edits.");
    }
    if (isEmbeddedMode()) {
      workspaceNotes.push(
        "Running in local embedded mode (no gateway). Most tools work locally. Gateway-dependent tools (canvas, nodes, cron, message, sessions_send, sessions_spawn, gateway) are unavailable. Subagent kill/steer require a gateway. Do not attempt to read gateway-specific files such as sessions.json, gateway.log, or gateway.pid.",
      );
    }

    const { defaultAgentId } = resolveSessionAgentIds({
      sessionKey: params.sessionKey,
      config: params.config,
      agentId: params.agentId,
    });
    const effectiveFsWorkspaceOnly = resolveAttemptFsWorkspaceOnly({
      config: params.config,
      sessionAgentId,
    });
    // Track sessions_yield tool invocation (callback pattern, like clientToolCallDetected)
    let yieldDetected = false;
    let yieldMessage: string | null = null;
    // Late-binding reference so onYield can abort the session (declared after tool creation)
    let abortSessionForYield: (() => void) | null = null;
    let queueYieldInterruptForSession: (() => void) | null = null;
    let yieldAbortSettled: Promise<void> | null = null;
    const runtimePlanModelContext = {
      workspaceDir: effectiveWorkspace,
      modelApi: params.model.api,
      model: params.model,
    };
    const tools = normalizeAgentRuntimeTools({
      runtimePlan: params.runtimePlan,
      tools: toolsEnabled ? toolsRaw : [],
      provider: params.provider,
      config: params.config,
      workspaceDir: effectiveWorkspace,
      env: process.env,
      modelId: params.modelId,
      modelApi: params.model.api,
      model: params.model,
    });
    const clientTools = toolsEnabled && !isRawModelRun ? params.clientTools : undefined;
    const bundleMcpEnabled = shouldCreateBundleMcpRuntimeForAttempt({
      toolsEnabled,
      disableTools: params.disableTools || isRawModelRun,
      toolsAllow: params.toolsAllow,
    });
    const bundleMcpSessionRuntime = bundleMcpEnabled
      ? await turnSpan(params.runId, "mcp-runtime", () =>
          getOrCreateSessionMcpRuntime({
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
            workspaceDir: effectiveWorkspace,
            cfg: params.config,
          }),
        )
      : undefined;
    const bundleMcpRuntime = bundleMcpSessionRuntime
      ? await turnSpan(params.runId, "mcp-tools", () =>
          materializeBundleMcpToolsForRun({
            runtime: bundleMcpSessionRuntime,
            reservedToolNames: [
              ...tools.map((tool) => tool.name),
              ...(clientTools?.map((tool) => tool.function.name) ?? []),
            ],
            // FORK 2026-08-24 — split the 1.3s average (p50 878ms, n=321) into the servers'
            // half and ours. See the note on `onStage` in the callee.
            onStage: (stage, ms) => markSpan(params.runId, stage, ms),
          }),
        )
      : undefined;
    const bundleLspRuntime =
      toolsEnabled && !isRawModelRun
        ? await turnSpan(params.runId, "lsp-runtime", () =>
            createBundleLspToolRuntime({
              workspaceDir: effectiveWorkspace,
              cfg: params.config,
              reservedToolNames: [
                ...tools.map((tool) => tool.name),
                ...(clientTools?.map((tool) => tool.function.name) ?? []),
                ...(bundleMcpRuntime?.tools.map((tool) => tool.name) ?? []),
              ],
            }),
          )
        : undefined;
    const filteredBundledTools = applyFinalEffectiveToolPolicy({
      bundledTools: [...(bundleMcpRuntime?.tools ?? []), ...(bundleLspRuntime?.tools ?? [])],
      config: params.config,
      sandboxToolPolicy: sandbox?.tools,
      sessionKey: sandboxSessionKey,
      agentId: sessionAgentId,
      modelProvider: params.provider,
      modelId: params.modelId,
      messageProvider: params.messageChannel ?? params.messageProvider,
      agentAccountId: params.agentAccountId,
      groupId: params.groupId,
      groupChannel: params.groupChannel,
      groupSpace: params.groupSpace,
      spawnedBy: params.spawnedBy,
      senderId: params.senderId,
      senderName: params.senderName,
      senderUsername: params.senderUsername,
      senderE164: params.senderE164,
      senderIsOwner: params.senderIsOwner,
      warn: (message) => log.warn(message),
    });
    // FORK 2026-09-30 (THALAMUS v4, unit D3): a registered digester may condense a long text tool result before it
    // enters the thread. Returns the same array when none is registered.
    const effectiveTools = wrapToolsWithDigest([...tools, ...filteredBundledTools], {
      runId: params.runId,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      agentId: params.agentId,
      trigger: params.trigger,
      provider: params.provider,
      model: params.modelId,
      api: params.model.api,
      thinkLevel: params.thinkLevel,
    });
    // Char weight of the tool schemas shipped with every request. pi's
    // estimateTokens() only walks messages, so the preemptive-compaction
    // precheck further down never counted tool schemas at all. Computed ONCE
    // here so the precheck never has to re-stringify every schema.
    // Known under-count — do not paper over it with a fudge factor:
    // JSON.stringify(parameters) is roughly 65-73% of the real wire payload and
    // provider-side schema framing is not counted.
    const effectiveToolSchemaChars = effectiveTools.reduce((sum, tool) => {
      const meta = tool as {
        name?: string;
        description?: string;
        label?: string;
        parameters?: unknown;
      };
      const summary = meta.description?.trim() || meta.label?.trim() || "";
      let schemaChars = 0;
      if (meta.parameters && typeof meta.parameters === "object") {
        try {
          schemaChars = JSON.stringify(meta.parameters).length;
        } catch {
          schemaChars = 0;
        }
      }
      return sum + (meta.name?.length ?? 0) + summary.length + schemaChars;
    }, 0);
    const allowedToolNames = collectAllowedToolNames({
      tools: effectiveTools,
      clientTools,
    });
    const explicitToolAllowlistSources = collectAttemptExplicitToolAllowlistSources({
      config: params.config,
      sessionKey: params.sessionKey,
      sandboxSessionKey,
      agentId: sessionAgentId,
      modelProvider: params.provider,
      modelId: params.modelId,
      messageProvider: params.messageChannel ?? params.messageProvider,
      agentAccountId: params.agentAccountId,
      groupId: params.groupId,
      groupChannel: params.groupChannel,
      groupSpace: params.groupSpace,
      spawnedBy: params.spawnedBy,
      senderId: params.senderId,
      senderName: params.senderName,
      senderUsername: params.senderUsername,
      senderE164: params.senderE164,
      sandboxToolPolicy: sandbox?.tools,
      toolsAllow: params.toolsAllow,
    });
    const emptyExplicitToolAllowlistError = buildEmptyExplicitToolAllowlistError({
      sources: explicitToolAllowlistSources,
      callableToolNames: effectiveTools.map((tool) => tool.name),
      toolsEnabled,
      disableTools: params.disableTools,
    });
    logAgentRuntimeToolDiagnostics({
      runtimePlan: params.runtimePlan,
      tools: effectiveTools,
      provider: params.provider,
      config: params.config,
      workspaceDir: effectiveWorkspace,
      env: process.env,
      modelId: params.modelId,
      modelApi: params.model.api,
      model: params.model,
    });

    const machineName = await getMachineDisplayName();
    const runtimeChannel = normalizeMessageChannel(params.messageChannel ?? params.messageProvider);
    let runtimeCapabilities = runtimeChannel
      ? (resolveChannelCapabilities({
          cfg: params.config,
          channel: runtimeChannel,
          accountId: params.agentAccountId,
        }) ?? [])
      : undefined;
    const promptCapabilities =
      runtimeChannel && params.config
        ? resolveChannelMessageToolCapabilities({
            cfg: params.config,
            channel: runtimeChannel,
            accountId: params.agentAccountId,
          })
        : [];
    if (promptCapabilities.length > 0) {
      runtimeCapabilities ??= [];
      const seenCapabilities = new Set(
        runtimeCapabilities.map((cap) => normalizeOptionalLowercaseString(cap)).filter(Boolean),
      );
      for (const capability of promptCapabilities) {
        const normalizedCapability = normalizeOptionalLowercaseString(capability);
        if (!normalizedCapability || seenCapabilities.has(normalizedCapability)) {
          continue;
        }
        seenCapabilities.add(normalizedCapability);
        runtimeCapabilities.push(capability);
      }
    }
    const reactionGuidance =
      runtimeChannel && params.config
        ? resolveChannelReactionGuidance({
            cfg: params.config,
            channel: runtimeChannel,
            accountId: params.agentAccountId,
          })
        : undefined;
    const sandboxInfo = buildEmbeddedSandboxInfo(sandbox, params.bashElevated);
    const reasoningTagHint = isReasoningTagProvider(params.provider, {
      config: params.config,
      workspaceDir: effectiveWorkspace,
      env: process.env,
      modelId: params.modelId,
      modelApi: params.model.api,
      model: params.model,
    });
    // Resolve channel-specific message actions for system prompt
    const channelActions = runtimeChannel
      ? listChannelSupportedActions(
          buildEmbeddedMessageActionDiscoveryInput({
            cfg: params.config,
            channel: runtimeChannel,
            currentChannelId: params.currentChannelId,
            currentThreadTs: params.currentThreadTs,
            currentMessageId: params.currentMessageId,
            accountId: params.agentAccountId,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
            agentId: sessionAgentId,
            senderId: params.senderId,
            senderIsOwner: params.senderIsOwner,
          }),
        )
      : undefined;
    const messageToolHints = runtimeChannel
      ? resolveChannelMessageToolHints({
          cfg: params.config,
          channel: runtimeChannel,
          accountId: params.agentAccountId,
        })
      : undefined;

    const defaultModelRef = resolveDefaultModelForAgent({
      cfg: params.config ?? {},
      agentId: sessionAgentId,
    });
    const defaultModelLabel = `${defaultModelRef.provider}/${defaultModelRef.model}`;
    const { runtimeInfo, userTimezone, userTime, userTimeFormat } = buildSystemPromptParams({
      config: params.config,
      agentId: sessionAgentId,
      workspaceDir: effectiveWorkspace,
      cwd: effectiveWorkspace,
      runtime: {
        host: machineName,
        os: `${os.type()} ${os.release()}`,
        arch: os.arch(),
        node: process.version,
        model: `${params.provider}/${params.modelId}`,
        defaultModel: defaultModelLabel,
        shell: detectRuntimeShell(),
        channel: runtimeChannel,
        capabilities: runtimeCapabilities,
        channelActions,
      },
    });
    const isDefaultAgent = sessionAgentId === defaultAgentId;
    const promptMode =
      params.promptMode ??
      (isRawModelRun ? "none" : resolvePromptModeForSession(params.sessionKey));

    // When toolsAllow is set, use minimal prompt and strip skills catalog
    const effectivePromptMode = params.toolsAllow?.length ? ("minimal" as const) : promptMode;
    const effectiveSkillsPrompt = params.toolsAllow?.length
      ? undefined
      : leanContext
        ? leanSkillsPrompt(skillsPrompt)
        : skillsPrompt;
    const openClawReferences = await resolveOpenClawReferencePaths({
      workspaceDir: effectiveWorkspace,
      argv1: process.argv[1],
      cwd: effectiveWorkspace,
      moduleUrl: import.meta.url,
    });
    const ttsHint = params.config
      ? buildTtsSystemPromptHint(params.config, sessionAgentId)
      : undefined;
    const ownerDisplay = resolveOwnerDisplaySetting(params.config);
    const heartbeatPrompt = shouldInjectHeartbeatPrompt({
      config: params.config,
      agentId: sessionAgentId,
      defaultAgentId,
      isDefaultAgent,
      trigger: params.trigger,
    })
      ? resolveHeartbeatPromptForSystemPrompt({
          config: params.config,
          agentId: sessionAgentId,
          defaultAgentId,
        })
      : undefined;
    const promptContributionContext = {
      config: params.config,
      agentDir: params.agentDir,
      workspaceDir: effectiveWorkspace,
      provider: params.provider,
      modelId: params.modelId,
      promptMode: effectivePromptMode,
      runtimeChannel,
      runtimeCapabilities,
      agentId: sessionAgentId,
    };
    const promptContribution =
      params.runtimePlan?.prompt.resolveSystemPromptContribution(promptContributionContext) ??
      resolveProviderSystemPromptContribution({
        provider: params.provider,
        config: params.config,
        workspaceDir: effectiveWorkspace,
        context: promptContributionContext,
      });

    const builtAppendPrompt = turnSpanSync(
      params.runId,
      "system-prompt-build",
      () =>
        resolveSystemPromptOverride({
          config: params.config,
          agentId: sessionAgentId,
        }) ??
        buildEmbeddedSystemPrompt({
          workspaceDir: effectiveWorkspace,
          identityLine: resolveSystemPromptIdentityLine({
            config: params.config,
            agentId: sessionAgentId,
          }),
          defaultThinkLevel: params.thinkLevel,
          reasoningLevel: params.reasoningLevel ?? "off",
          extraSystemPrompt: scaffoldedLocal
            ? withLeanAnswerContract(params.extraSystemPrompt)
            : params.extraSystemPrompt,
          ownerNumbers: params.ownerNumbers,
          ownerDisplay: ownerDisplay.ownerDisplay,
          ownerDisplaySecret: ownerDisplay.ownerDisplaySecret,
          reasoningTagHint,
          heartbeatPrompt,
          skillsPrompt: effectiveSkillsPrompt,
          docsPath: openClawReferences.docsPath ?? undefined,
          sourcePath: openClawReferences.sourcePath ?? undefined,
          ttsHint,
          workspaceNotes: workspaceNotes?.length ? workspaceNotes : undefined,
          reactionGuidance,
          promptMode: effectivePromptMode,
          sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
          silentReplyPromptMode: params.silentReplyPromptMode,
          acpEnabled: isAcpRuntimeSpawnAvailable({
            config: params.config,
            sandboxed: sandboxInfo?.enabled === true,
          }),
          nativeCommandGuidanceLines: listRegisteredPluginAgentPromptGuidance(),
          runtimeInfo,
          messageToolHints,
          sandboxInfo,
          tools: effectiveTools,
          modelAliasLines: buildModelAliasLines(params.config),
          userTimezone,
          userTime,
          userTimeFormat,
          contextFiles,
          includeMemorySection: !activeContextEngine || activeContextEngine.info.id === "legacy",
          memoryCitationsMode: params.config?.memory?.citations,
          promptContribution,
          narrateToolCalls: scaffoldedLocal,
        }),
    );
    const appendPrompt = isRawModelRun
      ? ""
      : transformProviderSystemPrompt({
          provider: params.provider,
          config: params.config,
          workspaceDir: effectiveWorkspace,
          context: {
            config: params.config,
            agentDir: params.agentDir,
            workspaceDir: effectiveWorkspace,
            provider: params.provider,
            modelId: params.modelId,
            promptMode: effectivePromptMode,
            runtimeChannel,
            runtimeCapabilities,
            agentId: sessionAgentId,
            systemPrompt: builtAppendPrompt,
          },
        });
    const systemPromptReport = buildSystemPromptReport({
      source: "run",
      generatedAt: Date.now(),
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      provider: params.provider,
      model: params.modelId,
      workspaceDir: effectiveWorkspace,
      bootstrapMaxChars,
      bootstrapTotalMaxChars,
      bootstrapTruncation: buildBootstrapTruncationReportMeta({
        analysis: bootstrapAnalysis,
        warningMode: bootstrapPromptWarningMode,
        warning: bootstrapPromptWarning,
      }),
      sandbox: (() => {
        const runtime = resolveSandboxRuntimeStatus({
          cfg: params.config,
          sessionKey: sandboxSessionKey,
        });
        return { mode: runtime.mode, sandboxed: runtime.sandboxed };
      })(),
      systemPrompt: appendPrompt,
      bootstrapFiles: hookAdjustedBootstrapFiles,
      injectedFiles: contextFiles,
      skillsPrompt,
      tools: effectiveTools,
    });
    const systemPromptOverride = createSystemPromptOverride(appendPrompt);
    let systemPromptText = systemPromptOverride();
    const userPromptPrefixText = bootstrapRouting.userPromptPrefixText;

    // Keep the session lock scoped to transcript/session mutations. Cold plugin
    // and tool setup can be slow, and holding the lock there blocks CLI fallback
    // from taking over the same session when a gateway run stalls before model I/O.
    const sessionLock = await turnSpan(params.runId, "session-lock", () =>
      acquireSessionWriteLock({
        sessionFile: params.sessionFile,
        maxHoldMs: resolveSessionLockMaxHoldFromTimeout({
          timeoutMs: resolveRunTimeoutWithCompactionGraceMs({
            runTimeoutMs: params.timeoutMs,
            compactionTimeoutMs: resolveCompactionTimeoutMs(params.config),
          }),
        }),
      }),
    );

    let sessionManager: ReturnType<typeof guardSessionManager> | undefined;
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    let removeToolResultContextGuard: (() => void) | undefined;
    let trajectoryRecorder: ReturnType<typeof createTrajectoryRuntimeRecorder> | null = null;
    let trajectoryEndRecorded = false;
    try {
      await turnSpan(params.runId, "session-repair", () =>
        repairSessionFileIfNeeded({
          sessionFile: params.sessionFile,
          warn: (message) => log.warn(message),
        }),
      );
      const hadSessionFile = await fs
        .stat(params.sessionFile)
        .then(() => true)
        .catch(() => false);

      const transcriptPolicy = resolveAttemptTranscriptPolicy({
        runtimePlan: params.runtimePlan,
        runtimePlanModelContext,
        provider: params.provider,
        modelId: params.modelId,
        config: params.config,
        env: process.env,
      });

      await turnSpan(params.runId, "session-prewarm", () => prewarmSessionFile(params.sessionFile));
      // FORK 2026-12-25 (s20): a big transcript is parsed in short slices that yield to the
      // loop, from a private cache that parses only the bytes appended since the last run. A
      // 264 MB mega-chat froze the loop 3.5-8.2 s here on every run with the old synchronous
      // open. Small files keep the old open (one whole-file parse, FORK 2026-12-09).
      const openedSessionManager = await turnSpan(params.runId, "session-open", () =>
        openSessionManagerForRun(params.sessionFile),
      );
      sessionManager = guardSessionManager(openedSessionManager, {
        agentId: sessionAgentId,
        sessionKey: params.sessionKey,
        config: params.config,
        contextWindowTokens: params.contextTokenBudget,
        inputProvenance: params.inputProvenance,
        allowSyntheticToolResults: transcriptPolicy.allowSyntheticToolResults,
        missingToolResultText:
          params.model.api === "openai-responses" ||
          params.model.api === "azure-openai-responses" ||
          params.model.api === "openai-codex-responses"
            ? "aborted"
            : undefined,
        allowedToolNames,
      });
      trackSessionManagerAccess(params.sessionFile);

      await turnSpan(params.runId, "context-bootstrap", () =>
        runAttemptContextEngineBootstrap({
          hadSessionFile,
          contextEngine: activeContextEngine,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          sessionFile: params.sessionFile,
          sessionManager,
          runtimeContext: buildAfterTurnRuntimeContext({
            attempt: params,
            workspaceDir: effectiveWorkspace,
            agentDir,
            tokenBudget: params.contextTokenBudget,
          }),
          runMaintenance: async (contextParams) =>
            await runContextEngineMaintenance({
              contextEngine: contextParams.contextEngine as never,
              sessionId: contextParams.sessionId,
              sessionKey: contextParams.sessionKey,
              sessionFile: contextParams.sessionFile,
              reason: contextParams.reason,
              sessionManager: contextParams.sessionManager as never,
              runtimeContext: contextParams.runtimeContext,
            }),
          warn: (message) => log.warn(message),
        }),
      );

      await turnSpan(params.runId, "session-manager-prepare", () =>
        prepareSessionManagerForRun({
          sessionManager,
          sessionFile: params.sessionFile,
          hadSessionFile,
          sessionId: params.sessionId,
          cwd: effectiveWorkspace,
        }),
      );

      const settingsManager = createPreparedEmbeddedPiSettingsManager({
        cwd: effectiveWorkspace,
        agentDir,
        cfg: params.config,
        contextTokenBudget: params.contextTokenBudget,
      });
      // FORK 2026-07-28: hoisted so the post-reload re-application below is provably the
      // SAME call. reload() discards applyOverrides mutations; see the guard's JSDoc.
      const piAutoCompactionGuardArgs = {
        settingsManager,
        contextEngineInfo: activeContextEngine?.info,
        compactionMode: resolveCompactionMode(params.config),
      };
      applyPiAutoCompactionGuard(piAutoCompactionGuardArgs);

      // Sets compaction/pruning runtime state and returns extension factories
      // that must be passed to the resource loader for the safeguard to be active.
      const extensionFactories = buildEmbeddedExtensionFactories({
        cfg: params.config,
        sessionManager,
        provider: params.provider,
        modelId: params.modelId,
        model: params.model,
      });
      const resourceLoader = new DefaultResourceLoader({
        cwd: resolvedWorkspace,
        agentDir,
        settingsManager,
        extensionFactories,
      });
      await turnSpan(params.runId, "resource-reload", () => resourceLoader.reload());
      // DefaultResourceLoader.reload() rehydrates settings from disk and can drop OpenClaw
      // compaction overrides applied in createPreparedEmbeddedPiSettingsManager.
      applyPiCompactionSettingsFromConfig({
        settingsManager,
        cfg: params.config,
        contextTokenBudget: params.contextTokenBudget,
      });
      // FORK 2026-07-28: the auto-compaction guard is an applyOverrides mutation on the
      // MERGED settings, so reload() wipes it exactly like the reserve/keepRecent overrides
      // above. Re-applying is mandatory — without it pi's decider comes back to life
      // mid-attempt and resumes compacting on the turn-aggregate usage field.
      applyPiAutoCompactionGuard(piAutoCompactionGuardArgs);

      // Get hook runner early so it's available when creating tools
      const hookRunner = getGlobalHookRunner();

      const { customTools } = splitSdkTools({
        tools: effectiveTools,
        sandboxEnabled: !!sandbox?.enabled,
      });

      // Add client tools (OpenResponses hosted tools) to customTools
      let clientToolCallDetected: { name: string; params: Record<string, unknown> } | null = null;
      const clientToolLoopDetection = resolveToolLoopDetectionConfig({
        cfg: params.config,
        agentId: sessionAgentId,
      });
      // Exact raw names of every tool registered for this run, including
      // bundled/plugin tools. Used as the raw-name set for the trusted local
      // MEDIA: passthrough gate: a normalized alias is not sufficient — the
      // emitted tool name must match an exact registration of this run.
      const builtinToolNames = new Set(
        effectiveTools.flatMap((tool) => {
          const name = (tool.name ?? "").trim();
          return name ? [name] : [];
        }),
      );
      // Admission-time conflict check only against non-plugin core tools, to
      // preserve prior behavior where client tools may coexist with unrelated
      // plugin tool names. MEDIA passthrough is still gated by the raw-name
      // set above, so a client tool that normalize-collides with a plugin
      // tool cannot inherit the plugin's local-media trust.
      const coreBuiltinToolNames = new Set(
        effectiveTools.flatMap((tool) => {
          const name = (tool.name ?? "").trim();
          if (!name || getPluginToolMeta(tool)) {
            return [];
          }
          return [name];
        }),
      );
      const clientToolNameConflicts = findClientToolNameConflicts({
        tools: clientTools ?? [],
        existingToolNames: [...coreBuiltinToolNames, ...PI_RESERVED_TOOL_NAMES],
      });
      if (clientToolNameConflicts.length > 0) {
        throw createClientToolNameConflictError(clientToolNameConflicts);
      }
      const clientToolDefs = clientTools
        ? toClientToolDefinitions(
            clientTools,
            (toolName, toolParams) => {
              clientToolCallDetected = { name: toolName, params: toolParams };
            },
            {
              agentId: sessionAgentId,
              sessionKey: sandboxSessionKey,
              sessionId: params.sessionId,
              runId: params.runId,
              loopDetection: clientToolLoopDetection,
            },
          )
        : [];

      const allCustomTools = [...customTools, ...clientToolDefs];
      // Pi treats `tools` as a name allowlist during session creation. Pass the
      // exact OpenClaw-managed registrations so custom tools survive startup and
      // client-provided names do not broaden the prompt/runtime boundary.
      const sessionToolAllowlist = toSessionToolAllowlist(
        collectRegisteredToolNames(allCustomTools),
      );

      // FORK 2026-12-25 (s20): every stage after session-open is spanned, so a stall in it is named.
      const createdSession = await turnSpan(params.runId, "agent-session-create", () =>
        createEmbeddedAgentSessionWithResourceLoader<
          Awaited<ReturnType<typeof createAgentSession>>
        >({
          createAgentSession: async (options) =>
            await createAgentSession(
              options as unknown as Parameters<typeof createAgentSession>[0],
            ),
          options: {
            cwd: resolvedWorkspace,
            agentDir,
            authStorage: params.authStorage,
            modelRegistry: params.modelRegistry,
            model: params.model,
            thinkingLevel: mapThinkingLevel(params.thinkLevel),
            tools: sessionToolAllowlist,
            customTools: allCustomTools,
            sessionManager,
            settingsManager,
            resourceLoader,
          },
        }),
      );
      session = createdSession.session;
      applySystemPromptOverrideToSession(session, systemPromptText);
      if (!session) {
        throw new Error("Embedded agent session missing");
      }
      session.setActiveToolsByName(sessionToolAllowlist);
      const activeSession = session;
      if (isRawModelRun) {
        // Raw model probes should measure exactly the requested prompt against
        // the selected provider/model. Reset clears restored transcript state
        // and queues; the empty system override prevents Pi from rebuilding the
        // normal OpenClaw agent/tool prompt when `session.prompt()` starts.
        activeSession.agent.reset();
        applySystemPromptOverrideToSession(activeSession, "");
        systemPromptText = "";
      }
      if (typeof activeSession.agent.convertToLlm === "function") {
        const baseConvertToLlm = activeSession.agent.convertToLlm.bind(activeSession.agent);
        activeSession.agent.convertToLlm = async (messages) =>
          await baseConvertToLlm(normalizeMessagesForLlmBoundary(messages));
      }
      let prePromptMessageCount = activeSession.messages.length;
      let unwindowedContextEngineMessagesForPrecheck: AgentMessage[] | undefined;
      abortSessionForYield = () => {
        yieldAbortSettled = Promise.resolve(activeSession.abort());
      };
      queueYieldInterruptForSession = () => {
        queueSessionsYieldInterruptMessage(activeSession);
      };
      if (!activeContextEngine || activeContextEngine.info.ownsCompaction !== true) {
        removeToolResultContextGuard = installToolResultContextGuard({
          agent: activeSession.agent,
          contextWindowTokens: Math.max(
            1,
            Math.floor(
              params.model.contextWindow ?? params.model.maxTokens ?? DEFAULT_CONTEXT_TOKENS,
            ),
          ),
        });
      } else {
        removeToolResultContextGuard = installContextEngineLoopHook({
          agent: activeSession.agent,
          contextEngine: activeContextEngine,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          sessionFile: params.sessionFile,
          tokenBudget: params.contextTokenBudget,
          modelId: params.modelId,
          getPrePromptMessageCount: () => prePromptMessageCount,
          getRuntimeContext: ({ messages, prePromptMessageCount: loopPrePromptMessageCount }) =>
            buildAfterTurnRuntimeContext({
              attempt: params,
              workspaceDir: effectiveWorkspace,
              agentDir,
              tokenBudget: params.contextTokenBudget,
              promptCache:
                promptCache ??
                buildLoopPromptCacheInfo({
                  messagesSnapshot: messages,
                  prePromptMessageCount: loopPrePromptMessageCount,
                  retention: effectivePromptCacheRetention,
                  fallbackLastCacheTouchAt: readLastCacheTtlTimestamp(sessionManager, {
                    provider: params.provider,
                    modelId: params.modelId,
                  }),
                }),
            }),
        });
      }
      const removeLoopContextGuard = removeToolResultContextGuard;
      const removeHistoryImagePruneContextTransform = installHistoryImagePruneContextTransform(
        activeSession.agent,
      );
      removeToolResultContextGuard = () => {
        removeHistoryImagePruneContextTransform();
        removeLoopContextGuard?.();
      };
      const cacheTrace = createCacheTrace({
        cfg: params.config,
        env: process.env,
        runId: params.runId,
        sessionId: activeSession.sessionId,
        sessionKey: params.sessionKey,
        provider: params.provider,
        modelId: params.modelId,
        modelApi: params.model.api,
        workspaceDir: params.workspaceDir,
      });
      const anthropicPayloadLogger = createAnthropicPayloadLogger({
        env: process.env,
        runId: params.runId,
        sessionId: activeSession.sessionId,
        sessionKey: params.sessionKey,
        provider: params.provider,
        modelId: params.modelId,
        modelApi: params.model.api,
        workspaceDir: params.workspaceDir,
      });
      trajectoryRecorder = createTrajectoryRuntimeRecorder({
        cfg: params.config,
        env: process.env,
        runId: params.runId,
        sessionId: activeSession.sessionId,
        sessionKey: params.sessionKey,
        sessionFile: params.sessionFile,
        provider: params.provider,
        modelId: params.modelId,
        modelApi: params.model.api,
        workspaceDir: params.workspaceDir,
      });
      trajectoryRecorder?.recordEvent("session.started", {
        trigger: params.trigger,
        sessionFile: params.sessionFile,
        workspaceDir: effectiveWorkspace,
        agentId: sessionAgentId,
        messageProvider: params.messageProvider,
        messageChannel: params.messageChannel,
        toolCount: effectiveTools.length,
        clientToolCount: clientToolDefs.length,
      });
      trajectoryRecorder?.recordEvent(
        "trace.metadata",
        buildTrajectoryRunMetadata({
          env: process.env,
          config: params.config,
          workspaceDir: effectiveWorkspace,
          sessionFile: params.sessionFile,
          sessionKey: params.sessionKey,
          agentId: sessionAgentId,
          trigger: params.trigger,
          messageProvider: params.messageProvider,
          messageChannel: params.messageChannel,
          provider: params.provider,
          modelId: params.modelId,
          modelApi: params.model.api,
          timeoutMs: params.timeoutMs,
          fastMode: params.fastMode,
          thinkLevel: params.thinkLevel,
          reasoningLevel: params.reasoningLevel,
          toolResultFormat: params.toolResultFormat,
          disableTools: params.disableTools,
          toolsAllow: params.toolsAllow,
          skillsSnapshot: params.skillsSnapshot,
          systemPromptReport,
          userPromptPrefixText,
        }),
      );

      // Rebuild each turn from the session's original stream base so prior-turn
      // wrappers do not pin us to stale provider/API transport behavior.
      const defaultSessionStreamFn = resolveEmbeddedAgentBaseStreamFn({
        session: activeSession,
      });
      const providerStreamFn = registerProviderStreamForModel({
        model: params.model,
        cfg: params.config,
        agentDir,
        workspaceDir: effectiveWorkspace,
      });
      const shouldUseWebSocketTransport = shouldUseOpenAIWebSocketTransport({
        provider: params.provider,
        modelApi: params.model.api,
        modelBaseUrl: params.model.baseUrl,
      });
      const wsApiKey = shouldUseWebSocketTransport
        ? await resolveEmbeddedAgentApiKey({
            provider: params.provider,
            resolvedApiKey: params.resolvedApiKey,
            authStorage: params.authStorage,
          })
        : undefined;
      if (shouldUseWebSocketTransport && !wsApiKey) {
        log.warn(
          `[ws-stream] no API key for provider=${params.provider}; keeping session-managed HTTP transport`,
        );
      }
      const streamStrategy = describeEmbeddedAgentStreamStrategy({
        currentStreamFn: defaultSessionStreamFn,
        providerStreamFn,
        shouldUseWebSocketTransport,
        wsApiKey,
        model: params.model,
      });
      activeSession.agent.streamFn = resolveEmbeddedAgentStreamFn({
        currentStreamFn: defaultSessionStreamFn,
        providerStreamFn,
        shouldUseWebSocketTransport,
        wsApiKey,
        sessionId: params.sessionId,
        signal: runAbortController.signal,
        model: params.model,
        resolvedApiKey: params.resolvedApiKey,
        authStorage: params.authStorage,
      });
      const providerTextTransforms = resolveProviderTextTransforms({
        provider: params.provider,
        config: params.config,
        workspaceDir: effectiveWorkspace,
      });
      if (providerTextTransforms) {
        activeSession.agent.streamFn = wrapStreamFnTextTransforms({
          streamFn: activeSession.agent.streamFn,
          input: providerTextTransforms.input,
          output: providerTextTransforms.output,
          transformSystemPrompt: false,
        });
      }

      const resolvedTransport = resolveExplicitSettingsTransport({
        settingsManager,
        sessionTransport: activeSession.agent.transport,
      });
      const streamExtraParamsOverride = {
        ...params.streamParams,
        fastMode: params.fastMode,
      };
      const preparedRuntimeExtraParams = params.runtimePlan?.transport.resolveExtraParams({
        extraParamsOverride: streamExtraParamsOverride,
        thinkingLevel: params.thinkLevel,
        agentId: sessionAgentId,
        workspaceDir: effectiveWorkspace,
        model: params.model,
        resolvedTransport,
      });
      const { effectiveExtraParams } = applyExtraParamsToAgent(
        activeSession.agent,
        params.config,
        params.provider,
        params.modelId,
        streamExtraParamsOverride,
        params.thinkLevel,
        sessionAgentId,
        effectiveWorkspace,
        params.model,
        agentDir,
        resolvedTransport,
        preparedRuntimeExtraParams
          ? { preparedExtraParams: preparedRuntimeExtraParams }
          : undefined,
      );
      const effectivePromptCacheRetention = resolveCacheRetention(
        effectiveExtraParams,
        params.provider,
        params.model.api,
        params.modelId,
      );
      const agentTransportOverride = resolveAgentTransportOverride({
        settingsManager,
        effectiveExtraParams,
      });
      const effectiveAgentTransport = agentTransportOverride ?? activeSession.agent.transport;
      if (agentTransportOverride && activeSession.agent.transport !== agentTransportOverride) {
        const previousTransport = activeSession.agent.transport;
        log.debug(
          `embedded agent transport override: ${previousTransport} -> ${agentTransportOverride} ` +
            `(${params.provider}/${params.modelId})`,
        );
      }

      const cacheObservabilityEnabled = Boolean(cacheTrace) || log.isEnabled("debug");
      const promptCacheToolNames = collectPromptCacheToolNames(
        allCustomTools as Array<{ name?: string }>,
      );
      let promptCacheChangesForTurn: PromptCacheChange[] | null = null;

      if (cacheTrace) {
        cacheTrace.recordStage("session:loaded", {
          messages: activeSession.messages,
          system: systemPromptText,
          note: "after session create",
        });
        activeSession.agent.streamFn = cacheTrace.wrapStreamFn(activeSession.agent.streamFn);
      }

      // Anthropic Claude endpoints can reject replayed `thinking` blocks
      // (e.g. thinkingSignature:"reasoning_text") on any follow-up provider
      // call, including tool continuations. Wrap the stream function so every
      // outbound request sees sanitized messages.
      if (transcriptPolicy.dropThinkingBlocks || transcriptPolicy.dropReasoningFromHistory) {
        const inner = activeSession.agent.streamFn;
        activeSession.agent.streamFn = (model, context, options) => {
          const ctx = context as unknown as { messages?: unknown };
          const messages = ctx?.messages;
          if (!Array.isArray(messages)) {
            return inner(model, context, options);
          }
          const reasoningSanitized = transcriptPolicy.dropReasoningFromHistory
            ? dropReasoningFromHistory(messages as unknown as AgentMessage[])
            : (messages as unknown as AgentMessage[]);
          const sanitized = transcriptPolicy.dropThinkingBlocks
            ? (dropThinkingBlocks(reasoningSanitized) as unknown)
            : (reasoningSanitized as unknown);
          if (sanitized === messages) {
            return inner(model, context, options);
          }
          const nextContext = {
            ...(context as unknown as Record<string, unknown>),
            messages: sanitized,
          } as unknown;
          return inner(model, nextContext as typeof context, options);
        };
      }

      // Mistral (and other strict providers) reject tool call IDs that don't match their
      // format requirements (e.g. [a-zA-Z0-9]{9}). sanitizeSessionHistory only processes
      // historical messages at attempt start, but the agent loop's internal tool call →
      // tool result cycles bypass that path. Wrap streamFn so every outbound request
      // sees sanitized tool call IDs.
      const isOpenAIResponsesApi =
        params.model.api === "openai-responses" ||
        params.model.api === "azure-openai-responses" ||
        params.model.api === "openai-codex-responses";

      if (
        transcriptPolicy.sanitizeToolCallIds &&
        transcriptPolicy.toolCallIdMode &&
        !isOpenAIResponsesApi
      ) {
        const inner = activeSession.agent.streamFn;
        const mode = transcriptPolicy.toolCallIdMode;
        activeSession.agent.streamFn = (model, context, options) => {
          const ctx = context as unknown as { messages?: unknown };
          const messages = ctx?.messages;
          if (!Array.isArray(messages)) {
            return inner(model, context, options);
          }
          const nextMessages = sanitizeReplayToolCallIdsForStream({
            messages: messages as AgentMessage[],
            mode,
            allowedToolNames,
            preserveNativeAnthropicToolUseIds: transcriptPolicy.preserveNativeAnthropicToolUseIds,
            preserveReplaySafeThinkingToolCallIds: shouldAllowProviderOwnedThinkingReplay({
              modelApi: (model as { api?: unknown })?.api as string | null | undefined,
              policy: transcriptPolicy,
            }),
            repairToolUseResultPairing: transcriptPolicy.repairToolUseResultPairing,
          });
          if (nextMessages === messages) {
            return inner(model, context, options);
          }
          const nextContext = {
            ...(context as unknown as Record<string, unknown>),
            messages: nextMessages,
          } as unknown;
          return inner(model, nextContext as typeof context, options);
        };
      }

      if (isOpenAIResponsesApi) {
        const inner = activeSession.agent.streamFn;
        activeSession.agent.streamFn = (model, context, options) => {
          const ctx = context as unknown as { messages?: unknown };
          const messages = ctx?.messages;
          if (!Array.isArray(messages)) {
            return inner(model, context, options);
          }
          // Strip orphaned reasoning blocks first, then fix function-call
          // pairing — matches the call order in google.ts.
          const reasoningSanitized = downgradeOpenAIReasoningBlocks(messages as AgentMessage[]);
          const sanitized = downgradeOpenAIFunctionCallReasoningPairs(reasoningSanitized);
          if (sanitized === messages) {
            return inner(model, context, options);
          }
          const nextContext = {
            ...(context as unknown as Record<string, unknown>),
            messages: sanitized,
          } as unknown;
          return inner(model, nextContext as typeof context, options);
        };
      }

      const innerStreamFn = activeSession.agent.streamFn;
      activeSession.agent.streamFn = (model, context, options) => {
        const signal = runAbortController.signal as AbortSignal & { reason?: unknown };
        if (yieldDetected && signal.aborted && signal.reason === "sessions_yield") {
          return createYieldAbortedResponse(model) as unknown as Awaited<
            ReturnType<typeof innerStreamFn>
          >;
        }
        return innerStreamFn(model, context, options);
      };

      // Some models emit tool names with surrounding whitespace (e.g. " read ").
      // pi-agent-core dispatches tool calls with exact string matching, so normalize
      // names on the live response stream before tool execution.
      activeSession.agent.streamFn = wrapStreamFnSanitizeMalformedToolCalls(
        activeSession.agent.streamFn,
        allowedToolNames,
        transcriptPolicy,
      );
      activeSession.agent.streamFn = wrapStreamFnTrimToolCallNames(
        activeSession.agent.streamFn,
        allowedToolNames,
        {
          unknownToolThreshold: resolveUnknownToolGuardThreshold(clientToolLoopDetection),
        },
      );

      if (
        shouldRepairMalformedToolCallArguments({
          provider: params.provider,
          modelApi: params.model.api,
        })
      ) {
        activeSession.agent.streamFn = wrapStreamFnRepairMalformedToolCallArguments(
          activeSession.agent.streamFn,
        );
      }

      if (resolveToolCallArgumentsEncoding(params.model) === "html-entities") {
        activeSession.agent.streamFn = wrapStreamFnDecodeXaiToolCallArguments(
          activeSession.agent.streamFn,
        );
      }

      // After the argument repairs above: the label is made from the call's final arguments.
      if (scaffoldedLocal) {
        activeSession.agent.streamFn = wrapStreamFnLocalToolLabels(activeSession.agent.streamFn);
        activeSession.agent.streamFn = wrapStreamFnMarkOtherModelTurns(
          activeSession.agent.streamFn,
        );
      }

      if (anthropicPayloadLogger) {
        activeSession.agent.streamFn = anthropicPayloadLogger.wrapStreamFn(
          activeSession.agent.streamFn,
        );
      }
      // Anthropic-compatible providers can add new stop reasons before pi-ai maps them.
      // Recover the known "sensitive" stop reason here so a model refusal does not
      // bubble out as an uncaught runner error and stall channel polling.
      activeSession.agent.streamFn = wrapStreamFnHandleSensitiveStopReason(
        activeSession.agent.streamFn,
      );

      let idleTimeoutTrigger: ((error: Error) => void) | undefined;

      // Sliding wall-clock timeout support: track the last real agent event
      // (stream token, tool result, assistant message start) so the run abort
      // timer can distinguish an actively-working turn from a silent hang.
      // Bumped only on real events, never on a timer.
      const runStartedAtMs = Date.now();
      let lastActivityAtMs = runStartedAtMs;
      const bumpRunActivity = () => {
        lastActivityAtMs = Date.now();
      };

      // Wrap stream with idle timeout detection
      const configuredRunTimeoutMs = resolveAgentTimeoutMs({
        cfg: params.config,
      });
      const idleTimeoutMs = resolveLlmIdleTimeoutMs({
        cfg: params.config,
        trigger: params.trigger,
        runTimeoutMs: params.timeoutMs !== configuredRunTimeoutMs ? params.timeoutMs : undefined,
        modelRequestTimeoutMs: (params.model as { requestTimeoutMs?: number }).requestTimeoutMs,
      });
      // FORK 2026-05-10 DIAGNOSTIC (temp): log the resolved idle timeout so we
      // can confirm whether the tinker-bridge catalog's `timeoutSeconds: 600`
      // actually reaches `params.model.requestTimeoutMs`. The bible §11 entry
      // (2026-05-05) says it does, but the journal at 16:55 + 16:59 shows the
      // watchdog firing at 138s/279s on heavy turns — possible regression.
      log.info(
        `[idle-timeout-diag] resolved idleTimeoutMs=${idleTimeoutMs} for runId=${params.runId} model=${params.model?.provider}/${params.model?.id} model.requestTimeoutMs=${(params.model as { requestTimeoutMs?: number }).requestTimeoutMs} params.timeoutMs=${params.timeoutMs} configuredRunTimeoutMs=${configuredRunTimeoutMs}`,
      );
      if (idleTimeoutMs > 0) {
        activeSession.agent.streamFn = streamWithIdleTimeout(
          activeSession.agent.streamFn,
          idleTimeoutMs,
          (error) => idleTimeoutTrigger?.(error),
          bumpRunActivity,
        );
      }
      let diagnosticModelCallSeq = 0;
      activeSession.agent.streamFn = wrapStreamFnWithDiagnosticModelCallEvents(
        activeSession.agent.streamFn,
        {
          runId: params.runId,
          ...(params.sessionKey && { sessionKey: params.sessionKey }),
          ...(params.sessionId && { sessionId: params.sessionId }),
          provider: params.provider,
          model: params.modelId,
          api: params.model.api,
          transport: effectiveAgentTransport,
          trace: runTrace,
          nextCallId: () => `${params.runId}:model:${(diagnosticModelCallSeq += 1)}`,
        },
      );
      // FORK 2026-11-29 (perf/preflight): the run's first model call closes its one-line pre-flight
      // summary (turn-preflight.ts). Wraps once per attempt; the line is written once per run.
      {
        const innerStreamFn = activeSession.agent.streamFn;
        activeSession.agent.streamFn = (model, context, options) => {
          notePreflightModelStart(params.runId);
          return innerStreamFn(model, context, options);
        };
      }
      // FORK 2026-09-17: every model call → the LLM ledger (full request, response, driver).
      activeSession.agent.streamFn = wrapStreamFnWithLedger(activeSession.agent.streamFn, {
        source: "agent",
        runId: params.runId,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        agentId: params.agentId,
        spawnedBy: params.spawnedBy,
        trigger: params.trigger,
        provider: params.provider,
        model: params.modelId,
        api: params.model.api,
      });
      // FORK 2026-09-30 (THALAMUS v4): a registered call router sees every call before it goes out. Returns
      // the same function when none is registered.
      activeSession.agent.streamFn = wrapStreamFnWithCallRouter(activeSession.agent.streamFn, {
        runId: params.runId,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        agentId: params.agentId,
        trigger: params.trigger,
        provider: params.provider,
        model: params.modelId,
        api: params.model.api,
        thinkLevel: params.thinkLevel,
      });

      // FORK 2026-04-24 (originally added in 2ad1400a0d, lost in an upstream
      // merge, restored 2026-05-09): pipe runId + sessionKey + sessionId through
      // streamFn options so tinker-bridge (and any other provider that wants live
      // tool-event attribution) can map the stream to the right run. pi-ai's
      // SimpleStreamOptions doesn't carry these fields, so we smuggle them in
      // as `__openclaw*` underscore-prefixed names — fork-owned, no collision
      // with real pi-ai fields. Providers that don't care simply ignore them.
      // Symptom of the previous wipe: tinker-bridge's `runId` was always undefined
      // (stream.ts:170/204 early-returned on every emitToolStart/Result call),
      // so claude-cli tool calls were invisible in the Tinker UI even though
      // the tool-event consumer at app.ts:1501 was wired correctly.
      let pendingContinuationCall: { fallbackText?: string } | undefined;
      {
        const piped = activeSession.agent.streamFn;
        const pipedRunId = params.runId;
        const pipedSessionKey = params.sessionKey;
        const pipedSessionId = params.sessionId;
        activeSession.agent.streamFn = (model, context, options) => {
          // FORK 2026-09-30 (lifecycles.md L4b): the first call of a continued run tells the
          // cc-bridge to take the turn its worker still holds (see continueFromTranscript below).
          const continuation = pendingContinuationCall;
          pendingContinuationCall = undefined;
          const pipedOptions = {
            ...options,
            __openclawRunId: pipedRunId,
            __openclawSessionKey: pipedSessionKey,
            __openclawSessionId: pipedSessionId,
            // FORK 2026-10-09 (effort slider): the level plus who chose it and Thalamus's
            // ultracode call (__openclawThinkSource / __openclawUltracode).
            ...buildEffortSmuggleOptions(params),
            // FORK 2026-10-02 (channel-reply): the bridge stamps a chat-channel run's final
            // message so the channel gets the answer without the tool narration.
            __openclawMessageChannel: runtimeChannel,
            // FORK 2026-10-10 (per-turn blocks, J-series Phase 1.5): where the stable prefix ends. The provider
            // transport below strips the boundary marker, so a bridge that keeps a warm worker cannot find it
            // itself; tinker-bridge keys and writes its system prompt from this prefix and sends the rest per turn.
            __openclawStablePromptChars: systemPromptStableChars(context.systemPrompt),
            ...(continuation ? { __openclawContinuation: continuation } : {}),
            // FORK 2026-12-05 (params.providerToolsOff): the bridge starts its worker with no tools at all.
            ...(params.providerToolsOff === true ? { __openclawToolsOff: true } : {}),
          } as typeof options;
          return piped(model, context, pipedOptions);
        };
      }

      try {
        if (isRawModelRun) {
          activeSession.agent.reset();
          applySystemPromptOverrideToSession(activeSession, "");
          systemPromptText = "";
          cacheTrace?.recordStage("session:raw-model-run", {
            messages: activeSession.messages,
            system: systemPromptText,
          });
        } else {
          // A const: the closure below would lose the narrowing of the `let`.
          const historySessionManager = sessionManager;
          const prior = await turnSpan(params.runId, "history-sanitize", () =>
            sanitizeSessionHistory({
              messages: activeSession.messages,
              modelApi: params.model.api,
              modelId: params.modelId,
              provider: params.provider,
              allowedToolNames,
              config: params.config,
              workspaceDir: effectiveWorkspace,
              env: process.env,
              model: params.model,
              sessionManager: historySessionManager,
              sessionId: params.sessionId,
              policy: transcriptPolicy,
            }),
          );
          cacheTrace?.recordStage("session:sanitized", { messages: prior });
          const validated = await turnSpan(params.runId, "history-validate", () =>
            validateReplayTurns({
              messages: prior,
              modelApi: params.model.api,
              modelId: params.modelId,
              provider: params.provider,
              config: params.config,
              workspaceDir: effectiveWorkspace,
              env: process.env,
              model: params.model,
              sessionId: params.sessionId,
              policy: transcriptPolicy,
            }),
          );
          const heartbeatSummary =
            params.config && sessionAgentId
              ? resolveHeartbeatSummaryForAgent(params.config, sessionAgentId)
              : undefined;
          const limited = turnSpanSync(params.runId, "history-limit", () => {
            const heartbeatFiltered = filterHeartbeatPairs(
              validated,
              heartbeatSummary?.ackMaxChars,
              heartbeatSummary?.prompt,
            );
            const truncated = limitHistoryTurns(
              heartbeatFiltered,
              leanContext
                ? leanHistoryTurns(
                    getDmHistoryLimitFromSessionKey(params.sessionKey, params.config),
                  )
                : getDmHistoryLimitFromSessionKey(params.sessionKey, params.config),
            );
            // Re-run tool_use/tool_result pairing repair after truncation, since
            // limitHistoryTurns can orphan tool_result blocks by removing the
            // assistant message that contained the matching tool_use.
            return transcriptPolicy.repairToolUseResultPairing
              ? sanitizeToolUseResultPairing(truncated, {
                  erroredAssistantResultPolicy: "drop",
                  ...(isOpenAIResponsesApi ? { missingToolResultText: "aborted" } : {}),
                })
              : truncated;
          });
          cacheTrace?.recordStage("session:limited", { messages: limited });
          if (limited.length > 0) {
            activeSession.agent.state.messages = limited;
          }
        }

        if (activeContextEngine) {
          try {
            unwindowedContextEngineMessagesForPrecheck = activeSession.messages.slice();
            const assembled = await turnSpan(params.runId, "context-assemble", () =>
              assembleAttemptContextEngine({
                contextEngine: activeContextEngine,
                sessionId: params.sessionId,
                sessionKey: params.sessionKey,
                messages: activeSession.messages,
                tokenBudget: params.contextTokenBudget,
                availableTools: new Set(effectiveTools.map((tool) => tool.name)),
                citationsMode: params.config?.memory?.citations,
                modelId: params.modelId,
                ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
              }),
            );
            if (!assembled) {
              throw new Error("context engine assemble returned no result");
            }
            if (assembled.messages !== activeSession.messages) {
              activeSession.agent.state.messages = assembled.messages;
            }
            if (assembled.systemPromptAddition) {
              systemPromptText = prependSystemPromptAddition({
                systemPrompt: systemPromptText,
                systemPromptAddition: assembled.systemPromptAddition,
              });
              applySystemPromptOverrideToSession(activeSession, systemPromptText);
              log.debug(
                `context engine: prepended system prompt addition (${assembled.systemPromptAddition.length} chars)`,
              );
            }
          } catch (assembleErr) {
            log.warn(
              `context engine assemble failed, using pipeline messages: ${String(assembleErr)}`,
            );
          }
        }
      } catch (err) {
        await flushPendingToolResultsAfterIdle({
          agent: activeSession?.agent,
          sessionManager,
          clearPendingOnTimeout: true,
        });
        activeSession.dispose();
        throw err;
      }

      let yieldAborted = false;
      const getAbortReason = (signal: AbortSignal): unknown =>
        "reason" in signal ? (signal as { reason?: unknown }).reason : undefined;
      const makeTimeoutAbortReason = (): Error => {
        const err = new Error("request timed out");
        err.name = "TimeoutError";
        return err;
      };
      const makeBudgetAbortReason = () => new Error("budget-exhausted");
      const makeAbortError = (signal: AbortSignal): Error => {
        const reason = getAbortReason(signal);
        // If the reason is already an Error, preserve it to keep the original message
        // (e.g., "LLM idle timeout (<n>s): no response from model" instead of "aborted")
        if (reason instanceof Error) {
          const err = new Error(reason.message, { cause: reason });
          err.name = "AbortError";
          return err;
        }
        const err = reason ? new Error("aborted", { cause: reason }) : new Error("aborted");
        err.name = "AbortError";
        return err;
      };
      const abortCompaction = () => {
        if (!activeSession.isCompacting) {
          return;
        }
        try {
          activeSession.abortCompaction();
        } catch (err) {
          if (!isProbeSession) {
            log.warn(
              `embedded run abortCompaction failed: runId=${params.runId} sessionId=${params.sessionId} err=${String(err)}`,
            );
          }
        }
      };
      const abortRun = (isTimeout = false, reason?: unknown) => {
        aborted = true;
        if (isTimeout) {
          timedOut = true;
        }
        if (isTimeout) {
          runAbortController.abort(reason ?? makeTimeoutAbortReason());
        } else {
          runAbortController.abort(reason);
        }
        abortCompaction();
        void activeSession.abort();
      };
      idleTimeoutTrigger = (error) => {
        idleTimedOut = true;
        abortRun(true, error);
      };
      const abortable = <T>(promise: Promise<T>): Promise<T> => {
        const signal = runAbortController.signal;
        if (signal.aborted) {
          return Promise.reject(makeAbortError(signal));
        }
        return new Promise<T>((resolve, reject) => {
          const onAbort = () => {
            signal.removeEventListener("abort", onAbort);
            reject(makeAbortError(signal));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          promise.then(
            (value) => {
              signal.removeEventListener("abort", onAbort);
              resolve(value);
            },
            (err) => {
              signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        });
      };

      const subscription = subscribeEmbeddedAgentSession(
        buildEmbeddedSubscriptionParams({
          session: activeSession,
          runId: params.runId,
          initialReplayState: params.initialReplayState,
          modelId: params.model.id,
          modelProvider: params.model.provider,
          hookRunner: getGlobalHookRunner() ?? undefined,
          verboseLevel: params.verboseLevel,
          reasoningMode: leanReasoningMode(params.model, params.reasoningLevel),
          thinkingLevel: params.thinkLevel,
          toolResultFormat: params.toolResultFormat,
          shouldEmitToolResult: params.shouldEmitToolResult,
          shouldEmitToolOutput: params.shouldEmitToolOutput,
          onToolResult: (payload: Parameters<NonNullable<typeof params.onToolResult>>[0]) => {
            bumpRunActivity();
            const result = params.onToolResult?.(payload);
            checkSpawnBudget();
            return result;
          },
          onReasoningStream: params.onReasoningStream,
          onReasoningEnd: params.onReasoningEnd,
          onBlockReply: params.onBlockReply,
          onBlockReplyFlush: params.onBlockReplyFlush,
          blockReplyBreak: params.blockReplyBreak,
          blockReplyChunking: params.blockReplyChunking,
          onPartialReply: params.onPartialReply,
          onAssistantMessageStart: () => {
            bumpRunActivity();
            const result = params.onAssistantMessageStart?.();
            checkSpawnBudget();
            return result;
          },
          onAgentEvent: params.onAgentEvent,
          onBeforeLifecycleTerminal: () => {
            // Clear embedded-run activity before emitting terminal lifecycle events so
            // post-completion cleanup does not observe a logically finished run as active.
            clearActiveEmbeddedRun(params.sessionId, queueHandle, params.sessionKey);
          },
          enforceFinalTag: params.enforceFinalTag,
          silentExpected: params.silentExpected,
          config: params.config,
          sessionKey: sandboxSessionKey,
          sessionId: params.sessionId,
          agentId: sessionAgentId,
          builtinToolNames,
          internalEvents: params.internalEvents,
        }),
      );

      const {
        assistantTexts,
        toolMetas,
        unsubscribe,
        waitForCompactionRetry,
        isCompactionInFlight,
        isCompacting,
        getItemLifecycle,
        getMessagingToolSentTexts,
        getMessagingToolSentMediaUrls,
        getMessagingToolSentTargets,
        getPendingToolMediaReply,
        getSuccessfulCronAdds,
        getReplayState,
        didSendViaMessagingTool,
        getLastToolError,
        setTerminalLifecycleMeta,
        getUsageTotals,
        getCompactionCount,
      } = subscription;
      const getLastCompactionTokensAfter = (): number | undefined => undefined;

      // Per-spawn token / tool-call budget watchdog (SS5b). When a spawn meets or
      // exceeds either cap, abort the run and stamp stopReason:'budget-exhausted'.
      // NOTE: status:'exhausted' is intentionally NOT used — agent-job.ts (line ~28)
      // exposes a CLOSED status union; downstream orchestration (orchestration-deps.ts)
      // fires off stopReason:'budget-exhausted' instead.
      let budgetExhausted = false;
      const checkSpawnBudget = (): void => {
        if (budgetExhausted) {
          return;
        }
        const budgetParams = params as { maxTokens?: number; maxToolCalls?: number };
        const exceeded = evaluateSpawnBudget({
          total: getUsageTotals()?.total ?? 0,
          toolCalls: toolMetas.length,
          maxTokens: budgetParams.maxTokens,
          maxToolCalls: budgetParams.maxToolCalls,
        });
        if (!exceeded) {
          return;
        }
        budgetExhausted = true;
        setTerminalLifecycleMeta({ stopReason: "budget-exhausted" });
        abortRun(false, makeBudgetAbortReason());
      };

      // FORK 2026-09-29 (lifecycles.md L4b): the restart drain holds this run at its next
      // model-call boundary (boundary-pause.ts). A run that starts while a drain is active is held
      // before its first call, so it spends nothing until the restart is done or called off.
      const boundaryGate = createBoundaryPauseGate({
        onPaused: () =>
          log.info(
            `restart drain: held at a model-call boundary runId=${params.runId} sessionId=${params.sessionId}`,
          ),
      });
      // Not a cc-bridge run: it is one call for a whole Claude Code turn, and the bridge drains its
      // worker at the API calls inside it (runs.ts drainEmbeddedRunsToBoundary).
      if (isRestartDrainActive() && params.provider !== "claude-code") {
        boundaryGate.requestPause();
      }
      const queueHandle: EmbeddedPiQueueHandle & {
        kind: "embedded";
        cancel: (reason?: "user_abort" | "restart" | "superseded") => void;
      } = {
        kind: "embedded",
        // FORK 2026-10-05 (bug-log `steer-written-twice`): the steered message carries its prompt's
        // key, so the row pi persists when it injects it is that prompt's row (run/steer-message.ts).
        // Agent.steer directly, as attempt.sessions-yield.ts does; AgentSession.steer would rebuild
        // the message from the text alone.
        queueMessage: async (text: string, opts?: { promptKeys?: readonly string[] }) => {
          const key = steerPromptKey(text, opts?.promptKeys);
          if (key) {
            activeSession.agent.steer(buildKeyedSteerMessage(text, key));
            return;
          }
          await activeSession.steer(text);
        },
        persistsSteeredPrompt: true,
        isStreaming: () => activeSession.isStreaming,
        isCompacting: () => subscription.isCompacting(),
        cancel: () => {
          abortRun();
        },
        abort: abortRun,
        boundaryPause: boundaryGate,
        provider: params.provider,
      };
      let lastAssistant: AgentMessage | undefined;
      let currentAttemptAssistant: EmbeddedRunAttemptResult["currentAttemptAssistant"];
      let attemptUsage: NormalizedUsage | undefined;
      let cacheBreak: ReturnType<typeof completePromptCacheObservation> = null;
      let promptCache: EmbeddedRunAttemptResult["promptCache"];
      let finalPromptText: string | undefined;
      if (params.replyOperation) {
        params.replyOperation.attachBackend(queueHandle);
      }
      setActiveEmbeddedRun(params.sessionId, queueHandle, params.sessionKey);

      let abortWarnTimer: NodeJS.Timeout | undefined;
      const isProbeSession = params.sessionId?.startsWith("probe-") ?? false;
      const compactionTimeoutMs = resolveCompactionTimeoutMs(params.config);
      const activityGraceMs = resolveAgentActivityGraceMs(params.config);
      const runHardCapMs = resolveAgentMaxRunMs(params.config);
      let abortTimer: RestartAwareTimer | undefined;
      let compactionGraceUsed = false;
      // FORK 2026-12-11 (lifecycles.md L4b; bug-log `drain-waits-then-kills`): the only timer that
      // can expire a run held at a model-call boundary (the idle watchdog sits inside the gate). It
      // does not expire while a restart drain is active; a release gives it a full window.
      const scheduleAbortTimer = (
        delayMs: number,
        reason: "initial" | "activity-extend" | "compaction-grace",
      ) => {
        abortTimer = setRestartAwareTimeout(
          () => {
            // Sliding wall-clock: a run with recent stream/tool activity is still
            // working — extend the deadline (bounded by the hard cap) instead of
            // killing an actively-working agentic turn. Silent runs fall through
            // to the legacy timeout path (incl. compaction grace) unchanged.
            const nowMs = Date.now();
            const deadlineAction = resolveRunTimeoutOnDeadline({
              nowMs,
              lastActivityAtMs,
              activityGraceMs,
              runStartedAtMs,
              hardCapMs: runHardCapMs,
            });
            if (deadlineAction.action === "extend") {
              if (!isProbeSession) {
                log.info(
                  `embedded run timeout deferred by recent activity: runId=${params.runId} sessionId=${params.sessionId} elapsedMs=${nowMs - runStartedAtMs} silenceMs=${nowMs - lastActivityAtMs} extendMs=${deadlineAction.extendMs}`,
                );
              }
              scheduleAbortTimer(deadlineAction.extendMs, "activity-extend");
              return;
            }
            const timeoutAction = resolveRunTimeoutDuringCompaction({
              isCompactionPendingOrRetrying: subscription.isCompacting(),
              isCompactionInFlight: activeSession.isCompacting,
              graceAlreadyUsed: compactionGraceUsed,
            });
            if (timeoutAction === "extend") {
              compactionGraceUsed = true;
              if (!isProbeSession) {
                log.warn(
                  `embedded run timeout reached during compaction; extending deadline: ` +
                    `runId=${params.runId} sessionId=${params.sessionId} extraMs=${compactionTimeoutMs}`,
                );
              }
              scheduleAbortTimer(compactionTimeoutMs, "compaction-grace");
              return;
            }

            if (!isProbeSession) {
              log.warn(
                reason === "compaction-grace"
                  ? `embedded run timeout after compaction grace: runId=${params.runId} sessionId=${params.sessionId} timeoutMs=${params.timeoutMs} compactionGraceMs=${compactionTimeoutMs}`
                  : `embedded run timeout: runId=${params.runId} sessionId=${params.sessionId} timeoutMs=${params.timeoutMs}`,
              );
            }
            if (
              shouldFlagCompactionTimeout({
                isTimeout: true,
                isCompactionPendingOrRetrying: subscription.isCompacting(),
                isCompactionInFlight: activeSession.isCompacting,
              })
            ) {
              timedOutDuringCompaction = true;
            }
            abortRun(true);
            if (!abortWarnTimer) {
              abortWarnTimer = setTimeout(() => {
                if (!activeSession.isStreaming) {
                  return;
                }
                if (!isProbeSession) {
                  log.warn(
                    `embedded run abort still streaming: runId=${params.runId} sessionId=${params.sessionId}`,
                  );
                }
              }, 10_000);
            }
          },
          Math.max(1, delayMs),
        );
      };
      scheduleAbortTimer(params.timeoutMs, "initial");

      let messagesSnapshot: AgentMessage[] = [];
      let sessionIdUsed = activeSession.sessionId;
      let sessionFileUsed: string | undefined = params.sessionFile;
      const onAbort = () => {
        externalAbort = true;
        const reason = params.abortSignal ? getAbortReason(params.abortSignal) : undefined;
        const timeout = reason ? isTimeoutError(reason) : false;
        if (
          shouldFlagCompactionTimeout({
            isTimeout: timeout,
            isCompactionPendingOrRetrying: subscription.isCompacting(),
            isCompactionInFlight: activeSession.isCompacting,
          })
        ) {
          timedOutDuringCompaction = true;
        }
        abortRun(timeout, reason);
      };
      if (params.abortSignal) {
        if (params.abortSignal.aborted) {
          onAbort();
        } else {
          params.abortSignal.addEventListener("abort", onAbort, {
            once: true,
          });
        }
      }

      // Hook runner was already obtained earlier before tool creation
      const hookAgentId = sessionAgentId;

      let preflightRecovery: EmbeddedRunAttemptResult["preflightRecovery"];
      let promptErrorSource: "prompt" | "compaction" | "precheck" | null = null;
      let skipPromptSubmission = false;
      // FORK 2026-09-03 (user Stop measured at ~9 s of dead work): the abort
      // registration above fires `onAbort()` SYNCHRONOUSLY when the signal is
      // already aborted, but nothing then stopped the attempt — the
      // before_prompt_build hooks below still ran (~9 s live, runId 12a0e0c4)
      // before `abortable()` finally honoured the signal at the prompt call.
      // Fold the run here instead, onto the SAME `promptError` rails the abort
      // would have taken 9 s later, so classification downstream is unchanged.
      //
      // DELIBERATELY sets `promptError` rather than throwing:
      //   1. the `finally` that owns this attempt's cleanup (`clearTimeout`,
      //      `unsubscribe()`, `clearActiveEmbeddedRun`, abort-listener removal)
      //      is attached to the `try` immediately below — a throw raised
      //      before/outside it leaks every one of those;
      //   2. a raw throw escapes `runEmbeddedAttempt` entirely and is rethrown
      //      by model-fallback's `shouldRethrowAbort`, so it would never reach
      //      the externalAbort -> surface_error/"aborted" path and would land
      //      back on the generic "Agent failed before reply" bubble.
      let abortedBeforePromptBuild = false;
      const noteExternalAbortBeforePrompt = (): void => {
        if (abortedBeforePromptBuild || !params.abortSignal?.aborted) {
          return;
        }
        abortedBeforePromptBuild = true;
        skipPromptSubmission = true;
        if (!promptError) {
          promptError = makeAbortError(runAbortController.signal);
          promptErrorSource = "precheck";
        }
        if (!isProbeSession) {
          log.debug(
            `embedded run aborted before prompt build: runId=${params.runId} sessionId=${params.sessionId}`,
          );
        }
      };
      try {
        const promptStartedAt = Date.now();
        noteExternalAbortBeforePrompt();
        if (emptyExplicitToolAllowlistError) {
          promptError = emptyExplicitToolAllowlistError;
          promptErrorSource = "precheck";
          skipPromptSubmission = true;
          log.warn(`[tools] ${emptyExplicitToolAllowlistError.message}`);
        }

        // Run before_prompt_build hooks to allow plugins to inject prompt context.
        // Legacy compatibility: before_agent_start is also checked for context fields.
        let effectivePrompt = prependBootstrapPromptWarning(
          params.prompt,
          bootstrapPromptWarning.lines,
          {
            preserveExactPrompt: heartbeatPrompt,
            memoryIndexLines: bootstrapPromptWarning.memoryIndexLines,
          },
        );
        if (userPromptPrefixText) {
          effectivePrompt = `${userPromptPrefixText}\n\n${effectivePrompt}`;
        }
        const hookCtx = {
          runId: params.runId,
          trace: freezeDiagnosticTraceContext(diagnosticTrace),
          agentId: hookAgentId,
          sessionKey: params.sessionKey,
          sessionId: params.sessionId,
          workspaceDir: params.workspaceDir,
          modelProviderId: params.model.provider,
          modelId: params.model.id,
          messageProvider: params.messageProvider ?? undefined,
          trigger: params.trigger,
          channelId: params.messageChannel ?? params.messageProvider ?? undefined,
          inputProvenanceKind: params.inputProvenance?.kind,
        };
        const promptBuildMessages =
          pruneProcessedHistoryImages(activeSession.messages) ?? activeSession.messages;
        // FORK 2026-09-03: re-check immediately before the before_prompt_build
        // hooks — they are the ~9 s an already-cancelled run used to burn
        // (runId 12a0e0c4) before `abortable()` honoured the signal.
        noteExternalAbortBeforePrompt();
        const skipPromptBuildHooks = isRawModelRun || abortedBeforePromptBuild;
        const hookResult = skipPromptBuildHooks
          ? undefined
          : await turnSpan(params.runId, "prompt-build-hooks", () =>
              resolvePromptBuildHookResult({
                config: params.config ?? getRuntimeConfig(),
                prompt: params.prompt,
                messages: promptBuildMessages,
                hookCtx,
                hookRunner,
                legacyBeforeAgentStartResult: params.legacyBeforeAgentStartResult,
              }),
            );
        {
          if (hookResult?.prependContext) {
            effectivePrompt = `${hookResult.prependContext}\n\n${effectivePrompt}`;
            log.debug(
              `hooks: prepended context to prompt (${hookResult.prependContext.length} chars)`,
            );
          }
          if (hookResult?.appendContext) {
            effectivePrompt = `${effectivePrompt}\n\n${hookResult.appendContext}`;
            log.debug(
              `hooks: appended context to prompt (${hookResult.appendContext.length} chars)`,
            );
          }
          const legacySystemPrompt = normalizeOptionalString(hookResult?.systemPrompt) ?? "";
          if (legacySystemPrompt) {
            applySystemPromptOverrideToSession(activeSession, legacySystemPrompt);
            systemPromptText = legacySystemPrompt;
            log.debug(`hooks: applied systemPrompt override (${legacySystemPrompt.length} chars)`);
          }
          const prependedOrAppendedSystemPrompt = composeSystemPromptWithHookContext({
            baseSystemPrompt: systemPromptText,
            prependSystemContext: resolveAttemptPrependSystemContext({
              sessionKey: params.sessionKey,
              trigger: params.trigger,
              hookPrependSystemContext: hookResult?.prependSystemContext,
            }),
            appendSystemContext: hookResult?.appendSystemContext,
            leadingLine: resolveSystemPromptIdentityLine({
              config: params.config,
              agentId: sessionAgentId,
            }),
          });
          if (prependedOrAppendedSystemPrompt) {
            const prependSystemLen = hookResult?.prependSystemContext?.trim().length ?? 0;
            const appendSystemLen = hookResult?.appendSystemContext?.trim().length ?? 0;
            applySystemPromptOverrideToSession(activeSession, prependedOrAppendedSystemPrompt);
            systemPromptText = prependedOrAppendedSystemPrompt;
            log.debug(
              `hooks: applied prependSystemContext/appendSystemContext (${prependSystemLen}+${appendSystemLen} chars)`,
            );
          }
        }

        if (cacheObservabilityEnabled) {
          const cacheObservation = beginPromptCacheObservation({
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
            provider: params.provider,
            modelId: params.modelId,
            modelApi: params.model.api,
            cacheRetention: effectivePromptCacheRetention,
            streamStrategy,
            transport: effectiveAgentTransport,
            systemPrompt: systemPromptText,
            toolNames: promptCacheToolNames,
          });
          promptCacheChangesForTurn = cacheObservation.changes;
          cacheTrace?.recordStage("cache:state", {
            options: {
              snapshot: cacheObservation.snapshot,
              previousCacheRead: cacheObservation.previousCacheRead ?? undefined,
              changes:
                cacheObservation.changes?.map((change) => ({
                  code: change.code,
                  detail: change.detail,
                })) ?? undefined,
            },
          });
        }

        const googlePromptCacheStreamFn = await prepareGooglePromptCacheStreamFn({
          apiKey: await resolveEmbeddedAgentApiKey({
            provider: params.provider,
            resolvedApiKey: params.resolvedApiKey,
            authStorage: params.authStorage,
          }),
          extraParams: effectiveExtraParams,
          model: params.model,
          modelId: params.modelId,
          provider: params.provider,
          sessionManager,
          signal: runAbortController.signal,
          streamFn: activeSession.agent.streamFn,
          systemPrompt: systemPromptText,
        });
        if (googlePromptCacheStreamFn) {
          activeSession.agent.streamFn = googlePromptCacheStreamFn;
        }
        // FORK 2026-09-29 (lifecycles.md L4b): OUTERMOST, so a held call reaches no other wrapper
        // (no ledger row, no telemetry frame, no cache trace) until it is released.
        activeSession.agent.streamFn = boundaryGate.wrap(activeSession.agent.streamFn);

        const routingSummary = describeProviderRequestRoutingSummary({
          provider: params.provider,
          api: params.model.api,
          baseUrl: params.model.baseUrl,
          capability: "llm",
          transport: "stream",
        });
        log.debug(
          `embedded run prompt start: runId=${params.runId} sessionId=${params.sessionId} ` +
            routingSummary,
        );
        cacheTrace?.recordStage("prompt:before", {
          prompt: effectivePrompt,
          messages: activeSession.messages,
        });

        // Repair orphaned trailing user messages so new prompts don't violate role ordering.
        const leafEntry = isRawModelRun ? null : sessionManager.getLeafEntry();
        if (leafEntry?.type === "message" && leafEntry.message.role === "user") {
          const orphanPromptMerge = resolveMessageMergeStrategy().mergeOrphanedTrailingUserPrompt({
            prompt: effectivePrompt,
            trigger: params.trigger,
            leafMessage: leafEntry.message,
          });
          effectivePrompt = orphanPromptMerge.prompt;
          if (orphanPromptMerge.removeLeaf) {
            if (leafEntry.parentId) {
              sessionManager.branch(leafEntry.parentId);
            } else {
              sessionManager.resetLeaf();
            }
            const sessionContext = sessionManager.buildSessionContext();
            activeSession.agent.state.messages = sessionContext.messages;
          }
          const orphanRepairMessage =
            `${
              orphanPromptMerge.removeLeaf
                ? orphanPromptMerge.merged
                  ? "Merged and removed"
                  : "Removed already-queued"
                : "Preserved"
            } orphaned user message` +
            (orphanPromptMerge.removeLeaf
              ? " to prevent consecutive user turns. "
              : " without removing the active session leaf. ") +
            `runId=${params.runId} sessionId=${params.sessionId} trigger=${params.trigger}`;
          if (shouldWarnOnOrphanedUserRepair(params.trigger)) {
            log.warn(orphanRepairMessage);
          } else {
            log.debug(orphanRepairMessage);
          }
        }
        const transcriptLeafId =
          (sessionManager.getLeafEntry() as { id?: string } | null | undefined)?.id ?? null;
        const heartbeatSummary =
          params.config && sessionAgentId
            ? resolveHeartbeatSummaryForAgent(params.config, sessionAgentId)
            : undefined;

        try {
          const filteredMessages = filterHeartbeatPairs(
            activeSession.messages,
            heartbeatSummary?.ackMaxChars,
            heartbeatSummary?.prompt,
          );
          if (filteredMessages.length < activeSession.messages.length) {
            activeSession.agent.state.messages = filteredMessages;
          }
          prePromptMessageCount = activeSession.messages.length;

          const promptSubmission = resolveRuntimeContextPromptParts({
            effectivePrompt,
            transcriptPrompt: params.transcriptPrompt,
          });
          const runtimeSystemContext = promptSubmission.runtimeSystemContext?.trim();
          if (promptSubmission.runtimeOnly && runtimeSystemContext) {
            const runtimeSystemPrompt = composeSystemPromptWithHookContext({
              baseSystemPrompt: systemPromptText,
              appendSystemContext: runtimeSystemContext,
            });
            if (runtimeSystemPrompt) {
              applySystemPromptOverrideToSession(activeSession, runtimeSystemPrompt);
              systemPromptText = runtimeSystemPrompt;
            }
          }

          // Detect and load images referenced in the visible prompt for vision-capable models.
          // Images are prompt-local only (pi-like behavior).
          const imageResult = await turnSpan(params.runId, "prompt-images", () =>
            detectAndLoadPromptImages({
              prompt: promptSubmission.prompt,
              workspaceDir: effectiveWorkspace,
              model: params.model,
              existingImages: params.images,
              imageOrder: params.imageOrder,
              maxBytes: MAX_IMAGE_BYTES,
              maxDimensionPx: resolveImageSanitizationLimits(params.config).maxDimensionPx,
              workspaceOnly: effectiveFsWorkspaceOnly,
              // Enforce sandbox path restrictions when sandbox is enabled
              sandbox:
                sandbox?.enabled && sandbox?.fsBridge
                  ? { root: sandbox.workspaceDir, bridge: sandbox.fsBridge }
                  : undefined,
            }),
          );

          cacheTrace?.recordStage("prompt:images", {
            prompt: promptSubmission.prompt,
            messages: activeSession.messages,
            note: `images: prompt=${imageResult.images.length}`,
          });
          turnSpanSync(params.runId, "trajectory-context-compiled", () =>
            trajectoryRecorder?.recordEvent("context.compiled", {
              systemPrompt: systemPromptText,
              prompt: promptSubmission.prompt,
              messages: activeSession.messages,
              tools: toTrajectoryToolDefinitions(effectiveTools),
              imagesCount: imageResult.images.length,
              streamStrategy,
              transport: effectiveAgentTransport,
              transcriptLeafId,
            }),
          );

          if (
            !skipPromptSubmission &&
            !promptSubmission.runtimeOnly &&
            !hasPromptSubmissionContent({
              prompt: promptSubmission.prompt,
              messages: activeSession.messages,
              imageCount: imageResult.images.length,
            })
          ) {
            skipPromptSubmission = true;
            log.info(
              `embedded run prompt skipped: empty prompt/history/images ` +
                `runId=${params.runId} sessionId=${params.sessionId} trigger=${params.trigger} ` +
                `provider=${params.provider}/${params.modelId}`,
            );
            trajectoryRecorder?.recordEvent("prompt.skipped", {
              reason: "empty_prompt_history_images",
              prompt: promptSubmission.prompt,
              messages: activeSession.messages,
              imagesCount: imageResult.images.length,
            });
          }

          const msgCount = activeSession.messages.length;
          const systemLen = systemPromptText?.length ?? 0;
          const promptLen = effectivePrompt.length;
          const sessionSummary = summarizeSessionContext(activeSession.messages);
          const reserveTokens = settingsManager.getCompactionReserveTokens();
          const contextTokenBudget = params.contextTokenBudget ?? DEFAULT_CONTEXT_TOKENS;
          emitTrustedDiagnosticEvent({
            type: "context.assembled",
            runId: params.runId,
            ...(params.sessionKey && { sessionKey: params.sessionKey }),
            ...(params.sessionId && { sessionId: params.sessionId }),
            provider: params.provider,
            model: params.modelId,
            ...((params.messageChannel ?? params.messageProvider)
              ? { channel: params.messageChannel ?? params.messageProvider }
              : {}),
            trigger: params.trigger,
            messageCount: msgCount,
            historyTextChars: sessionSummary.totalTextChars,
            historyImageBlocks: sessionSummary.totalImageBlocks,
            maxMessageTextChars: sessionSummary.maxMessageTextChars,
            systemPromptChars: systemLen,
            promptChars: promptLen,
            promptImages: imageResult.images.length,
            contextTokenBudget,
            reserveTokens,
            trace: freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(runTrace)),
          });

          // Diagnostic: log context sizes before prompt to help debug early overflow errors.
          if (log.isEnabled("debug")) {
            log.debug(
              `[context-diag] pre-prompt: sessionKey=${params.sessionKey ?? params.sessionId} ` +
                `messages=${msgCount} roleCounts=${sessionSummary.roleCounts} ` +
                `historyTextChars=${sessionSummary.totalTextChars} ` +
                `maxMessageTextChars=${sessionSummary.maxMessageTextChars} ` +
                `historyImageBlocks=${sessionSummary.totalImageBlocks} ` +
                `systemPromptChars=${systemLen} promptChars=${promptLen} ` +
                `promptImages=${imageResult.images.length} ` +
                `provider=${params.provider}/${params.modelId} sessionFile=${params.sessionFile}`,
            );
          }

          if (!isRawModelRun && hookRunner?.hasHooks("llm_input")) {
            hookRunner
              .runLlmInput(
                {
                  runId: params.runId,
                  sessionId: params.sessionId,
                  provider: params.provider,
                  model: params.modelId,
                  systemPrompt: systemPromptText,
                  prompt: effectivePrompt,
                  historyMessages: activeSession.messages,
                  imagesCount: imageResult.images.length,
                },
                {
                  runId: params.runId,
                  trace: freezeDiagnosticTraceContext(diagnosticTrace),
                  agentId: hookAgentId,
                  sessionKey: params.sessionKey,
                  sessionId: params.sessionId,
                  workspaceDir: params.workspaceDir,
                  messageProvider: params.messageProvider ?? undefined,
                  trigger: params.trigger,
                  channelId: params.messageChannel ?? params.messageProvider ?? undefined,
                },
              )
              .catch((err) => {
                log.warn(`llm_input hook failed: ${String(err)}`);
              });
          }

          const preemptiveCompaction = shouldPreemptivelyCompactBeforePrompt({
            messages: activeSession.messages,
            unwindowedMessages: unwindowedContextEngineMessagesForPrecheck,
            systemPrompt: systemPromptText,
            toolSchemaChars: effectiveToolSchemaChars,
            prompt: effectivePrompt,
            contextTokenBudget,
            reserveTokens,
            toolResultMaxChars: resolveLiveToolResultMaxChars({
              contextWindowTokens: contextTokenBudget,
              cfg: params.config,
              agentId: sessionAgentId,
            }),
          });
          if (preemptiveCompaction.route === "truncate_tool_results_only") {
            const toolResultMaxChars = resolveLiveToolResultMaxChars({
              contextWindowTokens: contextTokenBudget,
              cfg: params.config,
              agentId: sessionAgentId,
            });
            const truncationResult = truncateOversizedToolResultsInSessionManager({
              sessionManager,
              contextWindowTokens: contextTokenBudget,
              maxCharsOverride: toolResultMaxChars,
              sessionFile: params.sessionFile,
              sessionId: params.sessionId,
              sessionKey: params.sessionKey,
            });
            if (truncationResult.truncated) {
              preflightRecovery = {
                route: "truncate_tool_results_only",
                handled: true,
                truncatedCount: truncationResult.truncatedCount,
              };
              log.info(
                `[context-overflow-precheck] early tool-result truncation succeeded for ` +
                  `${params.provider}/${params.modelId} route=${preemptiveCompaction.route} ` +
                  `truncatedCount=${truncationResult.truncatedCount} ` +
                  `estimatedPromptTokens=${preemptiveCompaction.estimatedPromptTokens} ` +
                  `promptBudgetBeforeReserve=${preemptiveCompaction.promptBudgetBeforeReserve} ` +
                  `overflowTokens=${preemptiveCompaction.overflowTokens} ` +
                  `toolResultReducibleChars=${preemptiveCompaction.toolResultReducibleChars} ` +
                  `effectiveReserveTokens=${preemptiveCompaction.effectiveReserveTokens} ` +
                  `sessionFile=${params.sessionFile}`,
              );
              skipPromptSubmission = true;
            }
            if (!skipPromptSubmission) {
              log.warn(
                `[context-overflow-precheck] early tool-result truncation did not help for ` +
                  `${params.provider}/${params.modelId}; falling back to compaction ` +
                  `reason=${truncationResult.reason ?? "unknown"} sessionFile=${params.sessionFile}`,
              );
              preflightRecovery = { route: "compact_only" };
              promptError = new Error(PREEMPTIVE_OVERFLOW_ERROR_TEXT);
              promptErrorSource = "precheck";
              skipPromptSubmission = true;
            }
          }
          if (preemptiveCompaction.shouldCompact) {
            preflightRecovery =
              preemptiveCompaction.route === "compact_then_truncate"
                ? { route: "compact_then_truncate" }
                : { route: "compact_only" };
            promptError = new Error(PREEMPTIVE_OVERFLOW_ERROR_TEXT);
            promptErrorSource = "precheck";
            log.warn(
              `[context-overflow-precheck] sessionKey=${params.sessionKey ?? params.sessionId} ` +
                `provider=${params.provider}/${params.modelId} ` +
                `route=${preemptiveCompaction.route} ` +
                `estimatedPromptTokens=${preemptiveCompaction.estimatedPromptTokens} ` +
                `promptBudgetBeforeReserve=${preemptiveCompaction.promptBudgetBeforeReserve} ` +
                `overflowTokens=${preemptiveCompaction.overflowTokens} ` +
                `toolResultReducibleChars=${preemptiveCompaction.toolResultReducibleChars} ` +
                `reserveTokens=${reserveTokens} ` +
                `effectiveReserveTokens=${preemptiveCompaction.effectiveReserveTokens} ` +
                `sessionFile=${params.sessionFile}`,
            );
            skipPromptSubmission = true;
          }

          if (!skipPromptSubmission) {
            const normalizedReplayMessages = normalizeAssistantReplayContent(
              activeSession.messages,
            );
            if (normalizedReplayMessages !== activeSession.messages) {
              activeSession.agent.state.messages = normalizedReplayMessages;
            }
            finalPromptText = promptSubmission.prompt;
            turnSpanSync(params.runId, "trajectory-prompt-submitted", () =>
              trajectoryRecorder?.recordEvent("prompt.submitted", {
                prompt: promptSubmission.prompt,
                systemPrompt: systemPromptText,
                messages: activeSession.messages,
                imagesCount: imageResult.images.length,
              }),
            );
            const btwSnapshotMessages = normalizedReplayMessages.slice(-MAX_BTW_SNAPSHOT_MESSAGES);
            updateActiveEmbeddedRunSnapshot(params.sessionId, {
              transcriptLeafId,
              messages: btwSnapshotMessages,
              inFlightPrompt: promptSubmission.prompt,
            });
            // FORK 2026-09-29 (lifecycles.md L4b): a restart-interrupted turn resumes from the
            // transcript with Agent.continue(): no prompt, nothing re-asked. The drain left the
            // transcript at a model-call boundary; continuation.ts trims a stub and closes any tool
            // call the restart cut, persisting those results before the loop continues.
            // A cc-bridge turn lives in its CLI session, not in these messages. It continues only
            // when the bridge adopted the worker a restart froze mid-turn (src/infra/bridge-reattach.ts):
            // the bridge then replays and thaws that turn. Any other bridge turn keeps the prompt.
            const bridgeTurnHeld =
              params.provider === "claude-code" &&
              bridgeReattachFor(params.sessionKey)?.state === "pending";
            // FORK 2026-10-05 (bug-log `failover-reprompt`): a later attempt of the same run (a
            // provider failover, run.ts's thinking-level retry) finds the prompt row an earlier
            // attempt wrote and continues from it, as a restart does. prompt() would persist the
            // prompt a second time, unkeyed, after the failed attempt's rows. A fallback INTO
            // claude-code keeps the prompt: its CLI session never received it.
            const ownPromptRow =
              !params.continueFromTranscript &&
              !isRawModelRun &&
              typeof sessionManager.getBranch === "function"
                ? findPromptRowClaimedOnBranch(sessionManager.getBranch(), params.promptKeys)
                : undefined;
            const continuation =
              (params.continueFromTranscript || ownPromptRow) &&
              (params.provider !== "claude-code" || bridgeTurnHeld)
                ? planContinuation(activeSession.agent.state.messages)
                : undefined;
            if (continuation && !continuation.ok) {
              log.warn(
                `${ownPromptRow ? "retry of a written prompt" : "continueFromTranscript"}: ${continuation.reason}; falling back to the prompt sessionKey=${params.sessionKey ?? params.sessionId} runId=${params.runId}`,
              );
            }
            // A held bridge turn is taken either way. When the transcript cannot continue (a chat
            // cut in its FIRST turn has nothing on disk: live test 2026-09-30), the prompt path
            // carries the call, the resume text is only the visible row, and the worker's turn is
            // what runs: the bridge never sends that text to the CLI (stream.ts continuation).
            if (bridgeTurnHeld && params.continueFromTranscript) {
              pendingContinuationCall = { fallbackText: promptSubmission.prompt };
            }
            // FORK 2026-10-01 (`[chat-divergence]` cause 1, bug-log.md): key the prompt pi is about
            // to persist. chat.send writes the `openclaw.prompt-key` marker only on a transcript
            // that already holds an assistant row, so a brand-new session's first prompt was never
            // keyed and the outbox redrew it LOST. Written HERE, not at SessionManager.open:
            // prepareSessionManagerForRun resets a pre-created transcript with no assistant row to
            // its header, dropping anything appended before it, and a marker leaf ahead of the
            // orphaned-user repair above would hide that repair. On a cold session pi's first
            // flush lands the marker right before the user row. A key whose marker is the last one
            // (chat.send's), or whose row an earlier attempt wrote, gets no second marker. A
            // continued turn persists no user row, so it gets none.
            if (!continuation?.ok) {
              const promptKeyMarkers = appendMissingPromptKeyMarkers(sessionManager, {
                promptKeys: params.promptKeys,
                runId: params.runId,
                sessionKey: params.sessionKey ?? params.sessionId,
                ts: Date.now(),
              });
              if (!promptKeyMarkers.ok) {
                log.warn(
                  `prompt-key marker not written runId=${params.runId} sessionKey=${params.sessionKey ?? params.sessionId}: ${formatErrorMessage(promptKeyMarkers.error)}`,
                );
              } else if (promptKeyMarkers.appended.length > 0) {
                log.debug(
                  `prompt-key marker written keys=${promptKeyMarkers.appended.join(",")} runId=${params.runId}`,
                );
              }
            }
            if (continuation?.ok) {
              for (const result of continuation.synthetic) {
                sessionManager.appendMessage(result as never);
              }
              activeSession.agent.state.messages = continuation.messages;
              // This attempt's messages start where the continued context ends: a trimmed stub
              // shortened the list, and counting from the old length would hide a one-message answer
              // from findCurrentAttemptAssistantMessage.
              prePromptMessageCount = continuation.messages.length - continuation.synthetic.length;
              log.info(
                ownPromptRow
                  ? `retry continues from its prompt row entry=${ownPromptRow.entryId} key=${ownPromptRow.idempotencyKey} runId=${params.runId} provider=${params.provider}/${params.modelId} trimmed=${continuation.trimmed} closedToolCalls=${continuation.synthetic.length}`
                  : `continueFromTranscript: resuming without a prompt sessionKey=${params.sessionKey ?? params.sessionId} trimmed=${continuation.trimmed} closedToolCalls=${continuation.synthetic.length}${bridgeTurnHeld ? " (cc-bridge worker held)" : ""}`,
              );
              await abortable(activeSession.agent.continue());
            } else if (promptSubmission.runtimeOnly) {
              await abortable(activeSession.prompt(promptSubmission.prompt));
            } else {
              const runtimeContext = promptSubmission.runtimeContext?.trim();
              const runtimeSystemPrompt = runtimeContext
                ? composeSystemPromptWithHookContext({
                    baseSystemPrompt: systemPromptText,
                    appendSystemContext: buildRuntimeContextSystemContext(runtimeContext),
                  })
                : undefined;
              if (runtimeSystemPrompt) {
                applySystemPromptOverrideToSession(activeSession, runtimeSystemPrompt);
              }
              // FORK 2026-06-04 (Stream C — forensic map permanently empty):
              // track the EXACT system-prompt bytes installed on the session so
              // the forensic dump captures what's really sent to the model. Starts
              // at the runtime-augmented prompt (if any) else the base, then gets
              // bumped to the U10 deliberation-augmented prompt below when applied.
              let effectiveSystemPromptForCapture = runtimeSystemPrompt ?? systemPromptText;
              // Turn-local snapshot of the base prompt the `finally` must restore.
              // Captured here, BEFORE the U10 deliberation augments systemPromptText,
              // so the deliberation never leaks into the next turn's base prompt. The
              // mid-context reinject hook below intentionally persists, so we re-snapshot
              // after it runs (see preDeliberationSystemPromptText reassignment).
              let preDeliberationSystemPromptText = systemPromptText;
              // True once a TURN-LOCAL system-prompt override (runtime context and/or
              // U10 deliberation) has been installed on the session, so the `finally`
              // knows it must restore the pre-deliberation base.
              let appliedTurnLocalOverride = Boolean(runtimeSystemPrompt);
              try {
                await queueRuntimeContextForNextTurn({
                  session: activeSession,
                  runtimeContext,
                });

                // FORK: mid-context persona re-injection when SyncScore drops
                {
                  const reinjectResult = _forkAttemptHooks.applyMidContextReinjectHook(
                    activeSession as unknown as import("@mariozechner/pi-coding-agent").SessionManager,
                    systemPromptText ?? "",
                    log,
                  );
                  if (reinjectResult.reinjected && systemPromptText != null) {
                    systemPromptText = reinjectResult.systemPromptText;
                  }
                }
                // Persona re-injection is meant to persist past this turn, so the
                // restore baseline tracks it; the U10 deliberation below must NOT.
                preDeliberationSystemPromptText = systemPromptText;

                // FORK 2026-10-23: junk-first eviction — old tool output leaves the desk before
                // anything is summarized (fork/attempt-hooks.ts evictOldToolResults).
                {
                  const ev = _forkAttemptHooks.evictOldToolResults(
                    activeSession.messages as Array<{ role: string; content?: unknown }>,
                    params.contextTokenBudget ?? DEFAULT_CONTEXT_TOKENS,
                  );
                  if (ev.messages) {
                    activeSession.agent.state.messages =
                      ev.messages as typeof activeSession.agent.state.messages;
                    log.info(
                      `engram: junk-first eviction — ${ev.evicted} tool outputs evicted, ~${ev.tokensFreed} tokens freed`,
                    );
                  }
                }

                // FORK U10: pre-prompt Tree-of-Thoughts deliberation. Runs AFTER
                // the retrieval-pack/reinject augmentation so the search sees the
                // assembled context, and folds a "## Deliberation" block into the
                // system prompt. Pure pass-through when the reasoning mode is
                // "none" (the default — ToT is opt-in/expensive), when no runtime
                // is registered, or for automated sessions. Never throws. NOT a
                // fractal trigger — that fires separately post-turn.
                //
                // The deliberation is TURN-LOCAL: it is applied to the session for
                // this prompt only and must never leak into the base that the
                // `finally` restores — so we keep it in `turnSystemPromptText` and
                // do NOT mutate the outer `systemPromptText`.
                if (systemPromptText != null) {
                  const isAutomatedReasoningSession =
                    !params.sessionKey ||
                    isSubagentSessionKey(params.sessionKey) ||
                    isAcpSessionKey(params.sessionKey) ||
                    isProbeSession ||
                    params.sessionKey.includes("cron:") ||
                    params.sessionKey.includes("heartbeat") ||
                    params.sessionKey.includes("isolated:");
                  const turnSystemPromptText = await abortable(
                    (await import("../../../fork/reasoning-runtime.js")).maybeRunThoughtSearch({
                      sessionManager: activeSession,
                      systemPromptText,
                      query: promptSubmission.prompt,
                      isAutomatedSession: isAutomatedReasoningSession,
                      runId: params.runId,
                    }),
                  );
                  if (turnSystemPromptText !== systemPromptText) {
                    // Install the deliberation-augmented prompt for THIS turn so
                    // the "## Deliberation" block actually reaches the model. When
                    // a runtimeContext override is in play the session currently
                    // holds `runtimeSystemPrompt` (built from the PRE-deliberation
                    // base), so we must re-derive that prompt from the augmented
                    // base — otherwise this turn runs WITHOUT the deliberation.
                    // Crucially we do NOT reassign the outer `systemPromptText`:
                    // the `finally` restores `preDeliberationSystemPromptText` so
                    // the deliberation cannot leak into the next turn's base.
                    if (runtimeSystemPrompt) {
                      // runtimeContext is truthy here (runtimeSystemPrompt was built
                      // from it), so this compose always yields a string; the ??
                      // fallback only satisfies the `string | undefined` return type.
                      const turnRuntimeSystemPrompt =
                        composeSystemPromptWithHookContext({
                          baseSystemPrompt: turnSystemPromptText,
                          appendSystemContext: buildRuntimeContextSystemContext(
                            runtimeContext as string,
                          ),
                        }) ?? turnSystemPromptText;
                      applySystemPromptOverrideToSession(activeSession, turnRuntimeSystemPrompt);
                      // FORK 2026-06-04 (Stream C): capture the deliberation+runtime bytes sent.
                      effectiveSystemPromptForCapture = turnRuntimeSystemPrompt;
                    } else {
                      applySystemPromptOverrideToSession(activeSession, turnSystemPromptText);
                      // FORK 2026-06-04 (Stream C): capture the deliberation bytes sent.
                      effectiveSystemPromptForCapture = turnSystemPromptText;
                    }
                    appliedTurnLocalOverride = true;
                  }
                }

                // FORK 2026-06-04 (Stream C — forensic map permanently empty):
                // capture the REQUEST side of the forensic dump with the EXACT
                // post-deliberation system-prompt bytes about to be sent. This is
                // the ONLY live caller of captureForensicDump (the old
                // emitPrePromptAnatomy export is dead), so without it the forensic
                // store stays empty and every forensic.getLive* RPC returns
                // NO_DATA. Fire-and-forget; must not block or fail the prompt.
                _forkAttemptHooks.captureForensicDumpHook({
                  runId: params.runId,
                  sessionKey: params.sessionKey,
                  model: params.modelId,
                  provider: params.provider,
                  modelApi: params.model.api,
                  systemPromptText: effectiveSystemPromptForCapture ?? "",
                  messages: activeSession.messages,
                  tools: effectiveTools,
                  effectivePrompt: promptSubmission.prompt,
                  log,
                });

                // Only pass images option if there are actually images to pass
                // This avoids potential issues with models that don't expect the images parameter
                if (imageResult.images.length > 0) {
                  await abortable(
                    activeSession.prompt(promptSubmission.prompt, { images: imageResult.images }),
                  );
                } else {
                  await abortable(activeSession.prompt(promptSubmission.prompt));
                }
              } finally {
                // Restore the TRUE pre-deliberation base so the turn-local
                // deliberation (and runtime-context augmentation) never leak into
                // the next turn's base prompt. Restores the snapshot taken before
                // augmenting — NOT the mutated `systemPromptText`.
                if (appliedTurnLocalOverride) {
                  applySystemPromptOverrideToSession(
                    activeSession,
                    preDeliberationSystemPromptText,
                  );
                }
              }
            }
          }
        } catch (err) {
          yieldAborted =
            yieldDetected &&
            isRunnerAbortError(err) &&
            err instanceof Error &&
            err.cause === "sessions_yield";
          if (yieldAborted) {
            aborted = false;
            await waitForSessionsYieldAbortSettle({
              settlePromise: yieldAbortSettled,
              runId: params.runId,
              sessionId: params.sessionId,
            });
            stripSessionsYieldArtifacts(activeSession);
            if (yieldMessage) {
              await persistSessionsYieldContextMessage(activeSession, yieldMessage);
            }
          } else {
            promptError = err;
            promptErrorSource = "prompt";
          }
        } finally {
          log.debug(
            `embedded run prompt end: runId=${params.runId} sessionId=${params.sessionId} durationMs=${Date.now() - promptStartedAt}`,
          );
        }

        // Capture snapshot before compaction wait so we have complete messages if timeout occurs
        // Check compaction state before and after to avoid race condition where compaction starts during capture
        // Use session state (not subscription) for snapshot decisions - need instantaneous compaction status
        const wasCompactingBefore = activeSession.isCompacting;
        const snapshot = activeSession.messages.slice();
        const wasCompactingAfter = activeSession.isCompacting;
        // Only trust snapshot if compaction wasn't running before or after capture
        const preCompactionSnapshot = wasCompactingBefore || wasCompactingAfter ? null : snapshot;
        const preCompactionSessionId = activeSession.sessionId;
        const COMPACTION_RETRY_AGGREGATE_TIMEOUT_MS = 180_000;
        // A hung IN-FLIGHT compaction (its LLM summarize call never returns)
        // must not extend the wait forever: past this cap the compaction is
        // aborted and the attempt proceeds on the pre-compaction snapshot, so
        // an already-completed answer survives instead of dying with the run
        // at the run-level timeout (2026-07-22 stuck-tabs incident).
        const COMPACTION_INFLIGHT_HARD_CAP_MS = 540_000;

        try {
          // Flush buffered block replies before waiting for compaction so the
          // user receives the assistant response immediately.  Without this,
          // coalesced/buffered blocks stay in the pipeline until compaction
          // finishes — which can take minutes on large contexts (#35074).
          if (params.onBlockReplyFlush) {
            await params.onBlockReplyFlush();
          }

          // Skip compaction wait when yield aborted the run — the signal is
          // already tripped and abortable() would immediately reject.
          const compactionRetryWait = yieldAborted
            ? { timedOut: false, timedOutWhileInFlight: false }
            : await waitForCompactionRetryWithAggregateTimeout({
                waitForCompactionRetry,
                abortable,
                aggregateTimeoutMs: COMPACTION_RETRY_AGGREGATE_TIMEOUT_MS,
                isCompactionStillInFlight: isCompacting,
                inflightHardCapMs: COMPACTION_INFLIGHT_HARD_CAP_MS,
                // No-op unless a compaction is actually running; cancels the
                // hung summarize call so the lane frees instead of dangling.
                onTimeout: abortCompaction,
              });
          if (compactionRetryWait.timedOut) {
            timedOutDuringCompaction = true;
            if (!isProbeSession) {
              log.warn(
                `compaction retry aggregate timeout (${COMPACTION_RETRY_AGGREGATE_TIMEOUT_MS}ms` +
                  (compactionRetryWait.timedOutWhileInFlight
                    ? `; in-flight hard cap ${COMPACTION_INFLIGHT_HARD_CAP_MS}ms hit — hung compaction aborted`
                    : "") +
                  `): proceeding with pre-compaction state runId=${params.runId} sessionId=${params.sessionId}`,
              );
            }
          }
        } catch (err) {
          if (isRunnerAbortError(err)) {
            if (!promptError) {
              promptError = err;
              promptErrorSource = "compaction";
            }
            if (!isProbeSession) {
              log.debug(
                `compaction wait aborted: runId=${params.runId} sessionId=${params.sessionId}`,
              );
            }
          } else {
            throw err;
          }
        }

        // Check if ANY compaction occurred during the entire attempt (prompt + retry).
        // Using a cumulative count (> 0) instead of a delta check avoids missing
        // compactions that complete during activeSession.prompt() before the delta
        // baseline is sampled.
        const compactionOccurredThisAttempt = getCompactionCount() > 0;
        // Append cache-TTL timestamp AFTER prompt + compaction retry completes.
        // Previously this was before the prompt, which caused a custom entry to be
        // inserted between compaction and the next prompt — breaking the
        // prepareCompaction() guard that checks the last entry type, leading to
        // double-compaction. See: https://github.com/openclaw/openclaw/issues/9282
        // Skip when timed out during compaction — session state may be inconsistent.
        // Also skip when compaction ran this attempt — appending a custom entry
        // after compaction would break the guard again. See: #28491
        appendAttemptCacheTtlIfNeeded({
          sessionManager,
          timedOutDuringCompaction,
          compactionOccurredThisAttempt,
          config: params.config,
          provider: params.provider,
          modelId: params.modelId,
          modelApi: params.model.api,
          isCacheTtlEligibleProvider,
        });

        // If timeout occurred during compaction, use pre-compaction snapshot when available
        // (compaction restructures messages but does not add user/assistant turns).
        const snapshotSelection = selectCompactionTimeoutSnapshot({
          timedOutDuringCompaction,
          preCompactionSnapshot,
          preCompactionSessionId,
          currentSnapshot: activeSession.messages.slice(),
          currentSessionId: activeSession.sessionId,
        });
        if (timedOutDuringCompaction) {
          if (!isProbeSession) {
            log.warn(
              `using ${snapshotSelection.source} snapshot: timed out during compaction runId=${params.runId} sessionId=${params.sessionId}`,
            );
          }
        }
        messagesSnapshot = snapshotSelection.messagesSnapshot;
        sessionIdUsed = snapshotSelection.sessionIdUsed;

        lastAssistant = messagesSnapshot
          .slice()
          .toReversed()
          .find((m) => m.role === "assistant");
        currentAttemptAssistant = findCurrentAttemptAssistantMessage({
          messagesSnapshot,
          prePromptMessageCount,
        });
        attemptUsage = getUsageTotals();
        // Defensive: if the budget watchdog tripped, ensure the terminal
        // stopReason is stamped exactly once even if the abort path raced.
        if (budgetExhausted) {
          setTerminalLifecycleMeta({ stopReason: "budget-exhausted" });
        }
        cacheBreak = cacheObservabilityEnabled
          ? completePromptCacheObservation({
              sessionId: params.sessionId,
              sessionKey: params.sessionKey,
              usage: attemptUsage,
            })
          : null;
        const lastCallUsage = normalizeUsage(currentAttemptAssistant?.usage);
        const promptCacheObservation =
          cacheObservabilityEnabled &&
          (cacheBreak || promptCacheChangesForTurn || typeof attemptUsage?.cacheRead === "number")
            ? {
                broke: Boolean(cacheBreak),
                ...(typeof cacheBreak?.previousCacheRead === "number"
                  ? { previousCacheRead: cacheBreak.previousCacheRead }
                  : {}),
                ...(typeof cacheBreak?.cacheRead === "number"
                  ? { cacheRead: cacheBreak.cacheRead }
                  : typeof attemptUsage?.cacheRead === "number"
                    ? { cacheRead: attemptUsage.cacheRead }
                    : {}),
                changes: cacheBreak?.changes ?? promptCacheChangesForTurn,
              }
            : undefined;
        const fallbackLastCacheTouchAt = readLastCacheTtlTimestamp(sessionManager, {
          provider: params.provider,
          modelId: params.modelId,
        });
        promptCache = buildContextEnginePromptCacheInfo({
          retention: effectivePromptCacheRetention,
          lastCallUsage,
          observation: promptCacheObservation,
          lastCacheTouchAt: resolvePromptCacheTouchTimestamp({
            lastCallUsage,
            assistantTimestamp: currentAttemptAssistant?.timestamp,
            fallbackLastCacheTouchAt,
          }),
        });

        if (promptError && promptErrorSource === "prompt" && !compactionOccurredThisAttempt) {
          try {
            sessionManager.appendCustomEntry("openclaw:prompt-error", {
              timestamp: Date.now(),
              runId: params.runId,
              sessionId: params.sessionId,
              provider: params.provider,
              model: params.modelId,
              api: params.model.api,
              error: formatErrorMessage(promptError),
            });
          } catch (entryErr) {
            log.warn(`failed to persist prompt error entry: ${String(entryErr)}`);
          }
        }

        // Let the active context engine run its post-turn lifecycle.
        if (activeContextEngine) {
          const afterTurnRuntimeContext = buildAfterTurnRuntimeContextFromUsage({
            attempt: params,
            workspaceDir: effectiveWorkspace,
            agentDir,
            tokenBudget: params.contextTokenBudget,
            lastCallUsage,
            promptCache,
          });
          await finalizeAttemptContextEngineTurn({
            contextEngine: activeContextEngine,
            promptError: Boolean(promptError),
            aborted,
            yieldAborted,
            sessionIdUsed,
            sessionKey: params.sessionKey,
            sessionFile: params.sessionFile,
            messagesSnapshot,
            prePromptMessageCount,
            tokenBudget: params.contextTokenBudget,
            runtimeContext: afterTurnRuntimeContext,
            runMaintenance: async (contextParams) =>
              await runContextEngineMaintenance({
                contextEngine: contextParams.contextEngine as never,
                sessionId: contextParams.sessionId,
                sessionKey: contextParams.sessionKey,
                sessionFile: contextParams.sessionFile,
                reason: contextParams.reason,
                sessionManager: contextParams.sessionManager as never,
                runtimeContext: contextParams.runtimeContext,
              }),
            sessionManager,
            warn: (message) => log.warn(message),
          });
        }

        if (
          shouldPersistCompletedBootstrapTurn({
            shouldRecordCompletedBootstrapTurn,
            promptError,
            aborted,
            timedOutDuringCompaction,
            compactionOccurredThisAttempt,
          })
        ) {
          try {
            sessionManager.appendCustomEntry(FULL_BOOTSTRAP_COMPLETED_CUSTOM_TYPE, {
              timestamp: Date.now(),
              runId: params.runId,
              sessionId: params.sessionId,
            });
          } catch (entryErr) {
            log.warn(`failed to persist bootstrap completion entry: ${String(entryErr)}`);
          }
        }

        if (
          compactionOccurredThisAttempt &&
          !promptError &&
          !aborted &&
          !timedOut &&
          !idleTimedOut &&
          !timedOutDuringCompaction &&
          shouldRotateCompactionTranscript(params.config)
        ) {
          try {
            const rotation = await rotateTranscriptAfterCompaction({
              sessionManager,
              sessionFile: params.sessionFile,
            });
            if (rotation.rotated) {
              sessionIdUsed = rotation.sessionId ?? sessionIdUsed;
              sessionFileUsed = rotation.sessionFile ?? sessionFileUsed;
              log.info(
                `[compaction] rotated active transcript after automatic compaction ` +
                  `(sessionKey=${params.sessionKey ?? params.sessionId})`,
              );
            }
          } catch (err) {
            log.warn("[compaction] automatic transcript rotation failed", {
              errorMessage: formatErrorMessage(err),
            });
          }
        }

        cacheTrace?.recordStage("session:after", {
          messages: messagesSnapshot,
          note: timedOutDuringCompaction
            ? "compaction timeout"
            : promptError
              ? "prompt error"
              : undefined,
        });
        anthropicPayloadLogger?.recordUsage(messagesSnapshot, promptError);

        // Run agent_end hooks to allow plugins to analyze the conversation
        // This is fire-and-forget, so we don't await
        // Run even on compaction timeout so plugins can log/cleanup
        if (hookRunner?.hasHooks("agent_end")) {
          hookRunner
            .runAgentEnd(
              {
                messages: messagesSnapshot,
                success: !aborted && !promptError,
                error: promptError ? formatErrorMessage(promptError) : undefined,
                durationMs: Date.now() - promptStartedAt,
              },
              {
                runId: params.runId,
                trace: freezeDiagnosticTraceContext(diagnosticTrace),
                agentId: hookAgentId,
                sessionKey: params.sessionKey,
                sessionId: params.sessionId,
                workspaceDir: params.workspaceDir,
                messageProvider: params.messageProvider ?? undefined,
                trigger: params.trigger,
                channelId: params.messageChannel ?? params.messageProvider ?? undefined,
              },
            )
            .catch((err) => {
              log.warn(`agent_end hook failed: ${err}`);
            });
        }

        // FORK: text-tool-call interception for local providers (ollama/lmstudio/vllm)
        if (!promptError && !aborted && tools.length > 0) {
          const ttcResult = await _forkAttemptHooks.interceptTextToolCalls({
            provider: params.provider,
            activeSession: activeSession as never,
            tools: tools as never,
            toolMetas: toolMetas as never,
            promptError,
            aborted,
            abortSignal: params.abortSignal,
            abortable,
            log,
          });
          if (ttcResult.promptError) {
            promptError = ttcResult.promptError;
          }
        }
      } finally {
        abortTimer?.clear();
        if (abortWarnTimer) {
          clearTimeout(abortWarnTimer);
        }
        if (!isProbeSession && (aborted || timedOut) && !timedOutDuringCompaction) {
          log.debug(
            `run cleanup: runId=${params.runId} sessionId=${params.sessionId} aborted=${aborted} timedOut=${timedOut}`,
          );
        }
        try {
          unsubscribe();
        } catch (err) {
          // unsubscribe() should never throw; if it does, it indicates a serious bug.
          // Log at error level to ensure visibility, but don't rethrow in finally block
          // as it would mask any exception from the try block above.
          log.error(
            `CRITICAL: unsubscribe failed, possible resource leak: runId=${params.runId} ${String(err)}`,
          );
        }
        if (params.replyOperation) {
          params.replyOperation.detachBackend(queueHandle);
        }
        clearActiveEmbeddedRun(params.sessionId, queueHandle, params.sessionKey);
        params.abortSignal?.removeEventListener?.("abort", onAbort);
      }

      const toolMetasNormalized = toolMetas
        .filter(
          (entry): entry is { toolName: string; meta?: string } =>
            typeof entry.toolName === "string" && entry.toolName.trim().length > 0,
        )
        .map((entry) => ({ toolName: entry.toolName, meta: entry.meta }));
      if (cacheObservabilityEnabled) {
        if (cacheBreak) {
          const changeSummary =
            cacheBreak.changes?.map((change) => `${change.code}(${change.detail})`).join(", ") ??
            "no tracked cache input change";
          log.warn(
            `[prompt-cache] cache read dropped ${cacheBreak.previousCacheRead} -> ${cacheBreak.cacheRead} ` +
              `for ${params.provider}/${params.modelId} via ${streamStrategy}; ${changeSummary}`,
          );
          cacheTrace?.recordStage("cache:result", {
            options: {
              previousCacheRead: cacheBreak.previousCacheRead,
              cacheRead: cacheBreak.cacheRead,
              changes:
                cacheBreak.changes?.map((change) => ({
                  code: change.code,
                  detail: change.detail,
                })) ?? undefined,
            },
          });
        } else if (cacheTrace && promptCacheChangesForTurn) {
          cacheTrace.recordStage("cache:result", {
            note: "state changed without a cache-read break",
            options: {
              cacheRead: attemptUsage?.cacheRead ?? 0,
              changes: promptCacheChangesForTurn.map((change) => ({
                code: change.code,
                detail: change.detail,
              })),
            },
          });
        } else if (cacheTrace) {
          cacheTrace.recordStage("cache:result", {
            note: "stable cache inputs",
            options: {
              cacheRead: attemptUsage?.cacheRead ?? 0,
            },
          });
        }
      }

      if (hookRunner?.hasHooks("llm_output")) {
        hookRunner
          .runLlmOutput(
            {
              runId: params.runId,
              sessionId: params.sessionId,
              provider: params.provider,
              model: params.modelId,
              resolvedRef:
                params.runtimePlan?.observability.resolvedRef ??
                `${params.provider}/${params.modelId}`,
              ...(params.runtimePlan?.observability.harnessId
                ? { harnessId: params.runtimePlan.observability.harnessId }
                : {}),
              assistantTexts,
              lastAssistant,
              usage: attemptUsage,
            },
            {
              runId: params.runId,
              trace: freezeDiagnosticTraceContext(diagnosticTrace),
              agentId: hookAgentId,
              sessionKey: params.sessionKey,
              sessionId: params.sessionId,
              workspaceDir: params.workspaceDir,
              messageProvider: params.messageProvider ?? undefined,
              trigger: params.trigger,
              channelId: params.messageChannel ?? params.messageProvider ?? undefined,
            },
          )
          .catch((err) => {
            log.warn(`llm_output hook failed: ${String(err)}`);
          });
      }

      const observedReplayMetadata = buildAttemptReplayMetadata({
        toolMetas: toolMetasNormalized,
        didSendViaMessagingTool: didSendViaMessagingTool(),
        messagingToolSentTexts: getMessagingToolSentTexts(),
        messagingToolSentMediaUrls: getMessagingToolSentMediaUrls(),
        successfulCronAdds: getSuccessfulCronAdds(),
      });
      const pendingToolMediaReply = getPendingToolMediaReply();
      const replayMetadata = replayMetadataFromState(
        observeReplayMetadata(getReplayState(), observedReplayMetadata),
      );
      trajectoryRecorder?.recordEvent("model.completed", {
        aborted,
        externalAbort,
        timedOut,
        idleTimedOut,
        timedOutDuringCompaction,
        promptError: promptError ? formatErrorMessage(promptError) : undefined,
        promptErrorSource,
        usage: attemptUsage,
        promptCache,
        compactionCount: getCompactionCount(),
        assistantTexts,
        finalPromptText,
        messagesSnapshot,
      });
      trajectoryRecorder?.recordEvent(
        "trace.artifacts",
        buildTrajectoryArtifacts({
          status: promptError ? "error" : aborted || timedOut ? "interrupted" : "success",
          aborted,
          externalAbort,
          timedOut,
          idleTimedOut,
          timedOutDuringCompaction,
          promptError: promptError ? formatErrorMessage(promptError) : undefined,
          promptErrorSource,
          usage: attemptUsage,
          promptCache,
          compactionCount: getCompactionCount(),
          assistantTexts,
          finalPromptText,
          itemLifecycle: getItemLifecycle(),
          toolMetas: toolMetasNormalized,
          didSendViaMessagingTool: didSendViaMessagingTool(),
          successfulCronAdds: getSuccessfulCronAdds(),
          messagingToolSentTexts: getMessagingToolSentTexts(),
          messagingToolSentMediaUrls: getMessagingToolSentMediaUrls(),
          messagingToolSentTargets: getMessagingToolSentTargets(),
          lastToolError: getLastToolError?.(),
        }),
      );
      trajectoryRecorder?.recordEvent("session.ended", {
        status: promptError ? "error" : aborted || timedOut ? "interrupted" : "success",
        aborted,
        externalAbort,
        timedOut,
        idleTimedOut,
        timedOutDuringCompaction,
        promptError: promptError ? formatErrorMessage(promptError) : undefined,
      });
      trajectoryEndRecorded = true;

      // FORK: fire-and-forget post-turn processing (context anatomy, ENGRAM, SyncScore,
      // observations). Re-wired 2026-06-19: an upstream merge stripped this call AND
      // apply-fork-wiring.mjs's anchor had gone stale (the return object gained
      // replayMetadata/itemLifecycle/setTerminalLifecycleMeta BEFORE `aborted,`, so the
      // old `return {\n aborted,` regex no longer matched), so the self-healing merge
      // driver silently no-op'd it → anatomy DB dead since 2026-05-25 → EEG trace empty.
      // runId is REQUIRED by PostTurnParams; the historical injection omitted it.
      _forkAttemptHooks
        .onTurnComplete({
          runId: params.runId,
          sessionManager: activeSession as unknown as SessionManager,
          sessionKey: params.sessionKey,
          messagesSnapshot,
          assistantTexts,
          systemPromptReport,
          provider: params.provider,
          modelId: params.modelId,
          thinkLevel: params.thinkLevel,
          contextWindowTokens:
            params.model.contextWindow ?? params.model.maxTokens ?? DEFAULT_CONTEXT_TOKENS,
          getCompactionCount,
          getUsageTotals,
          log,
        })
        .catch((err) => {
          log.warn(`fork onTurnComplete failed: ${String(err)}`);
        });

      return {
        replayMetadata,
        itemLifecycle: getItemLifecycle(),
        setTerminalLifecycleMeta,
        aborted,
        externalAbort,
        timedOut,
        idleTimedOut,
        timedOutDuringCompaction,
        promptError,
        promptErrorSource,
        preflightRecovery,
        sessionIdUsed,
        sessionFileUsed,
        diagnosticTrace,
        bootstrapPromptWarningSignaturesSeen: bootstrapPromptWarning.warningSignaturesSeen,
        bootstrapPromptWarningSignature: bootstrapPromptWarning.signature,
        systemPromptReport,
        finalPromptText,
        messagesSnapshot,
        currentAttemptMessageStart: prePromptMessageCount,
        assistantTexts,
        toolMetas: toolMetasNormalized,
        lastAssistant,
        currentAttemptAssistant,
        lastToolError: getLastToolError?.(),
        didSendViaMessagingTool: didSendViaMessagingTool(),
        messagingToolSentTexts: getMessagingToolSentTexts(),
        messagingToolSentMediaUrls: getMessagingToolSentMediaUrls(),
        messagingToolSentTargets: getMessagingToolSentTargets(),
        toolMediaUrls: pendingToolMediaReply?.mediaUrls,
        toolAudioAsVoice: pendingToolMediaReply?.audioAsVoice,
        successfulCronAdds: getSuccessfulCronAdds(),
        cloudCodeAssistFormatError: Boolean(
          lastAssistant?.errorMessage && isCloudCodeAssistFormatError(lastAssistant.errorMessage),
        ),
        attemptUsage,
        promptCache,
        compactionCount: getCompactionCount(),
        compactionTokensAfter: getLastCompactionTokensAfter(),
        // Client tool call detected (OpenResponses hosted tools)
        clientToolCall: clientToolCallDetected ?? undefined,
        yieldDetected: yieldDetected || undefined,
      };
    } finally {
      if (trajectoryRecorder && !trajectoryEndRecorded) {
        trajectoryRecorder.recordEvent("session.ended", {
          status: promptError ? "error" : aborted || timedOut ? "interrupted" : "cleanup",
          aborted,
          externalAbort,
          timedOut,
          idleTimedOut,
          timedOutDuringCompaction,
          promptError: promptError ? formatErrorMessage(promptError) : undefined,
        });
      }
      await trajectoryRecorder?.flush();
      // Always tear down the session (and release the lock) before we leave this attempt.
      //
      // BUGFIX: Wait for the agent to be truly idle before flushing pending tool results.
      // pi-agent-core's auto-retry resolves waitForRetry() on assistant message receipt,
      // *before* tool execution completes in the retried agent loop. Without this wait,
      // flushPendingToolResults() fires while tools are still executing, inserting
      // synthetic "missing tool result" errors and causing silent agent failures.
      // See: https://github.com/openclaw/openclaw/issues/8643
      let cleanupError: unknown;
      try {
        await cleanupEmbeddedAttemptResources({
          removeToolResultContextGuard,
          flushPendingToolResultsAfterIdle,
          session,
          sessionManager,
          releaseWsSession,
          allowWsSessionPool:
            !promptError && !aborted && !timedOut && !idleTimedOut && !timedOutDuringCompaction,
          sessionId: params.sessionId,
          bundleMcpRuntime,
          bundleLspRuntime,
          sessionLock,
        });
      } catch (err) {
        cleanupError = err;
      }
      emitDiagnosticRunCompleted?.(
        cleanupError || promptError
          ? "error"
          : aborted || timedOut || idleTimedOut || timedOutDuringCompaction
            ? "aborted"
            : "completed",
        cleanupError ?? promptError,
      );
      if (cleanupError) {
        await Promise.reject(cleanupError);
      }
    }
  } finally {
    emitDiagnosticRunCompleted?.(
      aborted ? "aborted" : "error",
      promptError ?? new Error("run exited before diagnostic completion"),
    );
    restoreSkillEnv?.();
  }
}
