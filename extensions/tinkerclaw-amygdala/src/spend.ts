/**
 * Spend accounting over the verdict table (design doc §3 M5: `spend(day)` is a query over the store).
 */

import type { AmygdalaStore, VerdictSpend } from "./store.js";

export interface Spend {
  usd: number;
  eur: number;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  skipped: number;
}

export function spendBetween(
  store: AmygdalaStore,
  fromTs: number,
  toTs: number,
  eurPerUsd: number,
): Spend {
  const s = store.verdictSpend(fromTs, toTs);
  return {
    usd: s.usd,
    eur: s.usd * eurPerUsd,
    calls: s.calls,
    tokensIn: s.tokensIn,
    tokensOut: s.tokensOut,
    skipped: s.skipped,
  };
}

/** Offset of `tz` from UTC at instant `ts`, in ms (whole seconds). */
function tzOffsetMs(ts: number, tz: string): number {
  const p = localParts(ts, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(ts / 1000) * 1000;
}

function localParts(ts: number, tz: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(ts));
  const get = (t: string) => Number(parts.find((x) => x.type === t)?.value);
  return {
    y: get("year"),
    m: get("month"),
    d: get("day"),
    h: get("hour"),
    mi: get("minute"),
    s: get("second"),
  };
}

/** The UTC instant at which local wall-clock midnight of y-m-d occurs in `tz`. */
function localMidnight(y: number, m: number, d: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - tzOffsetMs(guess, tz);
  // A second pass corrects a guess that landed on the other side of a DST change.
  t = guess - tzOffsetMs(t, tz);
  return t;
}

/** Local calendar day containing `now`: [start, end) in epoch ms. A DST-change day is 23 or 25 hours long. */
export function dayBounds(now: number, tz = "Europe/Madrid"): { start: number; end: number } {
  const p = localParts(now, tz);
  const start = localMidnight(p.y, p.m, p.d, tz);
  // Date.UTC normalises day overflow into the next month/year.
  const next = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
  const end = localMidnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), tz);
  return { start, end };
}

/** FORK 2026-12-23: verdict sums already read (`AmygdalaStore.verdictDay`) as the spend they stand for. */
export function spendOf(sums: VerdictSpend, eurPerUsd: number): Spend {
  return combineSpend([sums], eurPerUsd);
}

export function spendToday(
  store: AmygdalaStore,
  now: number,
  eurPerUsd: number,
  tz?: string,
): Spend {
  const { start, end } = dayBounds(now, tz);
  return spendBetween(store, start, end, eurPerUsd);
}

/** FORK 2026-10-29: the length of the panel's sliding spend window, 30 x 24 h as before (not 30 calendar days). */
const WINDOW_MS = 30 * 86_400_000;

/**
 * FORK 2026-10-29: spend over [now - 30 x 24 h, now): the rows one `spendBetween` over that range sums, without reading
 * the whole window on each call. That SUM read about 518k verdicts of a 4.15 GB store through `v_ts`, one table lookup
 * per row: about 230 ms warm and 1-1.2 s cold inside the synchronous `amygdala2.feed` (measured 2026-10-29). Split at
 * local midnights:
 * - the oldest day's part, [now - 30 x 24 h, end of that day), and today so far, [start of today, now), move with
 *   `now` and are summed live, a day of rows at most each;
 * - each whole day between them is over: the store sums it once and keeps it until a write changes it
 *   (`closedDaysSpend`).
 * Today's part stops at `now`, where `spendToday` runs to midnight: a verdict stamped later today than `now` (a replay
 * carries the exchange's own time) is outside the window. Added in another order than one SUM, the total can differ
 * from it in a float's last digit.
 */
export function spendLast30Days(
  store: AmygdalaStore,
  now: number,
  eurPerUsd: number,
  tz?: string,
): Spend {
  return combineSpend(
    [...spendBefore30DayToday(store, now, tz), store.verdictSpend(dayBounds(now, tz).start, now)],
    eurPerUsd,
  );
}

