// FORK 2026-12-08 (offload v2 review) — the codex thread sees the whole conversation.
//
// WHY. A codex thread only knows what was sent into it. A session that reaches codex with 20 turns
// of history got an empty thread (thread-lifecycle.ts starts one with no history when there is no
// binding), and turns that ran elsewhere between two codex turns (Claude, a fallback rung, the
// embedded runtime) never reached the thread at all. The legacy context engine, the one this host
// runs, passes no history to a harness.
//
// WHAT. Before each turn, the transcript rows the thread has not seen are replayed into it with
// `thread/inject_items` (Responses API items, appended to the thread's model-visible history). The
// binding keeps a cursor, `historyEntryId`: the last transcript entry the thread has seen. Rows
// after it are new, except the ones this thread wrote itself (its mirror tags them
// `codex-app-server:<threadId>:…`). A thread with no cursor (new, or bound before this change) is
// shown the session's whole context as the embedded runner builds it. Which rows, and how many, is
// core's rule (`selectHarnessReplayHistory`: heartbeat pairs out, the DM turn limit, the context
// budget), so both runtimes see the same conversation.
//
// HOW IT READS. Real role messages: user text stays a user message, assistant text an assistant
// message. A tool call and its result become one line each inside the assistant message (codex's
// tool ids and names are not ours to replay), thinking is left out, and an image is named, not
// sent. A codex that does not know `thread/inject_items` gets the same rows as a quoted block in
// front of the prompt (context-engine-projection.ts), the shape the context-engine path uses.

import type { SessionManager } from "@mariozechner/pi-coding-agent";
import {
  selectHarnessReplayHistory,
  type AgentMessage,
  type EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { CodexAppServerRpcError } from "./client.js";
import { projectContextEngineAssemblyForCodex } from "./context-engine-projection.js";
import type { JsonObject } from "./protocol.js";
import {
  writeCodexAppServerHistoryCursor,
  type CodexAppServerThreadBinding,
} from "./session-binding.js";

export const CODEX_MIRROR_IDEMPOTENCY_PREFIX = "codex-app-server:";
const TOOL_CALL_ARGS_MAX_CHARS = 2_000;
const TOOL_RESULT_MAX_CHARS = 4_000;
export const CODEX_REPLAY_PREAMBLE =
  "Earlier turns of this conversation that this thread has not seen follow (run by another model or before this thread existed). They are history, already answered; the next user message is the live request.";

export type CodexThreadHistoryGap = {
  /** The rows to replay, oldest first, already bounded. Empty = nothing to replay. */
  messages: AgentMessage[];
  /** The transcript leaf when the rows were read: the thread's new cursor once they are replayed. */
  leafEntryId?: string;
  source: "whole-context" | "since-cursor";
  droppedForBudget: number;
};

type SessionEntryLike = {
  type?: string;
  id?: string;
  message?: AgentMessage;
  customType?: string;
  content?: unknown;
  display?: boolean;
  summary?: string;
  timestamp?: string;
};

/** The transcript rows a codex thread has not seen, bounded by the embedded runner's rules. */
export function collectCodexThreadHistoryGap(params: {
  sessionManager: Pick<SessionManager, "getLeafId" | "getBranch" | "buildSessionContext">;
  threadId: string;
  historyEntryId?: string;
  prompt: string;
  config?: EmbeddedRunAttemptParams["config"];
  sessionKey?: string;
  agentId?: string;
  contextTokenBudget?: number;
  fixedTokens?: number;
}): CodexThreadHistoryGap {
  const leafEntryId = params.sessionManager.getLeafId() ?? undefined;
  let rows: AgentMessage[] | undefined;
  let source: CodexThreadHistoryGap["source"] = "whole-context";
  if (params.historyEntryId) {
    const branch = params.sessionManager.getBranch() as unknown as SessionEntryLike[];
    const at = branch.findIndex((entry) => entry.id === params.historyEntryId);
    if (at >= 0) {
      source = "since-cursor";
      rows = branch.slice(at + 1).flatMap(entryToMessage);
    }
  }
  rows ??= params.sessionManager.buildSessionContext().messages;
  const ownPrefix = `${CODEX_MIRROR_IDEMPOTENCY_PREFIX}${params.threadId}:`;
  const unseen = dropTrailingPrompt(
    rows.filter((message) => !readIdempotencyKey(message)?.startsWith(ownPrefix)),
    params.prompt,
  );
  if (unseen.length === 0) {
    return { messages: [], leafEntryId, source, droppedForBudget: 0 };
  }
  const selected = selectHarnessReplayHistory({
    messages: unseen,
    config: params.config,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    contextTokenBudget: params.contextTokenBudget,
    fixedTokens: params.fixedTokens,
  });
  return {
    messages: selected.messages,
    leafEntryId,
    source,
    droppedForBudget: selected.droppedForBudget,
  };
}

export type CodexThreadHistorySync = {
  /** Rows replayed into the thread before this turn. */
  replayed: number;
  via?: "inject_items" | "prompt";
  /** Set when the rows ride in front of the prompt instead (a codex without `thread/inject_items`). */
  promptText?: string;
  /** Record the new cursor; the prompt path calls it once `turn/start` is accepted. */
  commit: () => Promise<void>;
};

/**
 * Replay what the thread has not seen. `thread/inject_items` first; when codex refuses it, the same
 * rows go in front of the prompt. The cursor moves only once the rows are in the thread.
 */
export async function syncCodexThreadHistory(params: {
  client: {
    request: (method: string, params?: unknown, options?: RequestOptions) => Promise<unknown>;
  };
  sessionFile: string;
  binding: CodexAppServerThreadBinding;
  sessionManager: Pick<SessionManager, "getLeafId" | "getBranch" | "buildSessionContext">;
  attempt: Pick<EmbeddedRunAttemptParams, "config" | "sessionKey" | "contextTokenBudget">;
  agentId?: string;
  prompt: string;
  fixedTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}): Promise<CodexThreadHistorySync> {
  const gap = collectCodexThreadHistoryGap({
    sessionManager: params.sessionManager,
    threadId: params.binding.threadId,
    historyEntryId: params.binding.historyEntryId,
    prompt: params.prompt,
    config: params.attempt.config,
    sessionKey: params.attempt.sessionKey,
    agentId: params.agentId,
    contextTokenBudget: params.attempt.contextTokenBudget,
    fixedTokens: params.fixedTokens,
  });
  const commit = async () => {
    if (gap.leafEntryId && gap.leafEntryId !== params.binding.historyEntryId) {
      await writeCodexAppServerHistoryCursor(params.sessionFile, params.binding, gap.leafEntryId);
    }
  };
  const items = renderCodexReplayItems(gap.messages);
  if (items.length === 0) {
    await commit();
    return { replayed: 0, commit: async () => undefined };
  }
  try {
    await params.client.request(
      "thread/inject_items",
      { threadId: params.binding.threadId, items },
      { timeoutMs: params.timeoutMs, signal: params.signal },
    );
    await commit();
    return { replayed: gap.messages.length, via: "inject_items", commit: async () => undefined };
  } catch (error) {
    // Only a refusal from codex (an older codex without the method) moves the rows into the prompt.
    // A timeout or a closed connection may have delivered them: the turn runs without a replay and
    // the cursor stays, so the next turn offers the same rows again.
    if (params.signal?.aborted || !(error instanceof CodexAppServerRpcError)) {
      throw error;
    }
    params.warn("codex thread/inject_items failed; replaying the history in front of the prompt", {
      error: error instanceof Error ? error.message : String(error),
      rows: gap.messages.length,
    });
    const projection = projectContextEngineAssemblyForCodex({
      assembledMessages: gap.messages,
      originalHistoryMessages: [],
      prompt: params.prompt,
    });
    return {
      replayed: gap.messages.length,
      via: "prompt",
      promptText: projection.promptText,
      commit,
    };
  }
}

type RequestOptions = { timeoutMs?: number; signal?: AbortSignal };

/** Responses API items for `thread/inject_items`: a short preamble, then the rows in order. */
export function renderCodexReplayItems(messages: AgentMessage[]): JsonObject[] {
  const items: JsonObject[] = [];
  let assistantLines: string[] = [];
  const flushAssistant = () => {
    const text = assistantLines.join("\n").trim();
    assistantLines = [];
    if (text) {
      items.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      });
    }
  };
  const pushText = (role: "user" | "developer", text: string) => {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    flushAssistant();
    items.push({ type: "message", role, content: [{ type: "input_text", text: trimmed }] });
  };
  for (const message of messages) {
    const record = message as unknown as Record<string, unknown>;
    switch (message.role) {
      case "user":
        pushText("user", renderParts(record.content));
        break;
      case "assistant":
        assistantLines.push(renderAssistantParts(record.content));
        break;
      case "toolResult": {
        const name = typeof record.toolName === "string" ? record.toolName : "tool";
        const error = record.isError === true ? " (error)" : "";
        assistantLines.push(
          `[tool result ${name}${error}] ${truncate(renderParts(record.content), TOOL_RESULT_MAX_CHARS)}`,
        );
        break;
      }
      case "custom":
        pushText("user", renderParts(record.content));
        break;
      case "compactionSummary":
      case "branchSummary":
        pushText(
          "developer",
          typeof record.summary === "string"
            ? `Summary of the earlier conversation:\n${record.summary}`
            : "",
        );
        break;
      default:
        break;
    }
  }
  flushAssistant();
  if (items.length === 0) {
    return [];
  }
  return [
    {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: CODEX_REPLAY_PREAMBLE }],
    },
    ...items,
  ];
}

