/**
 * FORK: tinkerclaw-task-panel — task CRUD + diff-aware import.
 *
 * All task operations live here. The RPC layer (src/rpcs/tasks.ts) is a thin
 * shell that validates params and calls these functions; the auto-resolver
 * watcher and the briefing-import path both consume this module too.
 */
import type Database from "better-sqlite3";
import type { ControlPanelResolvedConfig } from "../paths.js";
import { getDb } from "./db.js";

export type TaskStatus =
  | "open"
  | "in_progress"
  | "resolved"
  | "dropped"
  | "dismissed"
  // v3.3 — user-snoozed indefinitely. Hidden from default filters; still
  // belongs to its axis; restored by setting status back to 'open'.
  | "back_burner";

// Axes are user data: the ids live in the task_axis table (seeded with a few
// generic defaults, then edited from the UI), so any non-empty id is valid here.
export type TaskAxis = string;

export type DismissalKind =
  | "not_a_task"
  | "not_relevant"
  | "wrong_priority"
  | "duplicate"
  | "out_of_scope"
  | "other";

export type Hands = "user" | "assistant" | "either";

export type TaskRow = {
  id: string;
  text: string;
  context_md: string | null;
  status: TaskStatus;
  source: string;
  source_ref: string | null;
  briefing_pass_id: string | null;
  priority_axis: TaskAxis | null;
  priority_rank: number;
  carry_days: number;
  age_seconds: number;
  due_date: string | null;
  dismissal_kind: DismissalKind | null;
  dismissal_note: string | null;
  est_minutes: number | null;
  hands: Hands | null;
  operator_id: string | null;
  inferred_signal_json: string | null;
  metadata_json: string | null;
  recurrence_rule_text: string | null;
  recurrence_parent_id: string | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
};

export type TaskListFilter = {
  status?: TaskStatus | TaskStatus[];
  axis?: TaskAxis | TaskAxis[];
  briefing_pass_id?: string;
  due_date_filter?: "today" | "upcoming" | "all" | "overdue";
  since_ts?: number;
  limit?: number;
  operatorId?: string | null;
  includeShared?: boolean;
};

export type TaskAddInput = {
  id?: string;
  text: string;
  context_md?: string | null;
  source?: string;
  source_ref?: string | null;
  briefing_pass_id?: string | null;
  priority_axis?: TaskAxis | null;
  priority_rank?: number;
  due_date?: string | null;
  est_minutes?: number | null;
  hands?: Hands | null;
  operator_id?: string | null;
  inferred_signal?: unknown;
  metadata?: unknown;
  recurrence_rule_text?: string | null;
  recurrence_parent_id?: string | null;
};

export type TaskUpdateInput = {
  id: string;
  status?: TaskStatus;
  text?: string;
  context_md?: string | null;
  priority_axis?: TaskAxis | null;
  priority_rank?: number;
  due_date?: string | null;
  est_minutes?: number | null;
  hands?: Hands | null;
  operator_id?: string | null;
  inferred_signal?: unknown;
  metadata?: unknown;
  note?: string;
};

export type TaskEventKind =
  | "created"
  | "status_changed"
  | "note"
  | "auto_resolved"
  | "dismissed"
  | "rescheduled"
  | "context_added"
  | "imported";

