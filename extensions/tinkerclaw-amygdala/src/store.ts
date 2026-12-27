/**
 * SQLite store of the digital amygdala (design doc §3 M5, §7.3). One file, WAL. Append-only for situations,
 * verdicts, decisions, labels and question versions; only the pointer/state tables listed in the design mutate.
 * Timestamps are epoch milliseconds.
 */

import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import type { Explanation, ExplanationEvent, ExplanationRow } from "./explain.js";
import type { PassReview, Review, ReviewReportRow, ReviewRow } from "./review.js";
import { SCHEMA_SQL, SCHEMA_VERSION } from "./schema.js";
import type {
  Change,
  ContextCount,
  Cutoff,
  Decision,
  Intervention,
  Label,
  Precedent,
  Question,
  Seam,
  Situation,
  Verdict,
} from "./types.js";

type Row = Record<string, unknown>;
type DecisionRow = Decision & { id: string; seam: Seam; ts: number };

export interface HoldRecord {
  id: string;
  decisionId: string;
  stepSig: string;
  goalFp: string;
  needs: string[];
  state: string;
}

export interface VerdictSpend {
  usd: number;
  tokensIn: number;
  tokensOut: number;
  calls: number;
  skipped: number;
}

/** FORK 2026-12-23: what the feed shows of today's verdicts, from one read of them (`verdictDay`). */
export interface VerdictDay {
  /** `verdictSpend(dayStart, dayEnd)`. */
  day: VerdictSpend;
  /** `verdictSpend(dayStart, now)`: today's part of the 30-day spend. */
  soFar: VerdictSpend;
  /** `verdictCountsByQuestionSince(dayStart)`. */
  byQuestion: Map<string, number>;
}

/**
 * FORK 2026-10-29: verdict sums of whole past days by day key, and the end of the latest day they cover. `watermark`
 * (FORK 2026-12-24) is the highest verdict rowid already checked: read before the first cached day was summed, moved
 * on by each check, null while no day is cached (`forgetIfWrittenBehind`).
 */
interface ClosedDaySpend {
  days: Map<string, VerdictSpend>;
  until: number;
  watermark: number | null;
  /** FORK 2026-12-25: the watermark last written to the file with the days (`saveClosedDays`), null when none. */
  saved: number | null;
}

// FORK 2026-12-24: ".v3" since the entries carry `watermark` in place of `conns` and `versions`; one an older build
// left in this process has the old shape. FORK 2026-12-25: ".v4" for `saved`.
const CLOSED_DAY_SPEND = Symbol.for("tinkerclaw.amygdala.closedDaySpend.v4");

/** FORK 2026-12-25: how far the watermark moves before it is written to the file again (`closedDaysSpend`). */
const CLOSED_DAY_MARK_STEP = 5_000;

/**
 * FORK 2026-10-29: one closed-day cache per database file in this process. The gateway runs register() several times
 * in one process (four starts in 100 s on 2026-10-22), so several stores can be open on one file, and the write that
 * must drop the cache (a replay) can reach a different store than the feed that reads it. The key is the file's real
 * path: keyed by resolve(), a store opened through a symlink and one opened through the real path had a cache each,
 * and a backdated verdict written through one left the other summing the old days. Called once the store has opened
 * the file, so the file exists; resolve() stands in only if realpath fails. An in-memory database keeps its own.
 * Opening a store empties the cache of its file; since 2026-12-25 the next 30-day read reloads the days from the file
 * (`loadClosedDays`) instead of summing them again.
 */
function closedDaySpendFor(path: string): ClosedDaySpend {
  const fresh = (): ClosedDaySpend => ({
    days: new Map(),
    until: Number.NEGATIVE_INFINITY,
    watermark: null,
    saved: null,
  });
  if (path === ":memory:") {
    return fresh();
  }
  const g = globalThis as { [CLOSED_DAY_SPEND]?: Map<string, ClosedDaySpend> };
  const all = (g[CLOSED_DAY_SPEND] ??= new Map<string, ClosedDaySpend>());
  let key: string;
  try {
    key = realpathSync(path);
  } catch {
    key = resolve(path);
  }
  const c = all.get(key) ?? fresh();
  c.days.clear();
  c.until = Number.NEGATIVE_INFINITY;
  c.watermark = null;
  c.saved = null;
  all.set(key, c);
  return c;
}

function json(v: unknown): string {
  return JSON.stringify(v);
}

function parse<T>(s: unknown): T {
  return JSON.parse(String(s)) as T;
}

/**
 * A session's last four typed orders in a day (2026-11-02). In the store and not the tracker because a restart empties the
 * tracker, and a job's wake-up often follows one. Four: the two jobs misread on 2026-11-02 sat 2 and 3 orders back, an
 * Allow code among them. CROSS JOIN keeps the decisions in front, so the walk is bounded by time and not by the session:
 * leading with the session took 3.5 s on a 103k-row session.
 *
 * FORK 2026-12-24 (stall repairs): the walk goes through d_prompt_ts, the day's prompt decisions alone with their
 * situation ids. Through d_ts it read every decision of the day to test its seam (55,426 rows, 2,534 of them prompts, on
 * the live store), and a stop hook on a subagent turn, whose session holds no order at all, blocked the gateway's event
 * loop for 1,439 ms. `d.rowid DESC` writes down the tie order d_ts gave (two prompts in one millisecond: the one saved
 * last first); d_prompt_ts alone would order such a tie by situation id. `INDEXED BY` names the index: d_ts already
 * yields that ts-then-rowid order, so without statistics SQLite chose d_ts for OWNER_CHAT_ORDERS_SQL (no LIMIT) rather
 * than d_prompt_ts plus a sort of the tied rows (3.51.3 here; Desk1 also for the plan test). The constructor creates
 * the index before any query runs; a store without it fails loudly at prepare instead of falling back to the slow walk.
 */
export const OWNER_ORDERS_SQL =
  "SELECT json_extract(s.record_json, '$.request.value') AS request " +
  "FROM decisions d INDEXED BY d_prompt_ts CROSS JOIN situations s ON s.id = d.situation_id " +
  "WHERE d.ts >= ? AND d.ts < ? AND d.seam = 'prompt' AND s.session = ? " +
  "AND json_extract(s.record_json, '$.turnKind.value') = 'owner' " +
  "AND json_extract(s.record_json, '$.request.value') IS NOT NULL " +
  "ORDER BY d.ts DESC, d.rowid DESC LIMIT 4";

/**
 * The typed orders of every session in a day, newest first (2026-11-17), for a turn whose own session never holds one:
 * the relay, where each fan-out unit started with no parent reports its end. The caller keeps the newest four of his
 * own chats. Bounded by time like OWNER_ORDERS_SQL, through the same index and with the same tie order: 11 ms and 59 rows
 * on the live store for the day before 11-17 00:39.
 */
export const OWNER_CHAT_ORDERS_SQL =
  "SELECT s.session AS session, json_extract(s.record_json, '$.request.value') AS request " +
  "FROM decisions d INDEXED BY d_prompt_ts CROSS JOIN situations s ON s.id = d.situation_id " +
  "WHERE d.ts >= ? AND d.ts < ? AND d.seam = 'prompt' AND s.session NOT LIKE 'temp:%' " +
  "AND json_extract(s.record_json, '$.turnKind.value') = 'owner' " +
  "AND json_extract(s.record_json, '$.request.value') IS NOT NULL " +
  "ORDER BY d.ts DESC, d.rowid DESC";

export class AmygdalaStore {
  private readonly db: Database.Database;
  /** FORK 2026-10-29: shared with every store open on the same file (`closedDaySpendFor`). */
  private readonly closedDays: ClosedDaySpend;

