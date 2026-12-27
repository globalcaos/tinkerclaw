import type { AgentEvent, AgentMessage } from "@mariozechner/pi-agent-core";
import type { AssistantMessage } from "@mariozechner/pi-ai";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import {
  parseReplyDirectives,
  type ReplyDirectiveParseResult,
} from "../auto-reply/reply/reply-directives.js";
import { splitTrailingDirective } from "../auto-reply/reply/streaming-directives.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { emitCacheTelemetry } from "../infra/cache-telemetry.js";
import {
  allocateCallIndex,
  callLaneForProvider,
  emitCallTelemetry,
  type CallPromptParts,
} from "../infra/call-telemetry.js";
import { createInlineCodeState } from "../markdown/code-spans.js";
import { coerceChatContentText } from "../shared/chat-content.js";
import {
  parseAssistantTextSignature,
  resolveAssistantMessagePhase,
  type AssistantPhase,
} from "../shared/chat-message-content.js";
import { normalizeOptionalString } from "../shared/string-coerce.js";
import {
  isMessagingToolDuplicateNormalized,
  normalizeTextForComparison,
} from "./embedded-agent-helpers.js";
import type { BlockReplyPayload } from "./embedded-agent-payloads.js";
import { toolCallPurposes } from "./embedded-agent-runner/local-model-tool-labels.js";
import type {
  EmbeddedPiSubscribeContext,
  EmbeddedPiSubscribeState,
} from "./embedded-agent-subscribe.handlers.types.js";
import { isPromiseLike } from "./embedded-agent-subscribe.promise.js";
import { appendRawStream } from "./embedded-agent-subscribe.raw-stream.js";
import { warnIfAssistantEmittedToolText } from "./embedded-agent-subscribe.tool-text-diagnostics.js";
import {
  extractAssistantText,
  extractAssistantThinking,
  extractAssistantVisibleText,
  extractThinkingFromTaggedStream,
  extractThinkingFromTaggedText,
  formatReasoningMessage,
  promoteThinkingTagsToBlocks,
} from "./embedded-agent-utils.js";
import { derivePromptTokens, normalizeUsage, type UsageLike } from "./usage.js";

function shouldSuppressAssistantVisibleOutput(message: AgentMessage | undefined): boolean {
  return resolveAssistantMessagePhase(message) === "commentary";
}

function isTranscriptOnlyOpenClawAssistantMessage(message: AgentMessage | undefined): boolean {
  if (!message || message.role !== "assistant") {
    return false;
  }
  const provider = normalizeOptionalString(message.provider) ?? "";
  const model = normalizeOptionalString(message.model) ?? "";
  return provider === "openclaw" && (model === "delivery-mirror" || model === "gateway-injected");
}

function isOpenAiResponsesAssistantMessage(message: AgentMessage | undefined): boolean {
  if (!message || message.role !== "assistant") {
    return false;
  }
  const api = normalizeOptionalString((message as { api?: unknown }).api) ?? "";
  return api === "openai-responses" || api === "azure-openai-responses";
}

function resolveAssistantStreamItemId(params: {
  contentIndex?: unknown;
  message: AgentMessage | undefined;
}): string | undefined {
  const content = (params.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return undefined;
  }
  const contentIndex =
    typeof params.contentIndex === "number" &&
    Number.isInteger(params.contentIndex) &&
    params.contentIndex >= 0
      ? params.contentIndex
      : undefined;
  const candidateBlocks =
    contentIndex !== undefined ? [content[contentIndex]] : content.toReversed();
  for (const block of candidateBlocks) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const record = block as { type?: unknown; textSignature?: unknown };
    if (record.type !== "text") {
      continue;
    }
    const signature = parseAssistantTextSignature(record.textSignature);
    if (signature?.id) {
      return signature.id;
    }
  }
  return undefined;
}

function emitReasoningEnd(ctx: EmbeddedPiSubscribeContext) {
  if (!ctx.state.reasoningStreamOpen) {
    return;
  }
  ctx.state.reasoningStreamOpen = false;
  void ctx.params.onReasoningEnd?.();
}

function openReasoningStream(ctx: EmbeddedPiSubscribeContext) {
  ctx.state.reasoningStreamOpen = true;
}

function shouldSuppressDeterministicApprovalOutput(
  state: Pick<
    EmbeddedPiSubscribeState,
    "deterministicApprovalPromptPending" | "deterministicApprovalPromptSent"
  >,
): boolean {
  return state.deterministicApprovalPromptPending || state.deterministicApprovalPromptSent;
}

function appendBlockReplyChunk(ctx: EmbeddedPiSubscribeContext, chunk: string) {
  if (ctx.blockChunker) {
    ctx.blockChunker.append(chunk);
    return;
  }
  ctx.state.blockBuffer += chunk;
}

function replaceBlockReplyBuffer(ctx: EmbeddedPiSubscribeContext, text: string) {
  if (ctx.blockChunker) {
    ctx.blockChunker.reset();
    ctx.blockChunker.append(text);
    return;
  }
  ctx.state.blockBuffer = text;
}

function resolveAssistantTextChunk(params: {
  evtType: "text_delta" | "text_start" | "text_end";
  delta: string;
  content: string;
  accumulatedText: string;
}): string {
  const { evtType, delta, content, accumulatedText } = params;
  if (evtType === "text_delta") {
    return delta;
  }
  if (delta) {
    return delta;
  }
  if (!content) {
    return "";
  }
  // KNOWN: Some providers resend full content on `text_end`.
  // We only append a suffix (or nothing) to keep output monotonic.
  if (content.startsWith(accumulatedText)) {
    return content.slice(accumulatedText.length);
  }
  if (accumulatedText.startsWith(content)) {
    return "";
  }
  if (!accumulatedText.includes(content)) {
    return content;
  }
  return "";
}

