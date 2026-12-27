/**
 * FORK: tinkerclaw-pulse-panel — KPI poller subsystem (v3.5).
 *
 * Strategy for turning single-point gauges (GitHub stars right now, npm
 * downloads this week, etc.) into time-series the Graphs tab can render as
 * sparklines:
 *
 *   1. Each KPI is a metric_definition with class='SNAPSHOT' and a
 *      cadence_seconds (e.g. 21600 = 6h).
 *   2. `source` encodes both the poller and its arguments using "key:args"
 *      notation, e.g. "github.stargazers:<owner>/<repo>".
 *   3. A 60s cron tick walks every SNAPSHOT metric whose latest observation
 *      is older than cadence_seconds and writes a new observation row.
 *   4. Over time the observation table accumulates a series; the UI renders
 *      ≥2 points as a sparkline and falls back to a text line for ≤1.
 *
 * Errors during a single poll log and skip; the metric retries with a backoff
 * (2, 4, 8 … minutes, capped at its own cadence — see `isDue`). No answer within
 * 45 s is such an error. A tick during a running pass does nothing. Boot
 * does an immediate pass for any metric with zero observations so the first
 * data point lands within seconds, not the next tick.
 *
 * NETWORK DISCLOSURE (2026-09-08). This subsystem performs RECURRING OUTBOUND
 * REQUESTS on a background timer for as long as the gateway runs: a tick every
 * `polling.tickSeconds` (default 60s) polls every metric whose own
 * `cadence_seconds` is due. It ships with NO metrics of its own — the seed list
 * is operator-supplied config — so a fresh install makes no third-party request
 * until someone adds a metric. Which hosts are contacted follows entirely from
 * the metric sources configured: api.github.com, api.npmjs.org,
 * oauth2.googleapis.com + analyticsdata.googleapis.com, www.googleapis.com,
 * www.moltbook.com. Set
 * `polling.enabled: false` to keep the RPCs and stop the timer.
 */
import type Database from "better-sqlite3";
import type { ControlPanelResolvedConfig, SeedMetricConfig } from "../paths.js";
import { getDb } from "../store/db.js";
import { recordPollFailure, recordPollSuccess, syncStaleAlert } from "../store/health.js";
import { addMetric, recordObservation } from "../store/observations.js";
import { configurePollerCredentials, PollerNotConfiguredError } from "./credentials.js";
import { fetchGa4DailySessions, ga4Sessions, type Ga4Day } from "./ga4.js";
import {
  githubActivityDaily,
  fetchActivityTimeline,
  parseActivityArgs,
  type ActivityMetric,
} from "./github-activity.js";
import { githubTrafficDaily } from "./github-traffic.js";
import {
  fetchStargazerTimeline,
  githubForks,
  githubOpenIssues,
  githubStargazers,
} from "./github.js";
import { localStateValue, MissingLocalStateKeyError } from "./localstate.js";
import { moltbookKarma, moltbookPosts, moltbookComments, moltbookFollowers } from "./moltbook.js";
import { npmDownloadsMonthly, npmDownloadsWeekly } from "./npm.js";
import { demoWebsiteVisits } from "./website.js";
import { youtubeChannelStats } from "./youtube.js";

/** `cadenceSeconds`: the time between two polls of the metric that asks. */
export type PollerFn = (args: string, cadenceSeconds?: number) => Promise<number>;

export const POLLER_REGISTRY: Map<string, PollerFn> = new Map([
  ["github.stargazers", githubStargazers],
  // FORK 2026-06-05 — real DAILY clones/views (REST, token), replaces 14d-total-as-daily.
  ["github.traffic.daily", githubTrafficDaily],
  // FORK 2026-09-10 — the owner's own daily commits / lines on the default branch.
  ["github.activity", githubActivityDaily],
  ["github.forks", githubForks],
  ["github.open_issues", githubOpenIssues],
  ["npm.downloads.weekly", npmDownloadsWeekly],
  ["npm.downloads.monthly", npmDownloadsMonthly],
  // Stub until the user picks a real analytics provider (Plausible / Umami /
  // GoatCounter / GA4 / Search Console). The graph still populates so the
  // Graphs section has something to render against the KPI section.
  ["demo.website.visits", demoWebsiteVisits],
  // FORK 2026-06-05 — real GA4 traffic (SA-authenticated Data API), replaces the stub.
  ["ga4.sessions", ga4Sessions],
  // FORK 2026-06-04 — online-presence pollers (execmode-pulse graphs).
  ["moltbook.karma", moltbookKarma],
  ["moltbook.posts", moltbookPosts],
  ["moltbook.comments", moltbookComments],
  ["moltbook.followers", moltbookFollowers],
  // Generic: read a numeric value out of an online-presence state JSON the
  // crons already maintain (fork traffic, clawhub installs, inbound links).
  ["localstate", localStateValue],
  // FORK 2026-06-14 — YouTube channel public stats (Data API key, no expiry).
  ["youtube.channelStats", youtubeChannelStats],
]);

