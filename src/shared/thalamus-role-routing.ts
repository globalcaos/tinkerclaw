import { toGptBoardKey } from "./gpt-runtime.js";
import { classifyTaskDomain, domainStrengthFor, THALAMUS_PEERS } from "./thalamus-frontier.js";

export type ThalamusRole = "megachat" | "worker" | "slave";

export const THALAMUS_ROLE_PAIRS: Readonly<Record<ThalamusRole, readonly string[]>> = {
  megachat: THALAMUS_PEERS[1],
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

type RoleCandidate = { key: string; effort: string; headroom?: number; strength?: number };

/** Candidates must already pass account eligibility, allowlist and cooling. Never widen the role pair. */
export function rankRoleRoutes<T extends RoleCandidate>(input: {
  role: ThalamusRole;
  promptText: string;
  candidates: readonly T[];
}): T[] {
  const domain = classifyTaskDomain(input.promptText);
  const effort = EFFORTS.indexOf(taskEffort(input.promptText));
  const pair = THALAMUS_ROLE_PAIRS[input.role];
  const score = (c: T) => c.strength ?? domainStrengthFor(toGptBoardKey(c.key), domain)?.p;
  const room = (c: T) =>
    c.headroom != null && Number.isFinite(c.headroom)
      ? Math.min(1, Math.max(0, c.headroom))
      : undefined;
  const distance = (c: T) => {
    const level = EFFORTS.indexOf(c.effort);
    return level < 0 ? EFFORTS.length : Math.abs(level - effort);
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
  return peers.sort((a, b) => {
    const sa = score(a),
      sb = score(b),
      ha = room(a),
      hb = room(b);
    // Compare benchmark strength only when both sides were measured. A 100-point
    // headroom difference can trade at most 10 percentile points of task strength.
    const strength = sa != null && sb != null ? sb - sa : 0;
    const headroom = ha != null && hb != null ? (hb - ha) * 0.1 : 0;
    return (
      strength + headroom || pair.indexOf(toGptBoardKey(a.key)) - pair.indexOf(toGptBoardKey(b.key))
    );
  });
}
