/**
 * FORK 2026-11-21: a metric that stops is shown as stopped.
 *
 * Before this, a poll failure went to the gateway log (or to debug, for the two
 * "expected" failures: no credential configured, a localstate key that is gone)
 * and the graph simply stopped growing. About 20 of ~110 graphs went 23 to 72
 * days without a point and nothing on any surface said so.
 *
 * Three pieces, all here:
 *   1. metric_health — per metric: last success, last error (cut short, nothing
 *      token-shaped), consecutive failures. Written by the poll runner.
 *   2. evaluateHealth — the one staleness rule. Read by the Pulse list RPC (the
 *      graph header marker) and by syncStaleAlert.
 *   3. syncStaleAlert — ONE task on the shared task list (which the task panel
 *      and the mail-triage view both read) while any metric is stale. It is raised when a
 *      metric turns stale, edited in place while the set changes, and resolved
 *      when the last one recovers. Per-metric turn-stale memory lives in the
 *      existing alert_state table (red = stale, green = fine).
 */
import type Database from "better-sqlite3";
import type { ControlPanelResolvedConfig } from "../paths.js";
import { getDb } from "./db.js";

const DAY_MS = 86_400_000;
// Fixed, not toLocaleString: ICU versions disagree ("Sep" vs "Sept").
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Fallback threshold when a metric has no cadence of its own. */
export const DEFAULT_STALE_DAYS = 3;
/** A metric with a cadence is stale after this many missed cadences. */
export const STALE_CADENCE_MULTIPLE = 3;

/** Stable id of the single owner-facing task. */
export const STALE_TASK_ID = "pulse-stale-metrics";
export const STALE_TASK_SOURCE = "pulse-panel";

const REASON_MAX = 200;

/**
 * The poller's own message, made safe to store and show: the plugin prefix is
 * dropped, anything that looks like a credential is masked, and it is cut short.
 */
