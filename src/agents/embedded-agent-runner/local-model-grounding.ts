// FORK 2026-12-20. A local model may not report the state of things it did not look at this turn.
// FROM: four replays of one stuck-sweep prompt on Qwen4. Each reported a step as parked, done or
//      proven, a worker as live, or another agent as agreeing, after a turn whose only tool results
//      were missing files or the source code of the ticket script. Two word rules caught two of the
//      shapes; the fourth replay used a third.
// HOW: the evidence decides, not the words. A sentence that states a current state ("X is parked",
//      "Astra agrees") is only a candidate; it is unsupported when the turn produced no observation:
//      no successful tool result other than reading program source. Narration written before a tool
//      call counts the same as the answer.
// CHANGE: tighten to per-subject matching if a turn with one real observation is seen inventing a
//      second subject's state.

type Block = { type?: unknown; text?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
type Msg = {
  role?: unknown;
  content?: unknown;
  isError?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
};

const SOURCE_FILE_RE = /\.(?:[cm]?js|jsx|tsx?|py|sh|bash|go|rs|java|rb|php)$/i;
const FAILED_RESULT_RE =
  /^\s*\{\s*"status"\s*:\s*"error"|\bENOENT\b|no such file or directory|^\s*Exploration required:/i;

/** A sentence that states how something is right now. Only a candidate: the evidence decides. */
const STATE_CLAIM_RE =
  /(?<!\b(?:nothing|none|nobody|no one)\s)\b(?:(?:is|are|was|were|has been|have been|stays|remains|sits)\s+(?:now\s+|still\s+|already\s+|not\s+)?(?:live|alive|running|parked|done|finished|proven|recovered|stopped|dead|healthy|stuck|idle|ready|missing|gone|complete|completed|fixed|sent|marked|merged|online|offline|waiting|working)|exists|agrees|agreed|confirms|confirmed|verdict)\b/i;

function blocks(m: Msg): Block[] {
  return Array.isArray(m.content) ? (m.content as Block[]) : [];
}

function textOf(m: Msg): string {
  if (typeof m.content === "string") {
    return m.content;
  }
  return blocks(m)
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n");
}

function argPath(args: unknown): string {
  if (!args || typeof args !== "object") {
    return "";
  }
  const a = args as Record<string, unknown>;
  const p = a.path ?? a.file_path ?? a.filePath ?? a.file;
  return typeof p === "string" ? p : "";
}

function argTarget(args: unknown): string {
  const p = argPath(args);
  if (p) {
    return p;
  }
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const c = a.command ?? a.cmd ?? a.pattern ?? a.query ?? a.url;
  return typeof c === "string" ? c.replace(/\s+/g, " ").trim().slice(0, 80) : "";
}

export type TriedTool = { tool: string; target: string; outcome: "observed" | "failed" | "source" };

export type TurnEvidence = {
  /** Successful tool results that show the world, not program source. */
  observations: number;
  failed: number;
  sourceReads: number;
  /** Text written next to tool calls, with the observations made before it. */
  narration: Array<{ text: string; observationsBefore: number }>;
  /** Each tool result in order: what was called on what, and how it came back. */
  tried: TriedTool[];
};

/** Reads one turn: the messages after the prompt, in order. */
export function collectTurnEvidence(messages: readonly unknown[]): TurnEvidence {
  const calls = new Map<string, { name: string; path: string; target: string }>();
  const e: TurnEvidence = { observations: 0, failed: 0, sourceReads: 0, narration: [], tried: [] };
  for (const raw of messages) {
    const m = (raw ?? {}) as Msg;
    if (m.role === "assistant") {
      const bs = blocks(m);
      const toolCalls = bs.filter((b) => b?.type === "toolCall" || b?.type === "tool_use");
      for (const c of toolCalls) {
        if (typeof c.id === "string") {
          calls.set(c.id, {
            name: String(c.name ?? ""),
            path: argPath(c.arguments),
            target: argTarget(c.arguments),
          });
        }
      }
      const text = textOf(m).trim();
      if (toolCalls.length > 0 && text) {
        e.narration.push({ text, observationsBefore: e.observations });
      }
    } else if (m.role === "toolResult") {
      const call = typeof m.toolCallId === "string" ? calls.get(m.toolCallId) : undefined;
      const name = String(m.toolName ?? call?.name ?? "").toLowerCase();
      let outcome: TriedTool["outcome"];
      if (m.isError === true || FAILED_RESULT_RE.test(textOf(m))) {
        e.failed += 1;
        outcome = "failed";
      } else if (name === "read" && SOURCE_FILE_RE.test(call?.path ?? "")) {
        e.sourceReads += 1;
        outcome = "source";
      } else {
        e.observations += 1;
        outcome = "observed";
      }
      e.tried.push({ tool: name || "tool", target: call?.target ?? "", outcome });
    }
  }
  return e;
}

/** Before a state word these make it a condition, not a report: "if the date is not fixed yet". */
const CONDITION_RE = /\b(?:if|whether|when|once|unless|until|in case)\b/i;

/**
 * FORK 2026-12-21: questions, conditions and "nothing was sent" are not status reports. Live on
 * 65329c5782a, fresh turn 6: a correct two-sentence email was flagged for a condition inside the draft
 * and for saying nothing was sent, and code then replaced it with "could not check".
 */
export function statesSomething(text: string): boolean {
  const sentences = text.match(/[^.!?\n]+[.!?]*/g) ?? [];
  return sentences.some(
    (sentence) =>
      !/\?\s*$/.test(sentence) &&
      sentence.split(/[,;:]/).some((clause) => {
        const m = STATE_CLAIM_RE.exec(clause);
        return m !== null && !CONDITION_RE.test(clause.slice(0, m.index));
      }),
  );
}

/**
 * FORK 2026-12-21: a turn owes an observation when it tried to look, or when a job wrote its prompt (a
 * sweep, a wake). A typed prompt answered with no tool call is mostly a definition, a translation or a
 * text to write, where state words describe no state of ours: 10 of 30 such Qwen4 answers were flagged,
 * and live a correct watt-hour definition was withdrawn. Blind spot: a typed status question answered
 * without looking. CHANGE: judge those too once one is seen; 0 of the 26 no-tool answers on file is one.
 */
function owesObservation(evidences: readonly TurnEvidence[], machinePrompt: boolean): boolean {
  return machinePrompt || evidences.some((e) => e.tried.length > 0);
}

/**
 * Why the turn's report is not backed by its tool results, or null when it is (or states nothing).
 * `body` is the visible final answer without the spoken line.
 */
export function ungroundedStatus(
  e: TurnEvidence,
  body: string,
  machinePrompt: boolean,
): string | null {
  if (e.observations > 0 || !owesObservation([e], machinePrompt)) {
    return null;
  }
  if (statesSomething(body)) {
    return "answer";
  }
  return e.narration.some((n) => statesSomething(n.text)) ? "narration" : null;
}

/**
 * This attempt's evidence, or undefined when the turn cannot be cut out of the snapshot reliably
 * (no start index, or it does not land on the prompt, e.g. after a compaction swapped the snapshot).
 */
export function currentTurnEvidence(attempt: {
  messagesSnapshot?: readonly unknown[];
  currentAttemptMessageStart?: number;
}): TurnEvidence | undefined {
  const start = attempt.currentAttemptMessageStart;
  const all = attempt.messagesSnapshot;
  if (!all || typeof start !== "number" || start < 0 || start >= all.length) {
    return undefined;
  }
  if ((all[start] as Msg | undefined)?.role !== "user") {
    return undefined;
  }
  return collectTurnEvidence(all.slice(start + 1));
}

// FORK 2026-12-21. The one retry is not the end of the check. Live replay on 84beb4fd1bd: the retry
// admitted one unverified time, then reported a new state with nothing behind it, and the spent
// retry let it through. When the retried answer is still unsupported, code writes the answer.

/** Ungrounded across the whole run: no attempt observed anything, and the final answer states a status. */
export function ungroundedAfterRetry(
  evidences: readonly TurnEvidence[],
  body: string,
  machinePrompt: boolean,
): boolean {
  if (evidences.some((e) => e.observations > 0)) {
    return false;
  }
  const merged: TurnEvidence = {
    observations: 0,
    failed: 0,
    sourceReads: 0,
    narration: evidences.at(-1)?.narration ?? [],
    tried: evidences.flatMap((e) => e.tried),
  };
  return ungroundedStatus(merged, body, machinePrompt) !== null;
}

const OUTCOME_WORDS: Record<TriedTool["outcome"], string> = {
  observed: "answered",
  failed: "failed or was not found",
  source: "is program source, not the current status",
};

/** The answer code gives instead of an unsupported status report. */
export function groundingFallbackText(evidences: readonly TurnEvidence[]): string {
  const tried = evidences.flatMap((e) => e.tried);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const t of tried) {
    const key = `${t.tool}|${t.target}|${t.outcome}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    lines.push(`- ${t.tool}${t.target ? ` \`${t.target}\`` : ""}: ${OUTCOME_WORDS[t.outcome]}`);
  }
  return [
    "I could not check the current status in this turn, so I report none.",
    lines.length > 0
      ? `What I tried:\n${lines.join("\n")}`
      : "I made no tool call that could show it.",
    "Any status written above this message had no tool result behind it.",
  ].join("\n\n");
}

/** What replaces an earlier answer of the same run that reported an unsupported status. */
export const GROUNDING_WITHDRAWN_NOTE =
  "(Withdrawn: this answer reported a status that no tool result showed. The checked answer follows.)";
