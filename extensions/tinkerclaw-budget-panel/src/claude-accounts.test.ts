import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  accountLabel,
  accountOfToken,
  buildReserves,
  claudeSeatWindows,
  knownLimits,
  liveAccountAt,
  readKeeperReading,
  readReports,
  readVault,
  rememberReport,
  stamp,
  weekOwner,
  type AccountLimits,
  type KeeperReading,
} from "./claude-accounts.js";

/**
 * Guards the reserve half of the Claude bars (FORK 2026-11-14). The case it was built for:
 * the seat keeper moved the Pi from gmail to acme at 22:33; gmail's Fable had hit its own
 * cap at 20:45 (resets Thursday 17:00), which only Thalamus' cooling file still knew.
 */

const GMAIL = "owner@gmail.com";
const WORK = "owner@acme.ai";
// local times, as the keeper writes them
const at = (d: number, h: number, m: number) => new Date(2026, 10, d, h, m).getTime();
const NOW = at(14, 0, 30);
const SWITCH_LOG = [
  "2026-11-13 22:33:48 owner@gmail.com -> owner@acme.ai (auto chosen by hand)",
  "2026-11-13 22:40:48 exchange-laptop: owner@gmail.com login from the laptop now on the Pi",
].join("\n");
const THU_17 = at(19, 17, 0);

