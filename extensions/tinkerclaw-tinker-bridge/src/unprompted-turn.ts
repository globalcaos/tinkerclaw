/**
 * FORK 2026-10-01 (TINKER_UI_DESIGN_BIBLE/bug-log.md [monitor-notify-idle-session-lost]) — a turn
 * the claude CLI starts ON ITS OWN, and the wake that brings it to the chat.
 *
 * When a background task (Bash `run_in_background`, a Workflow, a Task) ends, or a Monitor reports,
 * while no turn is open, the CLI (2.1.286, stream-json in and out) starts a turn by itself: a fresh
 * `init`, the model's answer, its own `result`. Nothing in the bridge listened between turns, so
 * that turn was dropped and a worker waiting on a job could not end its turn and be woken.
 *
 * Now the worker keeps such a turn (worker.ts, unpromptedTurn) and asks the owning chat for a run
 * with `chat.send`, the lane every working wake uses (longjob, wake-on-finish). The message carries
 * `[bg-turn <id>]`; the run it starts takes the kept turn (worker.takeUnpromptedTurn) and the
 * CLI is sent nothing, because it has already answered. The run is pinned to the worker's own
 * model, so a chat on Auto routing cannot hand the wake to a model outside the bridge.
 */
import { promptHead, stripPromptEnvelope } from "openclaw/plugin-sdk/fork-prompt-envelope";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { barePrompt } from "./bare-prompt.js";
import type {
  CcStreamStdoutAssistantMessage,
  CcStreamStdoutLine,
  CcStreamStdoutResult,
  CcStreamStdoutStreamEvent,
} from "./protocol.js";

const log = createSubsystemLogger("tinkerclaw-tinker-bridge");

/** A background task the CLI said had ended (its `task_notification`). */
export type TaskNotice = { taskId: string; status?: string; description?: string };

export type UnpromptedTurnInfo = {
  id: string;
  /** Tasks whose end the CLI announced just before the turn (a Monitor event announces none). */
  notices: TaskNotice[];
  /** Descriptions of the background tasks still running when the turn started. */
  liveTasks: string[];
};

export type UnpromptedWakeRequest = {
  sessionKey: string;
  message: string;
  model?: string;
  idempotencyKey: string;
};

export type UnpromptedWakeSender = (req: UnpromptedWakeRequest) => Promise<void>;

/** How the wake row opens (buildUnpromptedWakeMessage). */
const WAKE_LABEL = "⟦AGENT:⏱ Background⟧ ";
/** The rest of the row: one line, and the LAST marker on it is ours (a task's description can hold another). */
const ROW_TO_MARKER_RE = /^[^\n]*\[bg-turn (bgt-[a-z0-9-]+)\]/;
/** What queue mode "collect" puts in front of even a single prompt (src/auto-reply/reply/queue/drain.ts). */
const COLLECTED_SINGLE_RE =
  /^\[Queued messages while agent was busy\]\n\n---\nQueued #1(?: \(from [^\n]*\))?\n/;
