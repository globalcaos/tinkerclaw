import type { SkillSnapshot } from "../agents/skills.js";
import { resolveStateDir } from "../config/paths.js";
import { redactConfigObject } from "../config/redact-snapshot.js";
import type { SessionSystemPromptReport } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCommitHash } from "../infra/git-commit.js";
import { resolveOsSummary } from "../infra/os-summary.js";
import {
  redactPathForSupport,
  sanitizeSupportSnapshotValue,
  type SupportRedactionContext,
} from "../logging/diagnostic-support-redaction.js";
import { loadPluginManifestRegistryForPluginRegistry } from "../plugins/plugin-registry.js";
import { getActivePluginRegistry, listImportedRuntimePluginIds } from "../plugins/runtime.js";
import { redactDeep } from "../secret-keeper/api.js";
import { VERSION } from "../version.js";
import { TRAJECTORY_RUNTIME_EVENT_MAX_BYTES } from "./paths.js";

// redactConfigObject decides by config PATH, so a secret under a name it has never seen passes (the claude.ai
// session cookie sat in 5,541 trajectory files under env.CLAUDE_AI_SESSION_KEY until 2026-11-21). This second pass
// looks at the VALUE through the Secret Keeper detector. It never drops the field silently: a failure leaves an
// explicit marker and a logged error.
function redactConfigForTrajectory(config: OpenClawConfig): unknown {
  try {
    return redactDeep(redactConfigObject(config));
  } catch (err) {
    console.error("trajectory: the secret-detector pass over the config snapshot failed", err);
    return { "<redacted:detector-failed>": true };
  }
}

type BuildTrajectoryRunMetadataParams = {
  env?: NodeJS.ProcessEnv;
  config?: OpenClawConfig;
  workspaceDir: string;
  sessionFile?: string;
  sessionKey?: string;
  agentId?: string;
  trigger?: string;
  messageProvider?: string;
  messageChannel?: string;
  provider?: string;
  modelId?: string;
  modelApi?: string | null;
  timeoutMs: number;
  fastMode?: boolean;
  thinkLevel?: string;
  reasoningLevel?: string;
  toolResultFormat?: string;
  disableTools?: boolean;
  toolsAllow?: string[];
  skillsSnapshot?: SkillSnapshot;
  systemPromptReport?: SessionSystemPromptReport;
  userPromptPrefixText?: string;
};

type BuildTrajectoryArtifactsParams = {
  status: "success" | "error" | "interrupted" | "cleanup";
  aborted: boolean;
  externalAbort: boolean;
  timedOut: boolean;
  idleTimedOut: boolean;
  timedOutDuringCompaction: boolean;
  promptError?: string;
  promptErrorSource?: string | null;
  usage?: unknown;
  promptCache?: unknown;
  compactionCount: number;
  assistantTexts: string[];
  finalPromptText?: string;
  itemLifecycle: {
    startedCount: number;
    completedCount: number;
    activeCount: number;
  };
  toolMetas: Array<{ toolName: string; meta?: string }>;
  didSendViaMessagingTool: boolean;
  successfulCronAdds: number;
  messagingToolSentTexts: string[];
  messagingToolSentMediaUrls: string[];
  messagingToolSentTargets: unknown[];
  lastToolError?: unknown;
};

function toSortedUniqueStrings(values: readonly string[] | undefined): string[] | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }
  return [
    ...new Set(values.filter((value) => typeof value === "string" && value.trim().length > 0)),
  ]
    .map((value) => value.trim())
    .toSorted((left, right) => left.localeCompare(right));
}

