import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addAxis,
  deleteAxis,
  getAxisById,
  listAxes,
  updateAxis,
  validateParentDepth,
} from "./axes.js";
import { getDb } from "./db.js";
import { addTask, getTaskById } from "./tasks.js";
import { setupInMemoryConfig } from "./test-helpers.js";

describe("axes.parent_id", () => {
  let cfg: ReturnType<typeof setupInMemoryConfig>;

  beforeEach(() => {
    cfg = setupInMemoryConfig();
  });
  afterEach(() => {
    cfg.cleanup();
  });

  it("addAxis with parent_id sets the parent", () => {
    addAxis(cfg, { id: "ventures", label: "Ventures" });
    addAxis(cfg, { id: "ventures-a", label: "Project A", parent_id: "ventures" });
    const rows = listAxes(cfg);
    const child = rows.find((r) => r.id === "ventures-a");
    expect(child?.parent_id).toBe("ventures");
  });

  it("rejects nesting beyond 2 levels", () => {
    addAxis(cfg, { id: "ventures", label: "Ventures" });
    addAxis(cfg, { id: "ventures-a", label: "Project A", parent_id: "ventures" });
    expect(() =>
      addAxis(cfg, { id: "ventures-a-sub", label: "Sub", parent_id: "ventures-a" }),
    ).toThrow(/nesting beyond two levels/);
  });

  it("refuses a parent for an axis that has sub-groups, and gives one to an axis without", () => {
    addAxis(cfg, { id: "home", label: "Home" });
    addAxis(cfg, { id: "garden", label: "Garden" });
    addAxis(cfg, { id: "beds", label: "Beds", parent_id: "garden" });
    expect(() => updateAxis(cfg, { id: "garden", parent_id: "home" })).toThrow(
      /nesting beyond two levels/,
    );
    expect(getAxisById(cfg, "garden")?.parent_id).toBeNull();
    // Out of its group first, then the group may move.
    updateAxis(cfg, { id: "beds", parent_id: null });
    expect(updateAxis(cfg, { id: "garden", parent_id: "home" }).parent_id).toBe("home");
  });

  it("validateParentDepth returns true for top-level axes", () => {
    addAxis(cfg, { id: "ventures", label: "Ventures" });
    expect(validateParentDepth(cfg, "ventures")).toBe(true);
  });

  it("validateParentDepth returns false for a sub-group (already a child)", () => {
    addAxis(cfg, { id: "ventures", label: "Ventures" });
    addAxis(cfg, { id: "ventures-a", label: "Project A", parent_id: "ventures" });
    expect(validateParentDepth(cfg, "ventures-a")).toBe(false);
  });

  it("updateAxis sorts a group that is nested three deep since before the cap, inside the group it is in", () => {
    addAxis(cfg, { id: "work", label: "Work" });
    addAxis(cfg, { id: "north", label: "North", parent_id: "work" });
    getDb(cfg).exec(
      "INSERT INTO task_axis (id, label, position, parent_id, created_at, updated_at) VALUES ('cellar', 'Cellar', 10, 'north', 1, 1)",
    );
    // The page sends the parent with every drop, also when it stays the same.
    expect(updateAxis(cfg, { id: "north", position: 90, parent_id: "work" }).position).toBe(90);
    expect(updateAxis(cfg, { id: "cellar", position: 80, parent_id: "north" }).position).toBe(80);
  });
});

describe("deleteAxis never leaves a task on an axis that is gone", () => {
  let cfg: ReturnType<typeof setupInMemoryConfig>;

  beforeEach(() => {
    cfg = setupInMemoryConfig();
    addAxis(cfg, { id: "meta", label: "Meta" });
    addAxis(cfg, { id: "garden", label: "Garden" });
  });
  afterEach(() => {
    cfg.cleanup();
  });

  it("moves the tasks to meta by default", () => {
    addTask(cfg, { id: "t1", text: "water the beds", priority_axis: "garden" });
    expect(deleteAxis(cfg, "garden")).toEqual({ removed: true, reassigned: 1 });
    expect(getTaskById(cfg, "t1")?.priority_axis).toBe("meta");
  });

  it.each([
    ["garden", "garden"],
    ["meta", undefined], // the default target is the axis itself
  ])("refuses to delete %s when its tasks would stay on it", (id, reassignTo) => {
    addTask(cfg, { id: "t1", text: "water the beds", priority_axis: id });
    expect(() => deleteAxis(cfg, id, reassignTo)).toThrow(/cannot take over its own tasks/);
    expect(getAxisById(cfg, id)).not.toBeNull();
    expect(getTaskById(cfg, "t1")?.priority_axis).toBe(id);
  });

  describe("with a sub-group, which the database deletes with its group", () => {
    beforeEach(() => {
      addAxis(cfg, { id: "beds", label: "Beds", parent_id: "garden" });
      addTask(cfg, { id: "t1", text: "mow the lawn", priority_axis: "garden" });
      addTask(cfg, { id: "t2", text: "water the beds", priority_axis: "beds" });
    });

    it("moves the sub-group's tasks too", () => {
      expect(deleteAxis(cfg, "garden")).toEqual({ removed: true, reassigned: 2 });
      expect(listAxes(cfg).map((a) => a.id)).toEqual(["meta"]);
      expect(getTaskById(cfg, "t1")?.priority_axis).toBe("meta");
      expect(getTaskById(cfg, "t2")?.priority_axis).toBe("meta");
    });

    it("refuses when they have nowhere to go", () => {
      expect(() => deleteAxis(cfg, "garden", null)).toThrow(/2 tasks attached/);
      expect(() => deleteAxis(cfg, "garden", "beds")).toThrow(/cannot take over its own tasks/);
      expect(listAxes(cfg)).toHaveLength(3);
    });

    it("leaves the group and its tasks alone when only the sub-group goes", () => {
      expect(deleteAxis(cfg, "beds", "garden")).toEqual({ removed: true, reassigned: 1 });
      expect(getTaskById(cfg, "t2")?.priority_axis).toBe("garden");
    });
  });

  it("deletes meta itself when it has no tasks", () => {
    expect(deleteAxis(cfg, "meta")).toEqual({ removed: true, reassigned: 0 });
  });
});
