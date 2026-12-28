// The THALAMUS v4 store (design doc sections 8 and 13A.3): one SQLite file, WAL, its own schema version.
//
// WHAT THIS IS FOR. Shadow mode is only worth running if what it would have done is written down: every per-call
// decision with its options, vetoes, prices and ladder, what happened to it, and, for the enhancement short list,
// what was shown, what the agent actually used and how the task ended. The nightly loop (phase F) reads this file.
//
// TWO FILES, ONE LEDGER (charter ruling C1). This is Thalamus's own file. It is joined to the amygdala's by
// `situation_id`, never by writing into the amygdala's file, so the two plugins keep their own migrations.
//
// NO BODIES. Nothing here stores a request or a response: that is what made the LLM ledger 2.6 GB. Decisions keep
// numbers and route keys; the one place text is kept is `enh_cards` (the cards Jev reads), which is our own data, and the
// tutors' one-line reasons (`routing_reviews`, `enh_reviews`, 2026-10-25).
//
// A FOLDER THAT MAY NOT EXIST. The data folder is created here, with mode 0700, on open; it is never assumed.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import Database from "better-sqlite3";
import type {
  CalibrationMap,
  CallDecision,
  EnhancementCard,
  Estimate,
  Ladder,
  LedgerRow,
  OutcomeFact,
  RungTimeStats,
  Shortlist,
  ShortlistEntry,
} from "openclaw/plugin-sdk/fork-thalamus";
import type {
  EffortEvent,
  LedgerRole,
  RoleCallRow,
  RoleLink,
  RoleLinkKind,
  RoleRunRow,
  RoleRunStart,
  RoleSink,
  RoleSource,
  RootRunLite,
  RunOutcome,
} from "./role-ledger.js";
import type { EnhReviewRow, RoutingReviewRow } from "./tutor.js";

export const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS decisions(
  id TEXT PRIMARY KEY, ts INT, session TEXT, run_id TEXT, call_index INT, lane TEXT, mode TEXT,
  task_read TEXT, step_read TEXT, situation_ref TEXT, dial_idx INT, private INT, degraded INT,
  incumbent TEXT, chosen TEXT, chosen_effort TEXT, chosen_feed TEXT, pick TEXT, pick_effort TEXT,
  switch_kind TEXT, switch_reason TEXT, n_star REAL, applied INT, would_change INT,
  price REAL, incumbent_price REAL, money_basis TEXT, reserved_reason TEXT,
  options_json TEXT, vetoes_json TEXT, ladder_json TEXT, compute_ms REAL);
CREATE INDEX IF NOT EXISTS decisions_run ON decisions(run_id, call_index);
CREATE INDEX IF NOT EXISTS decisions_ts ON decisions(ts);
CREATE INDEX IF NOT EXISTS decisions_would_change ON decisions(would_change) WHERE would_change=1;
CREATE TABLE IF NOT EXISTS outcomes(
  decision_id TEXT PRIMARY KEY REFERENCES decisions(id), ts INT, actual_model TEXT,
  input INT, cache_read INT, cache_write INT, output INT, duration_ms INT, ttft_ms INT,
  stop_reason TEXT, outcome TEXT, refused INT, money_basis TEXT);
CREATE TABLE IF NOT EXISTS enh_cards(
  card_id TEXT, version INT, family TEXT, kind TEXT, name TEXT, path TEXT, purpose TEXT, structure TEXT,
  also_json TEXT, status TEXT, origin TEXT, parent INT, replay_json TEXT, created_at INT,
  PRIMARY KEY(card_id, version));
CREATE TABLE IF NOT EXISTS enh_active(card_id TEXT PRIMARY KEY, version INT, since INT);
CREATE TABLE IF NOT EXISTS enh_uses(
  task_id TEXT PRIMARY KEY, ts INT, session TEXT, source TEXT, private INT, shuffled INT,
  shown_json TEXT, none_fits REAL, list_shown INT, list_reason TEXT, list_source TEXT,
  used_json TEXT, outcome TEXT, card_versions_json TEXT, question_version INT, mode TEXT);
CREATE INDEX IF NOT EXISTS enh_uses_ts ON enh_uses(ts);
CREATE INDEX IF NOT EXISTS enh_uses_session ON enh_uses(session, ts);
CREATE TABLE IF NOT EXISTS fresh_points(
  id TEXT PRIMARY KEY, ts INT, session TEXT, run_id TEXT, call_index INT, kind TEXT, mode TEXT,
  acted INT, reason TEXT, model TEXT, family TEXT, detail_json TEXT);
CREATE INDEX IF NOT EXISTS fresh_points_run ON fresh_points(run_id, kind);
CREATE INDEX IF NOT EXISTS fresh_points_ts ON fresh_points(ts);
CREATE TABLE IF NOT EXISTS raw_results(
  name TEXT PRIMARY KEY, ts INT, session TEXT, path TEXT, bytes INT, tokens INT, digest_tokens INT, tool TEXT,
  recalls INT DEFAULT 0, last_recall_ts INT);
CREATE TABLE IF NOT EXISTS subagent_calls(
  id TEXT PRIMARY KEY, ts INT, session TEXT, parent_tool_use_id TEXT, model TEXT,
  input INT, cache_read INT, cache_write INT, output INT);
CREATE INDEX IF NOT EXISTS subagent_calls_session ON subagent_calls(session, ts);
CREATE TABLE IF NOT EXISTS units(
  plan_id TEXT, unit_id TEXT, copy INT, ts INT, mode TEXT, deps_json TEXT, writes_json TEXT, model TEXT, effort TEXT,
  start_sec REAL, end_sec REAL, slack_sec REAL, on_critical INT, hedged INT, price REAL, status TEXT, detail_json TEXT,
  PRIMARY KEY(plan_id, unit_id, copy));
CREATE INDEX IF NOT EXISTS units_ts ON units(ts);
CREATE TABLE IF NOT EXISTS estimates(
  domain TEXT, step_kind TEXT, rung TEXT, n INT, wins INT, retries INT, refusals INT, cost_sum REAL, time_sum REAL,
  prior REAL, posterior REAL, updated_at INT, PRIMARY KEY(domain, step_kind, rung));
CREATE TABLE IF NOT EXISTS rung_time(
  rung TEXT PRIMARY KEY, n INT, duration_p50 REAL, duration_p95 REAL, ttft_warm_p50 REAL, ttft_cold_p50 REAL,
  ttft_p95 REAL, tps_p50 REAL, tps_p5 REAL, updated_at INT);
