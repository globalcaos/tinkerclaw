// FORK 2026-12-22 (bug-log `unread-calendar-called-free`): a day is free when the calendar was read and holds nothing for
// it, not when nobody could read the calendar. The page's own functions, lifted out of app.ts; all data is invented.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { beforeEach, describe, expect, it } from "vitest";

const srcRoot = ["tinker-ui/src", "src"]
  .map((p) => join(process.cwd(), p))
  .find((p) => existsSync(join(p, "app.ts")))!;
const APP = readFileSync(join(srcRoot, "app.ts"), "utf8");

/** One function of the exec panel, which sits two spaces deep. */
function lift(signature: string, end = "\n  }\n"): string {
  const start = APP.indexOf(signature);
  if (start < 0) {
    throw new Error(`${signature} moved or was renamed`);
  }
  return APP.slice(start, APP.indexOf(end, start) + end.length);
}

type Task = { id: string; text: string; status: string; due_date: null; est_minutes: number };
type Reply = {
  events: unknown[];
  sync?: { ok: boolean; error?: string };
  read_at?: number | null;
};

const HOUR = 3_600_000;
const paint: Task = {
  id: "t1",
  text: "Buy paint",
  status: "open",
  due_date: null,
  est_minutes: 48,
};

/** The two functions on a board with `tasks`, where `answer` stands for the calendar of the gateway. */
function page(tasks: Task[], answer: () => Promise<Reply>) {
  const js = ts.transpileModule(
    [
      "let execReschedulePickerEl = null;",
      lift("  const EXEC_WORKDAY_MINUTES", ";\n"),
      lift("  function formatHHMM("),
      lift("  function execDayAndTime("),
      lift("  function closeExecReschedulePicker("),
      lift("  async function openExecReschedulePicker("),
      lift("  async function loadExecBusyChip("),
      "return { openExecReschedulePicker, loadExecBusyChip };",
    ].join("\n"),
    { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } },
  ).outputText;
  const scope = {
    execLastTasks: tasks,
    req: (method: string) =>
      method === "control-panel.calendar.list" ? answer() : Promise.resolve({}),
    bpErrMsg: (err: { message: string }) => err.message,
    formatEstHours: (m: number) => `${m / 60}h`,
    escapeHtml: (s: string) => s,
    escapeExecAttr: (s: string) => s,
    loadExecTasks: async () => {},
  };
  return new Function(...Object.keys(scope), js)(...Object.values(scope)) as {
    openExecReschedulePicker: (id: string) => Promise<void>;
    loadExecBusyChip: () => Promise<void>;
  };
}

beforeEach(() => {
  document.body.innerHTML = '<span id="exec-busy-inline"></span>';
});

describe("the reschedule window", () => {
  const windows = () => document.querySelectorAll<HTMLElement>(".exec-rsch-backdrop");
  /** Today; no other task is on the board, so only the calendar can fill it. */
  const today = () => document.querySelector(".exec-rsch-today .exec-rsch-pct")!.textContent;
  const head = () => document.querySelector(".exec-rsch-header")!.textContent.replace(/\s+/g, " ");

  it("is there at once, and calls a day free only after the calendar was read", async () => {
    let answer!: (r: Reply) => void;
    const opened = page([paint], () => new Promise((r) => (answer = r))).openExecReschedulePicker(
      "t1",
    );
    expect(windows()).toHaveLength(1);
    expect(today()).not.toBe("free");
    expect(head()).toContain("Reading the calendar");
    answer({ events: [], sync: { ok: true }, read_at: Date.now() });
    await opened;
    expect(today()).toBe("free");
    expect(head()).not.toContain("alendar");
  });

  it("says that the calendar could not be read, and why, and calls no day free", async () => {
    let reply = async (): Promise<Reply> => ({
      events: [],
      sync: { ok: false, error: "spawn gog ENOENT" },
      read_at: new Date(2026, 11, 1, 9, 30).getTime(),
    });
    const { openExecReschedulePicker } = page([paint], () => reply());
    await openExecReschedulePicker("t1");
    expect(today()).toBe("?");
    expect(head()).toMatch(/could not be read \(spawn gog ENOENT\).*since 1 Dec 09:30/);
    // Also when the gateway itself refuses.
    reply = () => Promise.reject({ message: "unknown method" });
    await openExecReschedulePicker("t1");
    expect(today()).toBe("?");
    expect(head()).toMatch(/could not be read \(unknown method\)/);
  });

  it("calls a day free, without a warning, when the calendar is switched off in the settings", async () => {
    await page([paint], async () => ({ events: [] })).openExecReschedulePicker("t1");
    expect(today()).toBe("free");
    expect(head()).not.toContain("alendar");
  });

  it("can be closed after a second click while the calendar is still being read", async () => {
    const waiting: Array<(r: Reply) => void> = [];
    const { openExecReschedulePicker } = page([paint], () => new Promise((r) => waiting.push(r)));
    const clicks = [openExecReschedulePicker("t1"), openExecReschedulePicker("t1")];
    waiting.forEach((answer) => answer({ events: [], sync: { ok: true } }));
    await Promise.all(clicks);
    document.querySelector<HTMLElement>(".exec-rsch-cancel")!.click();
    expect(windows()).toHaveLength(0);
  });
});

describe("the load of today in the header of the tasks", () => {
  const chip = async (tasks: Task[], reply: () => Promise<Reply>) => {
    await page(tasks, reply).loadExecBusyChip();
    return document.getElementById("exec-busy-inline")!;
  };
  const read = (hoursAgo: number | null) => async () => ({
    events: [],
    read_at: hoursAgo === null ? null : Date.now() - hoursAgo * HOUR,
  });

  it("is free when the calendar was read today and holds nothing", async () => {
    expect((await chip([], read(2))).textContent).toBe("📊 free");
    expect((await chip([paint], read(2))).textContent).toBe("📊 10%");
    // The gateway sends no time when no calendar is configured.
    expect((await chip([], async () => ({ events: [] }))).textContent).toBe("📊 free");
  });

  it("says that the calendar is missing when nobody has read it for days, or ever", async () => {
    const old = await chip([], read(21 * 24));
    expect(old.textContent).toBe("📊 calendar?");
    expect(old.dataset.tier).not.toBe("free");
    expect(old.title).toContain("The calendar was last read on");
    expect((await chip([paint], read(null))).textContent).toBe("📊 10% + calendar?");
    expect((await chip([], () => Promise.reject({ message: "no such table" }))).textContent).toBe(
      "📊 calendar?",
    );
  });
});