type Logger = {
  info: (msg: string) => void;
  warn?: (msg: string) => void;
  debug?: (msg: string) => void;
};

/**
 * Metric seeding is OPERATOR-SUPPLIED. Earlier releases shipped a hardcoded
 * list of the fork author's own repositories, GA4 property ids, YouTube channel
 * and ClawHub slugs, which meant every install began polling one specific
 * person's accounts on boot. The list now comes from
 * `plugins.tinkerclaw-pulse-panel.seedMetrics` and is empty by default.
 *
 * `template` discriminates which section the UI renders the metric in:
 *   - "single-stat"  → KPIs section (compact one-liner)
 *   - "sparkline"    → Graphs section (chart block)
 */
const DEFAULT_SEED_CADENCE_SECONDS = 21600;
const DEFAULT_SEED_TEMPLATE = "sparkline" as const;

function seedKpisIfMissing(cfg: ControlPanelResolvedConfig, log: Logger): void {
  const seeds: SeedMetricConfig[] = cfg.seedMetrics;
  if (seeds.length === 0) return;
  const db = getDb(cfg);
  for (const spec of seeds) {
    if (!spec?.id || !spec?.source) {
      (log.warn ?? log.info).call(
        log,
        `[pulse-panel] ignoring seedMetrics entry without both id and source: ${JSON.stringify(spec)}`,
      );
      continue;
    }
    const template = spec.template ?? DEFAULT_SEED_TEMPLATE;
    const retiredAt = parseRetiredAt(spec, log);
    const existing = db
      .prepare(`SELECT template FROM metric_definition WHERE id = ?`)
      .get(spec.id) as { template: string } | undefined;
    if (!existing) {
      addMetric(cfg, {
        id: spec.id,
        class: "SNAPSHOT",
        source: spec.source,
        cadence_seconds: spec.cadenceSeconds ?? DEFAULT_SEED_CADENCE_SECONDS,
        template,
        retention_days: 365,
      });
      if (retiredAt !== undefined) {
        db.prepare(`UPDATE metric_definition SET retired_at = ? WHERE id = ?`).run(
          retiredAt,
          spec.id,
        );
      }
      log.info(
        `[pulse-panel] seeded KPI ${spec.id} (source=${spec.source}, cadence=${spec.cadenceSeconds ?? DEFAULT_SEED_CADENCE_SECONDS}s)`,
      );
      continue;
    }
    // Reconcile the template if the seed spec evolves between releases.
    // Cadence/source stay user-customizable; template is a UI hint owned by
    // the seed and not surfaced as a config.
    if (existing.template !== template) {
      db.prepare(`UPDATE metric_definition SET template = ?, updated_at = ? WHERE id = ?`).run(
        template,
        Date.now(),
        spec.id,
      );
      log.info(`[pulse-panel] reconciled template ${spec.id}: ${existing.template} → ${template}`);
    }
    // A retiredAt in config ends the metric. Absent leaves the stored value
    // alone, so an end set through pulsepanel.metrics.retire survives a reboot.
    if (retiredAt !== undefined) {
      db.prepare(
        `UPDATE metric_definition SET retired_at = ? WHERE id = ? AND retired_at IS NOT ?`,
      ).run(retiredAt, spec.id, retiredAt);
    }
  }
}

function parseRetiredAt(spec: SeedMetricConfig, log: Logger): number | undefined {
  if (spec.retiredAt === undefined) {
    return undefined;
  }
  const ts = Date.parse(spec.retiredAt);
  if (Number.isNaN(ts)) {
    (log.warn ?? log.info).call(
      log,
      `[pulse-panel] ignoring retiredAt "${spec.retiredAt}" on ${spec.id}: not a date`,
    );
    return undefined;
  }
  return ts;
}

type PollableMetric = {
  id: string;
  source: string;
  cadence_seconds: number;
};