function buildPluginsFromActiveRegistry() {
  const registry = getActivePluginRegistry();
  if (!registry || registry.plugins.length === 0) {
    return null;
  }
  return {
    source: "active-registry",
    importedRuntimePluginIds: listImportedRuntimePluginIds(),
    entries: registry.plugins
      .map((plugin) => ({
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        description: plugin.description,
        origin: plugin.origin,
        enabled: plugin.enabled,
        explicitlyEnabled: plugin.explicitlyEnabled,
        activated: plugin.activated,
        imported: plugin.imported,
        activationSource: plugin.activationSource,
        activationReason: plugin.activationReason,
        status: plugin.status,
        error: plugin.error,
        format: plugin.format,
        bundleFormat: plugin.bundleFormat,
        bundleCapabilities: plugin.bundleCapabilities,
        kind: plugin.kind,
        source: plugin.source,
        rootDir: plugin.rootDir,
        workspaceDir: plugin.workspaceDir,
        toolNames: toSortedUniqueStrings(plugin.toolNames),
        hookNames: toSortedUniqueStrings(plugin.hookNames),
        channelIds: toSortedUniqueStrings(plugin.channelIds),
        cliBackendIds: toSortedUniqueStrings(plugin.cliBackendIds),
        providerIds: toSortedUniqueStrings(plugin.providerIds),
        speechProviderIds: toSortedUniqueStrings(plugin.speechProviderIds),
        realtimeTranscriptionProviderIds: toSortedUniqueStrings(
          plugin.realtimeTranscriptionProviderIds,
        ),
        realtimeVoiceProviderIds: toSortedUniqueStrings(plugin.realtimeVoiceProviderIds),
        mediaUnderstandingProviderIds: toSortedUniqueStrings(plugin.mediaUnderstandingProviderIds),
        imageGenerationProviderIds: toSortedUniqueStrings(plugin.imageGenerationProviderIds),
        videoGenerationProviderIds: toSortedUniqueStrings(plugin.videoGenerationProviderIds),
        musicGenerationProviderIds: toSortedUniqueStrings(plugin.musicGenerationProviderIds),
        webFetchProviderIds: toSortedUniqueStrings(plugin.webFetchProviderIds),
        webSearchProviderIds: toSortedUniqueStrings(plugin.webSearchProviderIds),
        memoryEmbeddingProviderIds: toSortedUniqueStrings(plugin.memoryEmbeddingProviderIds),
        agentHarnessIds: toSortedUniqueStrings(plugin.agentHarnessIds),
      }))
      .toSorted((left, right) => left.id.localeCompare(right.id)),
  };
}

function buildPluginsFromManifest(params: {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}) {
  const registry = loadPluginManifestRegistryForPluginRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
    includeDisabled: true,
  });
  return {
    source: "manifest-registry",
    entries: registry.plugins
      .map((plugin) => ({
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        description: plugin.description,
        origin: plugin.origin,
        enabledByDefault: plugin.enabledByDefault,
        format: plugin.format,
        bundleFormat: plugin.bundleFormat,
        bundleCapabilities: toSortedUniqueStrings(plugin.bundleCapabilities),
        kind: plugin.kind,
        source: plugin.source,
        rootDir: plugin.rootDir,
        workspaceDir: plugin.workspaceDir,
        channels: toSortedUniqueStrings(plugin.channels),
        providers: toSortedUniqueStrings(plugin.providers),
        cliBackends: toSortedUniqueStrings(plugin.cliBackends),
        hooks: toSortedUniqueStrings(plugin.hooks),
        skills: toSortedUniqueStrings(plugin.skills),
      }))
      .toSorted((left, right) => left.id.localeCompare(right.id)),
  };
}

function buildSkillsCapture(
  skillsSnapshot: SkillSnapshot | undefined,
  redaction: SupportRedactionContext,
) {
  if (!skillsSnapshot) {
    return undefined;
  }
  const entries =
    skillsSnapshot.resolvedSkills && skillsSnapshot.resolvedSkills.length > 0
      ? skillsSnapshot.resolvedSkills.map((skill) => {
          const filePath = redactPathForSupport(skill.filePath, redaction);
          const baseDir = redactPathForSupport(skill.baseDir, redaction);
          const sourceInfo = sanitizeSupportSnapshotValue(skill.sourceInfo, redaction);
          return {
            id: skill.name,
            name: skill.name,
            description: skill.description,
            filePath,
            // The directory is written once per skill (live records held it four times, 274 bytes of 922): it
            // is the folder of filePath unless a skill says otherwise, and sourceInfo drops what repeats.
            baseDir: baseDir === pathDirectory(filePath) ? undefined : baseDir,
            source: skill.source,
            sourceInfo: dropRepeatedSourcePaths(sourceInfo, filePath, baseDir),
            disableModelInvocation: skill.disableModelInvocation,
            available: true,
          };
        })
      : skillsSnapshot.skills.map((skill) => ({
          id: skill.name,
          name: skill.name,
          primaryEnv: skill.primaryEnv,
          requiredEnv: skill.requiredEnv,
          available: true,
        }));
  return {
    snapshotVersion: skillsSnapshot.version,
    skillFilter: toSortedUniqueStrings(skillsSnapshot.skillFilter),
    pathsOnce: true,
    entries: entries.toSorted((left, right) => left.name.localeCompare(right.name)),
  };
}

