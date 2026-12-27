import { resolveChunkMode, resolveTextChunkLimit } from "../../auto-reply/chunk.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { loadChannelOutboundAdapter } from "../../channels/plugins/outbound/load.js";
import type {
  ChannelOutboundAdapter,
  ChannelOutboundContext,
  ChannelOutboundPayloadContext,
  ChannelOutboundTargetRef,
} from "../../channels/plugins/types.adapters.js";
import { resolveMirroredTranscriptText } from "../../config/sessions/transcript-mirror.js";
import type { ReplyToMode } from "../../config/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { renderErrorEnvelopes } from "../../fork/turn-outcome.js";
import { fireAndForgetHook } from "../../hooks/fire-and-forget.js";
import { createInternalHookEvent, triggerInternalHook } from "../../hooks/internal-hooks.js";
import {
  buildCanonicalSentMessageHookContext,
  toInternalMessageSentContext,
  toPluginMessageContext,
  toPluginMessageSentEvent,
} from "../../hooks/message-hook-mappers.js";
import {
  hasReplyPayloadContent,
  normalizeMessagePresentation,
  renderMessagePresentationFallbackText,
  type ReplyPayloadDeliveryPin,
} from "../../interactive/payload.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { OutboundMediaAccess } from "../../media/load-options.js";
import { resolveAgentScopedOutboundMediaAccess } from "../../media/read-capability.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { diagnosticErrorCategory } from "../diagnostic-error-metadata.js";
import { emitDiagnosticEvent, type DiagnosticMessageDeliveryKind } from "../diagnostic-events.js";
import { formatErrorMessage } from "../errors.js";
import { throwIfAborted } from "./abort.js";
import type { OutboundDeliveryResult } from "./deliver-types.js";
import {
  ackDelivery,
  enqueueDelivery,
  failDelivery,
  markDeliveryPartsSent,
  withActiveDeliveryClaim,
} from "./delivery-queue.js";
import type { OutboundDeliveryFormattingOptions } from "./formatting.js";
import type { OutboundIdentity } from "./identity.js";
import {
  planOutboundMediaMessageUnits,
  planOutboundTextMessageUnits,
  type OutboundMessageSendOverrides,
} from "./message-plan.js";
import type { DeliveryMirror } from "./mirror.js";
import {
  createOutboundPayloadPlan,
  projectOutboundPayloadPlanForDelivery,
  summarizeOutboundPayloadForTransport,
  type NormalizedOutboundPayload,
  type OutboundPayloadPlan,
} from "./payloads.js";
import { createReplyToDeliveryPolicy } from "./reply-policy.js";
import { resolveOutboundSendDep, type OutboundSendDeps } from "./send-deps.js";
import type { OutboundSessionContext } from "./session-context.js";
import type { OutboundChannel } from "./targets.js";

export type { OutboundDeliveryResult } from "./deliver-types.js";
export type { NormalizedOutboundPayload } from "./payloads.js";
export { normalizeOutboundPayloads } from "./payloads.js";
export { resolveOutboundSendDep, type OutboundSendDeps } from "./send-deps.js";

const log = createSubsystemLogger("outbound/deliver");
let transcriptRuntimePromise:
  | Promise<typeof import("../../config/sessions/transcript.runtime.js")>
  | undefined;

async function loadTranscriptRuntime() {
  transcriptRuntimePromise ??= import("../../config/sessions/transcript.runtime.js");
  return await transcriptRuntimePromise;
}

let channelBootstrapRuntimePromise:
  | Promise<typeof import("./channel-bootstrap.runtime.js")>
  | undefined;

async function loadChannelBootstrapRuntime() {
  channelBootstrapRuntimePromise ??= import("./channel-bootstrap.runtime.js");
  return await channelBootstrapRuntimePromise;
}

type ChannelHandler = {
  chunker: ChannelOutboundAdapter["chunker"] | null;
  chunkerMode?: "text" | "markdown";
  textChunkLimit?: number;
  supportsMedia: boolean;
  sanitizeText?: (payload: ReplyPayload) => string;
  normalizePayload?: (payload: ReplyPayload) => ReplyPayload | null;
  renderPresentation?: (payload: ReplyPayload) => Promise<ReplyPayload | null>;
  pinDeliveredMessage?: (params: {
    target: ChannelOutboundTargetRef;
    messageId: string;
    pin: ReplyPayloadDeliveryPin;
  }) => Promise<void>;
  afterDeliverPayload?: (params: {
    target: ChannelOutboundTargetRef;
    payload: ReplyPayload;
    results: readonly OutboundDeliveryResult[];
  }) => Promise<void>;
  buildTargetRef: (overrides?: { threadId?: string | number | null }) => ChannelOutboundTargetRef;
  shouldSkipPlainTextSanitization?: (payload: ReplyPayload) => boolean;
  resolveEffectiveTextChunkLimit?: (fallbackLimit?: number) => number | undefined;
  sendPayload?: (
    payload: ReplyPayload,
    overrides?: OutboundMessageSendOverrides,
  ) => Promise<OutboundDeliveryResult>;
  sendFormattedText?: (
    text: string,
    overrides?: OutboundMessageSendOverrides,
  ) => Promise<OutboundDeliveryResult[]>;
  sendFormattedMedia?: (
    caption: string,
    mediaUrl: string,
    overrides?: OutboundMessageSendOverrides,
  ) => Promise<OutboundDeliveryResult>;
  sendText: (
    text: string,
    overrides?: OutboundMessageSendOverrides,
  ) => Promise<OutboundDeliveryResult>;
  sendMedia: (
    caption: string,
    mediaUrl: string,
    overrides?: OutboundMessageSendOverrides,
  ) => Promise<OutboundDeliveryResult>;
};

type ChannelHandlerParams = {
  cfg: OpenClawConfig;
  channel: Exclude<OutboundChannel, "none">;
  to: string;
  accountId?: string;
  replyToId?: string | null;
  replyToMode?: ReplyToMode;
  formatting?: OutboundDeliveryFormattingOptions;
  threadId?: string | number | null;
  identity?: OutboundIdentity;
  deps?: OutboundSendDeps;
  gifPlayback?: boolean;
  forceDocument?: boolean;
  silent?: boolean;
  mediaAccess?: OutboundMediaAccess;
  gatewayClientScopes?: readonly string[];
};

