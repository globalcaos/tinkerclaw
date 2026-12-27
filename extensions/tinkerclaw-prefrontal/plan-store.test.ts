import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { PlanStore } from "./plan-store.js";

describe("PlanStore", () => {
  let dir: string;
  let store: PlanStore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-plan-"));
    store = new PlanStore({ rootDir: dir });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes and reads back a plan", async () => {
    await store.set({
      sessionKey: "agent:main:main",
      intent: "Add foo RPC",
      runId: "run-1",
      steps: [{ title: "Explore" }, { title: "Implement" }],
    });
    const plan = await store.get("agent:main:main");
    expect(plan).not.toBeNull();
    expect(plan!.intent).toBe("Add foo RPC");
    expect(plan!.steps).toHaveLength(2);
    expect(plan!.steps[0].status).toBe("pending");
    expect(plan!.status).toBe("in_progress");
    expect(plan!.currentStep).toBe(0);
  });

  it("setting step 2 to in_progress demotes the previous current step to pending", async () => {
    await store.set({
      sessionKey: "agent:main:main",
      intent: "x",
      runId: "r1",
      steps: [{ title: "A" }, { title: "B" }, { title: "C" }],
    });
    await store.step({ sessionKey: "agent:main:main", stepIndex: 0, status: "in_progress" });
    await store.step({ sessionKey: "agent:main:main", stepIndex: 2, status: "in_progress" });
    const plan = await store.get("agent:main:main");
    expect(plan!.currentStep).toBe(2);
    expect(plan!.steps[0].status).toBe("pending");
    expect(plan!.steps[2].status).toBe("in_progress");
  });

  it("status:done sets completedAt and advances currentStep to next pending", async () => {
    await store.set({
      sessionKey: "agent:main:main",
      intent: "x",
      runId: "r1",
      steps: [{ title: "A" }, { title: "B" }],
    });
    await store.step({ sessionKey: "agent:main:main", stepIndex: 0, status: "in_progress" });
    await store.step({
      sessionKey: "agent:main:main",
      stepIndex: 0,
      status: "done",
      note: "did A",
    });
    const plan = await store.get("agent:main:main");
    expect(plan!.steps[0].status).toBe("done");
    expect(plan!.steps[0].note).toBe("did A");
    expect(plan!.currentStep).toBe(1);
  });

  it("round-trips a per-step artifact digest (incl. spaces) via render/parse (Upgrade 5)", async () => {
    await store.set({
      sessionKey: "agent:main:main",
      intent: "x",
      runId: "r1",
      steps: [{ title: "A" }, { title: "B" }],
    });
    await store.step({ sessionKey: "agent:main:main", stepIndex: 0, status: "in_progress" });
    const digest = "found 3 call sites in app.ts and patched the filter at line 2046";
    await store.step({
      sessionKey: "agent:main:main",
      stepIndex: 0,
      status: "done",
      note: "long note here",
      artifact: digest,
    });
    // Re-read from disk → exercises renderPlanMd → parsePlanMd.
    const plan = await store.get("agent:main:main");
    expect(plan!.steps[0].artifact).toBe(digest);
    expect(plan!.steps[0].note).toBe("long note here");
  });

  it("setStatus persists a plan-level status (blocked-awaiting-input), bumps updated, and fires onMutation", async () => {
    const mutations: Array<{ sessionKey: string; status: string | null }> = [];
    const s = new PlanStore({
      rootDir: dir,
      onMutation: (sessionKey, plan) =>
        mutations.push({ sessionKey, status: plan ? plan.status : null }),
    });
    const created = await s.set({
      sessionKey: "agent:main:main",
      intent: "need input",
      runId: "r1",
      steps: [{ title: "A" }],
    });
    expect(created.status).toBe("in_progress");
    const setCalls = mutations.length;
    const updatedBefore = created.updated;
    // Ensure the ISO timestamp can advance (ms resolution).
    await new Promise((r) => setTimeout(r, 2));

    const paused = await s.setStatus("agent:main:main", "blocked-awaiting-input");
    expect(paused.status).toBe("blocked-awaiting-input");
    expect(paused.updated >= updatedBefore).toBe(true);
    expect(mutations.length).toBe(setCalls + 1);
    expect(mutations[mutations.length - 1]).toEqual({
      sessionKey: "agent:main:main",
      status: "blocked-awaiting-input",
    });

    // Re-read from disk → exercises renderPlanMd → parsePlanMd round-trip of the
    // new plan-level status literal.
    const reread = await s.get("agent:main:main");
    expect(reread).not.toBeNull();
    expect(reread!.status).toBe("blocked-awaiting-input");
    expect(reread!.updated).toBe(paused.updated);
  });

  it("close archives the file under archive/<YYYY-MM-DD>/ and removes the live plan", async () => {
    await store.set({
      sessionKey: "agent:main:main",
      intent: "x",
      runId: "r1",
      steps: [{ title: "A" }],
    });
    const result = await store.close({ sessionKey: "agent:main:main", status: "done" });
    expect(result.archivedTo).toMatch(/archive\/\d{4}-\d{2}-\d{2}\/agent__main__main-r1\.md$/);
    expect(await store.get("agent:main:main")).toBeNull();
    expect(fs.existsSync(result.archivedTo)).toBe(true);
  });

  it("round-trips an intent with quotes, backslashes and a newline across many writes", async () => {
    const intent = 'Fix the "login" bug in C:\\src\\auth\nthen retest';
    await store.set({
      sessionKey: "agent:main:main",
      intent,
      runId: "r-esc",
      steps: [{ title: "A" }, { title: "B" }],
    });
    for (let i = 0; i < 6; i++) {
      await store.step({ sessionKey: "agent:main:main", stepIndex: i % 2, status: "in_progress" });
    }
    const plan = await store.get("agent:main:main");
    expect(plan!.intent).toBe(intent);
  });

  it("still reads a legacy bare or single-quoted intent line", async () => {
    const { parsePlanMd } = await import("./plan-store.js");
    const head = (v: string) =>
      `---\nschema: prefrontal-plan/1.0\nsessionKey: s\nrunId: r\nintent: ${v}\nstarted: x\nupdated: x\nstatus: in_progress\ncurrentStep: 0\n---\n\n## Plan\n\n- [ ] **0. A**\n`;
    expect(parsePlanMd(head("plain words")).intent).toBe("plain words");
    expect(parsePlanMd(head("'single quoted'")).intent).toBe("single quoted");
  });

  const plan = (sessionKey: string, intent = `plan of ${sessionKey}`, runId = "r1") => ({
    sessionKey,
    intent,
    runId,
    steps: [{ title: "A" }],
  });

  it("keeps one plan per session when the keys differ only in a replaced character", async () => {
    const keys = ["s:a", "s__a", "s_:a", "s:+34", "s:_34", "s:@34", `s:${"x".repeat(300)}`];
    for (const k of keys) {
      await store.set(plan(k));
    }
    for (const k of keys) {
      expect((await store.get(k))?.intent).toBe(`plan of ${k}`);
    }
    // Archived under the same run id, they stay apart too.
    const archived = new Set<string>();
    for (const k of keys) {
      archived.add((await store.close({ sessionKey: k, status: "done" })).archivedTo);
    }
    expect(archived.size).toBe(keys.length);
  });

  it("finds a plan saved under the old shared name, for its own session only", async () => {
    const [mine, other] = ["agent:main:chat:+34600000000", "agent:main:chat:_34600000000"];
    await store.set(plan(mine));
    const old = path.join(dir, "agent__main__chat___34600000000.md");
    fs.renameSync(store.filePathPublic(mine), old);

    expect(await store.get(other)).toBeNull();
    expect((await store.get(mine))?.intent).toBe(`plan of ${mine}`);

    // A new plan replaces it: the old one must not come back once that is closed.
    fs.renameSync(store.filePathPublic(mine), old);
    await store.set(plan(mine, "the next plan"));
    await store.close({ sessionKey: mine, status: "done" });
    expect(await store.get(mine)).toBeNull();
  });

  it("archives inside the archive folder whatever the run id says", async () => {
    await store.set(plan("agent:main:main", "x", "a/../../../../escaped"));
    const { archivedTo } = await store.close({ sessionKey: "agent:main:main", status: "done" });
    expect(path.dirname(path.dirname(archivedTo))).toBe(path.join(dir, "archive"));
    expect(fs.readdirSync(path.dirname(archivedTo))).toEqual([path.basename(archivedTo)]);
    expect(fs.readFileSync(archivedTo, "utf-8")).toContain("status: done");
  });

  it("keeps the live plan when its file cannot be read for a moment", async () => {
    await store.set(plan("agent:main:main"));
    const read = vi
      .spyOn(fsp, "readFile")
      .mockRejectedValueOnce(Object.assign(new Error("too many open files"), { code: "EMFILE" }));
    try {
      await expect(store.get("agent:main:main")).rejects.toThrow("too many open files");
    } finally {
      read.mockRestore();
    }
    expect((await store.get("agent:main:main"))?.status).toBe("in_progress");
  });

  it("sets a damaged file aside", async () => {
    fs.writeFileSync(store.filePathPublic("agent:main:main"), "not a plan");
    expect(await store.get("agent:main:main")).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([expect.stringContaining(".broken-")]);
  });

  it("unlessActive writes only over no plan or a finished one", async () => {
    const key = "agent:main:main";
    const setIfIdle = (intent: string) => store.set({ ...plan(key, intent), unlessActive: true });
    const both = await Promise.all([setIfIdle("first"), setIfIdle("second")]);
    const kept = both.filter((p) => p !== null);
    expect(kept).toHaveLength(1);
    expect((await store.get(key))?.intent).toBe(kept[0].intent);

    await store.setStatus(key, "blocked-awaiting-input");
    expect(await setIfIdle("third")).toBeNull();
    expect((await store.get(key))?.intent).toBe(kept[0].intent);

    await store.setStatus(key, "done");
    expect((await setIfIdle("fourth"))?.intent).toBe("fourth");
  });

  describe("writers that arrive together", () => {
    const sessionKey = "agent:main:main";
    const titles = ["A", "B", "C", "D", "E", "F", "G", "H"];
    const done = (stepIndex: number) =>
      ({
        sessionKey,
        stepIndex,
        status: "done",
        note: `note ${titles[stepIndex]}`,
        artifact: `artifact ${titles[stepIndex]}`,
      }) as const;

    beforeEach(async () => {
      await store.set({
        sessionKey,
        intent: "fan out",
        runId: "r1",
        steps: titles.map((title) => ({ title })),
      });
    });

    it("keeps the status, note and artifact of every step of a parallel group", async () => {
      await Promise.all(titles.map((_, i) => store.step(done(i))));
      const plan = await store.get(sessionKey);
      expect(plan!.steps.map((s) => [s.status, s.note, s.artifact])).toEqual(
        titles.map((t) => ["done", `note ${t}`, `artifact ${t}`]),
      );
    });

    it("keeps a step reported through another store on the same folder", async () => {
      // Stands in for a second process: it shares the lock file, not this store's queue.
      const other = new PlanStore({ rootDir: dir });
      await Promise.all([store.step(done(0)), other.step(done(1))]);
      const plan = await store.get(sessionKey);
      expect(plan!.steps.slice(0, 2).map((s) => s.status)).toEqual(["done", "done"]);
    });

    it("archives a step reported just before the close, and the plan stays closed", async () => {
      const [, closed] = await Promise.all([
        store.step(done(0)),
        store.close({ sessionKey, status: "done" }),
      ]);
      expect(fs.readFileSync(closed.archivedTo, "utf-8")).toContain("note A");
      expect(await store.get(sessionKey)).toBeNull();
    });
  });
});
