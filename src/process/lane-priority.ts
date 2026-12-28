/**
 * FORK 2026-12-11: who a queued run is for. A freed slot of a global lane goes to the lowest number, first come
 * first served within one number (command-queue.ts pickNext). Before, every lane was strict FIFO: on the Pi the
 * shared `sessions` lane (8 slots) queued 66 times in six hours (p50 127 s, max 590 s), and the owner's mega-chat
 * prompts waited behind tickets and reflection runs. The class of a run comes from its session key
 * (embedded-agent-runner/run-priority.ts).
 *
 * Its own module, not command-queue.ts: test harnesses mock command-queue.js with a few functions, and a run's
 * class must still resolve under those mocks (compact.hooks.harness.ts, run.overflow-compaction.harness.ts).
 * Spec: jarvis-icu docs/superpowers/specs/2026-12-11-pi-load-arrangement-design.md.
 */
export const LanePriority = {
  /** The owner's own chats: the home chat and each area's root chat (the mega-chats). */
  Owner: 0,
  /** Any other chat; the default, so an enqueue that names no priority keeps the old order. */
  Normal: 1,
  /** Tickets and subagents: work the owner handed off. */
  Background: 2,
  /** Reflection, explain and other side runs. */
  Side: 3,
} as const;

/**
 * FORK 2026-12-22 (bug-log `aged-ticket-beats-owner-prompt`): the prompt keys an agent sends into a chat (a ticket's
 * wake, a longjob wake, a reminder, a background result, a ticket prompt, a subagent report), as opposed to what the
 * owner typed or tapped. Run priority demotes such a run from Owner to Normal (embedded-agent-runner/run-priority.ts);
 * the follow-up queue starts an owner item before them (auto-reply/reply/queue/drain.ts). A key this list does not
 * name is treated as the owner's: an unknown source is never demoted.
 *
 * 2026-12-27 (t-mxx0ssfqazlu s19): three machine keys were missing and passed as his: the bridge's usage-limit wake
 * (`limit-resume-<chat>-<ms>`, limit-resume.ts), `lane-watch-` (named by the s17 review; no producer found on
 * the Pi on 12-27, kept because no owner key can start with it) and a Fractal turn
 * (`fractal-<P>`, e.g. `fractal-wake-agent:…`, side-run-governor.ts). After a restart such an entry no longer hands
 * itself over at once as an owner prompt (gateway/prompt-ledger-replay.ts); it keeps the idle wait.
 */
const AGENT_WAKE_KEY =
  /^(wake-|reminder-|longjob-|bg-turn-|ticket-|announce:|limit-resume-|lane-watch-|fractal-)/;

export function isAgentWakeKey(key: string | undefined): boolean {
  return typeof key === "string" && AGENT_WAKE_KEY.test(key);
}

/**
 * FORK 2026-12-24 (s17 review round 2, §3): a follow-up run has a fresh UUID run id (auto-reply/reply/followup-runner.ts), which kept
 * Owner for a queued agent wake in the owner's chat. The key whose source ranks it: its first prompt key when every
 * prompt it answers is an agent's; none when one of them is the owner's (the run keeps Owner) or it names none.
 */
export function followupPriorityKey(promptKeys: readonly string[]): string | undefined {
  return promptKeys.length > 0 && promptKeys.every(isAgentWakeKey) ? promptKeys[0] : undefined;
}
