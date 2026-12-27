import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importTaskManifest, type TaskManifestEntry } from "../tasks-import.js";
import { getDb } from "./db.js";
import {
  addTask,
  getProgress,
  getTaskById,
  listTasks,
  removeTask,
  rescheduleTask,
  updateTask,
} from "./tasks.js";
import { setupInMemoryConfig } from "./test-helpers.js";

let cfg: ReturnType<typeof setupInMemoryConfig>;

beforeEach(() => {
  cfg = setupInMemoryConfig();
});
afterEach(() => {
  vi.useRealTimers();
  cfg.cleanup();
});

const eventKinds = (id: string): string[] =>
  (
    getDb(cfg)
      .prepare("SELECT kind FROM task_event WHERE task_id = ? ORDER BY id")
      .all(id) as Array<{
      kind: string;
    }>
  ).map((e) => e.kind);

/** The local date `days` days from now. */
function date(days = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join("-");
}

/** A briefing the person has read, pass `n` of the day. */
const briefing = (n: number, tasks: TaskManifestEntry[], more: { prune_missing?: boolean } = {}) =>
  importTaskManifest(cfg, {
    version: 2,
    pass_id: `${date()}.pass-${n}`,
    delivered_to_user_at: Date.now(),
    tasks,
    ...more,
  });

describe("importing a task that is already in the store", () => {
  it("keeps its operator and the task it repeats", () => {
    addTask(cfg, { id: "parent", text: "every week" });
    addTask(cfg, { id: "t1", text: "a", operator_id: "op-1", recurrence_parent_id: "parent" });
    importTaskManifest(cfg, {
      version: 2,
      pass_id: "2026-05-11.pass-1",
      tasks: [{ id: "t1", text: "b" }],
    });
    expect(getTaskById(cfg, "t1")).toMatchObject({
      text: "b",
      operator_id: "op-1",
      recurrence_parent_id: "parent",
    });
    // A caller that names an operator still changes it.
    addTask(cfg, { id: "t1", text: "b", operator_id: "op-2" });
    expect(getTaskById(cfg, "t1")?.operator_id).toBe("op-2");
  });

  it("does not record a second creation", () => {
    addTask(cfg, { id: "t1", text: "a" });
    importTaskManifest(cfg, {
      version: 2,
      pass_id: "2026-05-11.pass-1",
      tasks: [{ id: "t1", text: "b" }],
    });
    expect(eventKinds("t1")).toEqual(["created", "imported"]);
  });

  it("force_reopen opens a resolved task again", () => {
    addTask(cfg, { id: "t1", text: "a" });
    updateTask(cfg, { id: "t1", status: "resolved" });
    const manifest = (force_reopen?: boolean) => ({
      version: 2 as const,
      pass_id: "2026-05-11.pass-1",
      tasks: [{ id: "t1", text: "b", force_reopen }],
    });
    expect(importTaskManifest(cfg, manifest()).updated).toEqual([]);
    expect(getTaskById(cfg, "t1")?.status).toBe("resolved");

    expect(importTaskManifest(cfg, manifest(true)).updated).toEqual(["t1"]);
    expect(getTaskById(cfg, "t1")).toMatchObject({ status: "open", resolved_at: null, text: "b" });
  });
});

