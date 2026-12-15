import { listAgentEntries } from "../../agents/agent-scope.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import { chooseAutoEffort } from "../../agents/effort-allocator.js";
import type { ThinkSource } from "../../agents/embedded-agent-runner/run/types.js";
import { resolveFastModeState } from "../../agents/fast-mode.js";
import { type ModelAliasIndex, resolveModelRefFromString } from "../../agents/model-selection.js";
import { resolveSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import type { SkillCommandSpec } from "../../agents/skills.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "../../shared/string-coerce.js";
import { shouldHandleTextCommands } from "../commands-text-routing.js";
import type { MsgContext, TemplateContext } from "../templating.js";
import {
  type ElevatedLevel,
  normalizeThinkLevel,
  type ReasoningLevel,
  type ThinkLevel,
  type VerboseLevel,
} from "../thinking.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { resolveBlockStreamingChunking } from "./block-streaming.js";
import { buildCommandContext } from "./commands-context.js";
import { type InlineDirectives, parseInlineDirectives } from "./directive-handling.parse.js";
import {
  reserveSkillCommandNames,
  resolveConfiguredDirectiveAliases,
} from "./get-reply-directive-aliases.js";
import { applyInlineDirectiveOverrides } from "./get-reply-directives-apply.js";
import { clearExecInlineDirectives, clearInlineDirectives } from "./get-reply-directives-utils.js";
import { type ReplyExecOverrides, resolveReplyExecOverrides } from "./get-reply-exec-overrides.js";
import { shouldUseReplyFastTestRuntime } from "./get-reply-fast-path.js";
import { defaultGroupActivation, resolveGroupRequireMention } from "./groups.js";
import { CURRENT_MESSAGE_MARKER, stripMentions, stripStructuralPrefixes } from "./mentions.js";
import { isAutoModelDirective } from "./model-directive-auto.js";
import {
  createFastTestModelSelectionState,
  createModelSelectionState,
  resolveContextTokens,
} from "./model-selection.js";
import { formatElevatedUnavailableMessage, resolveElevatedPermissions } from "./reply-elevated.js";
import { stripInlineStatus } from "./reply-inline.js";
import { resolveRuntimePolicySessionKey } from "./runtime-policy-session-key.js";
import type { TypingController } from "./typing.js";

type AgentDefaults = NonNullable<OpenClawConfig["agents"]>["defaults"];

/**
 * The efforts a provider ladder can name that the `ThinkLevel` union actually
 * carries (see src/auto-reply/thinking.shared.ts).
 *
 * `resolveProviderEffortLadder` transcribes VENDOR pages, so it can legitimately
 * produce a level this codebase has no think level for — OpenAI's GPT-5.6 ladder
 * starts at "none". Such a rung is SKIPPED, not coerced: the turn simply keeps the
 * effort it would otherwise have had. "off" and "adaptive" are excluded on purpose
 * even though they ARE ThinkLevels — no provider ladder emits them as a rung, and a
 * router that could silently turn thinking off is not a router the architect asked
 * for.
 */
const THALAMUS_THINK_LEVELS = new Set<string>(["minimal", "low", "medium", "high", "xhigh", "max"]);

function asThalamusThinkLevel(effort: string | undefined): ThinkLevel | undefined {
  return effort && THALAMUS_THINK_LEVELS.has(effort) ? (effort as ThinkLevel) : undefined;
}

/**
 * The sessions the true-Auto effort allocator may decide for: the PRIMARY interactive keys,
 * agent:<id>:main and agent:<id>:tinker:<tabId>. Subagent, cron and heartbeat keys keep their
 * configured or default level.
 */
const AUTO_EFFORT_SESSION_KEY = /^agent:[^:]+:(?:main|tinker)(?::|$)/;

/**
 * FORK 2026-10-09 (effort slider) — a thinking level a client pinned for THIS TURN ONLY.
 *
 * chat.send's `thinking` param used to ride the command body as a leading `/think <lvl>`, and
 * every path that applies an inline `/think` (persistInlineDirectives, the directive fast lane)
 * stores it in `sessionEntry.thinkingLevel` for good. The Tinker slider re-sends its pin on every
 * send while pinned, so nothing needed the stored copy; once the slider went back to Auto that
 * copy kept winning as a pin and Thalamus never set the effort again (bug-log.md, the EFFORT
 * axis). Carried here, the level reaches no persistence path: it pins the turn that carries it
 * and no other. chat.send is the only producer (gateway/server-methods/chat.ts).
 *
 * It lives beside its reader rather than on MsgContext; moving it there is a pure refactor.
 */
export type TurnThinkLevelContext = {
  TurnThinkLevel?: string;
};

let commandsRegistryPromise: Promise<typeof import("../commands-registry.runtime.js")> | null =
  null;
let skillCommandsPromise: Promise<typeof import("../skill-commands.runtime.js")> | null = null;

function loadCommandsRegistry() {
  commandsRegistryPromise ??= import("../commands-registry.runtime.js");
  return commandsRegistryPromise;
}

function loadSkillCommands() {
  skillCommandsPromise ??= import("../skill-commands.runtime.js");
  return skillCommandsPromise;
}

function canUseFastExplicitModelDirective(params: {
  directives: InlineDirectives;
  defaultProvider: string;
  aliasIndex: ModelAliasIndex;
}): boolean {
  const raw = normalizeOptionalString(params.directives.rawModelDirective);
  if (!raw || /^[0-9]+$/.test(raw)) {
    return false;
  }
  return Boolean(
    resolveModelRefFromString({
      raw,
      defaultProvider: params.defaultProvider,
      aliasIndex: params.aliasIndex,
    }),
  );
}

function resolveDirectiveCommandText(params: { ctx: MsgContext; sessionCtx: TemplateContext }) {
  const commandSource =
    params.sessionCtx.BodyForCommands ??
    params.sessionCtx.CommandBody ??
    params.sessionCtx.RawBody ??
    params.sessionCtx.Transcript ??
    params.sessionCtx.BodyStripped ??
    params.sessionCtx.Body ??
    params.ctx.BodyForCommands ??
    params.ctx.CommandBody ??
    params.ctx.RawBody ??
    "";
  const promptSource =
    params.sessionCtx.BodyForAgent ??
    params.sessionCtx.BodyStripped ??
    params.sessionCtx.Body ??
    "";
  return {
    commandSource,
    promptSource,
    commandText: commandSource || promptSource,
  };
}

export type ReplyDirectiveContinuation = {
  commandSource: string;
  command: ReturnType<typeof buildCommandContext>;
  allowTextCommands: boolean;
  skillCommands?: SkillCommandSpec[];
  directives: InlineDirectives;
  cleanedBody: string;
  messageProviderKey: string;
  elevatedEnabled: boolean;
  elevatedAllowed: boolean;
  elevatedFailures: Array<{ gate: string; key: string }>;
  defaultActivation: ReturnType<typeof defaultGroupActivation>;
  resolvedThinkLevel: ThinkLevel | undefined;
  /** FORK 2026-10-09 (effort slider): who chose resolvedThinkLevel (see ThinkSource). */
  thinkSource: ThinkSource;
  /**
   * FORK 2026-10-09: Thalamus's ultracode call for this turn. True only when thinkSource is
   * "thalamus": a human pin overrules the router's whole effort decision, ultracode included.
   */
  ultracode: boolean;
  resolvedFastMode: boolean;
  resolvedVerboseLevel: VerboseLevel | undefined;
  resolvedReasoningLevel: ReasoningLevel;
  resolvedElevatedLevel: ElevatedLevel;
  execOverrides?: ReplyExecOverrides;
  blockStreamingEnabled: boolean;
  blockReplyChunking?: {
    minChars: number;
    maxChars: number;
    breakPreference: "paragraph" | "newline" | "sentence";
    flushOnParagraph?: boolean;
  };
  resolvedBlockStreamingBreak: "text_end" | "message_end";
  provider: string;
  model: string;
  modelState: Awaited<ReturnType<typeof createModelSelectionState>>;
  contextTokens: number;
  inlineStatusRequested: boolean;
  directiveAck?: ReplyPayload;
  perMessageQueueMode?: InlineDirectives["queueMode"];
  perMessageQueueOptions?: {
    debounceMs?: number;
    cap?: number;
    dropPolicy?: InlineDirectives["dropPolicy"];
  };
};

export type ReplyDirectiveResult =
  | { kind: "reply"; reply: ReplyPayload | ReplyPayload[] | undefined }
  | { kind: "continue"; result: ReplyDirectiveContinuation };

export async function resolveReplyDirectives(params: {
  ctx: MsgContext & TurnThinkLevelContext;
  cfg: OpenClawConfig;
  agentId: string;
  agentDir: string;
  workspaceDir: string;
  agentCfg: AgentDefaults;
  sessionCtx: TemplateContext;
  sessionEntry: SessionEntry;
  sessionStore: Record<string, SessionEntry>;
  sessionKey: string;
  storePath?: string;
  sessionScope: Parameters<typeof applyInlineDirectiveOverrides>[0]["sessionScope"];
  groupResolution: Parameters<typeof resolveGroupRequireMention>[0]["groupResolution"];
  isGroup: boolean;
  triggerBodyNormalized: string;
  resetTriggered: boolean;
  commandAuthorized: boolean;
  defaultProvider: string;
  defaultModel: string;
  aliasIndex: ModelAliasIndex;
  provider: string;
  model: string;
  hasResolvedHeartbeatModelOverride: boolean;
  typing: TypingController;
  opts?: GetReplyOptions;
  skillFilter?: string[];
}): Promise<ReplyDirectiveResult> {
  const {
    ctx,
    cfg,
    agentId,
    agentCfg,
    agentDir,
    workspaceDir,
    sessionCtx,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    sessionScope,
    groupResolution,
    isGroup,
    triggerBodyNormalized,
    resetTriggered,
    commandAuthorized,
    defaultProvider,
    defaultModel,
    provider: initialProvider,
    model: initialModel,
    hasResolvedHeartbeatModelOverride,
    typing,
    opts,
    skillFilter,
  } = params;
  const agentEntry = listAgentEntries(cfg).find(
    (entry) => normalizeAgentId(entry.id) === normalizeAgentId(agentId),
  );
  const targetSessionEntry = sessionStore[sessionKey] ?? sessionEntry;
  let provider = initialProvider;
  let model = initialModel;

  // Prefer CommandBody/RawBody (clean message without structural context) for directive parsing.
  // Keep `Body`/`BodyStripped` as the best-available prompt text (may include context).
  const { commandText } = resolveDirectiveCommandText({
    ctx,
    sessionCtx,
  });
  const command = buildCommandContext({
    ctx,
    cfg,
    agentId,
    sessionKey,
    isGroup,
    triggerBodyNormalized,
    commandAuthorized,
  });
  const allowTextCommands = shouldHandleTextCommands({
    cfg,
    surface: command.surface,
    commandSource: ctx.CommandSource,
  });
  const commandTextHasSlash = commandText.includes("/");
  const hasConfiguredModelAliases =
    commandTextHasSlash &&
    Object.values(cfg.agents?.defaults?.models ?? {}).some((entry) =>
      Boolean(normalizeOptionalString(entry.alias)),
    );
  const reservedCommands = new Set<string>();
  if (hasConfiguredModelAliases) {
    const { listChatCommands } = await loadCommandsRegistry();
    for (const chatCommand of listChatCommands()) {
      for (const alias of chatCommand.textAliases) {
        reservedCommands.add(normalizeLowercaseStringOrEmpty(alias.replace(/^\//, "")));
      }
    }
  }

  const rawAliases = hasConfiguredModelAliases
    ? resolveConfiguredDirectiveAliases({
        cfg,
        commandTextHasSlash,
        reservedCommands,
      })
    : [];

  // Only load workspace skill commands when we actually need them to filter aliases.
  // This avoids scanning skills for messages that only use plain text with no slash syntax.
  const skillCommands =
    allowTextCommands && commandTextHasSlash && rawAliases.length > 0
      ? (await loadSkillCommands()).listSkillCommandsForWorkspace({
          workspaceDir,
          cfg,
          agentId,
          skillFilter,
        })
      : [];
  reserveSkillCommandNames({ reservedCommands, skillCommands });

  const configuredAliases = rawAliases.filter(
    (alias) => !reservedCommands.has(normalizeLowercaseStringOrEmpty(alias)),
  );
  const allowStatusDirective = allowTextCommands && command.isAuthorizedSender;
  let parsedDirectives = parseInlineDirectives(commandText, {
    modelAliases: configuredAliases,
    allowStatusDirective,
  });
  const hasInlineStatus =
    parsedDirectives.hasStatusDirective && parsedDirectives.cleaned.trim().length > 0;
  if (hasInlineStatus) {
    parsedDirectives = {
      ...parsedDirectives,
      hasStatusDirective: false,
    };
  }
  if (isGroup && ctx.WasMentioned !== true && parsedDirectives.hasElevatedDirective) {
    if (parsedDirectives.elevatedLevel !== "off") {
      parsedDirectives = {
        ...parsedDirectives,
        hasElevatedDirective: false,
        elevatedLevel: undefined,
        rawElevatedLevel: undefined,
      };
    }
  }
  if (isGroup && ctx.WasMentioned !== true && parsedDirectives.hasExecDirective) {
    if (parsedDirectives.execSecurity !== "deny") {
      parsedDirectives = clearExecInlineDirectives(parsedDirectives);
    }
  }
  const hasInlineDirective =
    parsedDirectives.hasThinkDirective ||
    parsedDirectives.hasVerboseDirective ||
    parsedDirectives.hasTraceDirective ||
    parsedDirectives.hasFastDirective ||
    parsedDirectives.hasReasoningDirective ||
    parsedDirectives.hasElevatedDirective ||
    parsedDirectives.hasExecDirective ||
    parsedDirectives.hasModelDirective ||
    parsedDirectives.hasQueueDirective;
  if (hasInlineDirective) {
    const stripped = stripStructuralPrefixes(parsedDirectives.cleaned);
    const noMentions = isGroup ? stripMentions(stripped, ctx, cfg, agentId) : stripped;
    // FORK 2026-06-18 (bible §5.84): only treat trailing message text as a reason to DROP
    // inline directives when the directive was NOT at the leading edge. The model slider
    // injects "/model <id> <prompt>" at the very START of the command body (and a user may
    // legitimately type "/think high <prompt>"); those must be honored, otherwise
    // persistInlineDirectives never records the per-turn model/effort and the run silently
    // falls back to the default brain + default thinking budget. (Since 2026-10-09 the effort
    // slider's level no longer rides the body: it arrives as ctx.TurnThinkLevel.) The
    // #3705 timestamp-injection guard only needs to strip directive-looking tokens that
    // appear AFTER real prose (mid-text), so gate the clear on the directive not leading.
    const directiveIsLeading = stripStructuralPrefixes(commandText).trimStart().startsWith("/");
    if (!directiveIsLeading && noMentions.trim().length > 0) {
      const directiveOnlyCheck = parseInlineDirectives(noMentions, {
        modelAliases: configuredAliases,
      });
      if (directiveOnlyCheck.cleaned.trim().length > 0) {
        const allowInlineStatus =
          parsedDirectives.hasStatusDirective && allowTextCommands && command.isAuthorizedSender;
        parsedDirectives = allowInlineStatus
          ? {
              ...clearInlineDirectives(parsedDirectives.cleaned),
              hasStatusDirective: true,
            }
          : clearInlineDirectives(parsedDirectives.cleaned);
      }
    }
  }
  // Use command.isAuthorizedSender (resolved authorization) instead of raw commandAuthorized
  // to ensure inline directives work when commands.allowFrom grants access (e.g., LINE).
  let directives = command.isAuthorizedSender
    ? parsedDirectives
    : {
        ...parsedDirectives,
        hasThinkDirective: false,
        hasVerboseDirective: false,
        hasFastDirective: false,
        hasReasoningDirective: false,
        hasStatusDirective: false,
        hasModelDirective: false,
        hasQueueDirective: false,
        queueReset: false,
      };
  const existingBody = sessionCtx.BodyStripped ?? sessionCtx.Body ?? "";
  let cleanedBody = (() => {
    if (!existingBody) {
      if (resetTriggered) {
        return "";
      }
      return parsedDirectives.cleaned;
    }
    if (!sessionCtx.CommandBody && !sessionCtx.RawBody) {
      return parseInlineDirectives(existingBody, {
        modelAliases: configuredAliases,
        allowStatusDirective,
      }).cleaned;
    }

    const markerIndex = existingBody.indexOf(CURRENT_MESSAGE_MARKER);
    if (markerIndex < 0) {
      return parseInlineDirectives(existingBody, {
        modelAliases: configuredAliases,
        allowStatusDirective,
      }).cleaned;
    }

    const head = existingBody.slice(0, markerIndex + CURRENT_MESSAGE_MARKER.length);
    const tail = existingBody.slice(markerIndex + CURRENT_MESSAGE_MARKER.length);
    const cleanedTail = parseInlineDirectives(tail, {
      modelAliases: configuredAliases,
      allowStatusDirective,
    }).cleaned;
    return `${head}${cleanedTail}`;
  })();

  if (allowStatusDirective) {
    cleanedBody = stripInlineStatus(cleanedBody).cleaned;
  }

  sessionCtx.BodyForAgent = cleanedBody;
  sessionCtx.Body = cleanedBody;
  sessionCtx.BodyStripped = cleanedBody;

  const messageProviderKey = normalizeOptionalString(sessionCtx.Provider)
    ? normalizeLowercaseStringOrEmpty(sessionCtx.Provider)
    : normalizeOptionalString(ctx.Provider)
      ? normalizeLowercaseStringOrEmpty(ctx.Provider)
      : "";
  const elevated = resolveElevatedPermissions({
    cfg,
    agentId,
    ctx,
    provider: messageProviderKey,
  });
  const elevatedEnabled = elevated.enabled;
  const elevatedAllowed = elevated.allowed;
  const elevatedFailures = elevated.failures;
  if (directives.hasElevatedDirective && (!elevatedEnabled || !elevatedAllowed)) {
    typing.cleanup();
    const runtimeSandboxed = resolveSandboxRuntimeStatus({
      cfg,
      sessionKey: resolveRuntimePolicySessionKey({ cfg, ctx, sessionKey: ctx.SessionKey }),
    }).sandboxed;
    return {
      kind: "reply",
      reply: {
        text: formatElevatedUnavailableMessage({
          runtimeSandboxed,
          failures: elevatedFailures,
          sessionKey: ctx.SessionKey,
        }),
      },
    };
  }

  const requireMention = await resolveGroupRequireMention({
    cfg,
    ctx: sessionCtx,
    groupResolution,
  });
  const defaultActivation = defaultGroupActivation(requireMention);
  // FORK 2026-10-09 (effort slider) — the levels a HUMAN chose, in precedence order: a `/think`
  // typed this turn, the level the client pinned for this turn (chat.send `thinking`, carried as
  // ctx.TurnThinkLevel, never persisted, and gated on the same authorization as a typed
  // `/think`), then a level stored on the session. Any of them hard-stops both Thalamus's effort
  // and the allocator, which are decided after the model selection below.
  const turnThinkLevel = command.isAuthorizedSender
    ? normalizeThinkLevel(ctx.TurnThinkLevel)
    : undefined;
  const storedThinkLevel = targetSessionEntry?.thinkingLevel
    ? (targetSessionEntry.thinkingLevel as ThinkLevel)
    : undefined;
  const pinnedThinkLevel = directives.thinkLevel ?? turnThinkLevel ?? storedThinkLevel;
  const resolvedFastMode =
    directives.fastMode ??
    resolveFastModeState({
      cfg,
      provider,
      model,
      agentId,
      sessionEntry: targetSessionEntry,
    }).enabled;

  const resolvedVerboseLevel =
    directives.verboseLevel ??
    (targetSessionEntry?.verboseLevel as VerboseLevel | undefined) ??
    (agentCfg?.verboseDefault as VerboseLevel | undefined);
  let resolvedReasoningLevel: ReasoningLevel =
    directives.reasoningLevel ??
    (targetSessionEntry?.reasoningLevel as ReasoningLevel | undefined) ??
    (agentEntry?.reasoningDefault as ReasoningLevel | undefined) ??
    "off";
  const resolvedElevatedLevel = elevatedAllowed
    ? (directives.elevatedLevel ??
      (targetSessionEntry?.elevatedLevel as ElevatedLevel | undefined) ??
      (agentCfg?.elevatedDefault as ElevatedLevel | undefined) ??
      "on")
    : "off";
  const resolvedBlockStreaming =
    opts?.disableBlockStreaming === true
      ? "off"
      : opts?.disableBlockStreaming === false
        ? "on"
        : agentCfg?.blockStreamingDefault === "on"
          ? "on"
          : "off";
  const resolvedBlockStreamingBreak: "text_end" | "message_end" =
    agentCfg?.blockStreamingBreak === "message_end" ? "message_end" : "text_end";
  const blockStreamingEnabled =
    resolvedBlockStreaming === "on" && opts?.disableBlockStreaming !== true;
  const blockReplyChunking = blockStreamingEnabled
    ? resolveBlockStreamingChunking(cfg, sessionCtx.Provider, sessionCtx.AccountId)
    : undefined;
  const useFastReplyRuntime = shouldUseReplyFastTestRuntime({
    cfg,
    isFastTestEnv: process.env.OPENCLAW_TEST_FAST === "1",
  });

  // FORK 2026-09-08 — `/model auto` is NOT a model: it is the picker's Auto riding the send (see
  // model-directive-auto.ts). It never resolves against the catalog, never persists as a pin, and
  // makes THIS state clear whatever pin the session stored — so the turn routes as Auto in the same
  // breath, instead of racing a fire-and-forget sessions.patch that took 82-147 s on 2026-09-08.
  const autoModelReset =
    directives.hasModelDirective && isAutoModelDirective(directives.rawModelDirective);

  const useFastModelSelection =
    useFastReplyRuntime &&
    !hasResolvedHeartbeatModelOverride &&
    !(agentCfg?.models && Object.keys(agentCfg.models).length > 0) &&
    !normalizeOptionalString(targetSessionEntry?.modelOverride) &&
    !normalizeOptionalString(targetSessionEntry?.providerOverride) &&
    (!directives.hasModelDirective ||
      autoModelReset ||
      canUseFastExplicitModelDirective({
        directives,
        defaultProvider,
        aliasIndex: params.aliasIndex,
      }));

  const modelState = useFastModelSelection
    ? createFastTestModelSelectionState({
        agentCfg,
        provider,
        model,
      })
    : await createModelSelectionState({
        cfg,
        agentId,
        agentCfg,
        sessionEntry: targetSessionEntry,
        sessionStore,
        sessionKey,
        parentSessionKey:
          targetSessionEntry?.parentSessionKey ?? ctx.ModelParentSessionKey ?? ctx.ParentSessionKey,
        storePath,
        defaultProvider,
        defaultModel,
        provider,
        model,
        hasModelDirective: directives.hasModelDirective && !autoModelReset,
        resetStoredModelOverride: autoModelReset,
        hasResolvedHeartbeatModelOverride,
        // THALAMUS classifies the task domain from the SAME text `chooseAutoEffort`
        // reads below (when it runs at all), so "what task is this?" cannot be
        // answered two different ways inside one turn.
        promptText: commandText,
        // The role policy shadow's row joins the turn's run on it (review B3, 2026-12-13).
        ...(opts?.runId ? { runId: opts.runId } : {}),
      });
  provider = modelState.provider;
  model = modelState.model;
  // THALAMUS EFFORT — the router picked a (model, EFFORT) RUNG, not a model.
  //
  // It chose e.g. Opus 5 @max because that POINT is on the intelligence/price
  // frontier at the dial's position; running the same model at some other effort is
  // a different, unpriced decision, and the disclosure the user sees would then name
  // a rung the turn did not run. So the rung's effort outranks `chooseAutoEffort` —
  // a prompt-shape heuristic that knows nothing about which model won — but NEVER a
  // human pin: an inline `!think`, a this-turn client pin or a persisted session level
  // hard-stops it, the same way an inline `!model` hard-stops the routing itself.
  const thalamusThinkLevel =
    pinnedThinkLevel === undefined
      ? asThalamusThinkLevel(modelState.thalamusRoute?.effort)
      : undefined;
  // FORK 2026-06-18 (bible §5.84 Drop 3): the true-Auto effort allocator for chat.send / webchat
  // turns; chooseAutoEffort was only wired into the CLI `agent` path (agent-command.ts), so
  // interactive Tinker turns parked at the default budget. FORK 2026-10-09: it runs only when no
  // human pinned a level AND Thalamus named no effort (routing off, skipped, no route, or an effort
  // no ThinkLevel carries). chooseAutoEffort RECORDS every level it returns in the effort ledger;
  // called eagerly, as it was until 2026-10-09, it logged a level for every turn that then ran
  // Thalamus's effort instead.
  const allocatorThinkLevel =
    pinnedThinkLevel === undefined &&
    thalamusThinkLevel === undefined &&
    AUTO_EFFORT_SESSION_KEY.test(sessionKey)
      ? chooseAutoEffort({ prompt: commandText, sessionKey })
      : undefined;
  const thinkSource: ThinkSource =
    pinnedThinkLevel !== undefined
      ? "pin"
      : thalamusThinkLevel !== undefined
        ? "thalamus"
        : allocatorThinkLevel !== undefined
          ? "allocator"
          : "default";
  // Ultracode is part of the router's effort call, so it stands or falls with it: a human pin or
  // a fall-through to the allocator turns it off.
  const ultracode = thinkSource === "thalamus" && modelState.thalamusRoute?.ultracode === true;
  const resolvedThinkLevelWithDefault =
    pinnedThinkLevel ??
    thalamusThinkLevel ??
    allocatorThinkLevel ??
    (await modelState.resolveDefaultThinkingLevel()) ??
    (agentCfg?.thinkingDefault as ThinkLevel | undefined);

  const agentReasoningDefault = agentEntry?.reasoningDefault as ReasoningLevel | undefined;
  const hasAgentReasoningDefault =
    agentReasoningDefault !== undefined && agentReasoningDefault !== null;

  // When neither directive nor session set reasoning, default to model capability
  // (e.g. OpenRouter with reasoning: true). When thinking is active, default to
  // "stream" so that native thinking blocks are broadcast to WebSocket clients
  // (Tinker UI) as separate thinking_delta events — "stream" mode only affects
  // the WebSocket path, not messaging block replies (WhatsApp/Telegram).
  // Skip auto-enabling "on" mode when thinking is active, or internal thinking
  // blocks can be emitted as visible "Reasoning:" messages in block replies.
  const reasoningExplicitlySet =
    directives.reasoningLevel !== undefined ||
    (targetSessionEntry?.reasoningLevel !== undefined &&
      targetSessionEntry?.reasoningLevel !== null) ||
    hasAgentReasoningDefault;
  const thinkingActive = resolvedThinkLevelWithDefault !== "off";
  if (!reasoningExplicitlySet && resolvedReasoningLevel === "off") {
    if (thinkingActive) {
      // FORK: stream thinking blocks to WebSocket clients when extended thinking is on
      resolvedReasoningLevel = "stream";
    } else if (hasAgentReasoningDefault) {
      resolvedReasoningLevel = agentReasoningDefault;
    } else {
      resolvedReasoningLevel = await modelState.resolveDefaultReasoningLevel();
    }
  }

  let contextTokens = useFastReplyRuntime
    ? (agentCfg?.contextTokens ?? DEFAULT_CONTEXT_TOKENS)
    : resolveContextTokens({
        cfg,
        agentCfg,
        provider,
        model,
      });

  const initialModelLabel = `${provider}/${model}`;
  const formatModelSwitchEvent = (label: string, alias?: string) =>
    alias ? `Model switched to ${alias} (${label}).` : `Model switched to ${label}.`;
  const isModelListAlias =
    directives.hasModelDirective &&
    ["status", "list"].includes(
      normalizeLowercaseStringOrEmpty(normalizeOptionalString(directives.rawModelDirective)),
    );
  // `/model auto` is consumed by createModelSelectionState above (resetStoredModelOverride) and
  // must not reach the resolver as a model id — there is no model called "auto" to switch to.
  const effectiveModelDirective =
    isModelListAlias || autoModelReset ? undefined : directives.rawModelDirective;

  const inlineStatusRequested = hasInlineStatus && allowTextCommands && command.isAuthorizedSender;

  const applyResult = await applyInlineDirectiveOverrides({
    ctx,
    cfg,
    agentId,
    agentDir,
    agentCfg,
    agentEntry,
    sessionEntry: targetSessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    sessionScope,
    isGroup,
    allowTextCommands,
    command,
    directives,
    messageProviderKey,
    elevatedEnabled,
    elevatedAllowed,
    elevatedFailures,
    defaultProvider,
    defaultModel,
    aliasIndex: params.aliasIndex,
    provider,
    model,
    modelState,
    initialModelLabel,
    formatModelSwitchEvent,
    resolvedElevatedLevel,
    defaultActivation: () => defaultActivation,
    contextTokens,
    effectiveModelDirective,
    typing,
  });
  if (applyResult.kind === "reply") {
    return { kind: "reply", reply: applyResult.reply };
  }
  directives = applyResult.directives;
  provider = applyResult.provider;
  model = applyResult.model;
  contextTokens = applyResult.contextTokens;
  const { directiveAck, perMessageQueueMode, perMessageQueueOptions } = applyResult;
  const execOverrides = resolveReplyExecOverrides({
    directives,
    sessionEntry: targetSessionEntry,
    agentExecDefaults: agentEntry?.tools?.exec,
  });

  return {
    kind: "continue",
    result: {
      commandSource: commandText,
      command,
      allowTextCommands,
      skillCommands,
      directives,
      cleanedBody,
      messageProviderKey,
      elevatedEnabled,
      elevatedAllowed,
      elevatedFailures,
      defaultActivation,
      resolvedThinkLevel: resolvedThinkLevelWithDefault,
      thinkSource,
      ultracode,
      resolvedFastMode,
      resolvedVerboseLevel,
      resolvedReasoningLevel,
      resolvedElevatedLevel,
      execOverrides,
      blockStreamingEnabled,
      blockReplyChunking,
      resolvedBlockStreamingBreak,
      provider,
      model,
      modelState,
      contextTokens,
      inlineStatusRequested,
      directiveAck,
      perMessageQueueMode,
      perMessageQueueOptions,
    },
  };
}
