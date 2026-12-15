/**
 * FORK: context-pruning/extension — Pi extension entry point for context window pruning
 *
 * Registers a "context" event handler that intercepts the message array before it is
 * sent to the LLM. When the context window fill ratio exceeds configured thresholds,
 * it delegates to the pruner to soft-trim or hard-clear old tool results. In "cache-ttl"
 * mode, pruning is skipped if the cache was touched within the configured TTL window.
 *
 * FORK 2026-12-13 (Thalamus economy, lane B; ~/Documents/AI_reports/thalamus-economy-2026-12-13/
 * context-contract.md):
 *   - STICKY. Before this, a pass ran only on the first call after the cache went cold, and every
 *     later call inside the TTL sent the FULL history again: the trimmed prefix was cached for one
 *     call and then lost, and the full one was written to the cache anew. Now each replacement is
 *     remembered by toolCallId (sticky.ts) and re-applied on every call, so the prefix the provider
 *     cached is the one sent next. Only the SENT copy changes; the transcript is never touched.
 *   - ONE `context.evict` row per pass that changed something (label tool-evict), estimates only.
 *
 * Wired in by: Pi extension loader via the context-pruning plugin config; imports
 * pruner.ts for the actual pruning logic and runtime.ts for per-session settings.
 */
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { emitEvent } from "../../../infra/events/emit.js";
import {
  CONTEXT_PRUNE_CHARS_PER_TOKEN,
  type ContextPruneReport,
  pruneContextMessagesWithReport,
} from "./pruner.js";
import { getContextPruningRuntime } from "./runtime.js";
import { applyStickyReplacements, rememberReplacements } from "./sticky.js";

export const CONTEXT_EVICT_EVENT = "context.evict";

function tokensOf(chars: number): number {
  return Math.ceil(chars / CONTEXT_PRUNE_CHARS_PER_TOKEN);
}

/** The row's shape (catalog `context.evict`); exported for the test. */
export function contextEvictRecord(sessionKey: string | undefined, report: ContextPruneReport) {
  const before = tokensOf(report.charsBefore);
  const after = tokensOf(report.charsAfter);
  return {
    sessionKey: sessionKey?.trim() || null,
    label: "tool-evict",
    n1: report.trimmed + report.cleared,
    n2: Math.max(0, before - after),
    n3: before,
    n4: after,
    fields: {
      trimmed: report.trimmed,
      cleared: report.cleared,
      reason: "cache-cold",
      lane: "embedded",
      provenance: "estimated",
      recoverable: "transcript",
    },
  };
}

export default function contextPruningExtension(api: ExtensionAPI): void {
  api.on("context", (event: ContextEvent, ctx: ExtensionContext) => {
    const runtime = getContextPruningRuntime(ctx.sessionManager);
    if (!runtime) {
      return undefined;
    }

    // Earlier replacements first, on every call, warm cache or not (STICKY above).
    const sent: AgentMessage[] = applyStickyReplacements(runtime.stickyKey, event.messages);
    const changedBySticky = sent !== event.messages;

    if (runtime.settings.mode === "cache-ttl") {
      const ttlMs = runtime.settings.ttlMs;
      const lastTouch = runtime.lastCacheTouchAt ?? null;
      if (!lastTouch || ttlMs <= 0) {
        return changedBySticky ? { messages: sent } : undefined;
      }
      if (ttlMs > 0 && Date.now() - lastTouch < ttlMs) {
        return changedBySticky ? { messages: sent } : undefined;
      }
    }

    const { messages: next, report } = pruneContextMessagesWithReport({
      messages: sent,
      settings: runtime.settings,
      ctx,
      isToolPrunable: runtime.isToolPrunable,
      contextWindowTokensOverride: runtime.contextWindowTokens ?? undefined,
    });

    if (next === sent) {
      return changedBySticky ? { messages: sent } : undefined;
    }

    rememberReplacements(runtime.stickyKey, sent, next);
    if (report) {
      emitEvent(CONTEXT_EVICT_EVENT, contextEvictRecord(runtime.sessionKey, report));
    }

    if (runtime.settings.mode === "cache-ttl") {
      runtime.lastCacheTouchAt = Date.now();
    }

    return { messages: next };
  });
}