export function resolveSilentReplyFallbackText(params: {
  text: unknown;
  messagingToolSentTexts: string[];
}): string {
  const text = coerceChatContentText(params.text);
  const trimmed = text.trim();
  if (trimmed !== SILENT_REPLY_TOKEN) {
    return text;
  }
  const fallback = coerceChatContentText(params.messagingToolSentTexts.at(-1)).trim();
  if (!fallback) {
    return text;
  }
  return fallback;
}

function clearPendingToolMedia(
  state: Pick<
    EmbeddedPiSubscribeState,
    "pendingToolMediaUrls" | "pendingToolAudioAsVoice" | "pendingToolTrustedLocalMedia"
  >,
) {
  state.pendingToolMediaUrls = [];
  state.pendingToolAudioAsVoice = false;
  state.pendingToolTrustedLocalMedia = false;
}

function hasReplyMedia(payload: BlockReplyPayload): boolean {
  return (payload.mediaUrls ?? []).some((url) => url.trim().length > 0);
}

export function consumePendingToolMediaIntoReply(
  state: Pick<
    EmbeddedPiSubscribeState,
    "pendingToolMediaUrls" | "pendingToolAudioAsVoice" | "pendingToolTrustedLocalMedia"
  >,
  payload: BlockReplyPayload,
): BlockReplyPayload {
  if (payload.isReasoning) {
    return payload;
  }
  if (
    state.pendingToolMediaUrls.length === 0 &&
    !state.pendingToolAudioAsVoice &&
    !state.pendingToolTrustedLocalMedia
  ) {
    return payload;
  }
  if (hasReplyMedia(payload)) {
    // Pending tool media is a fallback delivery queue; explicit final media is
    // the assistant's user-visible selection, while tool output remains in the transcript.
    clearPendingToolMedia(state);
    return payload;
  }
  const mergedMediaUrls = Array.from(
    new Set([...(payload.mediaUrls ?? []), ...state.pendingToolMediaUrls]),
  );
  const mergedPayload: BlockReplyPayload = {
    ...payload,
    mediaUrls: mergedMediaUrls.length ? mergedMediaUrls : undefined,
    audioAsVoice: payload.audioAsVoice || state.pendingToolAudioAsVoice || undefined,
    trustedLocalMedia: payload.trustedLocalMedia || state.pendingToolTrustedLocalMedia || undefined,
  };
  clearPendingToolMedia(state);
  return mergedPayload;
}

export function consumePendingToolMediaReply(
  state: Pick<
    EmbeddedPiSubscribeState,
    "pendingToolMediaUrls" | "pendingToolAudioAsVoice" | "pendingToolTrustedLocalMedia"
  >,
): BlockReplyPayload | null {
  const payload = readPendingToolMediaReply(state);
  if (!payload) {
    return null;
  }
  clearPendingToolMedia(state);
  return payload;
}

export function readPendingToolMediaReply(
  state: Pick<
    EmbeddedPiSubscribeState,
    "pendingToolMediaUrls" | "pendingToolAudioAsVoice" | "pendingToolTrustedLocalMedia"
  >,
): BlockReplyPayload | null {
  if (
    state.pendingToolMediaUrls.length === 0 &&
    !state.pendingToolAudioAsVoice &&
    !state.pendingToolTrustedLocalMedia
  ) {
    return null;
  }
  return {
    mediaUrls: state.pendingToolMediaUrls.length
      ? Array.from(new Set(state.pendingToolMediaUrls))
      : undefined,
    audioAsVoice: state.pendingToolAudioAsVoice || undefined,
    trustedLocalMedia: state.pendingToolTrustedLocalMedia || undefined,
  };
}

function hasReplyDirectiveMetadata(parsed: ReplyDirectiveParseResult | null | undefined): boolean {
  return Boolean(
    parsed &&
    ((parsed.mediaUrls?.length ?? 0) > 0 ||
      parsed.audioAsVoice ||
      parsed.replyToId ||
      parsed.replyToTag ||
      parsed.replyToCurrent),
  );
}

function hasReplyDirectiveMetadataResult(
  parsed: ReplyDirectiveParseResult | null | undefined,
): parsed is ReplyDirectiveParseResult {
  return hasReplyDirectiveMetadata(parsed);
}

function mergeReplyDirectiveResults(
  first: ReplyDirectiveParseResult | null | undefined,
  second: ReplyDirectiveParseResult | null | undefined,
): ReplyDirectiveParseResult | null {
  if (!first) {
    return second ?? null;
  }
  if (!second) {
    return first;
  }
  const mediaUrls = Array.from(new Set([...(first.mediaUrls ?? []), ...(second.mediaUrls ?? [])]));
  return {
    text: `${first.text ?? ""}${second.text ?? ""}`,
    mediaUrls: mediaUrls.length ? mediaUrls : undefined,
    mediaUrl: mediaUrls[0] ?? first.mediaUrl ?? second.mediaUrl,
    replyToId: second.replyToId ?? first.replyToId,
    replyToCurrent: first.replyToCurrent || second.replyToCurrent,
    replyToTag: first.replyToTag || second.replyToTag,
    audioAsVoice: first.audioAsVoice || second.audioAsVoice || undefined,
    isSilent: first.isSilent || second.isSilent,
  };
}

