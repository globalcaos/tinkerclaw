// FORK 2026-12-21. A stored tool result pairs with its call after a reload.
// FOR: after a reload, finished tool rows of Qwen4 showed ⋯ (running) where the live page had shown ✓.
// FROM: the built-in runner (Ollama, Codex: every model that is not a Claude Code worker) stores a result as a row
//       of its own: `role: "toolResult"`, `toolCallId`, `isError`, plain text blocks. The page pairs calls with
//       `tool_result` blocks only, which is how the live stream and Claude Code's history carry them.
//       One mega-chat on 2026-12-21: 214 Qwen4 and 65 GPT results stored that way, none of them paired.
// HOW: the row's content becomes the one block the renderer knows. The row then draws nothing of its own.
// CHANGE: drop this if chat.history starts to serve results as `tool_result` blocks for every runner.

/** Rewrites a stored `toolResult` row, in place, as a `tool_result` carrier. True when it changed the row. */
export function toolResultRowToBlock(rec: Record<string, unknown>): boolean {
  const role = typeof rec.role === "string" ? rec.role.trim().toLowerCase() : "";
  const id = rec.toolCallId;
  if (role !== "toolresult" || typeof id !== "string" || id === "") {
    return false;
  }
  const blocks = Array.isArray(rec.content) ? (rec.content as unknown[]) : [];
  if (blocks.some((b) => (b as { type?: unknown } | null)?.type === "tool_result")) {
    return false;
  }
  const text =
    typeof rec.content === "string"
      ? rec.content
      : blocks
          .map((b) => {
            const blk = (b ?? {}) as { type?: unknown; text?: unknown };
            return typeof blk.text === "string" ? blk.text : `[${String(blk.type ?? "content")}]`;
          })
          .join("\n");
  rec.content = [
    { type: "tool_result", tool_use_id: id, content: text, is_error: rec.isError === true },
  ];
  return true;
}
