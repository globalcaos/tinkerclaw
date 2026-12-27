/**
 * FORK 2026-12-25 (bug-log `subagent-cut-by-restart-parent-not-told`) — the chat that started a sub-agent
 * learns when a gateway restart cut it.
 *
 * A boot ends every sub-agent run the last gateway had in flight and announces it as cut (owner,
 * 2026-11-14: the restart ends it, the parent dispatches again). That announce goes to the run's
 * `requesterSessionKey`. A headless spawn (openclaw-spawn-subagent.mjs, fork.subagents.spawn without a
 * parent) has the synthetic requester `agent:main:orchestrator`, so the announce ran as a turn there and
 * the chat that waited for the work heard nothing (12-25 13:41: seven children cut, all seven announced to
 * the orchestrator key, one waiter lost two hours). A run whose session row was gone was not announced at
 * all. This sends one message per chat, on the `chat.send` lane every working wake uses (longjob,
 * unprompted-turn), naming each cut child.
 */
import crypto from "node:crypto";
import { isSubagentSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { HEADLESS_REQUESTER_SUFFIX } from "./headless-requester-session-key.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export const RESTART_CUT_NOTICE_LABEL = "⟦AGENT:⚠ Restart cut⟧ ";

/** The tab-less sink headless spawns report to (`agent:<id>:orchestrator`), as in fork/chat-attribution.ts. */
function isHeadlessSink(key: string): boolean {
  return parseAgentSessionKey(key)?.rest === HEADLESS_REQUESTER_SUFFIX;
}

/** The gateway call the notice needs (the registry passes its own deps, tests a fake). */
export type RestartCutNoticeCall = (request: {
  method: string;
  params: Record<string, unknown>;
  timeoutMs?: number;
}) => Promise<unknown>;

/**
 * The chat to tell, or none. `announced`: the run gets the registry's own announce (to its requester).
 * - announced to a real chat or to a parent sub-agent: that announce tells it, nothing more to send.
 * - announced to a requester that is not the chat it shows under (a headless spawn): the chat.
 * - not announced (its session row was gone): the chat, else the requester when it is a chat. Never a
 *   parent sub-agent or the headless sink: a `chat.send` there starts a run the registry does not know,
 *   in the cut session of the parent — the resume a restart must not make (owner, 2026-11-14). A cut
 *   parent sub-agent is reported to its own chat.
 */
export function restartCutNoticeTarget(
  run: Pick<SubagentRunRecord, "chatSessionKey" | "requesterSessionKey">,
  announced: boolean,
): string | undefined {
  const chat = run.chatSessionKey?.trim() || undefined;
  const requester = run.requesterSessionKey?.trim() || undefined;
  if (!announced) {
    if (chat) {
      return chat;
    }
    if (!requester || isSubagentSessionKey(requester) || isHeadlessSink(requester)) {
      return undefined;
    }
    return requester;
  }
  if (!chat || chat === requester || (requester && isSubagentSessionKey(requester))) {
    return undefined;
  }
  return chat;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function clockTime(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return "?";
  }
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function buildRestartCutNotice(runs: SubagentRunRecord[]): string {
  const lines = runs.map((run) => {
    const label = run.label?.trim() || "(no label)";
    return `- ${label}: ${run.childSessionKey}, run ${run.runId}, started ${clockTime(run.startedAt ?? run.createdAt)}. Task: ${clip(run.task ?? "", 300)}`;
  });
  const count = runs.length === 1 ? "1 sub-agent" : `${runs.length} sub-agents`;
  return (
    `${RESTART_CUT_NOTICE_LABEL}The gateway restart cut ${count} this chat started, before ${runs.length === 1 ? "it" : "they"} finished. ` +
    `A restart does not resume a sub-agent: dispatch again any work you still need, and stop waiting for ${runs.length === 1 ? "its" : "their"} report.\n` +
    lines.join("\n")
  );
}

const NOTICE_ATTEMPTS = 3;
const NOTICE_RETRY_MS = 10_000;

/**
 * Send one notice per chat. The idempotency key is fixed by the chat and its cut runs, so a retry or a
 * second release cannot start a second turn. Returns the chats the gateway accepted.
 */
export async function sendRestartCutNotices(params: {
  runs: Array<{ run: SubagentRunRecord; announced: boolean }>;
  call: RestartCutNoticeCall;
  warn?: (message: string) => void;
  info?: (message: string) => void;
}): Promise<string[]> {
  const byChat = new Map<string, SubagentRunRecord[]>();
  for (const { run, announced } of params.runs) {
    const target = restartCutNoticeTarget(run, announced);
    if (!target) {
      if (!announced) {
        params.info?.(
          `[subagent-restore] run=${run.runId} child=${run.childSessionKey} was cut with no chat to tell (requester ${run.requesterSessionKey}); its parent's own cut report covers it`,
        );
      }
      continue;
    }
    const list = byChat.get(target) ?? [];
    if (!list.some((r) => r.runId === run.runId)) {
      list.push(run);
    }
    byChat.set(target, list);
  }
  const told: string[] = [];
  for (const [sessionKey, runs] of byChat) {
    const runIds = runs.map((r) => r.runId).toSorted();
    const idempotencyKey = `restart-cut:${crypto
      .createHash("sha256")
      .update(`${sessionKey}\n${runIds.join("\n")}`)
      .digest("hex")
      .slice(0, 24)}`;
    const message = buildRestartCutNotice(runs);
    for (let attempt = 1; attempt <= NOTICE_ATTEMPTS; attempt++) {
      try {
        await params.call({
          method: "chat.send",
          params: { sessionKey, message, idempotencyKey },
          timeoutMs: 30_000,
        });
        told.push(sessionKey);
        params.info?.(
          `[subagent-restore] told ${sessionKey} that the restart cut ${runs.length} sub-agent(s): ${runIds.join(", ")}`,
        );
        break;
      } catch (err) {
        params.warn?.(
          `[subagent-restore] restart-cut notice to ${sessionKey} failed (attempt ${attempt}/${NOTICE_ATTEMPTS}): ${err instanceof Error ? err.message : String(err)}`,
        );
        if (attempt < NOTICE_ATTEMPTS) {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, NOTICE_RETRY_MS);
            t.unref?.();
          });
        }
      }
    }
  }
  return told;
}
