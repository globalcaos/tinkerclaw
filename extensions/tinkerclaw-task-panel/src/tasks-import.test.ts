/** The briefing's manifest against the tasks that exist already (docs/SPEC.md, `tasks.import`). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "./store/db.js";
import { addTask, dismissTask, getTaskById, updateTask } from "./store/tasks.js";
import { setupInMemoryConfig } from "./store/test-helpers.js";
import { importTaskManifest, type TaskManifest } from "./tasks-import.js";

let cfg: ReturnType<typeof setupInMemoryConfig>;
beforeEach(() => {
  cfg = setupInMemoryConfig();
});
afterEach(() => {
  cfg.cleanup();
});

const manifest = (
  tasks: TaskManifest["tasks"],
  over: Partial<TaskManifest> = {},
): TaskManifest => ({
  version: 2,
  pass_id: "2026-05-22.pass-1",
  tasks,
  ...over,
});

describe("importTaskManifest", () => {
  it("reopens a resolved task only when the manifest says so", () => {
    for (const id of ["t1", "t2"]) {
      addTask(cfg, { id, text: "water the beds" });
      updateTask(cfg, { id, status: "resolved" });
    }
    const result = importTaskManifest(
      cfg,
      manifest([
        { id: "t1", text: "water the beds again", force_reopen: true },
        { id: "t2", text: "water the beds again" },
      ]),
    );
    expect(result.updated).toEqual(["t1"]);
    expect(getTaskById(cfg, "t1")).toMatchObject({ status: "open", resolved_at: null });
    expect(getTaskById(cfg, "t2")).toMatchObject({ status: "resolved", text: "water the beds" });
  });

  it("drops every open briefing task the manifest left out, however many there are", () => {
    const db = getDb(cfg);
    const insert = db.prepare(
      "INSERT INTO task (id, text, status, source, created_at, updated_at) VALUES (?, 'x', ?, ?, 0, 0)",
    );
    db.transaction(() => {
      for (let i = 0; i < 510; i += 1) {
        insert.run(`b${i}`, i % 2 ? "open" : "in_progress", "briefing");
      }
      insert.run("by-hand", "open", "manual");
      insert.run("done", "resolved", "briefing");
    })();
    const result = importTaskManifest(
      cfg,
      manifest([{ id: "b0", text: "still wanted" }], { prune_missing: true }),
    );
    expect(result.dropped_missing).toHaveLength(509);
    expect(getTaskById(cfg, "b0")?.status).toBe("in_progress");
    expect(getTaskById(cfg, "b509")?.status).toBe("dropped");
    expect(getTaskById(cfg, "by-hand")?.status).toBe("open");
    expect(getTaskById(cfg, "done")?.status).toBe("resolved");
  });

  it("never reopens a dismissed task", () => {
    addTask(cfg, { id: "t1", text: "water the beds" });
    dismissTask(cfg, "t1", "not_relevant");
    const result = importTaskManifest(
      cfg,
      manifest([{ id: "t1", text: "water the beds", force_reopen: true }]),
    );
    expect(result.skipped_dismissed).toEqual([{ id: "t1", dismissal_kind: "not_relevant" }]);
    expect(getTaskById(cfg, "t1")?.status).toBe("dismissed");
  });

  it("updates a task without taking its operator and its recurrence parent away", () => {
    addTask(cfg, { id: "weekly", text: "water the beds" });
    addTask(cfg, {
      id: "t1",
      text: "water the beds",
      operator_id: "anna",
      recurrence_parent_id: "weekly",
    });
    importTaskManifest(cfg, manifest([{ id: "t1", text: "water the beds twice" }]));
    expect(getTaskById(cfg, "t1")).toMatchObject({
      text: "water the beds twice",
      operator_id: "anna",
      recurrence_parent_id: "weekly",
    });
  });
});
