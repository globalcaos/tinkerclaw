#!/usr/bin/env node
/**
 * FORK: tinkerclaw-task-panel — one-shot Google Calendar sync.
 *
 * Reads events from `gog calendar events primary` for a date range and puts
 * them in the place of that range in the calendar_event_cache table (the same
 * rules as src/store/calendar-sync.ts). Idempotent: re-running just refreshes
 * the cache. Intended to be called by:
 *   1. a manual run (now) to bootstrap the picker's heat bars,
 *   2. a 30-min cron entry (Phase E proper).
 *
 * Usage:
 *   node scripts/sync-calendar.mjs               # default: today → +14d
 *   node scripts/sync-calendar.mjs 2026-05-11 2026-05-25
 */
// execFileSync, NOT execSync — argv array, no shell. FROM/TO come from process.argv, so the old
// interpolated form executed anything a caller put in a date argument. See
// scripts/check-shell-interpolation.mjs for the incident this class caused on 2026-08-05.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import JSON5 from "json5";

/**
 * FORK 2026-12-24: the store that the gateway reads, which is in the `dataDir` of the plugin's settings when it has
 * one (src/paths.ts). Settings that cannot be read stop the run: the events would go to a store that nobody reads.
 */
function storePath() {
  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim() || path.join(os.homedir(), ".openclaw");
  const settings = process.env.OPENCLAW_CONFIG_PATH?.trim() || path.join(stateDir, "openclaw.json");
  const { plugins } = fs.existsSync(settings) ? JSON5.parse(fs.readFileSync(settings, "utf8")) : {};
  const dataDir =
    plugins?.entries?.["tinkerclaw-task-panel"]?.config?.dataDir ||
    "~/.openclaw/data/control-panel";
  return path.resolve(dataDir.trim().replace(/^~(?=$|[\\/])/, os.homedir()), "store.db");
}

const DB = storePath();

function isoToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function isoDaysAhead(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const FROM = process.argv[2] || isoToday();
const TO = process.argv[3] || isoDaysAhead(14);

console.log(`▶ syncing google.primary calendar ${FROM} → ${TO}`);

let events = [];
try {
  const out = execFileSync(
    "gog",
    // By itself gog gives the first 10 events; 2500 is Google's largest page.
    [
      "calendar",
      "events",
      "primary",
      "--from",
      FROM,
      "--to",
      TO,
      "--all-pages",
      "--max",
      "2500",
      "--json",
    ],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024, // one byte too many loses the whole answer
      // gog waits forever on a locked "gogcli" keyring (no error, no prompt), and a new run
      // starts every half hour, so without a cap the hung processes pile up.
      timeout: 120_000,
    },
  );
  const parsed = JSON.parse(out);
  events = Array.isArray(parsed) ? parsed : (parsed.events ?? parsed.items);
  if (!Array.isArray(events)) {
    throw new Error("the answer holds no list of events");
  }
  if (parsed.nextPageToken) {
    throw new Error("the answer is only the first page");
  }
} catch (err) {
  if (err.code === "ETIMEDOUT") {
    console.error(
      "gog timed out after 120 s — is the 'gogcli' keyring locked? (Passwords and Keys → gogcli → Unlock)",
    );
  }
  console.error("Failed to fetch from gog:", err.message);
  process.exit(2);
}

console.log(`  fetched ${events.length} events`);

const db = new Database(DB);
const now = Date.now();

const upsert = db.prepare(`
  INSERT INTO calendar_event_cache (
    source, event_id, date, start_ts, end_ts, all_day, title,
    attendees_json, location, metadata_json, synced_at
  ) VALUES (
    'google.primary', @event_id, @date, @start_ts, @end_ts, @all_day, @title,
    @attendees_json, @location, @metadata_json, @synced_at
  )
  ON CONFLICT(source, event_id) DO UPDATE SET
    date = excluded.date,
    start_ts = excluded.start_ts,
    end_ts = excluded.end_ts,
    all_day = excluded.all_day,
    title = excluded.title,
    attendees_json = excluded.attendees_json,
    location = excluded.location,
    metadata_json = excluded.metadata_json,
    synced_at = excluded.synced_at
`);