// Channel docking: outbound delivery delegates to plugin.outbound adapters.
async function resolveChannelOutboundDirectiveOptions(params: {
  cfg: OpenClawConfig;
  channel: Exclude<OutboundChannel, "none">;
}): Promise<{ extractMarkdownImages?: boolean }> {
  let outbound = await loadChannelOutboundAdapter(params.channel);
  if (!outbound) {
    const { bootstrapOutboundChannelPlugin } = await loadChannelBootstrapRuntime();
    bootstrapOutboundChannelPlugin({
      channel: params.channel,
      cfg: params.cfg,
    });
    outbound = await loadChannelOutboundAdapter(params.channel);
  }
  return {
    extractMarkdownImages: outbound?.extractMarkdownImages === true ? true : undefined,
  };
}

async function createChannelHandler(params: ChannelHandlerParams): Promise<ChannelHandler> {
  let outbound = await loadChannelOutboundAdapter(params.channel);
  if (!outbound) {
    const { bootstrapOutboundChannelPlugin } = await loadChannelBootstrapRuntime();
    bootstrapOutboundChannelPlugin({
      channel: params.channel,
      cfg: params.cfg,
    });
    outbound = await loadChannelOutboundAdapter(params.channel);
  }
  const handler = createPluginHandler({ ...params, outbound });
  if (!handler) {
    throw new Error(`Outbound not configured for channel: ${params.channel}`);
  }
  return handler;
}

function createPluginHandler(
  params: ChannelHandlerParams & { outbound?: ChannelOutboundAdapter },
): ChannelHandler | null {
  const outbound = params.outbound;
  if (!outbound?.sendText) {
    return null;
  }
  const baseCtx = createChannelOutboundContextBase(params);
  const sendText = outbound.sendText;
  const sendMedia = outbound.sendMedia;
  const chunker = outbound.chunker ?? null;
  const chunkerMode = outbound.chunkerMode;
  const resolveCtx = (overrides?: {
    replyToId?: string | null;
    replyToIdSource?: "explicit" | "implicit";
    threadId?: string | number | null;
    audioAsVoice?: boolean;
  }): Omit<ChannelOutboundContext, "text" | "mediaUrl"> => ({
    ...baseCtx,
    replyToId: overrides && "replyToId" in overrides ? overrides.replyToId : baseCtx.replyToId,
    replyToIdSource:
      overrides && "replyToIdSource" in overrides
        ? overrides.replyToIdSource
        : baseCtx.replyToIdSource,
    threadId: overrides && "threadId" in overrides ? overrides.threadId : baseCtx.threadId,
    audioAsVoice: overrides?.audioAsVoice,
  });
  const buildTargetRef = (overrides?: {
    threadId?: string | number | null;
  }): ChannelOutboundTargetRef => ({
    channel: params.channel,
    to: params.to,
    accountId: params.accountId ?? undefined,
    threadId: overrides?.threadId ?? baseCtx.threadId,
  });
  return {
    chunker,
    chunkerMode,
    textChunkLimit: outbound.textChunkLimit,
    supportsMedia: Boolean(sendMedia),
    sanitizeText: outbound.sanitizeText
      ? (payload) => outbound.sanitizeText!({ text: payload.text ?? "", payload })
      : undefined,
    normalizePayload: outbound.normalizePayload
      ? (payload) => outbound.normalizePayload!({ payload })
      : undefined,
    renderPresentation: outbound.renderPresentation
      ? async (payload) => {
          const presentation = normalizeMessagePresentation(payload.presentation);
          if (!presentation) {
            return payload;
          }
          const ctx: ChannelOutboundPayloadContext = {
            ...resolveCtx({
              replyToId: payload.replyToId ?? baseCtx.replyToId,
              threadId: baseCtx.threadId,
              audioAsVoice: payload.audioAsVoice,
            }),
            text: payload.text ?? "",
            mediaUrl: payload.mediaUrl,
            payload,
          };
          return await outbound.renderPresentation!({ payload, presentation, ctx });
        }
      : undefined,
    pinDeliveredMessage: outbound.pinDeliveredMessage
      ? async ({ target, messageId, pin }) =>
          outbound.pinDeliveredMessage!({
            cfg: params.cfg,
            target,
            messageId,
            pin,
          })
      : undefined,
    afterDeliverPayload: outbound.afterDeliverPayload
      ? async ({ target, payload, results }) =>
          outbound.afterDeliverPayload!({
            cfg: params.cfg,
            target,
            payload,
            results,
          })
      : undefined,
    shouldSkipPlainTextSanitization: outbound.shouldSkipPlainTextSanitization
      ? (payload) => outbound.shouldSkipPlainTextSanitization!({ payload })
      : undefined,
    resolveEffectiveTextChunkLimit: outbound.resolveEffectiveTextChunkLimit
      ? (fallbackLimit) =>
          outbound.resolveEffectiveTextChunkLimit!({
            cfg: params.cfg,
            accountId: params.accountId ?? undefined,
            fallbackLimit,
          })
      : undefined,
    sendPayload: outbound.sendPayload
      ? async (payload, overrides) =>
          outbound.sendPayload!({
            ...resolveCtx(overrides),
            text: payload.text ?? "",
            mediaUrl: payload.mediaUrl,
            payload,
          })
      : undefined,
    sendFormattedText: outbound.sendFormattedText
      ? async (text, overrides) =>
          outbound.sendFormattedText!({
            ...resolveCtx(overrides),
            text,
          })
      : undefined,
    sendFormattedMedia: outbound.sendFormattedMedia
      ? async (caption, mediaUrl, overrides) =>
          outbound.sendFormattedMedia!({
            ...resolveCtx(overrides),
            text: caption,
            mediaUrl,
          })
      : undefined,
    sendText: async (text, overrides) =>
      sendText({
        ...resolveCtx(overrides),
        text,
      }),
    buildTargetRef,
    sendMedia: async (caption, mediaUrl, overrides) => {
      if (sendMedia) {
        return sendMedia({
          ...resolveCtx(overrides),
          text: caption,
          mediaUrl,
        });
      }
      return sendText({
        ...resolveCtx(overrides),
        text: caption,
      });
    },
  };
}