export function sanitizeReason(message: string): string {
  let s = message.replace(/\s+/g, " ").trim();
  s = s.replace(/^pulse-panel:\s*/i, "");
  // Bearer / key=… / token: … forms first, then any long token-shaped run.
  s = s.replace(/\bbearer\s+\S+/gi, "Bearer …");
  s = s.replace(
    /\b(access_token|token|key|secret|password|api[_-]?key)(\s*[:=]\s*)[^\s,;"'&]+/gi,
    "$1$2…",
  );
  s = s.replace(/[A-Za-z0-9_\-+/=]{32,}/g, "…");
  if (s.length > REASON_MAX) {
    s = `${s.slice(0, REASON_MAX - 1)}…`;
  }
  return s;
}

export function recordPollSuccess(db: Database.Database, metricId: string, ts: number): void {
  db.prepare(
    `INSERT INTO metric_health (metric_id, last_success_ts, consecutive_failures)
     VALUES (?, ?, 0)
     ON CONFLICT(metric_id) DO UPDATE SET last_success_ts = excluded.last_success_ts,
       consecutive_failures = 0`,
  ).run(metricId, ts);
}

export function recordPollFailure(
  db: Database.Database,
  metricId: string,
  message: string,
  ts: number,
): void {
  db.prepare(
    `INSERT INTO metric_health (metric_id, last_error, last_error_ts, consecutive_failures)
     VALUES (?, ?, ?, 1)
     ON CONFLICT(metric_id) DO UPDATE SET last_error = excluded.last_error,
       last_error_ts = excluded.last_error_ts,
       consecutive_failures = metric_health.consecutive_failures + 1`,
  ).run(metricId, sanitizeReason(message), ts);
}

export type HealthState = "ok" | "stale" | "ended" | "unwatched";

export type MetricHealth = {
  id: string;
  state: HealthState;
  /** Newest observation, or null when the metric never had one. */
  newestTs: number | null;
  /** The age past which this metric counts as stale. */
  staleAfterMs: number | null;
  /** When the metric was ended on purpose. */
  retiredAt: number | null;
  /** Last poll error (sanitized). Only set while the metric is failing. */
  reason: string | null;
  consecutiveFailures: number;
  lastSuccessTs: number | null;
};

export type HealthInput = {
  id: string;
  class: string;
  cadence_seconds: number | null;
  retired_at: number | null;
  newest_ts: number | null;
  last_success_ts: number | null;
  last_error: string | null;
  last_error_ts: number | null;
  consecutive_failures: number | null;
};

/** Threshold: 3× the metric's own cadence, or 3 days when it has none. */
export function staleAfterMs(
  cadenceSeconds: number | null,
  defaultDays = DEFAULT_STALE_DAYS,
): number {
  return cadenceSeconds && cadenceSeconds > 0
    ? cadenceSeconds * 1000 * STALE_CADENCE_MULTIPLE
    : defaultDays * DAY_MS;
}

/**
 * The staleness rule. Only polled metrics (SNAPSHOT with a cadence) are
 * watched: a LIVE metric is pushed by whoever records it, and nothing here
 * expects it on a schedule.
 */
export function evaluateHealth(
  row: HealthInput,
  now: number,
  defaultDays = DEFAULT_STALE_DAYS,
): MetricHealth {
  const failures = row.consecutive_failures ?? 0;
  // A recorded error is only a current reason while it is newer than the last success.
  const failing =
    failures > 0 &&
    row.last_error != null &&
    (row.last_success_ts == null || (row.last_error_ts ?? 0) >= row.last_success_ts);
  const base = {
    id: row.id,
    newestTs: row.newest_ts,
    retiredAt: row.retired_at,
    reason: failing ? row.last_error : null,
    consecutiveFailures: failures,
    lastSuccessTs: row.last_success_ts,
  };
  if (row.retired_at != null) {
    return { ...base, state: "ended", staleAfterMs: null };
  }
  const watched = row.class === "SNAPSHOT" && (row.cadence_seconds ?? 0) > 0;
  if (!watched) {
    return { ...base, state: "unwatched", staleAfterMs: null };
  }
  const limit = staleAfterMs(row.cadence_seconds, defaultDays);
  // A metric that never produced a point is stale once it has failed at least
  // once; before its first poll it is simply new.
  const stale = row.newest_ts == null ? failures > 0 : now - row.newest_ts > limit;
  return { ...base, state: stale ? "stale" : "ok", staleAfterMs: limit };
}

/** A point later than `now` (a wrong clock, a wrong `ts` in a record call) does not make its metric fresh. */
function healthRows(db: Database.Database, now: number): HealthInput[] {
  return db
    .prepare(
      `SELECT d.id, d.class, d.cadence_seconds, d.retired_at,
              (SELECT MAX(ts) FROM observation o WHERE o.metric_id = d.id AND o.ts <= ?) AS newest_ts,
              h.last_success_ts, h.last_error, h.last_error_ts, h.consecutive_failures
         FROM metric_definition d
         LEFT JOIN metric_health h ON h.metric_id = d.id
        ORDER BY d.id`,
    )
    .all(now) as HealthInput[];
}

export function listMetricHealthFromDb(
  db: Database.Database,
  now: number,
  defaultDays = DEFAULT_STALE_DAYS,
): MetricHealth[] {
  return healthRows(db, now).map((r) => evaluateHealth(r, now, defaultDays));
}

export function listMetricHealth(
  cfg: ControlPanelResolvedConfig,
  now = Date.now(),
): MetricHealth[] {
  return listMetricHealthFromDb(getDb(cfg), now, cfg.staleness.defaultDays);
}

/** "19 Sep", or "19 Sep 2025" outside the current year. Local time. */
export function shortDate(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const mon = MONTHS[d.getMonth()];
  const y = d.getFullYear() === new Date(now).getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${mon}${y}`;
}

function staleLine(h: MetricHealth, now: number): string {
  const since = h.newestTs == null ? "no data yet" : `no data since ${shortDate(h.newestTs, now)}`;
  return `- \`${h.id}\`: ${since}${h.reason ? `: ${h.reason}` : ""}`;
}

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name),
  );
}

export type StaleAlertResult = {
  stale: string[];
  /** Metrics that turned stale in this pass. */
  newlyStale: string[];
  task: "raised" | "updated" | "resolved" | "unchanged" | "no-task-table" | "disabled";
};

/**
 * Bring alert_state and the owner task in line with the current stale set.
 * Idempotent: a second pass with nothing changed writes nothing, so the task's
 * updated_at (which the mail-triage view reads as "this changed") moves only on real news.
 *
 * Raise rule: the task is (re)opened only when a metric TURNS stale. If the
 * owner dismisses or drops it, it stays closed until another metric turns stale.
 */
