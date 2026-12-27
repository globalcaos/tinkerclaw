/**
 * FORK 2026-11-21 — the GA4 website graphs refill their missing days at boot.
 *
 * Runs the real backfill against a temp store. The GA4 side is a fake: a
 * throwaway service-account file with a freshly generated key, and a stubbed
 * `fetch` that answers the token exchange and the runReport call.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveControlPanelConfig } from "../paths.js";
import { closeDb, getDb } from "../store/db.js";
import { setMetricRetired } from "../store/health.js";
import { addMetric, recordObservation } from "../store/observations.js";
import { configurePollerCredentials } from "./credentials.js";
import { fetchGa4DailySessions, ga4Sessions } from "./ga4.js";
import { backfillGa4Timelines } from "./index.js";

const HOUR = 3_600_000;
let tmpDirs: string[] = [];

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-ga4-backfill-test-"));
  tmpDirs.push(d);
  return d;
}

function freshConfig() {
  const cfg = resolveControlPanelConfig({ dataDir: tmpDir() });
  getDb(cfg);
  return cfg;
}

function fakeServiceAccount(): string {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
  const file = path.join(tmpDir(), "sa.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      client_email: "fake@example.invalid",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    }),
  );
  return file;
}

/** Stub fetch: token exchange, then a runReport answering `rows`. */
function stubGa4(rows: Array<[string, number]>) {
  const reports: unknown[] = [];
  const fetchMock = vi.fn(async (url: string, init?: { body?: string }) => {
    if (url.startsWith("https://oauth2.googleapis.com/")) {
      // expires_in 0: never cached, so no token leaks between specs.
      return new Response(JSON.stringify({ access_token: "fake-token", expires_in: 0 }));
    }
    reports.push(JSON.parse(init?.body ?? "{}"));
    return new Response(
      JSON.stringify({
        rows: rows.map(([date, n]) => ({
          dimensionValues: [{ value: date }],
          metricValues: [{ value: String(n) }],
        })),
      }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, reports };
}

function points(cfg: ReturnType<typeof freshConfig>, id: string) {
  return getDb(cfg)
    .prepare(`SELECT ts, value, labels_json FROM observation WHERE metric_id = ? ORDER BY ts`)
    .all(id) as Array<{ ts: number; value: number; labels_json: string | null }>;
}

function logSpy() {
  return { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  configurePollerCredentials({});
  closeDb();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  tmpDirs = [];
});

describe("backfillGa4Timelines", () => {
  it("fills a gap day at 22:00 UTC and leaves a day that has a point untouched", async () => {
    const cfg = freshConfig();
    configurePollerCredentials({ ga4ServiceAccountFile: fakeServiceAccount() });
    addMetric(cfg, {
      id: "graph.website.visits.daily",
      class: "SNAPSHOT",
      source: "ga4.sessions:529436250",
      cadence_seconds: 3600,
    });
    // An intraday "sessions so far" reading the poller took on 2 Oct.
    const existingTs = Date.UTC(2026, 9, 2, 9, 30);
    recordObservation(cfg, { metric_id: "graph.website.visits.daily", value: 4, ts: existingTs });
    // GA4 leaves out 3 Oct (no sessions): it comes back as 0.
    const { reports } = stubGa4([
      ["20261001", 17],
      ["20261002", 30],
      ["20261004", 9],
    ]);
    const log = logSpy();

    await backfillGa4Timelines(cfg, log);

    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      dateRanges: [{ startDate: "90daysAgo", endDate: "yesterday" }],
      dimensions: [{ name: "date" }],
      metrics: [{ name: "sessions" }],
    });
    expect(points(cfg, "graph.website.visits.daily")).toEqual([
      { ts: Date.UTC(2026, 9, 1) + 22 * HOUR, value: 17, labels_json: '{"backfill":"ga4-daily"}' },
      { ts: existingTs, value: 4, labels_json: null },
      { ts: Date.UTC(2026, 9, 3) + 22 * HOUR, value: 0, labels_json: '{"backfill":"ga4-daily"}' },
      { ts: Date.UTC(2026, 9, 4) + 22 * HOUR, value: 9, labels_json: '{"backfill":"ga4-daily"}' },
    ]);
    expect(log.warn).not.toHaveBeenCalled();

    // A second boot finds every day covered and writes nothing.
    await backfillGa4Timelines(cfg, log);
    expect(points(cfg, "graph.website.visits.daily")).toHaveLength(4);
  });

  it("never writes today, even if GA4 returns it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 10, 21, 15, 0));
    const cfg = freshConfig();
    addMetric(cfg, { id: "m", class: "SNAPSHOT", source: "ga4.sessions:1", cadence_seconds: 3600 });

    await backfillGa4Timelines(cfg, logSpy(), async () => [
      { date: "2026-11-20", sessions: 5 },
      { date: "2026-11-21", sessions: 2 },
    ]);

    expect(points(cfg, "m").map((p) => p.ts)).toEqual([Date.UTC(2026, 10, 20) + 22 * HOUR]);
  });

  it("skips a retired metric", async () => {
    const cfg = freshConfig();
    addMetric(cfg, {
      id: "old",
      class: "SNAPSHOT",
      source: "ga4.sessions:2",
      cadence_seconds: 3600,
    });
    setMetricRetired(cfg, "old", Date.UTC(2026, 9, 1));
    const fetchDaily = vi.fn(async () => [{ date: "2026-10-01", sessions: 3 }]);

    await backfillGa4Timelines(cfg, logSpy(), fetchDaily);

    expect(fetchDaily).not.toHaveBeenCalled();
    expect(points(cfg, "old")).toEqual([]);
  });

  it("is quiet when no GA4 credential is configured", async () => {
    const cfg = freshConfig();
    configurePollerCredentials({});
    addMetric(cfg, { id: "w", class: "SNAPSHOT", source: "ga4.sessions:3", cadence_seconds: 3600 });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const log = logSpy();

    await backfillGa4Timelines(cfg, log);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining("not configured"));
    expect(points(cfg, "w")).toEqual([]);
  });

  it("warns, and writes nothing, when GA4 answers an error", async () => {
    const cfg = freshConfig();
    configurePollerCredentials({ ga4ServiceAccountFile: fakeServiceAccount() });
    addMetric(cfg, { id: "e", class: "SNAPSHOT", source: "ga4.sessions:4", cadence_seconds: 3600 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.startsWith("https://oauth2.googleapis.com/")
          ? new Response(JSON.stringify({ access_token: "fake-token", expires_in: 0 }))
          : new Response("quota", { status: 429 }),
      ),
    );
    const log = logSpy();

    await backfillGa4Timelines(cfg, log);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("HTTP 429"));
    expect(points(cfg, "e")).toEqual([]);
  });
});

