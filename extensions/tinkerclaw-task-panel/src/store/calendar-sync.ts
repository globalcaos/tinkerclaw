/**
 * FORK 2026-05-14 — On-demand Google Calendar sync, used by the reschedule
 * picker so it shows fresh events on every open (not just whatever the cron
 * happened to write 0–30 min ago).
 *
 * Mirrors scripts/sync-calendar.mjs but in-process: spawns `gog calendar
 * events primary --json` for the given range, whose answer takes the place of
 * that range in the calendar_event_cache. Best-effort: a sync failure (no gog
 * on PATH, no auth, network error, an answer that is not complete) is logged
 * and swallowed so the caller can still serve the cached rows.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ControlPanelResolvedConfig } from "../paths.js";
import { replaceCalendarRange, type CalendarEventInput } from "./calendar.js";

/**
 * execFile, NOT exec — argv array, no shell. `from` and `to` arrive as RPC params, so under the
 * old `exec(\`gog … --from ${from}\`)` a caller passing a value containing backticks or $(…) got
 * arbitrary code execution. Same defect that ran /usr/bin/orca on this host on 2026-08-05 from
 * git-cache.ts; found by scripts/check-shell-interpolation.mjs on its first run.
 */
const execFileAsync = promisify(execFile);

const GOG_TIMEOUT_MS = 15_000;
/** A year of nine meetings a day with their guests is 11 MB, and one byte too many loses the whole answer. */
const GOG_MAX_BUFFER = 64 * 1024 * 1024;

type GogEvent = {
  id?: string;
  iCalUID?: string;
  summary?: string;
  description?: string;
  location?: string | null;
  status?: string;
  htmlLink?: string;
  start?: { date?: string; dateTime?: string };
  end?: { date?: string; dateTime?: string };
  attendees?: unknown;
  creator?: { email?: string };
  organizer?: { email?: string };
};

export type SyncResult = {
  ok: boolean;
  synced: number;
  skipped: number;
  error?: string;
};

export async function syncGoogleCalendarRange(
  cfg: ControlPanelResolvedConfig,
  params: { from: string; to: string },
): Promise<SyncResult> {
  const { from, to } = params;
  let stdout: string;
  try {
    const r = await execFileAsync(
      "gog",
      // By itself gog gives the first 10 events; 2500 is Google's largest page.
      [
        "calendar",
        "events",
        "primary",
        "--from",
        from,
        "--to",
        to,
        "--all-pages",
        "--max",
        "2500",
        "--json",
      ],
      {
        encoding: "utf8",
        timeout: GOG_TIMEOUT_MS,
        maxBuffer: GOG_MAX_BUFFER,
        // Inherit the user's PATH so `gog` (typically ~/.local/bin/gog) resolves.
        env: process.env,
      },
    );
    stdout = r.stdout;
  } catch (err) {
    const { killed, stderr, message } = err as Error & { killed?: boolean; stderr?: string };
    return {
      ok: false,
      synced: 0,
      skipped: 0,
      // The page shows this. `message` of a failed command is the whole command line; gog's own words say more.
      error: killed
        ? `gog gave no answer within ${GOG_TIMEOUT_MS / 1000} s, is its keyring locked?`
        : stderr?.trim().split("\n")[0] || message,
    };
  }

  let events: GogEvent[];
  try {
    const parsed = JSON.parse(stdout);
    events = Array.isArray(parsed) ? parsed : (parsed.events ?? parsed.items);
    if (!Array.isArray(events)) {
      throw new Error("the answer holds no list of events");
    }
    if (parsed.nextPageToken) {
      throw new Error("the answer is only the first page");
    }
  } catch (err) {
    return {
      ok: false,
      synced: 0,
      skipped: 0,
      error: `parse: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const rows: CalendarEventInput[] = [];
  let skipped = 0;
  for (const ev of events) {
    if (ev.status === "cancelled") {
      skipped++;
      continue;
    }
    const allDay = !!(ev.start?.date && !ev.start?.dateTime);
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
    const eventId = ev.id ?? ev.iCalUID;
    if (!eventId) {
      skipped++;
      continue;
    }
    rows.push({
      source: "google.primary",
      event_id: eventId,
      date: dateIso,
      start_ts,
      end_ts,
      all_day: allDay,
      title: ev.summary ?? "(untitled)",
      attendees: ev.attendees,
      location: ev.location ?? null,
      metadata: {
        html_link: ev.htmlLink ?? null,
        status: ev.status ?? null,
        description: ev.description ?? null,
        creator_email: ev.creator?.email ?? null,
        organizer_email: ev.organizer?.email ?? null,
      },
    });
  }

  replaceCalendarRange(cfg, { source: "google.primary", from, to }, rows);
  return { ok: true, synced: rows.length, skipped };
}
