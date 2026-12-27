import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enqueueCommandInLane,
  markGatewayDraining,
  resetCommandQueueStateForTest,
} from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite } from "./service.test-harness.js";
import { resolveRestartRerunPath } from "./service/restart-rerun.js";

const BASE_ISO = "2025-12-13T17:00:00.000Z";
const { logger, makeStorePath } = setupCronServiceSuite({
  prefix: "openclaw-cron-rerun-",
  baseTimeIso: BASE_ISO,
});

const at = (iso: string) => Date.parse(iso);

function dailyJob(id: string, overrides: { expr?: string; enabled?: boolean; state?: object }) {
  return {
    id,
    name: `job-${id}`,
    enabled: overrides.enabled ?? true,
    createdAtMs: at("2025-12-10T12:00:00.000Z"),
    updatedAtMs: at("2025-12-13T16:30:00.000Z"),
    schedule: { kind: "cron", expr: overrides.expr ?? "0 16 * * *", tz: "UTC" },
    sessionTarget: "main",
    wakeMode: "next-heartbeat",
    payload: { kind: "systemEvent", text: `run-${id}` },
    state: { nextRunAtMs: at("2025-12-13T16:00:00.000Z"), ...overrides.state },
  };
}

async function writeJobs(storePath: string, jobs: unknown[]) {
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  await fs.writeFile(storePath, JSON.stringify({ version: 1, jobs }, null, 2), "utf-8");
}

function boot(storePath: string) {
  const enqueueSystemEvent = vi.fn();
  const cron = new CronService({
    storePath,
    cronEnabled: true,
    log: logger,
    enqueueSystemEvent: enqueueSystemEvent as never,
    requestHeartbeatNow: vi.fn() as never,
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })) as never,
  });
  return { cron, enqueueSystemEvent };
}

function ranTexts(enqueueSystemEvent: ReturnType<typeof vi.fn>): string[] {
  return enqueueSystemEvent.mock.calls.map((call) => call[0] as string);
}

function decisionLines(): string[] {
  return [...logger.info.mock.calls, ...logger.warn.mock.calls]
    .map((call) => call[1])
    .filter((msg): msg is string => typeof msg === "string" && msg.startsWith("[cron] "));
}

/** Another job takes the only place of the cron lane, until it is let go. */
function takeTheLane(): () => void {
  let letGo = () => {};
  void enqueueCommandInLane(
    CommandLane.Cron,
    () =>
      new Promise<void>((resolve) => {
        letGo = resolve;
      }),
  );
  return () => letGo();
}

