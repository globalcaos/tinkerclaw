import { describe, expect, it } from "vitest";
import { fiveHourReserve, reservePercent, type ReserveSeat } from "./thalamus-five-hour-reserve.js";

const NOW = Date.parse("2026-12-24T14:00:00+01:00");
const MIN = 60_000;
const seat = (
  label: string,
  five: number,
  week = 50,
  extra: Partial<ReserveSeat> = {},
): ReserveSeat => ({
  label,
  weekUsedPercent: week,
  weekResetAtMs: NOW + 3 * 24 * 60 * MIN,
  fiveUsedPercent: five,
  fiveResetAtMs: NOW + 120 * MIN,
  ...extra,
});
const run = (
  seats: ReserveSeat[] | undefined,
  more: Partial<Parameters<typeof fiveHourReserve>[0]> = {},
) => fiveHourReserve({ seats, readAtMs: NOW - MIN, nowMs: NOW, dispatchAtMs: [], ...more });

describe("five-hour reserve", () => {
  it("boundary: 90 % projected still has room, anything past it does not", () => {
    expect(run([seat("a", 90)]).room).toBe(true);
    expect(run([seat("a", 90.5)]).room).toBe(false);
    expect(run([seat("a", 89)]).room).toBe(true);
  });

  it("picks the seat with the most room and names it", () => {
    const v = run([seat("a", 95), seat("b", 30), seat("c", 60)]);
    expect(v).toMatchObject({ room: true, seat: "b" });
  });

  it("simultaneous starts: every pick since the reading counts against the best seat", () => {
    const at = NOW - 10_000;
    expect(run([seat("a", 88)], { dispatchAtMs: [at] }).room).toBe(true); // 89
    expect(run([seat("a", 88)], { dispatchAtMs: [at, at] }).room).toBe(true); // 90
    expect(run([seat("a", 88)], { dispatchAtMs: [at, at, at] }).room).toBe(false); // 91
    // picks made before the reading are already inside it
    expect(
      run([seat("a", 88)], { dispatchAtMs: [NOW - 5 * MIN, NOW - 5 * MIN, NOW - 5 * MIN] }).room,
    ).toBe(true);
  });

  it("stale, missing or future readings are no evidence of room", () => {
    expect(run(undefined).room).toBe(false);
    expect(run([]).room).toBe(false);
    expect(run([seat("a", 10)], { readAtMs: undefined }).room).toBe(false);
    expect(run([seat("a", 10)], { readAtMs: NOW - 31 * MIN })).toMatchObject({
      room: false,
      why: "old reading",
    });
    expect(run([seat("a", 10)], { readAtMs: NOW + MIN }).room).toBe(false);
    expect(run([seat("a", Number.NaN)]).room).toBe(false);
    // a used window with no reset time cannot be projected
    expect(run([seat("a", 40, 50, { fiveResetAtMs: undefined })]).room).toBe(false);
    // an empty window has no reset yet, and that is fine
    expect(run([seat("a", 0, 50, { fiveResetAtMs: undefined })]).room).toBe(true);
  });

  it("weekly exhaustion: a seat at the vault's FULL week is skipped until its week resets", () => {
    const full = seat("a", 0, 100);
    expect(run([full])).toMatchObject({ room: false });
    expect(run([full, seat("b", 30)])).toMatchObject({ room: true, seat: "b" });
    // the 13:51 case: two seats spent for the week, the third at 30 % five-hour
    expect(run([seat("a", 0, 100), seat("b", 0, 100), seat("c", 30, 83)])).toMatchObject({
      room: true,
      seat: "c",
    });
    // once the week reset has passed, the seat is usable again
    expect(run([seat("a", 0, 100, { weekResetAtMs: NOW - MIN })])).toMatchObject({
      room: true,
      seat: "a",
    });
  });

  it("week reserve: automatic work leaves a seat at 90 % of its week (owner: keep ~10 % unused)", () => {
    expect(run([seat("a", 0, 90)])).toMatchObject({ room: false });
    expect(run([seat("a", 0, 89)])).toMatchObject({ room: true, seat: "a" });
    // three seats at 97, 69 and 0 % of their weeks: the one at 97 never counts as room
    const verdict = run([seat("os", 0, 97), seat("sv", 0, 69), seat("gc", 0, 0)]);
    expect(verdict).toMatchObject({ room: true });
    expect(verdict.room && verdict.seat).not.toBe("os");
  });

  it("reset: a five-hour window past its reset reads as empty, and only picks after the reset count", () => {
    const over = seat("a", 99, 50, { fiveResetAtMs: NOW - 2 * MIN });
    expect(run([over])).toMatchObject({ room: true, seat: "a" });
    expect(run([over], { dispatchAtMs: [NOW - 3 * MIN, NOW - 3 * MIN] })).toMatchObject({
      projectedPercent: 0,
    });
    expect(run([over], { dispatchAtMs: [NOW - MIN] })).toMatchObject({ projectedPercent: 1 });
  });

  it("trend: a climbing seat is moved off before it reaches the limit, and an old climb is ignored", () => {
    const perMin = 1 / MIN; // 1 % a minute
    const climbing = { label: "a", sinceMs: NOW - MIN, percentPerMs: perMin };
    // 80 % + (1 min since + 10 min ahead) at 1 %/min = 91 % -> move
    expect(run([seat("a", 80)], { trends: [climbing] }).room).toBe(false);
    expect(run([seat("a", 80), seat("b", 50)], { trends: [climbing] })).toMatchObject({
      seat: "b",
    });
    // the climb stops at the window's reset
    expect(
      run([seat("a", 80, 50, { fiveResetAtMs: NOW + 2 * MIN })], { trends: [climbing] }).room,
    ).toBe(true);
    // a seat quiet for 12+ minutes says nothing about the next ten
    const quiet = { label: "a", sinceMs: NOW - 40 * MIN, percentPerMs: perMin };
    expect(run([seat("a", 80)], { readAtMs: NOW - MIN, trends: [quiet] }).room).toBe(true);
  });

  it("an idle seat does not collect an hour of picks (review B1)", () => {
    // a: busy, value just changed; b: idle, value unchanged for two hours; 48 picks in the last hour.
    const picks = Array.from({ length: 48 }, (_, i) => NOW - i * 75_000);
    const v = run([seat("a", 60), seat("b", 45)], {
      trends: [
        { label: "a", sinceMs: NOW - MIN, percentPerMs: 0 },
        { label: "b", sinceMs: NOW - 120 * MIN, percentPerMs: 0 },
      ],
      dispatchAtMs: picks,
    });
    // only the picks of the last vault read period count against b: 8 (one every 75 s over 10 min)
    expect(v).toMatchObject({ room: true, seat: "b", projectedPercent: 45 + 8 });
  });

  it("a climb that stopped is not carried forward once a newer reading saw no change (review S1)", () => {
    const climb = { label: "a", sinceMs: NOW - 13 * MIN, percentPerMs: 1 / MIN };
    expect(run([seat("a", 80)], { trends: [climb] })).toMatchObject({
      room: true,
      projectedPercent: 80,
    });
  });

  it("the env switch: off, a custom percent, or the default", () => {
    expect(reservePercent({ OPENCLAW_THALAMUS_FIVEH_RESERVE: "off" })).toBeUndefined();
    expect(reservePercent({ OPENCLAW_THALAMUS_FIVEH_RESERVE: "5" })).toBe(5);
    expect(reservePercent({})).toBe(10);
    expect(reservePercent({ OPENCLAW_THALAMUS_FIVEH_RESERVE: "nonsense" })).toBe(10);
  });
});