// The table is the gateway's (src/store/schema.ts); this script may run before the gateway was updated.
db.exec(
  "CREATE TABLE IF NOT EXISTS calendar_read (source TEXT PRIMARY KEY, read_at INTEGER NOT NULL)",
);

let synced = 0;
let skipped = 0;
const counts = { all_day: 0, timed: 0 };

const replaceRange = db.transaction((rows) => {
  db.prepare(
    `DELETE FROM calendar_event_cache
     WHERE source = 'google.primary' AND (date >= @from OR end_ts > @since) AND date <= @to`,
  ).run({ from: FROM, to: TO, since: new Date(`${FROM}T00:00:00`).getTime() });
  if (FROM <= isoToday() && isoToday() <= TO) {
    db.prepare(
      `INSERT INTO calendar_read (source, read_at) VALUES ('google.primary', ?)
       ON CONFLICT(source) DO UPDATE SET read_at = excluded.read_at`,
    ).run(now);
  }
  for (const ev of rows) {
    if (ev.status === "cancelled") {
      skipped++;
      continue;
    }
    const allDay = !!(ev.start?.date && !ev.start?.dateTime);
    // The cache is keyed by the id, and one row it refuses rolls the whole batch back.
    const eventId = ev.id || ev.iCalUID;
    if (!eventId) {
      skipped++;
      continue;
    }

    const startStr = ev.start?.dateTime ?? (ev.start?.date ? `${ev.start.date}T00:00:00` : null);
    const endStr = ev.end?.dateTime ?? (ev.end?.date ? `${ev.end.date}T00:00:00` : null);
    if (!startStr) {
      skipped++;
      continue;
    }
    const start_ts = new Date(startStr).getTime();
    const end_ts = endStr ? new Date(endStr).getTime() : null;
    if (!Number.isFinite(start_ts)) {
      skipped++;
      continue;
    }

    const startDate = new Date(start_ts);
    const dateIso = `${startDate.getFullYear()}-${String(startDate.getMonth() + 1).padStart(2, "0")}-${String(startDate.getDate()).padStart(2, "0")}`;

    upsert.run({
      event_id: eventId,
      date: dateIso,
      start_ts,
      end_ts,
      all_day: allDay ? 1 : 0,
      title: ev.summary ?? "(untitled)",
      attendees_json: ev.attendees ? JSON.stringify(ev.attendees) : null,
      location: ev.location ?? null,
      metadata_json: JSON.stringify({
        html_link: ev.htmlLink ?? null,
        status: ev.status ?? null,
        description: ev.description ?? null,
        creator_email: ev.creator?.email ?? null,
        organizer_email: ev.organizer?.email ?? null,
      }),
      synced_at: now,
    });
    if (allDay) {
      counts.all_day++;
    } else {
      counts.timed++;
    }
    synced++;
  }
});

replaceRange(events);

console.log(
  `  upserted ${synced} events (${counts.timed} timed, ${counts.all_day} all-day), skipped ${skipped}`,
);

// Summary by date
console.log("");
console.log("▶ events per day (synced range):");
const summary = db
  .prepare(
    `SELECT date, COUNT(*) AS n,
            COALESCE(SUM(CASE WHEN end_ts IS NOT NULL AND all_day=0 THEN (end_ts - start_ts)/60000 ELSE 0 END), 0) AS minutes
     FROM calendar_event_cache
     WHERE source='google.primary' AND date >= ? AND date <= ?
     GROUP BY date ORDER BY date`,
  )
  .all(FROM, TO);
for (const r of summary) {
  console.log(`  ${r.date}  ${r.n.toString().padStart(2)} evts  ${Math.round(r.minutes)}min`);
}