export function recordPendingAssistantReplyDirectives(
  state: Pick<EmbeddedPiSubscribeState, "pendingAssistantReplyDirectives">,
  parsed: ReplyDirectiveParseResult | null | undefined,
) {
  if (!hasReplyDirectiveMetadataResult(parsed)) {
    return;
  }
  const current = state.pendingAssistantReplyDirectives;
  const mediaUrls = Array.from(
    new Set([...(current?.mediaUrls ?? []), ...(parsed.mediaUrls ?? [])]),
  );
  state.pendingAssistantReplyDirectives = {
    mediaUrls: mediaUrls.length ? mediaUrls : undefined,
    audioAsVoice: current?.audioAsVoice || parsed?.audioAsVoice || undefined,
    replyToId: parsed?.replyToId ?? current?.replyToId,
    replyToTag: current?.replyToTag || parsed.replyToTag || undefined,
    replyToCurrent: current?.replyToCurrent || parsed.replyToCurrent || undefined,
  };
}

export function consumePendingAssistantReplyDirectivesIntoReply(
  state: Pick<EmbeddedPiSubscribeState, "pendingAssistantReplyDirectives">,
  payload: BlockReplyPayload,
): BlockReplyPayload {
  if (payload.isReasoning || !state.pendingAssistantReplyDirectives) {
    return payload;
  }
  const pending = state.pendingAssistantReplyDirectives;
  const mediaUrls = Array.from(
    new Set([...(payload.mediaUrls ?? []), ...(pending.mediaUrls ?? [])]),
  );
  state.pendingAssistantReplyDirectives = undefined;
  return {
    ...payload,
    mediaUrls: mediaUrls.length ? mediaUrls : undefined,
    audioAsVoice: payload.audioAsVoice || pending.audioAsVoice || undefined,
    replyToId: payload.replyToId ?? pending.replyToId,
    replyToTag: Boolean(payload.replyToTag || pending.replyToTag) || undefined,
    replyToCurrent: Boolean(payload.replyToCurrent || pending.replyToCurrent) || undefined,
  };
}

export function hasAssistantVisibleReply(params: {
  text?: string;
  mediaUrls?: string[];
  mediaUrl?: string;
  audioAsVoice?: boolean;
}): boolean {
  return resolveSendableOutboundReplyParts(params).hasContent || Boolean(params.audioAsVoice);
}

export function buildAssistantStreamData(params: {
  text?: string;
  delta?: string;
  replace?: boolean;
  mediaUrls?: string[];
  mediaUrl?: string;
  phase?: AssistantPhase;
}): {
  text: string;
  delta: string;
  replace?: true;
  mediaUrls?: string[];
  phase?: AssistantPhase;
} {
  const mediaUrls = resolveSendableOutboundReplyParts(params).mediaUrls;
  return {
    text: params.text ?? "",
    delta: params.delta ?? "",
    replace: params.replace ? true : undefined,
    mediaUrls: mediaUrls.length ? mediaUrls : undefined,
    phase: params.phase,
  };
}

// FORK 2026-09-24 (context-window-panel.md §6.1 A8) — the EMBEDDED producer of the
// `stream:"call"` contract, whose one owner is src/infra/call-telemetry.ts.
//
//   message_start   opens the call and takes its callIndex, so the ordinal follows the order the
//                   calls began. Nothing is emitted: pi-ai pushes `start` once the HTTP response
//                   is in and before any usage is parsed, so there is neither a send time nor a
//                   measured count to report (U5, answered in the owner).
//   message_update  the FIRST update whose usage carries a prompt emits `usage`. Anthropic-style
//                   transports fill the prompt side from the SSE message_start before the first
//                   content delta, so this lands at first token; a provider that reports usage
//                   only when the call ends falls through to message_end.
//   message_end     emits `usage` if no update did, then `end` with the call's final usage and
//                   pi's stopReason.
//
// pi zero-initialises usage, so a 0 is not a measurement by itself: the prompt parts go out only
// once their sum is > 0, and output only beside a measured prompt or when it is itself > 0. The
// claude-code provider is skipped: its pi message is the whole TURN carrying the CLI's aggregate
// usage (F7, the 2026-07-28 correction in handleMessageEnd), and the bridge reports that lane's
// calls itself, one per API call.
type EmbeddedCallCtx = { params: { runId: string; sessionKey?: string } };
type EmbeddedCallState = { callIndex: number; usageSent: boolean };
const openEmbeddedCalls = new WeakMap<EmbeddedCallCtx, EmbeddedCallState>();

function readEmbeddedCallUsage(message: AgentMessage): {
  prompt?: CallPromptParts;
  output?: number;
} {
  const usage = normalizeUsage((message as { usage?: UsageLike }).usage);
  if (!usage) {
    return {};
  }
  const promptMeasured = derivePromptTokens(usage) !== undefined;
  const outputMeasured = promptMeasured || (usage.output ?? 0) > 0;
  const prompt: CallPromptParts | undefined = promptMeasured
    ? { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite }
    : undefined;
  return { prompt, output: outputMeasured ? usage.output : undefined };
}

function isEmbeddedLaneMessage(message: AgentMessage): boolean {
  return callLaneForProvider((message as { provider?: unknown }).provider) === "embedded";
}

