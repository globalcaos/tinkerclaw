-- FORK: tinkerclaw-pulse-panel — full SQLite schema (v3.5 — task_axis hierarchy).
-- Schema migrations run forward-only from migrations.ts; this file is the
-- canonical state after all migrations are applied. The migration runner
-- compares user_version against the migrations table.
--
-- All tables live in one file (`store.db`) under the configured dataDir.
-- WAL mode is enabled at boot for concurrent read-during-write.
--
-- OWNERSHIP (2026-09-08). This file documents every table in the shared store,
-- but the Pulse panel only CREATES the ones it owns:
--   Pulse-owned, always created  : metric_definition, observation, alert_state,
--                                  metric_health, panel_pin
--                                  (PULSE_PANEL_SCHEMA_SQL)
--   Task-panel-owned, opt-in only: briefing_pass, task, task_axis,
--                                  task_est_preset, task_event,
--                                  calendar_event_cache (TASK_PANEL_SCHEMA_SQL,
--                                  applied only under `manageTaskSchema: true`;
--                                  tinkerclaw-task-panel creates and migrates
--                                  them itself).

------------------------------------------------------------------------------
-- METRICS (LIVE + SNAPSHOT)
------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS metric_definition (
  id TEXT PRIMARY KEY,
  class TEXT NOT NULL CHECK (class IN ('LIVE','SNAPSHOT')),
  source TEXT NOT NULL,
  cadence_seconds INTEGER,
  template TEXT NOT NULL,
  labels_schema TEXT,
  alert_rule_json TEXT,
  retention_days INTEGER NOT NULL DEFAULT 90,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- 2026-11-21: set when a metric is ended on purpose (its source is gone). An
  -- ended metric is no longer polled and never counts as stale. Older stores
  -- get the column from addRetiredAtColumn (db.ts).
  retired_at INTEGER
);

CREATE TABLE IF NOT EXISTS observation (
  metric_id TEXT NOT NULL REFERENCES metric_definition(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  value REAL NOT NULL,
  labels_json TEXT,
  PRIMARY KEY (metric_id, ts)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS observation_metric_ts ON observation(metric_id, ts DESC);

CREATE TABLE IF NOT EXISTS alert_state (
  metric_id TEXT PRIMARY KEY REFERENCES metric_definition(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('green','yellow','red')),
  last_changed_ts INTEGER NOT NULL,
  last_routed_ts INTEGER,
  last_value REAL
);

-- 2026-11-21: each polled metric's health, so a source that keeps failing is
-- visible on its graph instead of only in a log nobody reads. last_error is the
-- poller's own message, cut short and with anything token-shaped removed.
CREATE TABLE IF NOT EXISTS metric_health (
  metric_id TEXT PRIMARY KEY REFERENCES metric_definition(id) ON DELETE CASCADE,
  last_success_ts INTEGER,
  last_error TEXT,
  last_error_ts INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
);

------------------------------------------------------------------------------
-- BRIEFING PASS (v3.1 — for progress-anchor tracking)
------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS briefing_pass (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  pass_number INTEGER NOT NULL,
  delivered_to_user_at INTEGER,
  initial_task_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS briefing_pass_date ON briefing_pass(date);

------------------------------------------------------------------------------
-- TASKS (v3.1)
------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  context_md TEXT,
  status TEXT NOT NULL CHECK (status IN ('open','in_progress','resolved','dropped','dismissed')),
  source TEXT NOT NULL,
  source_ref TEXT,
  briefing_pass_id TEXT REFERENCES briefing_pass(id),
  -- Any axis id: axes are user data in task_axis (no enumerated CHECK).
  priority_axis TEXT,
  priority_rank INTEGER NOT NULL DEFAULT 50,
  carry_days INTEGER NOT NULL DEFAULT 0,
  age_seconds INTEGER NOT NULL DEFAULT 0,
  due_date TEXT,
  dismissal_kind TEXT CHECK (dismissal_kind IN ('not_a_task','not_relevant','wrong_priority','duplicate','out_of_scope','other')),
  dismissal_note TEXT,
  est_minutes INTEGER,
  hands TEXT CHECK (hands IN ('user','assistant','either')),
  inferred_signal_json TEXT,
  metadata_json TEXT,
  recurrence_rule_text TEXT,
  recurrence_parent_id TEXT REFERENCES task(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS task_open_priority ON task(status, priority_axis, priority_rank) WHERE status IN ('open','in_progress');
CREATE INDEX IF NOT EXISTS task_resolved_recent ON task(resolved_at DESC) WHERE status = 'resolved';
CREATE INDEX IF NOT EXISTS task_due_date ON task(due_date) WHERE due_date IS NOT NULL;
CREATE INDEX IF NOT EXISTS task_briefing_pass ON task(briefing_pass_id);
CREATE INDEX IF NOT EXISTS task_dismissed ON task(status, dismissal_kind) WHERE status = 'dismissed';
CREATE INDEX IF NOT EXISTS task_recurring ON task(recurrence_parent_id) WHERE recurrence_parent_id IS NOT NULL;

------------------------------------------------------------------------------
-- TASK TAXONOMIES (v3.3 + v3.5 hierarchy)
-- task_axis     : user-managed categories (replaces hardcoded EXEC_AXIS_ORDER);
--                 v3.5 adds parent_id for two-level group → sub-group nesting.
-- task_est_preset : user-managed estimation presets (replaces free numeric input)
-- Both seeded with the prior hardcoded defaults on first migration; see
-- seedTaxonomyDefaults() in db.ts.
------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS task_axis (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 100,
  parent_id TEXT REFERENCES task_axis(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_axis_position ON task_axis(position);
-- task_axis_parent index is created by the addAxisParentIdColumn migration
-- (db.ts), NOT here. Reason: getDb() runs this schema.exec() BEFORE the
-- migration; on existing v3.3 DBs the column does not exist yet, so a
-- CREATE INDEX here would throw "no such column: parent_id" and crash
-- gateway boot. The migration creates the column AND the index in lockstep.

CREATE TABLE IF NOT EXISTS task_est_preset (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  minutes INTEGER NOT NULL,
  label TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 100,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_est_preset_position ON task_est_preset(position);

CREATE TABLE IF NOT EXISTS task_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT
);
CREATE INDEX IF NOT EXISTS task_event_task_ts ON task_event(task_id, ts DESC);

------------------------------------------------------------------------------
-- CALENDAR EVENT CACHE (v3.1)
------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS calendar_event_cache (
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  date TEXT NOT NULL,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER,
  all_day INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  attendees_json TEXT,
  location TEXT,
  metadata_json TEXT,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (source, event_id)
);
CREATE INDEX IF NOT EXISTS calendar_event_date ON calendar_event_cache(date);
CREATE INDEX IF NOT EXISTS calendar_event_start ON calendar_event_cache(start_ts);

------------------------------------------------------------------------------
-- DASHBOARD LAYOUT (which panels are pinned to which surface)
------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS panel_pin (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  metric_id TEXT NOT NULL REFERENCES metric_definition(id) ON DELETE CASCADE,
  surface TEXT NOT NULL CHECK (surface IN ('exec_graphs','exec_traffic_light','dev_tab','traffic_strip')),
  position INTEGER NOT NULL DEFAULT 100,
  size TEXT NOT NULL DEFAULT 'small' CHECK (size IN ('tiny','small','medium','large')),
  range TEXT NOT NULL DEFAULT '24h',
  template_override TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS panel_pin_surface ON panel_pin(surface, position);
