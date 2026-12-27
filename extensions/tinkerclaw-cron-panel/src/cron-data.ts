/**
 * FORK: tinkerclaw-cron-panel — read-only cron registry + report readers.
 *
 * Data sources (never written to):
 *   - ~/.openclaw/cron/jobs.json        — the cron registry (id, name,
 *     schedule, enabled). Every job here automatically appears in the panel;
 *     there is no registration step.
 *   - ~/.openclaw/cron/jobs-state.json  — runtime state per job (lastRunAtMs,
 *     lastRunStatus, nextRunAtMs, consecutiveErrors).
 *   - ~/.openclaw/cron/reports/<YYYY-MM-DD>/<job-id>.md (a job that ships with
 *     the repository: <short name>.md, see `reportName`) — per-run reports per
 *     ~/.openclaw/workspace/CRON_REPORT_CONTRACT.md: tiny YAML header (job,
 *     ran, status, headline) + delta-only bullets.
 *
 * A job with no report file EVER is `silent: true` — surfacing contract
 * violations (a cron that runs but never reports) is the point of the panel.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveUserPath } from "openclaw/plugin-sdk/text-runtime";

export type CronPanelPluginConfig = {
  cronDir?: string;
};

export type CronPanelResolvedConfig = {
  cronDir: string;
  jobsPath: string;
  statePath: string;
  reportsDir: string;
};

export function resolveCronPanelConfig(cfg: CronPanelPluginConfig): CronPanelResolvedConfig {
  const cronDir = cfg.cronDir ? resolveUserPath(cfg.cronDir) : resolveUserPath("~/.openclaw/cron");
  return {
    cronDir,
    jobsPath: path.join(cronDir, "jobs.json"),
    statePath: path.join(cronDir, "jobs-state.json"),
    reportsDir: path.join(cronDir, "reports"),
  };
}

export type CronJobEntry = {
  id: string;
  /** The name its report files have: the id, or the short name of a job that ships with the repository. */
  reportName: string;
  name: string;
  description?: string;
  /** Path to the markdown that defines the job — hover/open-card destination. */
  briefPath?: string;
  enabled: boolean;
  modelOverride?: string;
  schedule: { kind?: string; expr?: string; tz?: string; everyMs?: number };
};

/**
 * FORK 2026-12-22: a shipped job gets a random id from `cron add`, and its routine files the report under the short name.
 * The message names the routine (scripts/seed-structural-crons.mjs, `buildMessage`).
 */
const SHIPPED_ROUTINE = /\/crons\/([\w-]+)\/routine\.md/;

const CONTRACT_PATH = /CRON[_-]REPORT[_-]CONTRACT/i;
const PAYLOAD_PATH = /(?:~|\/home\/[\w.-]+)(?:\/[\w.@%+,-]+)+\.(?:md|txt)/g;

