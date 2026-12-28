// The live side of the 5-hour reserve (src/shared/thalamus-five-hour-reserve.ts): the usage snapshot's Claude seat rows,
// the climb seen between two readings of each seat, and the Claude picks Auto made since the last reading. One ledger in
// this process, so the chat path, the spawns, the leaves and the cron rule count each other's starts.
import {
  WEEK_RESERVE_LIMIT_PERCENT,
  fiveHourReserve,
  reservePercent,
  type ReserveSeat,
  type ReserveVerdict,
  type SeatTrend,
} from "../shared/thalamus-five-hour-reserve.js";
import type { ThalamusRole } from "../shared/thalamus-role-routing.js";
import { supplyOfKey, supplyStates } from "../shared/thalamus-supply.js";
import { getUsageSnapshot, type UsageSnapshot } from "./usage-snapshot-store.js";

type Sample = { atMs: number; fivePercent: number; fiveResetAtMs?: number };

const samples = new Map<string, { prev?: Sample; last: Sample }>();
const dispatches: number[] = [];
const KEEP_DISPATCH_MS = 60 * 60_000;

export function resetReserveLedgerForTest(): void {
  samples.clear();
  dispatches.length = 0;
}

/** The roles the reserve binds: every automatic pick but the mega-chat's. */
export function reserveBindsRole(role: ThalamusRole | string | undefined): boolean {
  return role !== "megachat";
}

function seatsOf(snapshot: UsageSnapshot | null | undefined): ReserveSeat[] | undefined {
  const pool = snapshot?.providers?.anthropic;
  // No per-seat rows: the pooled row (the MOST used seat) stands for one seat, which can only hold too early.
  if (pool && !pool.accounts?.length)
    return [
      {
        label: "pool",
        weekUsedPercent: pool.sevenDayUtilization,
        ...(pool.sevenDayResetAt !== undefined ? { weekResetAtMs: pool.sevenDayResetAt } : {}),
        fiveUsedPercent: pool.fiveHourUtilization,
        ...(pool.fiveHourResetAt !== undefined ? { fiveResetAtMs: pool.fiveHourResetAt } : {}),
      },
    ];
  return pool?.accounts?.map((a) => ({
    label: a.label,
    weekUsedPercent: a.sevenDayUtilization,
    ...(a.sevenDayResetAt !== undefined ? { weekResetAtMs: a.sevenDayResetAt } : {}),
    fiveUsedPercent: a.fiveHourUtilization,
    ...(a.fiveHourResetAt !== undefined ? { fiveResetAtMs: a.fiveHourResetAt } : {}),
  }));
}

/**
 * Each seat's current value and its climb. A sample starts only when the value CHANGES: the panel republishes the same
 * vault reading every minute, and a rate taken between two republishes would read zero, then a spike.
 */
function observe(seats: readonly ReserveSeat[], seenAtMs: number): SeatTrend[] {
  const trends: SeatTrend[] = [];
  for (const s of seats) {
    const known = samples.get(s.label);
    const same =
      known &&
      known.last.fivePercent === s.fiveUsedPercent &&
      known.last.fiveResetAtMs === s.fiveResetAtMs;
    if (!same && (!known || known.last.atMs < seenAtMs)) {
      const cur: Sample = {
        atMs: seenAtMs,
        fivePercent: s.fiveUsedPercent,
        ...(s.fiveResetAtMs !== undefined ? { fiveResetAtMs: s.fiveResetAtMs } : {}),
      };
      samples.set(s.label, { ...(known ? { prev: known.last } : {}), last: cur });
    }
    const { prev, last } = samples.get(s.label) as { prev?: Sample; last: Sample };
    const rate =
      prev && prev.fiveResetAtMs === last.fiveResetAtMs && last.atMs > prev.atMs
        ? (last.fivePercent - prev.fivePercent) / (last.atMs - prev.atMs)
        : 0;
    trends.push({ label: s.label, sinceMs: last.atMs, percentPerMs: rate });
  }
  return trends;
}

export function claudeReserveVerdict(
  nowMs = Date.now(),
  snapshot: UsageSnapshot | null | undefined = getUsageSnapshot(),
  env: NodeJS.ProcessEnv = process.env,
): ReserveVerdict | undefined {
  const reserve = reservePercent(env);
  if (reserve === undefined) return undefined;
  const seats = seatsOf(snapshot);
  const readAtMs = snapshot?.windowsUpdatedAt;
  const trends = seats && readAtMs !== undefined ? observe(seats, readAtMs) : [];
  while (dispatches.length && nowMs - dispatches[0] > KEEP_DISPATCH_MS) dispatches.shift();
  return fiveHourReserve({
    seats,
    readAtMs,
    nowMs,
    dispatchAtMs: dispatches,
    trends,
    reservePercent: reserve,
  });
}

/**
 * THE CHATGPT PLAN (2026-12-25): the same marks as Claude. A 5-hour window (when the plan reports one) is held at the
 * reserve, a week at the week reserve (90 %, 2026-12-28; it was the vault's FULL mark, 97 %). On 2026-12-24 Auto sent Astra work at 98 % of the ChatGPT week, the week
 * ran dry at 18:1x, and the next scheduled Astra job failed at once. A window nobody read, one past its reset, or one
 * already spent holds nothing: the billing check refuses an unverified or spent plan, and a spent plan is no plan with
 * room that paid credit must wait behind (review 2026-12-25, B3).
 */
export function chatgptReserveWhy(
  nowMs = Date.now(),
  snapshot: UsageSnapshot | null | undefined = getUsageSnapshot(),
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const reserve = reservePercent(env);
  if (reserve === undefined) return undefined;
  const live = (supplyStates(snapshot?.windows, nowMs).get("openai")?.windows ?? []).filter(
    (w) => w.resetAtMs === undefined || w.resetAtMs > nowMs,
  );
  // One spent window spends the plan (the billing check's rule): no room left to keep.
  if (live.some((w) => w.used * 100 >= 100)) return undefined;
  for (const w of live) {
    const short = w.lengthMs !== undefined && w.lengthMs <= 5 * 60 * 60_000;
    const limit = short ? 100 - reserve : WEEK_RESERVE_LIMIT_PERCENT;
    const pct = w.used * 100;
    if (pct >= limit) return `${w.label} ${Math.round(pct)}% (limit ${limit}%)`;
  }
  return undefined;
}

/** Why an automatic pick of `key` for `role` must leave its plan alone now, or undefined when it may use it. */
export function reserveBlocks(
  key: string,
  role: ThalamusRole | string | undefined,
  nowMs = Date.now(),
): string | undefined {
  if (!reserveBindsRole(role)) return undefined;
  const supply = supplyOfKey(key);
  if (supply === "openai") {
    const why = chatgptReserveWhy(nowMs);
    return why ? `ChatGPT plan reserve: ${why}` : undefined;
  }
  if (supply !== "anthropic") return undefined;
  const verdict = claudeReserveVerdict(nowMs);
  return verdict && !verdict.room ? `five-hour reserve: ${verdict.why}` : undefined;
}

/** Count an automatic Claude start (any role: the mega-chat's turns spend the same window). */
export function noteClaudeDispatch(key: string, nowMs = Date.now()): void {
  if (supplyOfKey(key) === "anthropic") dispatches.push(nowMs);
}
