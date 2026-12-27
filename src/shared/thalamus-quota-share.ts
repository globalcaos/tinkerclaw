// src/shared/thalamus-quota-share.ts
//
// QUOTA SHARE (2026-12-21, owner order): which model a worker chat, a ticket or a spawned worker runs on, weighed on
// three things at every choice:
//   1. what each model is MEASURED to be good at for this kind of work (domain-strength tables);
//   2. how much is left in EVERY window of EVERY seat of each subscription;
//   3. how long until each of them resets.
//
// WHAT IT IS FOR. "A role lead runs while it can" emptied one subscription in days while the other reset half full.
// Here the lead is a head start, not a right: a seat that will reset with much unused takes more work, and a seat that
// will run dry before its reset takes less EARLY, while it still has room.
//
// THE OUTLOOK is one number, `ratio`: the share that is left divided by the share of the window that is left.
//   1   = an even pace reaches the reset exactly;  2 = half of it would expire unused;  0.5 = dry halfway there.
// Several seats of one subscription (three Claude weeks) are one pool. The question for a pool is "how much can I draw
// until the next refill", so the ratio is taken at every coming reset and the tightest one counts: a full week that
// arrives on Thursday is no help on Monday.
//
// NOT PROOF OF ROOM: a missing window, a reset that has already passed, or a snapshot older than `STALE_MS` gives an
// UNKNOWN outlook. Unknown is scored a little under an even pace; it never earns the bonus of a seat with room.
//
// WHAT WOULD CHANGE IT. The owner's word on the lead; or the measured share per provider (scripts/thalamus-share-report.py)
// showing that one seat still runs dry while another resets unused: then move QUOTA_SLOPE, not the lead.
//
// PURE: no I/O, no clock, no config. `nowMs` is an argument.

import { toGptBoardKey } from "./gpt-runtime.js";
import { classifyTaskDomain, domainStrengthFor, type TaskDomain } from "./thalamus-frontier.js";
import { supplyOfKey, type SupplyId, type SupplyState } from "./thalamus-supply.js";

/** One seat's week, when a subscription has several seats. Percent used, 0-100. */
export type SeatWeek = { label?: string; usedPercent: number; resetAtMs?: number };

export type QuotaOutlook = {
  supply: SupplyId;
  /** Share left ÷ share of the time left, at the tightest coming reset. Undefined = unknown. */
  ratio?: number;
  /** What is left now, in weeks of one seat. */
  left?: number;
  seats?: number;
  /** The reset that binds, and when an unchanged pace would run dry (absent = it reaches the reset). */
  resetAtMs?: number;
  dryAtMs?: number;
  /** Why it is unknown, or that a short window is the one that binds. */
  note?: string;
};

export const STALE_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const WEEK_MS = 7 * DAY_MS;
/** A window shorter than a day only counts when it is this full: a 5-hour bucket refills by itself. */
export const SHORT_WINDOW_FROM = 0.8;