/** The file that *defines* the job, not the report contract it must also write. */
export function extractBriefPath(payloadText: string): string | undefined {
  const found = payloadText.match(PAYLOAD_PATH) ?? [];
  const usable = found.filter((p) => !CONTRACT_PATH.test(p));
  return (
    usable.find((p) => /\/cron-payloads\//.test(p)) ??
    usable.find((p) => /\/skills\//.test(p)) ??
    usable[0]
  );
}

function existingBriefPath(candidates: Array<string | undefined>): string | undefined {
  for (const p of candidates) {
    if (!p) continue;
    try {
      if (fs.existsSync(resolveUserPath(p))) return p;
    } catch {
      /* resolveUserPath throws on junk; skip */
    }
  }
  return undefined;
}

export type CronJobState = {
  lastRunAtMs?: number;
  lastRunStatus?: string;
  nextRunAtMs?: number;
  consecutiveErrors?: number;
  lastError?: string;
};

export type CronReport = {
  date: string; // YYYY-MM-DD folder the report was found in
  ran?: string;
  status?: string;
  headline?: string;
  deltas: string[];
};

/**
 * The job list of the registry. A damaged file throws and says which one: the panel shows that
 * message, while an empty list would read as "no crons".
 */
function readRegistry(jobsPath: string): Array<Record<string, unknown> | null> {
  const text = fs.readFileSync(jobsPath, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${jobsPath} is not valid JSON: ${String(err)}`, { cause: err });
  }
  if (Array.isArray(raw)) {
    return raw;
  }
  const jobs = raw && typeof raw === "object" ? ((raw as { jobs?: unknown }).jobs ?? []) : raw;
  if (!Array.isArray(jobs)) {
    throw new Error(`${jobsPath} has no list of jobs`);
  }
  return jobs;
}

/** The fields of a schedule; a value of another type is left out, not passed on. */
function readSchedule(raw: unknown): CronJobEntry["schedule"] {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  return {
    kind: text(source.kind),
    expr: text(source.expr),
    tz: text(source.tz),
    everyMs: typeof source.everyMs === "number" ? source.everyMs : undefined,
  };
}

export function readJobs(cfg: CronPanelResolvedConfig): CronJobEntry[] {
  if (!fs.existsSync(cfg.jobsPath)) return [];
  const jobs: CronJobEntry[] = [];
  for (const j of readRegistry(cfg.jobsPath)) {
    if (!j || typeof j.id !== "string") continue;
    const payload =
      j.payload && typeof j.payload === "object"
        ? (j.payload as { text?: unknown; message?: unknown; model?: unknown })
        : undefined;
    const payloadText =
      typeof payload?.text === "string"
        ? payload.text
        : typeof payload?.message === "string"
          ? payload.message
          : "";
    jobs.push({
      id: j.id,
      reportName: SHIPPED_ROUTINE.exec(payloadText)?.[1] ?? j.id,
      name: typeof j.name === "string" ? j.name : j.id,
      description: typeof j.description === "string" ? j.description : undefined,
      briefPath: existingBriefPath([
        extractBriefPath(payloadText),
        `~/.openclaw/cron-payloads/${j.id}.md`,
      ]),
      enabled: j.enabled !== false,
      modelOverride:
        typeof payload?.model === "string" && payload.model.trim()
          ? payload.model.trim()
          : undefined,
      schedule: readSchedule(j.schedule),
    });
  }
  return jobs;
}

export function readStates(cfg: CronPanelResolvedConfig): Record<string, CronJobState> {
  if (!fs.existsSync(cfg.statePath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(cfg.statePath, "utf8")) as {
      jobs?: Record<string, { state?: CronJobState }>;
    };
    const out: Record<string, CronJobState> = {};
    for (const [id, entry] of Object.entries(raw.jobs ?? {})) {
      if (entry?.state) out[id] = entry.state;
    }
    return out;
  } catch {
    return {};
  }
}

/** The state as the shipped jobs write it, without a header: `Status: failed, the network was down.` */
const BARE_STATUS = /^[-*\s]*status\**(?:\s*:|\s+[—–-])[*`\s]*([a-z-]+)/i;

/** Parse one report file: YAML header between `---` fences + `- ` bullets. */
export function parseReport(md: string, date: string): CronReport {
  const report: CronReport = { date, deltas: [] };
  const lines = md.split("\n");
  let i = 0;
  if (lines[0]?.trim() === "---") {
    i = 1;
    for (; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (line.trim() === "---") {
        i++;
        break;
      }
      const m = /^(\w+):\s*(.*)$/.exec(line);
      if (!m) continue;
      const [, key, value] = m;
      if (key === "ran") report.ran = value.trim();
      else if (key === "status") report.status = value.trim();
      else if (key === "headline") report.headline = value.trim();
    }
  }
  for (; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (!report.status && report.deltas.length === 0) {
      const word = BARE_STATUS.exec(trimmed)?.[1].toLowerCase();
      // "blocked" is what the cleaning job calls a night in which it could not do its work.
      report.status = word === "blocked" ? "failed" : word;
    }
    if (trimmed.startsWith("- ")) {
      report.deltas.push(trimmed.slice(2).trim());
      continue;
    }
    // Indented continuation belongs to the previous bullet (title + body).
    // A flush-left line is a new block and is ignored — same as before.
    if (/^\s+\S/.test(raw) && report.deltas.length > 0) {
      const last = report.deltas.length - 1;
      report.deltas[last] = `${report.deltas[last]}\n${trimmed}`;
    }
  }
  return report;
}

const DAY_MS = 86_400_000;

/**
 * A day of the calendar, and not later than tomorrow (a job may name its folder in another time zone). The jobs are
 * written by a model that names the folder itself: one report in `2062-12-22` stayed the newest one for good.
 */
export function isReportDate(name: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) {
    return false;
  }
  const day = new Date(`${name}T00:00:00Z`);
  return day.getTime() <= Date.now() + DAY_MS && day.toISOString().startsWith(name);
}

/** Date folders in reports/, newest first. Tolerates a missing dir. */
function listReportDates(cfg: CronPanelResolvedConfig): string[] {
  if (!fs.existsSync(cfg.reportsDir)) return [];
  return fs.readdirSync(cfg.reportsDir).filter(isReportDate).sort().reverse();
}

/**
 * A job id names a FILE in the report and board folders. Every registry id is a slug or a UUID,
 * so refusing separators and `..` costs nothing real and keeps an id inside its folder.
 */
export function isPlainJobId(jobId: string): boolean {
  return jobId !== "" && !/[\\/]|\.\./.test(jobId);
}

/** The report of a day under the first of `names` that can be read, or null; the job still shows via the registry. */
function readReport(
  cfg: CronPanelResolvedConfig,
  names: Iterable<string>,
  date: string,
): CronReport | null {
  for (const name of new Set(names)) {
    try {
      const p = path.join(cfg.reportsDir, date, `${name}.md`);
      return parseReport(fs.readFileSync(p, "utf8"), date);
    } catch {
      // not under this name
    }
  }
  return null;
}

/** The dates each job has a report for, newest first. Lists every date folder once. */
function indexReportDates(cfg: CronPanelResolvedConfig): Map<string, string[]> {
  const byJob = new Map<string, string[]>();
  for (const date of listReportDates(cfg)) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(cfg.reportsDir, date));
    } catch {
      continue; // a stray file with a date for a name
    }
    for (const name of names) {
      if (!name.endsWith(".md")) {
        continue;
      }
      const jobId = name.slice(0, -".md".length);
      const dates = byJob.get(jobId);
      if (dates) {
        dates.push(date);
      } else {
        byJob.set(jobId, [date]);
      }
    }
  }
  return byJob;
}

