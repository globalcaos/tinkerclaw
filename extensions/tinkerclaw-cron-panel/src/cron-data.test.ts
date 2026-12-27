import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractBriefPath,
  listJobsJoined,
  parseReport,
  readJobs,
  readReportsForJob,
  resolveCronPanelConfig,
  type CronPanelResolvedConfig,
} from "./cron-data.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function makeCfg(registry?: unknown): CronPanelResolvedConfig {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cron-panel-data-"));
  roots.push(root);
  const cfg = {
    cronDir: root,
    jobsPath: path.join(root, "jobs.json"),
    statePath: path.join(root, "jobs-state.json"),
    reportsDir: path.join(root, "reports"),
  };
  if (registry !== undefined) {
    fs.writeFileSync(
      cfg.jobsPath,
      typeof registry === "string" ? registry : JSON.stringify(registry),
    );
  }
  return cfg;
}

function writeReport(cfg: CronPanelResolvedConfig, date: string, job: string, bullets: string[]) {
  const dir = path.join(cfg.reportsDir, date);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${job}.md`),
    ["---", "status: ok", `headline: run of ${date}`, "---", ...bullets.map((b) => `- ${b}`)].join(
      "\n",
    ),
  );
}

/** The local date `n` days before "today" (22 December 2026), as a report folder name. */
function daysAgo(n: number): string {
  const d = new Date(2026, 11, 22 - n, 12);
  const two = (v: number) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

describe("extractBriefPath", () => {
  it("picks the cron-payloads file over the report contract", () => {
    const text =
      "SPAWN a subagent to execute the brief at ~/.openclaw/cron-payloads/life-butler.md " +
      "exactly as written; the subagent must ALSO write its report file per " +
      "~/.openclaw/workspace/CRON_REPORT_CONTRACT.md (Layer 1).";
    expect(extractBriefPath(text)).toBe("~/.openclaw/cron-payloads/life-butler.md");
  });

  it("falls back to a skill playbook when there is no payload file", () => {
    const text =
      "Execute the weekly inbound-marketing campaign per the playbook at " +
      "~/.openclaw/workspace/skills/moltbook/CAMPAIGN.md.";
    expect(extractBriefPath(text)).toBe("~/.openclaw/workspace/skills/moltbook/CAMPAIGN.md");
  });

  it("returns undefined when the only path is the report contract", () => {
    const text =
      "Read all report files plus ~/.openclaw/workspace/CRON-REPORT-CONTRACT.md for context.";
    expect(extractBriefPath(text)).toBeUndefined();
  });

  it("returns undefined when there is no path at all", () => {
    expect(extractBriefPath("just do the thing")).toBeUndefined();
  });
});

describe("parseReport keeps a title-plus-body bullet", () => {
  it("joins the indented second line onto the previous bullet", () => {
    const md = [
      "---",
      "job: life-butler",
      "ran: 2026-08-19T19:00:00+02:00",
      "status: ok",
      "headline: flowers are late",
      "---",
      "- CHANGED: Alex has a new job",
      "  He started at Ficosa. Evenings will be busier.",
      "- FLAG: The card on file expires in three days",
      "",
    ].join("\n");
    const report = parseReport(md, "2026-08-19");
    expect(report.deltas).toEqual([
      "CHANGED: Alex has a new job\nHe started at Ficosa. Evenings will be busier.",
      "FLAG: The card on file expires in three days",
    ]);
  });
});

describe("parseReport and the state of a job that writes no header", () => {
  it.each([
    ["status: failed, the network was down before the first step.", "failed"],
    ["Status: blocked", "failed"],
    ["Status: nothing-to-do", "nothing-to-do"],
    ["**Status:** ok", "ok"],
    ["- **Status** — partial (the index could not be read)", "partial"],
    ["- the first finding\nstatus: failed", undefined],
  ])("%s", (lines, status) => {
    expect(parseReport(`# Tonight\n\n${lines}\n\n- a finding\n`, "2026-08-19").status).toBe(status);
  });
});

