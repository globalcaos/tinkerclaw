/**
 * FORK 2026-12-13 (standing jobs: an area's hourly job joins its Auto-remind, and every mega-chat
 * is checked for the same mechanism): no cron job posts into a mega-chat root. Two hourly jobs did (in two areas) and drew a long
 * green block every hour; an area's recurring job now lives in its Auto-remind standing job
 * (`<state dir>/data/megachat-reminder.d/<area>.md`, extensions/tinkerclaw-megachat/lib/megachat-reminder.mjs), which
 * obeys the area's one switch, its interval and the night window.
 *
 * FOR: cron.add and cron.update (server-methods/cron.ts) refuse a job that would RUN in a root: enabled and aimed at
 * it. A disabled job passes, so pausing one (`enabled: false`) always works and a disabled one-shot is exempt.
 * DERIVED: roots are the area book's (tab-chain-contract.ts loadAreaView, the reading every gateway path shares).
 * CHANGE: a new way for a job to reach a chat (another target form) must be added here, or it slips past.
 */
import { canonKey, defaultUiStatePath, loadAreaView } from "../gateway/tab-chain-contract.js";

type GuardedJob = { enabled?: unknown; sessionTarget?: unknown; sessionKey?: unknown };

/** The refusal for a job that would run in a mega-chat root, undefined when it may stand. */
export function megaChatRootRefusal(
  job: GuardedJob,
  statePath: string = defaultUiStatePath(),
): string | undefined {
  if (job.enabled === false) {
    return undefined;
  }
  const target = typeof job.sessionTarget === "string" ? job.sessionTarget.trim() : "";
  const raw = target.startsWith("session:")
    ? target.slice("session:".length)
    : target === "current" && typeof job.sessionKey === "string"
      ? job.sessionKey
      : "";
  if (!raw.trim()) {
    return undefined;
  }
  const key = canonKey(raw);
  const view = loadAreaView(statePath);
  if (!view) {
    return undefined;
  }
  for (const [area, root] of view.roots) {
    if (root === key) {
      return (
        `refused: ${key} is the root chat of the "${area}" mega-chat; use the area's Auto-remind standing job ` +
        `(data/megachat-reminder.d/${area}.md, sent on the area's Auto-remind interval) instead of a cron job`
      );
    }
  }
  return undefined;
}
