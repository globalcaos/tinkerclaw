import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plan } from "openclaw/plugin-sdk/fork-prefrontal-schema";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
/**
 * Writers of one plan that overlap: steps of a parallel group, a step and a close, two closes, another process, and a
 * process that died inside a write. All on the real store in a temp folder. Two instances stand for two registrations of
 * the plugin in one process.
 */
import { PlanLostError, PlanStore } from "../plan-store.js";

const KEY = "agent:main:main";

describe("PlanStore: overlapping writers", () => {
  let dir: string;
  let mutations: Array<Plan | null>;
  let a: PlanStore;
  let b: PlanStore;

  const newStore = () =>
    new PlanStore({
      rootDir: dir,
      onMutation: (_key, plan) => void mutations.push(plan && structuredClone(plan)),
    });
  const seed = (runId: string, titles = ["Left", "Right"]) =>
    a.set({ sessionKey: KEY, intent: "i", runId, steps: titles.map((title) => ({ title })) });
  const liveFiles = () => fs.readdirSync(dir).filter((f) => f !== "archive");
  const archived = (): string[] => {
    const root = path.join(dir, "archive");
    if (!fs.existsSync(root)) {
      return [];
    }
    return fs
      .readdirSync(root)
      .flatMap((day) => fs.readdirSync(path.join(root, day)).map((f) => path.join(root, day, f)));
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-plan-race-"));
    mutations = [];
    a = newStore();
    b = newStore();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps both results when two steps are written at the same moment", async () => {
    for (let round = 0; round < 50; round++) {
      await seed(`r${round}`);
      mutations = [];
      await Promise.all([
        a.step({ sessionKey: KEY, stepIndex: 0, status: "done", note: "left", output: { n: 1 } }),
        b.step({ sessionKey: KEY, stepIndex: 1, status: "done", note: "right", output: { n: 2 } }),
      ]);
      const plan = await a.get(KEY);
      expect(plan?.steps.map((s) => [s.status, s.note, s.output])).toEqual([
        ["done", "left", { n: 1 }],
        ["done", "right", { n: 2 }],
      ]);
      // one report per write, and the last report is what the file says
      expect(mutations).toHaveLength(2);
      expect(mutations[1]?.steps.map((s) => s.note)).toEqual(["left", "right"]);
    }
  });

  it("archives what a step wrote just before the close, and refuses one that comes after it", async () => {
    for (let round = 0; round < 20; round++) {
      await seed(`before-${round}`);
      const [, closed] = await Promise.all([
        a.step({ sessionKey: KEY, stepIndex: 0, status: "done", note: "left" }),
        b.close({ sessionKey: KEY, status: "done" }),
      ]);
      expect(fs.readFileSync(closed.archivedTo, "utf-8")).toContain("left");
      expect(liveFiles()).toEqual([]);

      await seed(`after-${round}`);
      const [, late] = await Promise.allSettled([
        a.close({ sessionKey: KEY, status: "done" }),
        b.step({ sessionKey: KEY, stepIndex: 0, status: "done", note: "late" }),
      ]);
      expect(late).toMatchObject({ status: "rejected", reason: { message: /no plan/ } });
      expect(liveFiles()).toEqual([]);
    }
  });

  it("archives once when two closes meet; the second fails with no plan", async () => {
    await seed("r1");
    mutations = [];
    const results = await Promise.allSettled([
      a.close({ sessionKey: KEY, status: "done" }),
      b.close({ sessionKey: KEY, status: "aborted" }),
    ]);
    expect(results[0].status).toBe("fulfilled");
    expect(results[1]).toMatchObject({ status: "rejected", reason: { message: /no plan/ } });
    expect(archived()).toHaveLength(1);
    expect(fs.readFileSync(archived()[0], "utf-8")).toContain("status: done");
    expect(mutations).toEqual([null]);
  });

  it("keeps both plans when a turn that is tried again makes a second one with its run id", async () => {
    for (const note of ["of the first try", "of the second try", "of the third try"]) {
      await seed("turn-1");
      await a.step({ sessionKey: KEY, stepIndex: 0, status: "done", note });
      const { archivedTo } = await a.close({ sessionKey: KEY, status: "done" });
      expect(fs.readFileSync(archivedTo, "utf-8")).toContain(note);
    }
    expect(archived()).toHaveLength(3);
  });

  it("counts a plan as closed when its close stops on the way to the archive", async () => {
    await seed("r1");
    const root = path.join(dir, "archive");
    fs.writeFileSync(root, "in the way");
    const close = () => a.close({ sessionKey: KEY, status: "done", runId: "r1" });
    await expect(close()).rejects.toThrow();
    expect(await a.get(KEY)).toBeNull();
    await expect(a.step({ sessionKey: KEY, stepIndex: 0, status: "done" })).rejects.toThrow(
      /no plan/,
    );
    // a second close finishes the work
    fs.rmSync(root);
    await close();
    expect(liveFiles()).toEqual([]);
    expect(archived()).toHaveLength(1);
  });

  it("refuses every call of a run whose plan was replaced, and leaves the newer plan alone", async () => {
    await seed("older");
    await seed("newer");
    const file = a.filePathPublic(KEY);
    const newer = fs.readFileSync(file, "utf-8");
    const older = { runId: "older" };
    const calls = await Promise.allSettled([
      a.get(KEY, older),
      a.step({ sessionKey: KEY, stepIndex: 0, status: "done", ...older }),
      a.setStatus(KEY, "aborted", older),
      a.close({ sessionKey: KEY, status: "done", ...older }),
    ]);
    for (const call of calls) {
      expect(call).toMatchObject({ status: "rejected", reason: expect.any(PlanLostError) });
    }
    expect(fs.readFileSync(file, "utf-8")).toBe(newer);
    expect(archived()).toEqual([]);

    const own = { runId: "newer" };
    await a.step({ sessionKey: KEY, stepIndex: 0, status: "done", ...own });
    await a.setStatus(KEY, "blocked-awaiting-input", own);
    expect((await a.get(KEY, own))?.steps[0].status).toBe("done");
    await a.close({ sessionKey: KEY, status: "done", ...own });
    expect(archived()).toHaveLength(1);
    // the run itself has no plan any more either
    for (const call of [
      a.get(KEY, own),
      a.step({ sessionKey: KEY, stepIndex: 1, status: "done", ...own }),
      a.setStatus(KEY, "in_progress", own),
      a.close({ sessionKey: KEY, status: "aborted", ...own }),
    ]) {
      await expect(call).rejects.toThrow(PlanLostError);
    }
    expect(await a.get(KEY)).toBeNull();
  });

  it("refuses a step that was on its way when the newer plan came", async () => {
    await seed("older");
    const [, late] = await Promise.allSettled([
      seed("newer"),
      b.step({ sessionKey: KEY, stepIndex: 0, status: "done", runId: "older" }),
    ]);
    expect(late).toMatchObject({ status: "rejected", reason: expect.any(PlanLostError) });
    expect((await a.get(KEY))?.steps[0].status).toBe("pending");
  });

  it("waits for another process that is changing the plan, and builds on its change", async () => {
    await seed("r1");
    const file = a.filePathPublic(KEY);
    const release = await lockfile.lock(file, { realpath: false });
    const write = a.step({ sessionKey: KEY, stepIndex: 0, status: "done", note: "ours" });
    await new Promise((r) => setTimeout(r, 1_200));
    const text = fs.readFileSync(file, "utf-8");
    fs.writeFileSync(file, text.replace("- [ ] **1. Right**", "- [x] **1. Right**\n  theirs"));
    await release();
    await write;
    const plan = await a.get(KEY);
    expect(plan?.steps.map((s) => [s.status, s.note])).toEqual([
      ["done", "ours"],
      ["done", "theirs"],
    ]);
  });

  it("outlasts the lock folder of a process that died inside a write", async () => {
    await seed("r1");
    const lock = `${a.filePathPublic(KEY)}.lock`;
    fs.mkdirSync(lock);
    const eightSecondsAgo = new Date(Date.now() - 8_000);
    fs.utimesSync(lock, eightSecondsAgo, eightSecondsAgo);
    await a.step({ sessionKey: KEY, stepIndex: 0, status: "done", note: "after the crash" });
    expect((await a.get(KEY))?.steps[0].note).toBe("after the crash");
    expect(fs.existsSync(lock)).toBe(false);
  }, 20_000);

  it("shows a reader no plan or a whole plan while the first one is written", async () => {
    for (let round = 0; round < 20; round++) {
      const key = `agent:main:first-${round}`;
      const plan = { sessionKey: key, intent: "i", steps: [{ title: "Only" }] };
      const progress = { written: false };
      const writes = Promise.all([
        a.set({ ...plan, runId: "one" }),
        b.set({ ...plan, runId: "two" }),
      ]).finally(() => {
        progress.written = true;
      });
      while (!progress.written) {
        const seen = await b.get(key);
        expect([undefined, "one", "two"]).toContain(seen?.runId);
        await new Promise((r) => setImmediate(r));
      }
      await writes;
      expect((await a.get(key))?.runId).toBe("two");
    }
    expect(liveFiles().filter((f) => f.includes(".broken-"))).toEqual([]);
  });

  it("leaves no temp file behind when the write fails", async () => {
    // a folder where the plan file should be: the rename onto it fails
    fs.mkdirSync(path.join(a.filePathPublic(KEY), "in-the-way"), { recursive: true });
    await expect(seed("r1")).rejects.toThrow();
    expect(liveFiles()).toEqual([path.basename(a.filePathPublic(KEY))]);
  });
});