export function syncStaleAlertInDb(
  db: Database.Database,
  now: number,
  opts: { defaultDays?: number; raiseTask?: boolean } = {},
): StaleAlertResult {
  const health = listMetricHealthFromDb(db, now, opts.defaultDays);
  const staleList = health.filter((h) => h.state === "stale");
  const stale = new Set(staleList.map((h) => h.id));
  const prev = new Map(
    (
      db.prepare(`SELECT metric_id, status FROM alert_state`).all() as Array<{
        metric_id: string;
        status: string;
      }>
    ).map((r) => [r.metric_id, r.status]),
  );
  const newlyStale: string[] = [];
  const upsert = db.prepare(
    `INSERT INTO alert_state (metric_id, status, last_changed_ts, last_routed_ts)
     VALUES (@id, @status, @now, @routed)
     ON CONFLICT(metric_id) DO UPDATE SET status = excluded.status,
       last_changed_ts = excluded.last_changed_ts,
       last_routed_ts = COALESCE(excluded.last_routed_ts, alert_state.last_routed_ts)`,
  );

  const result = db.transaction((): StaleAlertResult["task"] => {
    for (const h of health) {
      const was = prev.get(h.id);
      const isStale = stale.has(h.id);
      if (isStale && was !== "red") {
        newlyStale.push(h.id);
        upsert.run({ id: h.id, status: "red", now, routed: now });
      } else if (!isStale && was === "red") {
        upsert.run({ id: h.id, status: "green", now, routed: null });
      }
    }
    if (opts.raiseTask === false) {
      return "disabled";
    }
    // The task table belongs to tinkerclaw-task-panel. Never create it.
    if (!tableExists(db, "task")) {
      return "no-task-table";
    }

    const task = db
      .prepare(`SELECT status, text, context_md FROM task WHERE id = ?`)
      .get(STALE_TASK_ID) as
      | { status: string; text: string; context_md: string | null }
      | undefined;
    const isOpen = task?.status === "open" || task?.status === "in_progress";

    if (staleList.length === 0) {
      if (!isOpen) {
        return "unchanged";
      }
      db.prepare(
        `UPDATE task SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE id = ?`,
      ).run(now, now, STALE_TASK_ID);
      return "resolved";
    }

    const n = staleList.length;
    const text = `Pulse: ${n} graph line${n === 1 ? " has" : "s have"} stopped updating`;
    const context =
      `These metrics have had no new point for longer than their threshold ` +
      `(3× their cadence, or ${opts.defaultDays ?? DEFAULT_STALE_DAYS} days). The reason is the poller's last error.\n\n` +
      staleList.map((h) => staleLine(h, now)).join("\n") +
      `\n\nFix the source, or end a metric on purpose with pulsepanel.metrics.retire. ` +
      `This task resolves itself when every line has data again.`;

    if (!task) {
      db.prepare(
        `INSERT INTO task (id, text, context_md, status, source, source_ref, priority_rank,
                           carry_days, age_seconds, created_at, updated_at)
         VALUES (?, ?, ?, 'open', ?, 'stale-metrics', 50, 0, 0, ?, ?)`,
      ).run(STALE_TASK_ID, text, context, STALE_TASK_SOURCE, now, now);
      return "raised";
    }
    if (!isOpen) {
      if (newlyStale.length === 0) {
        return "unchanged";
      }
      db.prepare(
        `UPDATE task SET status = 'open', resolved_at = NULL, dismissal_kind = NULL,
                         dismissal_note = NULL, text = ?, context_md = ?, updated_at = ?
          WHERE id = ?`,
      ).run(text, context, now, STALE_TASK_ID);
      return "raised";
    }
    // Open: edit in place only when the list itself changed. The context carries
    // dates and reasons, which do not change by themselves from pass to pass.
    if (task.text === text && task.context_md === context) {
      return "unchanged";
    }
    db.prepare(`UPDATE task SET text = ?, context_md = ?, updated_at = ? WHERE id = ?`).run(
      text,
      context,
      now,
      STALE_TASK_ID,
    );
    return "updated";
  })();

  return { stale: [...stale], newlyStale, task: result };
}

export function syncStaleAlert(
  cfg: ControlPanelResolvedConfig,
  now = Date.now(),
): StaleAlertResult {
  return syncStaleAlertInDb(getDb(cfg), now, {
    defaultDays: cfg.staleness.defaultDays,
    raiseTask: cfg.staleness.raiseTask,
  });
}

/** End a metric on purpose (or undo it with `at: null`). Returns false if no such metric. */
export function setMetricRetired(
  cfg: ControlPanelResolvedConfig,
  metricId: string,
  at: number | null,
): boolean {
  const r = getDb(cfg)
    .prepare(`UPDATE metric_definition SET retired_at = ?, updated_at = ? WHERE id = ?`)
    .run(at, Date.now(), metricId);
  return r.changes > 0;
}
