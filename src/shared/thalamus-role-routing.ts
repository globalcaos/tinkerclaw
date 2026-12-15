import { toGptBoardKey } from "./gpt-runtime.js";
import {
  classifyTaskDomain,
  domainStrengthFor,
  THALAMUS_CHAT_FIRST_KEY,
  THALAMUS_PEERS,
} from "./thalamus-frontier.js";

export type ThalamusRole = "megachat" | "worker" | "slave";

export const THALAMUS_ROLE_PAIRS: Readonly<Record<ThalamusRole, readonly string[]>> = {
  megachat: [THALAMUS_CHAT_FIRST_KEY, THALAMUS_PEERS[1][1]],
  worker: THALAMUS_PEERS[0],
  slave: THALAMUS_PEERS[2],
};

const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function taskEffort(promptText: string): "low" | "medium" | "high" {
  const task = promptText.slice(0, 4_000);
  if (
    /\b(root cause|multi[- ]step|architecture|trade[- ]offs?|prove|concurrency|regression|migrate|debug|audit)\b/i.test(
      task,
    )
  ) {
    return "high";
  }
  if (
    /^\s*(reply|list|format|count|extract|look up|convert|check status|summari[sz]e)\b/i.test(
      task,
    ) &&
    task.length < 400
  ) {
    return "low";
  }
  return "medium";
}

type RoleCandidate = {
  key: string;
  effort: string;
  headroom?: number;
  strength?: number;
  /** Supply pace (`SupplyState.shadow` with a binding window): negative = behind an even pace to reset. */
  pace?: number;
};

/** The task strength one full unit of room may trade (10 percentile points); in paced mode, the gap strength must beat. */
export const ROLE_STRENGTH_TRADE = 0.1;

/** Candidates must already pass account eligibility, allowlist and cooling. Never widen the role pair. */
export function rankRoleRoutes<T extends RoleCandidate>(input: {
  role: ThalamusRole;
  promptText: string;
  candidates: readonly T[];
  /** The model of the bias row in force (2026-12-13); it leads when it can run. */
  preferredKey?: string;
  /** That row's effort: the preferred model runs at it when a rung exists, else at the nearest. */
  preferredEffort?: string;
  /**
   * PACE (2026-12-13 13:39, the owner extended the cron pace rule to ticket chats and workers; mega-chats stay on
   * the slider row). Ticket chats and spawned workers choose inside the pair by pace, not raw headroom: the member
   * whose supply is furthest behind its even pace before reset wins, unless the task-strength gap is larger than
   * `ROLE_STRENGTH_TRADE`. The preferred row no longer leads by right; its effort still applies to its model.
   * With any member's pace unknown the old rule decides in full: the row leads, then strength + headroom.
   */
  paced?: boolean;
}): T[] {
  const domain = classifyTaskDomain(input.promptText);
  const effort = EFFORTS.indexOf(taskEffort(input.promptText));
  const rowEffort = input.preferredEffort ? EFFORTS.indexOf(input.preferredEffort) : -1;
  const pair = [
    ...new Set([
      ...(input.preferredKey ? [input.preferredKey] : []),
      ...THALAMUS_ROLE_PAIRS[input.role],
    ]),
  ];
  const score = (c: T) => c.strength ?? domainStrengthFor(toGptBoardKey(c.key), domain)?.p;
  const room = (c: T) =>
    c.headroom != null && Number.isFinite(c.headroom)
      ? Math.min(1, Math.max(0, c.headroom))
      : undefined;
  const distance = (c: T) => {
    const level = EFFORTS.indexOf(c.effort);
    const target =
      rowEffort >= 0 && toGptBoardKey(c.key) === input.preferredKey ? rowEffort : effort;
    return level < 0 ? EFFORTS.length : Math.abs(level - target);
  };
  const peers = pair.flatMap((key) => {
    const best = input.candidates
      .filter((c) => toGptBoardKey(c.key) === key)
      .sort(
        (a, b) =>
          distance(a) - distance(b) || EFFORTS.indexOf(a.effort) - EFFORTS.indexOf(b.effort),
      )[0];
    return best ? [best] : [];
  });
  const pace = (c: T) => (c.pace != null && Number.isFinite(c.pace) ? c.pace : undefined);
  // Pace decides only when every member's pace is known; otherwise the old rule holds in full, row lead included.
  const usePace = Boolean(input.paced) && peers.every((c) => pace(c) !== undefined);
  return peers.sort((a, b) => {
    if (!usePace) {
      if (toGptBoardKey(a.key) === input.preferredKey) return -1;
      if (toGptBoardKey(b.key) === input.preferredKey) return 1;
    }
    const sa = score(a),
      sb = score(b),
      ha = room(a),
      hb = room(b);
    // Compare benchmark strength only when both sides were measured. A 100-point
    // headroom difference can trade at most 10 percentile points of task strength.
    const strength = sa != null && sb != null ? sb - sa : 0;
    const pa = pace(a),
      pb = pace(b);
    if (usePace && pa != null && pb != null && pa !== pb) {
      if (Math.abs(strength) > ROLE_STRENGTH_TRADE) return strength;
      return pa - pb;
    }
    const headroom = ha != null && hb != null ? (hb - ha) * ROLE_STRENGTH_TRADE : 0;
    return (
      strength + headroom || pair.indexOf(toGptBoardKey(a.key)) - pair.indexOf(toGptBoardKey(b.key))
    );
  });
}
