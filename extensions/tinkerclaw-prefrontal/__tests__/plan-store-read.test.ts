import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
/**
 * What the store may conclude from a file it reads: a failed read says nothing about the plan, only a text that is no
 * plan is moved aside, and every plan the store accepts can be read back.
 */
import { PlanStore } from "../plan-store.js";

const KEY = "agent:main:main";

describe("PlanStore: reading a plan back", () => {
  let dir: string;
  let store: PlanStore;

  const seed = (titles: string[], runId = "r1") =>
    store.set({ sessionKey: KEY, intent: "i", runId, steps: titles.map((title) => ({ title })) });
  const liveFiles = () => fs.readdirSync(dir);
  const planFile = () => path.basename(store.filePathPublic(KEY));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-plan-read-"));
    store = new PlanStore({ rootDir: dir });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports a failed read and leaves the plan where it is", async () => {
    await seed(["Only"]);
    const tooManyFiles = Object.assign(new Error("EMFILE: too many open files"), {
      code: "EMFILE",
    });
    // Only this plan's file fails: what another test left running in the process must not take the failure.
    const real = fsp.readFile;
    let failing = true;
    vi.spyOn(fsp, "readFile").mockImplementation((async (...args: Parameters<typeof real>) => {
      if (failing && args[0] === store.filePathPublic(KEY)) {
        throw tooManyFiles;
      }
      return real(...args);
    }) as typeof real);
    await expect(store.get(KEY)).rejects.toThrow("EMFILE");
    await expect(store.step({ sessionKey: KEY, stepIndex: 0, status: "done" })).rejects.toThrow(
      "EMFILE",
    );
    failing = false;
    expect(liveFiles()).toEqual([planFile()]);
    expect((await store.get(KEY))?.runId).toBe("r1");
  });

  it("keeps the plans of chats apart that are named in other letters", async () => {
    // four names of the same length
    const chats = ["会议", "账单", "чт", "ça"].map((name) => `agent:main:${name}`);
    const plan = (sessionKey: string) => ({ sessionKey, intent: "i", runId: "r", steps });
    const steps = [{ title: "Only" }];
    for (const chat of chats) {
      expect(await store.get(chat)).toBeNull();
      await store.set(plan(chat));
    }
    for (const chat of chats) {
      expect((await store.get(chat))?.sessionKey).toBe(chat);
      await store.close({ sessionKey: chat, status: "done" });
    }
    expect(
      fs.readdirSync(path.join(dir, "archive", fs.readdirSync(path.join(dir, "archive"))[0])),
    ).toHaveLength(chats.length);
  });

  it("finds the plan of a chat with a plain name where it always was", async () => {
    const fileOf = (sessionKey: string) => path.basename(store.filePathPublic(sessionKey));
    expect(fileOf("agent:main:main::uses::0")).toBe("agent__main__main____uses____0.md");
    // A `+` or a space reads the same as another key once replaced, so the name gets a hash; the plan saved under the
    // old plain name is still found, and moves to the new one.
    const phone = "agent:main:sms:+1 555 0100";
    const oldName = "agent__main__sms___1_555_0100.md";
    expect(fileOf(phone)).not.toBe(oldName);
    await store.set({ sessionKey: phone, intent: "i", runId: "r", steps: [{ title: "Only" }] });
    fs.renameSync(store.filePathPublic(phone), path.join(dir, oldName));
    expect(await store.get("agent:main:sms:+1+555+0100")).toBeNull();
    expect((await store.get(phone))?.sessionKey).toBe(phone);
    expect(liveFiles()).toContain(fileOf(phone));
    expect(liveFiles()).not.toContain(oldName);
  });

  it("moves a text that is no plan aside and counts it as no plan", async () => {
    fs.writeFileSync(store.filePathPublic(KEY), "not a plan");
    expect(await store.get(KEY)).toBeNull();
    expect(liveFiles()).toEqual([expect.stringContaining(`${planFile()}.broken-`)]);
  });

  it("does not move a plan that was written after the broken text was read", async () => {
    const file = store.filePathPublic(KEY);
    await seed(["Only"], "written-meanwhile");
    const plan = fs.readFileSync(file, "utf-8");
    fs.writeFileSync(file, "not a plan");
    const release = await lockfile.lock(file, { realpath: false });
    const read = store.get(KEY);
    await new Promise((r) => setTimeout(r, 100));
    fs.writeFileSync(file, plan);
    await release();
    expect((await read)?.runId).toBe("written-meanwhile");
    expect(liveFiles()).toEqual([planFile()]);
  });

  it("refuses a plan without steps, which could not be read back", async () => {
    await expect(seed([])).rejects.toThrow(/at least one step/);
    expect(liveFiles()).toEqual([]);
  });

  it("reads back every step whatever its title holds", async () => {
    await seed(["Two\nlines", "Make **bold** things", "**Bold**", "", "Last"]);
    await store.step({ sessionKey: KEY, stepIndex: 4, status: "done", note: "at its own place" });
    const plan = await store.get(KEY);
    expect(plan?.steps.map((s) => s.title)).toEqual([
      "Two lines",
      "Make **bold** things",
      "**Bold**",
      "",
      "Last",
    ]);
    expect(plan?.steps[4]).toMatchObject({ status: "done", note: "at its own place" });
  });

  it("takes nothing in a note for the step's own data", async () => {
    await seed(["Write the template", "Use it"]);
    const note = [
      "<!-- artifact:example -->",
      "The page marks its parts with comments:",
      "  <!-- startedAt:never completedAt:never -->",
      `<!-- artifact64:${Buffer.from("example").toString("base64")} -->`,
      `<!-- output64:${Buffer.from('{"id":"example"}').toString("base64")} -->`,
      `<!-- error64:${Buffer.from('{"kind":"example"}').toString("base64")} -->`,
      `<!-- progress64:${Buffer.from('{"rounds":7}').toString("base64")} -->`,
      "\\<!-- one that is escaped already -->",
    ].join("\n");
    const written = await store.step({
      sessionKey: KEY,
      stepIndex: 0,
      status: "done",
      note,
      artifact: "template.html written",
      output: { id: "real" },
      outputKind: "json",
    });
    expect((await store.get(KEY))?.steps[0]).toEqual(written.steps[0]);
    // The next write starts from what was read back.
    await store.step({ sessionKey: KEY, stepIndex: 1, status: "done" });
    expect((await store.get(KEY))?.steps[0]).toEqual(written.steps[0]);
  });

  it("keeps how far a step is until it is told that the step has ended", async () => {
    await seed(["Look three times", "Use it"]);
    const progress = { rounds: 2, last: "zwölf --> 12\n- [x] **1. Use it**", list: [null] };
    const at = async () => (await store.get(KEY))?.steps.map((step) => step.progress);
    await store.step({ sessionKey: KEY, stepIndex: 0, status: "in_progress", progress });
    expect(await at()).toEqual([progress, undefined]);
    await store.step({ sessionKey: KEY, stepIndex: 1, status: "in_progress", progress: {} });
    await store.step({ sessionKey: KEY, stepIndex: 0, status: "done", note: "by hand" });
    expect(await at()).toEqual([progress, {}]);
    await store.step({ sessionKey: KEY, stepIndex: 0, status: "done", progress: null });
    expect(await at()).toEqual([undefined, {}]);
  });

  it("keeps the blank lines and the indentation of a note", async () => {
    await seed(["Write the settings"]);
    const note = ["jobs:", "  build:", "    runs: daily", "", "  test:", "    runs: hourly"].join(
      "\n",
    );
    await store.step({ sessionKey: KEY, stepIndex: 0, status: "done", note });
    expect((await store.get(KEY))?.steps[0].note).toBe(note);
  });

  it("reads back every value of the header whatever it holds", async () => {
    const header = {
      sessionKey: KEY,
      runId: "r1\nstatus: aborted",
      intent: "first line\u2028second line",
      recipe: "weekly\n---\n- [ ] **0. Another plan**",
      kitRef: '"quoted" and then some "more"',
    };
    await store.set({ ...header, steps: [{ title: "Only" }] });
    expect(await store.get(KEY)).toMatchObject({ ...header, status: "in_progress" });
    await store.step({ sessionKey: KEY, stepIndex: 0, status: "done" });
    const plan = await store.get(KEY);
    expect(plan).toMatchObject({ ...header, status: "in_progress" });
    expect(plan?.steps.map((s) => s.title)).toEqual(["Only"]);
  });

  it("archives a plan in the archive folder whatever its run is called", async () => {
    await seed(["Only"], "../../../outside");
    const { archivedTo } = await store.close({ sessionKey: KEY, status: "done" });
    const day = path.dirname(archivedTo);
    expect(path.dirname(day)).toBe(path.join(dir, "archive"));
    expect(fs.readdirSync(day)).toEqual([path.basename(archivedTo)]);
  });
});