describe("listJobsJoined model overrides", () => {
  it("exposes payload.model as modelOverride and leaves inherited jobs unset", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cron-panel-model-"));
    const cfg: CronPanelResolvedConfig = {
      cronDir: root,
      jobsPath: path.join(root, "jobs.json"),
      statePath: path.join(root, "jobs-state.json"),
      reportsDir: path.join(root, "reports"),
    };
    try {
      fs.writeFileSync(
        cfg.jobsPath,
        JSON.stringify({
          jobs: [
            {
              id: "overridden",
              name: "Overridden",
              enabled: true,
              payload: {
                kind: "agentTurn",
                message: "run",
                model: "  anthropic/claude-sonnet-4-6  ",
              },
              schedule: { kind: "cron", expr: "0 7 * * *" },
            },
            {
              id: "inherited",
              name: "Inherited",
              enabled: true,
              payload: { kind: "agentTurn", message: "run" },
              schedule: { kind: "cron", expr: "0 8 * * *" },
            },
          ],
        }),
      );

      const rows = listJobsJoined(cfg);
      expect(rows.find((row) => row.id === "overridden")?.modelOverride).toBe(
        "anthropic/claude-sonnet-4-6",
      );
      expect(rows.find((row) => row.id === "inherited")?.modelOverride).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("readJobs with a damaged registry", () => {
  it("names the file when it is not JSON", () => {
    const cfg = makeCfg('{ "jobs": [ { "id": "nightly" ');
    expect(() => readJobs(cfg)).toThrow(/jobs\.json is not valid JSON/);
  });

  it.each([{ jobs: { nightly: {} } }, { jobs: "nightly" }, "3"])(
    "names the file when it holds no list of jobs: %j",
    (registry) => {
      const cfg = makeCfg(registry);
      expect(() => readJobs(cfg)).toThrow(/jobs\.json has no list of jobs/);
    },
  );

  it("reads a registry without jobs as empty", () => {
    expect(readJobs(makeCfg({ version: 1 }))).toEqual([]);
    expect(readJobs(makeCfg({ version: 1, jobs: [] }))).toEqual([]);
  });

  it("keeps the other jobs when one has a schedule of the wrong type", () => {
    const cfg = makeCfg({
      jobs: [
        { id: "broken", schedule: { kind: "cron", expr: 5, tz: 1 } },
        { id: "nightly", schedule: { kind: "cron", expr: "0 7 * * *" } },
      ],
    });
    expect(listJobsJoined(cfg).map((row) => [row.id, row.scheduleHuman])).toEqual([
      ["broken", "—"],
      ["nightly", "07:00 daily"],
    ]);
  });
});

describe("listJobsJoined silence", () => {
  const jobs = [{ id: "nightly" }, { id: "yearly" }, { id: "never" }];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 22, 12) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("finds the newest report of a rare job behind many newer date folders", () => {
    const cfg = makeCfg({ jobs });
    for (let n = 0; n < 70; n++) {
      writeReport(cfg, daysAgo(n), "nightly", ["CHANGED: something"]);
    }
    writeReport(cfg, daysAgo(200), "yearly", ["CHANGED: the certificate was renewed"]);
    writeReport(cfg, daysAgo(560), "yearly", []);

    const rows = new Map(listJobsJoined(cfg).map((row) => [row.id, row]));
    expect(rows.get("yearly")).toMatchObject({
      silent: false,
      daysSinceLastDelta: 200,
      report: { date: daysAgo(200) },
    });
    expect(rows.get("never")).toMatchObject({
      silent: true,
      report: null,
      daysSinceLastDelta: null,
    });
  });

  it("counts from the last report with news however many empty ones followed", () => {
    const cfg = makeCfg({ jobs });
    for (let n = 0; n < 70; n++) {
      writeReport(cfg, daysAgo(n), "nightly", []);
    }
    writeReport(cfg, daysAgo(80), "nightly", ["CHANGED: something"]);

    expect(listJobsJoined(cfg)[0]).toMatchObject({
      daysSinceLastDelta: 80,
      report: { date: daysAgo(0), deltas: [] },
    });
  });
});

describe("readReportsForJob", () => {
  it("does not leave the reports folder for an id with a path in it", () => {
    const cfg = makeCfg({ jobs: [] });
    writeReport(cfg, daysAgo(0), "nightly", ["CHANGED: something"]);
    fs.writeFileSync(path.join(cfg.cronDir, "private.md"), "- not a report");

    expect(readReportsForJob(cfg, "nightly")).toHaveLength(1);
    expect(readReportsForJob(cfg, "../../private")).toEqual([]);
  });
});

describe("listJobsJoined and a job that stopped reporting", () => {
  const dateOf = (daysAgo: number) =>
    new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
  const daily = { kind: "cron", expr: "0 3 * * *" };

  /** One job with this schedule whose newest report is `daysAgo` days old. */
  function row(schedule: object | undefined, daysAgo: number, more: string[] = [], enabled = true) {
    const cronDir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-panel-quiet-"));
    try {
      for (const date of [dateOf(daysAgo), ...more]) {
        fs.mkdirSync(path.join(cronDir, "reports", date), { recursive: true });
        fs.writeFileSync(path.join(cronDir, "reports", date, "job.md"), "- FOUND: a thing\n");
      }
      fs.writeFileSync(
        path.join(cronDir, "jobs.json"),
        JSON.stringify({ jobs: [{ id: "job", schedule, enabled }] }),
      );
      return listJobsJoined(resolveCronPanelConfig({ cronDir }))[0];
    } finally {
      fs.rmSync(cronDir, { recursive: true, force: true });
    }
  }

  it.each([
    ["a daily job after one missed night", daily, 2, false],
    ["a daily job after 90 days", daily, 90, true],
    ["every ten minutes", { kind: "every", everyMs: 600_000 }, 4, true],
    ["every three days", { kind: "every", everyMs: 3 * 86_400_000 }, 6, false],
    ["on weekdays, after a long weekend", { kind: "cron", expr: "0 7 * * 1-5" }, 4, false],
    ["on Mondays, after ten days", { kind: "cron", expr: "0 7 * * 1" }, 10, false],
    ["on Mondays, after three weeks", { kind: "cron", expr: "0 7 * * 1" }, 21, true],
    ["on the first of the month", { kind: "cron", expr: "0 7 1 * *" }, 45, false],
    ["on the first of the month, after 90 days", { kind: "cron", expr: "0 7 1 * *" }, 90, true],
    ["once a year", { kind: "cron", expr: "0 7 1 1 *" }, 300, false],
    ["a job that runs once", { kind: "at", at: "2026-01-01T00:00:00Z" }, 90, false],
    ["no schedule in the file", undefined, 90, false],
  ])("%s", (_name, schedule, daysAgo, overdue) => {
    const job = row(schedule, daysAgo);
    expect(job).toMatchObject({ silent: false, overdue });
    // The report's folder is a local day, so the count may differ by one around midnight.
    expect(Math.abs(job.daysSinceLastReport! - daysAgo)).toBeLessThanOrEqual(1);
  });

  it("misses no run while it is switched off, so it is not under the filter Failed", () => {
    expect(row(daily, 90, [], false)).toMatchObject({ enabled: false, overdue: false });
  });

  it("takes the newest real report, not one in a folder with an impossible date", () => {
    expect(row(daily, 5, ["2062-12-22", "2026-13-01"])).toMatchObject({
      report: { date: dateOf(5) },
      overdue: true,
    });
  });
});
