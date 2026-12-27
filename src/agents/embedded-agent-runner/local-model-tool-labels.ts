import type { StreamFn } from "@mariozechner/pi-agent-core";

// A lean local model (Qwen on Ollama) mostly calls tools without a sentence first, whatever the
// prompt says (replay 2026-12-20: 13 of 13 wordless). The runner writes the row's title instead.
//
// It goes in `_purpose` on the tool call, the field the Tinker page already titles a row from.
// Never as a text block: text in the message counts as a reply, so a label would hide an empty
// answer from the incomplete-turn check and could be sent to a person on an outside channel.

type Block = { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown };
type LabelledCall = Block & { id?: unknown; _purpose?: string };

const MAX_LABEL = 110;

function clip(value: string, max = MAX_LABEL): string {
  // One sentence: the page shows only the last one of a title (tinker-ui narration-title.ts).
  const flat = (value.trim().split(/(?<=[.!?])\s+/)[0] ?? "").replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Last folder and name: "reverse-engineer/SKILL.md" says more than "SKILL.md". */
function shortPath(path: string): string {
  return path.trim().split("/").filter(Boolean).slice(-2).join("/") || path.trim();
}

function str(args: unknown, ...keys: string[]): string {
  const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

/** The ticket CLI is most of a mega-chat's work: say what it does, not the command. */
function ticketLabel(line: string): string | undefined {
  const call = line.match(/openclaw-ticket\.mjs['"]?\s+(.*)$/)?.[1];
  if (!call) {
    return undefined;
  }
  const [verb = "", second = "", third = ""] = call.split(/\s+/);
  const quoted = call.match(/"([^"]+)/)?.[1];
  const what = quoted ? `: ${quoted}` : "";
  switch (verb) {
    case "read":
      return `Reading the latest from ticket ${second}`;
    case "send":
      return `Sending ticket ${second} its next order${what}`;
    case "open":
    case "delegate":
      return `Opening a ticket${what}`;
    case "list":
      return "Listing the open tickets";
    case "need":
      return second === "list"
        ? "Checking the panel of pending decisions"
        : `Updating the panel of pending decisions${what}`;
    case "card":
      return second === "list"
        ? "Looking at the task cards"
        : `Updating task card ${third}${what}`.replace(/\s+:/, ":");
    default:
      return undefined;
  }
}

function commandLabel(command: string): string {
  // The folder change in front is plumbing; the step after it is what the call is for.
  const step = command.replace(/^(?:cd\s+\S+\s*(?:&&|;|\n)\s*)+/, "").trim();
  const line = (step.split("\n")[0] ?? "").trim();
  const heredoc = line.match(/^cat\s+>>?\s*(\S+)\s*<</);
  if (heredoc?.[1]) {
    return `Writing ${shortPath(heredoc[1])}`;
  }
  if (/^jarvis\s/.test(line)) {
    return "Saying the spoken line aloud";
  }
  const ticket = ticketLabel(line);
  if (ticket) {
    return ticket;
  }
  const look = line.match(/^(?:cat|head|tail)\s+(?:-\S+\s+)*([^\s;|&<>]+)/);
  if (look?.[1]) {
    return `Reading ${shortPath(look[1])}`;
  }
  const words = line.split(/\s+/).map((word) => (/^~?\/.*\//.test(word) ? shortPath(word) : word));
  if (/^(?:node|python3?|bash|sh)$/.test(words[0] ?? "")) {
    // "node …/cli/openclaw-ticket.mjs read x" → "Running openclaw-ticket.mjs read x"
    const script = words.findIndex((word, i) => i > 0 && !word.startsWith("-"));
    if (script > 0) {
      const name = (words[script] ?? "").split("/").pop() ?? "";
      return `Running ${[name, ...words.slice(script + 1)].join(" ")}`;
    }
  }
  return `Running ${words.join(" ")}`;
}

export function labelForToolCall(name: string, args: unknown): string {
  const path = str(args, "path", "file_path");
  const query = str(args, "query", "q", "pattern");
  switch (name.trim().toLowerCase()) {
    case "exec":
    case "bash": {
      const command = str(args, "command");
      return clip(
        str(args, "description") || (command ? commandLabel(command) : "Running a command"),
      );
    }
    case "read":
      return clip(path ? `Reading ${shortPath(path)}` : "Reading a file");
    case "write":
      return clip(path ? `Writing ${shortPath(path)}` : "Writing a file");
    case "edit":
      return clip(path ? `Editing ${shortPath(path)}` : "Editing a file");
    case "web_search":
      return clip(query ? `Searching the web for "${query}"` : "Searching the web");
    case "web_fetch":
      return clip(`Opening ${str(args, "url") || "a web page"}`);
    case "memory_search":
    case "recall":
      return clip(query ? `Searching memory for "${query}"` : "Searching memory");
    case "process":
      return clip(`Background job: ${[str(args, "action"), str(args, "sessionId")].join(" ")}`);
    default: {
      const main = str(args, "action") || query || (path && shortPath(path));
      return clip(`Using ${name.trim().replace(/_/g, " ")}${main ? `: ${main}` : ""}`);
    }
  }
}

/** Title every tool call: the model's own sentence for the first one after it, else a label. */
export function labelToolCalls(message: unknown): void {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return;
  }
  let sentence = "";
  for (const block of content as LabelledCall[]) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      sentence = block.text.trim();
    } else if (block?.type === "toolCall") {
      block._purpose ??=
        sentence || labelForToolCall(String(block.name ?? "tool"), block.arguments);
      sentence = "";
    }
  }
}

/** toolCallId → title, for the live "tool started" event. Empty for every other model. */
export function toolCallPurposes(message: unknown): Array<[string, string]> {
  const content = (message as { content?: unknown } | undefined)?.content;
  return (Array.isArray(content) ? (content as LabelledCall[]) : []).flatMap((block) =>
    block?.type === "toolCall" && typeof block.id === "string" && block._purpose
      ? [[block.id, block._purpose] as [string, string]]
      : [],
  );
}

export function wrapStreamFnLocalToolLabels(baseFn: StreamFn): StreamFn {
  const wrap = (stream: Awaited<ReturnType<StreamFn>>) => {
    const result = stream.result.bind(stream);
    stream.result = async () => {
      const message = await result();
      labelToolCalls(message);
      return message;
    };
    return stream;
  };
  return (model, context, options) => {
    const stream = baseFn(model, context, options);
    return stream instanceof Promise ? stream.then(wrap) : wrap(stream);
  };
}
