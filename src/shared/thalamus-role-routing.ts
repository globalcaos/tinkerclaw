import { toGptBoardKey } from "./gpt-runtime.js";
import { taskCostLead, type TaskCostClass } from "./rel-cost-table.js";
import { isCodeWork, quotaShareOn } from "./thalamus-code-rule.js";
import {
  classifyTaskDomain,
  domainStrengthFor,
  THALAMUS_CHAT_FIRST_KEY,
  THALAMUS_PEERS,
} from "./thalamus-frontier.js";
import { rankByShare, type QuotaOutlook } from "./thalamus-quota-share.js";
import type { SupplyId } from "./thalamus-supply.js";

export type ThalamusRole = "megachat" | "worker" | "slave";

const OPUS = THALAMUS_PEERS[0][0];
const SONNET = THALAMUS_PEERS[2][0];
const ASTRA = THALAMUS_PEERS[1][1];

export const THALAMUS_ROLE_PAIRS: Readonly<Record<ThalamusRole, readonly string[]>> = {
  megachat: [THALAMUS_CHAT_FIRST_KEY, ASTRA],
  worker: [OPUS, ASTRA],
  slave: [SONNET, ASTRA],
};

/**
 * ROLE LEADS (2026-12-21 13:53, owner order: every chat but the mega-chats goes to Astra at max thinking, Opus stays
 * the supervisor in the mega-chats). A lead is a HEAD START in the quota share (`thalamus-quota-share.ts`), not a
 * right: when the lead's subscription would run dry before its reset, the pair's other side takes the work, early.
 * Mega-chats have no role lead; the picker's bias row leads them. (2026-12-16 to 12-21: workers Opus, slaves Sonnet,
 * and the lead ran while it could, which emptied three Claude weeks while ChatGPT stood at 12 %.)
 */
export const THALAMUS_ROLE_LEAD: Readonly<Partial<Record<ThalamusRole, string>>> = {
  worker: ASTRA,
  slave: ASTRA,
};

const SONNET_56 = "claude-code/claude-sonnet-5-6";
const LUNA = "openai-codex/gpt-6-luna";
const HAIKU = "claude-code/claude-haiku-5-5";

export type TaskRoute = { kind: TaskCostClass; pair: readonly string[]; lead: string };

/**
 * Auto only. The caller retains explicit selections and passes the sticky code mark.
 * Small models need one closed instruction with its source inline. No file writes,
 * external actions, follow-ups or open-ended judgement. A retry gets the strong pair.
 * Undo: OPENCLAW_THALAMUS_TASK_COST=off restores both old role pairs and leads.
 */
export function taskRoute(
  role: ThalamusRole,
  prompt: string,
  opts: { code?: boolean; writes?: readonly string[]; previousModel?: string } = {},
): TaskRoute | undefined {
  if (
    role === "megachat" ||
    !quotaShareOn() ||
    (typeof process !== "undefined" && process.env.OPENCLAW_THALAMUS_TASK_COST === "off")
  )
    return;
  const route = (kind: TaskCostClass, pair: readonly string[], lead = ASTRA): TaskRoute => ({
    kind,
    pair,
    lead: taskCostLead(kind, pair, lead),
  });
  const strong = THALAMUS_ROLE_PAIRS.worker;
  if (opts.code || isCodeWork(prompt, opts)) return route("code", strong);
  const text = prompt.trim();
  if (
    // A managed re-pick has the original model but may not have the declared writes.
    (opts.previousModel && strong.includes(toGptBoardKey(opts.previousModel))) ||
    opts.writes?.length ||
    /\b(retry|try again|failed|wrong|low confidence|uncertain|review|verify|audit|design|debug|implement|script|code|patch|execute|deploy|publish|send|run|tool|research|investigate|plan|decide)\b/i.test(
      text,
    )
  ) {
    return route("long", strong);
  }
  const supplied = text.length <= 4000 && /^([^:\n]{1,100}):\s*(\S[\s\S]*)$/.exec(text);
  if (supplied) {
    const instruction = supplied[1]!.trim();
    if (
      /^(?:count (?:the )?(?:lines|words|rows)|sort (?:the )?(?:lines|names|list)(?: alphabetically)?|extract (?:the )?(?:dates|emails?|email addresses|numbers)|(?:re)?format (?:the )?(?:json|csv))$/i.test(
        instruction,
      )
    ) {
      return route("scan", [HAIKU, LUNA], HAIKU);
    }
    if (
      /^(?:summari[sz]e|translate)(?: (?:this|the following)(?: text)?)?(?: (?:to|into) [a-z]+)?$/i.test(
        instruction,
      )
    ) {
      return route("short", [SONNET_56, ASTRA]);
    }
  }
  return role === "slave" ? route("helper", [SONNET_56, ASTRA]) : route("long", strong);
}

/** The pair a role draws on now: the one above, or the pair of 2026-12-08 with the share switched off. */
export function rolePair(role: ThalamusRole): readonly string[] {
  if (quotaShareOn() || role === "megachat") return THALAMUS_ROLE_PAIRS[role];
  return role === "worker" ? THALAMUS_PEERS[0] : THALAMUS_PEERS[2];
}