describe("CronService re-runs a run cut by a gateway restart", () => {
  afterEach(() => {
    resetCommandQueueStateForTest();
  });

  it("runs the cut job once more after 90 s, and a second boot does not run it again", async () => {
    const { storePath } = await makeStorePath();
    await writeJobs(storePath, [
      dailyJob("daily", { state: { runningAtMs: at("2025-12-13T16:30:00.000Z") } }),
    ]);

    const first = boot(storePath);
    await first.cron.start();
    expect(decisionLines()).toContain(
      "[cron] daily was interrupted by the gateway restart: running it once more",
    );
    await vi.advanceTimersByTimeAsync(89_000);
    expect(first.enqueueSystemEvent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(ranTexts(first.enqueueSystemEvent)).toEqual(["run-daily"]));
    const after = (await first.cron.list({ includeDisabled: true }))[0];
    expect(after?.state.lastStatus).toBe("ok");
    // A manual (force) run keeps the schedule: next slot is tomorrow 16:00.
    expect(after?.state.nextRunAtMs).toBe(at("2025-12-14T16:00:00.000Z"));
    first.cron.stop();

    const second = boot(storePath);
    await second.cron.start();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(second.enqueueSystemEvent).not.toHaveBeenCalled();
    second.cron.stop();
  });

  it("counts a runningAtMs in the future (slow clock at boot) as interrupted", async () => {
    const { storePath } = await makeStorePath();
    await writeJobs(storePath, [
      dailyJob("ahead", { state: { runningAtMs: at("2025-12-13T17:07:00.000Z") } }),
    ]);
    const { cron, enqueueSystemEvent } = boot(storePath);
    await cron.start();
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() => expect(ranTexts(enqueueSystemEvent)).toEqual(["run-ahead"]));
    cron.stop();
  });

  it("a re-run decided at a boot that stopped inside the delay is still run at the next boot", async () => {
    const { storePath } = await makeStorePath();
    await writeJobs(storePath, [
      dailyJob("owed", { state: { runningAtMs: at("2025-12-13T16:30:00.000Z") } }),
    ]);
    const first = boot(storePath);
    await first.cron.start();
    await vi.advanceTimersByTimeAsync(30_000);
    first.cron.stop();
    expect(first.enqueueSystemEvent).not.toHaveBeenCalled();

    const second = boot(storePath);
    await second.cron.start();
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() => expect(ranTexts(second.enqueueSystemEvent)).toEqual(["run-owed"]));
    second.cron.stop();
  });

  it.each([
    ["is killed", false],
    ["goes down, and its place comes just then", true],
  ])(
    "a re-run that waits behind another job when the gateway %s is run at the next boot",
    async (_when, placeComes) => {
      const { storePath } = await makeStorePath();
      await writeJobs(storePath, [
        dailyJob("waits", { state: { runningAtMs: at("2025-12-13T16:30:00.000Z") } }),
      ]);
      const letGo = takeTheLane();
      const first = boot(storePath);
      await first.cron.start();
      await vi.advanceTimersByTimeAsync(100_000);
      if (placeComes) {
        markGatewayDraining();
        letGo();
        await vi.advanceTimersByTimeAsync(1_000);
      }
      first.cron.stop();
      resetCommandQueueStateForTest(); // the process ends, and what waited in it
      expect(first.enqueueSystemEvent).not.toHaveBeenCalled();

      const second = boot(storePath);
      await second.cron.start();
      await vi.advanceTimersByTimeAsync(90_000);
      await vi.waitFor(() => expect(ranTexts(second.enqueueSystemEvent)).toEqual(["run-waits"]));
      second.cron.stop();
    },
  );

  it("does not re-run a job that was run by hand while its re-run waited behind another one", async () => {
    const { storePath } = await makeStorePath();
    await writeJobs(storePath, [
      dailyJob("waits", { state: { runningAtMs: at("2025-12-13T16:30:00.000Z") } }),
    ]);
    const letGo = takeTheLane();
    const { cron, enqueueSystemEvent } = boot(storePath);
    await cron.start();
    await vi.advanceTimersByTimeAsync(100_000);
    await cron.run("waits", "force");
    letGo();
    await vi.waitFor(() =>
      expect(decisionLines()).toContain(
        "[cron] waits was interrupted by the gateway restart: not run again (a run finished since the restart)",
      ),
    );
    expect(ranTexts(enqueueSystemEvent)).toEqual(["run-waits"]);
    cron.stop();
  });

  it("does not re-run when the next scheduled run is 10 minutes away or less", async () => {
    const { storePath } = await makeStorePath();
    await writeJobs(storePath, [
      dailyJob("soon", {
        expr: "10 17 * * *",
        state: { runningAtMs: at("2025-12-13T16:40:00.000Z") },
      }),
    ]);
    const { cron, enqueueSystemEvent } = boot(storePath);
    await cron.start();
    expect(decisionLines()).toContain(
      "[cron] soon was interrupted by the gateway restart: not run again (its next scheduled run is 10 minutes away or less)",
    );
    await vi.advanceTimersByTimeAsync(150_000);
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
    cron.stop();
  });

  it("does not re-run a disabled job", async () => {
    const { storePath } = await makeStorePath();
    await writeJobs(storePath, [
      dailyJob("off", { enabled: false, state: { runningAtMs: at("2025-12-13T16:30:00.000Z") } }),
    ]);
    const { cron, enqueueSystemEvent } = boot(storePath);
    await cron.start();
    expect(decisionLines()).toContain(
      "[cron] off was interrupted by the gateway restart: not run again (the job is disabled)",
    );
    await vi.advanceTimersByTimeAsync(150_000);
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
    cron.stop();
  });

  it("does not run a job removed before its re-run starts", async () => {
    const { storePath } = await makeStorePath();
    await writeJobs(storePath, [
      dailyJob("gone", { state: { runningAtMs: at("2025-12-13T16:30:00.000Z") } }),
    ]);
    const { cron, enqueueSystemEvent } = boot(storePath);
    await cron.start();
    await cron.remove("gone");
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() =>
      expect(decisionLines()).toContain(
        "[cron] gone was interrupted by the gateway restart: not run again (the job was removed)",
      ),
    );
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
    cron.stop();
  });

  it("re-runs a cut re-run once (second in a row), then leaves the third cut to the schedule", async () => {
    const firstCut = at("2025-12-13T16:00:00.000Z");
    const rerunCut = at("2025-12-13T16:31:30.000Z");
    const { storePath } = await makeStorePath();
    // State as the gateway leaves it when the re-run of firstCut was itself cut: the marker says
    // "started", and lastRunAtMs still holds the first cut's start (no run finished since).
    await writeJobs(storePath, [
      dailyJob("loop", { state: { runningAtMs: rerunCut, lastRunAtMs: firstCut } }),
    ]);
    const markerPath = resolveRestartRerunPath(storePath);
    await fs.writeFile(
      markerPath,
      JSON.stringify({
        version: 1,
        jobs: { loop: { runAtMs: firstCut, streak: 1, status: "started" } },
      }),
    );

    const second = boot(storePath);
    await second.cron.start();
    expect(decisionLines()).toContain(
      "[cron] loop was interrupted by the gateway restart: running it once more",
    );
    const marker = JSON.parse(await fs.readFile(markerPath, "utf-8"));
    expect(marker.jobs.loop).toEqual({ runAtMs: rerunCut, streak: 2, status: "pending" });
    second.cron.stop();

    // The second re-run starts, and is cut too.
    const thirdCut = at("2025-12-13T16:45:00.000Z");
    await fs.writeFile(
      markerPath,
      JSON.stringify({
        version: 1,
        jobs: { loop: { runAtMs: rerunCut, streak: 2, status: "started" } },
      }),
    );
    const stored = JSON.parse(await fs.readFile(storePath, "utf-8"));
    await writeJobs(storePath, [
      { ...stored.jobs[0], state: { runningAtMs: thirdCut, lastRunAtMs: rerunCut } },
    ]);
    await fs.rm(storePath.replace(/\.json$/, "-state.json"), { force: true });
    logger.info.mockClear();
    logger.warn.mockClear();

    const third = boot(storePath);
    await third.cron.start();
    expect(decisionLines()).toContain(
      "[cron] loop was interrupted by the gateway restart: not run again (it was run again after an interruption 2 times in a row without finishing; left to the schedule)",
    );
    await vi.advanceTimersByTimeAsync(150_000);
    expect(third.enqueueSystemEvent).not.toHaveBeenCalled();
    third.cron.stop();
  });

  it("a cut after a finished run starts a new streak", async () => {
    const { storePath } = await makeStorePath();
    await writeJobs(storePath, [
      dailyJob("fresh", {
        state: {
          runningAtMs: at("2025-12-13T16:30:00.000Z"),
          lastRunAtMs: at("2025-12-12T16:00:00.000Z"),
        },
      }),
    ]);
    await fs.writeFile(
      resolveRestartRerunPath(storePath),
      JSON.stringify({
        version: 1,
        jobs: { fresh: { runAtMs: at("2025-12-11T16:00:00.000Z"), streak: 2, status: "started" } },
      }),
    );
    const { cron, enqueueSystemEvent } = boot(storePath);
    await cron.start();
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() => expect(ranTexts(enqueueSystemEvent)).toEqual(["run-fresh"]));
    cron.stop();
  });

  it("starts two re-runs 20 s apart, in the order the runs were started", async () => {
    const { storePath } = await makeStorePath();
    await writeJobs(storePath, [
      dailyJob("later", { state: { runningAtMs: at("2025-12-13T16:40:00.000Z") } }),
      dailyJob("earlier", { state: { runningAtMs: at("2025-12-13T16:20:00.000Z") } }),
    ]);
    const { cron, enqueueSystemEvent } = boot(storePath);
    await cron.start();
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() => expect(ranTexts(enqueueSystemEvent)).toEqual(["run-earlier"]));
    await vi.advanceTimersByTimeAsync(19_000);
    expect(ranTexts(enqueueSystemEvent)).toEqual(["run-earlier"]);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() =>
      expect(ranTexts(enqueueSystemEvent)).toEqual(["run-earlier", "run-later"]),
    );
    cron.stop();
  });
});