function createChannelOutboundContextBase(
  params: ChannelHandlerParams,
): Omit<ChannelOutboundContext, "text" | "mediaUrl"> {
  return {
    cfg: params.cfg,
    to: params.to,
    accountId: params.accountId,
    replyToId: params.replyToId,
    replyToMode: params.replyToMode,
    formatting: params.formatting,
    threadId: params.threadId,
    identity: params.identity,
    gifPlayback: params.gifPlayback,
    forceDocument: params.forceDocument,
    deps: params.deps,
    silent: params.silent,
    mediaAccess: params.mediaAccess,
    mediaLocalRoots: params.mediaAccess?.localRoots,
    mediaReadFile: params.mediaAccess?.readFile,
    gatewayClientScopes: params.gatewayClientScopes,
  };
}

const isAbortError = (err: unknown): boolean => err instanceof Error && err.name === "AbortError";

type DeliverOutboundPayloadsCoreParams = {
  cfg: OpenClawConfig;
  channel: Exclude<OutboundChannel, "none">;
  to: string;
  accountId?: string;
  payloads: ReplyPayload[];
  replyToId?: string | null;
  replyToMode?: ReplyToMode;
  formatting?: OutboundDeliveryFormattingOptions;
  threadId?: string | number | null;
  identity?: OutboundIdentity;
  deps?: OutboundSendDeps;
  mediaAccess?: OutboundMediaAccess;
  gifPlayback?: boolean;
  forceDocument?: boolean;
  abortSignal?: AbortSignal;
  bestEffort?: boolean;
  onError?: (err: unknown, payload: NormalizedOutboundPayload) => void;
  onPayload?: (payload: NormalizedOutboundPayload) => void;
  /** Session/agent context used for hooks and media local-root scoping. */
  session?: OutboundSessionContext;
  mirror?: DeliveryMirror;
  silent?: boolean;
  gatewayClientScopes?: readonly string[];
  /**
   * @internal Indices of parts (in send order) a previous attempt already delivered; they are skipped.
   * Crash-recovery passes the queue entry's `sentParts` (bug deliver-partial-resend, 2026-12-23).
   */
  skipParts?: readonly number[];
  /** @internal Called after the channel confirms one part, before the next part is sent. */
  onPartSent?: (partIndex: number, partCount: number) => Promise<void>;
};

function collectPayloadMediaSources(plan: readonly OutboundPayloadPlan[]): string[] {
  return plan.flatMap((entry) => entry.parts.mediaUrls);
}

export type DeliverOutboundPayloadsParams = DeliverOutboundPayloadsCoreParams & {
  /** @internal Skip write-ahead queue (used by crash-recovery to avoid re-enqueueing). */
  skipQueue?: boolean;
  /**
   * @internal Called once every channel send is confirmed, before pins, hooks and the transcript copy.
   * Crash-recovery passes it to remove its own queue entry, since it sends with skipQueue.
   */
  onSendsConfirmed?: () => Promise<void>;
};

type MessageSentEvent = {
  success: boolean;
  content: string;
  error?: string;
  messageId?: string;
};

function sessionKeyForDeliveryDiagnostics(params: {
  mirror?: DeliveryMirror;
  session?: OutboundSessionContext;
}): string | undefined {
  return params.mirror?.sessionKey ?? params.session?.key ?? params.session?.policyKey;
}

function deliveryKindForPayload(
  payload: ReplyPayload,
  payloadSummary: NormalizedOutboundPayload,
): DiagnosticMessageDeliveryKind {
  if (payloadSummary.mediaUrls.length > 0 || payload.mediaUrl || payload.mediaUrls?.length) {
    return "media";
  }
  if (payload.presentation || payload.interactive || payload.channelData || payload.audioAsVoice) {
    return "other";
  }
  return "text";
}

function emitMessageDeliveryStarted(params: {
  channel: Exclude<OutboundChannel, "none">;
  deliveryKind: DiagnosticMessageDeliveryKind;
  sessionKey?: string;
}): void {
  emitDiagnosticEvent({
    type: "message.delivery.started",
    channel: params.channel,
    deliveryKind: params.deliveryKind,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
  });
}

function emitMessageDeliveryCompleted(params: {
  channel: Exclude<OutboundChannel, "none">;
  deliveryKind: DiagnosticMessageDeliveryKind;
  durationMs: number;
  resultCount: number;
  sessionKey?: string;
}): void {
  emitDiagnosticEvent({
    type: "message.delivery.completed",
    channel: params.channel,
    deliveryKind: params.deliveryKind,
    durationMs: params.durationMs,
    resultCount: params.resultCount,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
  });
}

function emitMessageDeliveryError(params: {
  channel: Exclude<OutboundChannel, "none">;
  deliveryKind: DiagnosticMessageDeliveryKind;
  durationMs: number;
  error: unknown;
  sessionKey?: string;
}): void {
  emitDiagnosticEvent({
    type: "message.delivery.error",
    channel: params.channel,
    deliveryKind: params.deliveryKind,
    durationMs: params.durationMs,
    errorCategory: diagnosticErrorCategory(params.error),
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
  });
}

function normalizeEmptyPayloadForDelivery(payload: ReplyPayload): ReplyPayload | null {
  const text = typeof payload.text === "string" ? payload.text : "";
  if (!text.trim()) {
    if (!hasReplyPayloadContent({ ...payload, text })) {
      return null;
    }
    if (text) {
      return {
        ...payload,
        text: "",
      };
    }
  }
  return payload;
}

