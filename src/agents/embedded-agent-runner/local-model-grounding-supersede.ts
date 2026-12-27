// FORK 2026-12-21. When code replaces a local model's unsupported status report, the chat must not
// keep showing it. Each attempt's answer is already in the transcript by the time run.ts checks it,
// so the run rewrites its own answer entries: the retried answer becomes the code answer, the first
// answer becomes a withdrawn note. Entries are found from the end of the active branch, only among
// the last few, and only by the exact visible text this run checked.

import { SessionManager } from "@mariozechner/pi-coding-agent";
import { emitSessionAnswersSuperseded } from "../../sessions/transcript-events.js";
import { extractAssistantVisibleText } from "../embedded-agent-utils.js";
import { log } from "./logger.js";
import { rewriteTranscriptEntriesInSessionFile } from "./transcript-rewrite.js";

const TAIL_ENTRIES = 60;

type Replacement = { visibleText: string; newText: string };

function withText(message: Record<string, unknown>, text: string): Record<string, unknown> {
  const content = Array.isArray(message.content)
    ? (message.content as Array<{ type?: unknown }>)
    : [];
  const kept = content.filter((b) => b?.type !== "text");
  // An open page drew the old text from the stream, in a row with no id: it finds the row by this text
  // (tinker-ui redaction-refresh.ts).
  const supersedes = content
    .filter((b): b is { type: "text"; text: string } => {
      return b?.type === "text" && typeof (b as { text?: unknown }).text === "string";
    })
    .map((b) => b.text.trim())
    .filter((t) => t.length > 0);
  return { ...message, content: [...kept, { type: "text", text }], supersedes };
}

/** Pairs each replacement with the newest matching assistant entry, newest replacement first. */
export function matchReplacementEntries(
  branch: ReadonlyArray<{ id: string; type: string; message?: unknown }>,
  replacements: readonly Replacement[],
): Array<{ entryId: string; message: Record<string, unknown> }> {
  const tail = branch.slice(-TAIL_ENTRIES);
  const used = new Set<string>();
  const out: Array<{ entryId: string; message: Record<string, unknown> }> = [];
  for (const r of replacements) {
    const want = r.visibleText.trim();
    if (!want) {
      continue;
    }
    for (let i = tail.length - 1; i >= 0; i--) {
      const entry = tail[i];
      const msg = entry.message as Record<string, unknown> | undefined;
      if (entry.type !== "message" || msg?.role !== "assistant" || used.has(entry.id)) {
        continue;
      }
      if (extractAssistantVisibleText(msg as never).trim() === want) {
        used.add(entry.id);
        out.push({ entryId: entry.id, message: withText(msg, r.newText) });
        break;
      }
    }
  }
  return out;
}

export async function supersedeUngroundedAnswers(params: {
  sessionFile: string;
  sessionKey?: string;
  replacements: Replacement[];
}): Promise<number> {
  try {
    const branch = SessionManager.open(params.sessionFile).getBranch();
    const matched = matchReplacementEntries(branch as never, params.replacements);
    if (matched.length === 0) {
      log.warn(
        `[local-scaffold] grounding supersede: no answer entry matched sessionKey=${params.sessionKey ?? "?"}`,
      );
      return 0;
    }
    const result = await rewriteTranscriptEntriesInSessionFile({
      sessionFile: params.sessionFile,
      sessionKey: params.sessionKey,
      request: { replacements: matched as never },
    });
    if (result.changed && params.sessionKey) {
      emitSessionAnswersSuperseded(params.sessionKey);
    }
    return result.changed ? result.rewrittenEntries : 0;
  } catch (err) {
    log.warn(`[local-scaffold] grounding supersede failed: ${String(err)}`);
    console.error(err);
    return 0;
  }
}