function pathDirectory(filePath: string): string {
  const cut = filePath.lastIndexOf("/");
  return cut > 0 ? filePath.slice(0, cut) : filePath;
}

function dropRepeatedSourcePaths(sourceInfo: unknown, filePath: string, baseDir: string): unknown {
  if (!sourceInfo || typeof sourceInfo !== "object" || Array.isArray(sourceInfo)) {
    return sourceInfo;
  }
  const { path: infoPath, baseDir: infoBaseDir, ...rest } = sourceInfo as Record<string, unknown>;
  return {
    ...rest,
    ...(infoPath === filePath ? {} : { path: infoPath }),
    ...(infoBaseDir === baseDir ? {} : { baseDir: infoBaseDir }),
  };
}

function buildTrajectorySupportRedaction(env: NodeJS.ProcessEnv): SupportRedactionContext {
  return {
    env,
    stateDir: resolveStateDir(env),
  };
}

// The record must fit one trajectory event. Until 2026-11-27 an oversized record was replaced by a stub that held
// nothing (5,685 of the live records, 1.04 GB for 152 distinct inventories). This sheds parts in a fixed order, the
// cheapest to lose first, stops as soon as the record fits, and lists what it shed. The redacted config snapshot,
// the harness, the model and the redaction notes are never shed.
export const TRAJECTORY_METADATA_RESERVE_BYTES = 8 * 1024; // event envelope (~700 B) and markers longer than the text they replace

type MetadataRecord = Record<string, unknown>;
type MetadataShed = { label: string; apply: (record: MetadataRecord) => boolean };

function recordPart<T>(record: MetadataRecord, key: string): T | undefined {
  const part = record[key];
  return part && typeof part === "object" ? (part as T) : undefined;
}

const METADATA_SHED_ORDER: MetadataShed[] = [
  {
    label: "prompting.skillsPrompt",
    apply: (record) => {
      const prompting = recordPart<MetadataRecord>(record, "prompting");
      if (!prompting || prompting.skillsPrompt === undefined) {
        return false;
      }
      delete prompting.skillsPrompt;
      return true;
    },
  },
  {
    label: "prompting.systemPromptReport",
    apply: (record) => {
      const prompting = recordPart<MetadataRecord>(record, "prompting");
      if (!prompting || prompting.systemPromptReport === undefined) {
        return false;
      }
      delete prompting.systemPromptReport;
      return true;
    },
  },
  {
    label: "skills.entries[].description",
    apply: (record) => {
      const entries = recordPart<{ entries?: MetadataRecord[] }>(record, "skills")?.entries;
      if (!entries?.some((entry) => entry.description !== undefined)) {
        return false;
      }
      for (const entry of entries) {
        delete entry.description;
      }
      return true;
    },
  },
  {
    label: "plugins.entries[] kept: id, version, origin",
    apply: (record) => {
      const plugins = recordPart<{ entries?: MetadataRecord[] }>(record, "plugins");
      if (!plugins?.entries?.length) {
        return false;
      }
      plugins.entries = plugins.entries.map((entry) => ({
        id: entry.id,
        version: entry.version,
        origin: entry.origin,
      }));
      return true;
    },
  },
  {
    label: "skills.entries[] kept: id, name",
    apply: (record) => {
      const skills = recordPart<{ entries?: MetadataRecord[] }>(record, "skills");
      if (!skills?.entries?.length) {
        return false;
      }
      skills.entries = skills.entries.map((entry) => ({ id: entry.id, name: entry.name }));
      return true;
    },
  },
];

function metadataBytes(record: MetadataRecord): number {
  return Buffer.byteLength(JSON.stringify(record), "utf8");
}