export function quotaOutlook(input: {
  supply: SupplyId;
  state: SupplyState | undefined;
  /** Every seat of this subscription, the live one included. Absent = the one seat in `state`. */
  seats?: readonly SeatWeek[];
  /** When the readings were taken. Absent = unknown age, read as fresh by the caller's choice. */
  readAtMs?: number;
  nowMs: number;
}): QuotaOutlook {
  const { supply, state, nowMs } = input;
  const unknown = (note: string): QuotaOutlook => ({ supply, note });
  if (!state || state.windows.length === 0) return unknown("no reading");
  if (input.readAtMs !== undefined && nowMs - input.readAtMs > STALE_MS)
    return unknown("old reading");

  const long = state.windows.filter((w) => (w.lengthMs ?? 0) >= DAY_MS);
  const week = long.reduce<(typeof long)[number] | undefined>(
    (tight, w) => (!tight || (w.pace ?? -1) > (tight.pace ?? -1) ? w : tight),
    undefined,
  );
  const usable = (input.seats ?? []).filter(
    (s) => Number.isFinite(s.usedPercent) && s.resetAtMs !== undefined && s.resetAtMs > nowMs,
  );
  const lengthMs = usable.length > 1 ? WEEK_MS : week?.lengthMs;
  const seats: SeatWeek[] =
    usable.length > 1
      ? usable
      : week && week.resetAtMs !== undefined && week.resetAtMs > nowMs
        ? [{ usedPercent: week.used * 100, resetAtMs: week.resetAtMs }]
        : [];
  if (seats.length === 0 || !lengthMs) return unknown("no coming reset in the reading");

  const roomOf = (s: SeatWeek) => Math.min(1, Math.max(0, 1 - s.usedPercent / 100));
  const left = seats.reduce((sum, s) => sum + roomOf(s), 0);
  const byReset = [...seats].sort((a, b) => (a.resetAtMs as number) - (b.resetAtMs as number));
  let ratio = Infinity;
  let resetAtMs = byReset[0].resetAtMs as number;
  byReset.forEach((seat, i) => {
    const at = seat.resetAtMs as number;
    // A seat that refilled before this reset brings its fresh week with it.
    const available = left + i;
    const even = (seats.length * (at - nowMs)) / lengthMs;
    const r = even > 0 ? available / even : Infinity;
    if (r < ratio) {
      ratio = r;
      resetAtMs = at;
    }
  });

  // How long it lasts at the pace of the window so far. Only for a window old enough to have a pace.
  let dryAtMs: number | undefined;
  const used = seats.length - left;
  const elapsed = seats.reduce((sum, s) => sum + (lengthMs - ((s.resetAtMs as number) - nowMs)), 0);
  if (used > 0 && elapsed > 0) {
    const at = nowMs + left / (used / (elapsed / seats.length));
    if (at < resetAtMs) dryAtMs = at;
  }

  let note: string | undefined;
  for (const w of state.windows) {
    if (!w.lengthMs || w.lengthMs >= DAY_MS || w.used < SHORT_WINDOW_FROM) continue;
    if (w.elapsed === undefined) continue;
    const r = (1 - w.used) / Math.max(0.02, 1 - w.elapsed);
    if (r < ratio) {
      ratio = r;
      resetAtMs = w.resetAtMs as number;
      note = `${w.label} window nearly full`;
    }
  }
  return {
    supply,
    ratio,
    left,
    seats: seats.length,
    resetAtMs,
    ...(dryAtMs !== undefined ? { dryAtMs } : {}),
    ...(note ? { note } : {}),
  };
}

// ─── the score ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Points of measured strength one halving of the ratio is worth. */
export const QUOTA_SLOPE = 0.35;
export const QUOTA_FLOOR = -0.7;
export const QUOTA_CEIL = 0.35;
/** An unknown outlook: under an even pace (0), so an unread seat never looks like one with room. */
export const QUOTA_UNKNOWN = -0.15;
/**
 * The head start of the role's lead (the owner's word): twice the largest measured gap between the two (code: Opus
 * 0.93, Astra 0.78), so at an even pace the lead keeps the work, code included. It is the lead's only while its seat
 * lasts: from an even pace (ratio 1) down to `LEAD_GONE_AT` it fades to nothing, so work moves back early, not at the
 * limit. An unread seat keeps it (it already pays QUOTA_UNKNOWN): a missing ChatGPT reading must not send the work
 * back to Claude (the architect, 2026-12-21 16:15).
 */
export const LEAD_BONUS = 0.35;
export const LEAD_GONE_AT = 0.7;
export function leadBonus(outlook: QuotaOutlook | undefined): number {
  const r = outlook?.ratio;
  if (r === undefined || Number.isNaN(r)) return LEAD_BONUS;
  return LEAD_BONUS * Math.min(1, Math.max(0, (r - LEAD_GONE_AT) / (1 - LEAD_GONE_AT)));
}
/** A chat whose cache is warm on a model stays there unless the other is clearly better: a move re-reads it all. */
export const WARM_BONUS = 0.08;

export function quotaTerm(outlook: QuotaOutlook | undefined): number {
  const r = outlook?.ratio;
  if (r === undefined || Number.isNaN(r)) return QUOTA_UNKNOWN;
  if (r <= 0) return QUOTA_FLOOR;
  return Math.min(QUOTA_CEIL, Math.max(QUOTA_FLOOR, QUOTA_SLOPE * Math.log2(r)));
}

/** A new model has no row in some tables yet: the last model of the same line stands in until it is measured. */
const SAME_LINE: Readonly<Record<string, readonly string[]>> = {
  "openai-codex/gpt-6.3-astra": ["openai-codex/gpt-6.2-astra", "openai-codex/gpt-6-astra"],
};

