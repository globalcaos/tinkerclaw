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