describe("ga4Sessions", () => {
  // GA4 names the days by the time zone of the property. Sessions per day there:
  const SESSIONS: Record<string, number> = { "2026-12-23": 30, "2026-12-24": 41, "2026-12-25": 2 };

  /** GA4 for a property in `timeZone`: it resolves "today" and "yesterday" there, by the test's clock. */
  function stubProperty(timeZone: string) {
    const dayThere = (ms: number) => new Date(ms).toLocaleDateString("sv-SE", { timeZone });
    const named: Record<string, () => string> = {
      today: () => dayThere(Date.now()),
      yesterday: () => dayThere(Date.now() - 24 * HOUR),
    };
    vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
      if (url.startsWith("https://oauth2.googleapis.com/")) {
        return Response.json({ access_token: "fake-token", expires_in: 0 });
      }
      const ask = JSON.parse(init?.body ?? "{}") as {
        dateRanges: Array<{ startDate: string; endDate: string }>;
        dimensions?: unknown[];
      };
      const [from, to] = [ask.dateRanges[0].startDate, ask.dateRanges[0].endDate].map(
        (d) => named[d]?.() ?? d,
      );
      const days = Object.entries(SESSIONS).filter(([day]) => day >= from && day <= to);
      const total = days.reduce((n, [, sessions]) => n + sessions, 0);
      const rows = ask.dimensions
        ? days.map(([day, n]) => ({
            dimensionValues: [{ value: day.replaceAll("-", "") }],
            metricValues: [{ value: String(n) }],
          }))
        : [{ metricValues: [{ value: String(total) }] }];
      return Response.json({ rows: days.length ? rows : undefined });
    });
  }

  // The page files a reading under its UTC day and shows the last one of each day.
  it.each([
    ["ahead of UTC", "Europe/Madrid", Date.UTC(2026, 11, 24, 23, 30), 41],
    ["behind UTC", "America/Los_Angeles", Date.UTC(2026, 11, 24, 23, 30), 41],
    [
      "behind UTC, where that day has not begun",
      "America/Los_Angeles",
      Date.UTC(2026, 11, 26, 3),
      0,
    ],
  ])("counts the day it is in UTC for a property %s", async (_where, timeZone, now, sessions) => {
    vi.useFakeTimers({ toFake: ["Date"], now });
    configurePollerCredentials({ ga4ServiceAccountFile: fakeServiceAccount() });
    stubProperty(timeZone);
    expect(await ga4Sessions("1")).toBe(sessions);
  });
});

describe("fetchGa4DailySessions", () => {
  it("returns nothing when GA4 has no rows", async () => {
    configurePollerCredentials({ ga4ServiceAccountFile: fakeServiceAccount() });
    stubGa4([]);
    await expect(fetchGa4DailySessions("529436250")).resolves.toEqual([]);
  });

  it("rejects a non-numeric property", async () => {
    await expect(fetchGa4DailySessions("abc")).rejects.toThrow(/numeric propertyId/);
  });
});
