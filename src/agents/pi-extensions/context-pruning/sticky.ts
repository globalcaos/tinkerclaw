/**
 * FORK 2026-12-13 (Thalamus economy, lane B): the pruner's replacements, remembered per chat so
 * every later call sends the SAME trimmed prefix the provider cached (extension.ts, STICKY).
 *
 * Module-level, not per attempt: the runtime (runtime.ts) is rebuilt for every attempt, and an
 * attempt that started inside the TTL would otherwise resend the full history and miss the cache
 * the previous attempt wrote. A gateway restart empties it; the next cold boundary prunes again.
 *
 * Bounded: at most STICKY_SESSIONS chats (least recent dropped) and STICKY_PER_SESSION
 * replacements per chat. A replacement is at most the soft-trim head + tail + note (~3.1k chars by
 * default) or the hard-clear placeholder. Only the SENT copy is affected; the transcript and recall
 * keep the original, so dropping an entry only means one call sends the full result again.
 */
import type { AgentMessage } from "@mariozechner/pi-agent-core";

export const STICKY_SESSIONS = 64;
export const STICKY_PER_SESSION = 2_000;

type ToolResultLike = { role: "toolResult"; toolCallId?: unknown; content: unknown };

const store = new Map<string, Map<string, unknown>>();

function toolCallIdOf(message: AgentMessage | undefined): string | undefined {
  if (!message || message.role !== "toolResult") {
    return undefined;
  }
  const id = (message as unknown as ToolResultLike).toolCallId;
  return typeof id === "string" && id ? id : undefined;
}

/** The messages with every remembered replacement applied; the same array when none applies. */
export function applyStickyReplacements(
  key: string | undefined,
  messages: AgentMessage[],
): AgentMessage[] {
  const replacements = key ? store.get(key) : undefined;
  if (!replacements || replacements.size === 0) {
    return messages;
  }
  store.delete(key as string);
  store.set(key as string, replacements); // most recent last
  let out: AgentMessage[] | null = null;
  for (let i = 0; i < messages.length; i++) {
    const id = toolCallIdOf(messages[i]);
    if (!id) {
      continue;
    }
    const content = replacements.get(id);
    if (content === undefined || content === (messages[i] as unknown as ToolResultLike).content) {
      continue;
    }
    out ??= messages.slice();
    out[i] = { ...messages[i], content } as unknown as AgentMessage;
  }
  return out ?? messages;
}

/** Remember every tool result `next` replaced in `sent` (same length, same order). */
export function rememberReplacements(
  key: string | undefined,
  sent: AgentMessage[],
  next: AgentMessage[],
): void {
  if (!key) {
    return;
  }
  let replacements = store.get(key);
  for (let i = 0; i < next.length; i++) {
    if (next[i] === sent[i]) {
      continue;
    }
    const id = toolCallIdOf(next[i]);
    if (!id) {
      continue;
    }
    if (!replacements) {
      replacements = new Map();
    }
    replacements.delete(id);
    replacements.set(id, (next[i] as unknown as ToolResultLike).content);
    if (replacements.size > STICKY_PER_SESSION) {
      const oldest = replacements.keys().next().value;
      if (oldest !== undefined) {
        replacements.delete(oldest);
      }
    }
  }
  if (!replacements) {
    return;
  }
  store.delete(key);
  store.set(key, replacements);
  while (store.size > STICKY_SESSIONS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    store.delete(oldest);
  }
}

export function resetStickyReplacementsForTest(): void {
  store.clear();
}