const temps: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "claude-accounts-"));
  temps.push(d);
  return d;
};
afterEach(() => {
  for (const d of temps.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("accountLabel", () => {
  it("names an account by its mail domain", () => {
    expect(accountLabel(GMAIL)).toBe("gmail");
    expect(accountLabel(WORK)).toBe("acme");
  });
});

describe("liveAccountAt", () => {
  it("before the first switch: its source; after it: its target", () => {
    expect(liveAccountAt(SWITCH_LOG, at(13, 20, 45))).toBe(GMAIL);
    expect(liveAccountAt(SWITCH_LOG, at(13, 23, 0))).toBe(WORK);
  });
  it("lines that are not switches are ignored; no switch at all is unknown", () => {
    expect(liveAccountAt("2026-11-13 22:40:48 exchange-laptop: x", at(13, 23, 0))).toBeUndefined();
    expect(liveAccountAt("", NOW)).toBeUndefined();
  });
});

describe("stamp", () => {
  it("the time of day within 20 hours, the weekday before that", () => {
    expect(stamp(at(13, 23, 34), NOW)).toBe("23:34");
    expect(stamp(at(12, 9, 5), NOW)).toBe("Thu 09:05");
  });
});

const buildReserve = (input: Parameters<typeof buildReserves>[0]) => buildReserves(input)[0];

describe("buildReserves", () => {
  const base = {
    live: WORK,
    accounts: [GMAIL, WORK],
    readings: {},
    reports: {},
    cooling: {},
    switchLog: SWITCH_LOG,
    now: NOW,
  };

  it("CONTROL: one account, or no live account, has no reserve", () => {
    expect(buildReserve({ ...base, accounts: [WORK] })).toBeUndefined();
    expect(buildReserve({ ...base, live: undefined })).toBeUndefined();
  });

  it("CONTROL: nothing known of the other account is no reserve, not a fabricated 0 %", () => {
    expect(buildReserve(base)).toBeUndefined();
  });

  it("the night it was built for: gmail's week from the keeper, its Fable spent from the cooling file", () => {
    const r = buildReserve({
      ...base,
      readings: {
        [GMAIL]: {
          utilization: 0.66,
          resetsAt: THU_17 / 1000,
          status: "allowed",
          at: at(13, 23, 34) / 1000,
        },
        [WORK]: {
          utilization: 0.52,
          resetsAt: at(14, 7, 0) / 1000,
          status: "allowed",
          at: at(13, 23, 34) / 1000,
        },
      },
      cooling: {
        "model:fable": {
          until: THU_17,
          since: at(13, 20, 45),
          detail: "You've hit your Fable limit",
        },
      },
    });
    expect(r).toEqual({
      account: GMAIL,
      label: "gmail",
      limits: {
        seven_day: { utilization: 66, resets_at: new Date(THU_17).toISOString() },
        scoped: { fable: { utilization: 100, resets_at: new Date(THU_17).toISOString() } },
      },
      notes: { seven_day: "read 23:34", scoped: { fable: "limit hit 20:45" } },
    });
  });

  it("a model limit filed under the key of its own account is still that model's", () => {
    const limitHit = { until: THU_17, since: at(13, 20, 45) };
    const r = buildReserve({ ...base, cooling: { "model:fable@uuid-first": limitHit } });
    expect(r?.limits.scoped).toEqual({
      fable: { utilization: 100, resets_at: new Date(THU_17).toISOString() },
    });
  });

  it("a limit filed while the live account was in use is not pinned on the reserve", () => {
    const r = buildReserve({
      ...base,
      readings: { [GMAIL]: { utilization: 0.1, resetsAt: THU_17 / 1000, at: NOW / 1000 } },
      cooling: { "model:fable": { until: THU_17, since: at(13, 23, 50) } },
    });
    expect(r?.limits.scoped).toBeUndefined();
  });

  it("a stored report fills the windows the keeper does not read, until they reset", () => {
    const r = buildReserve({
      ...base,
      reports: {
        [GMAIL]: {
          fetchedAt: at(13, 21, 2),
          limits: {
            seven_day: { utilization: 62, resets_at: new Date(THU_17).toISOString() },
            scoped: {
              fable: { utilization: 100, resets_at: new Date(THU_17).toISOString() },
              gone: { utilization: 90, resets_at: new Date(at(13, 23, 0)).toISOString() },
            },
          },
        },
      },
    });
    expect(r?.limits.seven_day?.utilization).toBe(62);
    expect(r?.notes.seven_day).toBe("as of 21:02");
    expect(r?.limits.scoped).toEqual({
      fable: { utilization: 100, resets_at: new Date(THU_17).toISOString() },
    });
  });

  // O4 (2026-12-17): a reading taken before its reset is no longer drawn as a fresh 0 % week (that 0 was
  // derived, never read, and the page drew it as verified room). The week is unknown until a reading
  // taken after the reset arrives, and the stored report of the old week goes with it.
  it("the keeper's week outranks a stored report, and a reading past its reset leaves the week unknown", () => {
    const r = buildReserve({
      ...base,
      readings: {
        [GMAIL]: { utilization: 0.9, resetsAt: at(13, 7, 0) / 1000, at: at(13, 6, 0) / 1000 },
      },
      reports: {
        [GMAIL]: {
          fetchedAt: at(12, 9, 0),
          limits: { seven_day: { utilization: 80, resets_at: null } },
        },
      },
    });
    expect(r?.limits.seven_day).toBeUndefined();
    expect(r?.notes.seven_day).toBeUndefined();
  });

  it("the keeper's week outranks a stored report while its reset is ahead", () => {
    const r = buildReserve({
      ...base,
      readings: {
        [GMAIL]: { utilization: 0.9, resetsAt: at(20, 7, 0) / 1000, at: at(13, 6, 0) / 1000 },
      },
      reports: {
        [GMAIL]: {
          fetchedAt: at(12, 9, 0),
          limits: { seven_day: { utilization: 80, resets_at: null } },
        },
      },
    });
    expect(r?.limits.seven_day?.utilization).toBe(90);
  });

  it("a 5-hour window the keeper kept rides along while it is open", () => {
    const r = buildReserve({
      ...base,
      readings: {
        [GMAIL]: {
          utilization: 0.3,
          resetsAt: THU_17 / 1000,
          at: NOW / 1000,
          fiveHour: { utilization: 0.4, resetsAt: at(14, 3, 0) / 1000 },
        },
      },
    });
    expect(r?.limits.five_hour?.utilization).toBe(40);
  });

  it("with several other accounts the reserve is the one whose week resets first", () => {
    const third = "x@third.example";
    const r = buildReserve({
      ...base,
      accounts: [GMAIL, WORK, third],
      readings: {
        [GMAIL]: { utilization: 0.2, resetsAt: THU_17 / 1000, at: NOW / 1000 },
        [third]: { utilization: 0.2, resetsAt: at(15, 9, 0) / 1000, at: NOW / 1000 },
      },
    });
    expect(r?.account).toBe(third);
  });
});

/**
 * FORK 2026-11-27. The keeper moved the Pi from acme (97 %, week ends Saturday 07:00) to gmail
 * (fresh week, ends Thursday 17:00) at 23:49. The gateway still held acme's token, so the next
 * usage report was acme's; it came back unnamed and both halves of every Claude bar read 97 %.
 */
describe("weekOwner", () => {
  const SAT_07 = at(28, 7, 0);
  const THU_3_17 = new Date(2026, 11, 3, 17, 0).getTime();
  const readings = {
    [WORK]: { utilization: 0.97, resetsAt: SAT_07 / 1000, at: at(26, 23, 49) / 1000 },
    [GMAIL]: { utilization: 0.02, resetsAt: THU_3_17 / 1000, at: at(26, 23, 49) / 1000 },
  };
  // Anthropic states the reset a fraction of a second before the hour the keeper reads.
  const reportOf = (reset: number) => ({
    seven_day: { utilization: 97, resets_at: new Date(reset - 475).toISOString() },
  });

  it("the night it was built for: a report whose week ends with acme's week is acme's", () => {
    expect(weekOwner(reportOf(SAT_07), readings)).toBe(WORK);
    expect(weekOwner(reportOf(THU_3_17), readings)).toBe(GMAIL);
  });

  it("CONTROL: no week reset, no matching reading, or no keeper names nobody", () => {
    expect(weekOwner(null, readings)).toBeUndefined();
    expect(weekOwner({ seven_day: { resets_at: null } }, readings)).toBeUndefined();
    expect(weekOwner(reportOf(at(30, 12, 0)), readings)).toBeUndefined();
    expect(weekOwner(reportOf(SAT_07), {})).toBeUndefined();
  });

  it("two accounts whose weeks end together cannot be told apart", () => {
    const same = { ...readings, [GMAIL]: { ...readings[GMAIL], resetsAt: SAT_07 / 1000 } };
    expect(weekOwner(reportOf(SAT_07), same)).toBeUndefined();
  });
});

describe("knownLimits", () => {
  const input = { readings: {}, reports: {}, cooling: {}, switchLog: SWITCH_LOG, now: NOW };

  it("the live account right after a switch: the keeper's reading of its week", () => {
    const k = knownLimits(GMAIL, {
      ...input,
      readings: { [GMAIL]: { utilization: 0.02, resetsAt: THU_17 / 1000, at: NOW / 1000 } },
    });
    expect(k?.limits).toEqual({
      seven_day: { utilization: 2, resets_at: new Date(THU_17).toISOString() },
    });
  });

  it("an account of which only Sonnet's week is still running is known", () => {
    const report = {
      limits: {
        five_hour: { utilization: 80, resets_at: new Date(NOW - 3_600_000).toISOString() },
        seven_day: { utilization: 70, resets_at: new Date(NOW - 1000).toISOString() },
        seven_day_sonnet: { utilization: 35, resets_at: new Date(THU_17).toISOString() },
      },
      fetchedAt: NOW - 5 * 3_600_000,
    };
    expect(knownLimits(GMAIL, { ...input, reports: { [GMAIL]: report } })?.limits).toEqual({
      seven_day_sonnet: report.limits.seven_day_sonnet,
    });
  });

  it("CONTROL: nothing known of the account is undefined, not a fabricated 0 %", () => {
    expect(knownLimits(GMAIL, input)).toBeUndefined();
  });

  // FORK 2026-12-22: while a login gives no token its own report is kept; a reading from ten hours before
  // it took its place.
  it("the newer of the two goes first, whichever source it is", () => {
    const report = {
      fetchedAt: at(13, 23, 30),
      limits: { seven_day: { utilization: 40, resets_at: new Date(THU_17).toISOString() } },
    };
    const reading = (h: number) => ({
      utilization: 0.2,
      resetsAt: THU_17 / 1000,
      at: at(13, h, 45) / 1000,
      fiveHour: { utilization: 0.7, resetsAt: at(14, 2, 0) / 1000 },
    });
    const known = (h: number) =>
      knownLimits(GMAIL, {
        ...input,
        reports: { [GMAIL]: report },
        readings: { [GMAIL]: reading(h) },
      });
    expect(known(13)).toEqual({ limits: report.limits, notes: { seven_day: "as of 23:30" } });
    expect(known(23)?.limits).toMatchObject({
      seven_day: { utilization: 20 },
      five_hour: { utilization: 70 },
    });
  });

  it("an older reading of a week that has ended does not take the new week with it", () => {
    const k = knownLimits(GMAIL, {
      ...input,
      readings: {
        [GMAIL]: { utilization: 0.9, resetsAt: at(13, 7, 0) / 1000, at: at(13, 6, 0) / 1000 },
      },
      reports: {
        [GMAIL]: {
          fetchedAt: at(13, 23, 30),
          limits: { seven_day: { utilization: 4, resets_at: new Date(THU_17).toISOString() } },
        },
      },
    });
    expect(k?.limits.seven_day?.utilization).toBe(4);
  });

  it("an account of which only Sonnet's week is known is known, and says how old that is", () => {
    const sonnet = { utilization: 88, resets_at: new Date(THU_17).toISOString() };
    const k = knownLimits(GMAIL, {
      ...input,
      reports: { [GMAIL]: { fetchedAt: at(13, 21, 2), limits: { seven_day_sonnet: sonnet } } },
    });
    expect(k).toEqual({
      limits: { seven_day_sonnet: sonnet },
      notes: { seven_day_sonnet: "as of 21:02" },
    });
  });

  const win = (utilization: number, ms: number) => ({
    utilization,
    resets_at: new Date(ms).toISOString(),
  });
  const known = (reading: KeeperReading, fetchedAt: number, limits: AccountLimits) =>
    knownLimits(GMAIL, {
      ...input,
      readings: { [GMAIL]: reading },
      reports: { [GMAIL]: { fetchedAt, limits } },
    });

  it("a report fetched after the keeper's reading keeps its own windows", () => {
    const reading = {
      utilization: 0.2,
      resetsAt: THU_17 / 1000,
      at: at(13, 23, 0) / 1000,
      fiveHour: { utilization: 0.1, resetsAt: at(14, 3, 0) / 1000 },
    };
    const k = known(reading, at(13, 23, 20), {
      seven_day: win(90, THU_17),
      five_hour: win(70, at(14, 3, 0)),
    });
    expect(k?.limits.seven_day?.utilization).toBe(90);
    expect(k?.limits.five_hour?.utilization).toBe(70);
    expect(k?.notes).toEqual({ seven_day: "as of 23:20", five_hour: "as of 23:20" });
    // What that report does not give still comes from the reading.
    expect(known(reading, at(13, 23, 20), {})?.limits.seven_day?.utilization).toBe(20);
  });

  it("a 5-hour window outlives the week it was read in", () => {
    const k = knownLimits(GMAIL, {
      ...input,
      readings: {
        [GMAIL]: {
          utilization: 0.9,
          resetsAt: at(14, 0, 0) / 1000,
          at: at(13, 23, 50) / 1000,
          fiveHour: { utilization: 1, resetsAt: at(14, 2, 0) / 1000 },
        },
      },
    });
    expect(k?.limits).toEqual({ five_hour: win(100, at(14, 2, 0)) });
  });
});

describe("files", () => {
  it("rememberReport waits for another process that is writing the file, and keeps its account", async () => {
    const file = join(tempDir(), "claude-accounts.json");
    const limits = { seven_day: { utilization: 10, resets_at: null } };
    // The other process has read the file and holds its lock. The test runner stands in for it.
    writeFileSync(
      `${file}.lock`,
      JSON.stringify({ pid: process.ppid, createdAt: new Date().toISOString() }),
    );
    const mine = rememberReport(file, GMAIL, limits, 2000);
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(file, JSON.stringify({ [WORK]: { limits, fetchedAt: 3000 } }));
    rmSync(`${file}.lock`);
    await mine;
    expect(readReports(file)).toEqual({
      [GMAIL]: { limits, fetchedAt: 2000 },
      [WORK]: { limits, fetchedAt: 3000 },
    });
  });

  it("rememberReport keeps the newest report per account", async () => {
    const file = join(tempDir(), "deep", "claude-accounts.json");
    const limits = { seven_day: { utilization: 10, resets_at: null } };
    await rememberReport(file, GMAIL, limits, 2000);
    await rememberReport(file, GMAIL, { seven_day: { utilization: 5, resets_at: null } }, 1000);
    await rememberReport(file, WORK, limits, 3000);
    expect(readReports(file)).toEqual({
      [GMAIL]: { limits, fetchedAt: 2000 },
      [WORK]: { limits, fetchedAt: 3000 },
    });
  });

  it("rememberReport replaces a damaged file", async () => {
    const file = join(tempDir(), "claude-accounts.json");
    writeFileSync(file, '{"owner@acme.ai": {');
    const limits = { seven_day: { utilization: 10, resets_at: null } };
    await rememberReport(file, GMAIL, limits, 2000);
    expect(readReports(file)).toEqual({ [GMAIL]: { limits, fetchedAt: 2000 } });
  });

  it("a report is credited only when its token is the one in Claude Code's login file", () => {
    const home = tempDir();
    mkdirSync(join(home, ".claude"));
    writeFileSync(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok-live" } }),
    );
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: WORK } }),
    );
    expect(accountOfToken("tok-live", home)).toBe(WORK);
    expect(accountOfToken("tok-old", home)).toBeUndefined();
    expect(accountOfToken(null, home)).toBeUndefined();
  });

  it("an install with no keeper has no vault: no accounts, nothing read", () => {
    expect(readVault(join(tempDir(), "missing"))).toEqual({
      accounts: [],
      readings: {},
      switchLog: "",
    });
  });

  it("a readings file that holds only null reads as empty", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "readings.json"), "null");
    expect(readKeeperReading(GMAIL, dir)).toBeUndefined();
    expect(readVault(dir).readings).toEqual({});
  });

  it("the vault lists one account per e-mail folder", () => {
    const dir = tempDir();
    mkdirSync(join(dir, GMAIL));
    mkdirSync(join(dir, WORK));
    writeFileSync(join(dir, "readings.json"), JSON.stringify({ [GMAIL]: { utilization: 0.5 } }));
    writeFileSync(join(dir, "switch.log"), SWITCH_LOG);
    expect(readVault(dir)).toEqual({
      accounts: [WORK, GMAIL].sort(),
      readings: { [GMAIL]: { utilization: 0.5 } },
      switchLog: SWITCH_LOG,
    });
  });
});