function listPollable(db: Database.Database): PollableMetric[] {
  return db
    .prepare(
      `SELECT id, source, cadence_seconds
         FROM metric_definition
        WHERE class = 'SNAPSHOT'
          AND cadence_seconds IS NOT NULL
          AND cadence_seconds > 0
          AND retired_at IS NULL`,
    )
    .all() as PollableMetric[];
}

/** The newest point that is not later than `now`: one from a wrong clock must not stop the polls until its day. */
function latestObservationTs(db: Database.Database, metricId: string, now: number): number {
  const row = db
    .prepare(`SELECT MAX(ts) AS ts FROM observation WHERE metric_id = ? AND ts <= ?`)
    .get(metricId, now) as { ts: number | null };
  return row.ts ?? 0;
}

/**
 * FORK 2026-10-07 — consecutive failures per metric, so a metric that keeps
 * failing backs off instead of being retried (and logged) on every tick. A
 * failing metric never gets an observation, so before this it counted as
 * overdue forever: on one install 21 such metrics × 4 plugin loads wrote ~121k warn
 * lines a day, 93% of its gateway journal.
 */
const failures = new Map<string, { at: number; count: number }>();

/**
 * Whether a metric should be polled now. Healthy metrics are due one cadence
 * after their last observation; a failing one retries after 2^count minutes,
 * never later than its cadence. Exported for tests.
 */
export function isDue(
  now: number,
  lastObservationTs: number,
  cadenceSeconds: number,
  failure?: { at: number; count: number },
): boolean {
  if (failure) {
    return now - failure.at >= Math.min(cadenceSeconds * 1000, 60_000 * 2 ** failure.count);
  }
  return now - lastObservationTs >= cadenceSeconds * 1000;
}

/**
 * FORK 2026-12-22: a poll with no answer by now has failed. Most pollers' fetches have no timeout
 * of their own, and one dead socket held up every metric after it in every pass. It is above the
 * longest timeout a poller sets itself (30 s) and below the 60 s the page waits for its ↻ button.
 */
const POLL_DEADLINE_MS = 45_000;