function normalizePayloadsForChannelDelivery(
  plan: readonly OutboundPayloadPlan[],
  handler: ChannelHandler,
): ReplyPayload[] {
  const normalizedPayloads: ReplyPayload[] = [];
  for (const payload of projectOutboundPayloadPlanForDelivery(plan)) {
    let sanitizedPayload = payload;
    if (handler.sanitizeText && sanitizedPayload.text) {
      if (!handler.shouldSkipPlainTextSanitization?.(sanitizedPayload)) {
        sanitizedPayload = {
          ...sanitizedPayload,
          text: handler.sanitizeText(sanitizedPayload),
        };
      }
    }
    const normalizedPayload = handler.normalizePayload
      ? handler.normalizePayload(sanitizedPayload)
      : sanitizedPayload;
    const normalized = normalizedPayload
      ? normalizeEmptyPayloadForDelivery(normalizedPayload)
      : null;
    if (normalized) {
      normalizedPayloads.push(normalized);
    }
  }
  return normalizedPayloads;
}

function buildPayloadSummary(payload: ReplyPayload): NormalizedOutboundPayload {
  return summarizeOutboundPayloadForTransport(payload);
}

function normalizeDeliveryPin(payload: ReplyPayload): ReplyPayloadDeliveryPin | undefined {
  const pin = payload.delivery?.pin;
  if (pin === true) {
    return { enabled: true };
  }
  if (!pin || typeof pin !== "object" || Array.isArray(pin)) {
    return undefined;
  }
  if (!pin.enabled) {
    return undefined;
  }
  const normalized: ReplyPayloadDeliveryPin = { enabled: true };
  if (pin.notify === true) {
    normalized.notify = true;
  }
  if (pin.required === true) {
    normalized.required = true;
  }
  return normalized;
}

async function maybePinDeliveredMessage(params: {
  handler: ChannelHandler;
  payload: ReplyPayload;
  target: ChannelOutboundTargetRef;
  messageId?: string;
}): Promise<void> {
  const pin = normalizeDeliveryPin(params.payload);
  if (!pin) {
    return;
  }
  if (!params.messageId) {
    if (pin.required) {
      throw new Error("Delivery pin requested, but no delivered message id was returned.");
    }
    log.warn("Delivery pin requested, but no delivered message id was returned.", {
      channel: params.target.channel,
      to: params.target.to,
    });
    return;
  }
  if (!params.handler.pinDeliveredMessage) {
    if (pin.required) {
      throw new Error(`Delivery pin is not supported by channel: ${params.target.channel}`);
    }
    log.warn("Delivery pin requested, but channel does not support pinning delivered messages.", {
      channel: params.target.channel,
      to: params.target.to,
    });
    return;
  }
  try {
    await params.handler.pinDeliveredMessage({
      target: params.target,
      messageId: params.messageId,
      pin,
    });
  } catch (err) {
    if (pin.required) {
      throw err;
    }
    log.warn("Delivery pin requested, but channel failed to pin delivered message.", {
      channel: params.target.channel,
      to: params.target.to,
      messageId: params.messageId,
      error: formatErrorMessage(err),
    });
  }
}

async function maybeNotifyAfterDeliveredPayload(params: {
  handler: ChannelHandler;
  payload: ReplyPayload;
  target: ChannelOutboundTargetRef;
  results: readonly OutboundDeliveryResult[];
}): Promise<void> {
  if (!params.handler.afterDeliverPayload || params.results.length === 0) {
    return;
  }
  try {
    await params.handler.afterDeliverPayload({
      target: params.target,
      payload: params.payload,
      results: params.results,
    });
  } catch (err) {
    log.warn("Plugin outbound adapter after-delivery hook failed.", {
      channel: params.target.channel,
      to: params.target.to,
      error: formatErrorMessage(err),
    });
  }
}

async function renderPresentationForDelivery(
  handler: ChannelHandler,
  payload: ReplyPayload,
): Promise<ReplyPayload> {
  const presentation = normalizeMessagePresentation(payload.presentation);
  if (!presentation) {
    return payload;
  }
  const rendered = handler.renderPresentation ? await handler.renderPresentation(payload) : null;
  if (rendered) {
    const { presentation: _presentation, ...withoutPresentation } = rendered;
    return withoutPresentation;
  }
  const { presentation: _presentation, ...withoutPresentation } = payload;
  return {
    ...withoutPresentation,
    text: renderMessagePresentationFallbackText({
      text: payload.text,
      presentation,
    }),
  };
}

function createMessageSentEmitter(params: {
  hookRunner: ReturnType<typeof getGlobalHookRunner>;
  channel: Exclude<OutboundChannel, "none">;
  to: string;
  accountId?: string;
  sessionKeyForInternalHooks?: string;
  mirrorIsGroup?: boolean;
  mirrorGroupId?: string;
}): { emitMessageSent: (event: MessageSentEvent) => void; hasMessageSentHooks: boolean } {
  const hasMessageSentHooks = params.hookRunner?.hasHooks("message_sent") ?? false;
  const canEmitInternalHook = Boolean(params.sessionKeyForInternalHooks);
  const emitMessageSent = (event: MessageSentEvent) => {
    if (!hasMessageSentHooks && !canEmitInternalHook) {
      return;
    }
    const canonical = buildCanonicalSentMessageHookContext({
      to: params.to,
      content: event.content,
      success: event.success,
      error: event.error,
      channelId: params.channel,
      accountId: params.accountId ?? undefined,
      conversationId: params.to,
      messageId: event.messageId,
      isGroup: params.mirrorIsGroup,
      groupId: params.mirrorGroupId,
    });
    if (hasMessageSentHooks) {
      fireAndForgetHook(
        params.hookRunner!.runMessageSent(
          toPluginMessageSentEvent(canonical),
          toPluginMessageContext(canonical),
        ),
        "deliverOutboundPayloads: message_sent plugin hook failed",
        (message) => {
          log.warn(message);
        },
      );
    }
    if (!canEmitInternalHook) {
      return;
    }
    fireAndForgetHook(
      triggerInternalHook(
        createInternalHookEvent(
          "message",
          "sent",
          params.sessionKeyForInternalHooks!,
          toInternalMessageSentContext(canonical),
        ),
      ),
      "deliverOutboundPayloads: message:sent internal hook failed",
      (message) => {
        log.warn(message);
      },
    );
  };
  return { emitMessageSent, hasMessageSentHooks };
}