/** The role's lead now; with the share off, Opus for workers and Sonnet for slaves, as from 2026-12-16. */
export function roleLead(role: ThalamusRole): string | undefined {
  if (quotaShareOn()) return THALAMUS_ROLE_LEAD[role];
  return role === "worker" ? OPUS : role === "slave" ? SONNET : undefined;
}

/** Astra always thinks at max on Auto (owner, 2026-12-21), except as the picker's row, which keeps the row's effort. */
export const THALAMUS_FIXED_EFFORT: Readonly<Record<string, string>> = { [ASTRA]: "max" };

/**
 * The effort of a fallback model when Thalamus chose the turn's effort: Astra's max belongs to Astra, so a turn that
 * moves to Opus runs it at medium, and a turn that moves to Astra runs at max. A level the owner pinned stays.
 */
export function fallbackThinkLevel<T extends string | undefined>(input: {
  thinkSource?: string;
  thinkLevel: T;
  primaryKey: string;
  key: string;
}): T {
  const from = toGptBoardKey(input.primaryKey);
  const to = toGptBoardKey(input.key);
  if (input.thinkSource !== "thalamus" || from === to) return input.thinkLevel;
  const fixed = THALAMUS_FIXED_EFFORT[to];
  if (fixed) return fixed as T;
  return THALAMUS_FIXED_EFFORT[from] === input.thinkLevel ? ("medium" as T) : input.thinkLevel;
}

/** A Claude model of a role pair may run on paid extra usage, always after every model with subscription room. */
export function mayUseClaudeExtra(key: string, leadKey?: string): boolean {
  const board = toGptBoardKey(key);
  return board === leadKey || board === OPUS || board === SONNET;
}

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
  /** Could run only on paid extra usage: ranked after every model with subscription room (owner, 2026-12-21). */
  extraUsage?: boolean;
};

/** The task strength one full unit of room may trade (10 percentile points). */
export const ROLE_STRENGTH_TRADE = 0.1;

/** Candidates must already pass account eligibility, allowlist and cooling. Never widen the role pair. */
export function rankRoleRoutes<T extends RoleCandidate>(input: {
  role: ThalamusRole;
  promptText: string;
  candidates: readonly T[];
  /** The models this unit may run on, when it is not the role's pair (a code unit). */
  pair?: readonly string[];
  /** The lead: the bias row's model (mega-chats) or the role lead. */
  preferredKey?: string;
  /** The picker row in force: its model runs at its effort when a rung exists, else at the nearest. */
  rowKey?: string;
  preferredEffort?: string;
  /**
   * QUOTA SHARE (2026-12-21): with it, strength, room to reset and the lead's head start decide together
   * (`thalamus-quota-share.ts`). Without it the preferred key leads whenever it can run (mega-chats).
   */
  share?: { outlooks: ReadonlyMap<SupplyId, QuotaOutlook>; warmKey?: string };
}): T[] {
  const domain = classifyTaskDomain(input.promptText);
  const effort = EFFORTS.indexOf(taskEffort(input.promptText));
  const rowEffort = input.preferredEffort ? EFFORTS.indexOf(input.preferredEffort) : -1;
  const rowKey = input.rowKey ?? input.preferredKey;
  const pair = [
    ...new Set([
      ...(input.preferredKey ? [input.preferredKey] : []),
      ...(input.pair ?? rolePair(input.role)),
    ]),
  ];
  const score = (c: T) => c.strength ?? domainStrengthFor(toGptBoardKey(c.key), domain)?.p;
  const room = (c: T) =>
    c.headroom != null && Number.isFinite(c.headroom)
      ? Math.min(1, Math.max(0, c.headroom))
      : undefined;
  const targetFor = (key: string): number => {
    const fixed = THALAMUS_FIXED_EFFORT[key];
    if (rowEffort >= 0 && key === rowKey && !(input.share && fixed)) return rowEffort;
    return fixed ? EFFORTS.indexOf(fixed) : effort;
  };
  const distance = (c: T) => {
    const level = EFFORTS.indexOf(c.effort);
    return level < 0 ? EFFORTS.length : Math.abs(level - targetFor(toGptBoardKey(c.key)));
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
  if (input.share) {
    return rankByShare({
      candidates: peers,
      promptText: input.promptText,
      ...(input.preferredKey ? { leadKey: input.preferredKey } : {}),
      ...input.share,
    }).map((r) => r.candidate);
  }
  return peers.sort((a, b) => {
    const paid = Number(Boolean(a.extraUsage)) - Number(Boolean(b.extraUsage));
    if (paid) return paid;
    if (toGptBoardKey(a.key) === input.preferredKey) return -1;
    if (toGptBoardKey(b.key) === input.preferredKey) return 1;
    const sa = score(a),
      sb = score(b),
      ha = room(a),
      hb = room(b);
    // Compare benchmark strength only when both sides were measured. A 100-point
    // headroom difference can trade at most 10 percentile points of task strength.
    const strength = sa != null && sb != null ? sb - sa : 0;
    const headroom = ha != null && hb != null ? (hb - ha) * ROLE_STRENGTH_TRADE : 0;
    return (
      strength + headroom || pair.indexOf(toGptBoardKey(a.key)) - pair.indexOf(toGptBoardKey(b.key))
    );
  });
}