async function askPoller(poller: PollerFn, args: string, cadenceSeconds: number): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer within ${POLL_DEADLINE_MS / 1000} s`)),
      POLL_DEADLINE_MS,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([poller(args, cadenceSeconds), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function splitSource(source: string): { key: string; args: string } {
  const idx = source.indexOf(":");
  if (idx < 0) return { key: source, args: "" };
  return { key: source.slice(0, idx), args: source.slice(idx + 1) };
}

/** FORK 2026-12-24: read again when a poll answers, since a metric can be ended while its poll is on the way. */
function endedAt(db: Database.Database, metricId: string): number | null {
  const row = db.prepare(`SELECT retired_at FROM metric_definition WHERE id = ?`).get(metricId) as
    | { retired_at: number | null }
    | undefined;
  return row?.retired_at ?? null;
}

async function pollOne(
  cfg: ControlPanelResolvedConfig,
  metric: PollableMetric,
  log: Logger,
): Promise<boolean> {
  const { key, args } = splitSource(metric.source);
  const poller = POLLER_REGISTRY.get(key);
  const db = getDb(cfg);
  if (!poller) {
    const msg = `no poller registered for source key "${key}"`;
    recordPollFailure(db, metric.id, msg, Date.now());
    (log.warn ?? log.info).call(log, `[pulse-panel] ${msg} (metric ${metric.id})`);
    return false;
  }
  try {
    const value = await askPoller(poller, args, metric.cadence_seconds);
    if (endedAt(db, metric.id) !== null) {
      return true;
    }
    const ts = Date.now();
    recordObservation(cfg, { metric_id: metric.id, value, ts });
    recordPollSuccess(db, metric.id, ts);
    log.info(`[pulse-panel] polled ${metric.id} → ${value}`);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Every failure is recorded, including the two "quiet" kinds below: those
    // are exactly the ones that left graphs stopped for weeks without a word.
    recordPollFailure(db, metric.id, msg, Date.now());
    if (err instanceof MissingLocalStateKeyError) {
      // Optional metric not present in the localstate file this cycle — quiet
      // skip (debug, never per-cycle error/warn spam). Series with data are
      // unaffected; a real failure (bad file, non-numeric value) still warns.
      log.debug?.(`[pulse-panel] skip ${metric.id} (no data yet): ${msg}`);
      return false;
    }
    if (err instanceof PollerNotConfiguredError) {
      // The operator has not supplied this poller's credential. That is a
      // normal steady state, not a failure — skip quietly every cycle.
      log.debug?.(`[pulse-panel] skip ${metric.id} (not configured): ${msg}`);
      return false;
    }
    (log.warn ?? log.info).call(log, `[pulse-panel] poll failed for ${metric.id}: ${msg}`);
    return false;
  }
}

/**
 * Public entry for the on-demand refresh button. Looks up the metric by id,
 * runs its poller, records the observation. Throws if the metric doesn't
 * exist or the source key isn't registered (so the RPC layer can surface a
 * useful error to the UI).
 */
export async function pollMetricNow(
  cfg: ControlPanelResolvedConfig,
  metricId: string,
  log: Logger,
): Promise<{ value: number; ts: number }> {
  const db = getDb(cfg);
  const metric = db
    .prepare(`SELECT id, source, cadence_seconds FROM metric_definition WHERE id = ?`)
    .get(metricId) as PollableMetric | undefined;
  if (!metric) throw new Error(`no metric with id ${metricId}`);
  const refuseIfEnded = () => {
    const at = endedAt(db, metricId);
    if (at !== null) {
      throw new Error(`metric ${metricId} was ended on ${new Date(at).toISOString().slice(0, 10)}`);
    }
  };
  refuseIfEnded();
  const { key, args } = splitSource(metric.source);
  const poller = POLLER_REGISTRY.get(key);
  if (!poller) throw new Error(`no poller registered for source key "${key}"`);
  let value: number;
  try {
    value = await askPoller(poller, args, metric.cadence_seconds);
  } catch (err) {
    recordPollFailure(db, metricId, err instanceof Error ? err.message : String(err), Date.now());
    throw err;
  }
  refuseIfEnded();
  const ts = Date.now();
  recordObservation(cfg, { metric_id: metricId, value, ts });
  recordPollSuccess(db, metricId, ts);
  failures.delete(metricId);
  log.info(`[pulse-panel] on-demand poll ${metricId} → ${value}`);
  return { value, ts };
}

/**
 * FORK 2026-06-26 — seed the exact "GitHub stars" curve for a Pulse graph.
 * Reconstructs the true series from GitHub: an origin dot (value 0) at the
 * repo's created_at, then a cumulative point (1, 2, … N) at each stargazer's
 * starred_at. Recorded at the EXACT event timestamps; a boot only adds the
 * points that are not there yet, so it captures any new stars' precise
 * timestamps without duplicating points. The live poller still appends the
 * `now` tip between boots. Best-effort: a GitHub hiccup logs and is retried on
 * the next boot.
 *
 * FORK 2026-12-24: a point that is there stays as it is. GitHub lists who stars
 * the repository NOW, so once a star is taken back every later count comes out
 * one lower than it was that day, and each boot wrote that over the curve.
 *
 * 2026-09-08: applies to EVERY metric whose source key is `github.stargazers`,
 * rather than to one hardcoded metric id pointing at one specific repository.
 */
async function backfillStargazerTimelines(
  cfg: ControlPanelResolvedConfig,
  log: Logger,
): Promise<void> {
  const db = getDb(cfg);
  const defs = db
    .prepare(
      `SELECT id, source FROM metric_definition WHERE source LIKE 'github.stargazers:%' AND retired_at IS NULL`,
    )
    .all() as Array<{ id: string; source: string }>;
  const hasPoint = db.prepare(`SELECT 1 FROM observation WHERE metric_id = ? AND ts = ?`);
  for (const def of defs) {
    const { args } = splitSource(def.source);
    try {
      const { createdAtMs, starredAtMs } = await fetchStargazerTimeline(args);
      // By time first: of several stars in one second the last one has the count.
      const curve = new Map([[createdAtMs, 0]]);
      starredAtMs.forEach((ts, i) => curve.set(ts, i + 1));
      for (const [ts, value] of curve) {
        if (!hasPoint.get(def.id, ts)) {
          recordObservation(cfg, { metric_id: def.id, value, ts });
        }
      }
      log.info(`[pulse-panel] backfilled ${def.id}: 0@created + ${starredAtMs.length} star points`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      (log.warn ?? log.info).call(
        log,
        `[pulse-panel] stargazer backfill failed for ${def.id}: ${msg}`,
      );
    }
  }
}

/**
 * FORK 2026-09-10 — seed the daily GitHub-activity curve (commits / lines
 * added / lines deleted) from GraphQL history. One observation per UTC day;
 * empty days are recorded as 0 so the line sits on the floor between bursts.
 * Idempotent via ON CONFLICT(metric_id, ts). Sibling metrics for the same
 * owner/repo share one fetch (60s cache in fetchActivityTimeline).
 *
 * FORK 2026-12-24: past days only, today is the poller's. A day's point sits at
 * noon, so one for today was ahead of every poll until then, and the page, which
 * shows the last reading of a day, kept the count of the boot.
 */
async function backfillActivityTimelines(
  cfg: ControlPanelResolvedConfig,
  log: Logger,
): Promise<void> {
  const db = getDb(cfg);
  const defs = db
    .prepare(
      `SELECT id, source FROM metric_definition WHERE source LIKE 'github.activity:%' AND retired_at IS NULL`,
    )
    .all() as Array<{ id: string; source: string }>;
  const byRepo = new Map<string, Array<{ id: string; metric: ActivityMetric }>>();
  for (const def of defs) {
    const { args } = splitSource(def.source);
    try {
      const parsed = parseActivityArgs(args);
      const key = `${parsed.owner}/${parsed.repo}`;
      const list = byRepo.get(key) ?? [];
      list.push({ id: def.id, metric: parsed.metric });
      byRepo.set(key, list);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      (log.warn ?? log.info).call(log, `[pulse-panel] skip activity backfill ${def.id}: ${msg}`);
    }
  }
  const todayStart = new Date().setUTCHours(0, 0, 0, 0);
  for (const [repoKey, metrics] of byRepo) {
    const [owner, repo] = repoKey.split("/");
    try {
      const days = (await fetchActivityTimeline(owner, repo)).filter((d) => d.ts < todayStart);
      for (const m of metrics) {
        for (const d of days) {
          recordObservation(cfg, { metric_id: m.id, value: d[m.metric], ts: d.ts });
        }
        log.info(`[pulse-panel] backfilled ${m.id}: ${days.length} daily ${m.metric} points`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof PollerNotConfiguredError) {
        log.debug?.(`[pulse-panel] skip activity backfill ${repoKey} (not configured): ${msg}`);
        continue;
      }
      (log.warn ?? log.info).call(
        log,
        `[pulse-panel] activity backfill failed for ${repoKey}: ${msg}`,
      );
    }
  }
}

/**
 * FORK 2026-11-21 — refill the days a GA4 website graph has no point for (the
 * poller only ever asks for "today", so a stretch without a credential, 19 Sep
 * to 21 Nov 2026, stayed empty). One runReport per property for the last 90
 * days; every past UTC day with NO observation at all gets that day's full
 * total at 22:00 UTC, labelled `{ backfill: "ga4-daily" }`. A day that already
 * has a point (the poller's intraday "sessions so far") is left alone, so this
 * is idempotent across boots. Exported for tests (`fetchDaily` is the seam).
 */
export async function backfillGa4Timelines(
  cfg: ControlPanelResolvedConfig,
  log: Logger,
  fetchDaily: (args: string) => Promise<Ga4Day[]> = fetchGa4DailySessions,
): Promise<void> {
  const DAY = 86_400_000;
  const db = getDb(cfg);
  const defs = db
    .prepare(
      `SELECT id, source FROM metric_definition WHERE source LIKE 'ga4.sessions:%' AND retired_at IS NULL`,
    )
    .all() as Array<{ id: string; source: string }>;
  const hasPoint = db.prepare(
    `SELECT 1 FROM observation WHERE metric_id = ? AND ts >= ? AND ts < ? LIMIT 1`,
  );
  const todayStart = Math.floor(Date.now() / DAY) * DAY;
  for (const def of defs) {
    const { args } = splitSource(def.source);
    try {
      const days = await fetchDaily(args);
      let filled = 0;
      for (const d of days) {
        const dayStart = Date.parse(`${d.date}T00:00:00Z`);
        if (!Number.isFinite(dayStart) || dayStart >= todayStart) {
          continue;
        }
        if (hasPoint.get(def.id, dayStart, dayStart + DAY)) {
          continue;
        }
        recordObservation(cfg, {
          metric_id: def.id,
          value: d.sessions,
          ts: dayStart + 22 * 3_600_000,
          labels: { backfill: "ga4-daily" },
        });
        filled++;
      }
      log.info(`[pulse-panel] ga4 backfill ${def.id}: ${filled} empty days filled`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof PollerNotConfiguredError) {
        log.debug?.(`[pulse-panel] skip ga4 backfill ${def.id} (not configured): ${msg}`);
        continue;
      }
      (log.warn ?? log.info).call(log, `[pulse-panel] ga4 backfill failed for ${def.id}: ${msg}`);
    }
  }
}

/** Shared by the boot pass and the timer, and by every load of the plugin in this process. */
let passRunning = false;

/**
 * One poll pass, then the stale-alert sync. Exported for tests.
 *
 * FORK 2026-12-22: passes never overlap. A metric is due until its poll is recorded, so a pass that
 * began while a slow one was still at work fetched and recorded the same metrics a second time.
 */
export async function tick(
  cfg: ControlPanelResolvedConfig,
  log: Logger,
  opts: { forceMissingOnly: boolean },
): Promise<void> {
  if (passRunning) {
    return;
  }
  passRunning = true;
  try {
    await pollDueMetrics(cfg, log, opts);
  } finally {
    passRunning = false;
  }
}

/**
 * FORK 2026-12-22: a clock that says a day before this was written is wrong. A computer with an empty clock battery
 * starts in the year 2000 and is set right some seconds later; a poll in between put a point into that year of every
 * graph, for good.
 */
const NO_CLOCK_BEFORE_MS = Date.UTC(2026, 11, 1);

async function pollDueMetrics(
  cfg: ControlPanelResolvedConfig,
  log: Logger,
  opts: { forceMissingOnly: boolean },
): Promise<void> {
  const db = getDb(cfg);
  const metrics = listPollable(db);
  const now = Date.now();
  if (now < NO_CLOCK_BEFORE_MS) {
    if (opts.forceMissingOnly) {
      // The pass at the start says it once; the timer's passes come every minute.
      const day = new Date(now).toISOString().slice(0, 10);
      (log.warn ?? log.info).call(log, `[pulse-panel] no polls: this computer's clock says ${day}`);
    }
    return;
  }
  for (const m of metrics) {
    const lastTs = latestObservationTs(db, m.id, now);
    const failure = failures.get(m.id);
    if (opts.forceMissingOnly) {
      if (lastTs !== 0) continue;
    } else if (!isDue(now, lastTs, m.cadence_seconds, failure)) {
      continue;
    }
    if (await pollOne(cfg, m, log)) {
      failures.delete(m.id);
    } else {
      failures.set(m.id, { at: Date.now(), count: (failure?.count ?? 0) + 1 });
    }
  }
  // FORK 2026-11-21: a graph that stopped gets one task on the owner's list
  // (and through it a mail-triage card); it resolves itself when data returns.
  const alert = syncStaleAlert(cfg);
  if (alert.task !== "unchanged" && alert.task !== "no-task-table" && alert.task !== "disabled") {
    log.info(
      `[pulse-panel] stale-metric task ${alert.task}: ${alert.stale.length} stale (${alert.newlyStale.length} new)`,
    );
  }
}