function emitEmbeddedCallUsage(
  ctx: EmbeddedCallCtx,
  state: EmbeddedCallState,
  prompt: CallPromptParts,
  t: number,
): void {
  state.usageSent = true;
  emitCallTelemetry(
    { runId: ctx.params.runId, sessionKey: ctx.params.sessionKey },
    {
      phase: "usage",
      callIndex: state.callIndex,
      t,
      lane: "embedded",
      provenance: "exact",
      ...prompt,
    },
  );
}

/** message_start: open the call and take its index. Emits nothing (see above). */
export function openEmbeddedCall(ctx: EmbeddedCallCtx, message: AgentMessage): void {
  if (!ctx.params.runId || !isEmbeddedLaneMessage(message)) {
    return;
  }
  openEmbeddedCalls.set(ctx, {
    callIndex: allocateCallIndex(ctx.params.runId),
    usageSent: false,
  });
}

/** message_update: emit `usage` the first time the streamed message carries a prompt. */
export function noteEmbeddedCallUsage(ctx: EmbeddedCallCtx, message: AgentMessage): void {
  const state = openEmbeddedCalls.get(ctx);
  if (!state || state.usageSent) {
    return;
  }
  const { prompt } = readEmbeddedCallUsage(message);
  if (prompt) {
    emitEmbeddedCallUsage(ctx, state, prompt, Date.now());
  }
}

/** message_end: `usage` if still owed, then `end`. A call nobody opened is opened here. */
export function closeEmbeddedCall(ctx: EmbeddedCallCtx, message: AgentMessage): void {
  if (!ctx.params.runId || !isEmbeddedLaneMessage(message)) {
    return;
  }
  const state = openEmbeddedCalls.get(ctx) ?? {
    callIndex: allocateCallIndex(ctx.params.runId),
    usageSent: false,
  };
  openEmbeddedCalls.delete(ctx);
  const { prompt, output } = readEmbeddedCallUsage(message);
  const t = Date.now();
  if (prompt && !state.usageSent) {
    emitEmbeddedCallUsage(ctx, state, prompt, t);
  }
  const stopReason = (message as { stopReason?: unknown }).stopReason;
  emitCallTelemetry(
    { runId: ctx.params.runId, sessionKey: ctx.params.sessionKey },
    {
      phase: "end",
      callIndex: state.callIndex,
      t,
      lane: "embedded",
      provenance: "exact",
      ...prompt,
      output,
      stopReason: typeof stopReason === "string" ? stopReason : undefined,
    },
  );
}

export function handleMessageStart(
  ctx: EmbeddedPiSubscribeContext,
  evt: AgentEvent & { message: AgentMessage },
) {
  const msg = evt.message;
  if (msg?.role !== "assistant" || isTranscriptOnlyOpenClawAssistantMessage(msg)) {
    return;
  }
  // FORK 2026-09-24 (A8): open this model call on the `stream:"call"` contract.
  openEmbeddedCall(ctx, msg);

  // KNOWN: Resetting at `text_end` is unsafe (late/duplicate end events).
  // ASSUME: `message_start` is the only reliable boundary for “new assistant message begins”.
  // Start-of-message is a safer reset point than message_end: some providers
  // may deliver late text_end updates after message_end, which would otherwise
  // re-trigger block replies.
  ctx.resetAssistantMessageState(ctx.state.assistantTexts.length);
  // Use assistant message_start as the earliest "writing" signal for typing.
  void ctx.params.onAssistantMessageStart?.();
}