export function fitTrajectoryMetadata(
  record: MetadataRecord,
  maxBytes: number = TRAJECTORY_RUNTIME_EVENT_MAX_BYTES - TRAJECTORY_METADATA_RESERVE_BYTES,
): MetadataRecord {
  const originalBytes = metadataBytes(record);
  if (originalBytes <= maxBytes) {
    return record;
  }
  const truncated: string[] = [];
  for (const step of METADATA_SHED_ORDER) {
    if (step.apply(record)) {
      truncated.push(step.label);
      record.truncated = truncated;
      if (metadataBytes(record) <= maxBytes) {
        break;
      }
    }
  }
  record.truncation = { limitBytes: maxBytes, originalBytes, finalBytes: metadataBytes(record) };
  return record;
}

export function buildTrajectoryRunMetadata(
  params: BuildTrajectoryRunMetadataParams,
): Record<string, unknown> {
  const env = params.env ?? process.env;
  const redaction = buildTrajectorySupportRedaction(env);
  const os = resolveOsSummary();
  const plugins =
    buildPluginsFromActiveRegistry() ??
    buildPluginsFromManifest({
      config: params.config,
      workspaceDir: params.workspaceDir,
      env,
    });
  const record: Record<string, unknown> = {
    capturedAt: new Date().toISOString(),
    harness: {
      type: "openclaw",
      name: "OpenClaw",
      version: VERSION,
      gitSha:
        resolveCommitHash({ cwd: params.workspaceDir, env, moduleUrl: import.meta.url }) ??
        undefined,
      os,
      runtime: {
        node: process.version,
      },
      invocation: sanitizeSupportSnapshotValue([...process.argv], redaction, "programArguments"),
      entrypoint: process.argv[1] ? redactPathForSupport(process.argv[1], redaction) : undefined,
      workspaceDir: redactPathForSupport(params.workspaceDir, redaction),
      sessionFile: params.sessionFile
        ? redactPathForSupport(params.sessionFile, redaction)
        : undefined,
    },
    model: {
      provider: params.provider,
      name: params.modelId,
      api: params.modelApi,
      fastMode: params.fastMode ?? false,
      thinkLevel: params.thinkLevel,
      reasoningLevel: params.reasoningLevel ?? "off",
    },
    config: {
      redacted: params.config ? redactConfigForTrajectory(params.config) : undefined,
      runtime: {
        timeoutMs: params.timeoutMs,
        trigger: params.trigger,
        disableTools: params.disableTools ?? false,
        toolResultFormat: params.toolResultFormat,
        toolsAllow: toSortedUniqueStrings(params.toolsAllow),
      },
    },
    plugins,
    skills: buildSkillsCapture(params.skillsSnapshot, redaction),
    prompting: {
      skillsPrompt: params.skillsSnapshot?.prompt,
      userPromptPrefixText: params.userPromptPrefixText,
      systemPromptReport: params.systemPromptReport,
    },
    redaction: {
      config: {
        mode: "redactConfigObject+secret-detector",
        secretsMasked: true,
      },
      payloads: {
        mode: "sanitizeDiagnosticPayload+secret-detector",
        credentialsRemoved: true,
        imageDataRedacted: true,
      },
      harness: {
        mode: "diagnostic-support-redaction",
        programArgumentsRedacted: true,
        localPathsRedacted: true,
      },
    },
    metadata: {
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      messageProvider: params.messageProvider,
      messageChannel: params.messageChannel,
    },
  };
  return fitTrajectoryMetadata(record);
}

export function buildTrajectoryArtifacts(
  params: BuildTrajectoryArtifactsParams,
): Record<string, unknown> {
  return {
    capturedAt: new Date().toISOString(),
    finalStatus: params.status,
    aborted: params.aborted,
    externalAbort: params.externalAbort,
    timedOut: params.timedOut,
    idleTimedOut: params.idleTimedOut,
    timedOutDuringCompaction: params.timedOutDuringCompaction,
    promptError: params.promptError,
    promptErrorSource: params.promptErrorSource,
    usage: params.usage,
    promptCache: params.promptCache,
    compactionCount: params.compactionCount,
    assistantTexts: params.assistantTexts,
    finalPromptText: params.finalPromptText,
    itemLifecycle: params.itemLifecycle,
    toolMetas: params.toolMetas,
    didSendViaMessagingTool: params.didSendViaMessagingTool,
    successfulCronAdds: params.successfulCronAdds,
    messagingToolSentTexts: params.messagingToolSentTexts,
    messagingToolSentMediaUrls: params.messagingToolSentMediaUrls,
    messagingToolSentTargets: params.messagingToolSentTargets,
    lastToolError: params.lastToolError,
  };
}
