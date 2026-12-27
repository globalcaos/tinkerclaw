/**
 * FORK 2026-12-22: poll passes never overlap, and a poll that never answers cannot stop the rest.
 *
 * Starts the real poller subsystem (boot pass and timer) on a temp store, with fake pollers and a
 * fake clock.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveControlPanelConfig } from "../paths.js";
import { closeDb } from "../store/db.js";
import { listMetricHealth, setMetricRetired } from "../store/health.js";
import { addMetric, queryObservations, recordObservation } from "../store/observations.js";
import {
  POLLER_REGISTRY,
  pollMetricNow,
  resetPollerStateForTests,
  startPollerSubsystem,
} from "./index.js";

const SEC = 1000;
const log = { info: () => {}, warn: () => {}, debug: () => {} };

let dataDir: string;
let cfg: ReturnType<typeof resolveControlPanelConfig>;
let stop: () => void;
let polled: string[];

const start = () => {
  stop = startPollerSubsystem(cfg, log).stop;
};
const daily = (id: string, source: string) =>
  addMetric(cfg, { id, class: "SNAPSHOT", source, cadence_seconds: 86_400 });
const valuesOf = (id: string) => queryObservations(cfg, { metric_id: id }).map((o) => o.value);
const healthOf = (id: string) => listMetricHealth(cfg).find((h) => h.id === id);
const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => {
    setTimeout(() => resolve(value), ms);
  });

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 22, 12) });
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-pass-test-"));
  cfg = resolveControlPanelConfig({ dataDir });
  stop = () => {};
  polled = [];
  POLLER_REGISTRY.set("test.slow", async (args) => {
    polled.push(args);
    return await after(25 * SEC, 7);
  });
  POLLER_REGISTRY.set("test.never", async (args) => {
    polled.push(args);
    return await new Promise<number>(() => {});
  });
});

afterEach(() => {
  stop();
  vi.useRealTimers();
  closeDb();
  resetPollerStateForTests();
  for (const key of ["test.slow", "test.never", "test.late", "test.flaky"]) {
    POLLER_REGISTRY.delete(key);
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("poll passes", () => {
  it("polls and records each metric once when a pass outlasts the timer", async () => {
    for (const id of ["m1", "m2", "m3"]) {
      daily(id, `test.slow:${id}`);
    }
    start(); // three polls of 25 s; the timer fires at 60 s, during the third
    await vi.advanceTimersByTimeAsync(120 * SEC);
    expect(polled).toEqual(["m1", "m2", "m3"]);
    expect(valuesOf("m3")).toEqual([7]);
  });

  it("polls each metric once when the plugin is loaded more than once", async () => {
    daily("m1", "test.slow:m1");
    start();
    const second = startPollerSubsystem(cfg, log);
    await vi.advanceTimersByTimeAsync(30 * SEC);
    second.stop();
    expect(polled).toEqual(["m1"]);
  });

  it("fails a poll that never answers, backs off from it, and polls the metrics after it", async () => {
    daily("dead", "test.never:dead");
    daily("m1", "test.slow:m1");
    start();
    await vi.advanceTimersByTimeAsync(5 * 60 * SEC);
    expect(valuesOf("m1")).toEqual([7]);
    expect(healthOf("dead")?.reason).toBe("no answer within 45 s");
    // At boot and, after the 2 min of a first failure, once more: not on each of the 5 ticks.
    expect(polled.filter((id) => id === "dead")).toHaveLength(2);
  });

  it("does not record an answer that comes after the poll was given up", async () => {
    POLLER_REGISTRY.set("test.late", async () => await after(50 * SEC, 99));
    daily("late", "test.late:x");
    start();
    await vi.advanceTimersByTimeAsync(55 * SEC);
    expect(valuesOf("late")).toEqual([]);
    expect(healthOf("late")?.consecutiveFailures).toBe(1);
  });
});

describe("a metric that is ended while its poll is on the way", () => {
  it("gets no more point, from the timer or from the page's button", async () => {
    daily("m1", "test.slow:m1");
    start();
    await vi.advanceTimersByTimeAsync(5 * SEC);
    const asked = pollMetricNow(cfg, "m1", log).catch((err: Error) => err.message);
    setMetricRetired(cfg, "m1", Date.now());
    await vi.advanceTimersByTimeAsync(60 * SEC);
    expect(polled).toEqual(["m1", "m1"]);
    expect(valuesOf("m1")).toEqual([]);
    expect(await asked).toContain("was ended on 2026-12-22");
  });
});

describe("a point with a time in the future", () => {
  // The clock was ahead for some minutes, or `pulsepanel.record` was given a wrong time.
  const ahead = (id: string) =>
    recordObservation(cfg, { metric_id: id, value: 5, ts: Date.now() + 30 * 86_400 * SEC });

  it("does not stop the polls of its metric until that day", async () => {
    daily("m1", "test.slow:m1");
    ahead("m1");
    start();
    await vi.advanceTimersByTimeAsync(120 * SEC);
    expect(polled).toEqual(["m1"]);
  });

  it("does not make a source that fails look fine", async () => {
    daily("dead", "test.never:dead");
    ahead("dead");
    start();
    await vi.advanceTimersByTimeAsync(5 * 60 * SEC);
    expect(healthOf("dead")).toMatchObject({ state: "stale", newestTs: null });
  });
});

describe("a start with the clock far behind", () => {
  it("polls nothing until the clock is set right: no graph gets a point in the wrong year", async () => {
    const right = Date.now();
    daily("m1", "test.slow:m1");
    recordObservation(cfg, { metric_id: "m1", value: 5, ts: right - 2 * 86_400 * SEC });
    vi.setSystemTime(Date.UTC(2000, 0, 1)); // an empty clock battery
    start();
    await vi.advanceTimersByTimeAsync(90 * SEC);
    vi.setSystemTime(right); // the time service has answered
    await vi.advanceTimersByTimeAsync(120 * SEC);
    const years = queryObservations(cfg, { metric_id: "m1" }).map((o) =>
      new Date(o.ts).getFullYear(),
    );
    expect(years).toEqual([2026, 2026]);
    expect(valuesOf("m1")).toEqual([7, 5]);
  });
});

describe("the refresh button", () => {
  it("answers with an error, and says why on the graph, when the source never answers", async () => {
    daily("dead", "test.never:dead");
    const answer = pollMetricNow(cfg, "dead", log).then(
      () => "answered",
      (err: Error) => err.message,
    );
    // The page itself gives up after 60 s.
    await vi.advanceTimersByTimeAsync(59 * SEC);
    const byNow = await Promise.race([answer, Promise.resolve("still waiting")]);
    expect(byNow).toBe("no answer within 45 s");
    expect(healthOf("dead")?.reason).toBe("no answer within 45 s");
  });

  it("ends the waiting time after a failure: the next poll is one cadence away, not two minutes", async () => {
    let up = false;
    POLLER_REGISTRY.set("test.flaky", async (args) => {
      polled.push(args);
      if (!up) {
        throw new Error("down");
      }
      return 5;
    });
    daily("m1", "test.flaky:m1");
    start(); // the pass at boot fails
    await vi.advanceTimersByTimeAsync(SEC);
    up = true;
    await pollMetricNow(cfg, "m1", log);
    await vi.advanceTimersByTimeAsync(10 * 60 * SEC);
    expect(polled).toHaveLength(2);
    expect(valuesOf("m1")).toEqual([5]);
  });
});
