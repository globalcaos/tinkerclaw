/**
 * FORK: tinkerclaw-task-panel — calendar event cache CRUD.
 *
 * The calendar sync poller (src/calendar/sync.ts, future) writes to this
 * table; the Exec calendar strip and the reschedule picker read from it.
 */
import type { CalendarSyncSource, ControlPanelResolvedConfig } from "../paths.js";
import { getDb } from "./db.js";
import { todayISO } from "./tasks.js";

// "<provider>.<account>" for synced calendars (google.primary, outlook.work, ...)
// or "manual" for hand-entered events.
export type CalendarSource = CalendarSyncSource | "manual";

export type CalendarEventRow = {
  source: CalendarSource;
  event_id: string;
  date: string;
  start_ts: number;
  end_ts: number | null;
  all_day: number;
  title: string;
  attendees_json: string | null;
  location: string | null;
  metadata_json: string | null;
  synced_at: number;
};

export type CalendarEventInput = {
  source: CalendarSource;
  event_id: string;
  date: string;
  start_ts: number;
  end_ts?: number | null;
  all_day?: boolean;
  title: string;
  attendees?: unknown;
  location?: string | null;
  metadata?: unknown;
};

export function upsertCalendarEvent(cfg: ControlPanelResolvedConfig, ev: CalendarEventInput): void {
  const db = getDb(cfg);
  db.prepare(
    `INSERT INTO calendar_event_cache (source, event_id, date, start_ts, end_ts, all_day, title, attendees_json, location, metadata_json, synced_at)
     VALUES (@source, @event_id, @date, @start_ts, @end_ts, @all_day, @title, @attendees_json, @location, @metadata_json, @synced_at)
     ON CONFLICT (source, event_id) DO UPDATE SET
       date = excluded.date,
       start_ts = excluded.start_ts,
       end_ts = excluded.end_ts,
       all_day = excluded.all_day,
       title = excluded.title,
       attendees_json = excluded.attendees_json,
       location = excluded.location,
       metadata_json = excluded.metadata_json,
       synced_at = excluded.synced_at`,
  ).run({
    source: ev.source,
    event_id: ev.event_id,
    date: ev.date,
    start_ts: ev.start_ts,
    end_ts: ev.end_ts ?? null,
    all_day: ev.all_day ? 1 : 0,
    title: ev.title,
    attendees_json: ev.attendees === undefined ? null : JSON.stringify(ev.attendees),
    location: ev.location ?? null,
    metadata_json: ev.metadata === undefined ? null : JSON.stringify(ev.metadata),
    synced_at: Date.now(),
  });
}

/** The local day after `date` (YYYY-MM-DD): its own date and the midnight it begins at. */
function dayAfter(date: string): { date: string; ts: number } {
  const d = new Date(`${date}T00:00:00`);
  d.setDate(d.getDate() + 1);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    ts: d.getTime(),
  };
}

/** One row per day the event covers, cut to that day. An end at midnight belongs to the day before. */
function splitByDay(ev: CalendarEventRow, lastDate: string): CalendarEventRow[] {
  const rows: CalendarEventRow[] = [];
  let { date, start_ts } = ev;
  for (;;) {
    const next = dayAfter(date);
    const goesOn = ev.end_ts !== null && ev.end_ts > next.ts && start_ts < next.ts;
    rows.push({ ...ev, date, start_ts, end_ts: goesOn ? next.ts : ev.end_ts });
    if (!goesOn || date >= lastDate) {
      return rows;
    }
    date = next.date;
    start_ts = next.ts;
  }
}

/** An event of the days `@from` to `@to`, also one that began before them; `@since` is the midnight `@from` begins at. */
const IN_RANGE = `(date >= @from OR end_ts > @since) AND date <= @to`;
const since = (from: string): number => new Date(`${from}T00:00:00`).getTime();

/** Puts a complete answer of the calendar for a range in the place of what was stored for it. */
export function replaceCalendarRange(
  cfg: ControlPanelResolvedConfig,
  range: { source: CalendarSource; from: string; to: string },
  events: CalendarEventInput[],
): void {
  const db = getDb(cfg);
  db.transaction(() => {
    db.prepare(`DELETE FROM calendar_event_cache WHERE source = @source AND ${IN_RANGE}`).run({
      ...range,
      since: since(range.from),
    });
    for (const ev of events) {
      upsertCalendarEvent(cfg, ev);
    }
    if (range.from <= todayISO() && todayISO() <= range.to) {
      db.prepare(
        `INSERT INTO calendar_read (source, read_at) VALUES (?, ?)
         ON CONFLICT(source) DO UPDATE SET read_at = excluded.read_at`,
      ).run(range.source, Date.now());
    }
  })();
}

/** When the calendar was last read completely, today included; null when it never was. */
export function getCalendarReadAt(
  cfg: ControlPanelResolvedConfig,
  source: CalendarSource = "google.primary",
): number | null {
  const row = getDb(cfg).prepare(`SELECT read_at FROM calendar_read WHERE source = ?`).get(source);
  return (row as { read_at: number } | undefined)?.read_at ?? null;
}

/**
 * The events of each day in the range: an event that lasts longer than one day gives one row per day.
 * A calendar that is switched off is not shown: its stored appointments are as old as its last reading.
 */
export function listCalendarEvents(
  cfg: ControlPanelResolvedConfig,
  params: { from: string; to: string; source?: CalendarSource },
): CalendarEventRow[] {
  const db = getDb(cfg);
  const where: string[] = [IN_RANGE];
  const qp: Record<string, unknown> = {
    from: params.from,
    to: params.to,
    since: since(params.from),
  };
  if (params.source) {
    where.push(`source = @source`);
    qp.source = params.source;
  }
  if (!cfg.calendarSync.enabled) {
    where.push(`source = 'manual'`);
  }
  const stored = db
    .prepare(
      `SELECT * FROM calendar_event_cache WHERE ${where.join(" AND ")} ORDER BY start_ts ASC`,
    )
    .all(qp) as CalendarEventRow[];
  return stored
    .flatMap((ev) => splitByDay(ev, params.to))
    .filter((ev) => ev.date >= params.from)
    .toSorted((a, b) => a.start_ts - b.start_ts);
}

export type CalendarDensityRow = { date: string; count: number; total_minutes: number };

export function getCalendarDensity(
  cfg: ControlPanelResolvedConfig,
  params: { from: string; to: string; source?: CalendarSource },
): CalendarDensityRow[] {
  const days = new Map<string, CalendarDensityRow>();
  for (const ev of listCalendarEvents(cfg, params)) {
    const day = days.get(ev.date) ?? { date: ev.date, count: 0, total_minutes: 0 };
    day.count++;
    // An all-day event fills no hours; a timed one without an end counts as half an hour.
    if (!ev.all_day) {
      day.total_minutes += Math.floor(
        ((ev.end_ts ?? ev.start_ts + 1_800_000) - ev.start_ts) / 60_000,
      );
    }
    days.set(ev.date, day);
  }
  return [...days.values()].toSorted((a, b) => a.date.localeCompare(b.date));
}
