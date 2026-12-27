// FORK 2026-12-22 (bug-log `cron-card-looks-read`): the board methods say what they could not answer. A mistyped job id
// is an error, not a job without news, and one board that cannot be read does not hide the other ones.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import { resolveCronPanelConfig, type CronPanelResolvedConfig } from "./cron-data.js";
import { registerCronPanelMethods } from "./gateway.js";

type Answer = { ok: boolean; payload?: unknown; error?: { code: string; message: string } };

let cfg: CronPanelResolvedConfig;
let call: (method: string, params?: Record<string, unknown>) => Promise<Answer>;

function report(job: string, firstLine = ""): void {
  const dir = path.join(cfg.reportsDir, "2026-08-10");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${job}.md`), `${firstLine}\n- FLAG: the disk is almost full\n`);
}

beforeEach(() => {
  cfg = resolveCronPanelConfig({ cronDir: fs.mkdtempSync(path.join(os.tmpdir(), "cron-rpc-")) });
  fs.writeFileSync(cfg.jobsPath, JSON.stringify({ jobs: [{ id: "nightly" }, { id: "weekly" }] }));
  type Handler = (arg: unknown) => Promise<void>;
  const methods = new Map<string, Handler>();
  registerCronPanelMethods({
    api: {
      logger: { info: () => {} },
      registerGatewayMethod: (name: string, handler: Handler) => methods.set(name, handler),
    } as unknown as OpenClawPluginApi,
    cfg,
  });
  call = async (method, params = {}) => {
    let answer: Answer = { ok: false };
    await methods.get(method)!({
      params,
      respond: (ok: boolean, payload?: unknown, error?: Answer["error"]) => {
        answer = { ok, payload, error };
      },
    });
    return answer;
  };
});
afterEach(() => fs.rmSync(cfg.cronDir, { recursive: true, force: true }));

describe("a job id nobody knows", () => {
  it.each([
    ["cronpanel.board.read", { read: true }],
    ["cronpanel.board.get", {}],
    ["cronpanel.board.digest", {}],
    ["cronpanel.reports", {}],
  ])("%s answers not_found and makes no board", async (method, params) => {
    const answer = await call(method, { jobId: "nightlly", ...params });
    expect(answer).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(answer.error!.message).toContain("nightlly");
    expect(fs.existsSync(path.join(cfg.cronDir, "board"))).toBe(false);
  });

  it("a job that left the registry still answers while it has a report or a board", async () => {
    report("retired");
    expect((await call("cronpanel.board.get", { jobId: "retired" })).ok).toBe(true);
    fs.rmSync(cfg.reportsDir, { recursive: true });
    expect((await call("cronpanel.board.read", { jobId: "retired", read: true })).ok).toBe(true);
  });
});

describe("a job that ships with the repository", () => {
  it("shows the report that its routine files under the short name, although `cron add` made the id", async () => {
    const id = "5f0c7c1e-3b0a-4c55-8a3e-1d2f6b7a9e10";
    // The message of scripts/seed-structural-crons.mjs, shortened.
    const message =
      "[Wind-down] Read the FIRST of these files that exists, in full, and execute it exactly as written:\n" +
      "  1. ~/.openclaw/workspace/crons/wind-down/routine.md   (your override, if you made one)";
    const jobs = [{ id, name: "Wind-down", payload: { kind: "agentTurn", message } }];
    fs.writeFileSync(cfg.jobsPath, JSON.stringify({ jobs }));
    report("wind-down", "status: failed, the network was down.");

    const answers = [
      await call("cronpanel.list"),
      await call("cronpanel.reports", { jobId: id }),
      await call("cronpanel.board.list"),
      await call("cronpanel.board.get", { jobId: id }),
    ];
    expect(answers.map((answer) => answer.payload)).toMatchObject([
      { jobs: [{ id, silent: false, report: { status: "failed" } }] },
      { reports: [{ date: "2026-08-10", status: "failed" }] },
      { summaries: [{ jobId: id, openCount: 1 }] },
      { board: { jobId: id, items: [{ text: "the disk is almost full" }] } },
    ]);
  });
});

describe("cronpanel.board.list, which may have many nights to read", () => {
  it("lets another request in between two jobs", async () => {
    const answers: string[] = [];
    await Promise.all([
      call("cronpanel.board.list").then(() => answers.push("the cards of all jobs")),
      yieldToEventLoop().then(() => answers.push("another request")),
    ]);
    expect(answers).toEqual(["another request", "the cards of all jobs"]);
  });
});

describe("cronpanel.board.list with one board that cannot be read", () => {
  it("gives the other boards, and the reason for this one", async () => {
    report("nightly");
    report("weekly");
    fs.mkdirSync(path.join(cfg.cronDir, "board", "nightly.json"), { recursive: true });
    const { ok, payload } = await call("cronpanel.board.list");
    expect(ok).toBe(true);
    expect(payload).toMatchObject({
      summaries: [{ jobId: "weekly", openCount: 1 }],
      errors: [{ jobId: "nightly", message: expect.stringContaining("EISDIR") }],
    });
  });
});

describe("cronpanel.reports", () => {
  const today = new Date().toISOString().slice(0, 10);

  beforeEach(() => {
    fs.mkdirSync(path.join(cfg.reportsDir, today), { recursive: true });
    fs.writeFileSync(path.join(cfg.reportsDir, today, "nightly.md"), "- CHANGED: something");
    fs.writeFileSync(path.join(cfg.cronDir, "private.md"), "- not a report");
  });

  it.each(["../../private", "..\\..\\private", "", "   "])("refuses the id %j", async (jobId) => {
    const reply = await call("cronpanel.reports", { jobId });
    expect(reply).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
  });

  it("reads and answers with the trimmed id", async () => {
    expect(await call("cronpanel.reports", { jobId: "  nightly " })).toMatchObject({
      ok: true,
      payload: { jobId: "nightly", reports: [{ date: today, deltas: ["CHANGED: something"] }] },
    });
  });
});

describe("cronpanel.list", () => {
  it("says which file is damaged", async () => {
    fs.writeFileSync(cfg.jobsPath, "{ not json");
    const reply = await call("cronpanel.list");
    expect(reply.ok).toBe(false);
    expect(reply.error?.message).toContain(cfg.jobsPath);
  });
});
