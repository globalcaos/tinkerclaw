/**
 * FORK 2026-11-21 — a metric that stops is shown as stopped.
 *
 * Drives the real poll pass (`tick`) against a temp store with fake pollers and
 * checks the three outputs: the health the graph header reads, the per-metric
 * alert_state, and the single owner task on the shared task list.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveControlPanelConfig } from "../paths.js";
import { PollerNotConfiguredError } from "../pollers/credentials.js";
import { POLLER_REGISTRY, resetPollerStateForTests, tick } from "../pollers/index.js";
import { closeDb, getDb } from "./db.js";
import {
  evaluateHealth,
  listMetricHealth,
  sanitizeReason,
  setMetricRetired,
  STALE_TASK_ID,
  syncStaleAlert,
} from "./health.js";
import { addMetric, recordObservation } from "./observations.js";

const DAY = 86_400_000;
const log = { info: () => {}, warn: () => {}, debug: () => {} };
let tmpDirs: string[] = [];
let pollerKeys: string[] = [];

function freshConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-health-test-"));
  tmpDirs.push(dataDir);
  // The task table belongs to the task panel; create it here the way it would exist on a real host.
  const cfg = resolveControlPanelConfig({ dataDir, manageTaskSchema: true });
  getDb(cfg);
  return cfg;
}

function fakePoller(key: string, fn: (args: string) => Promise<number>) {
  POLLER_REGISTRY.set(key, fn);
  pollerKeys.push(key);
}

function addDaily(cfg: ReturnType<typeof freshConfig>, id: string, source: string) {
  addMetric(cfg, { id, class: "SNAPSHOT", source, cadence_seconds: 86400 });
}

function staleTasks(cfg: ReturnType<typeof freshConfig>) {
  return getDb(cfg)
    .prepare(
      `SELECT id, status, text, context_md, updated_at FROM task WHERE source = 'pulse-panel'`,
    )
    .all() as Array<{
    id: string;
    status: string;
    text: string;
    context_md: string;
    updated_at: number;
  }>;
}

function healthOf(cfg: ReturnType<typeof freshConfig>, id: string) {
  return listMetricHealth(cfg).find((h) => h.id === id)!;
}

afterEach(() => {
  vi.useRealTimers();
  closeDb();
  resetPollerStateForTests();
  for (const k of pollerKeys) {
    POLLER_REGISTRY.delete(k);
  }
  pollerKeys = [];
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  tmpDirs = [];
});

describe("metric health", () => {
  it("a healthy metric has no marker and raises no task", async () => {
    const cfg = freshConfig();
    fakePoller("test.ok", async () => 7);
    addDaily(cfg, "graph.ok", "test.ok:x");
    await tick(cfg, log, { forceMissingOnly: false });

    const h = healthOf(cfg, "graph.ok");
    expect(h.state).toBe("ok");
    expect(h.reason).toBeNull();
    expect(h.lastSuccessTs).not.toBeNull();
    expect(staleTasks(cfg)).toHaveLength(0);
  });

  it("a stale metric shows the poller's reason and raises exactly one task, once", async () => {
    const cfg = freshConfig();
    fakePoller("test.nocred", async () => {
      throw new PollerNotConfiguredError(
        'pulse-panel: no credential configured for "youtubeApiKeyFile" — set plugins.x.credentials.youtubeApiKeyFile',
      );
    });
    addDaily(cfg, "graph.a", "test.nocred:a");
    addDaily(cfg, "graph.b", "test.nocred:b");
    recordObservation(cfg, { metric_id: "graph.a", value: 1, ts: Date.now() - 10 * DAY });
    recordObservation(cfg, { metric_id: "graph.b", value: 1, ts: Date.now() - 4 * DAY });

    await tick(cfg, log, { forceMissingOnly: false });

    const a = healthOf(cfg, "graph.a");
    expect(a.state).toBe("stale");
    expect(a.reason).toBe(
      'no credential configured for "youtubeApiKeyFile" — set plugins.x.credentials.youtubeApiKeyFile',
    );
    expect(a.consecutiveFailures).toBe(1);
    const tasks = staleTasks(cfg);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: STALE_TASK_ID, status: "open" });
    expect(tasks[0].text).toBe("Pulse: 2 graph lines have stopped updating");
    expect(tasks[0].context_md).toContain("`graph.a`: no data since");

    // Next pass (and next day): still one task, untouched, so nothing re-notifies.
    resetPollerStateForTests();
    await tick(cfg, log, { forceMissingOnly: false });
    expect(syncStaleAlert(cfg, Date.now() + DAY / 2).task).toBe("unchanged");
    const again = staleTasks(cfg);
    expect(again).toHaveLength(1);
    expect(again[0].updated_at).toBe(tasks[0].updated_at);
  });

  it("recovery clears the marker and resolves the task", async () => {
    const cfg = freshConfig();
    let fail = true;
    fakePoller("test.flaky", async () => {
      if (fail) {
        throw new Error("HTTP 500 from upstream");
      }
      return 3;
    });
    addDaily(cfg, "graph.flaky", "test.flaky:x");
    recordObservation(cfg, { metric_id: "graph.flaky", value: 1, ts: Date.now() - 5 * DAY });
    await tick(cfg, log, { forceMissingOnly: false });
    expect(healthOf(cfg, "graph.flaky").state).toBe("stale");
    expect(staleTasks(cfg)[0].status).toBe("open");

    fail = false;
    resetPollerStateForTests();
    await tick(cfg, log, { forceMissingOnly: false });

    const h = healthOf(cfg, "graph.flaky");
    expect(h.state).toBe("ok");
    expect(h.reason).toBeNull();
    expect(h.consecutiveFailures).toBe(0);
    expect(staleTasks(cfg)[0].status).toBe("resolved");
    const alert = getDb(cfg)
      .prepare(`SELECT status FROM alert_state WHERE metric_id = 'graph.flaky'`)
      .get() as { status: string };
    expect(alert.status).toBe("green");
  });

  it("a retired metric is not polled, shows 'ended', and never alarms", async () => {
    const cfg = freshConfig();
    const poller = vi.fn(async () => {
      throw new Error(
        'localstate: clawhub-catalog.json#skills.gone.downloads — missing at "downloads"',
      );
    });
    fakePoller("test.gone", poller);
    addDaily(cfg, "graph.gone", "test.gone:x");
    recordObservation(cfg, { metric_id: "graph.gone", value: 9, ts: Date.now() - 30 * DAY });
    const endedAt = Date.now() - 29 * DAY;
    expect(setMetricRetired(cfg, "graph.gone", endedAt)).toBe(true);

    await tick(cfg, log, { forceMissingOnly: false });

    expect(poller).not.toHaveBeenCalled();
    const h = healthOf(cfg, "graph.gone");
    expect(h.state).toBe("ended");
    expect(h.retiredAt).toBe(endedAt);
    expect(staleTasks(cfg)).toHaveLength(0);
  });

  it("a dismissed task stays closed until another metric turns stale", async () => {
    const cfg = freshConfig();
    fakePoller("test.down", async () => {
      throw new Error("down");
    });
    addDaily(cfg, "graph.one", "test.down:1");
    recordObservation(cfg, { metric_id: "graph.one", value: 1, ts: Date.now() - 5 * DAY });
    await tick(cfg, log, { forceMissingOnly: false });
    getDb(cfg).prepare(`UPDATE task SET status = 'dismissed' WHERE id = ?`).run(STALE_TASK_ID);

    expect(syncStaleAlert(cfg).task).toBe("unchanged");
    expect(staleTasks(cfg)[0].status).toBe("dismissed");

    addDaily(cfg, "graph.two", "test.down:2");
    recordObservation(cfg, { metric_id: "graph.two", value: 1, ts: Date.now() - 5 * DAY });
    resetPollerStateForTests();
    await tick(cfg, log, { forceMissingOnly: false });
    const t = staleTasks(cfg)[0];
    expect(t.status).toBe("open");
    expect(t.text).toBe("Pulse: 2 graph lines have stopped updating");
  });

  it("never creates the task panel's table", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulse-health-test-"));
    tmpDirs.push(dataDir);
    const cfg = resolveControlPanelConfig({ dataDir });
    addDaily(cfg, "graph.x", "test.none:x");
    recordObservation(cfg, { metric_id: "graph.x", value: 1, ts: Date.now() - 9 * DAY });
    expect(syncStaleAlert(cfg).task).toBe("no-task-table");
    expect(healthOf(cfg, "graph.x").state).toBe("stale");
  });
});

describe("staleness rule", () => {
  const base = {
    id: "m",
    class: "SNAPSHOT",
    retired_at: null,
    last_success_ts: null,
    last_error: null,
    last_error_ts: null,
    consecutive_failures: 0,
  };
  const now = 100 * DAY;

  it("uses 3× the metric's cadence", () => {
    const sixHours = 6 * 3600;
    expect(
      evaluateHealth({ ...base, cadence_seconds: sixHours, newest_ts: now - 17 * 3600_000 }, now)
        .state,
    ).toBe("ok");
    expect(
      evaluateHealth({ ...base, cadence_seconds: sixHours, newest_ts: now - 19 * 3600_000 }, now)
        .state,
    ).toBe("stale");
  });

  it("does not watch LIVE metrics, which nobody polls", () => {
    expect(
      evaluateHealth(
        { ...base, class: "LIVE", cadence_seconds: null, newest_ts: now - 90 * DAY },
        now,
      ).state,
    ).toBe("unwatched");
  });

  it("an old error is not a reason once a later poll succeeded", () => {
    const h = evaluateHealth(
      {
        ...base,
        cadence_seconds: 86400,
        newest_ts: now - DAY,
        last_error: "boom",
        last_error_ts: now - 3 * DAY,
        last_success_ts: now - DAY,
        consecutive_failures: 0,
      },
      now,
    );
    expect(h.reason).toBeNull();
  });
});

describe("sanitizeReason", () => {
  it("drops the plugin prefix and masks anything credential-shaped", () => {
    expect(sanitizeReason("pulse-panel: HTTP 401 Authorization: Bearer ghp_abc123")).toBe(
      "HTTP 401 Authorization: Bearer …",
    );
    expect(sanitizeReason("GET /v3/channels?key=AIzaSyD-not-a-real-key failed")).toBe(
      "GET /v3/channels?key=… failed",
    );
    expect(sanitizeReason(`blob ${"x".repeat(40)} end`)).toBe("blob … end");
    expect(sanitizeReason("a".repeat(10) + " " + "word ".repeat(80)).length).toBeLessThanOrEqual(
      200,
    );
  });
});