describe("what the person decided about a task", () => {
  const paint = { id: "paint", text: "Buy paint" };

  it("stands where the next briefing says nothing of it: group, day, length, own data", () => {
    briefing(1, [paint]);
    const own = {
      context_md: "the blue one",
      priority_axis: "home",
      priority_rank: 7,
      due_date: date(),
      est_minutes: 90,
      hands: "user" as const,
    };
    updateTask(cfg, { id: "paint", ...own, metadata: { labels: ["shop"] } });
    briefing(2, [{ ...paint, text: "Buy the paint" }]);
    const kept = { ...own, metadata_json: JSON.stringify({ labels: ["shop"] }) };
    expect(getTaskById(cfg, "paint")).toMatchObject({ ...kept, text: "Buy the paint" });
    briefing(3, [{ ...paint, est_minutes: 30 }]);
    expect(getTaskById(cfg, "paint")).toMatchObject({ ...kept, est_minutes: 30 });
  });

  it("stands when they moved it to a later day, also against a day that the briefing names", () => {
    briefing(1, [paint, { id: "other", text: "Other" }]);
    rescheduleTask(cfg, "paint", date(7));
    expect(briefing(2, [{ ...paint, due_date: date() }]).updated).toEqual([]);
    expect(getTaskById(cfg, "paint")?.due_date).toBe(date(7));
    expect(briefing(3, [], { prune_missing: true }).dropped_missing).toEqual(["other"]);
    expect(getTaskById(cfg, "paint")?.status).toBe("open");
  });

  it("stands when they snoozed it: the day it wakes up is in its metadata", () => {
    briefing(1, [paint]);
    const metadata = { snoozed_until: date(7) };
    updateTask(cfg, { id: "paint", status: "back_burner", metadata });
    briefing(2, [{ ...paint, metadata: { gmail_thread_ids: ["abc"] } }]);
    expect(getTaskById(cfg, "paint")).toMatchObject({
      status: "back_burner",
      metadata_json: JSON.stringify(metadata),
    });
  });

  it("is not the briefing's own drop: a task it had left out comes back when it is named again", () => {
    briefing(1, [paint, { id: "other", text: "Other" }]);
    expect(briefing(2, [], { prune_missing: true }).dropped_missing).toHaveLength(2);
    updateTask(cfg, { id: "other", status: "open" });
    updateTask(cfg, { id: "other", status: "dropped", note: "no longer needed" });
    expect(briefing(3, [paint, { id: "other", text: "Other" }]).updated).toEqual(["paint"]);
    expect(getTaskById(cfg, "paint")?.status).toBe("open");
    expect(getTaskById(cfg, "other")?.status).toBe("dropped");
  });

  it("stands when they drop a task that a briefing had left out before", () => {
    briefing(1, [paint]);
    briefing(2, [], { prune_missing: true });
    updateTask(cfg, { id: "paint", note: "the shop moved" }); // says nothing about dropping it
    expect(briefing(3, [paint]).updated).toEqual(["paint"]);
    briefing(4, [], { prune_missing: true });
    updateTask(cfg, { id: "paint", status: "dropped", note: "dropped in the mail triage" }); // its card was still there
    expect(briefing(5, [paint]).updated).toEqual([]);
    expect(getTaskById(cfg, "paint")?.status).toBe("dropped");
  });

  it("stands when they deleted it: the next briefing does not bring it back", () => {
    briefing(1, [paint]);
    expect(removeTask(cfg, "paint")).toBe(true);
    expect(briefing(2, [paint])).toMatchObject({
      inserted: [],
      skipped_dismissed: [{ id: "paint", dismissal_kind: null }],
    });
    expect(listTasks(cfg)).toEqual([]);
    addTask(cfg, { id: "paint", text: "Buy paint after all" });
    expect(getTaskById(cfg, "paint")?.status).toBe("open");
  });
});

describe("a later day that a briefing gave a task, not the person", () => {
  const form = { id: "form", text: "Send the form", due_date: date(9) };

  it("is corrected by the next briefing, and the text with it", () => {
    briefing(1, [form]);
    expect(briefing(2, [{ ...form, text: "Send it", due_date: date() }]).updated).toEqual(["form"]);
    expect(getTaskById(cfg, "form")).toMatchObject({ due_date: date(), text: "Send it" });
  });

  it("does not keep the task when a complete briefing leaves it out", () => {
    briefing(1, [form]);
    expect(briefing(2, [], { prune_missing: true }).dropped_missing).toEqual(["form"]);
  });

  it("is the person's once they have changed it, in the picker or in the task itself", () => {
    briefing(1, [form, { ...form, id: "tax" }]);
    rescheduleTask(cfg, "form", date(12));
    updateTask(cfg, { id: "tax", due_date: date(5) });
    const today = { ...form, due_date: date() };
    expect(briefing(2, [today, { ...today, id: "tax" }]).updated).toEqual([]);
    expect(briefing(3, [], { prune_missing: true }).dropped_missing).toEqual([]);
    expect(getTaskById(cfg, "form")?.due_date).toBe(date(12));
    expect(getTaskById(cfg, "tax")?.due_date).toBe(date(5));
  });
});