/** The name of a job's report files; its id when the registry cannot say. */
function reportNameOf(cfg: CronPanelResolvedConfig, jobId: string): string {
  try {
    return readJobs(cfg).find((job) => job.id === jobId)?.reportName ?? jobId;
  } catch {
    return jobId; // `cronpanel.list` says what is wrong with the registry
  }
}

/** All reports for one job, newest first, capped to `days` date folders. */
export function readReportsForJob(
  cfg: CronPanelResolvedConfig,
  jobId: string,
  days = 14,
  reportName = reportNameOf(cfg, jobId),
): CronReport[] {
  if (!isPlainJobId(jobId)) {
    return [];
  }
  const out: CronReport[] = [];
  for (const date of listReportDates(cfg).slice(0, days)) {
    const report = readReport(cfg, [jobId, reportName], date);
    if (report) {
      out.push(report);
    }
  }
  return out;
}

/** Tiny humanizer for the common cron shapes; falls back to the raw expr. */
export function humanizeCronExpr(expr: string | undefined, tz?: string): string {
  if (!expr) return "—";
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return expr;
  const [min, hour, dom, mon, dow] = parts;
  const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const pad = (s: string) => s.padStart(2, "0");
  const tzSuffix = tz && tz !== "Europe/Madrid" ? ` (${tz})` : "";
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*") {
    const time = `${pad(hour)}:${pad(min)}`;
    if (dow === "*") return `${time} daily${tzSuffix}`;
    if (/^\d+$/.test(dow)) return `${time} ${DOW[Number(dow) % 7]}${tzSuffix}`;
    return `${time} on ${dow}${tzSuffix}`;
  }
  const stepMatch = /^\*\/(\d+)$/.exec(min);
  if (stepMatch && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
    return `every ${stepMatch[1]} min`;
  }
  return expr;
}