  constructor(path: string | ":memory:") {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(path);
    if (path !== ":memory:") {
      this.db.pragma("journal_mode = WAL");
    }
    const version = this.db.pragma("user_version", { simple: true }) as number;
    if (version < SCHEMA_VERSION) {
      this.db.transaction(() => {
        this.db.exec(SCHEMA_SQL);
        this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
      })();
    }
    // Added 2026-10-03 for personality's novelty, outside the versioned schema so an existing store gains it in place.
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS seen_counts(key TEXT PRIMARY KEY, n INTEGER NOT NULL, last_ts INTEGER NOT NULL)",
    );
    // Added 2026-10-05 for the WOULD HAVE explainer, the same way. `agreed` records whether the owner's vote matched the
    // explainer's suggestion, so its pull on his labels can be measured.
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS explanations(decision_id TEXT PRIMARY KEY, session TEXT NOT NULL, turn_id TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL, model TEXT, body_json TEXT, error TEXT, vote INTEGER, agreed INTEGER, vote_ts INTEGER)",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS explanations_ts ON explanations(ts)");
    // Added 2026-10-06: Grok's after-the-fact verdict on whether a flag would have helped (see review.ts).
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS reviews(decision_id TEXT PRIMARY KEY, session TEXT NOT NULL, turn_id TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL, model TEXT, verdict TEXT, body_json TEXT, error TEXT)",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS reviews_ts ON reviews(ts)");
    // Added 2026-10-15: pass reviews (review.ts) share the table; `kind` tells a judged flag ('flag') from a judged
    // pass ('pass'). Rows from before read as flags.
    const reviewCols = (this.db.prepare("PRAGMA table_info(reviews)").all() as Row[]).map(
      (r) => r.name as string,
    );
    if (!reviewCols.includes("kind"))
      this.db.exec("ALTER TABLE reviews ADD COLUMN kind TEXT NOT NULL DEFAULT 'flag'");
    // Added 2026-10-06, the same way. The feed (feed.ts) reads a decision's verdicts by situation, up
    // to 400 times per call, and the spend sums read verdicts by time; neither had an index, so each
    // lookup scanned the whole table (live store, 166,865 rows: 20.4 ms a lookup, ~7 s a feed, two
    // feeds per Tinker page load, on the gateway's one event loop). With v_sit the 400 lookups took
    // 2.6 ms on a copy of the live columns. Built once, on the first open after the upgrade.
    this.db.exec("CREATE INDEX IF NOT EXISTS v_sit ON verdicts(situation_id, ts)");
    this.db.exec("CREATE INDEX IF NOT EXISTS v_ts ON verdicts(ts)");
    // FORK 2026-12-05: the model that answered in Jev's place (stand-in.ts), NULL on Jev's own rows. Added in place like
    // `reviews.kind`; adding a column with no default rewrites nothing.
    for (const table of ["verdicts", "decisions"]) {
      const cols = (this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map(
        (r) => r.name as string,
      );
      if (!cols.includes("stand_in")) this.db.exec(`ALTER TABLE ${table} ADD COLUMN stand_in TEXT`);
    }
    // FORK 2026-10-29: the stop seam's turn queries (flaggedDecisionsForTurn, unjudgedPassesForTurn, turnStartTs)
    // run on the gateway's main thread before the hook gets its answer, and they were full-history scans: no index
    // led with situations.turn_id and decisions had none on situation_id, so each walked every stored decision
    // through d_ts (live store, 273k decisions: 1.5-2.2 s warm per stop, a third of stop hooks at the 5 s fail-open).
    // With these two they are seeks returning the same rows in the same order, under 1 ms each on a copy of the live
    // key columns; s_turn carries ts so turnStartTs reads MIN(ts) from the index alone. The first open of a large
    // existing store builds both once, on this thread (0.65 s on that copy; the live file is unmeasured). d_sit
    // would also re-plan decisionsSinceForSession, so that query pins its old plan (see there).
    this.db.exec("CREATE INDEX IF NOT EXISTS s_turn ON situations(turn_id, ts)");
    this.db.exec("CREATE INDEX IF NOT EXISTS d_sit ON decisions(situation_id)");
    // FORK 2026-12-24: listInterventions by time ran three times a feed as a scan and a sort of the whole table
    // (25,158 rows on the live store: 16-1,080 ms each). With i_ts it reads the window in the same order. The table is
    // small, so the first open builds it in moments.
    this.db.exec("CREATE INDEX IF NOT EXISTS i_ts ON interventions(ts)");
    // FORK 2026-12-24 (bridge-land-1224): interventionsOf reads the feed's cards by decision id (lane b23-amygdala-wa-r2,
    // 967e3755d81). Without i_decision that read walked the whole table through i_ts every feed (live store, 25,709
    // rows: 22 ms warm, 120 ms cold, where the newest-5000 read it replaced took 3 ms). Built in moments on first open.
    this.db.exec("CREATE INDEX IF NOT EXISTS i_decision ON interventions(decision_id)");
    // FORK 2026-12-24 (stall repairs): the prompt decisions by time, with their situation ids, for OWNER_ORDERS_SQL and
    // OWNER_CHAT_ORDERS_SQL (see there). Partial, so it holds about one decision in twenty and no query that does not
    // name seam 'prompt' can pick it. Built once on the first open of an existing store, on this thread: 0.7 s for a
    // three-day copy of the live store (174,163 decisions); the live table (1,047,090 decisions, 232 MiB) is unmeasured.
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS d_prompt_ts ON decisions(ts, situation_id) WHERE seam = 'prompt'",
    );
    // FORK 2026-12-24 (round 2): one tab's newest decisions (newestForSession) start from the tab's situations. Through
    // s_sess (session, turn_id) and d_sit (situation_id) that read opened every situation row of the tab for its id and
    // every decision row for its time: the mega-chat tabs (9k-27k situations) cost 9.2 s of a 66 s CPU profile of the
    // gateway (7255ef9). With these two it reads both from the indexes and opens only the decisions it returns.
    // Built once, on the first open after the upgrade, on this thread. On the live file (1.08 M situations of about
    // 8 KB each) the scans these builds read took 89.6 s wall and 11.7 s CPU (situations) and 47.3 s and 3.6 s
    // (decisions), read-only at nice 19 with idle I/O on the loaded Pi; on a copy holding the same keys the two builds
    // took about 12 s. Creating them with the gateway stopped keeps that wait off its event loop.
    this.db.exec("CREATE INDEX IF NOT EXISTS s_sess_id ON situations(session, id)");
    this.db.exec("CREATE INDEX IF NOT EXISTS d_sit_ts ON decisions(situation_id, ts)");
    // FORK 2026-12-25: the closed days' verdict sums and the watermark they hold for, kept in the file they describe
    // (closedDaysSpend). Small and new, so creating them costs nothing on an existing store.
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS closed_day_spend(day_start INTEGER NOT NULL, day_end INTEGER NOT NULL, usd REAL NOT NULL, tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, calls INTEGER NOT NULL, skipped INTEGER NOT NULL, PRIMARY KEY(day_start, day_end))",
    );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS closed_day_spend_mark(id INTEGER PRIMARY KEY CHECK (id = 1), watermark INTEGER NOT NULL)",
    );
    // FORK 2026-10-29: last, so the file exists for realpath and a failed open joins no cache (closedDaySpendFor).
    this.closedDays = closedDaySpendFor(path);
  }

  saveReview(r: ReviewRow): void {
    this.db
      .prepare(
        "INSERT INTO reviews(decision_id, session, turn_id, ts, status, model, verdict, body_json, error, kind) VALUES (?,?,?,?,?,?,?,?,?,?) " +
          "ON CONFLICT(decision_id) DO UPDATE SET ts = excluded.ts, status = excluded.status, model = excluded.model, verdict = excluded.verdict, body_json = excluded.body_json, error = excluded.error, kind = excluded.kind",
      )
      .run(
        r.decisionId,
        r.sessionKey,
        r.turnId,
        r.ts,
        r.status,
        r.model ?? null,
        r.review?.verdict ?? null,
        r.review ? json(r.review) : null,
        r.error ?? null,
        r.kind ?? "flag",
      );
  }

  hasReview(decisionId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM reviews WHERE decision_id = ? AND status = 'done'")
      .get(decisionId);
  }

  /** Reviews since `since` (newest first), for the report. */
  reviewsSince(since: number, limit = 200): ReviewRow[] {
    return (
      this.db
        .prepare("SELECT * FROM reviews WHERE ts >= ? ORDER BY ts DESC LIMIT ?")
        .all(since, limit) as Row[]
    ).map((r) => ({
      decisionId: r.decision_id as string,
      sessionKey: r.session as string,
      turnId: r.turn_id as string,
      ts: r.ts as number,
      status: r.status as ReviewRow["status"],
      kind: r.kind === "pass" ? ("pass" as const) : ("flag" as const),
      ...(r.model ? { model: r.model as string } : {}),
      ...(r.body_json ? { review: parse<Review | PassReview>(r.body_json) } : {}),
      ...(r.error ? { error: r.error as string } : {}),
    }));
  }

  /** The decisions of one turn that changed (or would have changed) something, oldest first. */
  flaggedDecisionsForTurn(turnId: string): DecisionRow[] {
    return (
      this.db
        .prepare(
          "SELECT d.* FROM decisions d JOIN situations s ON s.id = d.situation_id WHERE s.turn_id = ? AND d.kind != 'proceed' ORDER BY d.ts, d.rowid",
        )
        .all(turnId) as Row[]
    ).map((r) => this.decisionFromRow(r));
  }

  /**
   * The checks Jev let pass in one turn that no done review covers yet (2026-10-15): the `proceed` decisions of its
   * pre-tool seam (one per tool call) where Jev was asked (not the fallback family: not consulted, unavailable,
   * dormant). Oldest first, at most `limit`. The "not yet judged" test sits in the query so the limit never hides an
   * unjudged pass behind judged ones.
   */
  unjudgedPassesForTurn(turnId: string, limit = 30): DecisionRow[] {
    return (
      this.db
        .prepare(
          "SELECT d.* FROM decisions d JOIN situations s ON s.id = d.situation_id WHERE s.turn_id = ? AND d.seam = 'pre-tool' AND d.kind = 'proceed' AND d.family != 'fallback' " +
            "AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.decision_id = d.id AND r.status = 'done') ORDER BY d.ts, d.rowid LIMIT ?",
        )
        .all(turnId, limit) as Row[]
    ).map((r) => this.decisionFromRow(r));
  }

  /**
   * The done reviews since `since`, with the decision each judged (2026-10-25, for the retune): flags and passes alike,
   * oldest first. `confidence` is the reviewer's own, read from the review body.
   */
  reviewEvidence(since: number): {
    decisionId: string;
    situationId: string;
    reasonCode: string;
    kind: "flag" | "pass";
    verdict: string;
    confidence: "low" | "medium" | "high";
  }[] {
    return (
      this.db
        .prepare(
          `SELECT r.decision_id AS decisionId, d.situation_id AS situationId, d.reason_code AS reasonCode,
                  r.kind AS kind, r.verdict AS verdict, r.body_json AS body
           FROM reviews r JOIN decisions d ON d.id = r.decision_id
           WHERE r.status = 'done' AND r.ts >= ? AND d.stand_in IS NULL ORDER BY r.ts, r.rowid`,
        )
        .all(since) as Row[]
    ).map((r) => {
      let confidence: "low" | "medium" | "high" = "medium";
      try {
        const c = (JSON.parse(String(r.body)) as { confidence?: unknown }).confidence;
        if (c === "low" || c === "high") confidence = c;
      } catch {
        /* a body that does not parse reads as medium */
      }
      return {
        decisionId: r.decisionId as string,
        situationId: r.situationId as string,
        reasonCode: r.reasonCode as string,
        kind: r.kind === "pass" ? "pass" : "flag",
        verdict: r.verdict as string,
        confidence,
      };
    });
  }

  /** When a turn began: its earliest situation (the prompt seam fires before the first step). Null for an unknown turn. */
  turnStartTs(turnId: string): number | null {
    const r = this.db
      .prepare("SELECT MIN(ts) AS ts FROM situations WHERE turn_id = ?")
      .get(turnId) as Row | undefined;
    return typeof r?.ts === "number" ? r.ts : null;
  }

  /** The owner's last typed orders in a session, oldest first: see OWNER_ORDERS_SQL. */
  ownerOrders(sessionKey: string, before: number): string[] {
    const rows = this.db
      .prepare(OWNER_ORDERS_SQL)
      .all(before - 86_400_000, before, sessionKey) as Row[];
    return rows.map((r) => String(r.request)).reverse();
  }

  /** The owner's last four typed orders in his own chats, oldest first: see OWNER_CHAT_ORDERS_SQL. */
  ownerChatOrders(before: number, ownChat: (sessionKey: string) => boolean): string[] {
    const rows = this.db.prepare(OWNER_CHAT_ORDERS_SQL).all(before - 86_400_000, before) as Row[];
    return rows
      .filter((r) => ownChat(String(r.session)))
      .slice(0, 4)
      .map((r) => String(r.request))
      .reverse();
  }

  /**
   * What the reviews say, per rule: how many flags each family/response/rule raised since `since`, how Grok judged
   * them, and how the owner voted on them. The evidence for tightening a question or dropping an injection.
   */
  /** Per rule (family, kind, full reason code), the flag reviews by one judge since `since` (earned.ts, 2026-10-15). */
  earnedStats(
    since: number,
    judgePrefix: string,
  ): {
    family: string;
    kind: string;
    reasonCode: string;
    n: number;
    useful: number;
    harmful: number;
  }[] {
    return (
      this.db
        .prepare(
          `SELECT d.family AS family, d.kind AS kind, d.reason_code AS reasonCode, COUNT(*) AS n,
                  SUM(r.verdict = 'useful') AS useful, SUM(r.verdict = 'harmful') AS harmful
           FROM reviews r JOIN decisions d ON d.id = r.decision_id
           WHERE r.status = 'done' AND r.kind = 'flag' AND r.ts >= ? AND substr(r.model, 1, ?) = ?
           GROUP BY d.family, d.kind, d.reason_code`,
        )
        .all(since, judgePrefix.length, judgePrefix) as Row[]
    ).map((r) => ({
      family: r.family as string,
      kind: r.kind as string,
      reasonCode: r.reasonCode as string,
      n: r.n as number,
      useful: (r.useful as number) ?? 0,
      harmful: (r.harmful as number) ?? 0,
    }));
  }

  reviewReport(since: number): ReviewReportRow[] {
    return (
      this.db
        .prepare(
          `SELECT d.family AS family, d.kind AS kind,
                  CASE WHEN instr(d.reason_code, '[') > 0 THEN substr(d.reason_code, 1, instr(d.reason_code, '[') - 1) ELSE d.reason_code END AS rule,
                  COUNT(*) AS n,
                  SUM(r.verdict = 'useful') AS useful, SUM(r.verdict = 'harmless') AS harmless,
                  SUM(r.verdict = 'noise') AS noise, SUM(r.verdict = 'harmful') AS harmful,
                  SUM(r.kind = 'pass') AS passes, SUM(r.verdict = 'fine') AS fine, SUM(r.verdict = 'missed') AS missed,
                  SUM(EXISTS(SELECT 1 FROM labels l WHERE l.target_id = d.id AND l.kind = 'useful' AND l.value = 1)) AS up,
                  SUM(EXISTS(SELECT 1 FROM labels l WHERE l.target_id = d.id AND l.kind = 'useful' AND l.value = -1)) AS down
           FROM reviews r JOIN decisions d ON d.id = r.decision_id
           WHERE r.status = 'done' AND r.ts >= ?
           GROUP BY d.family, d.kind, rule ORDER BY n DESC`,
        )
        .all(since) as Row[]
    ).map((r) => ({
      family: r.family as string,
      kind: r.kind as string,
      rule: r.rule as string,
      n: r.n as number,
      useful: (r.useful as number) ?? 0,
      harmless: (r.harmless as number) ?? 0,
      noise: (r.noise as number) ?? 0,
      harmful: (r.harmful as number) ?? 0,
      ownerUp: (r.up as number) ?? 0,
      ownerDown: (r.down as number) ?? 0,
      // Pass reviews (2026-10-15) count as fine / missed; a rule with none keeps the flag-only shape.
      ...((r.passes as number) > 0
        ? { fine: (r.fine as number) ?? 0, missed: (r.missed as number) ?? 0 }
        : {}),
    }));
  }

  /** Insert or replace an explanation's state; a vote already given is kept. */
  saveExplanation(e: ExplanationEvent): void {
    this.db
      .prepare(
        "INSERT INTO explanations(decision_id, session, turn_id, ts, status, model, body_json, error) VALUES (?,?,?,?,?,?,?,?) " +
          "ON CONFLICT(decision_id) DO UPDATE SET status = excluded.status, model = excluded.model, body_json = excluded.body_json, error = excluded.error",
      )
      .run(
        e.decisionId,
        e.sessionKey,
        e.turnId,
        e.ts,
        e.status,
        e.model ?? null,
        e.explanation ? json(e.explanation) : null,
        e.error ?? null,
      );
  }

  private explanationRow(r: Row, staleBefore?: number): ExplanationRow {
    const stale =
      r.status === "pending" && staleBefore !== undefined && (r.ts as number) < staleBefore;
    return {
      decisionId: r.decision_id as string,
      sessionKey: r.session as string,
      turnId: r.turn_id as string,
      ts: r.ts as number,
      status: stale ? "failed" : (r.status as ExplanationEvent["status"]),
      ...(r.model ? { model: r.model as string } : {}),
      ...(r.body_json ? { explanation: parse<Explanation>(r.body_json) } : {}),
      ...(stale
        ? { error: "never finished (the gateway restarted?)" }
        : r.error
          ? { error: r.error as string }
          : {}),
      ...(r.vote === 1 || r.vote === -1 ? { vote: r.vote as 1 | -1 } : {}),
      // Empty when the vote came before any suggestion: there was nothing to agree with yet.
      ...(typeof r.agreed === "number" ? { agreed: r.agreed === 1 } : {}),
    };
  }

  getExplanation(decisionId: string): ExplanationRow | undefined {
    const r = this.db
      .prepare("SELECT * FROM explanations WHERE decision_id = ?")
      .get(decisionId) as Row | undefined;
    return r ? this.explanationRow(r) : undefined;
  }

  /** Explanations since `since`; a row still pending before `staleBefore` reads as failed. */
  explanationsSince(
    since: number,
    o: { sessionKey?: string; staleBefore?: number } = {},
  ): ExplanationRow[] {
    const rows = (
      o.sessionKey
        ? this.db
            .prepare("SELECT * FROM explanations WHERE ts >= ? AND session = ? ORDER BY ts")
            .all(since, o.sessionKey)
        : this.db.prepare("SELECT * FROM explanations WHERE ts >= ? ORDER BY ts").all(since)
    ) as Row[];
    return rows.map((r) => this.explanationRow(r, o.staleBefore));
  }

  /** The owner voted on an explained decision: keep the vote and whether it matched the suggestion. */
  noteExplanationVote(decisionId: string, vote: 1 | -1, ts: number): ExplanationRow | undefined {
    const e = this.getExplanation(decisionId);
    if (!e) return undefined;
    const agreed = e.explanation ? e.explanation.suggest === vote : null;
    this.db
      .prepare("UPDATE explanations SET vote = ?, agreed = ?, vote_ts = ? WHERE decision_id = ?")
      .run(vote, agreed === null ? null : agreed ? 1 : 0, ts, decisionId);
    return this.getExplanation(decisionId);
  }

  /** How many times `key` was seen before this call, then counts this sighting. */
  seenBefore(key: string, ts: number): number {
    const r = this.db.prepare("SELECT n FROM seen_counts WHERE key = ?").get(key) as
      | { n: number }
      | undefined;
    this.db
      .prepare(
        "INSERT INTO seen_counts(key, n, last_ts) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET n = n + 1, last_ts = excluded.last_ts",
      )
      .run(key, ts);
    return r?.n ?? 0;
  }

  close(): void {
    this.db.close();
  }

  /** PRAGMA user_version of the open database. */
  schemaVersion(): number {
    return this.db.pragma("user_version", { simple: true }) as number;
  }

  // ---- record ----------------------------------------------------------------

  saveSituation(s: Situation, redacted: unknown | null = null): void {
    const record = json(s);
    this.db
      .prepare(
        `INSERT INTO situations(id, ts, session, turn_id, seam, tool, effect_class, origin_kind, hash, record_json, redacted_json)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        s.id,
        s.ts,
        s.sessionKey,
        s.turnId,
        s.seam,
        s.tool.value,
        s.effectClass.value,
        s.originKind,
        createHash("sha256").update(record).digest("hex"),
        record,
        redacted === null || redacted === undefined ? null : json(redacted),
      );
  }

  saveVerdicts(vs: Verdict[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO verdicts(id, situation_id, question_id, question_version, type, answer_json, prob, confidence, cache_hit,
         latency_ms, tokens_in, tokens_out, cost_usd, skipped, ts, stand_in) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    // FORK 2026-10-29: a verdict stamped inside a cached closed day changes that day's sum. A replay stamps its
    // verdicts with the exchange's own time, and a judge call can straddle midnight; a live verdict lands after `until`.
    // FORK 2026-12-25: only the days those verdicts fall in, and in the same transaction as the insert, so a failed
    // forget of the file's day takes the verdicts back with it.
    const until = this.closedDays.until;
    const behind = vs.filter((v) => v.ts < until).map((v) => v.ts);
    this.db.transaction(() => {
      for (const v of vs) {
        stmt.run(
          v.id,
          v.situationId,
          v.questionId,
          v.questionVersion,
          v.type,
          // probs has no column of its own; it rides along with the answer.
          json({ answer: v.answer, probs: v.probs }),
          v.prob,
          v.confidence,
          v.cacheHit ? 1 : 0,
          v.latencyMs,
          v.tokensIn,
          v.tokensOut,
          v.costUsd,
          v.skipped ?? null,
          v.ts,
          v.standIn ?? null,
        );
      }
      this.forgetDaysAt(behind);
    })();
  }

  saveDecision(d: Decision, meta: { id: string; seam: Seam; ts: number }): void {
    this.db
      .prepare(
        `INSERT INTO decisions(id, situation_id, seam, family, kind, reason_code, verdict_ids, mode, enforced, degraded, response_json, ts, stand_in)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        meta.id,
        d.situationId,
        meta.seam,
        d.family,
        d.response.kind,
        d.reasonCode,
        json(d.verdictIds),
        d.mode,
        d.enforced ? 1 : 0,
        d.degraded ? 1 : 0,
        json(d.response),
        meta.ts,
        d.standIn ?? null,
      );
  }

  private decisionFromRow(r: Row): DecisionRow {
    return {
      id: r.id as string,
      seam: r.seam as Seam,
      ts: r.ts as number,
      situationId: r.situation_id as string,
      response: parse(r.response_json),
      family: r.family as Decision["family"],
      reasonCode: r.reason_code as string,
      verdictIds: parse(r.verdict_ids),
      mode: r.mode as Decision["mode"],
      enforced: r.enforced === 1,
      degraded: r.degraded === 1,
      ...(typeof r.stand_in === "string" ? { standIn: r.stand_in } : {}),
    };
  }

  getDecision(id: string): DecisionRow | undefined {
    const r = this.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Row | undefined;
    return r ? this.decisionFromRow(r) : undefined;
  }

  openIntervention(i: Intervention): void {
    this.db
      .prepare(
        "INSERT INTO interventions(id, decision_id, kind, state, ts, closed_ts) VALUES (?,?,?,?,?,?)",
      )
      .run(i.id, i.decisionId, i.kind, i.state, i.ts, i.closedTs ?? null);
  }

  /** `_releasedBy` is accepted for the caller's convenience; the interventions table has no column for it (holds carry it). */
  closeIntervention(
    id: string,
    state: Intervention["state"],
    ts: number,
    _releasedBy?: string,
  ): void {
    this.db
      .prepare("UPDATE interventions SET state = ?, closed_ts = ? WHERE id = ?")
      .run(state, ts, id);
  }

  listInterventions(
    o: { sinceTs?: number; state?: Intervention["state"]; limit?: number } = {},
  ): Intervention[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (o.sinceTs !== undefined) {
      where.push("ts >= ?");
      args.push(o.sinceTs);
    }
    if (o.state !== undefined) {
      where.push("state = ?");
      args.push(o.state);
    }
    let sql = "SELECT * FROM interventions";
    if (where.length) sql += ` WHERE ${where.join(" AND ")}`;
    sql += " ORDER BY ts DESC, rowid DESC";
    if (o.limit !== undefined) {
      sql += " LIMIT ?";
      args.push(o.limit);
    }
    return (this.db.prepare(sql).all(...args) as Row[]).map((r) => this.interventionRow(r));
  }

  /** The interventions of these decisions, newest first. */
  interventionsOf(decisionIds: readonly string[]): Intervention[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM interventions WHERE decision_id IN (SELECT value FROM json_each(?)) ORDER BY ts DESC, rowid DESC",
      )
      .all(JSON.stringify(decisionIds)) as Row[];
    return rows.map((r) => this.interventionRow(r));
  }

  private interventionRow(r: Row): Intervention {
    const i: Intervention = {
      id: r.id as string,
      decisionId: r.decision_id as string,
      kind: r.kind as Intervention["kind"],
      state: r.state as Intervention["state"],
      ts: r.ts as number,
    };
    if (r.closed_ts !== null) i.closedTs = r.closed_ts as number;
    return i;
  }

  // ---- holds -----------------------------------------------------------------

  saveHold(h: {
    id: string;
    decisionId: string;
    stepSig: string;
    goalFp: string;
    needs: string[];
    ts: number;
  }): void {
    this.db
      .prepare(
        "INSERT INTO holds(id, decision_id, step_sig, goal_fp, needs_json, state, released_by, ts) VALUES (?,?,?,?,?,'open',NULL,?)",
      )
      .run(h.id, h.decisionId, h.stepSig, h.goalFp, json(h.needs), h.ts);
  }

  getOpenHold(stepSig: string): HoldRecord | undefined {
    const r = this.db
      .prepare(
        "SELECT * FROM holds WHERE step_sig = ? AND state = 'open' ORDER BY ts DESC, rowid DESC LIMIT 1",
      )
      .get(stepSig) as Row | undefined;
    if (!r) return undefined;
    return {
      id: r.id as string,
      decisionId: r.decision_id as string,
      stepSig: r.step_sig as string,
      goalFp: r.goal_fp as string,
      needs: parse(r.needs_json),
      state: r.state as string,
    };
  }

  updateHold(id: string, patch: { state?: string; releasedBy?: string }): void {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.state !== undefined) {
      sets.push("state = ?");
      args.push(patch.state);
    }
    if (patch.releasedBy !== undefined) {
      sets.push("released_by = ?");
      args.push(patch.releasedBy);
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE holds SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
  }

  // ---- labels, precedents, contexts -----------------------------------------

  addLabel(l: Label): void {
    this.db
      .prepare(
        "INSERT INTO labels(id, target_id, target_kind, kind, value, source, weight, ts) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(l.id, l.targetId, l.targetKind, l.kind, l.value, l.source, l.weight, l.ts);
  }

  labelsFor(targetId: string): Label[] {
    return (
      this.db
        .prepare("SELECT * FROM labels WHERE target_id = ? ORDER BY ts, rowid")
        .all(targetId) as Row[]
    ).map((r) => ({
      id: r.id as string,
      targetId: r.target_id as string,
      targetKind: r.target_kind as Label["targetKind"],
      kind: r.kind as Label["kind"],
      value: r.value as Label["value"],
      source: r.source as Label["source"],
      weight: r.weight as Label["weight"],
      ts: r.ts as number,
    }));
  }

  addPrecedent(p: Precedent): void {
    this.db
      .prepare(
        "INSERT INTO precedents(id, feature_key, tokens_json, incident_ref, label, ts, hits) VALUES (?,?,?,?,?,?,?)",
      )
      .run(p.id, p.featureKey, json(p.tokens), p.incidentRef, p.label, p.ts, p.hits);
  }

  bumpPrecedent(id: string): void {
    this.db.prepare("UPDATE precedents SET hits = hits + 1 WHERE id = ?").run(id);
  }

  allPrecedents(): Precedent[] {
    return (this.db.prepare("SELECT * FROM precedents ORDER BY ts, rowid").all() as Row[]).map(
      (r) => ({
        id: r.id as string,
        featureKey: r.feature_key as string,
        tokens: parse(r.tokens_json),
        incidentRef: r.incident_ref as string,
        label: r.label as Precedent["label"],
        ts: r.ts as number,
        hits: r.hits as number,
      }),
    );
  }

  bumpContext(
    contextKey: string,
    questionId: string,
    d: { alarms?: number; falseAlarms?: number; confirms?: number },
    ts: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO context_counts(context_key, question_id, alarms, false_alarms, confirms, last_ts) VALUES (?,?,?,?,?,?)
         ON CONFLICT(context_key, question_id) DO UPDATE SET
           alarms = alarms + excluded.alarms,
           false_alarms = false_alarms + excluded.false_alarms,
           confirms = confirms + excluded.confirms,
           last_ts = excluded.last_ts`,
      )
      .run(contextKey, questionId, d.alarms ?? 0, d.falseAlarms ?? 0, d.confirms ?? 0, ts);
  }

  getContext(contextKey: string, questionId: string): ContextCount | undefined {
    const r = this.db
      .prepare("SELECT * FROM context_counts WHERE context_key = ? AND question_id = ?")
      .get(contextKey, questionId) as Row | undefined;
    if (!r) return undefined;
    return {
      contextKey: r.context_key as string,
      questionId: r.question_id as string,
      alarms: r.alarms as number,
      falseAlarms: r.false_alarms as number,
      confirms: r.confirms as number,
      lastTs: r.last_ts as number,
    };
  }

  /** Context counts, optionally for one question and/or touched since a time (learning reads these nightly). */
  listContextCounts(o: { questionId?: string; sinceTs?: number } = {}): ContextCount[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (o.questionId !== undefined) {
      where.push("question_id = ?");
      args.push(o.questionId);
    }
    if (o.sinceTs !== undefined) {
      where.push("last_ts >= ?");
      args.push(o.sinceTs);
    }
    const sql = `SELECT * FROM context_counts${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY question_id, context_key`;
    return (this.db.prepare(sql).all(...args) as Row[]).map((r) => ({
      contextKey: r.context_key as string,
      questionId: r.question_id as string,
      alarms: r.alarms as number,
      falseAlarms: r.false_alarms as number,
      confirms: r.confirms as number,
      lastTs: r.last_ts as number,
    }));
  }

  /** Labels, optionally filtered by kind and/or time, oldest first. */
  listLabels(o: { kind?: Label["kind"]; sinceTs?: number; limit?: number } = {}): Label[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (o.kind !== undefined) {
      where.push("kind = ?");
      args.push(o.kind);
    }
    if (o.sinceTs !== undefined) {
      where.push("ts >= ?");
      args.push(o.sinceTs);
    }
    const sql = `SELECT * FROM labels${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ts, rowid LIMIT ?`;
    return (this.db.prepare(sql).all(...args, o.limit ?? 5000) as Row[]).map((r) => ({
      id: r.id as string,
      targetId: r.target_id as string,
      targetKind: r.target_kind as Label["targetKind"],
      kind: r.kind as Label["kind"],
      value: r.value as Label["value"],
      source: r.source as Label["source"],
      weight: r.weight as Label["weight"],
      ts: r.ts as number,
    }));
  }

  // ---- questions and changes -------------------------------------------------

  /** Runs the writes in `fn` together: all of them are kept, or none. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /** Immutable: the (id, version) primary key makes a second insert throw. */
  saveQuestionVersion(q: Question, createdBy: string, ts: number): void {
    this.db
      .prepare(
        `INSERT INTO question_versions(id, version, family, body_json, origin, parent, created_by, ts, retired_ts)
         VALUES (?,?,?,?,?,?,?,?,NULL)`,
      )
      .run(q.id, q.version, q.family, json(q), q.origin, q.parent ?? null, createdBy, ts);
  }

  getQuestionVersion(id: string, version: number): Question | undefined {
    const r = this.db
      .prepare("SELECT body_json FROM question_versions WHERE id = ? AND version = ?")
      .get(id, version) as Row | undefined;
    return r ? parse<Question>(r.body_json) : undefined;
  }

  activeVersion(id: string): number | undefined {
    const r = this.db.prepare("SELECT version FROM question_active WHERE id = ?").get(id) as
      | Row
      | undefined;
    return r ? (r.version as number) : undefined;
  }

  setActive(id: string, version: number, changeId: string | null, ts: number): void {
    this.db
      .prepare(
        `INSERT INTO question_active(id, version, since, change_id) VALUES (?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET version = excluded.version, since = excluded.since, change_id = excluded.change_id`,
      )
      .run(id, version, ts, changeId);
  }

  saveContextOverride(o: {
    questionId: string;
    contextKey: string;
    cutoff: Cutoff;
    changeId: string;
  }): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO context_overrides(question_id, context_key, cutoff_json, change_id) VALUES (?,?,?,?)",
      )
      .run(o.questionId, o.contextKey, json(o.cutoff), o.changeId);
  }

  getContextOverride(questionId: string, contextKey: string): Cutoff | undefined {
    const r = this.db
      .prepare(
        "SELECT cutoff_json FROM context_overrides WHERE question_id = ? AND context_key = ?",
      )
      .get(questionId, contextKey) as Row | undefined;
    return r ? parse<Cutoff>(r.cutoff_json) : undefined;
  }

  removeContextOverride(questionId: string, contextKey: string): void {
    this.db
      .prepare("DELETE FROM context_overrides WHERE question_id = ? AND context_key = ?")
      .run(questionId, contextKey);
  }

  saveChange(c: Change, blockedUntil: number | null = null): void {
    this.db
      .prepare(
        `INSERT INTO changes(id, ts, question_id, from_version, to_version, kind, exceptional, status, replay_json, proposed_by, blocked_until)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        c.id,
        c.ts,
        c.questionId,
        c.fromVersion,
        c.toVersion,
        c.kind,
        c.exceptional ? 1 : 0,
        c.status,
        json(c.replay),
        c.proposedBy,
        blockedUntil,
      );
  }

  private changeFromRow(r: Row): Change & { blockedUntil: number | null } {
    return {
      id: r.id as string,
      ts: r.ts as number,
      questionId: r.question_id as string,
      fromVersion: r.from_version as number,
      toVersion: r.to_version as number | null,
      kind: r.kind as Change["kind"],
      exceptional: r.exceptional === 1,
      status: r.status as Change["status"],
      replay: parse(r.replay_json),
      proposedBy: r.proposed_by as Change["proposedBy"],
      blockedUntil: r.blocked_until as number | null,
    };
  }

  getChange(id: string): (Change & { blockedUntil: number | null }) | undefined {
    const r = this.db.prepare("SELECT * FROM changes WHERE id = ?").get(id) as Row | undefined;
    return r ? this.changeFromRow(r) : undefined;
  }

  /** `blockedUntil` undefined leaves the column as it was; null clears it. */
  updateChangeStatus(id: string, status: Change["status"], blockedUntil?: number | null): void {
    if (blockedUntil === undefined) {
      this.db.prepare("UPDATE changes SET status = ? WHERE id = ?").run(status, id);
    } else {
      this.db
        .prepare("UPDATE changes SET status = ?, blocked_until = ? WHERE id = ?")
        .run(status, blockedUntil, id);
    }
  }

  /** Newest first. */
  listChanges(
    o: { status?: Change["status"]; sinceTs?: number; questionId?: string } = {},
  ): Change[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (o.status !== undefined) {
      where.push("status = ?");
      args.push(o.status);
    }
    if (o.sinceTs !== undefined) {
      where.push("ts >= ?");
      args.push(o.sinceTs);
    }
    if (o.questionId !== undefined) {
      where.push("question_id = ?");
      args.push(o.questionId);
    }
    let sql = "SELECT * FROM changes";
    if (where.length) sql += ` WHERE ${where.join(" AND ")}`;
    sql += " ORDER BY ts DESC, rowid DESC";
    return (this.db.prepare(sql).all(...args) as Row[]).map((r) => {
      const { blockedUntil: _b, ...change } = this.changeFromRow(r);
      return change;
    });
  }

  // ---- turn state ------------------------------------------------------------

  sendBackAttempts(session: string, turnId: string): number {
    const r = this.db
      .prepare("SELECT attempts FROM send_backs WHERE session = ? AND turn_id = ?")
      .get(session, turnId) as Row | undefined;
    return r ? (r.attempts as number) : 0;
  }

  bumpSendBack(session: string, turnId: string): number {
    this.db
      .prepare(
        `INSERT INTO send_backs(session, turn_id, attempts) VALUES (?,?,1)
         ON CONFLICT(session, turn_id) DO UPDATE SET attempts = attempts + 1`,
      )
      .run(session, turnId);
    return this.sendBackAttempts(session, turnId);
  }

  // ---- queries ---------------------------------------------------------------

  /**
   * Jev's verdicts. FORK 2026-12-05: a stand-in's answers (stand-in.ts) are left out unless `withStandIn`, so the
   * learning loop and the cut-offs only ever read Jev; the feed and the reviews ask for them, marked.
   */
  queryVerdicts(
    o: {
      questionId?: string;
      version?: number;
      sinceTs?: number;
      situationId?: string;
      withStandIn?: boolean;
    } = {},
  ): Verdict[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (!o.withStandIn) where.push("stand_in IS NULL");
    if (o.questionId !== undefined) {
      where.push("question_id = ?");
      args.push(o.questionId);
    }
    if (o.version !== undefined) {
      where.push("question_version = ?");
      args.push(o.version);
    }
    if (o.sinceTs !== undefined) {
      where.push("ts >= ?");
      args.push(o.sinceTs);
    }
    if (o.situationId !== undefined) {
      where.push("situation_id = ?");
      args.push(o.situationId);
    }
    let sql = "SELECT * FROM verdicts";
    if (where.length) sql += ` WHERE ${where.join(" AND ")}`;
    sql += " ORDER BY ts, rowid";
    return (this.db.prepare(sql).all(...args) as Row[]).map((r) => this.verdictFromRow(r));
  }

  /**
   * FORK 2026-12-24: the verdicts of each situation in `situationIds`, each list as
   * `queryVerdicts({ situationId, withStandIn })` returned it, in one statement. rebuildEvents ran that query once per
   * decision of the feed, 400 times a call (0.3-2.6 s on the live store).
   */
  verdictsForSituations(
    situationIds: readonly string[],
    o: { withStandIn?: boolean } = {},
  ): Map<string, Verdict[]> {
    const out = new Map<string, Verdict[]>();
    if (situationIds.length === 0) return out;
    const rows = this.db
      .prepare(
        `SELECT * FROM verdicts WHERE situation_id IN (SELECT value FROM json_each(?))${o.withStandIn ? "" : " AND stand_in IS NULL"} ORDER BY ts, rowid`,
      )
      .all(json(situationIds)) as Row[];
    for (const r of rows) {
      const v = this.verdictFromRow(r);
      const list = out.get(v.situationId);
      if (list) list.push(v);
      else out.set(v.situationId, [v]);
    }
    return out;
  }

  private verdictFromRow(r: Row): Verdict {
    const stored = parse<{ answer: Verdict["answer"]; probs?: Record<string, number> }>(
      r.answer_json,
    );
    const v: Verdict = {
      id: r.id as string,
      situationId: r.situation_id as string,
      questionId: r.question_id as string,
      questionVersion: r.question_version as number,
      type: r.type as Verdict["type"],
      answer: stored.answer,
      prob: r.prob as number,
      confidence: r.confidence as number,
      cacheHit: r.cache_hit === 1,
      latencyMs: r.latency_ms as number,
      tokensIn: r.tokens_in as number,
      tokensOut: r.tokens_out as number,
      costUsd: r.cost_usd as number,
      ts: r.ts as number,
    };
    if (stored.probs) v.probs = stored.probs;
    if (r.skipped !== null) v.skipped = r.skipped as NonNullable<Verdict["skipped"]>;
    if (typeof r.stand_in === "string") v.standIn = r.stand_in;
    return v;
  }

  /**
   * FORK 2026-11-28: per question, the verdicts with ts >= `sinceTs` that were not skipped. What
   * `queryVerdicts({ questionId, sinceTs }).filter((v) => !v.skipped).length` gave for each question, in one read
   * through v_ts: the per-question form walked every verdict a question ever had (v_q cannot range on ts without a
   * version) and parsed each row, about 1 s of the event loop per feed on the Pi.
   *
   * FORK 2026-12-21: the unary `+` keeps the read on v_ts. Without it the planner (no table statistics here) took v_q,
   * which hands it the groups in order, and walked every verdict ever stored: 13 s of a feed on the 10.8 GB live file.
   */
  verdictCountsByQuestionSince(sinceTs: number): Map<string, number> {
    const rows = this.db
      .prepare(
        "SELECT question_id AS q, COUNT(*) AS n FROM verdicts WHERE ts >= ? AND skipped IS NULL AND stand_in IS NULL GROUP BY +question_id",
      )
      .all(sinceTs) as Row[];
    return new Map(rows.map((r): [string, number] => [String(r.q), r.n as number]));
  }

  /**
   * Sums over verdicts with ts in [fromTs, toTs). `calls` = reached Jev (not skipped, not a cache hit, not a stand-in's
   * answer: those cost Jev nothing and carry no tokens or cost).
   */
  verdictSpend(fromTs: number, toTs: number): VerdictSpend {
    const r = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) AS usd,
                COALESCE(SUM(tokens_in), 0) AS tin,
                COALESCE(SUM(tokens_out), 0) AS tout,
                COALESCE(SUM(CASE WHEN skipped IS NULL AND cache_hit = 0 AND stand_in IS NULL THEN 1 ELSE 0 END), 0) AS calls,
                COALESCE(SUM(CASE WHEN skipped IS NOT NULL THEN 1 ELSE 0 END), 0) AS skipped
         FROM verdicts WHERE ts >= ? AND ts < ?`,
      )
      .get(fromTs, toTs) as Row;
    return {
      usd: r.usd as number,
      tokensIn: r.tin as number,
      tokensOut: r.tout as number,
      calls: r.calls as number,
      skipped: r.skipped as number,
    };
  }

  /**
   * FORK 2026-12-23: today's verdicts, read once for the three figures a feed shows of them (`VerdictDay`). Each of the
   * three was its own read of every verdict of the day, one table lookup per row through v_ts: 1.9 s, 1.9 s and 0.6 s
   * of the event loop per feed at 68k rows (live store, 2026-12-23). Grouped by question, and by where the row's time
   * falls: before `now`, later today (a replay's own time), or after today, which only `byQuestion` counts, as its
   * query has no upper bound. The unary `+` keeps the read on v_ts, as in `verdictCountsByQuestionSince`. Added per
   * question, the cost can differ from one SUM in a float's last digit.
   */
  verdictDay(dayStart: number, dayEnd: number, now: number): VerdictDay {
    const rows = this.db
      .prepare(
        `SELECT question_id AS q,
                CASE WHEN ts < ? THEN 0 WHEN ts < ? THEN 1 ELSE 2 END AS part,
                COALESCE(SUM(cost_usd), 0) AS usd,
                COALESCE(SUM(tokens_in), 0) AS tin,
                COALESCE(SUM(tokens_out), 0) AS tout,
                COALESCE(SUM(CASE WHEN skipped IS NULL AND cache_hit = 0 AND stand_in IS NULL THEN 1 ELSE 0 END), 0) AS calls,
                COALESCE(SUM(CASE WHEN skipped IS NOT NULL THEN 1 ELSE 0 END), 0) AS skipped,
                COALESCE(SUM(CASE WHEN skipped IS NULL AND stand_in IS NULL THEN 1 ELSE 0 END), 0) AS answered
         FROM verdicts WHERE ts >= ? GROUP BY +question_id, part`,
      )
      .all(now, dayEnd, dayStart) as Row[];
    const zero = (): VerdictSpend => ({ usd: 0, tokensIn: 0, tokensOut: 0, calls: 0, skipped: 0 });
    const day = zero();
    const soFar = zero();
    const byQuestion = new Map<string, number>();
    for (const r of rows) {
      for (const sum of r.part === 0 ? [day, soFar] : r.part === 1 ? [day] : []) {
        sum.usd += r.usd as number;
        sum.tokensIn += r.tin as number;
        sum.tokensOut += r.tout as number;
        sum.calls += r.calls as number;
        sum.skipped += r.skipped as number;
      }
      const answered = r.answered as number;
      if (answered > 0) {
        const q = String(r.q);
        byQuestion.set(q, (byQuestion.get(q) ?? 0) + answered);
      }
    }
    return { day, soFar, byQuestion };
  }

  /**
   * FORK 2026-10-29: the verdict sums of whole local days that are over, added up (the 30-day spend, spend.ts
   * `spendLast30Days`). Each day is summed once, by `verdictSpend` over its [start, end), and kept under its day key
   * until a write could change it: `saveVerdicts` with a verdict stamped inside a cached day, `deleteReplayTurn`
   * removing verdicts of a cached day, `pruneRecords`, or a verdict stamped in a cached day that any connection added
   * (`forgetIfWrittenBehind`). A day not asked for is dropped, so the cache holds one window. Pass only days that are
   * over: a day still running would keep the sum it had when it was asked.
   *
   * FORK 2026-12-25: the days are also kept in the file (`closed_day_spend`, with the watermark they hold for), and an
   * empty cache is filled from there first. Summing the 29 days again held the gateway's event loop 6.1 s and 11.2 s
   * on the Pi (2026-12-25 11:23 and 11:44; 3.9 s wall, 714 ms CPU on a copy of the 14 GB live file, cold): the cache
   * was empty after every gateway start and after every store open, and the plugin opens a store at each of its
   * three registrations, the third one after the first feed (11:24:04). A write behind the days now forgets only the
   * days it touched, where it forgot all of them.
   */
  closedDaysSpend(days: readonly { start: number; end: number }[]): VerdictSpend {
    this.loadClosedDays();
    this.forgetIfWrittenBehind();
    const c = this.closedDays;
    const kept = new Map<string, VerdictSpend>();
    const total: VerdictSpend = { usd: 0, tokensIn: 0, tokensOut: 0, calls: 0, skipped: 0 };
    let until = Number.NEGATIVE_INFINITY;
    let changed = days.length !== c.days.size;
    for (const d of days) {
      const key = `${d.start}-${d.end}`;
      let s = c.days.get(key);
      if (!s) {
        s = this.verdictSpend(d.start, d.end);
        changed = true;
      }
      kept.set(key, s);
      until = Math.max(until, d.end);
      total.usd += s.usd;
      total.tokensIn += s.tokensIn;
      total.tokensOut += s.tokensOut;
      total.calls += s.calls;
      total.skipped += s.skipped;
    }
    c.days = kept;
    c.until = until;
    // The watermark moves with every feed; writing it every 5,000 verdicts keeps the check after a reload short.
    if (changed || (c.watermark ?? 0) - (c.saved ?? 0) >= CLOSED_DAY_MARK_STEP) {
      this.saveClosedDays();
    }
    return total;
  }

  /**
   * FORK 2026-12-25: fill an empty closed-day cache from the file. The days there are right for every verdict up to
   * their watermark; `forgetIfWrittenBehind` then checks the verdicts added after it, as it does in a running process.
   */
  private loadClosedDays(): void {
    const c = this.closedDays;
    if (c.days.size > 0 || c.watermark !== null) return;
    const mark = this.db
      .prepare("SELECT watermark FROM closed_day_spend_mark WHERE id = 1")
      .get() as Row | undefined;
    if (!mark) return;
    // Rowids are reused below a mark only when the newest verdicts were deleted by something that did not lower it:
    // a build from before this one (its replay delete), or a VACUUM, which can renumber the implicit rowid. Then the
    // rows above the mark are not the rows added since, so the days are summed again.
    const max = (this.db.prepare("SELECT COALESCE(MAX(rowid), 0) AS r FROM verdicts").get() as Row)
      .r as number;
    if ((mark.watermark as number) > max) return;
    const rows = this.db
      .prepare(
        "SELECT day_start, day_end, usd, tokens_in, tokens_out, calls, skipped FROM closed_day_spend ORDER BY day_start",
      )
      .all() as Row[];
    for (const r of rows) {
      c.days.set(`${r.day_start as number}-${r.day_end as number}`, {
        usd: r.usd as number,
        tokensIn: r.tokens_in as number,
        tokensOut: r.tokens_out as number,
        calls: r.calls as number,
        skipped: r.skipped as number,
      });
      c.until = Math.max(c.until, r.day_end as number);
    }
    c.watermark = mark.watermark as number;
    c.saved = c.watermark;
  }

  /**
   * FORK 2026-12-25: write the cached days and their watermark to the file, always together, so the pair in the file
   * is one store's view at one moment even when two processes write it (a restart overlap). About 30 rows, at a day
   * change, after a backdated write, and every 5,000 verdicts. A failed write leaves the file's days with the
   * watermark they held for, so a later reload still checks from there; the cache in memory is unaffected.
   */
  private saveClosedDays(): void {
    const c = this.closedDays;
    if (c.watermark === null) return;
    const watermark = c.watermark;
    try {
      this.db.transaction(() => {
        this.db.prepare("DELETE FROM closed_day_spend").run();
        const ins = this.db.prepare(
          "INSERT INTO closed_day_spend(day_start, day_end, usd, tokens_in, tokens_out, calls, skipped) VALUES (?,?,?,?,?,?,?)",
        );
        for (const [key, v] of c.days) {
          const [start, end] = key.split("-").map(Number);
          ins.run(start, end, v.usd, v.tokensIn, v.tokensOut, v.calls, v.skipped);
        }
        this.db
          .prepare(
            "INSERT INTO closed_day_spend_mark(id, watermark) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET watermark = excluded.watermark",
          )
          .run(watermark);
      })();
      c.saved = watermark;
    } catch (err) {
      console.error("[amygdala] closed-day spend not saved to the store", err);
    }
  }

  /** FORK 2026-10-29: forget every cached closed-day sum; the next 30-day spend sums those days again. */
  private forgetClosedDays(): void {
    this.closedDays.days.clear();
    this.closedDays.until = Number.NEGATIVE_INFINITY;
    this.closedDays.watermark = null;
    this.closedDays.saved = null;
    // FORK 2026-12-25: and the file's copy, or the next reload would bring the days back.
    this.db.prepare("DELETE FROM closed_day_spend_mark").run();
    this.db.prepare("DELETE FROM closed_day_spend").run();
  }

  /**
   * FORK 2026-12-25: forget the cached days (and the file's copy of them) that hold any of `stamps`. The next 30-day
   * spend sums only those days again.
   */
  private forgetDaysAt(stamps: readonly number[]): void {
    if (stamps.length === 0) return;
    const c = this.closedDays;
    for (const key of [...c.days.keys()]) {
      const [start, end] = key.split("-").map(Number) as [number, number];
      if (stamps.some((t) => t >= start && t < end)) c.days.delete(key);
    }
    // By time in the file too: a store opened since the last feed holds no day in memory, but the file still does.
    const del = this.db.prepare(
      "DELETE FROM closed_day_spend WHERE day_start <= ? AND day_end > ?",
    );
    for (const t of new Set(stamps)) del.run(t, t);
  }

  /**
   * FORK 2026-12-24: forget the cached days when a verdict added since the last check, by any connection, is stamped
   * before the end of the latest cached day. Only such a row changes a closed day's sum: verdicts are only ever
   * inserted (`saveVerdicts`) and deleted (`deleteReplayTurn`), no statement updates one, and every delete and every
   * backdated insert through a store of this process drops the days on its own write path. Rowids only grow while no
   * row is deleted, so the rows added since the watermark are the rows above it. Live verdicts land after every closed
   * day: the days stay and the watermark moves past them, so each check reads only what was added since the last.
   * Until 2026-12-24 the days were dropped when every store's PRAGMA data_version had moved, which a commit by each of
   * two sibling stores also does; the gateway holds three stores on the file (three registrations), all writing
   * between feeds, so after each 60 s memo the feed summed the 29 whole days again: 8.1 s of a 66 s CPU profile of the
   * gateway (7255ef9, live store). Not seen here: a verdict deleted by a connection that is none of this process's
   * stores. No script deletes verdicts (they open the file read-only); a replay runs in the gateway.
   * FORK 2026-12-25: only the days such rows fall in are forgotten. The days now outlive the process (in the file),
   * so the rule above holds over the file's whole life: a build from before 2026-12-25 that deletes a replay leaves
   * the file's day and mark as they were. `loadClosedDays` catches it when the mark sits above MAX(rowid); after
   * running such a build on the live file, run `DELETE FROM closed_day_spend_mark` on it to have the days summed again.
   */
  private forgetIfWrittenBehind(): void {
    const c = this.closedDays;
    if (c.watermark !== null) {
      const r = this.db
        .prepare("SELECT MIN(ts) AS t, MAX(rowid) AS r FROM verdicts WHERE rowid > ?")
        .get(c.watermark) as Row;
      if (r.t !== null && (r.t as number) < c.until) {
        this.forgetDaysAt(
          this.db
            .prepare("SELECT DISTINCT ts FROM verdicts WHERE rowid > ? AND rowid <= ? AND ts < ?")
            .pluck()
            .all(c.watermark, r.r, c.until) as number[],
        );
      }
      if (r.r !== null) {
        c.watermark = r.r as number;
      }
    }
    // Read before any day is summed: every row added after this read sits above it and is checked next time.
    c.watermark ??= (
      this.db.prepare("SELECT COALESCE(MAX(rowid), 0) AS r FROM verdicts").get() as Row
    ).r as number;
  }

  decisionsSince(ts: number): DecisionRow[] {
    return (
      this.db.prepare("SELECT * FROM decisions WHERE ts >= ? ORDER BY ts, rowid").all(ts) as Row[]
    ).map((r) => this.decisionFromRow(r));
  }

  /**
   * FORK 2026-10-29: the decisions since `ts` (no upper bound, as `decisionsSince`), counted per response kind in SQL.
   * The `kind` column holds `response.kind`: saveDecision writes both from the same value and no path updates them.
   */
  decisionKindCountsSince(ts: number): Map<string, number> {
    const rows = this.db
      .prepare("SELECT kind, COUNT(*) AS n FROM decisions WHERE ts >= ? GROUP BY kind")
      .all(ts) as Row[];
    return new Map(rows.map((r): [string, number] => [String(r.kind), r.n as number]));
  }

  /**
   * Remove everything a REPLAY turn recorded (situations, verdicts, decisions, interventions), so replaying the same
   * exchange again replaces its judgement instead of stacking a second one. Refuses any other turn id: live turns are
   * never deleted. Returns the number of decisions removed.
   */
  deleteReplayTurn(turnId: string): number {
    if (!turnId.includes("#replay-")) throw new Error("only replay turns can be deleted");
    let verdictsGone = 0;
    const stamps: number[] = [];
    const del = this.db.transaction((id: string) => {
      const sids = (
        this.db.prepare("SELECT id FROM situations WHERE turn_id = ?").all(id) as Row[]
      ).map((r) => r.id as string);
      let n = 0;
      for (const sid of sids) {
        const dids = (
          this.db.prepare("SELECT id FROM decisions WHERE situation_id = ?").all(sid) as Row[]
        ).map((r) => r.id as string);
        for (const did of dids)
          this.db.prepare("DELETE FROM interventions WHERE decision_id = ?").run(did);
        n += this.db.prepare("DELETE FROM decisions WHERE situation_id = ?").run(sid).changes;
        stamps.push(
          ...(this.db
            .prepare("SELECT ts FROM verdicts WHERE situation_id = ?")
            .pluck()
            .all(sid) as number[]),
        );
        verdictsGone += this.db
          .prepare("DELETE FROM verdicts WHERE situation_id = ?")
          .run(sid).changes;
        this.db.prepare("DELETE FROM situations WHERE id = ?").run(sid);
      }
      // With the old count, a reply the first replay sent back would pass in the second.
      this.db.prepare("DELETE FROM send_backs WHERE turn_id = ?").run(id);
      // FORK 2026-12-25: the file's days those verdicts fell in, with the delete, and a watermark no higher than the
      // highest rowid left: once the newest rows are gone the next insert can take a rowid at or under the old mark.
      if (verdictsGone > 0) {
        const forget = this.db.prepare(
          "DELETE FROM closed_day_spend WHERE day_start <= ? AND day_end > ?",
        );
        for (const t of new Set(stamps)) forget.run(t, t);
        this.db
          .prepare(
            "UPDATE closed_day_spend_mark SET watermark = MIN(watermark, (SELECT COALESCE(MAX(rowid), 0) FROM verdicts))",
          )
          .run();
      }
      return n;
    });
    const removed = del(turnId) as number;
    // FORK 2026-10-29: a replay's verdicts carry the exchange's own time, so the rows deleted can sit in a cached
    // closed day. FORK 2026-12-25: only those days are forgotten, where all of them were.
    if (verdictsGone > 0) {
      this.forgetDaysAt(stamps);
      const c = this.closedDays;
      const max = (
        this.db.prepare("SELECT COALESCE(MAX(rowid), 0) AS r FROM verdicts").get() as Row
      ).r as number;
      if (c.watermark !== null && max < c.watermark) c.watermark = max;
      if (c.saved !== null && max < c.saved) c.saved = max;
    }
    return removed;
  }

  /**
   * FORK 2026-12-22: the newest `limit` decisions since `ts`, oldest first, every tab's or one tab's: what
   * `decisionsSince(ts).slice(-limit)` (or the tab's) returned, without reading and parsing the rest. The page's 36 h
   * feed read 89,362 rows (17.5 MB) to show 200: 13 s warm, 21 s cold, on the gateway's one event loop; the newest
   * 200 alone took 1 ms (live store, 2026-12-22). A limit that is not a positive count keeps the full read and slice.
   */
  decisionsNewestSince(
    ts: number,
    limit: number,
    sessionKey?: string,
    tune: { tabDirectMax?: number; walkMax?: number } = {},
  ): DecisionRow[] {
    const n = Math.trunc(limit);
    if (!(n > 0)) {
      const all =
        sessionKey === undefined
          ? this.decisionsSince(ts)
          : this.decisionsSinceForSession(ts, sessionKey);
      return all.slice(-limit);
    }
    const rows =
      sessionKey === undefined
        ? this.db
            .prepare(
              "SELECT * FROM (SELECT rowid AS _r, * FROM decisions WHERE ts >= ? ORDER BY ts DESC, rowid DESC LIMIT ?) ORDER BY ts, _r",
            )
            .all(ts, n)
        : this.newestForSession(ts, n, sessionKey, tune);
    return (rows as Row[]).map((r) => this.decisionFromRow(r));
  }

  /**
   * FORK 2026-12-24: one tab's newest `n` decision rows since `ts`, oldest first, by the cheaper of three reads that
   * return the same rows. The walk below (decisions newest first through d_ts, each one's situation row opened to read
   * its tab) stops after `n` hits, which a busy tab reaches soon; a quiet tab never does, so it walked every decision of
   * the window: 86,541 situation rows, 10-27 s and 1.1-2.9 s of CPU per tab feed on the live store, and the page asks
   * for one feed per opened tab. Most tabs are small (21,607 of 21,629 hold at most 10,000 situations, live store
   * 2026-12-24), so a small tab starts from its own situations (s_sess, then d_sit): 1-90 ms there. A larger tab walks
   * only the window's newest `walkMax` decisions first; when that finds fewer than `n`, the cheaper full read follows.
   * `tune` is for the tests.
   * FORK 2026-12-24 (round 2): that left the mega-chat tabs (9k-27k situations) paying both the walk and the tab-first
   * read. With s_sess_id and d_sit_ts the tab-first read touches only index entries until a decision is in the window,
   * so every tab up to `tabDirectMax` situations starts there (one tab on the live store holds more).
   */
  private newestForSession(
    ts: number,
    n: number,
    sessionKey: string,
    tune: { tabDirectMax?: number; walkMax?: number },
  ): Row[] {
    const tabDirectMax = tune.tabDirectMax ?? 50_000;
    const walkMax = tune.walkMax ?? 10_000;
    // FORK 2026-12-24 (round 2): ids from s_sess_id and decision times from d_sit_ts, so only the decisions in the
    // window are opened (see the constructor). INDEXED BY because the planner has no table statistics here.
    const direct = () =>
      this.db
        .prepare(
          "SELECT * FROM (SELECT d.rowid AS _r, d.* FROM situations s INDEXED BY s_sess_id CROSS JOIN decisions d INDEXED BY d_sit_ts ON d.situation_id = s.id WHERE d.ts >= ? AND s.session = ? ORDER BY d.ts DESC, d.rowid DESC LIMIT ?) ORDER BY ts, _r",
        )
        .all(ts, sessionKey, n) as Row[];
    const tabSituations = (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM situations WHERE session = ?")
        .get(sessionKey) as Row
    ).n as number;
    if (tabSituations <= tabDirectMax) return direct();
    // The window's newest `walkMax` decisions: when `n` of them are the tab's, they are its newest `n`.
    const recent = this.db
      .prepare(
        "SELECT * FROM (SELECT d.rowid AS _r, d.* FROM (SELECT rowid AS r FROM decisions WHERE ts >= ? ORDER BY ts DESC, rowid DESC LIMIT ?) w CROSS JOIN decisions d ON d.rowid = w.r CROSS JOIN situations s ON s.id = d.situation_id WHERE s.session = ? ORDER BY d.ts DESC, d.rowid DESC LIMIT ?) ORDER BY ts, _r",
      )
      .all(ts, walkMax, sessionKey, n) as Row[];
    if (recent.length >= n) return recent;
    const windowDecisions = (
      this.db.prepare("SELECT COUNT(*) AS n FROM decisions WHERE ts >= ?").get(ts) as Row
    ).n as number;
    if (windowDecisions <= walkMax) return recent;
    if (tabSituations < windowDecisions) return direct();
    // The same CROSS JOIN as decisionsSinceForSession, for the same plan (see there).
    return this.db
      .prepare(
        "SELECT * FROM (SELECT d.rowid AS _r, d.* FROM decisions d CROSS JOIN situations s ON s.id = d.situation_id WHERE d.ts >= ? AND s.session = ? ORDER BY d.ts DESC, d.rowid DESC LIMIT ?) ORDER BY ts, _r",
      )
      .all(ts, sessionKey, n) as Row[];
  }

  /**
   * FORK 2026-12-22: the decisions since `ts` that carry a judge label, each with its reason code and its LAST judge
   * label's value (by ts, rowid), as reading every decision and its labels one by one found them. That loop ran one
   * query per decision: 32,010 queries, 7.0 s, for no labelled decision; this join took 34 ms (live store, 2026-12-22).
   */
  judgedDecisionsSince(ts: number): { reasonCode: string; value: number }[] {
    const last = new Map<string, { reasonCode: string; value: number }>();
    for (const r of this.db
      .prepare(
        "SELECT d.id AS id, d.reason_code AS reason_code, l.value AS value FROM labels l JOIN decisions d ON d.id = l.target_id WHERE l.kind = 'judge' AND d.ts >= ? ORDER BY l.ts, l.rowid",
      )
      .all(ts) as Row[]) {
      last.set(r.id as string, { reasonCode: r.reason_code as string, value: r.value as number });
    }
    return [...last.values()];
  }

  /** One tab's decisions since `ts`, oldest first. Filter BEFORE any limit: a quiet tab's old rows must survive. */
  decisionsSinceForSession(ts: number, sessionKey: string): DecisionRow[] {
    // FORK 2026-10-29: CROSS JOIN only fixes the join order, never the rows: decisions are the outer loop, read
    // through d_ts, so the cost follows the time window. With a plain JOIN, d_sit (see the constructor) lets the
    // planner, which has no table statistics here, start from s_sess and walk every situation the tab ever had. On
    // a copy of the live key columns, a tab with 103k situations went from 25 ms to 220 ms per call that way.
    return (
      this.db
        .prepare(
          "SELECT d.* FROM decisions d CROSS JOIN situations s ON s.id = d.situation_id WHERE d.ts >= ? AND s.session = ? ORDER BY d.ts, d.rowid",
        )
        .all(ts, sessionKey) as Row[]
    ).map((r) => this.decisionFromRow(r));
  }

  /** This tab's turn ids, newest first (by the latest step seen in each turn). */
  turnIdsNewestFirst(sessionKey: string, limit = 50): string[] {
    return (
      this.db
        .prepare(
          "SELECT turn_id FROM situations WHERE session = ? AND turn_id IS NOT NULL GROUP BY turn_id ORDER BY MAX(ts) DESC, MAX(rowid) DESC LIMIT ?",
        )
        .all(sessionKey, limit) as Row[]
    ).map((r) => r.turn_id as string);
  }

  situationRecord(id: string): Situation | undefined {
    const r = this.db.prepare("SELECT record_json FROM situations WHERE id = ?").get(id) as
      | Row
      | undefined;
    if (!r || r.record_json === null) return undefined;
    return parse<Situation>(r.record_json);
  }

  /**
   * FORK 2026-12-24: `situationRecord` for each id, in one statement; an id with no row or a pruned record is absent.
   * rebuildEvents read them one statement per decision.
   */
  situationRecords(ids: readonly string[]): Map<string, Situation> {
    const out = new Map<string, Situation>();
    if (ids.length === 0) return out;
    for (const r of this.db
      .prepare(
        "SELECT id, record_json FROM situations WHERE id IN (SELECT value FROM json_each(?)) AND record_json IS NOT NULL",
      )
      .all(json(ids)) as Row[]) {
      out.set(r.id as string, parse<Situation>(r.record_json));
    }
    return out;
  }

  /** Retention: nulls record_json only; redacted_json, verdicts and decisions stay. Returns rows changed. */
  pruneRecords(olderThanTs: number): number {
    const n = this.db
      .prepare("UPDATE situations SET record_json = NULL WHERE ts < ? AND record_json IS NOT NULL")
      .run(olderThanTs).changes;
    // FORK 2026-10-29: no verdict moves here, so no day's sum changes. The cached days are dropped all the same, so
    // that a retention which one day deletes verdicts cannot leave a stale 30-day total.
    if (n > 0) {
      this.forgetClosedDays();
    }
    return n;
  }
}