describe("a day that the person chose, once it has come", () => {
  const form = { id: "form", text: "Send the form", due_date: "2026-12-18" }; // a Friday
  const dayOf = (id: string) => getTaskById(cfg, id)?.due_date;
  const todaysList = () => listTasks(cfg, { due_date_filter: "today" }).map((t) => t.id);
  const morningOf = (day: number) => vi.setSystemTime(new Date(2026, 11, day, 8));
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    morningOf(14);
    briefing(1, [form]);
  });

  it("stands, and the task is on that day's list, whatever day the briefings go on naming", () => {
    rescheduleTask(cfg, "form", "2026-12-16");
    morningOf(16);
    expect(briefing(1, [{ ...form, text: "Send it" }]).updated).toEqual(["form"]);
    expect(getTaskById(cfg, "form")).toMatchObject({ due_date: "2026-12-16", text: "Send it" });
    briefing(2, [form]); // nor does the one after it
    morningOf(17);
    briefing(1, [form]);
    expect(todaysList()).toEqual(["form"]);
  });

  it("stands when it is the day of the briefing itself, chosen in the picker or in the task", () => {
    briefing(2, [form, { ...form, id: "tax" }]);
    rescheduleTask(cfg, "form", date());
    updateTask(cfg, { id: "tax", due_date: date() });
    briefing(3, [form, { ...form, id: "tax" }]);
    expect([dayOf("form"), dayOf("tax")]).toEqual([date(), date()]);
  });

  it("stands when they took the day away, or made the task with a day", () => {
    updateTask(cfg, { id: "form", due_date: null });
    addTask(cfg, { id: "own", text: "Buy paint", due_date: date() });
    briefing(2, [form, { ...form, id: "own" }]);
    expect([dayOf("form"), dayOf("own")]).toEqual([null, date()]);
  });

  it("stands against a complete briefing that leaves the task out", () => {
    briefing(2, [form, { ...form, id: "tax", due_date: "2026-12-16" }]);
    rescheduleTask(cfg, "form", "2026-12-16");
    morningOf(16);
    expect(briefing(1, [], { prune_missing: true }).dropped_missing).toEqual(["tax"]);
    expect(todaysList()).toContain("form");
    expect(getTaskById(cfg, "form")?.status).toBe("open");
  });

  // "Snooze until tomorrow" takes the day off the card in the same call.
  it("was not chosen when a snooze took it away: awake again, the task gets its deadline back", () => {
    updateTask(cfg, { id: "form", status: "back_burner", due_date: null });
    morningOf(15);
    updateTask(cfg, { id: "form", status: "open" });
    expect(dayOf("form")).toBeNull();
    briefing(1, [form]);
    expect(dayOf("form")).toBe("2026-12-18");
    expect(briefing(2, [], { prune_missing: true }).dropped_missing).toEqual(["form"]);
  });

  it("CONTROL: stays theirs when a snooze took it away: no briefing sets the old deadline back, or drops it", () => {
    rescheduleTask(cfg, "form", "2026-12-16");
    morningOf(16);
    updateTask(cfg, { id: "form", status: "back_burner", due_date: null });
    morningOf(17);
    updateTask(cfg, { id: "form", status: "open" });
    briefing(1, [form]);
    expect(dayOf("form")).toBeNull();
    expect(briefing(2, [], { prune_missing: true }).dropped_missing).toEqual([]);
  });

  // Until 2026-12-22 every briefing set the day back and noted nothing: the last note is the person's, the day is not.
  it("is not theirs when a briefing had already set it back in an older version of the panel", () => {
    rescheduleTask(cfg, "form", "2026-12-16");
    getDb(cfg).prepare("UPDATE task SET due_date = '2026-12-18' WHERE id = 'form'").run();
    morningOf(18);
    briefing(1, [{ ...form, due_date: "2026-12-21" }]);
    expect(dayOf("form")).toBe("2026-12-21");
    expect(briefing(2, [], { prune_missing: true }).dropped_missing).toEqual(["form"]);
  });

  it("CONTROL: is over when a briefing opens the done task again: that is a new round", () => {
    rescheduleTask(cfg, "form", "2026-12-16");
    updateTask(cfg, { id: "form", status: "resolved" });
    morningOf(17);
    briefing(1, [{ ...form, due_date: "2026-12-25", force_reopen: true }]);
    expect(getTaskById(cfg, "form")).toMatchObject({ status: "open", due_date: "2026-12-25" });
    briefing(2, [{ ...form, due_date: "2026-12-24" }]);
    expect(dayOf("form")).toBe("2026-12-24");
  });

  it("CONTROL: a briefing gives a day to a task that has none, and may change that day", () => {
    addTask(cfg, { id: "own", text: "Call the dentist" });
    briefing(2, [{ id: "own", text: "Call the dentist", due_date: date() }]);
    briefing(3, [{ id: "own", text: "Call the dentist", due_date: "2026-12-15" }]);
    briefing(4, [{ id: "own", text: "Call the dentist" }]); // names no day
    briefing(5, [{ id: "own", text: "Call the dentist", due_date: "2026-12-16" }]);
    expect(dayOf("own")).toBe("2026-12-16");
  });

  it("CONTROL: in a store that did not note who set a day, a day that has come is the briefing's", () => {
    morningOf(18);
    getDb(cfg).prepare(`UPDATE task_event SET payload_json = '{"source":"briefing"}'`).run();
    briefing(1, [{ ...form, due_date: "2026-12-21" }]);
    expect(dayOf("form")).toBe("2026-12-21");
  });
});

