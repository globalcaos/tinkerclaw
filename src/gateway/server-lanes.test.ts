import { afterEach, describe, expect, it } from "vitest";
import { resolveSessionsMaxConcurrent } from "../config/agent-limits.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  enqueueCommandInLane,
  LanePriority,
  resetCommandQueueStateForTest,
} from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import { applyGatewayLaneConcurrency } from "./server-lanes.js";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("applyGatewayLaneConcurrency", () => {
  afterEach(() => {
    resetCommandQueueStateForTest();
  });

  // FORK 2026-12-11: two slots of the shared sessions lane wait for the owner's chats.
  it("keeps two sessions-lane slots for owner runs", async () => {
    applyGatewayLaneConcurrency({} as OpenClawConfig);
    const cap = resolveSessionsMaxConcurrent({} as OpenClawConfig);
    const release = createDeferred<void>();
    let started = 0;
    let ownerStarted = false;
    const background = Array.from({ length: cap }, () =>
      enqueueCommandInLane(
        CommandLane.Sessions,
        async () => {
          started += 1;
          await release.promise;
        },
        { priority: LanePriority.Background, warnAfterMs: 10_000 },
      ),
    );
    expect(started).toBe(cap - 2);
    const owner = enqueueCommandInLane(
      CommandLane.Sessions,
      async () => {
        ownerStarted = true;
        await release.promise;
      },
      { priority: LanePriority.Owner, warnAfterMs: 10_000 },
    );
    expect(ownerStarted).toBe(true);
    release.resolve();
    await Promise.all([...background, owner]);
    expect(started).toBe(cap);
  });

  it("applies cron maxConcurrentRuns to the cron-nested lane used by cron agent turns", async () => {
    applyGatewayLaneConcurrency({ cron: { maxConcurrentRuns: 2 } } as OpenClawConfig);

    let activeRuns = 0;
    let peakActiveRuns = 0;
    const bothRunsStarted = createDeferred<void>();
    const releaseRuns = createDeferred<void>();

    const run = async () => {
      activeRuns += 1;
      peakActiveRuns = Math.max(peakActiveRuns, activeRuns);
      if (peakActiveRuns >= 2) {
        bothRunsStarted.resolve();
      }
      try {
        await releaseRuns.promise;
      } finally {
        activeRuns -= 1;
      }
    };

    const first = enqueueCommandInLane(CommandLane.CronNested, run, { warnAfterMs: 10_000 });
    const second = enqueueCommandInLane(CommandLane.CronNested, run, { warnAfterMs: 10_000 });
    const timeout = setTimeout(() => {
      bothRunsStarted.reject(
        new Error("timed out waiting for nested cron work to run in parallel"),
      );
    }, 250);

    try {
      await bothRunsStarted.promise;
      expect(peakActiveRuns).toBe(2);
    } finally {
      clearTimeout(timeout);
      releaseRuns.resolve();
      await Promise.all([first, second]);
    }
  });

  it("keeps the shared nested lane at its default concurrency", async () => {
    applyGatewayLaneConcurrency({ cron: { maxConcurrentRuns: 2 } } as OpenClawConfig);

    let startedRuns = 0;
    const releaseRuns = createDeferred<void>();
    const run = async () => {
      startedRuns += 1;
      await releaseRuns.promise;
    };

    const first = enqueueCommandInLane(CommandLane.Nested, run, { warnAfterMs: 10_000 });
    const second = enqueueCommandInLane(CommandLane.Nested, run, { warnAfterMs: 10_000 });
    await Promise.resolve();

    expect(startedRuns).toBe(1);

    releaseRuns.resolve();
    await Promise.all([first, second]);
  });

  it("defaults the sessions lane to parallel embedded session runs", async () => {
    applyGatewayLaneConcurrency({} as OpenClawConfig);

    let activeRuns = 0;
    let peakActiveRuns = 0;
    const bothRunsStarted = createDeferred<void>();
    const releaseRuns = createDeferred<void>();

    const run = async () => {
      activeRuns += 1;
      peakActiveRuns = Math.max(peakActiveRuns, activeRuns);
      if (peakActiveRuns >= 2) {
        bothRunsStarted.resolve();
      }
      try {
        await releaseRuns.promise;
      } finally {
        activeRuns -= 1;
      }
    };

    const first = enqueueCommandInLane(CommandLane.Sessions, run, { warnAfterMs: 10_000 });
    const second = enqueueCommandInLane(CommandLane.Sessions, run, { warnAfterMs: 10_000 });
    const timeout = setTimeout(() => {
      bothRunsStarted.reject(
        new Error("timed out waiting for embedded session runs to run in parallel"),
      );
    }, 250);

    try {
      await bothRunsStarted.promise;
      expect(peakActiveRuns).toBe(2);
    } finally {
      clearTimeout(timeout);
      releaseRuns.resolve();
      await Promise.all([first, second]);
    }
  });

  it("applies configured sessions maxConcurrent to the sessions lane", async () => {
    applyGatewayLaneConcurrency({
      agents: { defaults: { sessions: { maxConcurrent: 1 } } },
    } as OpenClawConfig);

    let startedRuns = 0;
    const releaseRuns = createDeferred<void>();
    const run = async () => {
      startedRuns += 1;
      await releaseRuns.promise;
    };

    const first = enqueueCommandInLane(CommandLane.Sessions, run, { warnAfterMs: 10_000 });
    const second = enqueueCommandInLane(CommandLane.Sessions, run, { warnAfterMs: 10_000 });
    await Promise.resolve();

    expect(startedRuns).toBe(1);

    releaseRuns.resolve();
    await Promise.all([first, second]);
  });
});