/** Test seam: forget the in-memory backoff and the running pass between specs. */
export function resetPollerStateForTests(): void {
  failures.clear();
  passRunning = false;
}

export function startPollerSubsystem(
  cfg: ControlPanelResolvedConfig,
  log: Logger,
): { stop: () => void } {
  // Install operator-supplied credentials before any poll can run. Pollers with
  // nothing configured throw PollerNotConfiguredError and are skipped quietly.
  configurePollerCredentials(cfg.credentials);
  seedKpisIfMissing(cfg, log);

  if (!cfg.polling.enabled) {
    log.info("[pulse-panel] polling disabled by config — RPCs served, no background fetches");
    return { stop: () => {} };
  }

  // Immediate pass for any metric that has no observations yet. Runs async,
  // doesn't block plugin boot; first data points land within seconds.
  void tick(cfg, log, { forceMissingOnly: true }).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    (log.warn ?? log.info).call(log, `[pulse-panel] initial poll pass failed: ${msg}`);
  });
  // FORK 2026-06-26 — rebuild the exact star-gain curve (origin dot + per-star
  // points) on each boot; idempotent, non-blocking.
  void backfillStargazerTimelines(cfg, log);
  // FORK 2026-09-10 — rebuild the owner's daily commit/line curve on each boot.
  void backfillActivityTimelines(cfg, log);
  // FORK 2026-11-21 — refill GA4 website days the poller missed.
  void backfillGa4Timelines(cfg, log);
  const handle = setInterval(() => {
    void tick(cfg, log, { forceMissingOnly: false }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      (log.warn ?? log.info).call(log, `[pulse-panel] poller tick failed: ${msg}`);
    });
  }, cfg.polling.tickSeconds * 1000);
  handle.unref?.();
  return {
    stop: () => clearInterval(handle),
  };
}