export function measuredStrength(key: string, domain: TaskDomain): number | undefined {
  const board = toGptBoardKey(key);
  for (const k of [board, ...(SAME_LINE[board] ?? [])]) {
    const p = domainStrengthFor(k, domain)?.p;
    if (p !== undefined) return p;
  }
  return undefined;
}

export type ShareCandidate = { key: string; extraUsage?: boolean; strength?: number };

export type ShareScore<T> = {
  candidate: T;
  score: number;
  strength?: number;
  quota: number;
  lead: boolean;
  warm: boolean;
};

/**
 * Rank candidates that can run now. Money first: a model that could only run on paid extra usage stands after every
 * model with subscription room, whatever its score (owner, 2026-12-21: paid credits are never the first resource).
 * Strength counts only when every candidate has a measure for this kind of work; otherwise it says nothing.
 */
export function rankByShare<T extends ShareCandidate>(input: {
  candidates: readonly T[];
  promptText: string;
  leadKey?: string;
  outlooks: ReadonlyMap<SupplyId, QuotaOutlook>;
  /** The model the chat's cache is warm on, if any. */
  warmKey?: string;
}): ShareScore<T>[] {
  const domain = classifyTaskDomain(input.promptText);
  const strengths = input.candidates.map((c) => c.strength ?? measuredStrength(c.key, domain));
  const comparable = strengths.every((s) => s !== undefined);
  return input.candidates
    .map((candidate, i) => {
      const board = toGptBoardKey(candidate.key);
      const strength = comparable ? strengths[i] : undefined;
      const outlook = input.outlooks.get(supplyOfKey(board));
      const quota = quotaTerm(outlook);
      const lead = input.leadKey !== undefined && board === toGptBoardKey(input.leadKey);
      const warm = input.warmKey !== undefined && board === toGptBoardKey(input.warmKey);
      const score =
        (strength ?? 0) + quota + (lead ? leadBonus(outlook) : 0) + (warm ? WARM_BONUS : 0);
      return { candidate, score, strength, quota, lead, warm };
    })
    .sort(
      (a, b) =>
        Number(Boolean(a.candidate.extraUsage)) - Number(Boolean(b.candidate.extraUsage)) ||
        b.score - a.score ||
        Number(b.lead) - Number(a.lead),
    );
}

const hours = (ms: number) =>
  ms >= 48 * 3_600_000 ? `${(ms / DAY_MS).toFixed(1)}d` : `${Math.round(ms / 3_600_000)}h`;

/** `openai 88% left, resets 5.3d, x1.15` (or `anthropic 30% left of 3 seats, …`) — one supply, for the journal and the feed. */
export function formatOutlook(o: QuotaOutlook, nowMs: number): string {
  if (o.ratio === undefined) return `${o.supply} unknown (${o.note ?? "no reading"})`;
  // `left` is in seat-weeks (0.91 = 91 % of ONE seat's week), so with several seats it is shown as a share of all of them.
  const seats = o.seats ?? 1;
  const left = `${Math.round(((o.left ?? 0) / seats) * 100)}% left${seats > 1 ? ` of ${seats} seats` : ""}`;
  const reset = o.resetAtMs !== undefined ? `, resets ${hours(o.resetAtMs - nowMs)}` : "";
  const dry = o.dryAtMs !== undefined ? `, dry in ${hours(o.dryAtMs - nowMs)}` : "";
  return `${o.supply} ${left}${reset}${dry}, x${o.ratio.toFixed(2)}${o.note ? ` (${o.note})` : ""}`;
}

export function formatShare<T extends ShareCandidate>(
  ranked: readonly ShareScore<T>[],
  outlooks: ReadonlyMap<SupplyId, QuotaOutlook>,
  nowMs: number,
): string {
  const seats = [...new Set(ranked.map((r) => supplyOfKey(toGptBoardKey(r.candidate.key))))]
    .map((id) => {
      const o = outlooks.get(id);
      return o ? formatOutlook(o, nowMs) : `${id} unknown (no reading)`;
    })
    .join(" | ");
  const scores = ranked
    .map(
      (r) =>
        `${toGptBoardKey(r.candidate.key).split("/")[1]} ${r.score.toFixed(2)}` +
        `${r.strength !== undefined ? ` (skill ${r.strength.toFixed(2)})` : ""}${r.candidate.extraUsage ? " (paid extra, last)" : ""}`,
    )
    .join(" > ");
  return `${seats} · ${scores}`;
}
