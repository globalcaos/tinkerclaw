import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markGatewayDraining, resetCommandQueueStateForTest } from "../../process/command-queue.js";
import { setupCronServiceSuite } from "../service.test-harness.js";
import type { CronRunOutcome } from "../types.js";
import { run, start, stop } from "./ops.js";
import { createCronServiceState, type CronEvent, type CronServiceState } from "./state.js";
import { onTimer } from "./timer.js";

const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "openclaw-cron-cut-",
  baseTimeIso: "2025-12-13T17:00:00.000Z",
});

const at = (iso: string) => Date.parse(iso);
const CUT: CronRunOutcome = { status: "error", error: "cut", cutByRestart: true };
const RERUN = "[cron] report was interrupted by the gateway restart: running it once more";

/** A daily job that fell due an hour ago and has not run yet, and perhaps others that did, too. */
async function storeWithDueJob(state: object = {}, ...others: object[]): Promise<string> {
  const { storePath } = await makeStorePath();
  const job = {
    id: "report",
    name: "report",
    enabled: true,
    createdAtMs: at("2025-12-10T12:00:00.000Z"),
    updatedAtMs: at("2025-12-12T16:05:00.000Z"),
    schedule: { kind: "cron", expr: "0 16 * * *", tz: "UTC" },
    sessionTarget: "isolated",
    wakeMode: "next-heartbeat",
    payload: { kind: "agentTurn", message: "write the report" },
    delivery: { mode: "none" },
    state: {
      nextRunAtMs: at("2025-12-13T16:00:00.000Z"),
      lastRunAtMs: at("2025-12-12T16:00:00.000Z"),
      lastStatus: "ok",
      ...state,
    },
  };
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  const jobs = [job, ...others.map((other) => Object.assign({}, job, other))];
  await fs.writeFile(storePath, JSON.stringify({ version: 1, jobs }), "utf-8");
  return storePath;
}

/** The cron service of one gateway, whose runs all end with this. */
function gateway(storePath: string, outcome: CronRunOutcome, whileItRuns = () => {}) {
  const runIsolatedAgentJob = vi.fn(async () => {
    whileItRuns();
    return outcome;
  });
  const enqueueSystemEvent = vi.fn();
  const events: CronEvent[] = [];
  const state = createCronServiceState({
    storePath,
    cronEnabled: true,
    log: logger,
    enqueueSystemEvent,
    requestHeartbeatNow: vi.fn(),
    runIsolatedAgentJob,
    onEvent: (event) => events.push(event),
  });
  return { state, runIsolatedAgentJob, enqueueSystemEvent, events };
}

const reruns = () => logger.info.mock.calls.filter((call) => call[1] === RERUN).length;

// bug id cut-job-filed-as-done
describe("a job and a gateway that goes down", () => {
  afterEach(() => {
    resetCommandQueueStateForTest();
  });

  it.each<[string, (state: CronServiceState) => Promise<unknown>]>([
    ["at its time", (state) => onTimer(state)],
    ["by hand", (state) => run(state, "report", "force")],
    ["when the start of the gateway caught up on it", (state) => start(state)],
  ])("that cuts its run, begun %s: the next one runs it once more", async (_when, work) => {
    const storePath = await storeWithDueJob();
    const first = gateway(storePath, CUT);
    await work(first.state);
    stop(first.state);
    expect(first.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
    expect(first.events.map((event) => event.action)).toEqual(["started"]);

    const next = gateway(storePath, { status: "ok" });
    await start(next.state);
    stop(next.state);

    expect(reruns()).toBe(1);
  });

  // A job of the main chat only puts its text into a queue in memory, and counts as done.
  it.each<[string, (state: CronServiceState) => Promise<unknown>]>([
    ["at its time", (state) => onTimer(state)],
    ["when the start of the gateway caught up on it", (state) => start(state)],
  ])("while it waits behind the one that is cut, %s: the next one runs it", async (_when, work) => {
    const storePath = await storeWithDueJob(
      {},
      {
        id: "water",
        schedule: { kind: "every", everyMs: 86_400_000 },
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Water them." },
      },
    );
    const first = gateway(storePath, CUT, markGatewayDraining);
    await work(first.state);
    stop(first.state);
    expect(first.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
    expect(first.enqueueSystemEvent).not.toHaveBeenCalled();
    resetCommandQueueStateForTest();

    const next = gateway(storePath, { status: "ok" });
    await start(next.state);
    stop(next.state);

    expect(next.enqueueSystemEvent).toHaveBeenCalledTimes(1);
  });

  it("before it falls due: the next one catches up on it", async () => {
    const storePath = await storeWithDueJob();
    const first = gateway(storePath, { status: "error", error: "no new tasks are accepted" });
    markGatewayDraining();
    await onTimer(first.state);
    stop(first.state);
    expect(first.runIsolatedAgentJob).not.toHaveBeenCalled();
    resetCommandQueueStateForTest();

    const next = gateway(storePath, { status: "ok" });
    await start(next.state);
    stop(next.state);

    expect(next.runIsolatedAgentJob).toHaveBeenCalledTimes(1);
  });

  it("before the run that the last restart owes it: it is still owed", async () => {
    const storePath = await storeWithDueJob({ runningAtMs: at("2025-12-13T16:00:00.000Z") });
    const first = gateway(storePath, { status: "ok" });
    await start(first.state);
    markGatewayDraining();
    await vi.advanceTimersByTimeAsync(90_000);
    stop(first.state);
    expect(first.runIsolatedAgentJob).not.toHaveBeenCalled();
    resetCommandQueueStateForTest();

    const next = gateway(storePath, { status: "ok" });
    await start(next.state);
    stop(next.state);

    expect(reruns()).toBe(2);
  });
});
