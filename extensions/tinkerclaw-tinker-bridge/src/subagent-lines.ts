/**
 * FORK 2026-12-22 — the lines of a subagent.
 *
 * The CLI runs a subagent inside a tool call of the turn and prints its messages on the same stdout, marked with that
 * call's id (`parent_tool_use_id`). What it DOES is shown: its tool calls get their rows, each titled with its own last
 * sentence. What it SAYS goes to the model that asked, never to the chat: as a part of the turn's text it was sent as
 * the answer, and in a channel it turned a silent reply (NO_REPLY) into a message.
 *
 * Which blocks come depends on the CLI: 2.1.355 prints only the tool calls and their results unless it is started with
 * `--forward-subagent-text`; the streamed pieces (`stream_event`) and the text blocks are skipped here either way.
 */
import type { CcStreamStdoutLine } from "./protocol.js";

export type SubagentToolCall = { id: string; name: string; input: unknown; narration: string };

export type SubagentLines = {
  /**
   * The tool calls this line of a subagent starts, none for one that is only talk. Null for a line that is not a
   * subagent's, and for its tool results, which are paired with their calls like any other.
   */
  toolCalls(line: CcStreamStdoutLine): SubagentToolCall[] | null;
};

export function createSubagentLines(): SubagentLines {
  /** The last sentence of each subagent, by the call it runs in: the CLI prints every block as a frame of its own. */
  const lastSaid = new Map<string, string>();
  const started = new Set<string>();
  return {
    toolCalls(line) {
      const { type, parent_tool_use_id: parent } = line as {
        type: string;
        parent_tool_use_id?: unknown;
      };
      if (
        typeof parent !== "string" ||
        !parent ||
        (type !== "assistant" && type !== "stream_event")
      ) {
        return null;
      }
      const calls: SubagentToolCall[] = [];
      const { message } = line as { message?: { content?: unknown } };
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        const { type: kind, text, id, name, input } = block as Record<string, unknown>;
        if (kind === "text" && typeof text === "string") {
          lastSaid.set(parent, text.trim());
        } else if (
          (kind === "tool_use" || kind === "server_tool_use") &&
          typeof id === "string" &&
          !started.has(id)
        ) {
          started.add(id);
          calls.push({
            id,
            name: typeof name === "string" ? name : "unknown",
            input,
            narration: lastSaid.get(parent) ?? "",
          });
          lastSaid.delete(parent);
        }
      }
      return calls;
    },
  };
}