export function handleMessageUpdate(
  ctx: EmbeddedPiSubscribeContext,
  evt: AgentEvent & { message: AgentMessage; assistantMessageEvent?: unknown },
) {
  const msg = evt.message;
  if (msg?.role !== "assistant" || isTranscriptOnlyOpenClawAssistantMessage(msg)) {
    return;
  }

  ctx.noteLastAssistant(msg);
  // FORK 2026-09-24 (A8): the call's prompt side, the first time an update carries it. Before the
  // commentary return below on purpose: a suppressed message is still a model call.
  noteEmbeddedCallUsage(ctx, msg);
  const suppressVisibleAssistantOutput = shouldSuppressAssistantVisibleOutput(msg);
  if (suppressVisibleAssistantOutput) {
    return;
  }
  const suppressDeterministicApprovalOutput = shouldSuppressDeterministicApprovalOutput(ctx.state);

  const assistantEvent = evt.assistantMessageEvent;
  const assistantPhase = resolveAssistantMessagePhase(msg);
  const assistantRecord =
    assistantEvent && typeof assistantEvent === "object"
      ? (assistantEvent as Record<string, unknown>)
      : undefined;
  const evtType = typeof assistantRecord?.type === "string" ? assistantRecord.type : "";

  if (evtType === "text_end" || evtType === "done" || evtType === "error") {
    ctx.recordAssistantUsage(assistantRecord);
    if (evtType === "done" || evtType === "error") {
      ctx.commitAssistantUsage();
    }
  }

  if (evtType === "thinking_start" || evtType === "thinking_delta" || evtType === "thinking_end") {
    if (evtType === "thinking_start" || evtType === "thinking_delta") {
      openReasoningStream(ctx);
    }
    const thinkingDelta = typeof assistantRecord?.delta === "string" ? assistantRecord.delta : "";
    const thinkingContent =
      typeof assistantRecord?.content === "string" ? assistantRecord.content : "";
    appendRawStream({
      ts: Date.now(),
      event: "assistant_thinking_stream",
      runId: ctx.params.runId,
      sessionId: (ctx.params.session as { id?: string }).id,
      evtType,
      delta: thinkingDelta,
      content: thinkingContent,
    });
    if (ctx.state.streamReasoning) {
      // Prefer full partial-message thinking when available; fall back to event payloads.
      const partialThinking = extractAssistantThinking(msg);
      ctx.emitReasoningStream(partialThinking || thinkingContent || thinkingDelta);
    }
    if (evtType === "thinking_end") {
      if (!ctx.state.reasoningStreamOpen) {
        openReasoningStream(ctx);
      }
      emitReasoningEnd(ctx);
    }
    return;
  }

  if (evtType !== "text_delta" && evtType !== "text_start" && evtType !== "text_end") {
    return;
  }

  const delta = typeof assistantRecord?.delta === "string" ? assistantRecord.delta : "";
  const content = typeof assistantRecord?.content === "string" ? assistantRecord.content : "";

  appendRawStream({
    ts: Date.now(),
    event: "assistant_text_stream",
    runId: ctx.params.runId,
    sessionId: (ctx.params.session as { id?: string }).id,
    evtType,
    delta,
    content,
  });

  const chunk = resolveAssistantTextChunk({
    evtType,
    delta,
    content,
    accumulatedText: ctx.state.deltaBuffer,
  });

  const partialAssistant =
    assistantRecord?.partial && typeof assistantRecord.partial === "object"
      ? (assistantRecord.partial as AssistantMessage)
      : msg;
  const deliveryPhase = resolveAssistantMessagePhase(partialAssistant);
  const streamItemId = resolveAssistantStreamItemId({
    contentIndex: assistantRecord?.contentIndex,
    message: partialAssistant,
  });
  const isPhasePendingOpenAiResponsesTextItem =
    evtType !== "text_end" &&
    !deliveryPhase &&
    Boolean(streamItemId) &&
    isOpenAiResponsesAssistantMessage(partialAssistant);
  if ((deliveryPhase || isPhasePendingOpenAiResponsesTextItem) && streamItemId) {
    const previousStreamItemId = ctx.state.lastAssistantStreamItemId;
    if (previousStreamItemId && previousStreamItemId !== streamItemId) {
      void ctx.flushBlockReplyBuffer({ assistantMessageIndex: ctx.state.assistantMessageIndex });
      ctx.resetAssistantMessageState(ctx.state.assistantTexts.length);
      void ctx.params.onAssistantMessageStart?.();
    }
    ctx.state.lastAssistantStreamItemId = streamItemId;
  }
  if (deliveryPhase === "commentary") {
    return;
  }
  if (isPhasePendingOpenAiResponsesTextItem) {
    return;
  }
  const phaseAwareVisibleText = coerceChatContentText(
    extractAssistantVisibleText(partialAssistant),
  ).trim();
  const shouldUsePhaseAwareBlockReply = Boolean(deliveryPhase);

  if (chunk) {
    ctx.state.deltaBuffer += chunk;
    if (!shouldUsePhaseAwareBlockReply) {
      appendBlockReplyChunk(ctx, chunk);
    }
  }

  if (ctx.state.streamReasoning) {
    // Handle partial <think> tags: stream whatever reasoning is visible so far.
    ctx.emitReasoningStream(extractThinkingFromTaggedStream(ctx.state.deltaBuffer));
  }
  const next =
    phaseAwareVisibleText ||
    (deliveryPhase === "final_answer"
      ? ""
      : ctx
          .stripBlockTags(ctx.state.deltaBuffer, {
            thinking: false,
            final: false,
            inlineCode: createInlineCodeState(),
          })
          .trim());
  if (next) {
    const wasThinking = ctx.state.partialBlockState.thinking;
    const visibleDelta = chunk ? ctx.stripBlockTags(chunk, ctx.state.partialBlockState) : "";
    if (!wasThinking && ctx.state.partialBlockState.thinking) {
      openReasoningStream(ctx);
    }
    // Detect when thinking block ends (</think> tag processed)
    if (wasThinking && !ctx.state.partialBlockState.thinking) {
      emitReasoningEnd(ctx);
    }
    const parsedDelta = visibleDelta ? ctx.consumePartialReplyDirectives(visibleDelta) : null;
    const finalParsedDelta =
      evtType === "text_end" ? ctx.consumePartialReplyDirectives("", { final: true }) : null;
    const parsedStreamDirectives = mergeReplyDirectiveResults(parsedDelta, finalParsedDelta);
    if (shouldUsePhaseAwareBlockReply) {
      recordPendingAssistantReplyDirectives(ctx.state, parsedStreamDirectives);
    }
    const parsedFull = parseReplyDirectives(splitTrailingDirective(next).text);
    const cleanedText = parsedFull.text;
    const { mediaUrls, hasMedia } = resolveSendableOutboundReplyParts(parsedStreamDirectives ?? {});
    const hasAudio = Boolean(parsedStreamDirectives?.audioAsVoice);
    const previousCleaned = ctx.state.lastStreamedAssistantCleaned ?? "";

    let shouldEmit = false;
    let deltaText = "";
    let replace = false;
    if (!hasAssistantVisibleReply({ text: cleanedText, mediaUrls, audioAsVoice: hasAudio })) {
      shouldEmit = false;
    } else {
      replace = Boolean(previousCleaned && !cleanedText.startsWith(previousCleaned));
      deltaText = replace ? "" : cleanedText.slice(previousCleaned.length);
      shouldEmit = replace
        ? cleanedText !== previousCleaned || hasMedia || hasAudio
        : Boolean(deltaText || hasMedia || hasAudio);
    }

    if (shouldUsePhaseAwareBlockReply) {
      if (replace) {
        ctx.state.blockBuffer = "";
        ctx.blockChunker?.reset();
      }
      const blockReplyChunk = replace ? cleanedText : deltaText;
      if (blockReplyChunk) {
        appendBlockReplyChunk(ctx, blockReplyChunk);
      }

      if (evtType === "text_end" && !ctx.state.lastBlockReplyText && cleanedText) {
        replaceBlockReplyBuffer(ctx, cleanedText);
      }
    }

    ctx.state.lastStreamedAssistant = next;
    ctx.state.lastStreamedAssistantCleaned = cleanedText;

    if (ctx.params.silentExpected || suppressDeterministicApprovalOutput) {
      shouldEmit = false;
    }

    if (shouldEmit) {
      const data = buildAssistantStreamData({
        text: cleanedText,
        delta: deltaText,
        replace,
        mediaUrls,
        phase: deliveryPhase ?? assistantPhase,
      });
      emitAgentEvent({
        runId: ctx.params.runId,
        stream: "assistant",
        data,
      });
      void ctx.params.onAgentEvent?.({
        stream: "assistant",
        data,
      });
      ctx.state.emittedAssistantUpdate = true;
      if (ctx.params.onPartialReply && ctx.state.shouldEmitPartialReplies) {
        void ctx.params.onPartialReply(data);
      }
    }
  }

  if (
    !ctx.params.silentExpected &&
    !suppressDeterministicApprovalOutput &&
    ctx.params.onBlockReply &&
    ctx.blockChunking &&
    ctx.state.blockReplyBreak === "text_end"
  ) {
    ctx.blockChunker?.drain({ force: false, emit: ctx.emitBlockChunk });
  }

  if (
    !ctx.params.silentExpected &&
    !suppressDeterministicApprovalOutput &&
    evtType === "text_end" &&
    ctx.state.blockReplyBreak === "text_end"
  ) {
    const assistantMessageIndex = ctx.state.assistantMessageIndex;
    void Promise.resolve()
      .then(() => ctx.flushBlockReplyBuffer({ assistantMessageIndex }))
      .catch((err) => {
        ctx.log.debug(`text_end block reply flush failed: ${String(err)}`);
      });
  }
}

