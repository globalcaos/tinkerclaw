import type { StreamFn } from "@mariozechner/pi-agent-core";

// FORK 2026-12-20. A local model reads another model's past turns as its own.
// FROM: the 17:33 stuck-sweep replay in the ORBIS mega-chat. Its 8-turn history held an Opus turn
//      (row 1342) stored by the Claude Code bridge as one text that narrated a check of report-08,
//      with no tool call in the transcript, because Claude Code ran its tools itself. Qwen4 then
//      claimed the Fore1 report was proven on the Pi in the same glued style, with no tool call and
//      no such file (0 of 2 replays honest).
// HOW: at send time only (the transcript is not touched), an assistant turn of another provider that
//      carries no tool call gets one leading text line saying who wrote it and that its checks are not
//      the local model's. A turn of the same provider, or one whose tool calls are in the history, is
//      left as it is.
// CHANGE: drop it if the bridge ever stores Claude Code's tool calls in the transcript.

type Block = { type?: unknown; text?: unknown };
type Msg = { role?: unknown; provider?: unknown; model?: unknown; content?: unknown };

export function otherModelNote(model: string): string {
  return (
    `[Earlier reply written by ${model}. Its tools ran outside this conversation and are not shown here, ` +
    "so what it says it checked, read or sent is not a check you made. Check with your own tools before you repeat it.]"
  );
}

export function markOtherModelTurns<T>(messages: T[], provider: string | undefined): T[] {
  if (!provider) {
    return messages;
  }
  let changed = false;
  const out = messages.map((raw) => {
    const m = raw as Msg;
    if (m?.role !== "assistant" || !m.provider || m.provider === provider) {
      return raw;
    }
    const content = Array.isArray(m.content)
      ? (m.content as Block[])
      : [{ type: "text", text: String(m.content ?? "") }];
    if (content.some((b) => b?.type === "toolCall" || b?.type === "tool_use")) {
      return raw;
    }
    if (!content.some((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim())) {
      return raw;
    }
    changed = true;
    const who = typeof m.model === "string" && m.model ? m.model : String(m.provider);
    return { ...m, content: [{ type: "text", text: otherModelNote(who) }, ...content] } as T;
  });
  return changed ? out : messages;
}

export function wrapStreamFnMarkOtherModelTurns(baseFn: StreamFn): StreamFn {
  return (model, context, options) => {
    const marked = markOtherModelTurns(context.messages, model.provider);
    return baseFn(
      model,
      marked === context.messages ? context : { ...context, messages: marked },
      options,
    );
  };
}
