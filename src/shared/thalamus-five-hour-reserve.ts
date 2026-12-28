// FIVE-HOUR RESERVE (owner request, 2026-12-24 13:51): with three Claude subscriptions, keep about 10 % of each five-hour
// window unused and move work early instead of running a seat into its limit. Pure arithmetic: does any Claude seat keep at least RESERVE of its 5-hour
// allowance free after the work already running and the work Auto has just started?
//
// WHO IT BINDS. Automatic picks of every role but the mega-chat. The mega-chat is the supervisor (owner, 2026-12-21)
// and the reserve is there for it, and for turns already running, to finish on. The owner's own picker choice is never
// passed here.
//
// WHAT IT READS. Per seat: the week and the 5-hour window, as the vault last read them (the budget panel publishes
// them; rows older than its own age limit are already dropped). A missing or old reading is not proof of room.
//
// THE PROJECTION, per seat: the reading, plus the climb rate seen between two readings of the same 5-hour window
// carried to now and on to the next reading, plus the Claude picks Auto made since the reading, each counted at a fixed
// cost. The seat the vault will serve is the one with the most room left, so the picks count against that seat.
//
// THE WAY BACK. OPENCLAW_THALAMUS_FIVEH_RESERVE=off in the gateway's environment, or a number (percent) to change the
// reserve.

export const FIVE_HOUR_RESERVE_PERCENT = 10;
/** The vault's FULL mark for a week (llmvaultd.py FULL = 0.97): the hard mark, kept for the vault's own fallback. */
export const WEEK_FULL_PERCENT = 97;
/**
 * WEEK RESERVE (2026-12-28: keep about a tenth of every subscription week unused): automatic work treats a seat at
 * 100 - this percent of its WEEK as having no room, like the 5-hour reserve. Vault twin: WEEK_RESERVE_FULL = 0.90.
 */
export const WEEK_RESERVE_PERCENT = 10;
export const WEEK_RESERVE_LIMIT_PERCENT = 100 - WEEK_RESERVE_PERCENT;
/** What one new Claude dispatch is assumed to take from a 5-hour window before the next reading shows it. */
export const PER_DISPATCH_PERCENT = 1;
/** How far ahead the climb rate is carried: the vault reads every seat about every 10 minutes. */
export const LOOKAHEAD_MS = 10 * 60_000;
/** A reading older than this is no evidence (same limit as the quota share). */
export const RESERVE_STALE_MS = 30 * 60_000;

export type ReserveSeat = {
  label: string;
  weekUsedPercent: number;
  weekResetAtMs?: number;
  fiveUsedPercent: number;
  /** Absent with 0 % used = an empty window (the provider gives no reset until the first use). */
  fiveResetAtMs?: number;
};

/** A seat's current value: when it was first seen, and the climb from the value before it (same window). */
export type SeatTrend = { label: string; sinceMs: number; percentPerMs: number };
/**
 * A rate older than this says nothing about the next minutes. The vault reads each seat about every 10 minutes and a
 * sample starts only when the value changes, so a value unchanged for 12 minutes means a newer reading saw no climb.
 */
export const TREND_MAX_AGE_MS = 12 * 60_000;
/**
 * Picks older than this are already inside the reading (one vault read period). Without the cap an idle seat whose
 * value has not changed for hours would collect every pick of those hours (review 2026-12-24, B1).
 */
export const PICK_WINDOW_MS = 10 * 60_000;

export type ReserveVerdict =
  | { room: true; seat: string; projectedPercent: number; note: string }
  | { room: false; why: string; note: string };

export function reservePercent(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.OPENCLAW_THALAMUS_FIVEH_RESERVE?.trim();
  if (raw === "off") return undefined;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n < 100 ? n : FIVE_HOUR_RESERVE_PERCENT;
}

export function fiveHourReserve(input: {
  seats: readonly ReserveSeat[] | undefined;
  /** When the seat readings were published. Absent = unknown age = no evidence. */
  readAtMs: number | undefined;
  nowMs: number;
  /** When Auto picked Claude (epoch ms); those after the best seat's current value count against it. */
  dispatchAtMs: readonly number[];
  trends?: readonly SeatTrend[];
  reservePercent?: number;
  perDispatchPercent?: number;
  lookaheadMs?: number;
}): ReserveVerdict {
  const reserve = input.reservePercent ?? FIVE_HOUR_RESERVE_PERCENT;
  const limit = 100 - reserve;
  const perDispatch = input.perDispatchPercent ?? PER_DISPATCH_PERCENT;
  const lookahead = input.lookaheadMs ?? LOOKAHEAD_MS;
  const { nowMs } = input;
  const no = (why: string): ReserveVerdict => ({
    room: false,
    why,
    note: `claude 5h reserve: ${why}`,
  });
  if (!input.seats || input.seats.length === 0) return no("no seat reading");
  if (
    input.readAtMs === undefined ||
    input.readAtMs > nowMs ||
    nowMs - input.readAtMs > RESERVE_STALE_MS
  )
    return no("old reading");
  const skipped: string[] = [];
  let best: { label: string; projected: number } | undefined;
  for (const s of input.seats) {
    if (!Number.isFinite(s.weekUsedPercent) || !Number.isFinite(s.fiveUsedPercent)) {
      skipped.push(`${s.label} unread`);
      continue;
    }
    const weekOver = s.weekResetAtMs !== undefined && s.weekResetAtMs <= nowMs;
    if (!weekOver && s.weekUsedPercent >= WEEK_RESERVE_LIMIT_PERCENT) {
      skipped.push(`${s.label} week ${Math.round(s.weekUsedPercent)}%`);
      continue;
    }
    if (s.fiveResetAtMs === undefined && s.fiveUsedPercent > 0) {
      skipped.push(`${s.label} 5h reset unknown`);
      continue;
    }
    const fiveOver = s.fiveResetAtMs !== undefined && s.fiveResetAtMs <= nowMs;
    const used = fiveOver ? 0 : s.fiveUsedPercent;
    // The climb belongs to the window it was seen in: none after a reset, none past the next reset, none once the
    // seat has been quiet for TREND_MAX_AGE_MS.
    const trend = input.trends?.find((t) => t.label === s.label);
    const sinceMs = trend?.sinceMs ?? input.readAtMs;
    const fresh = trend && nowMs - trend.sinceMs <= TREND_MAX_AGE_MS;
    const rate = fiveOver || !fresh ? 0 : Math.max(0, trend.percentPerMs);
    const ahead = Math.max(0, nowMs - sinceMs) + lookahead;
    const until =
      s.fiveResetAtMs !== undefined && !fiveOver
        ? Math.min(ahead, s.fiveResetAtMs - sinceMs)
        : ahead;
    // Each seat with the picks its own reading cannot show yet: those after its value was seen (or after its window
    // reset), and never older than one vault read period. Then the seat with the most room is the one the vault serves.
    const pickSince = Math.max(
      fiveOver ? (s.fiveResetAtMs as number) : sinceMs,
      nowMs - PICK_WINDOW_MS,
    );
    const picks = input.dispatchAtMs.filter((t) => t > pickSince).length;
    const projected = used + rate * Math.max(0, until) + picks * perDispatch;
    if (!best || projected < best.projected) best = { label: s.label, projected };
  }
  if (!best) return no(skipped.join(", ") || "no seat with room");
  const { projected } = best;
  const tail = `${best.label} ${Math.round(projected)}% of 5h projected (limit ${limit}%)`;
  if (projected > limit) return no(tail);
  return {
    room: true,
    seat: best.label,
    projectedPercent: projected,
    note: `claude 5h reserve ok: ${tail}`,
  };
}