export function todayISO(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function ensureUnixMs(): number {
  return Date.now();
}

function recordEvent(
  db: Database.Database,
  taskId: string,
  kind: TaskEventKind,
  payload?: unknown,
) {
  db.prepare(`INSERT INTO task_event (task_id, ts, kind, payload_json) VALUES (?, ?, ?, ?)`).run(
    taskId,
    ensureUnixMs(),
    kind,
    payload === undefined ? null : JSON.stringify(payload),
  );
}

/** Adds a task, or changes a known one (same id): what the caller does not give stays as it is (`updateTask` clears). */
export function addTask(cfg: ControlPanelResolvedConfig, input: TaskAddInput): TaskRow {
  const db = getDb(cfg);
  const now = ensureUnixMs();
  const id =
    input.id?.trim() || `task-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const known = getTaskById(cfg, id) !== null;

  db.prepare(
    `INSERT INTO task (
      id, text, context_md, status, source, source_ref, briefing_pass_id,
      priority_axis, priority_rank, carry_days, age_seconds, due_date,
      est_minutes, hands, operator_id, inferred_signal_json, metadata_json,
      recurrence_rule_text, recurrence_parent_id, created_at, updated_at
    ) VALUES (
      @id, @text, @context_md, 'open', @source, @source_ref, @briefing_pass_id,
      @priority_axis, @priority_rank, 0, 0, @due_date,
      @est_minutes, @hands, @operator_id, @inferred_signal_json, @metadata_json,
      @recurrence_rule_text, @recurrence_parent_id, @now, @now
    )
    ON CONFLICT(id) DO UPDATE SET
      text = excluded.text,
      context_md = COALESCE(excluded.context_md, task.context_md),
      source_ref = COALESCE(excluded.source_ref, task.source_ref),
      briefing_pass_id = COALESCE(excluded.briefing_pass_id, task.briefing_pass_id),
      priority_axis = COALESCE(excluded.priority_axis, task.priority_axis),
      priority_rank = COALESCE(@new_rank, task.priority_rank),
      due_date = COALESCE(excluded.due_date, task.due_date),
      est_minutes = COALESCE(excluded.est_minutes, task.est_minutes),
      hands = COALESCE(excluded.hands, task.hands),
      operator_id = COALESCE(excluded.operator_id, task.operator_id),
      inferred_signal_json = COALESCE(excluded.inferred_signal_json, task.inferred_signal_json),
      metadata_json = COALESCE(excluded.metadata_json, task.metadata_json),
      recurrence_rule_text = COALESCE(excluded.recurrence_rule_text, task.recurrence_rule_text),
      recurrence_parent_id = COALESCE(excluded.recurrence_parent_id, task.recurrence_parent_id),
      updated_at = @now
    `,
  ).run({
    id,
    text: input.text,
    context_md: input.context_md ?? null,
    source: input.source ?? "manual",
    source_ref: input.source_ref ?? null,
    briefing_pass_id: input.briefing_pass_id ?? null,
    priority_axis: input.priority_axis ?? null,
    priority_rank: input.priority_rank ?? 50,
    new_rank: input.priority_rank ?? null,
    due_date: input.due_date ?? null,
    est_minutes: input.est_minutes ?? null,
    hands: input.hands ?? null,
    operator_id: input.operator_id ?? null,
    inferred_signal_json:
      input.inferred_signal == null ? null : JSON.stringify(input.inferred_signal),
    metadata_json: input.metadata == null ? null : JSON.stringify(input.metadata),
    recurrence_rule_text: input.recurrence_rule_text ?? null,
    recurrence_parent_id: input.recurrence_parent_id ?? null,
    now,
  });

  const row = getTaskById(cfg, id);
  if (!row) throw new Error(`[task-panel] addTask: failed to read back inserted row ${id}`);
  recordEvent(db, id, known ? "imported" : "created", {
    source: input.source ?? "manual",
    // Whether this call set a day, and whether a briefing made it (`dayIsOf`).
    briefing_pass_id: input.briefing_pass_id ?? undefined,
    due_date: input.due_date ?? undefined,
  });
  return row;
}

export function getTaskById(cfg: ControlPanelResolvedConfig, id: string): TaskRow | null {
  const db = getDb(cfg);
  const row = db.prepare(`SELECT * FROM task WHERE id = ?`).get(id) as TaskRow | undefined;
  if (!row) return null;
  return withComputedAge(row);
}

export function listTasks(cfg: ControlPanelResolvedConfig, filter: TaskListFilter = {}): TaskRow[] {
  const db = getDb(cfg);
  const where: string[] = [];
  const params: Record<string, unknown> = {};

  if (filter.status) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    where.push(`status IN (${statuses.map((_, i) => `@status${i}`).join(",")})`);
    statuses.forEach((s, i) => {
      params[`status${i}`] = s;
    });
  }
  if (filter.axis) {
    const axes = Array.isArray(filter.axis) ? filter.axis : [filter.axis];
    where.push(`priority_axis IN (${axes.map((_, i) => `@axis${i}`).join(",")})`);
    axes.forEach((a, i) => {
      params[`axis${i}`] = a;
    });
  }
  if (filter.briefing_pass_id) {
    where.push(`briefing_pass_id = @briefing_pass_id`);
    params.briefing_pass_id = filter.briefing_pass_id;
  }
  if (filter.operatorId) {
    if (filter.includeShared === false) {
      where.push(`operator_id = @operator_id`);
    } else {
      where.push(`(operator_id = @operator_id OR operator_id IS NULL)`);
    }
    params.operator_id = filter.operatorId;
  }
  if (filter.since_ts !== undefined) {
    where.push(`updated_at >= @since_ts`);
    params.since_ts = filter.since_ts;
  }
  if (filter.due_date_filter) {
    const today = todayISO();
    switch (filter.due_date_filter) {
      case "today":
        where.push(`(due_date IS NULL OR due_date <= @today)`);
        params.today = today;
        break;
      case "upcoming":
        where.push(`due_date > @today`);
        params.today = today;
        break;
      case "overdue":
        where.push(
          `due_date IS NOT NULL AND due_date < @today AND status IN ('open','in_progress')`,
        );
        params.today = today;
        break;
      case "all":
      default:
        break;
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = filter.limit ?? 500;

  const rows = db
    .prepare(
      `SELECT * FROM task ${whereSql} ORDER BY
         CASE status WHEN 'in_progress' THEN 0 WHEN 'open' THEN 1 WHEN 'back_burner' THEN 2 WHEN 'resolved' THEN 3 WHEN 'dropped' THEN 4 ELSE 5 END,
         priority_axis,
         priority_rank,
         updated_at DESC
       LIMIT ${Number(limit)}`,
    )
    .all(params) as TaskRow[];

  return rows.map(withComputedAge);
}

export function updateTask(cfg: ControlPanelResolvedConfig, input: TaskUpdateInput): TaskRow {
  const db = getDb(cfg);
  const existing = getTaskById(cfg, input.id);
  if (!existing) throw new Error(`[task-panel] updateTask: no task with id ${input.id}`);

  const now = ensureUnixMs();
  const fields: string[] = [];
  const params: Record<string, unknown> = { id: input.id, now };

  const statusChanged = input.status !== undefined && input.status !== existing.status;

  for (const [key, value] of Object.entries(input)) {
    if (key === "id" || key === "note" || value === undefined) continue;
    if (key === "inferred_signal") {
      fields.push(`inferred_signal_json = @inferred_signal_json`);
      params.inferred_signal_json = value === null ? null : JSON.stringify(value);
      continue;
    }
    if (key === "metadata") {
      fields.push(`metadata_json = @metadata_json`);
      params.metadata_json = value === null ? null : JSON.stringify(value);
      continue;
    }
    fields.push(`${key} = @${key}`);
    params[key] = value;
  }
  fields.push(`updated_at = @now`);
  if (statusChanged && input.status === "resolved") {
    fields.push(`resolved_at = @now`);
  } else if (statusChanged && input.status !== "resolved" && existing.status === "resolved") {
    fields.push(`resolved_at = NULL`);
  }

  if (fields.length === 1 && !input.note) {
    return existing;
  }

  // "Snooze until tomorrow" on the page takes the day off the card with it. Nobody has chosen that, unless the day was
  // the person's own: then the task stays theirs.
  const bySnooze =
    input.status === "back_burner" &&
    input.due_date === null &&
    dayIsOf(cfg, input.id) !== "person";

  db.prepare(`UPDATE task SET ${fields.join(", ")} WHERE id = @id`).run(params);

  // Also for a status that the task had already, when it comes with a note: a task that a briefing had dropped can be
  // dropped by the person too, and then it is theirs.
  if (statusChanged || (input.status && input.note)) {
    recordEvent(db, input.id, "status_changed", {
      from: existing.status,
      to: input.status,
      note: input.note,
    });
  } else if (input.note) {
    recordEvent(db, input.id, "note", { note: input.note });
  }
  if (input.due_date !== undefined && input.due_date !== existing.due_date) {
    recordEvent(db, input.id, "rescheduled", {
      from: existing.due_date,
      to: input.due_date,
      by_snooze: bySnooze || undefined,
    });
  }

  const row = getTaskById(cfg, input.id);
  if (!row) throw new Error(`[task-panel] updateTask: failed to read back ${input.id}`);
  return row;
}

export function dismissTask(
  cfg: ControlPanelResolvedConfig,
  id: string,
  dismissal_kind: DismissalKind,
  dismissal_note?: string,
): TaskRow {
  const db = getDb(cfg);
  const existing = getTaskById(cfg, id);
  if (!existing) throw new Error(`[task-panel] dismissTask: no task with id ${id}`);

  const now = ensureUnixMs();
  db.prepare(
    `UPDATE task SET status = 'dismissed', dismissal_kind = @kind, dismissal_note = @note, updated_at = @now WHERE id = @id`,
  ).run({ id, kind: dismissal_kind, note: dismissal_note ?? null, now });

  recordEvent(db, id, "dismissed", { dismissal_kind, dismissal_note });
  const row = getTaskById(cfg, id);
  if (!row) throw new Error(`[task-panel] dismissTask: failed to read back ${id}`);
  return row;
}

export function rescheduleTask(
  cfg: ControlPanelResolvedConfig,
  id: string,
  due_date: string,
): TaskRow {
  const db = getDb(cfg);
  const existing = getTaskById(cfg, id);
  if (!existing) throw new Error(`[task-panel] rescheduleTask: no task with id ${id}`);

  const now = ensureUnixMs();
  db.prepare(`UPDATE task SET due_date = @due_date, updated_at = @now WHERE id = @id`).run({
    id,
    due_date,
    now,
  });

  recordEvent(db, id, "rescheduled", { from: existing.due_date, to: due_date });
  const row = getTaskById(cfg, id);
  if (!row) throw new Error(`[task-panel] rescheduleTask: failed to read back ${id}`);
  return row;
}

/**
 * Who last set the task's day or took it away. Undefined: nobody did, a snooze took the briefing's, or it was not noted.
 * Before 2026-12-22 a briefing noted nothing, so the last note can tell of another day than the task has.
 */
export function dayIsOf(
  cfg: ControlPanelResolvedConfig,
  id: string,
): "person" | "briefing" | undefined {
  const last = getDb(cfg)
    .prepare(
      `SELECT CASE WHEN json_extract(payload_json, '$.by_snooze') THEN NULL
         WHEN kind = 'rescheduled' AND json_extract(payload_json, '$.to') IS NOT
           (SELECT due_date FROM task WHERE id = task_id) THEN NULL
         WHEN kind = 'rescheduled' OR json_extract(payload_json, '$.briefing_pass_id') IS NULL THEN 'person'
         ELSE 'briefing' END FROM task_event
       WHERE task_id = ? AND (kind = 'rescheduled' OR json_extract(payload_json, '$.due_date') IS NOT NULL)
       ORDER BY id DESC LIMIT 1`,
    )
    .pluck()
    .get(id) as "person" | "briefing" | null | undefined;
  return last ?? undefined;
}

/** Nothing of the task stays but its id, so that a briefing which names it again does not bring it back. */
export function removeTask(cfg: ControlPanelResolvedConfig, id: string): boolean {
  const db = getDb(cfg);
  return db.transaction(() => {
    const removed = db.prepare(`DELETE FROM task WHERE id = ?`).run(id).changes > 0;
    if (removed) {
      db.prepare(`INSERT OR REPLACE INTO task_removed (id, removed_at) VALUES (?, ?)`).run(
        id,
        ensureUnixMs(),
      );
    }
    return removed;
  })();
}

export function isRemovedTask(cfg: ControlPanelResolvedConfig, id: string): boolean {
  return getDb(cfg).prepare(`SELECT 1 FROM task_removed WHERE id = ?`).get(id) !== undefined;
}

export type TaskProgress = {
  pass_id: string | null;
  denominator: number;
  numerator: number;
  by_axis: Array<{ axis: TaskAxis | "unknown"; denominator: number; numerator: number }>;
};

export function getProgress(cfg: ControlPanelResolvedConfig, passId?: string | null): TaskProgress {
  const db = getDb(cfg);
  let passIds = passId ? [passId] : [];
  if (!passId) {
    // Every pass delivered to the user today, the latest first: a second briefing adds its tasks to the morning's.
    const rows = db
      .prepare(
        `SELECT id FROM briefing_pass
         WHERE date = ? AND delivered_to_user_at IS NOT NULL
         ORDER BY pass_number DESC`,
      )
      .all(todayISO()) as Array<{ id: string }>;
    passIds = rows.map((r) => r.id);
  }

  if (passIds.length === 0) {
    return { pass_id: null, denominator: 0, numerator: 0, by_axis: [] };
  }
  const inPasses = `briefing_pass_id IN (${passIds.map(() => "?").join(",")})`;

  // FORK 2026-05-13 — dismiss/drop merged into a single "deleted" affordance
  // in the UI. Progress math collapses with it: deleted tasks (both legacy
  // 'dismissed' and new 'dropped') leave the pass entirely (denom -1, num
  // unchanged). 'resolved' is the only numerator contributor. Honest reading
  // of "how many of today's tasks did I actually complete" — deleted ≠ done.
  const overall = db
    .prepare(
      `SELECT
         COUNT(*) FILTER (WHERE status NOT IN ('dropped','dismissed')) AS denom,
         COUNT(*) FILTER (WHERE status = 'resolved') AS num
       FROM task WHERE ${inPasses}`,
    )
    .get(...passIds) as { denom: number; num: number };

  const byAxisRows = db
    .prepare(
      `SELECT COALESCE(priority_axis, 'unknown') AS axis,
         COUNT(*) FILTER (WHERE status NOT IN ('dropped','dismissed')) AS denom,
         COUNT(*) FILTER (WHERE status = 'resolved') AS num
       FROM task WHERE ${inPasses}
       GROUP BY priority_axis`,
    )
    .all(...passIds) as Array<{ axis: TaskAxis | "unknown"; denom: number; num: number }>;

  return {
    pass_id: passIds[0],
    denominator: overall.denom,
    numerator: overall.num,
    by_axis: byAxisRows.map((r) => ({
      axis: r.axis,
      denominator: r.denom,
      numerator: r.num,
    })),
  };
}

function withComputedAge(row: TaskRow): TaskRow {
  const ageMs = Date.now() - row.created_at;
  return { ...row, age_seconds: Math.max(0, Math.floor(ageMs / 1000)) };
}