describe("three subscriptions, two on one mail domain (2026-12-02)", () => {
  const SECOND = "second@gmail.com";
  const accounts = [GMAIL, SECOND, WORK];
  const week = (utilization: number, ms: number) => ({
    utilization,
    resetsAt: ms / 1000,
    at: NOW / 1000,
  });

  it("lists every reserve, soonest reset first, each with its own label", () => {
    const r = buildReserves({
      live: SECOND,
      accounts,
      readings: { [WORK]: week(0.99, at(21, 7, 0)), [GMAIL]: week(0.97, THU_17) },
      reports: {},
      cooling: {},
      switchLog: "",
      now: NOW,
    });
    expect(r.map((x) => [x.label, x.limits.seven_day?.utilization])).toEqual([
      ["owner", 97],
      ["acme", 99],
    ]);
    expect(accountLabel(SECOND, accounts)).toBe("second");
  });

  it("orders them by their stored reports when the keeper has no reading", () => {
    const stored = (utilization: number, ms: number) => ({
      fetchedAt: at(13, 9, 0),
      limits: { seven_day: { utilization, resets_at: new Date(ms).toISOString() } },
    });
    const r = buildReserves({
      live: SECOND,
      accounts,
      readings: {},
      reports: { [GMAIL]: stored(97, at(21, 7, 0)), [WORK]: stored(99, THU_17) },
      cooling: {},
      switchLog: "",
      now: NOW,
    });
    expect(r.map((x) => x.account)).toEqual([WORK, GMAIL]);
  });
});