describe("a snoozed task on a board with many done ones", () => {
  // The page wakes a snoozed task from the list it fetches, 500 rows at most. Behind the done ones it fell off the end.
  it("is in the list before them", () => {
    for (const id of ["a", "b", "c"]) {
      addTask(cfg, { id, text: id });
      updateTask(cfg, { id, status: "resolved" });
    }
    addTask(cfg, { id: "passport", text: "Renew the passport" });
    updateTask(cfg, { id: "passport", status: "back_burner" });
    addTask(cfg, { id: "now", text: "Now" });
    expect(
      listTasks(cfg, { limit: 3 })
        .map((t) => t.id)
        .slice(0, 2),
    ).toEqual(["now", "passport"]);
  });
});

describe("updateTask with a note and nothing else", () => {
  it("keeps the note in the task's history", () => {
    addTask(cfg, { id: "t1", text: "a" });
    updateTask(cfg, { id: "t1", note: "called, no answer" });
    expect(
      getDb(cfg).prepare("SELECT kind, payload_json FROM task_event WHERE kind = 'note'").all(),
    ).toEqual([{ kind: "note", payload_json: JSON.stringify({ note: "called, no answer" }) }]);
    updateTask(cfg, { id: "t1" });
    expect(eventKinds("t1")).toEqual(["created", "note"]);
  });
});

describe("getProgress without a pass id", () => {
  const morning = ["a", "b", "c", "d", "e"].map((id) => ({ id, text: id }));
  const doneOf = () => {
    const { numerator, denominator } = getProgress(cfg);
    return [numerator, denominator];
  };
  beforeEach(() => {
    briefing(1, morning);
    for (const id of ["a", "b", "c"]) {
      updateTask(cfg, { id, status: "resolved" });
    }
  });

  it("goes on counting the morning's tasks after a second briefing on the same day", () => {
    expect(doneOf()).toEqual([3, 5]);
    briefing(2, []);
    expect(doneOf()).toEqual([3, 5]);
    // Names an open one again and brings one more.
    briefing(3, [morning[4], { id: "new", text: "new" }]);
    expect(doneOf()).toEqual([3, 6]);
    expect(getProgress(cfg).pass_id).toBe(`${date()}.pass-3`);
    expect(getProgress(cfg, `${date()}.pass-3`)).toMatchObject({ numerator: 0, denominator: 2 });
  });

  it("does not count a briefing that nobody has read", () => {
    importTaskManifest(cfg, {
      version: 2,
      pass_id: `${date()}.pass-2`,
      tasks: [...morning, { id: "unread", text: "unread" }],
    });
    expect(doneOf()).toEqual([3, 5]);
    briefing(2, [...morning, { id: "unread", text: "unread" }]);
    expect(doneOf()).toEqual([3, 6]);
  });
});