/** The marks of a text that holds the words of other messages too (drain.ts; the runner's own join of an unanswered one). */
const OTHER_PROMPTS_RE =
  /^(?:Queued #2\b|\[Queue overflow\]|\[Queued user message that arrived while the previous turn )/m;
/** The idempotency key of a wake, which `chat.send` makes the id of the run it starts. */
const WAKE_RUN_PREFIX = "bg-turn-";

/**
 * The answer of a wake run that found nothing to take: a prompt already joined that turn (its
 * answer is in the turn above), or the worker stopped. Never empty: an empty answer would start
 * the runner's empty-response retry, which writes a prompt to the CLI.
 */
export const UNPROMPTED_TURN_GONE_TEXT =
  "No background answer to add: a prompt joined that turn, so its answer is in the turn above.";

/**
 * 2026-12-22 (bug-log `bg-wake-lost-as-answered`): the answer of a wake run whose kept turn is not
 * known to have been joined or taken: its worker stopped (a gateway restart, the CLI exited) or a
 * newer turn replaced it. The result is lost; the chat must hear that in plain words, never the
 * "already in the turn above" line, which the prompt ledger then settled as answered.
 */
export function unpromptedTurnLostText(wakeMessage: string): string {
  const what = /⟦AGENT:⏱ Background⟧\s*(.*?)\s*The answer below is/s.exec(wakeMessage)?.[1]?.trim();
  return `The background result was lost${what ? ` (${clip(what, 200)})` : ""}: the worker that held it stopped, for example in a gateway restart, before this chat could show it. Ask for it again.`;
}

/**
 * Ids of kept turns that a prompt joined or a run took, in this gateway process. Only these may
 * get UNPROMPTED_TURN_GONE_TEXT; any other missing turn is lost. Bounded: the oldest ids go first.
 */
const answeredTurns = new Set<string>();
const ANSWERED_TURNS_MAX = 500;

export function noteUnpromptedTurnAnswered(id: string): void {
  answeredTurns.delete(id);
  answeredTurns.add(id);
  if (answeredTurns.size > ANSWERED_TURNS_MAX) {
    const oldest = answeredTurns.values().next().value;
    if (oldest !== undefined) {
      answeredTurns.delete(oldest);
    }
  }
}

export function wasUnpromptedTurnAnswered(id: string): boolean {
  return answeredTurns.has(id);
}

/** Tests only: forget every answered turn. The set is module state, and it outlives a test (and a file: `isolate: false`). */
export function __resetAnsweredUnpromptedTurnsForTest(): void {
  answeredTurns.clear();
}

export function newUnpromptedTurnId(): string {
  return `bgt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * The id of the kept turn a wake run is for, or null for any other prompt.
 *
 * FORK 2026-12-22 (bug id quoted-wake-marker): a marker anywhere in the text used to count, so a prompt that quoted
 * one was answered with "no background answer" and never reached the CLI. A wake is now one of two things:
 *  - its own run (`runId`) with its own row in the text. The run id alone proves nothing: a prompt steered into that
 *    run comes back as a later round of it, with the same id.
 *  - for a wake that was queued (a random run id) or steered (no run id): the row and nothing else, inside the
 *    wrappers the gateway puts around any queued prompt.
 *
 * FORK 2026-12-22 (bug id queued-wake-behind-a-block): and the plugins put their blocks in front of every prompt, a queued
 * wake too. Nobody knows all of those blocks, so such a row counts only while a worker still keeps its turn (`isKept`).
 */
export function parseUnpromptedWakeMarker(
  text: string,
  runId?: string,
  isKept?: (id: string) => boolean,
): string | null {
  const at = text.indexOf(WAKE_LABEL);
  if (at < 0) {
    return null;
  }
  const named = ROW_TO_MARKER_RE.exec(text.slice(at))?.[1];
  if (named !== undefined && runId === WAKE_RUN_PREFIX + named) {
    return named;
  }
  const id = idOfRow(promptHead(text).replace(COLLECTED_SINGLE_RE, ""));
  if (id !== null || !isKept || OTHER_PROMPTS_RE.test(text)) {
    return id;
  }
  const behind = idOfRow(barePrompt(text));
  return behind !== null && isKept(behind) ? behind : null;
}

/** The id in a wake's row when the prompt is that row and nothing else. */
function idOfRow(prompt: string): string | null {
  if (!promptHead(prompt).startsWith(WAKE_LABEL)) {
    return null;
  }
  // Takes off what a plugin adds behind a prompt, and the label with the rest of the head.
  const row = stripPromptEnvelope(prompt);
  const marker = ROW_TO_MARKER_RE.exec(row);
  return marker && marker[0].length === row.length ? marker[1] : null;
}

function clip(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The visible row of the wake: an agent bubble (`⟦AGENT:…⟧`, as wake-on-finish writes them) that
 * says what woke the chat. The answer that follows is the CLI's own turn, replayed.
 */
export function buildUnpromptedWakeMessage(info: UnpromptedTurnInfo): string {
  let what: string;
  if (info.notices.length > 0) {
    what = info.notices
      .map((n) => `“${clip(n.description ?? n.taskId)}” ${n.status ?? "ended"}`)
      .join("; ");
    what = `Background task: ${what}.`;
  } else if (info.liveTasks.length > 0) {
    what = `A background watch reported: ${info.liveTasks.map((d) => `“${clip(d)}”`).join(", ")}.`;
  } else {
    what = "The worker went on by itself after its turn ended.";
  }
  return `${WAKE_LABEL}${what} The answer below is the one the worker gave on its own. [bg-turn ${info.id}]`;
}

async function sendThroughGateway(req: UnpromptedWakeRequest): Promise<void> {
  // Loopback call into this same gateway, like prefrontal's embed RPC. Imported on use: the
  // gateway client is heavy and most workers never wake on their own.
  const { callGateway } = await import("openclaw/plugin-sdk/testing");
  await callGateway({
    method: "chat.send",
    params: {
      sessionKey: req.sessionKey,
      message: req.message,
      ...(req.model ? { model: req.model } : {}),
      idempotencyKey: req.idempotencyKey,
    },
    timeoutMs: 30_000,
  });
}

let sender: UnpromptedWakeSender = sendThroughGateway;

/** Tests replace the gateway call; null restores it. */
export function setUnpromptedWakeSender(fn: UnpromptedWakeSender | null): void {
  sender = fn ?? sendThroughGateway;
}

const WAKE_ATTEMPTS = 4;
const WAKE_RETRY_MS = 15_000;

/**
 * Ask the owning chat for the run that takes this turn. A failed call is retried a few times (a
 * busy or restarting gateway); the idempotency key keeps a retry from starting a second run.
 */
export async function requestUnpromptedWake(params: {
  info: UnpromptedTurnInfo;
  openclawSessionKey: string | undefined;
  model: string | undefined;
  workerKey: string;
}): Promise<UnpromptedWakeRequest | undefined> {
  const { info, openclawSessionKey, workerKey } = params;
  if (!openclawSessionKey) {
    log.warn(
      `[unprompted-turn] ${info.id} on ${workerKey}: no chat session to wake; the turn stays with the worker`,
    );
    return undefined;
  }
  const model = params.model
    ? params.model.includes("/")
      ? params.model
      : `claude-code/${params.model}`
    : undefined;
  const req: UnpromptedWakeRequest = {
    sessionKey: openclawSessionKey,
    message: buildUnpromptedWakeMessage(info),
    ...(model ? { model } : {}),
    idempotencyKey: `${WAKE_RUN_PREFIX}${info.id}`,
  };
  for (let attempt = 1; attempt <= WAKE_ATTEMPTS; attempt++) {
    try {
      await sender(req);
      log.info(
        `[unprompted-turn] ${info.id} wake sent to ${openclawSessionKey} (attempt ${attempt}, model=${model ?? "session"})`,
      );
      return req;
    } catch (err) {
      log.warn(
        `[unprompted-turn] ${info.id} wake to ${openclawSessionKey} failed (attempt ${attempt}/${WAKE_ATTEMPTS}): ${err instanceof Error ? err.message : String(err)}`,
      );
      if (attempt < WAKE_ATTEMPTS) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, WAKE_RETRY_MS);
          t.unref?.();
        });
      }
    }
  }
  return undefined;
}

// Only the worker still holding this exact turn can attest to its answer. A joined
// turn, a monitor, or an archive match by description cannot make this receipt.
export function noteSilentBackgroundResult(
  wake: Promise<UnpromptedWakeRequest | undefined>,
  lines: readonly CcStreamStdoutLine[],
  result: CcStreamStdoutResult,
): void {
  if (
    result.subtype !== "success" ||
    result.is_error !== false ||
    result.num_turns !== 1 ||
    typeof result.session_id !== "string" ||
    !result.session_id ||
    result.result !== "NO_REPLY"
  ) {
    return;
  }
  let messageId: string | undefined;
  let streamId: string | undefined;
  let ended = false;
  let streamed = "";
  for (const [index, line] of lines.entries()) {
    if (
      !line ||
      typeof line !== "object" ||
      typeof line.type !== "string" ||
      ("parent_tool_use_id" in line && line.parent_tool_use_id != null) ||
      (line.session_id !== undefined && line.session_id !== result.session_id) ||
      line.type === "error" ||
      line.type === "user"
    ) {
      return;
    }
    if (index === 0) {
      if (line.type !== "system" || line.subtype !== "init" || !line.session_id) {
        return;
      }
    } else if (line.type === "system") {
      // Another task, notification or init makes this ambiguous.
      if (
        line.subtype !== "background_tasks_changed" ||
        !("tasks" in line) ||
        !Array.isArray(line.tasks) ||
        line.tasks.length
      ) {
        return;
      }
    }
    if (line.type === "assistant") {
      const { message } = line as CcStreamStdoutAssistantMessage;
      const content = message?.content;
      if (
        messageId ||
        !line.session_id ||
        message?.role !== "assistant" ||
        typeof message.id !== "string" ||
        !message.id ||
        !Array.isArray(content) ||
        content.length !== 1 ||
        content[0]?.type !== "text" ||
        content[0].text !== "NO_REPLY" ||
        (message.stop_reason != null && message.stop_reason !== "end_turn")
      ) {
        return;
      }
      messageId = message.id;
      ended ||= message.stop_reason === "end_turn";
    }
    if (line.type === "stream_event") {
      const event = (line as CcStreamStdoutStreamEvent).event;
      if (!event || event.type === "error" || !line.session_id) {
        return;
      }
      if (event.type === "message_start") {
        const id = (event.message as { id?: unknown } | undefined)?.id;
        if (messageId || streamId || typeof id !== "string" || !id) {
          return;
        }
        streamId = id;
      }
      if (!streamId) {
        return;
      }
      if (event.type === "content_block_start") {
        const block = event.content_block as { type?: string; text?: string } | undefined;
        if (block?.type !== "text" || block.text) {
          return;
        }
      }
      if (event.type === "content_block_delta") {
        if (event.delta?.type !== "text_delta" || typeof event.delta.text !== "string") {
          return;
        }
        streamed += event.delta.text;
      }
      if (event.type === "message_delta" && event.delta?.stop_reason != null) {
        if (event.delta.stop_reason !== "end_turn") {
          return;
        }
        ended = true;
      }
    }
  }
  if (
    !messageId ||
    !ended ||
    (streamId && streamId !== messageId) ||
    (streamed && streamed !== "NO_REPLY")
  ) {
    return;
  }
  // The result may beat chat.send's ack. Never block the worker or interrupt delivery.
  void wake
    .then((req) => {
      const record = (globalThis as Record<symbol, unknown>)[
        Symbol.for("openclaw.promptLedger.backgroundNoReply")
      ];
      if (req && typeof record === "function") {
        record(req);
      }
    })
    .catch((err) => log.warn(`[unprompted-turn] silent receipt unavailable: ${String(err)}`));
}
