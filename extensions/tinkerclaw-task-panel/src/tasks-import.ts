/**
 * FORK: tinkerclaw-task-panel — diff-aware import from briefing manifests.
 *
 * The morning briefing emits a ctrl-panel-tasks JSON block at end-of-run.
 * This module reconciles that manifest against the current task table per the
 * rules in SPEC §4.2 (`tasks.import` diff semantics).
 */
import type { ControlPanelResolvedConfig } from "./paths.js";
import { upsertBriefingPass } from "./store/briefing-pass.js";
import { getDb } from "./store/db.js";
import {
  addTask,
  dayIsOf,
  isRemovedTask,
  todayISO,
  updateTask,
  type DismissalKind,
  type TaskAxis,
  type TaskRow,
  type Hands,
} from "./store/tasks.js";

export type TaskManifestEntry = {
  id: string;
  text: string;
  context_md?: string | null;
  priority_axis?: TaskAxis;
  priority_rank?: number;
  est_minutes?: number;
  hands?: Hands;
  source_ref?: string;
  due_date?: string;
  inferred_signal?: unknown;
  metadata?: unknown;
  recurrence_rule_text?: string;
  force_reopen?: boolean;
};

export type TaskManifest = {
  version: 1 | 2;
  pass_id: string;
  delivered_to_user_at?: number;
  prune_missing?: boolean;
  tasks: TaskManifestEntry[];
};

export type ImportResult = {
  pass_id: string;
  inserted: string[];
  updated: string[];
  skipped_dismissed: Array<{ id: string; dismissal_kind: DismissalKind | null }>;
  dropped_missing: string[];
};

const DROPPED_BY_IMPORT = "manifest_omission";

/** The task was dropped, and by this importer: an earlier briefing had left it out. */
function droppedByImport(db: ReturnType<typeof getDb>, task: TaskRow): boolean {
  if (task.status !== "dropped") {
    return false;
  }
  const last = db
    .prepare(
      `SELECT payload_json FROM task_event WHERE task_id = ? AND kind = 'status_changed'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(task.id) as { payload_json: string | null } | undefined;
  return JSON.parse(last?.payload_json ?? "{}")?.note === DROPPED_BY_IMPORT;
}

export function importTaskManifest(
  cfg: ControlPanelResolvedConfig,
  manifest: TaskManifest,
): ImportResult {
  const date = manifest.pass_id.split(".")[0] ?? new Date().toISOString().slice(0, 10);
  const passNumber = parseInt(manifest.pass_id.split("pass-").pop() ?? "1", 10) || 1;

  upsertBriefingPass(cfg, {
    id: manifest.pass_id,
    date,
    pass_number: passNumber,
    delivered_to_user_at: manifest.delivered_to_user_at ?? null,
    initial_task_count: manifest.tasks.length,
  });

  const db = getDb(cfg);
  const existing = new Map<string, TaskRow>();
  if (manifest.tasks.length > 0) {
    const placeholders = manifest.tasks.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT * FROM task WHERE id IN (${placeholders})`)
      .all(...manifest.tasks.map((t) => t.id)) as TaskRow[];
    for (const r of rows) existing.set(r.id, r);
  }

  const result: ImportResult = {
    pass_id: manifest.pass_id,
    inserted: [],
    updated: [],
    skipped_dismissed: [],
    dropped_missing: [],
  };

  // SPEC.md, `tasks.import`: a day that the person chose stands, also once it has come. A task that is done, deleted,
  // snoozed or moved to a later day is not the briefing's any more.
  const today = todayISO();
  const isLater = (t: TaskRow) => (t.due_date ?? "").slice(0, 10) > today;
  const hasDayOfPerson = (t: TaskRow) =>
    (dayIsOf(cfg, t.id) ?? (isLater(t) ? "person" : "briefing")) === "person";
  const isStillTheBriefings = (t: TaskRow) =>
    (t.status === "open" || t.status === "in_progress") && !(isLater(t) && hasDayOfPerson(t));

  // The day's progress counts the briefings that were read today. One that nobody has read yet takes no task from them.
  const readToday = db
    .prepare(`SELECT id FROM briefing_pass WHERE date = ? AND delivered_to_user_at IS NOT NULL`)
    .pluck()
    .all(today) as string[];
  const passOf = (t: TaskRow) =>
    readToday.includes(t.briefing_pass_id ?? "") && !readToday.includes(manifest.pass_id)
      ? t.briefing_pass_id
      : manifest.pass_id;

  for (const entry of manifest.tasks) {
    const prior = existing.get(entry.id);

    if (!prior) {
      if (isRemovedTask(cfg, entry.id)) {
        result.skipped_dismissed.push({ id: entry.id, dismissal_kind: null });
        continue;
      }
      addTask(cfg, {
        id: entry.id,
        text: entry.text,
        context_md: entry.context_md ?? null,
        source: "briefing",
        source_ref: entry.source_ref ?? null,
        briefing_pass_id: manifest.pass_id,
        priority_axis: entry.priority_axis ?? null,
        priority_rank: entry.priority_rank,
        due_date: entry.due_date ?? null,
        est_minutes: entry.est_minutes ?? null,
        hands: entry.hands ?? null,
        inferred_signal: entry.inferred_signal,
        metadata: entry.metadata,
        recurrence_rule_text: entry.recurrence_rule_text ?? null,
      });
      result.inserted.push(entry.id);
      continue;
    }

    if (prior.status === "dismissed") {
      result.skipped_dismissed.push({ id: entry.id, dismissal_kind: prior.dismissal_kind });
      continue;
    }

    const comesBack =
      prior.status === "resolved" ? entry.force_reopen === true : droppedByImport(db, prior);
    if (!comesBack && !isStillTheBriefings(prior)) {
      continue;
    }

    addTask(cfg, {
      id: entry.id,
      text: entry.text,
      context_md: entry.context_md ?? null,
      source: prior.source,
      source_ref: entry.source_ref ?? null,
      briefing_pass_id: passOf(prior),
      priority_axis: entry.priority_axis ?? null,
      priority_rank: entry.priority_rank,
      // A done task that a briefing opens again is a new round, with a day of its own.
      due_date:
        prior.status !== "resolved" && hasDayOfPerson(prior) ? null : (entry.due_date ?? null),
      est_minutes: entry.est_minutes ?? null,
      hands: entry.hands ?? null,
      inferred_signal: entry.inferred_signal,
      metadata: entry.metadata,
      recurrence_rule_text: entry.recurrence_rule_text ?? null,
    });
    if (comesBack) {
      const note = prior.status === "resolved" ? "force_reopen" : "named_again";
      updateTask(cfg, { id: entry.id, status: "open", note });
    }
    result.updated.push(entry.id);
  }

  if (manifest.prune_missing) {
    const manifestIds = new Set(manifest.tasks.map((t) => t.id));
    // Not listTasks: it is a page for the screen and stops at 500 rows.
    const briefingOpenTasks = db
      .prepare(
        "SELECT * FROM task WHERE source = 'briefing' AND status IN ('open','in_progress') ORDER BY id",
      )
      .all() as TaskRow[];
    for (const orphan of briefingOpenTasks) {
      if (manifestIds.has(orphan.id) || hasDayOfPerson(orphan)) {
        continue;
      }
      updateTask(cfg, { id: orphan.id, status: "dropped", note: DROPPED_BY_IMPORT });
      result.dropped_missing.push(orphan.id);
    }
  }

  return result;
}