/** The window's parts before today: the oldest day's live edge, then the cached whole days. */
function spendBefore30DayToday(store: AmygdalaStore, now: number, tz?: string): VerdictSpend[] {
  const from = now - WINDOW_MS;
  const oldest = dayBounds(from, tz);
  const today = dayBounds(now, tz);
  // The whole days tile [end of the oldest day, start of today) with no gap, 23 h and 25 h DST days included.
  const days: { start: number; end: number }[] = [];
  for (let at = oldest.end; at < today.start; ) {
    const end = Math.min(dayBounds(at, tz).end, today.start);
    days.push({ start: at, end });
    at = end;
  }
  return [store.verdictSpend(from, oldest.end), store.closedDaysSpend(days)];
}

function combineSpend(parts: readonly VerdictSpend[], eurPerUsd: number): Spend {
  const usd = parts.reduce((sum, p) => sum + p.usd, 0);
  return {
    usd,
    eur: usd * eurPerUsd,
    calls: parts.reduce((sum, p) => sum + p.calls, 0),
    tokensIn: parts.reduce((sum, p) => sum + p.tokensIn, 0),
    tokensOut: parts.reduce((sum, p) => sum + p.tokensOut, 0),
    skipped: parts.reduce((sum, p) => sum + p.skipped, 0),
  };
}

/**
 * FORK 2026-12-22: the heartbeat status's "today" figures (spend, checks, held, asked), read at most once per `ttlMs`
 * per key. On 2026-12-22 the store held 74k of today's verdicts and 44k of today's decisions (11.9 GB file); the two
 * sums go through `v_ts`/`d_ts` with one table lookup per row, so one `status()` held the event loop about 1.1 s, and
 * the plugin ran three times in the gateway (three full registrations), each with its own 60 s heartbeat: 0.6-1.2 s
 * blocks three times a minute, growing through the day. Keep the memo at module level so every runtime in the process
 * shares it, keyed by the store's file. Display figures only: no gate reads them, and the feed keeps its live read.
 * A new day, a key change, or a clock going backwards reads again.
 */
export function createTodayFiguresMemo<T>(
  ttlMs: number,
): (key: string, now: number, dayStart: number, read: () => T) => T {
  const memo = new Map<string, { at: number; dayStart: number; value: T }>();
  return (key, now, dayStart, read) => {
    const hit = memo.get(key);
    if (hit && hit.dayStart === dayStart && now >= hit.at && now - hit.at < ttlMs) {
      return hit.value;
    }
    const value = read();
    memo.set(key, { at: now, dayStart, value });
    return value;
  };
}

/**
 * FORK 2026-11-28: `spendLast30Days` for the feed, with the part before today kept for up to `maxAgeMs`. Summing
 * the whole days again whenever another connection had committed took 1.7 s of the gateway's event loop per feed
 * on the Pi (6 GB file). Today's part is read live on every call, so a verdict written today shows at once; a write
 * stamped before today (a replay) and the window's oldest edge show within `maxAgeMs`. A new day starts over.
 */
export function createSpendLast30DaysMemo(maxAgeMs: number): (
  store: AmygdalaStore,
  now: number,
  eurPerUsd: number,
  tz?: string,
  /** FORK 2026-12-23: today's part, [start of today, now), when the caller has read it already (the feed). */
  today?: VerdictSpend,
) => Spend {
  let memo:
    | { store: AmygdalaStore; at: number; dayStart: number; before: VerdictSpend[] }
    | undefined;
  return (store, now, eurPerUsd, tz, today) => {
    const dayStart = dayBounds(now, tz).start;
    const age = memo ? now - memo.at : -1;
    if (!memo || memo.store !== store || memo.dayStart !== dayStart || age < 0 || age >= maxAgeMs) {
      memo = { store, at: now, dayStart, before: spendBefore30DayToday(store, now, tz) };
    }
    return combineSpend([...memo.before, today ?? store.verdictSpend(dayStart, now)], eurPerUsd);
  };
}
