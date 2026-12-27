// FORK 2026-12-20. A local model's raw reasoning stays out of the chat.
// FOR: "Qwen 4 keeps on outputting unfinished thoughts in the ORBIS mega-chat" (the architect, 2026-12-20 11:48).
// FROM: ORBIS mega-chat, 2026-12-19: 12 of 205 Qwen4 messages were [thinking, toolCall] with no text.
//       normalizeHistoryRenderBlocks drew each as a "Thinking:" bubble of self-talk ("Wait, that's the
//       card ID… Let me read the ticket's answer.") and replaced the content, so the tool row vanished.
//       Opus wrote 79 messages there and none showed as a bare thought.
// HOW: for a message served by a local Ollama model (`api: "ollama"`), drop only its thinking blocks;
//      text and tool calls stay. Other models (Sol's reasoning summaries) are not touched here.
// CHANGE: if a local model ever returns a summary meant for the reader, show it instead of dropping it.

/** Removes the thinking blocks of a local-model history message, in place. Returns how many it removed. */
export function dropLocalModelThinking(rec: Record<string, unknown>): number {
  if (rec.api !== "ollama" || !Array.isArray(rec.content)) {
    return 0;
  }
  const content = rec.content as unknown[];
  const kept = content.filter((b) => (b as { type?: unknown } | null)?.type !== "thinking");
  const removed = content.length - kept.length;
  if (removed > 0) {
    rec.content = kept;
  }
  return removed;
}