describe("claudeSeatWindows", () => {
  const iso = (s: unknown) => (typeof s === "string" ? Date.parse(s) : undefined);
  const week = { utilization: 33, resets_at: "2026-12-17T16:00:00Z" };
  it("skips an idle 5-hour window (null) instead of turning it into NaN", () => {
    expect(claudeSeatWindows({ five_hour: null, seven_day: week }, iso)).toEqual([
      { usedPercent: 33, resetAtMs: Date.parse("2026-12-17T16:00:00Z") },
    ]);
  });
  it("keeps both windows when both are open", () => {
    expect(
      claudeSeatWindows(
        { five_hour: { utilization: 5, resets_at: "2026-12-11T20:00:00Z" }, seven_day: week },
        iso,
        Date.parse("2026-12-11T18:00:00Z"),
      ),
    ).toHaveLength(2);
  });
  it("skips a 5-hour window whose reset has passed (it already reset; 2026-12-21 false hold)", () => {
    const now = Date.parse("2026-12-20T23:06:55Z");
    const stale = { utilization: 100, resets_at: "2026-12-20T23:00:00+00:00" };
    expect(claudeSeatWindows({ five_hour: stale, seven_day: week }, iso, now)).toEqual([
      { usedPercent: 33, resetAtMs: Date.parse("2026-12-17T16:00:00Z") },
    ]);
  });
  it("keeps a full 5-hour window that has not reset yet (the hold stays)", () => {
    const now = Date.parse("2026-12-20T22:30:00Z");
    const full = { utilization: 100, resets_at: "2026-12-20T23:00:00+00:00" };
    expect(claudeSeatWindows({ five_hour: full, seven_day: week }, iso, now)).toEqual([
      { usedPercent: 100, resetAtMs: Date.parse("2026-12-20T23:00:00Z") },
      { usedPercent: 33, resetAtMs: Date.parse("2026-12-17T16:00:00Z") },
    ]);
  });
  it("is empty (seat unverified) when the 7-day window is missing", () => {
    expect(claudeSeatWindows({ five_hour: null, seven_day: null }, iso)).toEqual([]);
    expect(claudeSeatWindows(null, iso)).toEqual([]);
  });
});
