import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../../api.js";
import { registerTaskPanelMethods } from "../gateway.js";
import { getCalendarDensity, listCalendarEvents, upsertCalendarEvent } from "./calendar.js";
import { closeDb, getDb } from "./db.js";
import { setupInMemoryConfig } from "./test-helpers.js";

let cfg: ReturnType<typeof setupInMemoryConfig>;

beforeEach(() => {
  cfg = setupInMemoryConfig();
});
afterEach(() => {
  vi.unstubAllEnvs();
  cfg.cleanup();
});

/** Local time, as the sync stores it and the page reads it. */
const at = (stamp: string): number => new Date(stamp).getTime();

function store(
  id: string,
  start: string,
  end: string | null,
  all_day = false,
  source: "google.primary" | "manual" = "google.primary",
): void {
  upsertCalendarEvent(cfg, {
    source,
    event_id: id,
    date: start.slice(0, 10),
    start_ts: at(start),
    end_ts: end ? at(end) : null,
    all_day,
    title: id,
  });
}

const perDay = (from: string, to: string) =>
  listCalendarEvents(cfg, { from, to }).map((e) => [e.date, e.event_id]);

describe("an event that lasts longer than its first day", () => {
  it("an all-day event is on each of its days, not on its exclusive end", () => {
    store("trip", "2026-05-11T00:00:00", "2026-05-14T00:00:00", true);
    expect(perDay("2026-05-10", "2026-05-20")).toEqual([
      ["2026-05-11", "trip"],
      ["2026-05-12", "trip"],
      ["2026-05-13", "trip"],
    ]);
    // Only the days that were asked for, also when the event began before them.
    expect(perDay("2026-05-12", "2026-05-12")).toEqual([["2026-05-12", "trip"]]);
    expect(perDay("2026-05-14", "2026-05-20")).toEqual([]);
  });

  it("an overnight event gives each day its own part", () => {
    store("night", "2026-05-11T23:00:00", "2026-05-12T01:30:00");
    expect(
      listCalendarEvents(cfg, { from: "2026-05-11", to: "2026-05-12" }).map((e) => [
        e.date,
        e.start_ts,
        e.end_ts,
      ]),
    ).toEqual([
      ["2026-05-11", at("2026-05-11T23:00:00"), at("2026-05-12T00:00:00")],
      ["2026-05-12", at("2026-05-12T00:00:00"), at("2026-05-12T01:30:00")],
    ]);
    expect(getCalendarDensity(cfg, { from: "2026-05-11", to: "2026-05-12" })).toEqual([
      { date: "2026-05-11", count: 1, total_minutes: 60 },
      { date: "2026-05-12", count: 1, total_minutes: 90 },
    ]);
  });

  it("an event inside one day, or without an end, stays as it is stored", () => {
    store("call", "2026-05-11T09:00:00", "2026-05-11T10:00:00");
    store("no end", "2026-05-11T12:00:00", null);
    store("until midnight", "2026-05-11T22:00:00", "2026-05-12T00:00:00");
    const rows = listCalendarEvents(cfg, { from: "2026-05-11", to: "2026-05-12" });
    expect(rows).toEqual(
      getDb(cfg).prepare("SELECT * FROM calendar_event_cache ORDER BY start_ts").all(),
    );
  });
});

describe("getCalendarDensity", () => {
  it("an all-day event counts as an event, not as 24 busy hours", () => {
    store("holiday", "2026-05-11T00:00:00", "2026-05-12T00:00:00", true);
    store("call", "2026-05-11T09:00:00", "2026-05-11T09:45:00");
    store("no end", "2026-05-11T12:00:00", null);
    expect(getCalendarDensity(cfg, { from: "2026-05-11", to: "2026-05-11" })).toEqual([
      { date: "2026-05-11", count: 3, total_minutes: 75 },
    ]);
  });
});