CREATE TABLE IF NOT EXISTS learning_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INT, mode TEXT, dry INT, report_json TEXT);
CREATE TABLE IF NOT EXISTS enh_rates(rank INT PRIMARY KEY, tasks INT, picked INT, pi REAL, source TEXT, updated_at INT);
CREATE TABLE IF NOT EXISTS enh_calibration(idx INT PRIMARY KEY, p REAL, mapped REAL, n INT, from_shuffled INT, updated_at INT);
CREATE TABLE IF NOT EXISTS enh_replay_set(task_id TEXT PRIMARY KEY, ts INT, text_redacted TEXT);
CREATE TABLE IF NOT EXISTS enh_pins(id TEXT PRIMARY KEY, task_id TEXT, card_id TEXT, by TEXT, created_at INT);
CREATE TABLE IF NOT EXISTS enh_proposals(id TEXT PRIMARY KEY, kind TEXT, payload_json TEXT, status TEXT, created_at INT);
CREATE TABLE IF NOT EXISTS routing_reviews(
  run_id TEXT PRIMARY KEY, ts INT, session TEXT, ran TEXT, effort TEXT, pick TEXT, had_next INT, status TEXT,
  reviewer TEXT, verdict TEXT, reason TEXT, confidence TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS routing_reviews_ts ON routing_reviews(ts);
CREATE TABLE IF NOT EXISTS enh_reviews(
  task_id TEXT PRIMARY KEY, ts INT, session TEXT, shown_json TEXT, used_off_json TEXT, status TEXT, reviewer TEXT,
  not_fit_json TEXT, should_suggest_json TEXT, reason TEXT, confidence TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS enh_reviews_ts ON enh_reviews(ts);
CREATE TABLE IF NOT EXISTS corrections(
  id TEXT PRIMARY KEY, ts INT, session TEXT, run_id TEXT, class TEXT, via TEXT, cards_json TEXT, words TEXT);
CREATE INDEX IF NOT EXISTS corrections_ts ON corrections(ts);
CREATE TABLE IF NOT EXISTS role_calls(
  decision_id TEXT PRIMARY KEY, ts INT, run_id TEXT, call_index INT, session TEXT, role TEXT, role_source TEXT,
  parent_session TEXT, parent_run TEXT, spawn_depth INT, area TEXT, root_session TEXT, ticket TEXT, card TEXT, step TEXT,
  requested_model TEXT, requested_effort TEXT, effective_model TEXT, effective_effort TEXT,
  input INT, cache_read INT, cache_write INT, output INT, started_at INT, ended_at INT, duration_ms INT, duration_source TEXT);
CREATE INDEX IF NOT EXISTS role_calls_ts ON role_calls(ts);
CREATE INDEX IF NOT EXISTS role_calls_ticket ON role_calls(ticket, ts);
CREATE INDEX IF NOT EXISTS role_calls_run ON role_calls(run_id);
CREATE TABLE IF NOT EXISTS role_runs(
  run_id TEXT PRIMARY KEY, ts INT, session TEXT, role TEXT, role_source TEXT, parent_session TEXT, parent_run TEXT,
  spawn_depth INT, area TEXT, root_session TEXT, ticket TEXT, card TEXT, step TEXT, start_ts INT, end_ts INT, ended TEXT,
  outcome TEXT, outcome_reason TEXT, owner_correction INT, retries INT, tool_calls INT, checks INT,
  owner_prompt_ts INT, owner_turn INT,
  effort_selected TEXT, effort_source TEXT, ultracode_selected INT, effort_sent INT, effort_effective TEXT,
  ultracode_effective INT, effort_outcome TEXT, effort_latency_ms INT);
CREATE INDEX IF NOT EXISTS role_runs_ts ON role_runs(ts);
CREATE INDEX IF NOT EXISTS role_runs_session ON role_runs(session, end_ts);
CREATE INDEX IF NOT EXISTS role_runs_ticket ON role_runs(ticket, ts);
CREATE TABLE IF NOT EXISTS role_links(
  run_id TEXT, ticket TEXT, kind TEXT, ts INT, session TEXT, PRIMARY KEY(run_id, ticket, kind));
CREATE INDEX IF NOT EXISTS role_links_ts ON role_links(ts);
`;

/** Columns added after the first release of a table. A file made before them gains them in place. */
const ADDED_COLUMNS: Array<[table: string, column: string, type: string]> = [
  // The router's own one-line reason (2026-12-13): a cron-auto row names the quota pace that chose its model.
  ["decisions", "reason", "TEXT"],
  ["decisions", "domain", "TEXT"],
  ["decisions", "topic", "TEXT"],
  ["decisions", "step_kind", "TEXT"],
  ["enh_uses", "task_kind", "TEXT"],
  // Broca retrieval v2 (phase C): why the list was local, the gate's reason, and the Jev call's own wall time.
  ["enh_uses", "skip_reason", "TEXT"],
  ["enh_uses", "skip_detail", "TEXT"],
  ["enh_uses", "jev_ms", "INT"],
  // Broca retrieval v2 (phase F): the mode (USE / INSPIRE) and source (jev / local) of each shown entry, in list order and
  // comma-joined, so the daily review can split the hit rate in SQL. Derived from `shown_json` when the row is written;
  // an entry from a list made without a ranking has `?` in both.
  ["enh_uses", "shown_modes", "TEXT"],
  ["enh_uses", "shown_sources", "TEXT"],
  // The anticipation note (2026-10-25): the task's model calls, the note and past-chat pointers found for it (address,
  // cover, shown or not, the round a tool call first touched it), and why none was looked for.
  ["enh_uses", "rounds", "INT"],
  ["enh_uses", "pointers_json", "TEXT"],
  ["enh_uses", "pointer_skip", "TEXT"],
  // Role ledger review fixes (2026-12-13, finding 8): where the effective model was read (provider | route).
  ["role_calls", "effective_model_source", "TEXT"],
  // Finding 4: when an open grade window closes by time (null: closed, or no window).
  ["role_runs", "grade_due_ts", "INT"],
];

const json = (v: unknown): string => JSON.stringify(v);
const parse = <T>(s: unknown, d: T): T => {
  try {
    return s === null || s === undefined ? d : (JSON.parse(String(s)) as T);
  } catch {
    return d;
  }
};

/** Infinity does not survive JSON; a break-even that never arrives is stored as null. */
const finite = (n: number | undefined): number | null =>
  typeof n === "number" && Number.isFinite(n) ? n : null;

export type DecisionExtras = {
  ladder?: Ladder;
  computeMs?: number;
  situationRef?: string;
  sessionKey?: string;
  privateTask?: boolean;
  /** What the task read and the step read said, so learning can group outcomes by kind of work and kind of step. */
  domain?: string;
  topic?: string;
  stepKind?: string;
};

export type DecisionRow = {
  id: string;
  ts: number;
  session: string | null;
  runId: string;
  callIndex: number;
  lane: string;
  mode: string;
  dialIdx: number;
  private: boolean;
  degraded: boolean;
  incumbent: string;
  chosen: string;
  chosenEffort: string;
  chosenFeed: string;
  pick: string;
  /** The effort the router would have picked (absent on a row with none). */
  pickEffort?: string;
  switchKind: string;
  switchReason: string;
  nStar: number | null;
  applied: boolean;
  wouldChange: boolean;
  price: number;
  incumbentPrice: number | null;
  moneyBasis: string;
  reservedReason: string | null;
  computeMs: number | null;
  options: unknown[];
  vetoes: unknown[];
  ladder: unknown;
  /** What the task read and the step read said (phase F); absent on a decision written before they were recorded. */
  domain?: string;
  topic?: string;
  stepKind?: string;
  /** The router's one-line reason; absent on a decision written before 2026-12-13. */
  reason?: string;
};

/** A decision at a fresh point: a digest, a check, a finish, or a stuck escalation. `acted` is false in shadow. */
export type FreshPointRow = {
  id: string;
  ts: number;
  session?: string;
  runId: string;
  callIndex?: number;
  // FORK 2026-12-13 (role policy shadow): "role-shadow" rows come from role-shadow-record.ts.
  kind: "digest" | "check" | "finish" | "stuck" | "leaf" | "role-shadow";
  mode: string;
  acted: boolean;
  reason: string;
  model?: string;
  family?: string;
  detail: Record<string, unknown>;
};

/** One placed unit of a plan, or the hedge copy of one (design doc section 8, table `units`). */
export type PlanUnitRow = {
  planId: string;
  unitId: string;
  /** 0 the unit, 1 its hedge copy. */
  copy: 0 | 1;
  ts: number;
  mode: string;
  deps: string[];
  writes: string[];
  model?: string;
  effort?: string;
  startSec?: number;
  endSec?: number;
  slackSec?: number;
  onCritical: boolean;
  hedged: boolean;
  price?: number;
  status: string;
  detail: Record<string, unknown>;
};

export type RawRow = {
  name: string;
  ts: number;
  session: string;
  path: string;
  bytes: number;
  tokens: number;
  digestTokens?: number;
  tool: string;
  recalls: number;
  lastRecallTs?: number;
};

export type SubagentCallRow = {
  id: string;
  ts: number;
  session: string;
  parentToolUseId: string;
  model?: string;
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
};

/** A note or past-chat pointer as the ledger keeps it: the address and the numbers, never the label. */
/** One owner correction as `correction-capture.ts` read it. `cls` is a `CorrectionClass`; `cards` are the cards he named. */
export type CorrectionRow = {
  ts: number;
  session: string;
  runId: string;
  cls: string;
  via: string;
  cards: Array<{ id: string; name: string; kind: string }>;
  words: string;
};

export type PointerUse = {
  kind: "note" | "chat";
  /** A note's path; a chat's session id. */
  id: string;
  cover: number;
  terms: number;
  /** It was in the note the agent read (`anticipate.mode` inject, in enforce). False: watched only. */
  injected: boolean;
  /** The round in which a tool call first touched it; absent when none did. */
  usedRound?: number;
  /**
   * A past chat that cleared the wake bar: what the wake leg did with it (`session-wake.ts` `WakeOutcome`: watched,
   * started, capped, repeat, busy, follow-up, no-script). Absent for every other pointer.
   */
  wake?: string;
};

export type UseRow = {
  taskId: string;
  ts: number;
  session: string;
  source: string;
  private: boolean;
  shuffled: boolean;
  shown: ShortlistEntry[];
  noneFits: number;
  listShown: boolean;
  listReason: Shortlist["reason"];
  listSource: Shortlist["source"];
  used: Array<{ cardId: string; onList: boolean; rank?: number; via: string; how: string }>;
  outcome: "done" | "retried" | "corrected";
  cardVersions: Record<string, number>;
  questionVersion: number;
  mode: string;
  /** The task's kind of work, from the local read, so the loop can tell what kind of task a pattern repeats in. */
  taskKind?: string;
  /** Why the list is not Jev's: timeout, breaker-open, not-allowed, error, or invalid (an answer that could not be used). */
  skipReason?: string;
  /** The gate's reason behind `not-allowed`: private-source, real-not-allowed, jev-off, no-key. */
  skipDetail?: string;
  /** How long the Jev call itself took, counted even when the prompt did not wait for it. */
  jevMs?: number;
  /** The task's model calls (one per round), when the call events were seen. */
  rounds?: number;
  /** The note and past-chat pointers found for the task; absent when the legs were off or did not look. */
  pointers?: PointerUse[];
  /** Why the pointers were not looked for (a gate's reason, `private-source`, `index-building`, `no-sources`). */
  pointerSkip?: string;
};

/** Switches the file to WAL. While another process opens the same new file, SQLite refuses that at once and does not wait out the busy timeout. */
function useWal(db: Database.Database): void {
  const giveUpAt = Date.now() + 5000;
  for (;;) {
    try {
      db.pragma("journal_mode = WAL");
      return;
    } catch (err) {
      const busy = String((err as { code?: unknown }).code).startsWith("SQLITE_BUSY");
      if (!busy || Date.now() > giveUpAt) {
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

const FACT_COLUMNS = `o.ts, d.domain, d.topic, d.step_kind, o.actual_model AS rung, o.outcome,
  o.refused, o.input, o.cache_read, o.cache_write, o.output, o.duration_ms, o.ttft_ms`;
const FACT_FILTER = `o.ts >= ? AND d.domain IS NOT NULL AND d.step_kind IS NOT NULL AND o.actual_model IS NOT NULL`;

function outcomeFact(r: Record<string, unknown>): OutcomeFact {
  return {
    ts: Number(r.ts),
    domain: String(r.domain) as OutcomeFact["domain"],
    topic: (typeof r.topic === "string" && r.topic ? r.topic : "none") as OutcomeFact["topic"],
    stepKind: String(r.step_kind) as OutcomeFact["stepKind"],
    rungKey: String(r.rung),
    outcome: (typeof r.outcome === "string" && r.outcome
      ? r.outcome
      : "done") as OutcomeFact["outcome"],
    refused: Number(r.refused) === 1,
    input: Number(r.input ?? 0),
    cacheRead: Number(r.cache_read ?? 0),
    cacheWrite: Number(r.cache_write ?? 0),
    output: Number(r.output ?? 0),
    durationMs: Number(r.duration_ms ?? 0),
    ...(r.ttft_ms != null ? { ttftMs: Number(r.ttft_ms) } : {}),
  };
}

const byTimestamp = (a: OutcomeFact, b: OutcomeFact) => a.ts - b.ts;

/** Stable within and across batches: equal timestamps keep outcome rowid order. The last merge
 * writes directly into the result in slices, not a single large sort or flatten at the end. */
async function mergeFactRuns(
  runs: OutcomeFact[][],
  pause: () => Promise<void>,
): Promise<OutcomeFact[]> {
  let copied = 0;
  while (runs.length > 1) {
    const next: OutcomeFact[][] = [];
    for (let i = 0; i < runs.length; i += 2) {
      const left = runs[i];
      const right = runs[i + 1];
      if (!right) {
        next.push(left);
        break;
      }
      const merged: OutcomeFact[] = [];
      let l = 0;
      let r = 0;
      while (l < left.length || r < right.length) {
        merged.push(
          r === right.length || (l < left.length && left[l].ts <= right[r].ts)
            ? left[l++]
            : right[r++],
        );
        if (++copied === 8192) {
          await pause();
          copied = 0;
        }
      }
      next.push(merged);
    }
    runs = next;
  }
  return runs[0] ?? [];
}

type StoreCounts = {
  decisions: number;
  wouldChange: number;
  outcomes: number;
  cards: number;
  uses: number;
  freshPoints: number;
  rawResults: number;
  subagentCalls: number;
  planUnits: number;
};

// One statement keeps all totals on the same WAL snapshot. Only the totals cross threads.
const COUNTS_SQL = `SELECT
  (SELECT COUNT(*) FROM decisions) AS decisions,
  (SELECT COUNT(*) FROM decisions WHERE would_change=1) AS wouldChange,
  (SELECT COUNT(*) FROM outcomes) AS outcomes,
  (SELECT COUNT(*) FROM enh_active) AS cards,
  (SELECT COUNT(*) FROM enh_uses) AS uses,
  (SELECT COUNT(*) FROM fresh_points) AS freshPoints,
  (SELECT COUNT(*) FROM raw_results) AS rawResults,
  (SELECT COUNT(*) FROM subagent_calls) AS subagentCalls,
  (SELECT COUNT(*) FROM units) AS planUnits`;

function readStatusCounts(path: string): Promise<StoreCounts> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      `const { parentPort, workerData } = require("node:worker_threads");
       const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(workerData.path, { readOnly: true });
       try {
         db.exec("PRAGMA busy_timeout = 5000");
         parentPort.postMessage(db.prepare(workerData.sql).get());
       } finally {
         db.close();
       }`,
      {
        eval: true,
        workerData: { path, sql: COUNTS_SQL },
        execArgv: ["--disable-warning=ExperimentalWarning"],
      },
    );
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) =>
      reject(new Error(`Status reader exited before replying (${code})`)),
    );
  });
}

export class ThalamusStore implements RoleSink {
  private readonly db: Database.Database;

  constructor(path: string | ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    this.db.pragma("busy_timeout = 5000");
    this.refuseNewer();
    useWal(this.db);
    // Nearly every opening finds nothing to add. It takes no write lock then: another process may hold that for long.
    if (!this.isCurrent()) {
      // The write lock comes first: two processes that open the file together must not both find a column missing.
      this.db.transaction(() => this.upgrade()).immediate();
    }
  }

  /** Whether the upgrade has nothing to do. On a connection that may only read, the first change it wants is refused. */
  private isCurrent(): boolean {
    this.db.pragma("query_only = ON");
    try {
      this.upgrade();
      return true;
    } catch (err) {
      if ((err as { code?: unknown }).code !== "SQLITE_READONLY") {
        throw err;
      }
      return false;
    } finally {
      this.db.pragma("query_only = OFF");
    }
  }

  private upgrade(): void {
    this.db.exec(SCHEMA);
    for (const [table, column, type] of ADDED_COLUMNS) {
      const have = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!have.some((c) => c.name === column))
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    const row = this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as
      | { value?: string }
      | undefined;
    if (!row)
      this.db
        .prepare("INSERT INTO meta(key,value) VALUES('schema_version', ?)")
        .run(String(SCHEMA_VERSION));
    else if (Number(row.value) < SCHEMA_VERSION) {
      // The tables added since are CREATE IF NOT EXISTS above, so an older file is upgraded in place.
      this.db
        .prepare("UPDATE meta SET value=? WHERE key='schema_version'")
        .run(String(SCHEMA_VERSION));
    }
  }

  /** A newer build's file is refused before anything in it changes: this build's tables would go back into it. */
  private refuseNewer(): void {
    const meta = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'")
      .get();
    const row = meta
      ? (this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as
          | { value?: string }
          | undefined)
      : undefined;
    if (!row || !(Number(row.value) > SCHEMA_VERSION)) return;
    this.db.close();
    throw new Error(`thalamus store is schema ${row.value}, this build knows ${SCHEMA_VERSION}`);
  }

  isOpen(): boolean {
    return this.db.open;
  }

  close(): void {
    this.db.close();
  }

  schemaVersion(): number {
    return Number(
      (
        this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as {
          value: string;
        }
      ).value,
    );
  }

  // ─── decisions ──────────────────────────────────────────────────────────────────────────────

  insertDecision(d: CallDecision, x: DecisionExtras = {}): void {
    const incumbentOption = d.options.find(
      (o) => o.rung.key === d.incumbent && o.feed === "thread",
    );
    this.db
      .prepare(
        `INSERT OR REPLACE INTO decisions(id,ts,session,run_id,call_index,lane,mode,task_read,step_read,situation_ref,
          dial_idx,private,degraded,incumbent,chosen,chosen_effort,chosen_feed,pick,pick_effort,switch_kind,switch_reason,
          n_star,applied,would_change,price,incumbent_price,money_basis,reserved_reason,options_json,vetoes_json,ladder_json,compute_ms,
          domain,topic,step_kind,reason)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        d.id,
        d.ts,
        x.sessionKey ?? null,
        d.runId,
        d.callIndex,
        d.lane,
        d.mode,
        d.taskReadId ?? null,
        d.stepReadId ?? null,
        x.situationRef ?? null,
        d.dialIdx,
        x.privateTask ? 1 : 0,
        d.degraded ? 1 : 0,
        d.incumbent,
        d.chosen.rung.key,
        d.chosen.rung.effort,
        d.chosen.feed,
        d.pick.rung.key,
        d.pick.rung.effort,
        d.switch.kind,
        d.switch.reason,
        finite(d.switch.nStar),
        d.applied ? 1 : 0,
        d.wouldChange ? 1 : 0,
        d.chosen.price,
        incumbentOption?.price ?? null,
        d.moneyBasis,
        d.reservedReason ?? null,
        json(
          d.options.map((o) => ({
            key: o.rung.key,
            effort: o.rung.effort,
            feed: o.feed,
            price: o.price,
            runPrice: o.runPrice,
            quality: o.quality,
            money: o.parts.money,
            moneyKnown: o.parts.moneyKnown,
            unanchored: o.parts.unanchored,
            basis: o.moneyBasis,
          })),
        ),
        json(d.vetoes),
        json(x.ladder ?? null),
        x.computeMs ?? null,
        x.domain ?? null,
        x.topic ?? null,
        x.stepKind ?? null,
        d.reason ?? null,
      );
  }

  private static decisionRow(r: Record<string, unknown>): DecisionRow {
    return {
      id: r.id as string,
      ts: r.ts as number,
      session: (r.session as string | null) ?? null,
      runId: r.run_id as string,
      callIndex: r.call_index as number,
      lane: r.lane as string,
      mode: r.mode as string,
      dialIdx: r.dial_idx as number,
      private: r.private === 1,
      degraded: r.degraded === 1,
      incumbent: r.incumbent as string,
      chosen: r.chosen as string,
      chosenEffort: r.chosen_effort as string,
      chosenFeed: r.chosen_feed as string,
      pick: r.pick as string,
      ...(typeof r.pick_effort === "string" && r.pick_effort ? { pickEffort: r.pick_effort } : {}),
      switchKind: r.switch_kind as string,
      switchReason: r.switch_reason as string,
      nStar: (r.n_star as number | null) ?? null,
      applied: r.applied === 1,
      wouldChange: r.would_change === 1,
      price: r.price as number,
      incumbentPrice: (r.incumbent_price as number | null) ?? null,
      moneyBasis: r.money_basis as string,
      reservedReason: (r.reserved_reason as string | null) ?? null,
      computeMs: (r.compute_ms as number | null) ?? null,
      options: parse(r.options_json, []),
      vetoes: parse(r.vetoes_json, []),
      ladder: parse(r.ladder_json, null),
      ...(typeof r.domain === "string" && r.domain ? { domain: r.domain } : {}),
      ...(typeof r.topic === "string" && r.topic ? { topic: r.topic } : {}),
      ...(typeof r.step_kind === "string" && r.step_kind ? { stepKind: r.step_kind } : {}),
      ...(typeof r.reason === "string" && r.reason ? { reason: r.reason } : {}),
    };
  }

  /** Calls recorded since `sinceTs`, and how many of them would have changed the model (for the panel's one line). */
  decisionTally(sinceTs: number): { calls: number; wouldChange: number } {
    const r = this.db
      .prepare("SELECT COUNT(*) n, COALESCE(SUM(would_change),0) w FROM decisions WHERE ts >= ?")
      .get(sinceTs) as { n: number; w: number };
    return { calls: Number(r.n), wouldChange: Number(r.w) };
  }

  /** The newest uses first: of every chat for the panel, or of one chat. */
  recentUses(limit: number, session?: string): UseRow[] {
    const max = Math.min(100, Math.max(1, limit));
    const rows = (
      session === undefined
        ? this.db.prepare("SELECT * FROM enh_uses ORDER BY ts DESC LIMIT ?").all(max)
        : this.db
            .prepare("SELECT * FROM enh_uses WHERE session=? ORDER BY ts DESC LIMIT ?")
            .all(session, max)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ThalamusStore.useRow(r));
  }

  /** The newest plans, each with its placed units, for the panel. */
  listPlans(
    limit: number,
  ): Array<{ planId: string; ts: number; mode: string; units: PlanUnitRow[] }> {
    // SQLite takes a plain column beside one MAX() from the row that holds the maximum: the newest record's mode.
    const ids = this.db
      .prepare(
        "SELECT plan_id, MAX(ts) ts, mode FROM units GROUP BY plan_id ORDER BY ts DESC LIMIT ?",
      )
      .all(Math.min(20, Math.max(1, limit))) as Array<{
      plan_id: string;
      ts: number;
      mode: string;
    }>;
    return ids.map((p) => ({
      planId: p.plan_id,
      ts: Number(p.ts),
      mode: String(p.mode),
      units: this.listPlanUnits(p.plan_id),
    }));
  }

  getDecision(id: string): DecisionRow | undefined {
    const r = this.db.prepare("SELECT * FROM decisions WHERE id=?").get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? ThalamusStore.decisionRow(r) : undefined;
  }

  listDecisions(o: { sinceTs?: number; sessionKey?: string; limit?: number } = {}): DecisionRow[] {
    // The gateway method passes a caller's number on; SQLite refuses a LIMIT that is not whole.
    const limit = Math.min(200, Math.max(1, Math.floor(o.limit ?? 50)));
    const rows = this.db
      .prepare(
        `SELECT * FROM decisions WHERE ts >= ? AND (? IS NULL OR session = ?) ORDER BY ts DESC, call_index DESC LIMIT ?`,
      )
      .all(o.sinceTs ?? 0, o.sessionKey ?? null, o.sessionKey ?? null, limit) as Record<
      string,
      unknown
    >[];
    return rows.map(ThalamusStore.decisionRow);
  }

  insertOutcome(o: LedgerRow & { ts: number }): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO outcomes(decision_id,ts,actual_model,input,cache_read,cache_write,output,duration_ms,ttft_ms,stop_reason,outcome,refused,money_basis)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        o.decisionId,
        o.ts,
        o.actualModel,
        o.input,
        o.cacheRead,
        o.cacheWrite,
        o.output,
        o.durationMs,
        o.ttftMs ?? null,
        o.stopReason ?? null,
        o.outcome,
        o.refused ? 1 : 0,
        o.moneyBasis,
      );
  }

  /**
   * Live grading (2026-12-11, `live-grade.ts`): marks every recorded call of a run as failed. `retry` (empty answer,
   * unproved claim) only replaces `done`; `corrected` (the owner repeated or corrected the work) replaces `done` and
   * `retry`. Returns how many rows changed.
   */
  gradeRunOutcomes(runId: string, outcome: "retry" | "corrected"): number {
    const from = outcome === "corrected" ? ["done", "retry"] : ["done"];
    return this.db
      .prepare(
        `UPDATE outcomes SET outcome = ? WHERE outcome IN (${from.map(() => "?").join(",")})
         AND decision_id IN (SELECT id FROM decisions WHERE run_id = ?)`,
      )
      .run(outcome, ...from, runId).changes;
  }

  /** The reply of this run was read as a refusal: its last recorded call is the one that refused. */
  markRunRefused(runId: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE outcomes SET outcome='refused', refused=1 WHERE decision_id=(
             SELECT o.decision_id FROM outcomes o JOIN decisions d ON d.id=o.decision_id
             WHERE d.run_id=? ORDER BY d.call_index DESC LIMIT 1)`,
        )
        .run(runId).changes > 0
    );
  }

  /** The decisions of one run, by call index (2026-10-25, the routing tutor). */
  decisionsForRun(runId: string): DecisionRow[] {
    return (
      this.db
        .prepare("SELECT * FROM decisions WHERE run_id=? ORDER BY call_index")
        .all(runId) as Record<string, unknown>[]
    ).map(ThalamusStore.decisionRow);
  }

  // ─── the tutors (2026-10-25) ──────────────────────────────────────────────────────────────

  insertRoutingReview(r: RoutingReviewRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO routing_reviews(run_id, ts, session, ran, effort, pick, had_next, status, reviewer, verdict,
           reason, confidence, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        r.runId,
        r.ts,
        r.session,
        r.ran,
        r.effort ?? null,
        r.pick ?? null,
        r.hadNext ? 1 : 0,
        r.status,
        r.reviewer ?? null,
        r.review?.verdict ?? null,
        r.review?.reason ?? null,
        r.review?.confidence ?? null,
        r.error ?? null,
      );
  }

  listRoutingReviews(o: { sinceTs?: number; limit?: number } = {}): RoutingReviewRow[] {
    return (
      this.db
        .prepare("SELECT * FROM routing_reviews WHERE ts >= ? ORDER BY ts DESC LIMIT ?")
        .all(o.sinceTs ?? 0, Math.min(5000, Math.max(1, o.limit ?? 200))) as Record<
        string,
        unknown
      >[]
    ).map((r) => ({
      runId: r.run_id as string,
      ts: r.ts as number,
      session: (r.session as string) ?? "",
      ran: (r.ran as string) ?? "",
      ...(r.effort ? { effort: r.effort as string } : {}),
      ...(r.pick ? { pick: r.pick as string } : {}),
      hadNext: r.had_next === 1,
      status: r.status === "done" ? "done" : "failed",
      ...(r.reviewer ? { reviewer: r.reviewer as string } : {}),
      ...(r.verdict
        ? {
            review: {
              verdict: r.verdict as NonNullable<RoutingReviewRow["review"]>["verdict"],
              reason: (r.reason as string) ?? "",
              confidence:
                (r.confidence as NonNullable<RoutingReviewRow["review"]>["confidence"]) ?? "medium",
            },
          }
        : {}),
      ...(r.error ? { error: r.error as string } : {}),
    }));
  }

  /** How many reviews of a kind were saved since a time, failed ones included: each spent a model run. */
  reviewsSince(kind: "routing" | "enh", ts: number): number {
    const table = kind === "routing" ? "routing_reviews" : "enh_reviews";
    const r = this.db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ts >= ?`).get(ts);
    return Number((r as { n?: number } | undefined)?.n ?? 0);
  }

  insertEnhReview(r: EnhReviewRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO enh_reviews(task_id, ts, session, shown_json, used_off_json, status, reviewer, not_fit_json,
           should_suggest_json, reason, confidence, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        r.taskId,
        r.ts,
        r.session,
        json(r.shown),
        json(r.usedOffList),
        r.status,
        r.reviewer ?? null,
        r.review ? json(r.review.notFit) : null,
        r.review ? json(r.review.shouldSuggest) : null,
        r.review?.reason ?? null,
        r.review?.confidence ?? null,
        r.error ?? null,
      );
  }

  listEnhReviews(o: { sinceTs?: number; limit?: number } = {}): EnhReviewRow[] {
    return (
      this.db
        .prepare("SELECT * FROM enh_reviews WHERE ts >= ? ORDER BY ts DESC LIMIT ?")
        .all(o.sinceTs ?? 0, Math.min(5000, Math.max(1, o.limit ?? 200))) as Record<
        string,
        unknown
      >[]
    ).map((r) => ({
      taskId: r.task_id as string,
      ts: r.ts as number,
      session: (r.session as string) ?? "",
      shown: parse<string[]>(r.shown_json, []),
      usedOffList: parse<string[]>(r.used_off_json, []),
      status: r.status === "done" ? "done" : "failed",
      ...(r.reviewer ? { reviewer: r.reviewer as string } : {}),
      ...(r.reason !== null && r.reason !== undefined
        ? {
            review: {
              notFit: parse<string[]>(r.not_fit_json, []),
              shouldSuggest: parse<string[]>(r.should_suggest_json, []),
              reason: r.reason as string,
              confidence:
                (r.confidence as NonNullable<EnhReviewRow["review"]>["confidence"]) ?? "medium",
            },
          }
        : {}),
      ...(r.error ? { error: r.error as string } : {}),
    }));
  }

  getOutcome(decisionId: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT * FROM outcomes WHERE decision_id=?").get(decisionId) as
      | Record<string, unknown>
      | undefined;
  }

  // ─── cards ──────────────────────────────────────────────────────────────────────────────────

  /** Add a version of a card and, unless told not to, make it the active one. A version is never edited. */
  addCardVersion(
    c: EnhancementCard,
    o: { createdAt: number; parent?: number; replay?: unknown; activate?: boolean },
  ): void {
    this.db
      .prepare(
        `INSERT INTO enh_cards(card_id,version,family,kind,name,path,purpose,structure,also_json,status,origin,parent,replay_json,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        c.id,
        c.version,
        c.family,
        c.kind,
        c.name,
        c.path ?? null,
        c.purpose,
        c.structure,
        json(c.alsoServed),
        c.status,
        c.origin,
        o.parent ?? null,
        o.replay === undefined ? null : json(o.replay),
        o.createdAt,
      );
    if (o.activate !== false) {
      this.db
        .prepare(
          `INSERT INTO enh_active(card_id,version,since) VALUES(?,?,?) ON CONFLICT(card_id) DO UPDATE SET version=excluded.version, since=excluded.since`,
        )
        .run(c.id, c.version, o.createdAt);
    }
  }

  private static card(r: Record<string, unknown>): EnhancementCard {
    return {
      id: r.card_id as string,
      kind: r.kind as EnhancementCard["kind"],
      name: r.name as string,
      ...(r.path ? { path: r.path as string } : {}),
      family: r.family as string,
      purpose: r.purpose as string,
      structure: r.structure as string,
      alsoServed: parse<string[]>(r.also_json, []),
      version: r.version as number,
      status: r.status as EnhancementCard["status"],
      origin: r.origin as EnhancementCard["origin"],
    };
  }

  /** Seed the cards that have no version yet; a card that already has one is left exactly as it is. */
  seedCards(cards: readonly EnhancementCard[], createdAt: number): number {
    let added = 0;
    const has = this.db.prepare("SELECT 1 FROM enh_cards WHERE card_id=? LIMIT 1");
    const tx = this.db.transaction((list: readonly EnhancementCard[]) => {
      for (const c of list) {
        if (has.get(c.id)) continue;
        this.addCardVersion({ ...c, version: 1, origin: "seed" }, { createdAt });
        added += 1;
      }
    });
    tx(cards);
    return added;
  }

  activeCards(): EnhancementCard[] {
    const rows = this.db
      .prepare(
        `SELECT c.* FROM enh_cards c JOIN enh_active a ON a.card_id=c.card_id AND a.version=c.version ORDER BY c.card_id`,
      )
      .all() as Record<string, unknown>[];
    return rows.map(ThalamusStore.card);
  }

  /**
   * Point a card at one of its stored versions: a step back, or forward again. Nothing is deleted, every version stays.
   * Returns false, changing nothing, when that version does not exist.
   */
  setActiveVersion(cardId: string, version: number, ts: number): boolean {
    const has = this.db
      .prepare("SELECT 1 FROM enh_cards WHERE card_id=? AND version=? LIMIT 1")
      .get(cardId, version);
    if (!has) return false;
    this.db
      .prepare(
        `INSERT INTO enh_active(card_id,version,since) VALUES(?,?,?) ON CONFLICT(card_id) DO UPDATE SET version=excluded.version, since=excluded.since`,
      )
      .run(cardId, version, ts);
    return true;
  }

  cardVersions(cardId: string): EnhancementCard[] {
    return (
      this.db
        .prepare("SELECT * FROM enh_cards WHERE card_id=? ORDER BY version")
        .all(cardId) as Record<string, unknown>[]
    ).map(ThalamusStore.card);
  }

  // ─── enhancement uses ───────────────────────────────────────────────────────────────────────

  upsertUse(u: UseRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO enh_uses(task_id,ts,session,source,private,shuffled,shown_json,none_fits,list_shown,list_reason,list_source,used_json,outcome,card_versions_json,question_version,mode,task_kind,skip_reason,skip_detail,jev_ms,shown_modes,shown_sources,rounds,pointers_json,pointer_skip)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        u.taskId,
        u.ts,
        u.session,
        u.source,
        u.private ? 1 : 0,
        u.shuffled ? 1 : 0,
        json(u.shown),
        u.noneFits,
        u.listShown ? 1 : 0,
        u.listReason,
        u.listSource,
        json(u.used),
        u.outcome,
        json(u.cardVersions),
        u.questionVersion,
        u.mode,
        u.taskKind ?? null,
        u.skipReason ?? null,
        u.skipDetail ?? null,
        u.jevMs ?? null,
        u.shown.map((e) => e.mode ?? "?").join(","),
        u.shown.map((e) => e.source ?? "?").join(","),
        u.rounds ?? null,
        u.pointers ? json(u.pointers) : null,
        u.pointerSkip ?? null,
      );
  }

  private static useRow(r: Record<string, unknown>): UseRow {
    return {
      taskId: r.task_id as string,
      ts: r.ts as number,
      session: r.session as string,
      source: r.source as string,
      private: r.private === 1,
      shuffled: r.shuffled === 1,
      shown: parse(r.shown_json, []),
      noneFits: r.none_fits as number,
      listShown: r.list_shown === 1,
      listReason: r.list_reason as Shortlist["reason"],
      listSource: r.list_source as Shortlist["source"],
      used: parse(r.used_json, []),
      outcome: r.outcome as UseRow["outcome"],
      cardVersions: parse(r.card_versions_json, {}),
      questionVersion: r.question_version as number,
      mode: r.mode as string,
      ...(typeof r.task_kind === "string" && r.task_kind ? { taskKind: r.task_kind } : {}),
      ...(typeof r.skip_reason === "string" && r.skip_reason ? { skipReason: r.skip_reason } : {}),
      ...(typeof r.skip_detail === "string" && r.skip_detail ? { skipDetail: r.skip_detail } : {}),
      ...(typeof r.jev_ms === "number" ? { jevMs: r.jev_ms } : {}),
      ...(typeof r.rounds === "number" ? { rounds: r.rounds } : {}),
      ...(typeof r.pointers_json === "string"
        ? { pointers: parse<PointerUse[]>(r.pointers_json, []) }
        : {}),
      ...(typeof r.pointer_skip === "string" && r.pointer_skip
        ? { pointerSkip: r.pointer_skip }
        : {}),
    };
  }

  getUse(taskId: string): UseRow | undefined {
    const r = this.db.prepare("SELECT * FROM enh_uses WHERE task_id=?").get(taskId) as
      | Record<string, unknown>
      | undefined;
    return r ? ThalamusStore.useRow(r) : undefined;
  }

  /** The newest finished task of a chat other than `notTaskId`: the one an owner's correction is about. */
  lastUseOfSession(session: string, notTaskId: string): UseRow | undefined {
    const r = this.db
      .prepare(
        "SELECT * FROM enh_uses WHERE session=? AND task_id<>? ORDER BY ts DESC, task_id DESC LIMIT 1",
      )
      .get(session, notTaskId) as Record<string, unknown> | undefined;
    return r ? ThalamusStore.useRow(r) : undefined;
  }

  /** The uses since a time, oldest first; over the limit the oldest are left out. */
  listUses(o: { sinceTs?: number; limit?: number } = {}): UseRow[] {
    const rows = this.db
      .prepare("SELECT * FROM enh_uses WHERE ts >= ? ORDER BY ts DESC, rowid DESC LIMIT ?")
      .all(o.sinceTs ?? 0, o.limit ?? 100_000) as Array<Record<string, unknown>>;
    return rows.toReversed().map((r) => ThalamusStore.useRow(r));
  }

  // ─── learning: outcomes, estimates, time, runs (phase F) ──────────────────────────────────

  /**
   * Every recorded call that has an outcome, joined to the decision it answered, as the learning run reads it. The model
   * is the one that ANSWERED (`outcomes.actual_model`), never the pick. A decision written before the read columns existed
   * has no domain, topic or step kind and is left out: nothing honest can be said about its kind of work.
   */
  outcomeFacts(o: { sinceTs?: number } = {}): OutcomeFact[] {
    return this.db
      .prepare<[number], Record<string, unknown>>(
        `SELECT ${FACT_COLUMNS} FROM outcomes o JOIN decisions d ON d.id = o.decision_id
         WHERE ${FACT_FILTER} ORDER BY o.ts, o.rowid`,
      )
      .all(o.sinceTs ?? 0)
      .map(outcomeFact);
  }

  /** One SELECT holds one WAL snapshot across turns, never an iterator on the gateway's writer.
   * ORDER BY ts would sort the whole join before the first step. Scan in rowid order instead;
   * even excluded rows get a step so a long stretch of legacy decisions cannot hide a stall. */
  async outcomeFactsSliced(pause: () => Promise<void> = () => nextTurn()): Promise<OutcomeFact[]> {
    const checkOpen = () => {
      if (!this.db.open) {
        throw new Error("Thalamus store closed during learning");
      }
    };
    checkOpen();
    const runs: OutcomeFact[][] = [];
    let run: OutcomeFact[] = [];
    let deadline = performance.now() + 15;
    // Only injected in-memory stores have no file to reopen.
    const reader = new Database(this.db.memory ? this.db.serialize() : this.db.name, {
      readonly: true,
      timeout: 25,
    });
    try {
      const rows = reader.prepare<[number], Record<string, unknown>>(
        `SELECT ${FACT_COLUMNS}, (${FACT_FILTER}) AS eligible
         FROM outcomes o LEFT JOIN decisions d ON d.id = o.decision_id ORDER BY o.rowid`,
      );
      let scanned = 0;
      for (const row of rows.iterate(0)) {
        if (row.eligible) {
          run.push(outcomeFact(row));
        }
        if (++scanned >= 512 || performance.now() >= deadline) {
          if (run.length) {
            runs.push(run.toSorted(byTimestamp));
          }
          run = [];
          scanned = 0;
          await pause();
          checkOpen();
          deadline = performance.now() + 15;
        }
      }
    } finally {
      reader.close();
    }
    if (run.length) {
      runs.push(run.toSorted(byTimestamp));
    }
    return mergeFactRuns(runs, async () => {
      await pause();
      checkOpen();
    });
  }

  /** Replace the estimates with the latest aggregate of the retained outcomes. */
  putEstimates(rows: readonly Estimate[], ts: number): void {
    const tx = this.db.transaction((list: readonly Estimate[]) => {
      this.db.prepare("DELETE FROM estimates").run();
      const ins = this.db.prepare(
        `INSERT INTO estimates(domain,step_kind,rung,n,wins,retries,refusals,cost_sum,time_sum,prior,posterior,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const e of list)
        ins.run(
          e.domain,
          e.stepKind,
          e.rung,
          e.n,
          e.wins,
          e.retries,
          e.refusals,
          e.costSum,
          e.timeSum,
          e.prior,
          e.posterior,
          ts,
        );
    });
    tx(rows);
  }

  getEstimates(): Estimate[] {
    const rows = this.db
      .prepare("SELECT * FROM estimates ORDER BY domain, step_kind, rung")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      domain: String(r.domain) as Estimate["domain"],
      stepKind: String(r.step_kind) as Estimate["stepKind"],
      rung: String(r.rung),
      n: Number(r.n),
      wins: Number(r.wins),
      retries: Number(r.retries),
      refusals: Number(r.refusals),
      costSum: Number(r.cost_sum),
      timeSum: Number(r.time_sum),
      prior: Number(r.prior),
      posterior: Number(r.posterior),
    }));
  }

  putRungTimes(rows: readonly RungTimeStats[], ts: number): void {
    const tx = this.db.transaction((list: readonly RungTimeStats[]) => {
      this.db.prepare("DELETE FROM rung_time").run();
      const ins = this.db.prepare(
        `INSERT INTO rung_time(rung,n,duration_p50,duration_p95,ttft_warm_p50,ttft_cold_p50,ttft_p95,tps_p50,tps_p5,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const r of list)
        ins.run(
          r.rung,
          r.n,
          r.durationP50Sec,
          r.durationP95Sec,
          r.ttftWarmP50Sec ?? null,
          r.ttftColdP50Sec ?? null,
          r.ttftP95Sec ?? null,
          r.tokensPerSecP50 ?? null,
          r.tokensPerSecP5 ?? null,
          ts,
        );
    });
    tx(rows);
  }

  getRungTimes(): RungTimeStats[] {
    const rows = this.db.prepare("SELECT * FROM rung_time ORDER BY rung").all() as Array<
      Record<string, unknown>
    >;
    const opt = (v: unknown): number | undefined => (v == null ? undefined : Number(v));
    return rows.map((r) => ({
      rung: String(r.rung),
      n: Number(r.n),
      durationP50Sec: Number(r.duration_p50),
      durationP95Sec: Number(r.duration_p95),
      ...(opt(r.ttft_warm_p50) !== undefined ? { ttftWarmP50Sec: opt(r.ttft_warm_p50) } : {}),
      ...(opt(r.ttft_cold_p50) !== undefined ? { ttftColdP50Sec: opt(r.ttft_cold_p50) } : {}),
      ...(opt(r.ttft_p95) !== undefined ? { ttftP95Sec: opt(r.ttft_p95) } : {}),
      ...(opt(r.tps_p50) !== undefined ? { tokensPerSecP50: opt(r.tps_p50) } : {}),
      ...(opt(r.tps_p5) !== undefined ? { tokensPerSecP5: opt(r.tps_p5) } : {}),
    }));
  }

  /** One row per run of the nightly job, kept so the report of the last run can be shown again. */
  recordLearningRun(r: { ts: number; mode: string; dry: boolean; report: unknown }): number {
    const info = this.db
      .prepare("INSERT INTO learning_runs(ts,mode,dry,report_json) VALUES(?,?,?,?)")
      .run(r.ts, r.mode, r.dry ? 1 : 0, json(r.report));
    return Number(info.lastInsertRowid);
  }

  lastLearningRun(
    o: { dry?: boolean } = {},
  ): { id: number; ts: number; mode: string; dry: boolean; report: unknown } | undefined {
    const row = (
      o.dry === undefined
        ? this.db.prepare("SELECT * FROM learning_runs ORDER BY id DESC LIMIT 1").get()
        : this.db
            .prepare("SELECT * FROM learning_runs WHERE dry=? ORDER BY id DESC LIMIT 1")
            .get(o.dry ? 1 : 0)
    ) as Record<string, unknown> | undefined;
    return row
      ? {
          id: Number(row.id),
          ts: Number(row.ts),
          mode: String(row.mode),
          dry: Number(row.dry) === 1,
          report: parse(row.report_json, null),
        }
      : undefined;
  }

  // ─── the card loop's own tables (phase F) ─────────────────────────────────────────────────

  putRates(
    r: { pi: readonly number[]; picked: readonly number[]; tasks: number; source: string },
    ts: number,
  ): void {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM enh_rates").run();
      const ins = this.db.prepare(
        "INSERT INTO enh_rates(rank,tasks,picked,pi,source,updated_at) VALUES(?,?,?,?,?,?)",
      );
      r.pi.forEach((pi, i) => ins.run(i + 1, r.tasks, r.picked[i] ?? 0, pi, r.source, ts));
    });
    tx();
  }

  getRates(): { pi: number[]; tasks: number; source: string } | undefined {
    const rows = this.db.prepare("SELECT * FROM enh_rates ORDER BY rank").all() as Array<
      Record<string, unknown>
    >;
    if (rows.length === 0) return undefined;
    return {
      pi: rows.map((r) => Number(r.pi)),
      tasks: Number(rows[0].tasks),
      source: String(rows[0].source),
    };
  }

  putCalibration(
    map: CalibrationMap,
    meta: { n: number; fromShuffled: boolean },
    ts: number,
  ): void {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM enh_calibration").run();
      const ins = this.db.prepare(
        "INSERT INTO enh_calibration(idx,p,mapped,n,from_shuffled,updated_at) VALUES(?,?,?,?,?,?)",
      );
      map.forEach((m, i) => ins.run(i, m.p, m.mapped, meta.n, meta.fromShuffled ? 1 : 0, ts));
    });
    tx();
  }

  getCalibration(): CalibrationMap {
    const rows = this.db
      .prepare("SELECT p, mapped FROM enh_calibration ORDER BY idx")
      .all() as Array<{ p: number; mapped: number }>;
    return rows.map((r) => ({ p: Number(r.p), mapped: Number(r.mapped) }));
  }

  /** The redacted text of a task from a source Jev may read: the one place this store keeps content (13A.3). */
  putReplayText(taskId: string, text: string, ts: number): void {
    this.db
      .prepare("INSERT OR REPLACE INTO enh_replay_set(task_id,ts,text_redacted) VALUES(?,?,?)")
      .run(taskId, ts, text);
  }

  listReplayTexts(
    o: { sinceTs?: number; limit?: number } = {},
  ): Array<{ taskId: string; ts: number; text: string }> {
    const rows = this.db
      .prepare(
        "SELECT task_id, ts, text_redacted FROM enh_replay_set WHERE ts >= ? ORDER BY ts DESC LIMIT ?",
      )
      .all(o.sinceTs ?? 0, o.limit ?? 500) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      taskId: String(r.task_id),
      ts: Number(r.ts),
      text: String(r.text_redacted),
    }));
  }

  /** One task's redacted text, however many newer ones there are. */
  getReplayText(taskId: string): string | undefined {
    const r = this.db
      .prepare("SELECT text_redacted t FROM enh_replay_set WHERE task_id=?")
      .get(taskId) as { t: string } | undefined;
    return r?.t;
  }

  /** The owner's correction: this task should have used this enhancement. The strongest label there is. */
  addPin(p: { id: string; taskId: string; cardId: string; by: string; createdAt: number }): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO enh_pins(id,task_id,card_id,by,created_at) VALUES(?,?,?,?,?)",
      )
      .run(p.id, p.taskId, p.cardId, p.by, p.createdAt);
  }

  listPins(): Array<{ id: string; taskId: string; cardId: string; by: string; createdAt: number }> {
    const rows = this.db.prepare("SELECT * FROM enh_pins ORDER BY created_at, id").all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      cardId: String(r.card_id),
      by: String(r.by),
      createdAt: Number(r.created_at),
    }));
  }

  /**
   * One owner correction, for the nightly lesson pass (`lesson-sleep.ts`): the class, the cards he named and his own words,
   * redacted and capped by the caller. Kept only while `lessons.mode` is not off. The same run and class is one row.
   */
  addCorrection(c: CorrectionRow): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO corrections(id,ts,session,run_id,class,via,cards_json,words) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(`${c.runId}:${c.cls}`, c.ts, c.session, c.runId, c.cls, c.via, json(c.cards), c.words);
  }

  listCorrections(o: { sinceTs?: number; limit?: number } = {}): CorrectionRow[] {
    const rows = this.db
      .prepare("SELECT * FROM corrections WHERE ts > ? ORDER BY ts, id LIMIT ?")
      .all(o.sinceTs ?? 0, o.limit ?? 5000) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ts: Number(r.ts),
      session: String(r.session),
      runId: String(r.run_id),
      cls: String(r.class),
      via: String(r.via),
      cards: parse<CorrectionRow["cards"]>(r.cards_json, []),
      words: String(r.words ?? ""),
    }));
  }

  /** A proposal for a person. Seen again on another night it stays one row, and its status is kept. */
  addProposal(p: { id: string; kind: string; payload: unknown; createdAt: number }): boolean {
    const info = this.db
      .prepare(
        "INSERT OR IGNORE INTO enh_proposals(id,kind,payload_json,status,created_at) VALUES(?,?,?,?,?)",
      )
      .run(p.id, p.kind, json(p.payload), "open", p.createdAt);
    return info.changes > 0;
  }

  listProposals(
    o: { status?: string } = {},
  ): Array<{ id: string; kind: string; payload: unknown; status: string; createdAt: number }> {
    const rows = (
      o.status
        ? this.db
            .prepare("SELECT * FROM enh_proposals WHERE status=? ORDER BY created_at, id")
            .all(o.status)
        : this.db.prepare("SELECT * FROM enh_proposals ORDER BY created_at, id").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      payload: parse(r.payload_json, {}),
      status: String(r.status),
      createdAt: Number(r.created_at),
    }));
  }

  // ─── fresh points (D3, D4) ──────────────────────────────────────────────────────────────────

  insertFreshPoint(r: FreshPointRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO fresh_points(id,ts,session,run_id,call_index,kind,mode,acted,reason,model,family,detail_json)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        r.id,
        r.ts,
        r.session ?? null,
        r.runId,
        r.callIndex ?? null,
        r.kind,
        r.mode,
        r.acted ? 1 : 0,
        r.reason,
        r.model ?? null,
        r.family ?? null,
        json(r.detail),
      );
  }

  listFreshPoints(
    o: { runId?: string; kind?: FreshPointRow["kind"]; sinceTs?: number; limit?: number } = {},
  ): FreshPointRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (o.runId) (where.push("run_id=?"), args.push(o.runId));
    if (o.kind) (where.push("kind=?"), args.push(o.kind));
    if (typeof o.sinceTs === "number") (where.push("ts>=?"), args.push(o.sinceTs));
    const sql = `SELECT * FROM fresh_points ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ts DESC LIMIT ?`;
    const rows = this.db
      .prepare(sql)
      .all(...args, Math.min(500, Math.max(1, o.limit ?? 100))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      ts: r.ts as number,
      ...(r.session ? { session: r.session as string } : {}),
      runId: r.run_id as string,
      ...(r.call_index !== null ? { callIndex: r.call_index as number } : {}),
      kind: r.kind as FreshPointRow["kind"],
      mode: r.mode as string,
      acted: r.acted === 1,
      reason: r.reason as string,
      ...(r.model ? { model: r.model as string } : {}),
      ...(r.family ? { family: r.family as string } : {}),
      detail: parse<Record<string, unknown>>(r.detail_json, {}),
    }));
  }

  // ─── raw results kept for recall (D3) ───────────────────────────────────────────────────────

  putRaw(r: Omit<RawRow, "recalls" | "lastRecallTs">): void {
    this.db
      .prepare(
        `INSERT INTO raw_results(name,ts,session,path,bytes,tokens,digest_tokens,tool) VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET ts=excluded.ts, session=excluded.session, path=excluded.path,
           bytes=excluded.bytes, tokens=excluded.tokens, digest_tokens=excluded.digest_tokens, tool=excluded.tool`,
      )
      .run(r.name, r.ts, r.session, r.path, r.bytes, r.tokens, r.digestTokens ?? null, r.tool);
  }

  getRaw(name: string): RawRow | undefined {
    const r = this.db.prepare("SELECT * FROM raw_results WHERE name=?").get(name) as
      | Record<string, unknown>
      | undefined;
    if (!r) return undefined;
    return {
      name: r.name as string,
      ts: r.ts as number,
      session: r.session as string,
      path: r.path as string,
      bytes: r.bytes as number,
      tokens: r.tokens as number,
      ...(r.digest_tokens !== null ? { digestTokens: r.digest_tokens as number } : {}),
      tool: r.tool as string,
      recalls: (r.recalls as number) ?? 0,
      ...(r.last_recall_ts !== null ? { lastRecallTs: r.last_recall_ts as number } : {}),
    };
  }

  noteRecall(name: string, ts: number): void {
    this.db
      .prepare("UPDATE raw_results SET recalls=recalls+1, last_recall_ts=? WHERE name=?")
      .run(ts, name);
  }

  rawOlderThan(ts: number): RawRow[] {
    const names = this.db.prepare("SELECT name FROM raw_results WHERE ts < ?").all(ts) as Array<{
      name: string;
    }>;
    return names.map((n) => this.getRaw(n.name)!).filter(Boolean);
  }

  deleteRaw(name: string): void {
    this.db.prepare("DELETE FROM raw_results WHERE name=?").run(name);
  }

  // ─── the scheduler's plans (phase E) ───────────────────────────────────────────────────────

  /** Write a plan down whole: one recorded again under its id keeps no unit of the older one. */
  replacePlan(planId: string, rows: readonly PlanUnitRow[]): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM units WHERE plan_id=?").run(planId);
      for (const r of rows) this.insertPlanUnit(r);
    })();
  }

  insertPlanUnit(r: PlanUnitRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO units(plan_id,unit_id,copy,ts,mode,deps_json,writes_json,model,effort,start_sec,end_sec,
           slack_sec,on_critical,hedged,price,status,detail_json)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        r.planId,
        r.unitId,
        r.copy,
        r.ts,
        r.mode,
        JSON.stringify(r.deps),
        JSON.stringify(r.writes),
        r.model ?? null,
        r.effort ?? null,
        r.startSec ?? null,
        r.endSec ?? null,
        r.slackSec ?? null,
        r.onCritical ? 1 : 0,
        r.hedged ? 1 : 0,
        r.price ?? null,
        r.status,
        JSON.stringify(r.detail),
      );
  }

  listPlanUnits(planId: string): PlanUnitRow[] {
    const rows = this.db
      .prepare("SELECT * FROM units WHERE plan_id=? ORDER BY start_sec, unit_id, copy")
      .all(planId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      planId: String(r.plan_id),
      unitId: String(r.unit_id),
      copy: Number(r.copy) === 1 ? 1 : 0,
      ts: Number(r.ts),
      mode: String(r.mode),
      deps: JSON.parse(String(r.deps_json ?? "[]")) as string[],
      writes: JSON.parse(String(r.writes_json ?? "[]")) as string[],
      ...(r.model != null ? { model: String(r.model) } : {}),
      ...(r.effort != null ? { effort: String(r.effort) } : {}),
      ...(r.start_sec != null ? { startSec: Number(r.start_sec) } : {}),
      ...(r.end_sec != null ? { endSec: Number(r.end_sec) } : {}),
      ...(r.slack_sec != null ? { slackSec: Number(r.slack_sec) } : {}),
      onCritical: Number(r.on_critical) === 1,
      hedged: Number(r.hedged) === 1,
      ...(r.price != null ? { price: Number(r.price) } : {}),
      status: String(r.status),
      detail: JSON.parse(String(r.detail_json ?? "{}")) as Record<string, unknown>,
    }));
  }

  // ─── calls a Claude Code sub-agent made inside a turn (D5) ──────────────────────────────────

  insertSubagentCall(r: SubagentCallRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO subagent_calls(id,ts,session,parent_tool_use_id,model,input,cache_read,cache_write,output)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        r.id,
        r.ts,
        r.session,
        r.parentToolUseId,
        r.model ?? null,
        r.input ?? null,
        r.cacheRead ?? null,
        r.cacheWrite ?? null,
        r.output ?? null,
      );
  }

  listSubagentCalls(o: { session?: string; limit?: number } = {}): SubagentCallRow[] {
    const rows = (
      o.session
        ? this.db
            .prepare("SELECT * FROM subagent_calls WHERE session=? ORDER BY ts DESC LIMIT ?")
            .all(o.session, Math.min(500, o.limit ?? 100))
        : this.db
            .prepare("SELECT * FROM subagent_calls ORDER BY ts DESC LIMIT ?")
            .all(Math.min(500, o.limit ?? 100))
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      ts: r.ts as number,
      session: r.session as string,
      parentToolUseId: r.parent_tool_use_id as string,
      ...(r.model ? { model: r.model as string } : {}),
      ...(r.input !== null ? { input: r.input as number } : {}),
      ...(r.cache_read !== null ? { cacheRead: r.cache_read as number } : {}),
      ...(r.cache_write !== null ? { cacheWrite: r.cache_write as number } : {}),
      ...(r.output !== null ? { output: r.output as number } : {}),
    }));
  }

  // ─── the role ledger (FORK 2026-12-13, role-ledger.ts) ──────────────────────────────────────────────────────
  // Each recorded call linked to its role, parent, objective, asked-for and effective model and effort, and real
  // call time; each run to its graded outcome, checks, retries and the owner prompt it serves. Numbers and keys only.

  insertRoleCall(r: RoleCallRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO role_calls(decision_id,ts,run_id,call_index,session,role,role_source,parent_session,parent_run,
          spawn_depth,area,root_session,ticket,card,step,requested_model,requested_effort,effective_model,effective_effort,
          input,cache_read,cache_write,output,started_at,ended_at,duration_ms,duration_source,effective_model_source)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        r.decisionId,
        r.ts,
        r.runId,
        r.callIndex,
        r.session || null,
        r.role,
        r.source,
        r.parentSession,
        r.parentRun,
        r.spawnDepth,
        r.area,
        r.rootSession,
        r.ticket,
        r.card,
        r.step,
        r.requestedModel,
        r.requestedEffort,
        r.effectiveModel,
        r.effectiveEffort,
        r.input,
        r.cacheRead,
        r.cacheWrite,
        r.output,
        r.startedAt,
        r.endedAt,
        r.durationMs,
        r.durationSource,
        r.effectiveModelSource,
      );
  }

  /**
   * A run's end. An effort event or a verdict may have landed first (they upsert the same row), so neither is
   * overwritten here: a failed outcome already recorded stays, and effort columns keep what the event said. An end
   * written a second time does not reopen a grade window that closed clean; an error it brings still counts.
   */
  upsertRoleRun(r: RoleRunRow): void {
    const b = (v: boolean | null): number | null => (v === null ? null : v ? 1 : 0);
    // An attempt ended on an error and a later one of the same run ended well: the run is graded like any other.
    const recovered = "role_runs.outcome = 'error' AND excluded.ended = 'end'";
    this.db
      .prepare(
        `INSERT INTO role_runs(run_id,ts,session,role,role_source,parent_session,parent_run,spawn_depth,area,root_session,
          ticket,card,step,start_ts,end_ts,ended,outcome,outcome_reason,owner_correction,retries,tool_calls,checks,
          owner_prompt_ts,owner_turn,grade_due_ts)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(run_id) DO UPDATE SET ts=excluded.ts, session=excluded.session, role=excluded.role,
           role_source=excluded.role_source, parent_session=excluded.parent_session,
           spawn_depth=excluded.spawn_depth, area=excluded.area, root_session=excluded.root_session, ticket=excluded.ticket,
           card=excluded.card, step=excluded.step, end_ts=excluded.end_ts, ended=excluded.ended,
           start_ts=COALESCE(role_runs.start_ts, excluded.start_ts),
           parent_run=CASE WHEN role_runs.start_ts IS NOT NULL THEN role_runs.parent_run ELSE excluded.parent_run END,
           outcome=CASE WHEN ${recovered} THEN NULL
             WHEN role_runs.outcome IN ('retry','corrected','empty','unproven','error') THEN role_runs.outcome
             ELSE COALESCE(excluded.outcome, role_runs.outcome) END,
           grade_due_ts=CASE WHEN ${recovered} OR role_runs.outcome IS NULL THEN excluded.grade_due_ts ELSE NULL END,
           outcome_reason=CASE WHEN ${recovered} THEN NULL
             WHEN role_runs.outcome = 'ended-clean' AND excluded.outcome IS NOT NULL THEN excluded.outcome_reason
             ELSE COALESCE(role_runs.outcome_reason, excluded.outcome_reason) END,
           owner_correction=CASE WHEN role_runs.owner_correction = 1 THEN 1
             ELSE COALESCE(excluded.owner_correction, role_runs.owner_correction) END,
           retries=excluded.retries, tool_calls=excluded.tool_calls, checks=excluded.checks,
           owner_prompt_ts=excluded.owner_prompt_ts, owner_turn=excluded.owner_turn`,
      )
      .run(
        r.runId,
        r.ts,
        r.session,
        r.role,
        r.source,
        r.parentSession,
        r.parentRun,
        r.spawnDepth,
        r.area,
        r.rootSession,
        r.ticket,
        r.card,
        r.step,
        r.startTs,
        r.endTs,
        r.ended,
        r.outcome,
        r.outcomeReason,
        b(r.ownerCorrection),
        r.retries,
        r.toolCalls,
        r.checks,
        r.ownerPromptTs,
        r.ownerTurn ? 1 : 0,
        r.gradeDueTs,
      );
  }

  /**
   * The effort handshake of a turn (lane L2's lifecycle event). Absent event: the columns stay null. A row made here
   * before the run ends carries the database clock as `ts`, so pruning reaches it even if no end ever comes.
   */
  setRoleRunEffort(e: EffortEvent): void {
    const b = (v: boolean | null): number | null => (v === null ? null : v ? 1 : 0);
    this.db
      .prepare(
        `INSERT INTO role_runs(run_id,ts,effort_selected,effort_source,ultracode_selected,effort_sent,effort_effective,
          ultracode_effective,effort_outcome,effort_latency_ms) VALUES(?,CAST(strftime('%s','now') AS INTEGER)*1000,?,?,?,?,?,?,?,?)
         ON CONFLICT(run_id) DO UPDATE SET effort_selected=excluded.effort_selected, effort_source=excluded.effort_source,
           ultracode_selected=excluded.ultracode_selected, effort_sent=excluded.effort_sent,
           effort_effective=excluded.effort_effective, ultracode_effective=excluded.ultracode_effective,
           effort_outcome=excluded.effort_outcome, effort_latency_ms=excluded.effort_latency_ms`,
      )
      .run(
        e.turnRunId,
        e.selected,
        e.selectedSource,
        b(e.ultracodeSelected),
        b(e.sent),
        e.effective,
        b(e.ultracodeApplied),
        e.outcome,
        e.latencyMs,
      );
  }

  /** Calls of a run written before its effort event arrived take the effort that event says took effect. */
  setRoleCallsEffort(runId: string, effort: string): void {
    this.db
      .prepare(
        "UPDATE role_calls SET effective_effort=? WHERE run_id=? AND effective_effort IS NULL",
      )
      .run(effort, runId);
  }

  /** A live-grade verdict. `corrected` also marks the owner's correction. */
  setRoleRunGrade(runId: string, outcome: RunOutcome, reason: string): void {
    const corrected = outcome === "corrected" ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO role_runs(run_id,ts,outcome,outcome_reason,owner_correction) VALUES(?,CAST(strftime('%s','now') AS INTEGER)*1000,?,?,?)
         ON CONFLICT(run_id) DO UPDATE SET outcome=excluded.outcome, outcome_reason=excluded.outcome_reason,
           owner_correction=CASE WHEN excluded.owner_correction = 1 THEN 1 ELSE role_runs.owner_correction END,
           grade_due_ts=NULL`,
      )
      .run(runId, outcome, reason, corrected);
  }

  /**
   * A run's start, written when it is first seen (review finding 5): its parent run is fixed at that moment and kept
   * across a restart. A start already written is never replaced; an effort row made earlier gains the start.
   */
  noteRoleRunStart(r: RoleRunStart): void {
    this.db
      .prepare(
        `INSERT INTO role_runs(run_id,ts,session,role,role_source,parent_session,parent_run,spawn_depth,area,root_session,
          ticket,card,step,start_ts,owner_turn) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)
         ON CONFLICT(run_id) DO UPDATE SET
           session=COALESCE(role_runs.session, excluded.session), role=COALESCE(role_runs.role, excluded.role),
           role_source=COALESCE(role_runs.role_source, excluded.role_source),
           parent_session=COALESCE(role_runs.parent_session, excluded.parent_session),
           spawn_depth=COALESCE(role_runs.spawn_depth, excluded.spawn_depth), area=COALESCE(role_runs.area, excluded.area),
           root_session=COALESCE(role_runs.root_session, excluded.root_session),
           ticket=COALESCE(role_runs.ticket, excluded.ticket), card=COALESCE(role_runs.card, excluded.card),
           step=COALESCE(role_runs.step, excluded.step),
           parent_run=CASE WHEN role_runs.start_ts IS NULL THEN excluded.parent_run ELSE role_runs.parent_run END,
           start_ts=COALESCE(role_runs.start_ts, excluded.start_ts)`,
      )
      .run(
        r.runId,
        r.startTs,
        r.session,
        r.role,
        r.source,
        r.parentSession,
        r.parentRun,
        r.spawnDepth,
        r.area,
        r.rootSession,
        r.ticket,
        r.card,
        r.step,
        r.startTs,
      );
  }

  roleRunStart(
    runId: string,
  ): { parentRun: string | null; startTs: number; effort: string | null } | undefined {
    const r = this.db
      .prepare(
        "SELECT parent_run, start_ts, effort_effective FROM role_runs WHERE run_id=? AND start_ts IS NOT NULL",
      )
      .get(runId) as
      | { parent_run: string | null; start_ts: number; effort_effective: string | null }
      | undefined;
    return r
      ? {
          parentRun: r.parent_run ?? null,
          startTs: r.start_ts,
          effort: r.effort_effective ?? null,
        }
      : undefined;
  }

  /** Failed runs in a row, the newest first, that ended in this chat before `beforeTs`. */
  roleFailedStreak(session: string, beforeTs: number): number {
    const rows = this.db
      .prepare(
        "SELECT outcome FROM role_runs WHERE session=? AND end_ts < ? ORDER BY end_ts DESC LIMIT 20",
      )
      .all(session, beforeTs) as Array<{ outcome: string | null }>;
    let n = 0;
    for (const r of rows) {
      if (r.outcome && r.outcome !== "ended-clean") n += 1;
      else break;
    }
    return n;
  }

  /**
   * Close the grade windows that are due (finding 4): a run that ended normally and got no negative verdict reads
   * `ended-clean`, meaning no negative evidence, not proof. A verdict that comes later still replaces it.
   */
  settleRoleRunsDue(nowTs: number): number {
    return this.db
      .prepare(
        `UPDATE role_runs SET outcome='ended-clean', outcome_reason='no-negative-verdict:6h',
           owner_correction=COALESCE(owner_correction,0), grade_due_ts=NULL
         WHERE outcome IS NULL AND grade_due_ts IS NOT NULL AND grade_due_ts <= ?`,
      )
      .run(nowTs).changes;
  }

  /** The owner's next prompt in `session` closes the windows of its runs that ended before it. */
  settleRoleRunsAtPrompt(session: string, promptTs: number): number {
    return this.db
      .prepare(
        `UPDATE role_runs SET outcome='ended-clean', outcome_reason='no-negative-verdict:next-owner-prompt',
           owner_correction=COALESCE(owner_correction,0), grade_due_ts=NULL
         WHERE session=? AND outcome IS NULL AND grade_due_ts IS NOT NULL AND end_ts <= ?`,
      )
      .run(session, promptTs).changes;
  }

  /** A root run named a ticket with openclaw-ticket.mjs (spec: send, verify: read). */
  insertRoleLink(l: RoleLink): void {
    this.db
      .prepare("INSERT OR IGNORE INTO role_links(run_id,ticket,kind,ts,session) VALUES(?,?,?,?,?)")
      .run(l.runId, l.ticket, l.kind, l.ts, l.session);
  }

  listRoleLinks(o: { sinceTs: number }): RoleLink[] {
    const rows = this.db
      .prepare("SELECT * FROM role_links WHERE ts >= ? ORDER BY ts")
      .all(o.sinceTs) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      runId: r.run_id as string,
      ticket: r.ticket as string,
      kind: r.kind as RoleLinkKind,
      ts: r.ts as number,
      session: r.session as string,
    }));
  }

  /** The calls of these runs, whatever their ticket (a root's linked runs have none). */
  listRoleCallsForRuns(runIds: readonly string[]): RoleCallRow[] {
    const out: RoleCallRow[] = [];
    for (let i = 0; i < runIds.length; i += 500) {
      const ids = runIds.slice(i, i + 500);
      const rows = this.db
        .prepare(
          `SELECT * FROM role_calls WHERE run_id IN (${ids.map(() => "?").join(",")}) ORDER BY ts`,
        )
        .all(...ids) as Array<Record<string, unknown>>;
      out.push(...rows.map((r) => ThalamusStore.roleCallOf(r)));
    }
    return out;
  }

  /** These runs' own rows, whatever their ticket and time (the root's linked runs again). */
  listRoleRunsByIds(runIds: readonly string[]): RoleRunRow[] {
    const out: RoleRunRow[] = [];
    for (let i = 0; i < runIds.length; i += 500) {
      const ids = runIds.slice(i, i + 500);
      const rows = this.db
        .prepare(
          `SELECT * FROM role_runs WHERE session IS NOT NULL AND run_id IN (${ids.map(() => "?").join(",")}) ORDER BY ts`,
        )
        .all(...ids) as Array<Record<string, unknown>>;
      out.push(...rows.map((r) => ThalamusStore.roleRunOf(r)));
    }
    return out;
  }

  /** The newest owner prompt recorded in this chat at or before `atOrBeforeTs` (after a restart, from disk). */
  lastOwnerPrompt(session: string, atOrBeforeTs: number): number | null {
    const r = this.db
      .prepare(
        "SELECT MAX(owner_prompt_ts) p FROM role_runs WHERE session=? AND owner_turn=1 AND owner_prompt_ts <= ?",
      )
      .get(session, atOrBeforeTs) as { p: number | null } | undefined;
    return typeof r?.p === "number" ? r.p : null;
  }

  private static placeOf(r: Record<string, unknown>) {
    const s = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
    const n = (v: unknown): number | null => (typeof v === "number" ? v : null);
    return {
      role: (s(r.role) ?? "other") as LedgerRole,
      source: (s(r.role_source) ?? "none") as RoleSource,
      parentSession: s(r.parent_session),
      parentRun: s(r.parent_run),
      spawnDepth: n(r.spawn_depth),
      area: s(r.area),
      rootSession: s(r.root_session),
      ticket: s(r.ticket),
      card: s(r.card),
      step: s(r.step),
    };
  }

  listRoleCalls(o: {
    sinceTs: number;
    ticket?: string;
    area?: string;
    limit?: number;
  }): RoleCallRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM role_calls WHERE ts >= ? AND (? IS NULL OR ticket = ?) AND (? IS NULL OR area = ?)
         ORDER BY ts LIMIT ?`,
      )
      .all(
        o.sinceTs,
        o.ticket ?? null,
        o.ticket ?? null,
        o.area ?? null,
        o.area ?? null,
        // No limit asked for is every row (-1): a ledger that stops half way says nothing of it.
        o.limit === undefined ? -1 : Math.max(1, o.limit),
      ) as Array<Record<string, unknown>>;
    return rows.map((r) => ThalamusStore.roleCallOf(r));
  }

  private static roleCallOf(r: Record<string, unknown>): RoleCallRow {
    const n = (v: unknown): number | null => (typeof v === "number" ? v : null);
    const s = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
    return {
      ...ThalamusStore.placeOf(r),
      decisionId: r.decision_id as string,
      ts: r.ts as number,
      runId: r.run_id as string,
      callIndex: r.call_index as number,
      session: s(r.session) ?? "",
      requestedModel: s(r.requested_model),
      requestedEffort: s(r.requested_effort),
      effectiveModel: s(r.effective_model),
      effectiveModelSource:
        (s(r.effective_model_source) as RoleCallRow["effectiveModelSource"]) ?? null,
      effectiveEffort: s(r.effective_effort),
      input: n(r.input),
      cacheRead: n(r.cache_read),
      cacheWrite: n(r.cache_write),
      output: n(r.output),
      startedAt: n(r.started_at),
      endedAt: n(r.ended_at),
      durationMs: n(r.duration_ms),
      durationSource: (s(r.duration_source) as RoleCallRow["durationSource"]) ?? null,
    };
  }

  listRoleRuns(o: {
    sinceTs: number;
    ticket?: string;
    area?: string;
    limit?: number;
  }): RoleRunRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM role_runs WHERE ts >= ? AND session IS NOT NULL AND (? IS NULL OR ticket = ?)
         AND (? IS NULL OR area = ?) ORDER BY ts LIMIT ?`,
      )
      .all(
        o.sinceTs,
        o.ticket ?? null,
        o.ticket ?? null,
        o.area ?? null,
        o.area ?? null,
        o.limit === undefined ? -1 : Math.max(1, o.limit),
      ) as Array<Record<string, unknown>>;
    return rows.map((r) => ThalamusStore.roleRunOf(r));
  }

  private static roleRunOf(r: Record<string, unknown>): RoleRunRow {
    const n = (v: unknown): number | null => (typeof v === "number" ? v : null);
    const s = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
    return {
      ...ThalamusStore.placeOf(r),
      runId: r.run_id as string,
      ts: r.ts as number,
      session: r.session as string,
      startTs: n(r.start_ts),
      endTs: n(r.end_ts),
      ended: (s(r.ended) as RoleRunRow["ended"]) ?? null,
      outcome: (s(r.outcome) as RunOutcome | null) ?? null,
      outcomeReason: s(r.outcome_reason),
      ownerCorrection:
        r.owner_correction === null || r.owner_correction === undefined
          ? null
          : r.owner_correction === 1,
      gradeDueTs: n(r.grade_due_ts),
      retries: n(r.retries),
      toolCalls: n(r.tool_calls),
      checks: n(r.checks),
      ownerPromptTs: n(r.owner_prompt_ts),
      ownerTurn: r.owner_turn === 1,
    };
  }

  /** The root chats' runs since `sinceTs`, for the owner's wait (prompt to the root's answer). */
  listRootRuns(roots: readonly string[], sinceTs: number): RootRunLite[] {
    if (roots.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT session, owner_prompt_ts, end_ts, ended FROM role_runs
         WHERE ts >= ? AND session IN (${roots.map(() => "?").join(",")})`,
      )
      .all(sinceTs, ...roots) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      session: r.session as string,
      ownerPromptTs: typeof r.owner_prompt_ts === "number" ? r.owner_prompt_ts : null,
      endTs: typeof r.end_ts === "number" ? r.end_ts : null,
      ended: typeof r.ended === "string" ? r.ended : null,
    }));
  }

  /** Every recorded call and run since `sinceTs`, summed per role: the trial's top line. */
  roleTotals(sinceTs: number): Array<{
    role: string;
    calls: number;
    uncached: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    /** Calls with at least one counter unknown (stored null): the sums above are a lower bound when this is not 0. */
    usageUnknown: number;
    durationMs: number;
    durationKnown: number;
    runs: number;
    failedRuns: number;
    ownerCorrections: number;
  }> {
    const calls = this.db
      .prepare(
        `SELECT COALESCE(role,'other') role, COUNT(*) calls, COALESCE(SUM(input),0) uncached,
           COALESCE(SUM(cache_read),0) cache_read, COALESCE(SUM(cache_write),0) cache_write, COALESCE(SUM(output),0) output,
           COALESCE(SUM(duration_ms),0) duration_ms, COUNT(duration_ms) duration_known,
           SUM(CASE WHEN input IS NULL OR cache_read IS NULL OR cache_write IS NULL OR output IS NULL THEN 1 ELSE 0 END) usage_unknown
         FROM role_calls WHERE ts >= ? GROUP BY 1`,
      )
      .all(sinceTs) as Array<Record<string, number | string>>;
    const runs = this.db
      .prepare(
        `SELECT COALESCE(role,'other') role, COUNT(*) runs,
           SUM(CASE WHEN outcome IN ('retry','corrected','empty','unproven','error') THEN 1 ELSE 0 END) failed,
           SUM(CASE WHEN owner_correction = 1 THEN 1 ELSE 0 END) corrected
         FROM role_runs WHERE ts >= ? AND session IS NOT NULL GROUP BY 1`,
      )
      .all(sinceTs) as Array<Record<string, number | string>>;
    const out = new Map<string, ReturnType<ThalamusStore["roleTotals"]>[number]>();
    const row = (role: string) => {
      let r = out.get(role);
      if (!r) {
        r = {
          role,
          calls: 0,
          uncached: 0,
          cacheRead: 0,
          cacheWrite: 0,
          output: 0,
          usageUnknown: 0,
          durationMs: 0,
          durationKnown: 0,
          runs: 0,
          failedRuns: 0,
          ownerCorrections: 0,
        };
        out.set(role, r);
      }
      return r;
    };
    for (const c of calls) {
      const r = row(String(c.role));
      r.calls = Number(c.calls);
      r.uncached = Number(c.uncached);
      r.cacheRead = Number(c.cache_read);
      r.cacheWrite = Number(c.cache_write);
      r.output = Number(c.output);
      r.usageUnknown = Number(c.usage_unknown);
      r.durationMs = Number(c.duration_ms);
      r.durationKnown = Number(c.duration_known);
    }
    for (const x of runs) {
      const r = row(String(x.role));
      r.runs = Number(x.runs);
      r.failedRuns = Number(x.failed ?? 0);
      r.ownerCorrections = Number(x.corrected ?? 0);
    }
    return [...out.values()];
  }

  // ─── housekeeping ───────────────────────────────────────────────────────────────────────────

  counts(): StoreCounts {
    const out = this.db.prepare(COUNTS_SQL).get() as StoreCounts;
    this.countsMemo = { at: Date.now(), value: { ...out } };
    this.countsPending = undefined;
    return out;
  }

  // A cache miss used to read the entire decision ledger on the gateway thread every five minutes.
  // Concurrent status requests share one snapshot. A prune or explicit count supersedes that read.
  async countsCached(
    maxAgeMs: number,
    now: number = Date.now(),
    onRefresh?: (ms: number) => void,
  ): Promise<StoreCounts> {
    const memo = this.countsMemo;
    if (memo && now - memo.at >= 0 && now - memo.at < maxAgeMs) {
      return { ...memo.value };
    }
    if (this.db.memory) {
      const value = this.counts();
      this.countsMemo = { at: now, value: { ...value } };
      return value;
    }
    const pending = (this.countsPending ??= readStatusCounts(this.db.name));
    try {
      const value = await pending;
      if (this.countsPending === pending) {
        this.countsMemo = { at: now, value };
        onRefresh?.(Date.now() - now);
      }
      return { ...value };
    } finally {
      if (this.countsPending === pending) this.countsPending = undefined;
    }
  }

  private countsPending?: Promise<StoreCounts>;
  private countsMemo?: { at: number; value: StoreCounts };

  /** Drop decisions, fresh-point records and sub-agent counts (and outcomes) older than the cutoff. Cards and uses are the loop's history and stay; raw results are pruned by the raw store, which owns the files. */
  pruneDecisions(olderThanTs: number): number {
    const tx = this.db.transaction((ts: number) => {
      this.db
        .prepare(
          "DELETE FROM outcomes WHERE decision_id IN (SELECT id FROM decisions WHERE ts < ?)",
        )
        .run(ts);
      this.db.prepare("DELETE FROM fresh_points WHERE ts < ?").run(ts);
      this.db.prepare("DELETE FROM subagent_calls WHERE ts < ?").run(ts);
      this.db.prepare("DELETE FROM units WHERE ts < ?").run(ts);
      // The owner's words go with the retention window too; the lesson ledger keeps its own short excerpts.
      this.db.prepare("DELETE FROM corrections WHERE ts < ?").run(ts);
      // FORK 2026-12-13: the role ledger goes with its decisions.
      this.db.prepare("DELETE FROM role_calls WHERE ts < ?").run(ts);
      this.db.prepare("DELETE FROM role_runs WHERE ts < ?").run(ts);
      this.db.prepare("DELETE FROM role_links WHERE ts < ?").run(ts);
      return this.db.prepare("DELETE FROM decisions WHERE ts < ?").run(ts).changes;
    });
    this.countsPending = undefined;
    this.countsMemo = undefined;
    return tx(olderThanTs);
  }
}
