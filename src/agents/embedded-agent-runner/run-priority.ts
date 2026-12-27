import fs from "node:fs";
import {
  type AreaView,
  canonKey,
  defaultUiStatePath,
  isTicketOf,
  loadAreaView,
  rootAreaOf,
} from "../../gateway/tab-chain-contract.js";
// Not from command-queue.js: harnesses mock that module with a few functions (lane-priority.ts says why).
import { isAgentWakeKey, LanePriority } from "../../process/lane-priority.js";

/**
 * FORK 2026-12-11: the lane priority of a run, from its session key.
 *
 * FOR: a freed slot in the shared `sessions` and `main` lanes goes to the chat the owner reads first. On the Pi
 *      (2026-12-11) the `sessions` lane queued 66 times in six hours, p50 127 s, max 590 s; the owner's mega-chat
 *      prompts waited 340-480 s behind tickets, wakes and reflection runs.
 * HOW: Owner = the home chat and each area's root chat (the mega-chats, `areas:book`.roots); Background = a ticket
 *      of a root (isTicketOf) or a subagent; Side = reflection and temp runs (fractal, Jev explain); Normal = the rest.
 *      The same reading as the chat contract (tab-chain-contract.ts), and the Pi's governor uses it for CPU weights
 *      (workspace scripts/pi-gov/work_class.py).
 * CHANGE: a new kind of side run whose key matches none of these lands in Normal: never favoured, never starved.
 * Spec: jarvis-icu docs/superpowers/specs/2026-12-11-pi-load-arrangement-design.md.
 */

const HOME_CHAT_KEY = "agent:main:main";

let cached: { path: string; mtimeMs: number; view: AreaView | null } | undefined;

/** The area view, parsed again only when the desk file changes (a run start must not parse it every time). */
function currentAreaView(statePath: string): AreaView | null {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(statePath).mtimeMs;
  } catch {
    cached = { path: statePath, mtimeMs: -1, view: null };
    return null;
  }
  if (cached && cached.path === statePath && cached.mtimeMs === mtimeMs) {
    return cached.view;
  }
  const view = loadAreaView(statePath);
  cached = { path: statePath, mtimeMs, view };
  return view;
}

/**
 * Never throws: it runs at the start of every turn and every compaction, so a bad desk file or a partial module
 * must cost the run its place in the queue (Normal), never the run itself.
 */
export function resolveRunPriority(
  sessionKey: string | undefined,
  statePath?: string,
  runId?: string,
): number {
  try {
    const priority = classifyRun(sessionKey, statePath ?? defaultUiStatePath());
    return priority === LanePriority.Owner && isAgentWakeRun(runId)
      ? LanePriority.Normal
      : priority;
  } catch {
    return LanePriority.Normal;
  }
}

/**
 * FORK 2026-12-22 (bug-log `aged-ticket-beats-owner-prompt`, step 2): a run an agent started in one of the owner's
 * chats (a ticket's wake, a longjob wake, a reminder, a background result, a subagent report) is not his prompt and
 * ranks Normal; only what he typed or tapped keeps the Owner class and the reserve. 16:48-22:30 that day the
 * mega-chats ran 58 agent wakes against 8 typed prompts, and the wakes held the reserved slot he was waiting for.
 * A run id the list does not name keeps Owner: an unknown source is never demoted (process/lane-priority.ts).
 */
function isAgentWakeRun(runId: string | undefined): boolean {
  return isAgentWakeKey(runId);
}

function classifyRun(sessionKey: string | undefined, statePath: string): number {
  const raw = sessionKey?.trim() ?? "";
  if (!raw) {
    return LanePriority.Normal;
  }
  if (raw.startsWith("temp:") || raw.includes(":temp:") || raw.includes(":fractal:")) {
    return LanePriority.Side;
  }
  const key = canonKey(raw);
  if (key === HOME_CHAT_KEY) {
    return LanePriority.Owner;
  }
  if (key.includes(":subagent:")) {
    return LanePriority.Background;
  }
  const view = currentAreaView(statePath);
  if (!view) {
    return LanePriority.Normal;
  }
  if (rootAreaOf(view, key) !== null) {
    return LanePriority.Owner;
  }
  for (const root of view.roots.values()) {
    if (isTicketOf(view, key, root)) {
      return LanePriority.Background;
    }
  }
  return LanePriority.Normal;
}

export function resetRunPriorityCacheForTest(): void {
  cached = undefined;
}