function entryToMessage(entry: SessionEntryLike): AgentMessage[] {
  if (entry.type === "message" && entry.message) {
    return [entry.message];
  }
  if (entry.type === "custom_message") {
    return [
      {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : 0,
      } as unknown as AgentMessage,
    ];
  }
  if (entry.type === "branch_summary" && typeof entry.summary === "string") {
    return [{ role: "branchSummary", summary: entry.summary } as unknown as AgentMessage];
  }
  return [];
}

function readIdempotencyKey(message: AgentMessage): string | undefined {
  const key = (message as { idempotencyKey?: unknown }).idempotencyKey;
  return typeof key === "string" ? key : undefined;
}

function dropTrailingPrompt(messages: AgentMessage[], prompt: string): AgentMessage[] {
  const last = messages.at(-1);
  if (!last || last.role !== "user" || !prompt.trim()) {
    return messages;
  }
  const text = renderParts((last as { content?: unknown }).content).trim();
  return text === prompt.trim() ? messages.slice(0, -1) : messages;
}

function renderParts(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      if (!part || typeof part !== "object") {
        return "";
      }
      const record = part as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") {
        return record.text;
      }
      if (record.type === "image") {
        return "[image]";
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function renderAssistantParts(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      if (!part || typeof part !== "object") {
        return "";
      }
      const record = part as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") {
        return record.text;
      }
      if (record.type === "toolCall" || record.type === "tool_use") {
        const name = typeof record.name === "string" ? record.name : "tool";
        const args = record.arguments ?? record.input;
        const rendered =
          args === undefined ? "" : ` ${truncate(safeJson(args), TOOL_CALL_ARGS_MAX_CHARS)}`;
        return `[tool call ${name}]${rendered}`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function safeJson(value: unknown): string {
  try {
    return typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return "[unserializable]";
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)} [truncated ${text.length - max} chars]` : text;
}
