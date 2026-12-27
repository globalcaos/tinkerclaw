import { describe, expect, it } from "vitest";
import type { CronJob } from "../types.js";
import { applyJobPatch } from "./jobs.js";
import { resolveCronJobTimeoutMs } from "./timeout-policy.js";

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  const now = Date.now();
  return {
    id: "job-1",
    name: "test",
    enabled: true,
    createdAtMs: now,
    updatedAtMs: now,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "hello" },
    delivery: { mode: "announce", channel: "telegram", to: "-1001234567890" },
    state: {},
    ...overrides,
  };
}

describe("applyJobPatch delivery merge", () => {
  it("threads explicit delivery threadId patches into delivery", () => {
    const job = makeJob();
    const patch = { delivery: { threadId: "99" } } as Parameters<typeof applyJobPatch>[1];

    applyJobPatch(job, patch);

    expect(job.delivery).toEqual({
      mode: "announce",
      channel: "telegram",
      to: "-1001234567890",
      threadId: "99",
    });
  });
});

describe("applyJobPatch main-chat payload", () => {
  function makeMainJob(): CronJob {
    return makeJob({
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "check the queue", timeoutSeconds: 1_800 },
      delivery: undefined,
    });
  }

  it("keeps the job's timeout when only the text is edited", () => {
    const job = makeMainJob();

    applyJobPatch(job, { payload: { kind: "systemEvent", text: "check both queues" } });

    expect(job.payload).toEqual({
      kind: "systemEvent",
      text: "check both queues",
      timeoutSeconds: 1_800,
    });
    expect(resolveCronJobTimeoutMs(job)).toBe(1_800_000);
  });

  it("takes an edited timeout and keeps the text", () => {
    const job = makeMainJob();

    applyJobPatch(job, { payload: { kind: "systemEvent", timeoutSeconds: 3_600 } });

    expect(job.payload).toEqual({
      kind: "systemEvent",
      text: "check the queue",
      timeoutSeconds: 3_600,
    });
  });

  it("takes the timeout when a job is moved to the main chat", () => {
    const job = makeJob({ delivery: undefined });

    applyJobPatch(job, {
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "check the queue", timeoutSeconds: 1_800 },
    });

    expect(job.payload).toEqual({
      kind: "systemEvent",
      text: "check the queue",
      timeoutSeconds: 1_800,
    });
  });

  it("adds no timeout to a job that has none", () => {
    const job = makeMainJob();
    job.payload = { kind: "systemEvent", text: "check the queue" };

    applyJobPatch(job, { payload: { kind: "systemEvent", text: "check both queues" } });

    expect(job.payload).toEqual({ kind: "systemEvent", text: "check both queues" });
    expect(job.payload).not.toHaveProperty("timeoutSeconds");
  });
});