export function handleMessageEnd(
  ctx: EmbeddedPiSubscribeContext,
  evt: AgentEvent & { message: AgentMessage },
): void | Promise<void> {
  const msg = evt.message;
  if (msg?.role !== "assistant" || isTranscriptOnlyOpenClawAssistantMessage(msg)) {
    return;
  }

  const assistantMessage = msg;
  const assistantPhase = resolveAssistantMessagePhase(assistantMessage);
  const suppressVisibleAssistantOutput = shouldSuppressAssistantVisibleOutput(assistantMessage);
  const suppressDeterministicApprovalOutput = shouldSuppressDeterministicApprovalOutput(ctx.state);
  ctx.noteLastAssistant(assistantMessage);
  // The tools of this message start after this event: keep their titles for the start events.
  for (const [toolCallId, purpose] of toolCallPurposes(assistantMessage)) {
    (ctx.state.toolPurposeById ??= new Map()).set(toolCallId, purpose);
  }
  ctx.recordAssistantUsage((assistantMessage as { usage?: unknown }).usage);
  ctx.commitAssistantUsage();
  // FORK 2026-07-25 (cache-telemetry deep-layer feed): the EMBEDDED pipe's
  // `stream:"cache"` producer — covers openai / google / xai / anthropic-api AND, since it is
  // a provider-runtime plugin rather than a cliBackend, `claude-code` (the cc-bridge).
  //
  // ⚠️ CORRECTION 2026-07-28: this comment used to assert "`assistantMessage.usage` is ONE
  // call's usage, never a turn aggregate". That is FALSE on the cc-bridge lane, which is the
  // live primary: extensions/tinkerclaw-tinker-bridge/src/stream.ts builds the final message's
  // usage from the CLI's terminal `result` line, summed across every internal API call of the
  // turn. Measured live 2026-07-28: 6,448,106 and 1,029,656 emitted here against 1,000,000-token
  // windows whose real context was 52,116, which the Context Cache panel rendered as "645%".
  // The panel now rejects a promptTokens larger than the window and falls back to the anatomy
  // composition (tinker-ui/src/panels/context-cache.ts + app.ts cacheUsedTokens); the split
  // bar is unaffected because cacheRead/cacheWrite come from the same aggregate, so those
  // ratios stay consistent. A per-call figure IS available on this lane — the per-`assistant`
  // stream line's `message.usage` (protocol.ts:55), currently discarded, measured genuinely
  // per-call — so the real fix is to carry it here rather than to keep guarding downstream.
  //
  // For the other providers this remains the per-API-CALL observation point
  // (ctx.commitAssistantUsage() above is what folds it into the turn total). normalizeUsage() collapses the provider aliases (cache_read_input_tokens
  // / cached_tokens / prompt_tokens_details.cached_tokens) and de-double-counts the
  // OpenAI-style prompt totals. Model/provider come off the message that ACTUALLY
  // executed with run params as fallback — same rule as the effort producer in
  // embedded-agent-subscribe.handlers.lifecycle.ts, which is what keeps failover honest.
  const cacheUsage = normalizeUsage((assistantMessage as { usage?: UsageLike }).usage);
  const cachePromptTokens = derivePromptTokens(cacheUsage);
  if (cacheUsage && cachePromptTokens !== undefined && cachePromptTokens > 0) {
    emitCacheTelemetry({
      runId: ctx.params.runId,
      sessionKey: ctx.params.sessionKey,
      model: normalizeOptionalString(assistantMessage.model) ?? ctx.params.modelId ?? "",
      provider: normalizeOptionalString(assistantMessage.provider) ?? ctx.params.modelProvider,
      input: cacheUsage.input ?? 0,
      output: cacheUsage.output ?? 0,
      cacheRead: cacheUsage.cacheRead ?? 0,
      cacheWrite: cacheUsage.cacheWrite ?? 0,
      promptTokens: cachePromptTokens,
      timestampMs: Date.now(),
    });
  }
  // FORK 2026-09-24 (A8): close this model call on the `stream:"call"` contract. Before the
  // commentary return on purpose: a suppressed message is still a model call.
  closeEmbeddedCall(ctx, assistantMessage);
  if (suppressVisibleAssistantOutput) {
    return;
  }
  promoteThinkingTagsToBlocks(assistantMessage);

  const rawText = coerceChatContentText(extractAssistantText(assistantMessage));
  const rawVisibleText = coerceChatContentText(extractAssistantVisibleText(assistantMessage));
  appendRawStream({
    ts: Date.now(),
    event: "assistant_message_end",
    runId: ctx.params.runId,
    sessionId: (ctx.params.session as { id?: string }).id,
    rawText,
    rawThinking: extractAssistantThinking(assistantMessage),
  });
  warnIfAssistantEmittedToolText(ctx, assistantMessage);

  const text = resolveSilentReplyFallbackText({
    text: ctx.stripBlockTags(rawVisibleText, { thinking: false, final: false }),
    messagingToolSentTexts: ctx.state.messagingToolSentTexts,
  });
  const rawThinking =
    ctx.state.includeReasoning || ctx.state.streamReasoning
      ? extractAssistantThinking(assistantMessage) || extractThinkingFromTaggedText(rawText)
      : "";
  const formattedReasoning = rawThinking ? formatReasoningMessage(rawThinking) : "";
  const trimmedText = text.trim();
  const parsedText = trimmedText
    ? parseReplyDirectives(splitTrailingDirective(trimmedText, { final: true }).text)
    : null;
  let cleanedText = parsedText?.text ?? "";
  let { mediaUrls, hasMedia } = resolveSendableOutboundReplyParts(parsedText ?? {});

  const finalizeMessageEnd = () => {
    ctx.state.deltaBuffer = "";
    ctx.state.blockBuffer = "";
    ctx.blockChunker?.reset();
    ctx.state.blockState.thinking = false;
    ctx.state.blockState.final = false;
    ctx.state.blockState.inlineCode = createInlineCodeState();
    ctx.state.lastStreamedAssistant = undefined;
    ctx.state.lastStreamedAssistantCleaned = undefined;
    ctx.state.reasoningStreamOpen = false;
  };

  const previousStreamedText = ctx.state.lastStreamedAssistantCleaned ?? "";
  const shouldReplaceFinalStream = Boolean(
    previousStreamedText && cleanedText && !cleanedText.startsWith(previousStreamedText),
  );
  const didTextChangeWithinCurrentMessage = Boolean(
    previousStreamedText && cleanedText !== previousStreamedText,
  );
  const finalStreamDelta = shouldReplaceFinalStream
    ? ""
    : cleanedText.slice(previousStreamedText.length);

  if (
    !ctx.params.silentExpected &&
    !suppressDeterministicApprovalOutput &&
    (cleanedText || hasMedia) &&
    (!ctx.state.emittedAssistantUpdate ||
      shouldReplaceFinalStream ||
      didTextChangeWithinCurrentMessage ||
      hasMedia)
  ) {
    const data = buildAssistantStreamData({
      text: cleanedText,
      delta: finalStreamDelta,
      replace: shouldReplaceFinalStream,
      mediaUrls,
      phase: assistantPhase,
    });
    emitAgentEvent({
      runId: ctx.params.runId,
      stream: "assistant",
      data,
    });
    void ctx.params.onAgentEvent?.({
      stream: "assistant",
      data,
    });
    ctx.state.emittedAssistantUpdate = true;
    ctx.state.lastStreamedAssistantCleaned = cleanedText;
  }

  const silentExpectedWithoutSentinel =
    ctx.params.silentExpected && !isSilentReplyText(trimmedText, SILENT_REPLY_TOKEN);
  const finalAssistantText = silentExpectedWithoutSentinel ? "" : text;
  const addedDuringMessage = ctx.state.assistantTexts.length > ctx.state.assistantTextBaseline;
  const chunkerHasBuffered = ctx.blockChunker?.hasBuffered() ?? false;
  ctx.finalizeAssistantTexts({
    text: finalAssistantText,
    addedDuringMessage,
    chunkerHasBuffered,
  });

  const onBlockReply = ctx.params.onBlockReply;
  const shouldEmitReasoning = Boolean(
    !ctx.params.silentExpected &&
    !suppressDeterministicApprovalOutput &&
    ctx.state.includeReasoning &&
    formattedReasoning &&
    onBlockReply &&
    formattedReasoning !== ctx.state.lastReasoningSent,
  );
  const shouldEmitReasoningBeforeAnswer =
    shouldEmitReasoning && ctx.state.blockReplyBreak === "message_end" && !addedDuringMessage;
  const maybeEmitReasoning = () => {
    if (!shouldEmitReasoning || !formattedReasoning) {
      return;
    }
    ctx.state.lastReasoningSent = formattedReasoning;
    ctx.emitBlockReply({ text: formattedReasoning, isReasoning: true });
  };

  if (shouldEmitReasoningBeforeAnswer) {
    maybeEmitReasoning();
  }

  const emitSplitResultAsBlockReply = (
    splitResult: ReturnType<typeof ctx.consumeReplyDirectives> | null | undefined,
  ) => {
    if (!splitResult || !onBlockReply) {
      return;
    }
    const {
      text: cleanedText,
      mediaUrls,
      audioAsVoice,
      replyToId,
      replyToTag,
      replyToCurrent,
    } = splitResult;
    // Emit if there's content OR audioAsVoice flag (to propagate the flag).
    if (hasAssistantVisibleReply({ text: cleanedText, mediaUrls, audioAsVoice })) {
      ctx.emitBlockReply({
        text: cleanedText,
        mediaUrls: mediaUrls?.length ? mediaUrls : undefined,
        audioAsVoice,
        replyToId,
        replyToTag,
        replyToCurrent,
      });
    }
  };

  const hasBufferedBlockReply = ctx.blockChunker
    ? ctx.blockChunker.hasBuffered()
    : ctx.state.blockBuffer.length > 0;

  if (
    !ctx.params.silentExpected &&
    !suppressDeterministicApprovalOutput &&
    text &&
    onBlockReply &&
    (ctx.state.blockReplyBreak === "message_end" ||
      hasBufferedBlockReply ||
      text !== ctx.state.lastBlockReplyText)
  ) {
    if (hasBufferedBlockReply && ctx.blockChunker?.hasBuffered()) {
      ctx.blockChunker.drain({ force: true, emit: ctx.emitBlockChunk });
      ctx.blockChunker.reset();
      // Final-flush the streaming directive accumulator so any partial
      // directive tail held back by splitTrailingDirective (for example a
      // trailing `MEDIA:<path>` that arrived without a closing newline)
      // gets emitted here. Without this, a reply ending in a directive
      // line whose URL is complete but un-terminated would sit in
      // pendingTail forever and the attachment would be silently dropped
      // on the message_end / blockReplyChunking path.
      emitSplitResultAsBlockReply(ctx.consumeReplyDirectives("", { final: true }));
    } else if (text !== ctx.state.lastBlockReplyText) {
      // Guard: for text_end channels, if text_end already delivered content
      // (lastBlockReplyText is set), skip this safety send. The text comparison
      // here uses a different stripping pipeline (stripBlockTags with reset state)
      // than emitBlockChunk (stripBlockTags with running blockState +
      // stripDowngradedToolCallText), which can false-positive. When text_end
      // didn't deliver (e.g. commentary suppressed, provider skipped text_end),
      // lastBlockReplyText is still null and message_end must deliver.
      if (ctx.state.blockReplyBreak === "text_end" && ctx.state.lastBlockReplyText != null) {
        ctx.log.debug(
          `Skipping message_end safety send for text_end channel - content already delivered via text_end`,
        );
      } else {
        // Check for duplicates before emitting (same logic as emitBlockChunk).
        const normalizedText = normalizeTextForComparison(text);
        if (
          isMessagingToolDuplicateNormalized(
            normalizedText,
            ctx.state.messagingToolSentTextsNormalized,
          )
        ) {
          ctx.log.debug(
            `Skipping message_end block reply - already sent via messaging tool: ${text.slice(0, 50)}...`,
          );
        } else {
          ctx.state.lastBlockReplyText = text;
          emitSplitResultAsBlockReply(ctx.consumeReplyDirectives(text, { final: true }));
        }
      }
    }
  }

  if (!shouldEmitReasoningBeforeAnswer) {
    maybeEmitReasoning();
  }
  if (!ctx.params.silentExpected && ctx.state.streamReasoning && rawThinking) {
    ctx.emitReasoningStream(rawThinking);
  }

  if (!ctx.params.silentExpected && ctx.state.blockReplyBreak === "text_end" && onBlockReply) {
    emitSplitResultAsBlockReply(ctx.consumeReplyDirectives("", { final: true }));
  }

  if (
    !ctx.params.silentExpected &&
    ctx.state.blockReplyBreak === "message_end" &&
    ctx.params.onBlockReplyFlush
  ) {
    const flushBlockReplyBufferResult = ctx.flushBlockReplyBuffer();
    if (isPromiseLike<void>(flushBlockReplyBufferResult)) {
      return flushBlockReplyBufferResult
        .then(() => {
          const onBlockReplyFlushResult = ctx.params.onBlockReplyFlush?.();
          if (isPromiseLike<void>(onBlockReplyFlushResult)) {
            return onBlockReplyFlushResult;
          }
          return undefined;
        })
        .finally(() => {
          finalizeMessageEnd();
        });
    }
    const onBlockReplyFlushResult = ctx.params.onBlockReplyFlush();
    if (isPromiseLike<void>(onBlockReplyFlushResult)) {
      return onBlockReplyFlushResult.finally(() => {
        finalizeMessageEnd();
      });
    }
  }

  finalizeMessageEnd();
  return undefined;
}