async function applyMessageSendingHook(params: {
  hookRunner: ReturnType<typeof getGlobalHookRunner>;
  enabled: boolean;
  payload: ReplyPayload;
  payloadSummary: NormalizedOutboundPayload;
  to: string;
  channel: Exclude<OutboundChannel, "none">;
  accountId?: string;
  replyToId?: string | null;
  threadId?: string | number | null;
}): Promise<{
  cancelled: boolean;
  payload: ReplyPayload;
  payloadSummary: NormalizedOutboundPayload;
}> {
  if (!params.enabled) {
    return {
      cancelled: false,
      payload: params.payload,
      payloadSummary: params.payloadSummary,
    };
  }
  try {
    const sendingResult = await params.hookRunner!.runMessageSending(
      {
        to: params.to,
        content: params.payloadSummary.hookContent ?? params.payloadSummary.text,
        replyToId: params.replyToId ?? undefined,
        threadId: params.threadId ?? undefined,
        metadata: {
          channel: params.channel,
          accountId: params.accountId,
          mediaUrls: params.payloadSummary.mediaUrls,
        },
      },
      {
        channelId: params.channel,
        accountId: params.accountId ?? undefined,
        conversationId: params.to,
      },
    );
    if (sendingResult?.cancel) {
      return {
        cancelled: true,
        payload: params.payload,
        payloadSummary: params.payloadSummary,
      };
    }
    if (sendingResult?.content == null) {
      return {
        cancelled: false,
        payload: params.payload,
        payloadSummary: params.payloadSummary,
      };
    }
    if (params.payloadSummary.hookContent && !params.payloadSummary.text) {
      const spokenText = sendingResult.content;
      return {
        cancelled: false,
        payload: {
          ...params.payload,
          spokenText,
        },
        payloadSummary: {
          ...params.payloadSummary,
          hookContent: spokenText,
        },
      };
    }
    const payload = {
      ...params.payload,
      text: sendingResult.content,
    };
    return {
      cancelled: false,
      payload,
      payloadSummary: {
        ...params.payloadSummary,
        text: sendingResult.content,
      },
    };
  } catch {
    // Don't block delivery on hook failure.
    return {
      cancelled: false,
      payload: params.payload,
      payloadSummary: params.payloadSummary,
    };
  }
}

export async function deliverOutboundPayloads(
  params: DeliverOutboundPayloadsParams,
): Promise<OutboundDeliveryResult[]> {
  const { channel, to, payloads } = params;

  // Write-ahead delivery queue: persist before sending, remove after success.
  const queueId = params.skipQueue
    ? null
    : await enqueueDelivery({
        channel,
        to,
        accountId: params.accountId,
        payloads,
        threadId: params.threadId,
        replyToId: params.replyToId,
        replyToMode: params.replyToMode,
        formatting: params.formatting,
        bestEffort: params.bestEffort,
        gifPlayback: params.gifPlayback,
        forceDocument: params.forceDocument,
        silent: params.silent,
        mirror: params.mirror,
        session: params.session,
        gatewayClientScopes: params.gatewayClientScopes,
      }).catch(() => null); // Best-effort — don't block delivery if queue write fails.

  if (!queueId) {
    return await deliverOutboundPayloadsWithQueueCleanup(params, null);
  }

  // Hold the same in-process claim used by recovery/drain while the live send
  // owns this queue entry.
  const claimResult = await withActiveDeliveryClaim(queueId, () =>
    deliverOutboundPayloadsWithQueueCleanup(params, queueId),
  );
  if (claimResult.status === "claimed-by-other-owner") {
    return [];
  }
  return claimResult.value;
}

async function deliverOutboundPayloadsWithQueueCleanup(
  params: DeliverOutboundPayloadsParams,
  queueId: string | null,
): Promise<OutboundDeliveryResult[]> {
  // Wrap onError to detect partial failures under bestEffort mode.
  // When bestEffort is true, per-payload errors are caught and passed to onError
  // without throwing — so the outer try/catch never fires. We track whether any
  // payload failed so we can call failDelivery instead of ackDelivery.
  let hadPartialFailure = false;
  // What this attempt could not send, filled together with hadPartialFailure: an entry of which nothing at all went out
  // names the first of these errors (failureReason below).
  const failures: unknown[] = [];
  // Parts the channel confirmed in this attempt. Every part but the last is written to the entry at
  // once (a crash mid-batch must not resend it); the last is followed by the ack, or by the failure
  // record below, which writes the whole list first (bug deliver-partial-resend, 2026-12-23).
  const sentParts: number[] = [];
  const recordSentParts = async (parts: readonly number[] = sentParts) => {
    if (queueId && parts.length > 0) {
      await markDeliveryPartsSent(queueId, parts).catch((err) => {
        log.warn("deliverOutboundPayloads: could not record the sent parts of a queue entry", {
          queueId,
          error: formatErrorMessage(err),
        });
      });
    }
  };
  const onPartSent = queueId
    ? async (partIndex: number, partCount: number) => {
        sentParts.push(partIndex);
        if (partIndex < partCount - 1) {
          await recordSentParts([partIndex]);
        }
      }
    : params.onPartSent;
  const wrappedParams = {
    ...params,
    onPartSent,
    onError: (err: unknown, payload: NormalizedOutboundPayload) => {
      // A best-effort batch can have no caller callback, including on recovery.
      if (!settled) {
        hadPartialFailure = true;
        failures.push(err);
      }
      params.onError?.(err, payload);
    },
  };
  // FORK 2026-12-22 (bug-log `phone-answer-lost-at-restart`): when nothing at all was sent, the entry says why. A channel that
  // connects later looks for its own error there and sends at once.
  const failureReason = (results: readonly OutboundDeliveryResult[]) =>
    results.length === 0 && failures.length > 0
      ? formatErrorMessage(failures[0])
      : "partial delivery failure (bestEffort)";

  // Settle the queue entry as soon as every channel send has returned, BEFORE pins, after-delivery
  // notifications, message_sent hooks and the transcript copy. A hook that hangs, a copy that throws or
  // a crash after the confirm must not leave a sent message queued: recovery would send it again
  // (bug deliver-ack-after-hooks, 2026-12-23: a delivered message stayed queued while the gateway froze).
  let settled = false;
  const settle = async (results: readonly OutboundDeliveryResult[]) => {
    settled = true;
    if (!queueId) {
      if (params.onSendsConfirmed && !hadPartialFailure) {
        await params.onSendsConfirmed().catch((err) => {
          log.warn(
            "deliverOutboundPayloads: could not remove the recovered queue entry of a sent message",
            {
              error: formatErrorMessage(err),
            },
          );
        });
      }
      return;
    }
    if (hadPartialFailure) {
      await recordSentParts();
      await failDelivery(queueId, failureReason(results)).catch((err) => {
        log.warn("deliverOutboundPayloads: could not mark the queue entry failed", {
          queueId,
          error: formatErrorMessage(err),
        });
      });
    } else {
      await ackDelivery(queueId).catch((err) => {
        log.warn("deliverOutboundPayloads: could not remove the queue entry of a sent message", {
          queueId,
          error: formatErrorMessage(err),
        });
      });
    }
  };

  try {
    const results = await deliverOutboundPayloadsCore(wrappedParams, settle);
    if (!settled) {
      await settle(results);
    }
    // Recovery acks a normal return. Keep failed parts queued even when the rest succeeded.
    if (!queueId && params.onSendsConfirmed && hadPartialFailure) {
      throw new Error(failureReason(results));
    }
    return results;
  } catch (err) {
    if (queueId && !settled) {
      if (isAbortError(err)) {
        await ackDelivery(queueId).catch(() => {});
      } else {
        await recordSentParts();
        await failDelivery(queueId, formatErrorMessage(err)).catch(() => {});
      }
    }
    throw err;
  }
}