/** A stand-in for the `gog` calendar tool. Like the real one it gives `reply` as the first page, unless all are asked for. */
function fakeGog(reply: unknown, allPages: unknown = reply): string {
  const bin = path.join(cfg.dataDir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "reply.json"), JSON.stringify(reply));
  fs.writeFileSync(path.join(bin, "all.json"), JSON.stringify(allPages));
  fs.writeFileSync(
    path.join(bin, "gog"),
    `#!/bin/sh\ncase "$*" in *--all-pages*) cat "${bin}/all.json";; *) cat "${bin}/reply.json";; esac\n`,
    { mode: 0o755 },
  );
  return `${bin}:${process.env.PATH}`;
}

/** The local date `days` days from now. */
function date(days = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join("-");
}

const appointment = (id: string, day = date(), more: Record<string, unknown> = {}) => ({
  id,
  summary: id,
  start: { dateTime: `${day}T09:00:00` },
  end: { dateTime: `${day}T10:00:00` },
  ...more,
});

/** One appointment stands for all: 9 MB in a field that nobody stores. */
const fullYear = () => appointment("full", date(), { conferenceData: "x".repeat(9 * 1024 * 1024) });

describe("calendar.list with refresh", () => {
  type Handler = (arg: unknown) => Promise<void>;
  type Reply = {
    events: Array<{ event_id: string }>;
    sync?: { ok: boolean; synced: number; error?: string };
    read_at?: number | null;
  };

  async function list(params: Record<string, unknown>, scopes?: string[]): Promise<Reply> {
    const methods = new Map<string, Handler>();
    registerTaskPanelMethods({
      api: {
        logger: { info: () => {} },
        registerGatewayMethod: (name: string, handler: Handler) => methods.set(name, handler),
      } as unknown as OpenClawPluginApi,
      cfg,
    });
    const respond = vi.fn();
    const client = scopes && { connect: { role: "operator", scopes } };
    await methods.get("control-panel.calendar.list")!({ params, respond, client });
    expect(respond).toHaveBeenCalledWith(true, expect.anything());
    return respond.mock.calls[0][1];
  }
  const refresh = (reply: unknown, allPages: unknown = reply, scopes?: string[]) => {
    vi.stubEnv("PATH", fakeGog(reply, allPages));
    return list({ from: date(), to: date(20), refresh: true }, scopes);
  };
  const ids = (r: Reply) => r.events.map((e) => e.event_id);

  beforeEach(() => {
    cfg.calendarSync.enabled = true;
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("still gives the stored events when the calendar tool answers in another shape", async () => {
    store("call", `${date()}T09:00:00`, `${date()}T10:00:00`);
    const r = await refresh({ events: { unexpected: true } });
    expect(ids(r)).toEqual(["call"]);
    expect(r.sync).toMatchObject({ ok: false, synced: 0 });
  });

  it("reads all pages, not only the ten events that the tool gives by itself", async () => {
    const all = Array.from({ length: 12 }, (_, i) => appointment(`meeting ${i}`, date(i)));
    const r = await refresh({ events: all.slice(0, 10), nextPageToken: "2" }, { events: all });
    expect(r.events).toHaveLength(12);
    expect(r.sync?.ok).toBe(true);
  });

  it("reads a year of a full calendar: more than 8 MB with its guests and descriptions", async () => {
    const r = await refresh({ events: [fullYear()] });
    expect(r.sync).toMatchObject({ ok: true, synced: 1 });
  });

  it("asks no calendar for a connection that may only read: it gets the stored events", async () => {
    store("call", `${date()}T09:00:00`, `${date()}T10:00:00`);
    const now = { events: [appointment("dentist")] };
    const reader = await refresh(now, now, ["operator.read"]);
    expect(ids(reader)).toEqual(["call"]);
    expect(reader.sync).toMatchObject({ ok: false, error: "a refresh needs operator.write" });
    for (const scope of ["operator.write", "operator.admin"]) {
      const writer = await refresh(now, now, [scope]);
      expect(ids(writer)).toEqual(["dentist"]);
      expect(writer.sync?.ok).toBe(true);
    }
  });

  it("asks no calendar when it is switched off in the settings", async () => {
    cfg.calendarSync.enabled = false;
    const r = await refresh({ events: [appointment("dentist")] });
    expect(r).toEqual({ events: [], sync: undefined, read_at: undefined });
  });

  it("shows no appointment of a calendar that is switched off: nobody reads any more what changed", async () => {
    const days = { from: date(), to: date(20) };
    await refresh({ events: [appointment("dentist")] });
    store("own", `${date(1)}T09:00:00`, `${date(1)}T10:00:00`, false, "manual");
    cfg.calendarSync.enabled = false;
    expect(ids(await refresh({ events: [] }))).toEqual(["own"]); // the dentist has cancelled
    expect(getCalendarDensity(cfg, days)).toEqual([{ date: date(1), count: 1, total_minutes: 60 }]);
    expect(listCalendarEvents(cfg, { ...days, source: "google.primary" })).toEqual([]);
    cfg.calendarSync.enabled = true;
    expect(ids(await refresh({ events: [] }))).toEqual(["own"]);
  });

  it("no longer lists an appointment that was removed, cancelled or moved out of the range", async () => {
    await refresh({ events: [appointment("dentist"), appointment("lunch"), appointment("trip")] });
    const r = await refresh({
      events: [appointment("lunch"), appointment("trip", date(), { status: "cancelled" })],
    });
    expect(ids(r)).toEqual(["lunch"]);
  });

  it("keeps what is stored when the answer is not complete, and says so", async () => {
    await refresh({ events: [appointment("dentist", date(3))] });
    const r = await refresh({ events: [appointment("lunch")], nextPageToken: "2" });
    expect(ids(r)).toEqual(["dentist"]);
    expect(r.sync).toMatchObject({ ok: false, error: expect.stringContaining("page") });
  });

  it("says when the calendar was last read, which a failed refresh does not change", async () => {
    const today = { from: date(), to: date() };
    expect((await list(today)).read_at).toBeNull();
    const before = Date.now();
    await refresh({ events: [] });
    const readAt = (await list(today)).read_at!;
    expect(readAt).toBeGreaterThanOrEqual(before);
    expect((await refresh("no answer")).read_at).toBe(readAt);
    // Without a calendar there is nothing to wait for.
    cfg.calendarSync.enabled = false;
    expect((await list(today)).read_at).toBeUndefined();
  });
});

describe("scripts/sync-calendar.mjs", () => {
  const script = fileURLToPath(new URL("../../scripts/sync-calendar.mjs", import.meta.url));
  let home: string;
  let atHome: typeof cfg;

  beforeEach(() => {
    home = path.join(cfg.dataDir, "home");
    const dataDir = path.join(home, ".openclaw/data/control-panel");
    atHome = { ...cfg, dataDir, dbPath: path.join(dataDir, "store.db") };
    closeDb();
    getDb(atHome);
  });
  const run = (reply: unknown, allPages: unknown = reply) =>
    execFileSync(process.execPath, [script], {
      env: { ...process.env, HOME: home, PATH: fakeGog(reply, allPages) },
      encoding: "utf8",
      stdio: "pipe",
    });
  const stored = () =>
    getDb(atHome).prepare("SELECT event_id FROM calendar_event_cache ORDER BY 1").pluck().all();

  it("skips an event without an id and stores the others", () => {
    const { id: _, ...noId } = appointment("no id");
    const out = run({ events: [noId, appointment("call")] });
    expect(out).toContain("upserted 1 events");
    expect(out).toContain("skipped 1");
    expect(stored()).toEqual(["call"]);
  });

  it("reads a year of a full calendar", () => {
    run({ events: [fullYear()] });
    expect(stored()).toEqual(["full"]);
  });

  it("reads all pages, drops what is gone, and notes when it read the calendar", () => {
    const all = Array.from({ length: 12 }, (_, i) => appointment(`meeting ${i}`, date(i)));
    run({ events: all.slice(0, 10), nextPageToken: "2" }, { events: all });
    expect(stored()).toHaveLength(12);
    const before = Date.now();
    run({ events: [appointment("lunch"), appointment("trip", date(), { status: "cancelled" })] });
    expect(stored()).toEqual(["lunch"]);
    expect(
      getDb(atHome).prepare("SELECT read_at FROM calendar_read").pluck().get(),
    ).toBeGreaterThanOrEqual(before);
    expect(() => run({ events: [], nextPageToken: "2" })).toThrow(/page/);
    expect(stored()).toEqual(["lunch"]);
  });
});