function daysSince(date: string | undefined): number | null {
  const then = date ? Date.parse(`${date}T00:00:00`) : Number.NaN;
  return Number.isFinite(then) ? Math.max(0, Math.floor((Date.now() - then) / DAY_MS)) : null;
}

/** The longest pause between two runs in days, rounded up from the fields of the schedule; none for a job that runs once. */
function longestPauseDays({ expr, everyMs }: CronJobEntry["schedule"]): number {
  if (typeof everyMs === "number") {
    return everyMs / DAY_MS;
  }
  if (!expr) {
    return Number.POSITIVE_INFINITY;
  }
  const [dayOfMonth, month, dayOfWeek] = expr.trim().split(/\s+/).slice(-3);
  const any = (field: string | undefined) => field === "*" || field === "?";
  if (!any(month)) {
    return 366;
  }
  if (!any(dayOfMonth)) {
    return 31;
  }
  return any(dayOfWeek) ? 1 : 7;
}

export type CronPanelJobRow = {
  id: string;
  name: string;
  description?: string;
  briefPath?: string;
  enabled: boolean;
  /** Per-job payload.model override; absent jobs inherit the fleet/default model. */
  modelOverride?: string;
  schedule: { expr?: string; tz?: string };
  scheduleHuman: string;
  state: CronJobState;
  /** Latest report (any status), or null if the job never reported. */
  report: CronReport | null;
  /** True when no report file exists for this job on ANY date — the panel's
   * staleness/silence detector. */
  silent: boolean;
  /** Days since the newest report; null when there is none. */
  daysSinceLastReport: number | null;
  /** FORK 2026-12-22: it did report once, and at least two runs in a row are missing since. A job
   * that is switched off misses none. */
  overdue: boolean;
  /** Days since the newest report that carried ≥1 delta bullet; null when the
   * job has never produced a delta. */
  daysSinceLastDelta: number | null;
};

export function listJobsJoined(cfg: CronPanelResolvedConfig): CronPanelJobRow[] {
  const states = readStates(cfg);
  const reportDates = indexReportDates(cfg);
  return readJobs(cfg).map((job) => {
    // Back through this job's OWN reports, however old: a cap on date folders made a job that
    // runs less often than the others look silent. Reads stop at the newest report with news.
    let latest: CronReport | null = null;
    let lastWithDelta: CronReport | null = null;
    const names = [job.id, job.reportName].filter((name) => reportDates.has(name));
    const dates = new Set(names.flatMap((name) => reportDates.get(name) ?? []));
    for (const date of [...dates].toSorted().toReversed()) {
      const report = readReport(cfg, names, date);
      if (!report) {
        continue;
      }
      latest ??= report;
      if (report.deltas.length > 0) {
        lastWithDelta = report;
        break;
      }
    }
    const daysSinceLastReport = daysSince(latest?.date);
    return {
      id: job.id,
      name: job.name,
      description: job.description,
      briefPath: job.briefPath,
      enabled: job.enabled,
      modelOverride: job.modelOverride,
      schedule: { expr: job.schedule.expr, tz: job.schedule.tz },
      scheduleHuman: humanizeCronExpr(job.schedule.expr, job.schedule.tz),
      state: states[job.id] ?? {},
      report: latest,
      silent: latest === null,
      daysSinceLastReport,
      overdue: job.enabled && (daysSinceLastReport ?? 0) > 2 * longestPauseDays(job.schedule) + 1,
      daysSinceLastDelta: daysSince(lastWithDelta?.date),
    };
  });
}