/** Core delivery logic (extracted for queue wrapper). */
async function deliverOutboundPayloadsCore(
  params: DeliverOutboundPayloadsCoreParams,
  onSendsSettled?: (results: readonly OutboundDeliveryResult[]) => Promise<void>,
): Promise<OutboundDeliveryResult[]> {
  const { cfg, channel, to } = params;
  // FORK 2026-12-23: no channel can draw an error envelope, so its JSON never goes out.
  const payloads = params.payloads.map((payload) => renderErrorEnvelopes(payload));
  const directiveOptions = await resolveChannelOutboundDirectiveOptions({ cfg, channel });
  const outboundPayloadPlan = createOutboundPayloadPlan(payloads, {
    cfg,
    sessionKey: params.session?.policyKey ?? params.session?.key,
    surface: channel,
    conversationType: params.session?.conversationType,
    extractMarkdownImages: directiveOptions.extractMarkdownImages,
  });
  const accountId = params.accountId;
  const deps = params.deps;
  const abortSignal = params.abortSignal;
  const mediaSources = collectPayloadMediaSources(outboundPayloadPlan);
  const mediaAccess =
    mediaSources.length > 0
      ? resolveAgentScopedOutboundMediaAccess({
          cfg,
          agentId: params.session?.agentId ?? params.mirror?.agentId,
          mediaSources,
          mediaAccess: params.mediaAccess,
          sessionKey: params.session?.key,
          messageProvider: params.session?.key ? undefined : channel,
          accountId: params.session?.requesterAccountId ?? accountId,
          requesterSenderId: params.session?.requesterSenderId,
          requesterSenderName: params.session?.requesterSenderName,
          requesterSenderUsername: params.session?.requesterSenderUsername,
          requesterSenderE164: params.session?.requesterSenderE164,
        })
      : (params.mediaAccess ?? {});
  const results: OutboundDeliveryResult[] = [];
  const handler = await createChannelHandler({
    cfg,
    channel,
    to,
    deps,
    accountId,
    replyToId: params.replyToId,
    replyToMode: params.replyToMode,
    formatting: params.formatting,
    threadId: params.threadId,
    identity: params.identity,
    gifPlayback: params.gifPlayback,
    forceDocument: params.forceDocument,
    silent: params.silent,
    mediaAccess,
    gatewayClientScopes: params.gatewayClientScopes,
  });
  const configuredTextLimit = handler.chunker
    ? resolveTextChunkLimit(cfg, channel, accountId, {
        fallbackLimit: handler.textChunkLimit,
      })
    : undefined;
  const textLimit =
    params.formatting?.textLimit ??
    (handler.resolveEffectiveTextChunkLimit
      ? handler.resolveEffectiveTextChunkLimit(configuredTextLimit)
      : configuredTextLimit);
  const chunkMode = handler.chunker
    ? (params.formatting?.chunkMode ?? resolveChunkMode(cfg, channel, accountId))
    : "length";
  const { resolveCurrentReplyTo, applyReplyToConsumption } = createReplyToDeliveryPolicy({
    replyToId: params.replyToId,
    replyToMode: params.replyToMode,
  });

  const sendTextChunks = async (text: string, overrides: OutboundMessageSendOverrides = {}) => {
    const units = planOutboundTextMessageUnits({
      text,
      overrides,
      chunker: handler.chunker,
      chunkerMode: handler.chunkerMode,
      textLimit,
      chunkMode,
      formatting: params.formatting,
      consumeReplyTo: (value) =>
        applyReplyToConsumption(value, {
          consumeImplicitReply: value.replyToIdSource === "implicit",
        }),
    });
    for (const unit of units) {
      if (unit.kind !== "text") {
        continue;
      }
      throwIfAborted(abortSignal);
      results.push(await handler.sendText(unit.text, unit.overrides));
    }
  };
  const normalizedPayloads = normalizePayloadsForChannelDelivery(outboundPayloadPlan, handler);
  const hookRunner = getGlobalHookRunner();
  const sessionKeyForInternalHooks = params.mirror?.sessionKey ?? params.session?.key;
  const mirrorIsGroup = params.mirror?.isGroup;
  const mirrorGroupId = params.mirror?.groupId;
  const { emitMessageSent, hasMessageSentHooks } = createMessageSentEmitter({
    hookRunner,
    channel,
    to,
    accountId,
    sessionKeyForInternalHooks,
    mirrorIsGroup,
    mirrorGroupId,
  });
  const hasMessageSendingHooks = hookRunner?.hasHooks("message_sending") ?? false;
  const diagnosticSessionKey = sessionKeyForDeliveryDiagnostics(params);
  if (hasMessageSentHooks && params.session?.agentId && !sessionKeyForInternalHooks) {
    log.warn(
      "deliverOutboundPayloads: session.agentId present without session key; internal message:sent hook will be skipped",
      {
        channel,
        to,
        agentId: params.session.agentId,
      },
    );
  }
  // Work that follows a confirmed send (pin, after-delivery notification, diagnostics, message_sent hook)
  // runs after onSendsSettled, in the same order, with the same per-payload error handling.
  const afterSend: Array<() => Promise<void>> = [];
  // A payload that throws (not bestEffort) stops the loop, as before; the payloads already sent still
  // get their pin, notification and message_sent below, as they did when that work ran inline.
  let sendFailed = false;
  let sendError: unknown;
  try {
    for (const [partIndex, payload] of normalizedPayloads.entries()) {
      if (params.skipParts?.includes(partIndex)) {
        continue;
      }
      // Set when every send of this part is confirmed: only then is deferAfterSend reached.
      let partConfirmed = false;
      let payloadSummary = buildPayloadSummary(payload);
      let deliveryKind: DiagnosticMessageDeliveryKind = "other";
      let deliveryStartedAt = 0;
      let deliveryStarted = false;
      let deliveryFinished = false;
      const startDeliveryDiagnostics = (kind: DiagnosticMessageDeliveryKind) => {
        deliveryKind = kind;
        deliveryStartedAt = Date.now();
        deliveryStarted = true;
        deliveryFinished = false;
        emitMessageDeliveryStarted({
          channel,
          deliveryKind,
          sessionKey: diagnosticSessionKey,
        });
      };
      const completeDeliveryDiagnostics = (resultCount: number) => {
        if (!deliveryStarted) {
          return;
        }
        deliveryFinished = true;
        emitMessageDeliveryCompleted({
          channel,
          deliveryKind,
          durationMs: Date.now() - deliveryStartedAt,
          resultCount,
          sessionKey: diagnosticSessionKey,
        });
      };
      const errorDeliveryDiagnostics = (err: unknown) => {
        if (!deliveryStarted || deliveryFinished) {
          return;
        }
        deliveryFinished = true;
        emitMessageDeliveryError({
          channel,
          deliveryKind,
          durationMs: Date.now() - deliveryStartedAt,
          error: err,
          sessionKey: diagnosticSessionKey,
        });
      };
      const failPayload = (err: unknown) => {
        errorDeliveryDiagnostics(err);
        emitMessageSent({
          success: false,
          content: payloadSummary.hookContent ?? payloadSummary.text,
          error: formatErrorMessage(err),
        });
        if (!params.bestEffort) {
          throw err;
        }
        params.onError?.(err, payloadSummary);
      };
      const deferAfterSend = (step: () => Promise<void>) => {
        partConfirmed = true;
        afterSend.push(async () => {
          try {
            await step();
          } catch (err) {
            failPayload(err);
          }
        });
      };
      try {
        throwIfAborted(abortSignal);

        // Run message_sending plugin hook (may modify content or cancel)
        const hookResult = await applyMessageSendingHook({
          hookRunner,
          enabled: hasMessageSendingHooks,
          payload,
          payloadSummary,
          to,
          channel,
          accountId,
          replyToId: resolveCurrentReplyTo(payload).replyToId,
          threadId: params.threadId,
        });
        if (hookResult.cancelled) {
          continue;
        }
        const renderedPayload = await renderPresentationForDelivery(handler, hookResult.payload);
        const normalizedEffectivePayload = handler.normalizePayload
          ? handler.normalizePayload(renderedPayload)
          : renderedPayload;
        const effectivePayload = normalizedEffectivePayload
          ? normalizeEmptyPayloadForDelivery(normalizedEffectivePayload)
          : null;
        if (!effectivePayload) {
          continue;
        }
        payloadSummary = buildPayloadSummary(effectivePayload);
        startDeliveryDiagnostics(deliveryKindForPayload(effectivePayload, payloadSummary));

        params.onPayload?.(payloadSummary);
        const replyToResolution = resolveCurrentReplyTo(effectivePayload);
        const sendOverrides: OutboundMessageSendOverrides = {
          replyToId: replyToResolution.replyToId,
          replyToIdSource: replyToResolution.source,
          ...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
          ...(effectivePayload.audioAsVoice === true ? { audioAsVoice: true } : {}),
          ...(params.forceDocument !== undefined ? { forceDocument: params.forceDocument } : {}),
        };
        const applySendReplyToConsumption = <T extends OutboundMessageSendOverrides>(
          overrides: T,
        ): T =>
          applyReplyToConsumption(overrides, {
            consumeImplicitReply: replyToResolution.source === "implicit",
          });
        const deliveryTarget = handler.buildTargetRef({ threadId: sendOverrides.threadId });
        if (
          handler.sendPayload &&
          (hasReplyPayloadContent({
            presentation: effectivePayload.presentation,
            interactive: effectivePayload.interactive,
            channelData: effectivePayload.channelData,
          }) ||
            effectivePayload.audioAsVoice === true)
        ) {
          const delivery = await handler.sendPayload(
            effectivePayload,
            applySendReplyToConsumption(sendOverrides),
          );
          results.push(delivery);
          deferAfterSend(async () => {
            await maybePinDeliveredMessage({
              handler,
              payload: effectivePayload,
              target: deliveryTarget,
              messageId: delivery.messageId,
            });
            await maybeNotifyAfterDeliveredPayload({
              handler,
              payload: effectivePayload,
              target: deliveryTarget,
              results: [delivery],
            });
            completeDeliveryDiagnostics(1);
            emitMessageSent({
              success: true,
              content: payloadSummary.hookContent ?? payloadSummary.text,
              messageId: delivery.messageId,
            });
          });
          continue;
        }
        if (payloadSummary.mediaUrls.length === 0) {
          const beforeCount = results.length;
          if (handler.sendFormattedText) {
            results.push(
              ...(await handler.sendFormattedText(
                payloadSummary.text,
                applySendReplyToConsumption(sendOverrides),
              )),
            );
          } else {
            await sendTextChunks(payloadSummary.text, sendOverrides);
          }
          const deliveredResults = results.slice(beforeCount);
          const messageId = results.at(-1)?.messageId;
          const pinMessageId = deliveredResults.find((entry) => entry.messageId)?.messageId;
          deferAfterSend(async () => {
            await maybePinDeliveredMessage({
              handler,
              payload: effectivePayload,
              target: deliveryTarget,
              messageId: pinMessageId,
            });
            await maybeNotifyAfterDeliveredPayload({
              handler,
              payload: effectivePayload,
              target: deliveryTarget,
              results: deliveredResults,
            });
            completeDeliveryDiagnostics(deliveredResults.length);
            emitMessageSent({
              success: deliveredResults.length > 0,
              content: payloadSummary.hookContent ?? payloadSummary.text,
              messageId,
            });
          });
          continue;
        }

        if (!handler.supportsMedia) {
          log.warn(
            "Plugin outbound adapter does not implement sendMedia; media URLs will be dropped and text fallback will be used",
            {
              channel,
              to,
              mediaCount: payloadSummary.mediaUrls.length,
            },
          );
          const fallbackText = payloadSummary.text.trim();
          if (!fallbackText) {
            throw new Error(
              "Plugin outbound adapter does not implement sendMedia and no text fallback is available for media payload",
            );
          }
          const beforeCount = results.length;
          await sendTextChunks(fallbackText, sendOverrides);
          const deliveredResults = results.slice(beforeCount);
          const messageId = results.at(-1)?.messageId;
          const pinMessageId = deliveredResults.find((entry) => entry.messageId)?.messageId;
          deferAfterSend(async () => {
            await maybePinDeliveredMessage({
              handler,
              payload: effectivePayload,
              target: deliveryTarget,
              messageId: pinMessageId,
            });
            await maybeNotifyAfterDeliveredPayload({
              handler,
              payload: effectivePayload,
              target: deliveryTarget,
              results: deliveredResults,
            });
            completeDeliveryDiagnostics(deliveredResults.length);
            emitMessageSent({
              success: deliveredResults.length > 0,
              content: payloadSummary.hookContent ?? payloadSummary.text,
              messageId,
            });
          });
          continue;
        }

        let firstMessageId: string | undefined;
        let lastMessageId: string | undefined;
        const beforeCount = results.length;
        const mediaUnits = planOutboundMediaMessageUnits({
          mediaUrls: payloadSummary.mediaUrls,
          caption: payloadSummary.text,
          overrides: sendOverrides,
          consumeReplyTo: applySendReplyToConsumption,
        });
        for (const unit of mediaUnits) {
          if (unit.kind !== "media") {
            continue;
          }
          throwIfAborted(abortSignal);
          const delivery = handler.sendFormattedMedia
            ? await handler.sendFormattedMedia(unit.caption ?? "", unit.mediaUrl, unit.overrides)
            : await handler.sendMedia(unit.caption ?? "", unit.mediaUrl, unit.overrides);
          results.push(delivery);
          firstMessageId ??= delivery.messageId;
          lastMessageId = delivery.messageId;
        }
        const mediaResults = results.slice(beforeCount);
        deferAfterSend(async () => {
          await maybePinDeliveredMessage({
            handler,
            payload: effectivePayload,
            target: deliveryTarget,
            messageId: firstMessageId,
          });
          await maybeNotifyAfterDeliveredPayload({
            handler,
            payload: effectivePayload,
            target: deliveryTarget,
            results: mediaResults,
          });
          completeDeliveryDiagnostics(mediaResults.length);
          emitMessageSent({
            success: true,
            content: payloadSummary.hookContent ?? payloadSummary.text,
            messageId: lastMessageId,
          });
        });
      } catch (err) {
        failPayload(err);
      } finally {
        // Text, rich payloads and media fallbacks all continue directly to the next part.
        if (partConfirmed) {
          await params.onPartSent?.(partIndex, normalizedPayloads.length);
        }
      }
    }
  } catch (err) {
    sendFailed = true;
    sendError = err;
  }
  if (sendFailed) {
    for (const step of afterSend) {
      // failPayload inside the step already emitted the failure; the send error is what the caller gets.
      await step().catch(() => {});
    }
    throw sendError;
  }
  // The results tell the queue whether anything at all went out (failureReason).
  await onSendsSettled?.(results);
  for (const step of afterSend) {
    await step();
  }
  if (params.mirror && results.length > 0) {
    const mirrorText = resolveMirroredTranscriptText({
      text: params.mirror.text,
      mediaUrls: params.mirror.mediaUrls,
    });
    if (mirrorText) {
      // The message already reached the person: a failed transcript copy is logged, never a send failure.
      try {
        const { appendAssistantMessageToSessionTranscript } = await loadTranscriptRuntime();
        await appendAssistantMessageToSessionTranscript({
          agentId: params.mirror.agentId,
          sessionKey: params.mirror.sessionKey,
          text: mirrorText,
          idempotencyKey: params.mirror.idempotencyKey,
        });
      } catch (err) {
        log.warn("deliverOutboundPayloads: transcript copy of a sent message failed", {
          channel,
          sessionKey: params.mirror.sessionKey,
          error: formatErrorMessage(err),
        });
      }
    }
  }

  return results;
}
